import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	GOOGLE_AI_PLAN_TIMEOUT_MS,
	GOOGLE_AI_PLAN_USAGE_URL,
	createGoogleAiPlanProvider,
	googleAiPlan,
	parseGoogleAiPlanCredential,
	stripGoogleAiPlanXssiPrefix,
} from "../../lib/providers/google-ai-plan.js";
import { createAntigravityProvider } from "../../lib/providers/antigravity.js";
import { allProviders, getProvider } from "../../lib/providers/index.js";
import { loadSnapshot } from "../../lib/quota.js";
import {
	ACCOUNT_NORMALIZERS,
	GOOGLE_AI_PLAN_SAFE_ERRORS,
	PROVIDER_ORDER,
	cachedSnapshotData,
	defaultProviderName,
	normalizeAntigravityAccount,
	normalizeCodexAccount,
	normalizeGoogleAiPlanAccount,
	toDisplaySnapshot,
	toPublicSnapshot,
} from "../../lib/snapshot.js";
import { parseArgs, runCli, helpText } from "../../lib/cli.js";
import {
	AccountError,
	addAccount,
	isManageable,
	reauthAccount,
	removeAccount,
	renameAccount,
} from "../../lib/accounts.js";
import { PROVIDER_ORDER as LAYOUT_PROVIDER_ORDER } from "../../lib/tui/layout.js";
import { TABS, actionHint, renderShell, summaryPercents } from "../../lib/tui/shell.js";
import { keyAction } from "../../lib/tui/terminal.js";
import { openManage } from "../../lib/tui/manage.js";
import { renderCompact, renderStatic } from "../../lib/tui/render.js";
import { USAGE_CACHE_MAX_AGE_MS } from "../../lib/usage-cache.js";

const NOW = Date.parse("2026-12-29T18:00:00.000Z");
const LATER = Date.parse("2027-01-01T08:00:00.000Z");
const SECRET_TOKEN = "ya29.fixture-google-ai-plan-access-token-000000";
const SECOND_TOKEN = "ya29.fixture-google-ai-plan-second-token-111111";
const REFRESH_TOKEN = "1//fixture-google-ai-plan-refresh-token-000000";
const DPOP_KEY = "fixture-dpop-private-key-secret-0000000000";
const SUB_VALUE = "fixture-internal-google-sub-0000000000";
const OWNER_EMAIL = "owner@example.com";

let root;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "shuvquota-google-ai-plan-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function makeResponse(body, { status = 200, headers = {}, type = "basic" } = {}) {
	const text = typeof body === "string" ? body : JSON.stringify(body);
	const map = new Map(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), String(value)]));
	let cancelled = false;
	return {
		ok: status >= 200 && status < 300,
		status,
		type,
		headers: { get: name => map.get(String(name).toLowerCase()) ?? null },
		text: async () => text,
		json: async () => JSON.parse(text),
		body: { cancel: async () => { cancelled = true; } },
		get cancelled() { return cancelled; },
	};
}

function credential(overrides = {}) {
	return {
		type: "oauth",
		access: SECRET_TOKEN,
		refresh: REFRESH_TOKEN,
		dpopKey: DPOP_KEY,
		expires: NOW + 3600_000,
		metadata: { email: OWNER_EMAIL, sub: SUB_VALUE },
		...overrides,
	};
}

async function writeCredentialDb(filePath, rows) {
	rmSync(filePath, { force: true });
	mkdirSync(dirname(filePath), { recursive: true });
	const { DatabaseSync } = await import("node:sqlite");
	const db = new DatabaseSync(filePath);
	db.exec("CREATE TABLE credential (id TEXT, integration_id TEXT, label TEXT, value TEXT, time_updated INTEGER)");
	const insert = db.prepare("INSERT INTO credential VALUES (?, ?, ?, ?, ?)");
	rows.forEach((row, index) => {
		insert.run(
			row.id ?? String(index + 1),
			row.integration_id ?? "google-ai-plan",
			row.label ?? "",
			typeof row.value === "string" ? row.value : JSON.stringify(row.value),
			row.time_updated ?? index,
		);
	});
	db.close();
}

function writeAuthFile(filePath, payload) {
	mkdirSync(dirname(filePath), { recursive: true });
	writeFileSync(filePath, typeof payload === "string" ? payload : JSON.stringify(payload), { mode: 0o600 });
}

function dbCredentialRow(overrides = {}) {
	const { value, ...row } = overrides;
	return {
		id: "cred-1",
		label: "work",
		time_updated: 10,
		...row,
		value: credential({
			...(value ?? {}),
		}),
	};
}

function sampleModels() {
	return [
		{ modelId: "gemini-flash-lite-latest", usedPercentage: 12.5 },
		{ modelId: "gemini-3.5-flash-lite", usedPercentage: 4 },
		{ modelId: "gemini-4-carbon", usedPercentage: 30 },
		{ modelId: "gemini-4-neon", usedPercentage: 53.5 },
	];
}

function fakeJwt(payload) {
	const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
	return `${encode({ alg: "none" })}.${encode(payload)}.sig`;
}

async function providerWithDb(rows, extra = {}) {
	await writeCredentialDb(join(root, "shuvcode", "opencode.db"), rows);
	return createGoogleAiPlanProvider({
		dataHome: root,
		now: () => NOW,
		...extra,
	});
}

function snapshotOf(account) {
	return toPublicSnapshot({
		schemaVersion: 2,
		complete: true,
		providers: [{ id: "antigravity", name: "Antigravity", accounts: [account] }],
	}).providers[0].accounts[0];
}

describe("Google AI Plan discovery and read-only credential handling", () => {
	test("missing databases and auth files return empty accounts/sources without crashing", async () => {
		const provider = createGoogleAiPlanProvider({ dataHome: root, now: () => NOW });
		expect(await provider.discoverAccounts()).toEqual([]);
		expect(await provider.discoverSources()).toEqual([]);
		// Malformed auth file is also ignored quietly.
		writeAuthFile(join(root, "opencode", "auth.json"), "{ not json");
		expect(await provider.discoverAccounts()).toEqual([]);
		expect(await provider.discoverSources()).toEqual([]);
	});

	test("reads SQLite credential rows newest-first, parses OAuth fields, strips secrets, and never modifies the database", async () => {
		const dbPath = join(root, "shuvcode", "opencode.db");
		const rows = [
			{
				id: "other", integration_id: "google", label: "antigravity", time_updated: 99,
				value: credential({ access: "antigravity-token" }),
			},
			dbCredentialRow({
				id: "newest", label: `  personal ${SECRET_TOKEN}  `, time_updated: 30,
				value: {
					refresh: REFRESH_TOKEN,
					dpopKey: DPOP_KEY,
					metadata: { email: OWNER_EMAIL.toUpperCase(), sub: SUB_VALUE },
				},
			}),
			dbCredentialRow({
				id: "api", label: "api-nope", time_updated: 20,
				value: { type: "api", access: SECOND_TOKEN },
			}),
			{
				id: "legacy", label: "legacy", time_updated: 10,
				value: JSON.stringify({
					access_token: SECOND_TOKEN,
					expires_at: Math.floor((NOW + 7200_000) / 1000),
					metadata: { email: "second@example.com", sub: "sub-second" },
				}),
			},
		];
		await writeCredentialDb(dbPath, rows);
		const bytesBefore = readFileSync(dbPath);
		const statBefore = statSync(dbPath);
		const provider = createGoogleAiPlanProvider({ dataHome: root, now: () => NOW });

		const accounts = await provider.discoverAccounts();
		expect(accounts.map(account => account.label)).toEqual(["personal [redacted]", "legacy"]);
		expect(accounts[0].label).not.toContain(SECRET_TOKEN);
		expect(accounts[0]).toMatchObject({
			provider: "google-ai-plan",
			email: OWNER_EMAIL.toUpperCase(),
			accessToken: SECRET_TOKEN,
			expires: NOW + 3600_000,
			kind: "harness",
			location: dbPath,
			writable: false,
		});
		expect(accounts[1]).toMatchObject({
			label: "legacy",
			email: "second@example.com",
			accessToken: SECOND_TOKEN,
			expires: NOW + 7200_000,
		});
		expect(accounts[1].label).toBe("legacy");
		for (const account of accounts) {
			expect(account).not.toHaveProperty("refresh");
			expect(account).not.toHaveProperty("dpopKey");
			expect(account).not.toHaveProperty("sub");
			expect(JSON.stringify(account)).not.toContain(REFRESH_TOKEN);
			expect(JSON.stringify(account)).not.toContain(DPOP_KEY);
			expect(JSON.stringify(account)).not.toContain(SUB_VALUE);
		}
		// Identity keys are derived, never raw `sub` or email.
		expect(accounts[0].identityKey).not.toContain(SUB_VALUE);
		expect(accounts[0].dedupeKey).not.toContain(SUB_VALUE);

		const sources = await provider.discoverSources();
		expect(sources).toHaveLength(2);
		for (const source of sources) {
			expect(Object.keys(source).sort()).toEqual([
				"email", "identityKey", "kind", "label", "location", "provider", "writable",
			]);
			expect(source).toMatchObject({ provider: "google-ai-plan", kind: "harness", writable: false });
		}
		expect(sources[0].label).toBe("personal [redacted]");
		expect(sources[0].email).toBe(OWNER_EMAIL.toUpperCase());
		expect(sources[0].location).toBe(dbPath);
		expect(sources[0].identityKey).toMatch(/^sub:[0-9a-f]{64}$/);
		expect(sources[1].identityKey).toMatch(/^sub:[0-9a-f]{64}$/);
		const sourceJson = JSON.stringify(sources);
		for (const secret of [SECRET_TOKEN, SECOND_TOKEN, REFRESH_TOKEN, DPOP_KEY, SUB_VALUE]) {
			expect(sourceJson).not.toContain(secret);
		}

		// Database bytes and mtime/mode are untouched; readOnly connection succeeded.
		expect(readFileSync(dbPath)).toEqual(bytesBefore);
		expect(statSync(dbPath).mtimeMs).toBe(statBefore.mtimeMs);
	});

	test("deduplicates accounts by sub, then lowercased email, then token hash", async () => {
		await writeCredentialDb(join(root, "shuvcode", "opencode.db"), [
			dbCredentialRow({
				id: "sub-new", label: "sub-win", time_updated: 50, value: {
					access: SECRET_TOKEN, metadata: { email: "old@example.com", sub: "shared-sub" },
				},
			}),
			dbCredentialRow({
				id: "sub-old", label: "sub-lose", time_updated: 40, value: {
					access: SECOND_TOKEN, metadata: { email: "new@example.com", sub: "shared-sub" },
				},
			}),
			dbCredentialRow({
				id: "email-new", label: "email-win", time_updated: 30, value: {
					access: "token-email-1", metadata: { email: "Owner@Example.com" },
				},
			}),
			dbCredentialRow({
				id: "email-old", label: "email-lose", time_updated: 20, value: {
					access: "token-email-2", metadata: { email: "owner@example.com" },
				},
			}),
			dbCredentialRow({
				id: "token-new", label: "token-win", time_updated: 10, value: {
					access: "token-anon-1", metadata: {},
				},
			}),
			dbCredentialRow({
				id: "token-old", label: "token-lose", time_updated: 5, value: {
					access: "token-anon-1", metadata: {},
				},
			}),
		]);
		const provider = createGoogleAiPlanProvider({ dataHome: root, now: () => NOW });
		const sources = await provider.discoverSources();
		expect(sources.map(source => source.label)).toEqual([
			"sub-win", "sub-lose", "email-win", "email-lose", "token-win", "token-lose",
		]);
		expect(sources[0].identityKey).toMatch(/^sub:[0-9a-f]{64}$/);
		expect(sources[2].identityKey).toBe("O***@example.com");
		expect(sources[4].identityKey).toMatch(/^token:[0-9a-f]{64}$/);
		expect(JSON.stringify(sources)).not.toContain("shared-sub");
		const accounts = await provider.discoverAccounts();
		expect(accounts.map(account => account.label)).toEqual(["sub-win", "email-win", "token-win"]);
	});

	test("discovers auth.json entries read-only, skips symlinks/oversize/malformed files, and supports access_token variants", async () => {
		const authPath = join(root, "opencode", "auth.json");
		writeAuthFile(authPath, {
			"google-ai-plan": {
				type: "oauth",
				accessToken: SECRET_TOKEN,
				expires: new Date(NOW + 3600_000).toISOString(),
				metadata: { email: OWNER_EMAIL },
				label: "auth-account",
			},
			"opencode-go": { type: "api", key: "ignored" },
		});
		const provider = createGoogleAiPlanProvider({
			dataHome: root,
			dbPaths: [],
			now: () => NOW,
		});
		const accounts = await provider.discoverAccounts();
		expect(accounts).toHaveLength(1);
		expect(accounts[0]).toMatchObject({
			label: "auth-account",
			email: OWNER_EMAIL,
			accessToken: SECRET_TOKEN,
			expires: NOW + 3600_000,
			location: authPath,
		});
		const authSources = await provider.discoverSources();
		expect(authSources[0].identityKey).toBe("o***@example.com");
		expect(JSON.stringify(authSources)).not.toContain(SECRET_TOKEN);

		// Symlinked auth file is refused via O_NOFOLLOW.
		const realFile = join(root, "real-auth.json");
		writeAuthFile(realFile, { "google-ai-plan": { type: "oauth", access: SECOND_TOKEN } });
		const link = join(root, "linked-auth.json");
		symlinkSync(realFile, link);
		const symlinkProvider = createGoogleAiPlanProvider({
			dataHome: root, dbPaths: [], authPaths: [link], now: () => NOW,
		});
		expect(await symlinkProvider.discoverAccounts()).toEqual([]);

		// Oversized auth file (> 64 KiB) is ignored.
		const bigPath = join(root, "big-auth.json");
		writeAuthFile(bigPath, {
			padding: "x".repeat(65 * 1024),
			"google-ai-plan": { type: "oauth", access: SECOND_TOKEN },
		});
		const bigProvider = createGoogleAiPlanProvider({
			dataHome: root, dbPaths: [], authPaths: [bigPath], now: () => NOW,
		});
		expect(await bigProvider.discoverAccounts()).toEqual([]);
	});

	test("parses optional expiry units, labels, and rejects invalid/non-OAuth credentials", () => {
		const base = { access: SECRET_TOKEN, metadata: { email: "a@example.com" } };
		expect(parseGoogleAiPlanCredential({ ...base, expires: 1700000000 }).expires).toBe(1700000000_000);
		expect(parseGoogleAiPlanCredential({ ...base, expiresAt: 1700000000000 }).expires).toBe(1700000000000);
		expect(parseGoogleAiPlanCredential({ ...base, expires_at: "2026-12-29T18:00:00Z" }).expires)
			.toBe(Date.parse("2026-12-29T18:00:00Z"));
		expect(parseGoogleAiPlanCredential({ ...base, expires: "bad-date" }).expires).toBeNull();
		expect(parseGoogleAiPlanCredential({ access: "   ", label: "  " })).toBeNull();
		expect(parseGoogleAiPlanCredential({ access: " x " }).accessToken).toBe("x");
		expect(parseGoogleAiPlanCredential({ type: "api", access: SECRET_TOKEN })).toBeNull();
		expect(parseGoogleAiPlanCredential({ type: "key", access: SECRET_TOKEN })).toBeNull();
		expect(parseGoogleAiPlanCredential({ type: "oauth", access: "bad\ntoken" })).toBeNull();
		expect(parseGoogleAiPlanCredential({ type: "oauth" })).toBeNull();
		expect(parseGoogleAiPlanCredential({ access_token: "  fixture-token  " }).accessToken).toBe("fixture-token");
		expect(parseGoogleAiPlanCredential({ accessToken: "fixture-token-2" }).accessToken).toBe("fixture-token-2");
		expect(parseGoogleAiPlanCredential("{ not json")).toBeNull();
		const emailLabel = parseGoogleAiPlanCredential(
			{ access: SECRET_TOKEN, metadata: { email: "person@example.com" } },
			{ location: "x" },
		);
		expect(emailLabel.label).toBe("person@example.com");
		expect(emailLabel.email).toBe("person@example.com");
		const fallback = parseGoogleAiPlanCredential({ access: SECRET_TOKEN }, { rowLabel: "row-label" });
		expect(fallback.label).toBe("row-label");
		expect(fallback.email).toBeNull();
		const defaultLabel = parseGoogleAiPlanCredential({ access: SECRET_TOKEN });
		expect(defaultLabel.label).toBe("Google AI Plan");
	});

	test("scrubs access/refresh/dpop/sub/location from labels before truncation and rejects non-standalone emails", async () => {
		const longToken = `${SECRET_TOKEN}-${"a".repeat(120)}`;
		const secretLabel = `  prefix ${longToken} suffix ${REFRESH_TOKEN} ${DPOP_KEY} ${SUB_VALUE} ${root}  `;
		const parsed = parseGoogleAiPlanCredential({
			access: longToken,
			refresh: REFRESH_TOKEN,
			dpop_key: DPOP_KEY,
			metadata: { email: `personal <secret> ${OWNER_EMAIL}`, sub: SUB_VALUE },
		}, { rowLabel: secretLabel, location: root });
		expect(parsed).not.toBeNull();
		for (const secret of [
			longToken, longToken.slice(0, 24), REFRESH_TOKEN, DPOP_KEY, SUB_VALUE, root, OWNER_EMAIL,
		]) {
			expect(parsed.label).not.toContain(secret);
		}
		expect(parsed.email).toBeNull();
		expect(parsed.label.length).toBeLessThanOrEqual(80);
		expect(parsed.label).toContain("[redacted]");

		const emailLabel = parseGoogleAiPlanCredential({ access: SECRET_TOKEN, metadata: { sub: SUB_VALUE } }, {
			rowLabel: `personal ${SECRET_TOKEN} ${OWNER_EMAIL}`, location: root,
		});
		expect(emailLabel.email).toBeNull();
		expect(emailLabel.label).not.toContain(SECRET_TOKEN);
		expect(emailLabel.label).not.toContain(OWNER_EMAIL);
		expect(emailLabel.label).toContain("o***@example.com");
	});

	test("dataHome isolates deps.env from host XDG_DATA_HOME and ignores empty/relative/file: XDG values", async () => {
		const saved = process.env.XDG_DATA_HOME;
		const hostXdg = join(root, "host-xdg");
		const isolatedHome = join(root, "isolated-home");
		const absoluteXdg = join(root, "absolute-xdg");
		await writeCredentialDb(join(hostXdg, "shuvcode", "opencode.db"), [
			dbCredentialRow({ label: "host-account", value: { metadata: { email: "host@example.com" } } }),
		]);
		await writeCredentialDb(join(isolatedHome, ".local", "share", "shuvcode", "opencode.db"), [
			dbCredentialRow({ label: "isolated-account", value: { metadata: { email: "isolated@example.com" } } }),
		]);
		await writeCredentialDb(join(absoluteXdg, "shuvcode", "opencode.db"), [
			dbCredentialRow({ label: "absolute-account", value: { metadata: { email: "absolute@example.com" } } }),
		]);
		try {
			process.env.XDG_DATA_HOME = hostXdg;
			const isolated = createGoogleAiPlanProvider({ env: {}, home: isolatedHome, now: () => NOW });
			expect((await isolated.discoverAccounts()).map(account => account.label)).toEqual(["isolated-account"]);
		} finally {
			if (saved === undefined) delete process.env.XDG_DATA_HOME;
			else process.env.XDG_DATA_HOME = saved;
		}
		for (const bad of ["", "   ", "relative/data", "./relative", "file:///tmp/data"]) {
			const fallback = createGoogleAiPlanProvider({
				env: { XDG_DATA_HOME: bad }, home: isolatedHome, now: () => NOW,
			});
			expect((await fallback.discoverAccounts()).map(account => account.label)).toEqual(["isolated-account"]);
		}
		const absolute = createGoogleAiPlanProvider({
			env: { XDG_DATA_HOME: absoluteXdg }, home: isolatedHome, now: () => NOW,
		});
		expect((await absolute.discoverAccounts()).map(account => account.label)).toEqual(["absolute-account"]);
	});

	test("rejects symlinked opencode.db and symlinked -wal/-shm siblings before opening SQLite", async () => {
		for (const kind of ["db", "wal", "shm"]) {
			const caseRoot = join(root, `symlink-${kind}`);
			const dbPath = join(caseRoot, "shuvcode", "opencode.db");
			if (kind === "db") {
				const real = join(root, `real-${kind}.db`);
				await writeCredentialDb(real, [dbCredentialRow({ label: `real-${kind}` })]);
				mkdirSync(dirname(dbPath), { recursive: true });
				symlinkSync(real, dbPath);
			} else {
				await writeCredentialDb(dbPath, [dbCredentialRow({ label: `not-${kind}` })]);
				const target = join(root, `sibling-target-${kind}`);
				writeFileSync(target, "not sqlite", { mode: 0o600 });
				symlinkSync(target, `${dbPath}-${kind}`);
			}
			const provider = createGoogleAiPlanProvider({ dataHome: caseRoot, now: () => NOW });
			expect(await provider.discoverAccounts()).toEqual([]);
			expect(await provider.discoverSources()).toEqual([]);
		}
	});

	test("reads committed WAL-mode frames accurately with .db and -wal bytes untouched", async () => {
		const caseRoot = join(root, "wal-db");
		const dbPath = join(caseRoot, "shuvcode", "opencode.db");
		mkdirSync(dirname(dbPath), { recursive: true });
		const { DatabaseSync } = await import("node:sqlite");
		const writer = new DatabaseSync(dbPath);
		try {
			writer.exec("PRAGMA journal_mode = WAL");
			writer.exec("PRAGMA wal_autocheckpoint = 0");
			writer.exec("CREATE TABLE credential (id TEXT, integration_id TEXT, label TEXT, value TEXT, time_updated INTEGER)");
			writer.prepare("INSERT INTO credential VALUES (?, ?, ?, ?, ?)").run(
				"1",
				"google-ai-plan",
				"wal-account",
				JSON.stringify(credential({ metadata: { email: "wal@example.com", sub: "wal-sub" } })),
				1,
			);
			const walPath = `${dbPath}-wal`;
			expect(statSync(walPath).size).toBeGreaterThan(0);
			const dbBefore = readFileSync(dbPath);
			const walBefore = readFileSync(walPath);
			const provider = createGoogleAiPlanProvider({ dataHome: caseRoot, now: () => NOW });
			const accounts = await provider.discoverAccounts();
			expect(accounts.map(account => account.label)).toEqual(["wal-account"]);
			expect(accounts[0].email).toBe("wal@example.com");
			expect(readFileSync(dbPath)).toEqual(dbBefore);
			expect(readFileSync(walPath)).toEqual(walBefore);
		} finally {
			writer.close();
		}
	});

	test("rejects email candidates with control chars or sanitizeText-altered values", () => {
		const control = parseGoogleAiPlanCredential(
			{ access: SECRET_TOKEN, metadata: { email: "person\x00@example.com" } },
			{ rowLabel: "work" },
		);
		expect(control.email).toBeNull();
		const scrubbed = parseGoogleAiPlanCredential({
			access: "owner@example.com",
			metadata: { email: "owner@example.com" },
		});
		expect(scrubbed.email).toBeNull();
		const tooLong = parseGoogleAiPlanCredential({
			access: SECRET_TOKEN,
			metadata: { email: `${"a".repeat(250)}@example.com` },
		});
		expect(tooLong.email).toBeNull();
	});

	test("login is refused as read-only", async () => {
		const provider = createGoogleAiPlanProvider({ dataHome: root, now: () => NOW });
		await expect(provider.login()).rejects.toThrow("Google AI Plan accounts are read-only; sign in via Shuvcode.");
	});
});

describe("Google AI Plan HTTP fetch, validation, and fallback", () => {
	test("sends the exact read-only GET request and normalizes a valid reading with model shares", async () => {
		const provider = await providerWithDb([dbCredentialRow()], {
			fetchFn: async (url, init) => {
				expect(url).toBe(GOOGLE_AI_PLAN_USAGE_URL);
				expect(init.method).toBe("GET");
				expect(init.redirect).toBe("manual");
				expect(init.headers).toEqual({
					Authorization: `Bearer ${SECRET_TOKEN}`,
					Accept: "application/json",
				});
				expect(Object.keys(init.headers).some(key => /dpop/i.test(key))).toBe(false);
				expect(init.body).toBeUndefined();
				expect(url).not.toContain("project");
				expect(url).not.toContain("model");
				return makeResponse({
					remainingPercentage: 98.7,
					resetTime: "2027-01-01T08:00:00Z",
					modelUsages: sampleModels(),
				});
			},
		});
		const [account] = await provider.discoverAccounts();
		const result = await provider.fetch(account, { now: new Date(NOW) });
		expect(result.error).toBeUndefined();
		expect(result.usage).toEqual({
			remainingPercentage: 98.7,
			resetTime: new Date(LATER).toISOString(),
			modelUsages: sampleModels(),
			observedAt: new Date(NOW).toISOString(),
		});

		const snapshot = provider.normalize(account, result, new Date(NOW));
		expect(snapshot.status).toBe("ok");
		expect(snapshot.plan).toBeNull();
		expect(snapshot.windows).toEqual([{
			id: "monthly",
			label: "Monthly",
			percentRemaining: 98.7,
			percentUsed: 1.3,
			resetsAt: new Date(LATER).toISOString(),
			windowSeconds: null,
		}]);
		expect(snapshot.extras).toEqual([
			{ id: "model-gemini-4-neon", label: "gemini-4-neon", value: "53.5%" },
			{ id: "model-gemini-4-carbon", label: "gemini-4-carbon", value: "30%" },
			{ id: "model-gemini-flash-lite-latest", label: "gemini-flash-lite-latest", value: "12.5%" },
			{ id: "model-gemini-3-5-flash-lite", label: "gemini-3.5-flash-lite", value: "4%" },
			{ id: "observed-at", label: "Observed", value: new Date(NOW).toISOString() },
		]);

		const pub = snapshotOf(snapshot);
		expect(pub).toMatchObject({ label: "work", status: "ok", plan: null, error: null });
		expect(pub.windows[0]).toEqual({
			id: "monthly",
			label: "Monthly",
			percentRemaining: 98.7,
			percentUsed: 1.3,
			resetsAt: new Date(LATER).toISOString(),
			windowSeconds: null,
		});
		for (const model of ["gemini-4-neon", "gemini-4-carbon", "gemini-3.5-flash-lite", "gemini-flash-lite-latest"]) {
			expect(pub.extras.some(extra => extra.label === model && !extra.value.includes("[redacted]"))).toBe(true);
		}
		expect(pub.extras.find(extra => extra.id === "observed-at")).toEqual({
			id: "observed-at", label: "Observed", value: new Date(NOW).toISOString(),
		});
		expect(pub.email).toBe("o***@example.com");

		const disp = toDisplaySnapshot({
			schemaVersion: 2,
			complete: true,
			providers: [{ id: "antigravity", name: "Antigravity", accounts: [snapshot] }],
		}, { showEmail: true }).providers[0].accounts[0];
		expect(disp.email).toBe(OWNER_EMAIL);
		expect(disp.extras.find(extra => extra.id === "model-gemini-flash-lite-latest")?.value).toBe("12.5%");

		const serialized = JSON.stringify([snapshot, pub, disp]);
		for (const secret of [SECRET_TOKEN, REFRESH_TOKEN, DPOP_KEY, SUB_VALUE, root, OWNER_EMAIL]) {
			if (secret === OWNER_EMAIL) continue; // `disp` intentionally reveals the email on opt-in.
			expect(serialized).not.toContain(secret);
		}
		expect(JSON.stringify(pub)).not.toContain(OWNER_EMAIL);
		expect(JSON.stringify(pub)).not.toContain(root);
	});

	test("stripGoogleAiPlanXssiPrefix handles optional prefix and XSSI payload parses", async () => {
		expect(stripGoogleAiPlanXssiPrefix(")]}'\n{\"remainingPercentage\":0}")).toBe("{\"remainingPercentage\":0}");
		expect(stripGoogleAiPlanXssiPrefix(")]}'\r\n{\"remainingPercentage\":0}")).toBe("{\"remainingPercentage\":0}");
		expect(stripGoogleAiPlanXssiPrefix("{\"remainingPercentage\":0}")).toBe("{\"remainingPercentage\":0}");

		const provider = await providerWithDb([dbCredentialRow()], {
			fetchFn: async () => makeResponse(")]}'\n" + JSON.stringify({
				remainingPercentage: 0,
				resetTime: "not-a-date",
				modelUsages: [
					{ modelId: "gemini-4-neon", usedPercentage: 100 },
					{ modelId: "bad model id", usedPercentage: 50 },
					{ modelId: "gemini-4-carbon", usedPercentage: 101 },
					{ modelId: "gemini-4-carbon", usedPercentage: -1 },
					{ modelId: "gemini-4-carbon", usedPercentage: 40 },
				],
			})),
		});
		const [account] = await provider.discoverAccounts();
		const result = await provider.fetch(account, { now: new Date(NOW) });
		expect(result.error).toBeUndefined();
		expect(result.usage.remainingPercentage).toBe(0);
		expect(result.usage.resetTime).toBeNull();
		expect(result.usage.modelUsages).toEqual([
			{ modelId: "gemini-4-neon", usedPercentage: 100 },
			{ modelId: "gemini-4-carbon", usedPercentage: 40 },
		]);
		const snapshot = provider.normalize(account, result, new Date(NOW));
		expect(snapshot.status).toBe("ok");
		expect(snapshot.windows[0]).toMatchObject({
			id: "monthly", label: "Monthly", percentRemaining: 0, percentUsed: 100, resetsAt: null, windowSeconds: null,
		});
	});

	test("rejects secret-like model IDs, adversarial extras, and scopes model-share redaction exemption to antigravity", async () => {
		const canaries = [
			"AIzaSyDummySecretTokenValue1234567890",
			"ghp_fixtureSecretTokenValue1234567890",
			"ya29.fixture-secret-token-value",
			"sk-fixture-secret-token-value",
			"0123456789abcdef0123456789abcdef",
			"a.b.c",
			"gemini..bad",
			"Gemini-4-Neon",
			"gemini_4_neon",
			"eyJhbGciOiJub25lIn0.eyJleHAiOjF9.sig",
		];
		const modelUsages = canaries.map((modelId, index) => ({ modelId, usedPercentage: 10 + index }));
		const provider = await providerWithDb([dbCredentialRow()], {
			fetchFn: async () => makeResponse({ remainingPercentage: 50, modelUsages }),
		});
		const [account] = await provider.discoverAccounts();
		const result = await provider.fetch(account, { now: new Date(NOW) });
		expect(result.usage.modelUsages).toEqual([]);
		const snapshot = provider.normalize(account, result, new Date(NOW));
		expect(snapshot.extras.filter(extra => extra.id.startsWith("model-"))).toEqual([]);
		const direct = normalizeGoogleAiPlanAccount(
			{ label: "x" },
			{ usage: { remainingPercentage: 50, modelUsages } },
			new Date(NOW),
		);
		expect(direct.extras.filter(extra => extra.id.startsWith("model-"))).toEqual([]);

		const extra = {
			id: "model-gemini-flash-lite-latest",
			label: "gemini-flash-lite-latest",
			value: "12.5%",
		};
		const projected = toPublicSnapshot({
			schemaVersion: 2,
			complete: true,
			providers: [
				{ id: "codex", name: "Codex", accounts: [{ label: "work", status: "ok", windows: [], extras: [extra] }] },
				{ id: "antigravity", name: "Antigravity", accounts: [{ label: "work", status: "ok", windows: [], extras: [extra] }] },
			],
		});
		const codexExtra = projected.providers.find(provider => provider.id === "codex").accounts[0].extras[0];
		const antigravityExtra = projected.providers.find(provider => provider.id === "antigravity").accounts[0].extras[0];
		expect(codexExtra.label).toBe("[redacted]");
		expect(antigravityExtra.label).toBe("gemini-flash-lite-latest");
		expect(antigravityExtra.value).toBe("12.5%");
	});

	test("rejects embedded long hex/opaque model IDs across normalization, cache, and projections", async () => {
		const badModel = "gemini-0123456789abcdef0123456789abcdef";
		const badExtra = { id: `model-${badModel}`.slice(0, 40), label: badModel, value: "12.5%" };
		const account = { label: "work", provider: "antigravity" };
		const normalized = normalizeGoogleAiPlanAccount(
			account,
			{ usage: { remainingPercentage: 50, modelUsages: [{ modelId: badModel, usedPercentage: 12.5 }] } },
			new Date(NOW),
		);
		expect(normalized.extras.some(extra => extra.id.startsWith("model-"))).toBe(false);
		const stored = cachedSnapshotData({ ...normalized, extras: [badExtra] });
		expect(stored.extras.some(extra => extra.id.startsWith("model-"))).toBe(false);
		const replayed = normalizeGoogleAiPlanAccount(account, {
			cached: { windows: normalized.windows, extras: [badExtra] },
			notice: "Rate limited; showing data from 1m ago",
			staleAt: new Date(NOW).toISOString(),
		}, new Date(NOW));
		expect(replayed.extras.some(extra => extra.id.startsWith("model-"))).toBe(false);
		const rawSnapshot = {
			schemaVersion: 2,
			complete: true,
			providers: [{
				id: "antigravity",
				name: "Antigravity",
				accounts: [{
					label: "work", email: null, plan: null, status: "ok", error: null,
					windows: normalized.windows, extras: [badExtra],
				}],
			}],
		};
		const pub = toPublicSnapshot(rawSnapshot);
		const disp = toDisplaySnapshot(rawSnapshot, { showEmail: true });
		for (const output of [pub, disp]) {
			expect(output.providers[0].accounts[0].extras.some(extra => extra.id.startsWith("model-"))).toBe(false);
		}
		for (const output of [stored, replayed, pub, disp]) {
			expect(JSON.stringify(output)).not.toMatch(/[0-9a-f]{16,}/i);
		}
		for (const modelId of [
			"gemini-4-neon", "gemini-4-carbon", "gemini-3.5-flash-lite",
			"gemini-flash-lite-latest", "gemini-2.5-pro-preview-06-05",
		]) {
			const ok = normalizeGoogleAiPlanAccount(
				account,
				{ usage: { remainingPercentage: 50, modelUsages: [{ modelId, usedPercentage: 1 }] } },
				new Date(NOW),
			);
			expect(ok.extras.some(extra => extra.label === modelId)).toBe(true);
		}
	});

	test("caps model extra IDs to 40 chars and deduplicates long colliding model IDs", async () => {
		const prefix = "gemini-pro-ultra-preview-2026-06-x";
		expect(prefix).toHaveLength(34);
		const firstModel = `${prefix}-a`;
		const secondModel = `${prefix}-b`;
		const provider = await providerWithDb([dbCredentialRow()], {
			fetchFn: async () => makeResponse({
				remainingPercentage: 50,
				modelUsages: [
					{ modelId: firstModel, usedPercentage: 40 },
					{ modelId: secondModel, usedPercentage: 30 },
				],
			}),
		});
		const [account] = await provider.discoverAccounts();
		const result = await provider.fetch(account, { now: new Date(NOW) });
		const snapshot = provider.normalize(account, result, new Date(NOW));
		const modelExtras = snapshot.extras.filter(extra => extra.id.startsWith("model-"));
		expect(modelExtras).toHaveLength(2);
		expect(modelExtras.map(extra => extra.label).sort()).toEqual([firstModel, secondModel].sort());
		expect(new Set(modelExtras.map(extra => extra.id)).size).toBe(2);
		for (const extra of modelExtras) expect(extra.id.length).toBeLessThanOrEqual(40);
		const pub = snapshotOf(snapshot);
		expect(pub.extras.some(extra => extra.label === firstModel)).toBe(true);
		expect(pub.extras.some(extra => extra.label === secondModel)).toBe(true);
	});

	test("preserves 100% and computes percentUsed without floating-point noise", async () => {
		for (const [remaining, expectedUsed] of [[100, 0], [99.1, 0.9], [98.7, 1.3], [0, 100]]) {
			const res = await (async () => {
				const provider = await providerWithDb([dbCredentialRow()], {
					fetchFn: async () => makeResponse({ remainingPercentage: remaining }),
				});
				const [account] = await provider.discoverAccounts();
				return provider.fetch(account, { now: new Date(NOW) });
			})();
			const snapshot = normalizeGoogleAiPlanAccount({ label: "x" }, res, new Date(NOW));
			expect(snapshot.windows[0].percentRemaining).toBe(remaining);
			expect(snapshot.windows[0].percentUsed).toBe(expectedUsed);
		}
	});

	test.each([
		["missing", {}],
		["null", { remainingPercentage: null }],
		["string", { remainingPercentage: "50" }],
		["negative", { remainingPercentage: -0.1 }],
		["over 100", { remainingPercentage: 100.1 }],
		["boolean", { remainingPercentage: true }],
		["NaN", { remainingPercentage: Number.NaN }],
		["Infinity", { remainingPercentage: Infinity }],
	])("rejects invalid remainingPercentage (%s) as UNAVAILABLE and never coerces to 0", async (_name, body) => {
		const provider = await providerWithDb([dbCredentialRow()], {
			fetchFn: async () => makeResponse(body),
		});
		const [account] = await provider.discoverAccounts();
		const result = await provider.fetch(account, { now: new Date(NOW) });
		expect(result).toEqual({ error: GOOGLE_AI_PLAN_SAFE_ERRORS.UNAVAILABLE });
		const snapshot = provider.normalize(account, result, new Date(NOW));
		expect(snapshot.status).toBe("error");
		expect(snapshot.error).toBe(GOOGLE_AI_PLAN_SAFE_ERRORS.UNAVAILABLE);
		expect(snapshot.windows).toEqual([]);

		// Direct normalization without a fetch error row also refuses invalid values.
		const direct = normalizeGoogleAiPlanAccount({ label: "x" }, { usage: body }, new Date(NOW));
		expect(direct.status).toBe("error");
		expect(direct.error).toBe(GOOGLE_AI_PLAN_SAFE_ERRORS.UNAVAILABLE);
		expect(direct.windows).toEqual([]);
	});

	test.each([
		["malformed JSON", () => makeResponse("not json " + SECRET_TOKEN)],
		["array JSON", () => makeResponse("[1, 2, 3]")],
		["oversized body", () => makeResponse("x".repeat(1024 * 1024 + 1))],
	])("rejects malformed payload (%s) without echoing body or tokens", async (_name, reply) => {
		const provider = await providerWithDb([dbCredentialRow()], {
			fetchFn: async () => reply(),
		});
		const [account] = await provider.discoverAccounts();
		const result = await provider.fetch(account, { now: new Date(NOW) });
		expect(result).toEqual({ error: GOOGLE_AI_PLAN_SAFE_ERRORS.UNAVAILABLE });
		expect(JSON.stringify(result)).not.toContain(SECRET_TOKEN);
	});

	test("rejects oversized Content-Length before reading the body and cancels it", async () => {
		let textCalls = 0;
		let cancelled = false;
		let readerCalls = 0;
		const response = {
			ok: true,
			status: 200,
			type: "basic",
			headers: {
				get: name => String(name).toLowerCase() === "content-length" ? String(1024 * 1024 + 1) : null,
			},
			text: async () => { textCalls++; return "{}"; },
			body: {
				getReader: () => { readerCalls++; throw new Error("must not stream"); },
				cancel: async () => { cancelled = true; },
			},
		};
		const provider = await providerWithDb([dbCredentialRow()], { fetchFn: async () => response });
		const [account] = await provider.discoverAccounts();
		const result = await provider.fetch(account, { now: new Date(NOW) });
		expect(result).toEqual({ error: GOOGLE_AI_PLAN_SAFE_ERRORS.UNAVAILABLE });
		expect(textCalls).toBe(0);
		expect(readerCalls).toBe(0);
		expect(cancelled).toBe(true);
	});

	test("cancels a streaming body immediately when cumulative chunks exceed 1 MiB", async () => {
		let cancelled = false;
		let reads = 0;
		let textCalls = 0;
		let releaseLockCalls = 0;
		const chunks = [new Uint8Array(600 * 1024), new Uint8Array(600 * 1024), new Uint8Array(16)];
		const response = {
			ok: true,
			status: 200,
			type: "basic",
			headers: { get: () => null },
			text: async () => { textCalls++; return "{}"; },
			body: {
				getReader() {
					return {
						async read() {
							reads++;
							const value = chunks.shift();
							return { done: value === undefined, value };
						},
						async cancel() { cancelled = true; },
						releaseLock() { releaseLockCalls++; },
					};
				},
			},
		};
		const provider = await providerWithDb([dbCredentialRow()], { fetchFn: async () => response });
		const [account] = await provider.discoverAccounts();
		const result = await provider.fetch(account, { now: new Date(NOW) });
		expect(result).toEqual({ error: GOOGLE_AI_PLAN_SAFE_ERRORS.UNAVAILABLE });
		expect(cancelled).toBe(true);
		expect(reads).toBe(2);
		expect(chunks).toHaveLength(1);
		expect(textCalls).toBe(0);
		expect(releaseLockCalls).toBe(1);
	});

	test("decodes a valid streamed response body via TextDecoder", async () => {
		const payload = Buffer.from(JSON.stringify({ remainingPercentage: 72.5 }), "utf8");
		const chunks = [new Uint8Array(payload.subarray(0, 5)), new Uint8Array(payload.subarray(5))];
		const response = {
			ok: true,
			status: 200,
			type: "basic",
			headers: { get: () => null },
			text: async () => { throw new Error("must use stream reader"); },
			body: {
				getReader() {
					return {
						async read() {
							const value = chunks.shift();
							return { done: value === undefined, value };
						},
						async cancel() {},
						releaseLock() {},
					};
				},
			},
		};
		const provider = await providerWithDb([dbCredentialRow()], { fetchFn: async () => response });
		const [account] = await provider.discoverAccounts();
		const result = await provider.fetch(account, { now: new Date(NOW) });
		expect(result.error).toBeUndefined();
		expect(result.usage.remainingPercentage).toBe(72.5);
	});

	test.each([401, 403])("HTTP %d is UNAUTHENTICATED with no stale-cache fallback", async status => {
		let reply = makeResponse({ remainingPercentage: 75 });
		const cache = new Map();
		const provider = await providerWithDb([dbCredentialRow()], {
			usageCache: cache,
			fetchFn: async () => reply,
		});
		const [account] = await provider.discoverAccounts();
		const first = await provider.fetch(account, { now: new Date(NOW) });
		expect(first.error).toBeUndefined();
		expect(cache.size).toBe(1);

		reply = makeResponse("private response body " + SECRET_TOKEN, { status });
		const result = await provider.fetch(account, { now: new Date(NOW + 60_000) });
		expect(result).toEqual({ error: GOOGLE_AI_PLAN_SAFE_ERRORS.UNAUTHENTICATED });
		expect(JSON.stringify(result)).not.toContain(SECRET_TOKEN);
		const snapshot = provider.normalize(account, result, new Date(NOW + 60_000));
		expect(snapshot.status).toBe("error");
		expect(snapshot.error).toBe(GOOGLE_AI_PLAN_SAFE_ERRORS.UNAUTHENTICATED);
		expect(snapshot.windows).toEqual([]);
		expect(snapshot.staleAt).toBeUndefined();
	});

	test("other non-2xx statuses report the status only and never use stale cache", async () => {
		let reply = makeResponse({ remainingPercentage: 75 });
		const cache = new Map();
		const provider = await providerWithDb([dbCredentialRow()], {
			usageCache: cache,
			fetchFn: async () => reply,
		});
		const [account] = await provider.discoverAccounts();
		await provider.fetch(account, { now: new Date(NOW) });

		reply = makeResponse("internal details " + SECRET_TOKEN, { status: 500 });
		const result = await provider.fetch(account, { now: new Date(NOW + 60_000) });
		expect(result).toEqual({ error: "Google AI Plan quota service returned HTTP 500" });
		expect(JSON.stringify(result)).not.toContain(SECRET_TOKEN);
		const snapshot = provider.normalize(account, result, new Date(NOW + 60_000));
		expect(snapshot.status).toBe("error");
		expect(snapshot.error).toBe("Google AI Plan quota service returned HTTP 500");
		expect(snapshot.windows).toEqual([]);
	});

	test("refuses 3xx redirects with REDIRECT and never forwards the bearer token", async () => {
		let calls = 0;
		let redirectBody;
		const cache = new Map();
		const provider = await providerWithDb([dbCredentialRow()], {
			usageCache: cache,
			fetchFn: async (url, init) => {
				calls++;
				if (calls === 1) return makeResponse({ remainingPercentage: 90 });
				expect(url).toBe(GOOGLE_AI_PLAN_USAGE_URL);
				expect(init.redirect).toBe("manual");
				redirectBody = makeResponse("", {
					status: 302,
					headers: { location: "https://evil.example/steal" },
				});
				return redirectBody;
			},
		});
		const [account] = await provider.discoverAccounts();
		await provider.fetch(account, { now: new Date(NOW) });
		const result = await provider.fetch(account, { now: new Date(NOW + 60_000) });
		expect(calls).toBe(2);
		expect(result).toEqual({ error: GOOGLE_AI_PLAN_SAFE_ERRORS.REDIRECT });
		expect(redirectBody.cancelled).toBe(true);
		const snapshot = provider.normalize(account, result, new Date(NOW + 60_000));
		expect(snapshot.status).toBe("error");
		expect(snapshot.error).toBe(GOOGLE_AI_PLAN_SAFE_ERRORS.REDIRECT);
		expect(snapshot.windows).toEqual([]);
	});

	test("expired local credential returns EXPIRED before any HTTP request, including JWT exp precedence", async () => {
		let fetched = 0;
		const expiredProvider = await providerWithDb([
			dbCredentialRow({ value: { expires: NOW - 1000 } }),
		], {
			fetchFn: async () => { fetched++; return makeResponse({ remainingPercentage: 50 }); },
		});
		const [expiredAccount] = await expiredProvider.discoverAccounts();
		const expiredResult = await expiredProvider.fetch(expiredAccount, { now: new Date(NOW) });
		expect(expiredResult).toEqual({ error: GOOGLE_AI_PLAN_SAFE_ERRORS.EXPIRED });
		expect(fetched).toBe(0);
		const expiredSnap = expiredProvider.normalize(expiredAccount, expiredResult, new Date(NOW));
		expect(expiredSnap.status).toBe("error");
		expect(expiredSnap.error).toBe(GOOGLE_AI_PLAN_SAFE_ERRORS.EXPIRED);
		expect(expiredSnap.windows).toEqual([]);

		const jwt = fakeJwt({ exp: Math.floor((NOW - 60_000) / 1000) });
		const jwtProvider = await providerWithDb([
			dbCredentialRow({ value: { access: jwt, expires: NOW + 3600_000 } }),
		], {
			fetchFn: async () => { fetched++; return makeResponse({ remainingPercentage: 50 }); },
		});
		const [jwtAccount] = await jwtProvider.discoverAccounts();
		const jwtResult = await jwtProvider.fetch(jwtAccount, { now: new Date(NOW) });
		expect(jwtResult).toEqual({ error: GOOGLE_AI_PLAN_SAFE_ERRORS.EXPIRED });
		expect(fetched).toBe(0);
	});

	test("expired credential never falls back to a cached last-good reading", async () => {
		const cache = new Map();
		const provider = await providerWithDb([dbCredentialRow()], {
			usageCache: cache,
			fetchFn: async () => makeResponse({ remainingPercentage: 80 }),
		});
		const [account] = await provider.discoverAccounts();
		await provider.fetch(account, { now: new Date(NOW) });
		expect(cache.size).toBe(1);

		const expiredAccount = { ...account, expires: NOW - 1 };
		let fetched = 0;
		const expiredProvider = await providerWithDb([dbCredentialRow()], {
			usageCache: cache,
			fetchFn: async () => { fetched++; return makeResponse({ remainingPercentage: 10 }); },
		});
		const result = await expiredProvider.fetch(expiredAccount, { now: new Date(NOW + 60_000) });
		expect(result).toEqual({ error: GOOGLE_AI_PLAN_SAFE_ERRORS.EXPIRED });
		expect(fetched).toBe(0);
		const snapshot = expiredProvider.normalize(expiredAccount, result, new Date(NOW + 60_000));
		expect(snapshot.status).toBe("error");
		expect(snapshot.error).toBe(GOOGLE_AI_PLAN_SAFE_ERRORS.EXPIRED);
		expect(snapshot.windows).toEqual([]);
		expect(snapshot.staleAt).toBeUndefined();
	});

	test("HTTP 429 retries once and falls back to cached last-good usage within 24h", async () => {
		const cache = new Map();
		const waits = [];
		const replies = [
			makeResponse({ remainingPercentage: 98.7, resetTime: "2027-01-01T08:00:00Z", modelUsages: sampleModels() }),
		];
		const provider = await providerWithDb([
			dbCredentialRow({ value: { expires: NOW + USAGE_CACHE_MAX_AGE_MS + 3600_000 } }),
		], {
			usageCache: cache,
			fetchFn: async () => replies.shift(),
			sleep: async ms => { waits.push(ms); },
		});
		const [account] = await provider.discoverAccounts();
		await provider.fetch(account, { now: new Date(NOW) });
		expect(cache.size).toBe(1);
		expect(JSON.stringify([...cache.entries()])).not.toContain(SECRET_TOKEN);
		expect(JSON.stringify([...cache.entries()])).not.toContain(SUB_VALUE);

		const later = NOW + 2 * 60 * 1000;
		replies.push(
			makeResponse("slow", { status: 429, headers: { "retry-after": "1" } }),
			makeResponse("slow", { status: 429, headers: { "retry-after": "120" } }),
		);
		const result = await provider.fetch(account, { now: new Date(later) });
		expect(waits).toEqual([1000]);
		expect(result.cached).toBeDefined();
		expect(result.notice).toBe("Rate limited; showing data from 2m ago; server asks to wait 2m");
		expect(result.staleAt).toBe(new Date(NOW).toISOString());
		const snapshot = provider.normalize(account, result, new Date(later));
		expect(snapshot.status).toBe("ok");
		expect(snapshot.staleAt).toBe(new Date(NOW).toISOString());
		expect(snapshot.error).toBe(result.notice);
		expect(snapshot.windows[0].percentRemaining).toBe(98.7);
		expect(snapshot.windows[0].percentUsed).toBe(1.3);
		expect(snapshot.extras.find(extra => extra.label === "gemini-flash-lite-latest")?.value).toBe("12.5%");

		// Past the 24h cache window the same 429 is an error, not stale data.
		replies.push(
			makeResponse("slow", { status: 429, headers: { "retry-after": "1" } }),
			makeResponse("slow", { status: 429, headers: { "retry-after": "120" } }),
		);
		const tooLate = NOW + USAGE_CACHE_MAX_AGE_MS + 1000;
		const failed = await provider.fetch(account, { now: new Date(tooLate) });
		expect(failed.error).toMatch(/Rate limited/);
		expect(failed.cached).toBeUndefined();
		const failedSnap = provider.normalize(account, failed, new Date(tooLate));
		expect(failedSnap.status).toBe("error");
		expect(failedSnap.windows).toEqual([]);
	});

	test("429 replay after resetTime drops stale model-* extras while showing Reset since last reading", async () => {
		const cache = new Map();
		const replies = [
			makeResponse({
				remainingPercentage: 80,
				resetTime: new Date(NOW + 60_000).toISOString(),
				modelUsages: sampleModels(),
			}),
		];
		const provider = await providerWithDb([dbCredentialRow()], {
			usageCache: cache,
			sleep: async () => {},
			fetchFn: async () => replies.shift(),
		});
		const [account] = await provider.discoverAccounts();
		await provider.fetch(account, { now: new Date(NOW) });
		const later = NOW + 10 * 60_000;
		replies.push(
			makeResponse("slow", { status: 429, headers: { "retry-after": "1" } }),
			makeResponse("slow", { status: 429, headers: { "retry-after": "60" } }),
		);
		const result = await provider.fetch(account, { now: new Date(later) });
		expect(result.cached).toBeDefined();
		const snapshot = provider.normalize(account, result, new Date(later));
		expect(snapshot.status).toBe("ok");
		expect(snapshot.windows[0]).toMatchObject({
			id: "monthly",
			percentRemaining: null,
			percentUsed: null,
			resetsAt: null,
			detail: "Reset since last reading",
		});
		expect(snapshot.extras.some(extra => extra.id.startsWith("model-"))).toBe(false);
		expect(snapshot.extras.find(extra => extra.id === "observed-at")).toBeDefined();
	});

	test("timeout aborts the request and network errors stay clean", async () => {
		let aborted = false;
		const timeoutProvider = await providerWithDb([dbCredentialRow()], {
			timeoutMs: 15,
			fetchFn: async (_url, init) => {
				expect(init.signal).toBeInstanceOf(AbortSignal);
				return await new Promise((_resolve, reject) => {
					init.signal.addEventListener("abort", () => {
						aborted = true;
						const error = new Error("aborted");
						error.name = "AbortError";
						reject(error);
					});
				});
			},
		});
		const [account] = await timeoutProvider.discoverAccounts();
		const timeoutResult = await timeoutProvider.fetch(account, { now: new Date(NOW) });
		expect(aborted).toBe(true);
		expect(timeoutResult).toEqual({ error: "Google AI Plan quota request timed out" });
		const timeoutSnap = timeoutProvider.normalize(account, timeoutResult, new Date(NOW));
		expect(timeoutSnap.status).toBe("error");
		expect(timeoutSnap.windows).toEqual([]);

		const networkProvider = await providerWithDb([dbCredentialRow()], {
			fetchFn: async () => { throw new Error(`ECONNRESET ${SECRET_TOKEN}`); },
		});
		const [networkAccount] = await networkProvider.discoverAccounts();
		const networkResult = await networkProvider.fetch(networkAccount, { now: new Date(NOW) });
		expect(networkResult).toEqual({ error: "Google AI Plan quota request failed" });
		expect(JSON.stringify(networkResult)).not.toContain(SECRET_TOKEN);
	});

	test("default timeout constant is 15 seconds", () => {
		expect(GOOGLE_AI_PLAN_TIMEOUT_MS).toBe(15000);
	});
});

describe("Google AI Plan combined into Antigravity", () => {
	const ANTIGRAVITY_USAGE_URL = "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary";
	const ANTIGRAVITY_BODY = {
		groups: [
			{
				id: "gemini",
				displayName: "Gemini Models",
				buckets: [
					{
						bucketId: "5h", displayName: "5h", window: "5h", remainingFraction: 0.75,
						resetTime: new Date(NOW + 5 * 3600_000).toISOString(),
					},
					{
						bucketId: "weekly", displayName: "Weekly", window: "weekly", remainingFraction: 0.6,
						resetTime: new Date(NOW + 5 * 86400_000).toISOString(),
					},
				],
			},
			{
				id: "3p",
				displayName: "Claude And GPT Models",
				buckets: [
					{
						bucketId: "5h", displayName: "5h", window: "5h", remainingFraction: 0.5,
						resetTime: new Date(NOW + 5 * 3600_000).toISOString(),
					},
					{
						bucketId: "weekly", displayName: "Weekly", window: "weekly", remainingFraction: 0.4,
						resetTime: new Date(NOW + 5 * 86400_000).toISOString(),
					},
				],
			},
		],
	};

	function antigravityRow(overrides = {}) {
		return {
			label: "personal",
			kind: "harness",
			source: join(root, "antigravity-auth.json"),
			access: "ya29.fixture-antigravity-access-token-000000",
			refresh: null,
			expires: NOW + 86400_000,
			projectId: "proj-1",
			email: OWNER_EMAIL,
			paidTier: "g1-pro-tier",
			...overrides,
		};
	}

	async function combinedSetup({
		rows = [dbCredentialRow()],
		antigravity = {},
		aiFetch,
		aiCache = new Map(),
		agFetch,
		agCache,
	} = {}) {
		if (rows) await writeCredentialDb(join(root, "shuvcode", "opencode.db"), rows);
		const clock = { now: NOW };
		const aiCalls = [];
		const provider = createAntigravityProvider({
			home: root,
			env: {},
			now: () => clock.now,
			external: () => [antigravityRow(antigravity)],
			...(agCache ? { usageCache: agCache } : {}),
			fetchFn: async (url, init) => {
				expect(url).toBe(ANTIGRAVITY_USAGE_URL);
				expect(init.method).toBe("POST");
				return agFetch ? agFetch(url, init, clock) : makeResponse(ANTIGRAVITY_BODY);
			},
			googleAiPlanDeps: {
				dataHome: root,
				now: () => clock.now,
				usageCache: aiCache,
				sleep: async () => {},
				fetchFn: async (url, init) => {
					aiCalls.push({ url, init });
					if (aiFetch) return aiFetch(url, init, clock);
					return makeResponse({
						remainingPercentage: 98.7,
						resetTime: new Date(LATER).toISOString(),
						modelUsages: sampleModels(),
					});
				},
			},
		});
		const scan = () => loadSnapshot({ providers: [provider], now: new Date(clock.now) });
		return { provider, clock, aiCalls, aiCache, scan };
	}

	test("no longer a standalone provider, CLI command, tab, shortcut, or normalizer", async () => {
		expect(allProviders.map(provider => provider.id)).not.toContain("google-ai-plan");
		expect(getProvider("google-ai-plan")).toBeNull();
		expect([...PROVIDER_ORDER]).toEqual(["codex", "claude", "grok", "antigravity", "cursor", "opencode-go", "colab"]);
		expect([...LAYOUT_PROVIDER_ORDER]).toEqual([...PROVIDER_ORDER]);
		expect(Object.hasOwn(ACCOUNT_NORMALIZERS, "google-ai-plan")).toBe(false);
		expect(ACCOUNT_NORMALIZERS.antigravity).toBe(normalizeAntigravityAccount);
		expect(TABS.map(tab => tab.id)).toEqual([null, "codex", "claude", "grok", "antigravity", "cursor", "opencode-go", "colab"]);
		expect(keyAction("8")).toBe("colab");
		expect(keyAction("9")).toBeNull();
		expect(() => parseArgs(["google-ai-plan"])).toThrow(/Unknown command: google-ai-plan/);
		expect(() => parseArgs(["google-ai-plan", "sources"])).toThrow(/Unknown command: google-ai-plan/);
		expect(helpText()).not.toContain("google-ai-plan");
		expect(helpText()).toContain("Providers: codex, claude, grok, antigravity, cursor, opencode-go, colab");

		expect(isManageable("google-ai-plan")).toBe(false);
		const fake = { id: "google-ai-plan", name: "Google AI Plan", async login() { throw new Error("must not login"); } };
		await expect(addAccount(fake, "x")).rejects.toThrow(AccountError);
		await expect(addAccount(fake, "x")).rejects.toThrow(/Google AI Plan accounts are read-only/);
		await expect(reauthAccount(fake, "x")).rejects.toThrow(/Google AI Plan accounts are read-only/);
		expect(() => renameAccount(fake, "a", "b")).toThrow(/Google AI Plan accounts are read-only/);
		expect(() => removeAccount(fake, "x")).toThrow(/Google AI Plan accounts are read-only/);
	});

	test("matches strictly by normalized lowercased email and attaches ai-plan-monthly, model extras, and observation time", async () => {
		const { provider, aiCalls, scan } = await combinedSetup({
			rows: [dbCredentialRow({
				label: `personal ${SECRET_TOKEN}`,
				value: { metadata: { email: OWNER_EMAIL.toUpperCase(), sub: SUB_VALUE } },
			})],
			antigravity: { email: OWNER_EMAIL },
		});
		const raw = await scan();
		expect(aiCalls).toHaveLength(1);
		expect(aiCalls[0].url).toBe(GOOGLE_AI_PLAN_USAGE_URL);
		expect(aiCalls[0].init.redirect).toBe("manual");

		const snapshot = toDisplaySnapshot(raw, { showEmail: true });
		expect(snapshot.providers.map(item => item.id)).toEqual(["antigravity"]);
		const account = snapshot.providers[0].accounts[0];
		expect(account.status).toBe("ok");
		expect(account.plan).toBe("Google AI Pro");
		expect(account.windows.map(window => window.id)).toEqual([
			"gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly", "ai-plan-monthly",
		]);
		expect(account.windows.find(window => window.id === "gemini-weekly")).toMatchObject({
			label: "Weekly", percentRemaining: 60, percentUsed: 40,
		});
		expect(account.windows.find(window => window.id === "3p-weekly")).toMatchObject({
			label: "Claude And GPT Models Weekly", percentRemaining: 40, percentUsed: 60,
		});
		expect(account.windows.find(window => window.id === "ai-plan-monthly")).toEqual({
			id: "ai-plan-monthly",
			label: "AI Plan Monthly",
			percentRemaining: 98.7,
			percentUsed: 1.3,
			resetsAt: new Date(LATER).toISOString(),
			windowSeconds: null,
		});
		expect(account.extras.filter(extra => extra.id.startsWith("model-"))).toEqual([
			{ id: "model-gemini-4-neon", label: "gemini-4-neon", value: "53.5%" },
			{ id: "model-gemini-4-carbon", label: "gemini-4-carbon", value: "30%" },
			{ id: "model-gemini-flash-lite-latest", label: "gemini-flash-lite-latest", value: "12.5%" },
			{ id: "model-gemini-3-5-flash-lite", label: "gemini-3.5-flash-lite", value: "4%" },
		]);
		expect(account.extras.find(extra => extra.id === "ai-plan-observed-at")).toEqual({
			id: "ai-plan-observed-at", label: "AI Plan observed", value: new Date(NOW).toISOString(),
		});
		expect(account.extras.find(extra => extra.id === "source")).toEqual({
			id: "source", label: "Source", value: "Read-only",
		});

		const pub = toPublicSnapshot(raw);
		const pubAccount = pub.providers[0].accounts[0];
		expect(pubAccount.email).toBe("o***@example.com");
		expect(pubAccount.extras.some(extra => extra.id === "model-gemini-4-neon" && extra.label === "gemini-4-neon")).toBe(true);
		expect(pubAccount.extras.some(extra => extra.id === "ai-plan-observed-at")).toBe(true);
		const pubText = JSON.stringify(pub);
		for (const secret of [SECRET_TOKEN, REFRESH_TOKEN, DPOP_KEY, SUB_VALUE, root, OWNER_EMAIL]) {
			expect(pubText).not.toContain(secret);
		}
		const dispText = JSON.stringify(snapshot);
		for (const secret of [SECRET_TOKEN, REFRESH_TOKEN, DPOP_KEY, SUB_VALUE, root]) {
			expect(dispText).not.toContain(secret);
		}
		expect(dispText).not.toMatch(/[0-9a-f]{16,}/i);
	});

	test("unmatched or email-less Antigravity accounts never attach another user's Google AI Plan reading", async () => {
		for (const antigravity of [{ email: "other@example.com" }, { email: null }]) {
			const { provider, aiCalls, scan } = await combinedSetup({ antigravity });
			const raw = await scan();
			const account = toDisplaySnapshot(raw, { showEmail: true }).providers[0].accounts[0];
			expect(account.status).toBe("ok");
			expect(account.windows.map(window => window.id)).toEqual(["gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly"]);
			expect(account.extras.some(extra => extra.id.startsWith("model-") || extra.id.startsWith("ai-plan-"))).toBe(false);
			expect(aiCalls).toHaveLength(0);
			expect(provider.id).toBe("antigravity");
		}
	});

	test("expired, 401/403, and failing Google AI Plan readings keep Antigravity ok with a safe status extra", async () => {
		const cases = [
			{
				name: "expired",
				rows: [dbCredentialRow({ value: { expires: NOW - 1000 } })],
				aiFetch: async () => { throw new Error("must not fetch an expired token"); },
				expected: "Token expired; refresh in Shuvcode",
				expectedFetches: 0,
			},
			{
				name: "401",
				rows: [dbCredentialRow()],
				aiFetch: async () => makeResponse(`unauthorized ${SECRET_TOKEN}`, { status: 401 }),
				expected: "Sign in with Shuvcode",
				expectedFetches: 1,
			},
			{
				name: "403",
				rows: [dbCredentialRow()],
				aiFetch: async () => makeResponse(`forbidden ${SECRET_TOKEN}`, { status: 403 }),
				expected: "Sign in with Shuvcode",
				expectedFetches: 1,
			},
			{
				name: "500",
				rows: [dbCredentialRow()],
				aiFetch: async () => makeResponse(`internal ${SECRET_TOKEN}`, { status: 500 }),
				expected: "Unavailable",
				expectedFetches: 1,
			},
			{
				name: "redirect",
				rows: [dbCredentialRow()],
				aiFetch: async () => makeResponse("", { status: 302, headers: { location: "https://evil.example/steal" } }),
				expected: "Unavailable",
				expectedFetches: 1,
			},
		];
		for (const item of cases) {
			const caseRoot = join(root, item.name);
			mkdirSync(caseRoot, { recursive: true });
			const savedRoot = root;
			root = caseRoot;
			try {
				const { aiCalls, scan } = await combinedSetup({ rows: item.rows, aiFetch: item.aiFetch });
				const raw = await scan();
				expect(aiCalls).toHaveLength(item.expectedFetches);
				const display = toDisplaySnapshot(raw, { showEmail: true });
				const account = display.providers[0].accounts[0];
				expect(account.status).toBe("ok");
				expect(account.error).toBeNull();
				expect(account.windows.map(window => window.id)).toEqual(["gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly"]);
				expect(account.extras.find(extra => extra.id === "ai-plan-status")).toEqual({
					id: "ai-plan-status",
					label: "AI Plan Monthly",
					value: item.expected,
				});
				expect(account.extras.some(extra => extra.id.startsWith("model-"))).toBe(false);
				const text = JSON.stringify(display);
				for (const secret of [SECRET_TOKEN, REFRESH_TOKEN, DPOP_KEY, SUB_VALUE, caseRoot]) {
					expect(text).not.toContain(secret);
				}
			} finally {
				root = savedRoot;
			}
		}
	});

	test("preserves explicit 0 remainingPercentage and refuses missing/invalid values without coercing to 0", async () => {
		const { scan } = await combinedSetup({
			aiFetch: async () => makeResponse({ remainingPercentage: 0, resetTime: "2027-01-01T08:00:00Z", modelUsages: [] }),
		});
		const raw = await scan();
		const account = toDisplaySnapshot(raw, { showEmail: true }).providers[0].accounts[0];
		expect(account.status).toBe("ok");
		expect(account.windows.find(window => window.id === "ai-plan-monthly")).toEqual({
			id: "ai-plan-monthly",
			label: "AI Plan Monthly",
			percentRemaining: 0,
			percentUsed: 100,
			resetsAt: new Date(LATER).toISOString(),
			windowSeconds: null,
		});
		expect(account.extras.some(extra => extra.id === "ai-plan-status")).toBe(false);

		const direct = normalizeAntigravityAccount(
			{ label: "direct", email: OWNER_EMAIL },
			{
				usage: {
					groups: [{
						id: "gemini", displayName: "Gemini Models",
						buckets: [{ bucketId: "weekly", displayName: "Weekly", window: "weekly", percentRemaining: 55 }],
					}],
					aiPlan: { usage: { remainingPercentage: null } },
				},
			},
			new Date(NOW),
		);
		expect(direct.status).toBe("ok");
		expect(direct.windows.map(window => window.id)).toEqual(["gemini-weekly"]);
		expect(direct.extras).toEqual([{ id: "ai-plan-status", label: "AI Plan Monthly", value: "Unavailable" }]);
	});

	test("nested 429 fallback never renews the 24h age of replayed Google AI Plan data", async () => {
		const agCache = new Map();
		const aiCache = new Map();
		let agReply = makeResponse(ANTIGRAVITY_BODY);
		let aiReply = makeResponse({
			remainingPercentage: 98.7,
			resetTime: new Date(NOW + 3 * 86400_000).toISOString(),
			modelUsages: sampleModels(),
		});
		const { clock, scan } = await combinedSetup({
			antigravity: { expires: NOW + 10 * 86400_000 },
			agCache,
			aiCache,
			agFetch: async () => agReply,
			aiFetch: async () => aiReply,
		});

		// T0: Antigravity 200 + Google AI Plan 200.
		const t0 = toDisplaySnapshot(await scan(), { showEmail: true }).providers[0].accounts[0];
		expect(t0.status).toBe("ok");
		expect(t0.windows.find(window => window.id === "ai-plan-monthly")).toMatchObject({
			percentRemaining: 98.7, percentUsed: 1.3,
			resetsAt: new Date(NOW + 3 * 86400_000).toISOString(),
		});
		expect(t0.extras.find(extra => extra.id === "model-gemini-4-neon")).toEqual({
			id: "model-gemini-4-neon", label: "gemini-4-neon", value: "53.5%",
		});
		expect(t0.extras.find(extra => extra.id === "ai-plan-observed-at")?.value).toBe(new Date(NOW).toISOString());

		// T+30m: Antigravity 200 + Google AI Plan 429 -> replayed AI Plan data stays fresh at T0 age.
		clock.now = NOW + 30 * 60_000;
		aiReply = makeResponse("slow", { status: 429, headers: { "retry-after": "120" } });
		const t30 = toDisplaySnapshot(await scan(), { showEmail: true }).providers[0].accounts[0];
		expect(t30.status).toBe("ok");
		expect(t30.windows.find(window => window.id === "ai-plan-monthly")).toMatchObject({
			percentRemaining: 98.7, percentUsed: 1.3,
			resetsAt: new Date(NOW + 3 * 86400_000).toISOString(),
		});
		expect(t30.extras.filter(extra => extra.id.startsWith("model-"))).toHaveLength(4);
		expect(t30.extras.find(extra => extra.id === "ai-plan-observed-at")?.value).toBe(new Date(NOW).toISOString());
		expect(t30.extras.find(extra => extra.id === "ai-plan-status")).toEqual({
			id: "ai-plan-status", label: "AI Plan Monthly", value: "Cached after rate limit",
		});
		expect(agCache.size).toBe(1);

		// T+24h15m: Antigravity 429 replays its T+30m cache (23h45m old), but the
		// embedded AI Plan data is 24h15m old and must be dropped.
		clock.now = NOW + 24 * 60 * 60_000 + 15 * 60_000;
		agReply = makeResponse("slow", { status: 429, headers: { "retry-after": "120" } });
		const t24 = toDisplaySnapshot(await scan(), { showEmail: true }).providers[0].accounts[0];
		expect(t24.status).toBe("ok");
		expect(t24.staleAt).toBe(new Date(NOW + 30 * 60_000).toISOString());
		expect(t24.windows.map(window => window.id)).toEqual([
			"gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly",
		]);
		expect(t24.windows.find(window => window.id === "gemini-weekly")).toMatchObject({
			label: "Weekly", percentRemaining: 60, percentUsed: 40,
		});
		expect(t24.windows.some(window => window.id === "ai-plan-monthly")).toBe(false);
		expect(t24.extras.some(extra => extra.id.startsWith("model-"))).toBe(false);
		expect(t24.extras.some(extra => extra.id === "ai-plan-observed-at" || extra.id === "ai-plan-status")).toBe(false);

		// Direct nested replay older than 24h emits only the safe unavailable status.
		const aged = normalizeAntigravityAccount(
			{ label: "aged", email: OWNER_EMAIL },
			{
				usage: {
					groups: [{
						id: "gemini", displayName: "Gemini Models",
						buckets: [{ bucketId: "weekly", displayName: "Weekly", window: "weekly", percentRemaining: 55 }],
					}],
					aiPlan: {
						cached: {
							windows: [{
								id: "monthly", label: "Monthly", percentRemaining: 50, percentUsed: 50,
								resetsAt: new Date(NOW + 3 * 86400_000).toISOString(), windowSeconds: null,
							}],
							extras: [
								{ id: "model-gemini-4-neon", label: "gemini-4-neon", value: "53.5%" },
								{ id: "observed-at", label: "Observed", value: new Date(NOW).toISOString() },
							],
						},
						notice: "Rate limited; showing data from 24h ago",
						staleAt: new Date(NOW).toISOString(),
					},
				},
			},
			new Date(NOW + 24 * 60 * 60_000 + 15 * 60_000),
		);
		expect(aged.status).toBe("ok");
		expect(aged.windows.map(window => window.id)).toEqual(["gemini-weekly"]);
		expect(aged.extras).toEqual([{ id: "ai-plan-status", label: "AI Plan Monthly", value: "Unavailable" }]);
	});

	test("429 cache replay before and after resetTime works on the combined Antigravity card", async () => {
		const aiCache = new Map();
		let reply = makeResponse({
			remainingPercentage: 80,
			resetTime: new Date(NOW + 10 * 60_000).toISOString(),
			modelUsages: sampleModels(),
		});
		const { clock, scan } = await combinedSetup({
			aiCache,
			aiFetch: async () => reply,
		});

		const first = toDisplaySnapshot(await scan(), { showEmail: true }).providers[0].accounts[0];
		expect(first.status).toBe("ok");
		expect(first.windows.find(window => window.id === "ai-plan-monthly")).toMatchObject({
			percentRemaining: 80, percentUsed: 20, resetsAt: new Date(NOW + 10 * 60_000).toISOString(),
		});
		expect(first.extras.filter(extra => extra.id.startsWith("model-"))).toHaveLength(4);
		expect(aiCache.size).toBe(1);

		// Persistent 429 (long Retry-After, no immediate retry) before resetTime.
		reply = makeResponse("slow", { status: 429, headers: { "retry-after": "120" } });
		clock.now = NOW + 60_000;
		const beforeReset = toDisplaySnapshot(await scan(), { showEmail: true }).providers[0].accounts[0];
		expect(beforeReset.status).toBe("ok");
		expect(beforeReset.error).toBeNull();
		expect(beforeReset.windows.find(window => window.id === "ai-plan-monthly")).toMatchObject({
			percentRemaining: 80, percentUsed: 20, resetsAt: new Date(NOW + 10 * 60_000).toISOString(),
		});
		expect(beforeReset.windows.find(window => window.id === "ai-plan-monthly").detail).toBeUndefined();
		expect(beforeReset.extras.filter(extra => extra.id.startsWith("model-"))).toHaveLength(4);
		expect(beforeReset.extras.find(extra => extra.id === "ai-plan-observed-at")?.value).toBe(new Date(NOW).toISOString());

		// Past resetTime the replayed monthly window resets and stale model shares drop.
		clock.now = NOW + 20 * 60_000;
		const afterReset = toDisplaySnapshot(await scan(), { showEmail: true }).providers[0].accounts[0];
		expect(afterReset.status).toBe("ok");
		expect(afterReset.error).toBeNull();
		expect(afterReset.windows.find(window => window.id === "ai-plan-monthly")).toMatchObject({
			id: "ai-plan-monthly",
			label: "AI Plan Monthly",
			percentRemaining: null,
			percentUsed: null,
			resetsAt: null,
			detail: "Reset since last reading",
		});
		expect(afterReset.extras.some(extra => extra.id.startsWith("model-"))).toBe(false);
		expect(afterReset.extras.find(extra => extra.id === "ai-plan-observed-at")?.value).toBe(new Date(NOW).toISOString());
		expect(afterReset.windows.map(window => window.id)).toEqual([
			"gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly", "ai-plan-monthly",
		]);
	});

	test("Antigravity 429 replay keeps the combined ai-plan-monthly window and drops model extras after its reset", async () => {
		const agCache = new Map();
		let agReply = makeResponse(ANTIGRAVITY_BODY);
		const { clock, scan } = await combinedSetup({
			agCache,
			agFetch: async () => agReply,
			aiFetch: async () => makeResponse({
				remainingPercentage: 80,
				resetTime: new Date(NOW + 10 * 60_000).toISOString(),
				modelUsages: sampleModels(),
			}),
		});

		const first = toDisplaySnapshot(await scan(), { showEmail: true }).providers[0].accounts[0];
		expect(first.status).toBe("ok");
		expect(first.windows.map(window => window.id)).toContain("ai-plan-monthly");
		expect(first.extras.filter(extra => extra.id.startsWith("model-"))).toHaveLength(4);
		expect(agCache.size).toBe(1);

		agReply = makeResponse("rate limited", { status: 429, headers: { "retry-after": "120" } });
		clock.now = NOW + 60_000;
		const beforeReset = toDisplaySnapshot(await scan(), { showEmail: true }).providers[0].accounts[0];
		expect(beforeReset.status).toBe("ok");
		expect(beforeReset.staleAt).toBe(new Date(NOW).toISOString());
		expect(beforeReset.windows.find(window => window.id === "ai-plan-monthly")).toMatchObject({
			percentRemaining: 80, percentUsed: 20, resetsAt: new Date(NOW + 10 * 60_000).toISOString(),
		});
		expect(beforeReset.extras.filter(extra => extra.id.startsWith("model-"))).toHaveLength(4);
		expect(beforeReset.extras.find(extra => extra.id === "ai-plan-observed-at")?.value).toBe(new Date(NOW).toISOString());

		clock.now = NOW + 20 * 60_000;
		const afterReset = toDisplaySnapshot(await scan(), { showEmail: true }).providers[0].accounts[0];
		expect(afterReset.status).toBe("ok");
		const resetWindow = afterReset.windows.find(window => window.id === "ai-plan-monthly");
		expect(resetWindow).toMatchObject({
			percentRemaining: null, percentUsed: null, resetsAt: null, detail: "Reset since last reading",
		});
		expect(afterReset.extras.some(extra => extra.id.startsWith("model-"))).toBe(false);
		expect(afterReset.extras.find(extra => extra.id === "ai-plan-observed-at")?.value).toBe(new Date(NOW).toISOString());
	});

	test("accepts an explicitly injected googleAiPlan helper instance", async () => {
		await writeCredentialDb(join(root, "shuvcode", "opencode.db"), [dbCredentialRow()]);
		const calls = [];
		const helper = createGoogleAiPlanProvider({
			dataHome: root,
			now: () => NOW,
			usageCache: new Map(),
			fetchFn: async () => {
				calls.push("ai");
				return makeResponse({
					remainingPercentage: 42,
					resetTime: new Date(LATER).toISOString(),
					modelUsages: [{ modelId: "gemini-4-neon", usedPercentage: 10 }],
				});
			},
		});
		const provider = createAntigravityProvider({
			home: root,
			env: {},
			now: () => NOW,
			external: () => [antigravityRow()],
			fetchFn: async () => makeResponse(ANTIGRAVITY_BODY),
			googleAiPlan: helper,
		});
		const account = toDisplaySnapshot(await loadSnapshot({ providers: [provider], now: new Date(NOW) }), { showEmail: true })
			.providers[0].accounts[0];
		expect(calls).toEqual(["ai"]);
		expect(account.windows.find(window => window.id === "ai-plan-monthly")).toMatchObject({
			percentRemaining: 42, percentUsed: 58,
		});
		expect(account.extras).toContainEqual({ id: "model-gemini-4-neon", label: "gemini-4-neon", value: "10%" });
	});

	test("projects valid antigravity model extras, drops invalid/hex extras, and redacts secrets and paths", () => {
		const badModel = "gemini-0123456789abcdef0123456789abcdef";
		const rawSnapshot = {
			schemaVersion: 2,
			complete: true,
			providers: [{
				id: "antigravity",
				name: "Antigravity",
				accounts: [{
					label: "work",
					email: OWNER_EMAIL,
					plan: "Google AI Pro",
					status: "ok",
					error: null,
					windows: [{
						id: "ai-plan-monthly", label: "AI Plan Monthly",
						percentRemaining: 50, percentUsed: 50, resetsAt: null, windowSeconds: null,
					}],
					extras: [
						{ id: "model-gemini-4-neon", label: "gemini-4-neon", value: "12.5%" },
						{ id: `model-${badModel}`.slice(0, 40), label: badModel, value: "12.5%" },
						{ id: "model-ghp_secret", label: "ghp_fixtureSecretTokenValue1234567890", value: "10%" },
						{ id: "other", label: `path ${root} token ${SECRET_TOKEN}`, value: `${REFRESH_TOKEN} ${DPOP_KEY} ${SUB_VALUE}` },
					],
				}],
			}],
		};
		const pub = toPublicSnapshot(rawSnapshot);
		const disp = toDisplaySnapshot(rawSnapshot, { showEmail: true });
		for (const output of [pub, disp]) {
			const account = output.providers[0].accounts[0];
			expect(account.extras.filter(extra => extra.id.startsWith("model-"))).toEqual([
				{ id: "model-gemini-4-neon", label: "gemini-4-neon", value: "12.5%" },
			]);
			const text = JSON.stringify(output);
			for (const secret of [SECRET_TOKEN, REFRESH_TOKEN, DPOP_KEY, SUB_VALUE, root, badModel]) {
				expect(text).not.toContain(secret);
			}
			expect(JSON.stringify(account.extras)).not.toMatch(/[0-9a-f]{16,}/i);
		}
		expect(pub.providers[0].accounts[0].email).toBe("o***@example.com");
		expect(JSON.stringify(pub)).not.toContain(OWNER_EMAIL);
	});

	test("antigravity sources include read-only google-ai-plan harness sources when active and never leak secrets", async () => {
		const { provider } = await combinedSetup();
		const sources = await provider.discoverSources();
		expect(sources).toHaveLength(2);
		expect(sources[0]).toMatchObject({
			provider: "antigravity", label: "personal", kind: "harness", writable: false,
		});
		const aiSource = sources.find(source => source.location.endsWith("opencode.db"));
		expect(aiSource).toMatchObject({
			provider: "antigravity",
			label: "work",
			kind: "harness",
			location: join(root, "shuvcode", "opencode.db"),
			writable: false,
		});
		expect(aiSource.identityKey).toMatch(/^sub:[0-9a-f]{64}$/);
		expect(Object.keys(aiSource).sort()).toEqual([
			"identityKey", "kind", "label", "location", "provider", "writable",
		]);
		const text = JSON.stringify(sources);
		for (const secret of [SECRET_TOKEN, REFRESH_TOKEN, DPOP_KEY, SUB_VALUE]) {
			expect(text).not.toContain(secret);
		}

		// Isolated injected deps without an explicit Google AI Plan helper omit companion sources.
		const isolated = createAntigravityProvider({
			home: root,
			env: {},
			now: () => NOW,
			external: () => [antigravityRow()],
			fetchFn: async () => makeResponse(ANTIGRAVITY_BODY),
		});
		const isolatedSources = await isolated.discoverSources();
		expect(isolatedSources).toHaveLength(1);
		expect(isolatedSources[0].provider).toBe("antigravity");
	});

	test("test isolation: injected Antigravity deps never read the host google-ai-plan stores", async () => {
		const originalDiscoverAccounts = googleAiPlan.discoverAccounts;
		const originalDiscoverSources = googleAiPlan.discoverSources;
		let calls = 0;
		googleAiPlan.discoverAccounts = async () => { calls++; throw new Error("host google-ai-plan discovery must not run"); };
		googleAiPlan.discoverSources = async () => { calls++; throw new Error("host google-ai-plan sources must not run"); };
		try {
			const provider = createAntigravityProvider({
				home: root,
				env: {},
				now: () => NOW,
				external: () => [antigravityRow()],
				fetchFn: async () => makeResponse(ANTIGRAVITY_BODY),
			});
			const snapshot = toDisplaySnapshot(await loadSnapshot({ providers: [provider], now: new Date(NOW) }), { showEmail: true });
			const account = snapshot.providers[0].accounts[0];
			expect(account.status).toBe("ok");
			expect(account.windows.map(window => window.id)).toEqual(["gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly"]);
			expect(account.extras.some(extra => extra.id.startsWith("model-") || extra.id.startsWith("ai-plan-"))).toBe(false);
			const sources = await provider.discoverSources();
			expect(sources).toHaveLength(1);
			expect(calls).toBe(0);
		} finally {
			googleAiPlan.discoverAccounts = originalDiscoverAccounts;
			googleAiPlan.discoverSources = originalDiscoverSources;
		}
	});

	test("combined Antigravity card renders AI Plan Monthly and extras in compact, static, JSON, and watch views", async () => {
		const { provider, scan } = await combinedSetup();
		const raw = await scan();
		const snapshot = toDisplaySnapshot(raw, { showEmail: true });
		const account = snapshot.providers[0].accounts[0];
		expect(snapshot.providers[0].id).toBe("antigravity");
		expect(account.windows.find(window => window.id === "ai-plan-monthly")?.label).toBe("AI Plan Monthly");
		expect(summaryPercents({
			providerId: "antigravity", kind: "account", account: { windows: account.windows },
		})).toEqual([{ label: "", percent: 60 }]);

		const compact = renderCompact(snapshot, { now: NOW, color: false }).join("\n");
		expect(compact).toContain("AI Plan Monthly:");
		expect(compact).toContain("gemini-4-neon: 53.5%");
		expect(compact).toContain("AI Plan observed:");
		expect(compact).not.toContain(SECRET_TOKEN);

		const wide = renderStatic(snapshot, { cols: 200, rows: 40, now: NOW, color: false }).join("\n");
		expect(wide).toContain("AI Plan Monthly");
		expect(wide).toContain("gemini-4-neon");
		expect(wide).not.toContain(SECRET_TOKEN);

		const watch = renderShell({
			snapshot,
			providerFilter: null,
			selected: "antigravity:personal",
			showEmail: false,
			showHelp: false,
			showUpNext: false,
			loading: false,
			error: null,
			lastUpdatedAt: new Date(NOW).toISOString(),
			nextRefreshAt: NOW + 60_000,
			interval: 60,
		}, { cols: 140, rows: 34 }, { now: NOW, color: false }).lines.join("\n");
		expect(watch).toContain("AI Plan Monthly");
		expect(watch).toContain("gemini-4-neon");
		expect(watch).toContain("AI Plan observed");

		let jsonOut = "";
		await runCli(["antigravity", "--json"], {
			providers: [provider],
			output: { columns: 120, isTTY: false, write(value) { jsonOut += value; } },
			errorOutput: { write() {} },
			loadSnapshot: options => loadSnapshot({ ...options, now: new Date(NOW) }),
		});
		const json = JSON.parse(jsonOut);
		expect(json.providers.map(item => item.id)).toEqual(["antigravity"]);
		expect(json.providers[0].accounts[0].windows.some(window => window.id === "ai-plan-monthly")).toBe(true);
		expect(jsonOut).not.toContain(SECRET_TOKEN);
		expect(jsonOut).not.toContain(root);
	});
});
