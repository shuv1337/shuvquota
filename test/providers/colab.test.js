import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	COLAB_CCU_INFO_URL,
	COLAB_CLIENT_AGENT,
	COLAB_DISABLE_KEYRING_ENV,
	COLAB_KEYRING_LOCATION,
	COLAB_SUBSCRIPTION_URL,
	createColabProvider,
	fetchColabUsage,
	parseColabKeyringEntry,
	readColabKeyring,
	resolveColabTokenFile,
	stripColabXssiPrefix,
} from "../../lib/providers/colab.js";
import { allProviders, getProvider } from "../../lib/providers/index.js";
import { loadSnapshot } from "../../lib/quota.js";
import {
	COLAB_EXPIRY_EXTRA,
	COLAB_SAFE_ERRORS,
	COLAB_WINDOW_ID,
	COLAB_WINDOW_LABEL,
	cachedSnapshotData,
	formatCanonicalDecimal,
	isCanonicalComputeUnitsWindow,
	normalizeColabAccount,
	toDisplaySnapshot,
	toPublicSnapshot,
} from "../../lib/snapshot.js";
import { createUsageCache, resolveUsageCacheFile, usageCacheKey, USAGE_CACHE_MAX_AGE_MS } from "../../lib/usage-cache.js";
import { parseArgs, runCli, helpText } from "../../lib/cli.js";
import { formatBalanceDisplay, renderCompact, renderStatic } from "../../lib/tui/render.js";
import { actionHint, renderShell, TABS } from "../../lib/tui/shell.js";
import { cellWidth, stripAnsi } from "../../lib/tui/width.js";
import { keyAction } from "../../lib/tui/terminal.js";
import { openManage } from "../../lib/tui/manage.js";

const NOW = Date.parse("2026-12-24T18:00:00.000Z");
const SECRET_TOKEN = "ya29.fixture-colab-secret-token-value-1234567890";
const SECOND_TOKEN = "ya29.fixture-colab-second-token-value-9876543210";

let root;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "shuvquota-colab-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function writeTokenFile(filePath, payload, mode = 0o600) {
	mkdirSync(join(filePath, ".."), { recursive: true });
	const raw = typeof payload === "string" ? payload : JSON.stringify(payload);
	writeFileSync(filePath, raw, { mode });
	chmodSync(filePath, mode);
	return raw;
}

function defaultTokenPath(home = root) {
	return join(home, ".config", "shuvquota", "colab-access-token.json");
}

function makeResponse(body, { status = 200, headers = {}, type = "basic" } = {}) {
	const text = typeof body === "string" ? body : JSON.stringify(body);
	const map = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
	let cancelled = false;
	return {
		ok: status >= 200 && status < 300,
		status,
		type,
		headers: { get: name => map.get(String(name).toLowerCase()) ?? null },
		text: async () => text,
		body: { cancel: async () => { cancelled = true; } },
		get cancelled() { return cancelled; },
	};
}

describe("Colab token file discovery and security", () => {
	test("default path honors XDG_CONFIG_HOME and COLAB_ACCESS_TOKEN_FILE (with ~/ expansion)", () => {
		expect(resolveColabTokenFile({}, "/home/tester")).toEqual({
			path: "/home/tester/.config/shuvquota/colab-access-token.json",
			configured: false,
		});
		expect(resolveColabTokenFile({ XDG_CONFIG_HOME: "/etc/xdg-custom" }, "/home/tester")).toEqual({
			path: "/etc/xdg-custom/shuvquota/colab-access-token.json",
			configured: false,
		});
		expect(resolveColabTokenFile({ COLAB_ACCESS_TOKEN_FILE: "~/secrets/colab.json" }, "/home/tester")).toEqual({
			path: "/home/tester/secrets/colab.json",
			configured: true,
		});
	});

	test("unconfigured missing default file returns empty accounts and sources cleanly", async () => {
		const provider = createColabProvider({ home: root, env: {} });
		expect(await provider.discoverSources()).toEqual([]);
		expect(await provider.discoverAccounts()).toEqual([]);
	});

	test("explicit missing COLAB_ACCESS_TOKEN_FILE reports safe setup error without leaking path", async () => {
		const missing = join(root, "private", "missing-colab.json");
		const provider = createColabProvider({ home: root, env: { COLAB_ACCESS_TOKEN_FILE: missing } });
		const snapshot = toDisplaySnapshot(await loadSnapshot({ providers: [provider], now: new Date(NOW) }));
		expect(snapshot.providers[0].error).toBe(COLAB_SAFE_ERRORS.FILE_NOT_FOUND);
		expect(JSON.stringify(snapshot)).not.toContain(missing);
		// Explicit sources command still reveals the configured path.
		const sources = await provider.discoverSources();
		expect(sources).toEqual([{
			provider: "colab",
			label: "default",
			kind: "harness",
			location: missing,
			identityKey: null,
			writable: false,
		}]);
	});

	test.each([0o644, 0o660, 0o604, 0o400, 0o700])("rejects non-0600 file mode %o before reading contents", async mode => {
		const file = defaultTokenPath();
		const before = writeTokenFile(file, { accessToken: SECRET_TOKEN, label: "personal" }, mode);
		let fetched = 0;
		const provider = createColabProvider({
			home: root, env: {},
			fetchFn: async () => { fetched++; throw new Error("must not fetch"); },
		});
		const snapshot = toPublicSnapshot(await loadSnapshot({ providers: [provider], now: new Date(NOW) }));
		expect(snapshot.providers[0].error).toBe(COLAB_SAFE_ERRORS.BAD_MODE);
		expect(fetched).toBe(0);
		expect(JSON.stringify(snapshot)).not.toContain(SECRET_TOKEN);
		expect(JSON.stringify(snapshot)).not.toContain(file);
		expect(readFileSync(file, "utf8")).toBe(before);
	});

	test("rejects symlinks and directories with safe setup error", async () => {
		const target = join(root, "real-token.json");
		writeTokenFile(target, { accessToken: SECRET_TOKEN }, 0o600);
		const link = join(root, "link-token.json");
		symlinkSync(target, link);
		const provider = createColabProvider({ home: root, env: { COLAB_ACCESS_TOKEN_FILE: link } });
		const snapLink = toPublicSnapshot(await loadSnapshot({ providers: [provider], now: new Date(NOW) }));
		expect(snapLink.providers[0].error).toBe(COLAB_SAFE_ERRORS.NOT_REGULAR_FILE);
		expect(JSON.stringify(snapLink)).not.toContain(link);

		const dirPath = join(root, "dir-token");
		mkdirSync(dirPath, { mode: 0o600 });
		const dirProvider = createColabProvider({ home: root, env: { COLAB_ACCESS_TOKEN_FILE: dirPath } });
		const snapDir = toPublicSnapshot(await loadSnapshot({ providers: [dirProvider], now: new Date(NOW) }));
		expect(snapDir.providers[0].error).toBe(COLAB_SAFE_ERRORS.NOT_REGULAR_FILE);
	});

	test.each([
		["not json {" + SECRET_TOKEN, "malformed JSON"],
		[JSON.stringify([]), "array root"],
		[JSON.stringify({}), "missing accessToken"],
		[JSON.stringify({ accessToken: "   " }), "blank accessToken"],
		[JSON.stringify({ accessToken: "bad\ntoken" }), "control char in token"],
		[JSON.stringify({ accessToken: SECRET_TOKEN, expiresAt: "not-a-date" }), "invalid expiresAt"],
		[JSON.stringify({ accessToken: SECRET_TOKEN, expiresAt: -10 }), "negative expiresAt"],
	])("rejects invalid file (%s / %s) without echoing contents or secrets", async raw => {
		const file = defaultTokenPath();
		writeTokenFile(file, raw, 0o600);
		const provider = createColabProvider({ home: root, env: {} });
		const snapshot = toPublicSnapshot(await loadSnapshot({ providers: [provider], now: new Date(NOW) }));
		expect(snapshot.providers[0].error).toBe(COLAB_SAFE_ERRORS.MALFORMED_FILE);
		expect(JSON.stringify(snapshot)).not.toContain(SECRET_TOKEN);
		expect(JSON.stringify(snapshot)).not.toContain(file);
	});

	test("multi-account file keeps physical source duplicates and dedupes accounts without exposing tokens", async () => {
		const file = defaultTokenPath();
		writeTokenFile(file, {
			accounts: [
				{ label: "work", email: "alice@example.com", accessToken: SECRET_TOKEN },
				{ label: "work-dup", email: "ALICE@example.com", accessToken: SECOND_TOKEN },
				{ label: "anon", access_token: SECOND_TOKEN },
			],
		}, 0o600);
		const provider = createColabProvider({ home: root, env: {} });
		const sources = await provider.discoverSources();
		expect(sources).toHaveLength(3);
		expect(sources.map(s => [s.label, s.kind, s.writable, s.location])).toEqual([
			["work", "harness", false, file],
			["work-dup", "harness", false, file],
			["anon", "harness", false, file],
		]);
		expect(JSON.stringify(sources)).not.toContain(SECRET_TOKEN);
		expect(JSON.stringify(sources)).not.toContain(SECOND_TOKEN);
		const accounts = await provider.discoverAccounts();
		expect(accounts.map(a => a.label)).toEqual(["work", "anon"]);
	});

	test("scrubs known credential values embedded in source labels while keeping explicit source path", async () => {
		const file = defaultTokenPath();
		writeTokenFile(file, {
			accounts: [
				{ label: `personal ${SECRET_TOKEN}`, accessToken: SECRET_TOKEN },
				{ label: `cross ${SECRET_TOKEN} ${SECOND_TOKEN}`, accessToken: SECOND_TOKEN },
			],
		}, 0o600);
		const provider = createColabProvider({ home: root, env: {} });
		const sources = await provider.discoverSources();
		expect(sources.map(s => [s.label, s.location])).toEqual([
			["personal [redacted]", file],
			["cross [redacted]", file],
		]);
		expect(JSON.stringify(sources)).not.toContain(SECRET_TOKEN);
		expect(JSON.stringify(sources)).not.toContain(SECOND_TOKEN);

		let cliOut = "";
		await runCli(["colab", "sources", "--json"], {
			providers: [provider],
			output: { write(v) { cliOut += v; } },
			errorOutput: { write() {} },
		});
		expect(cliOut).toContain(file);
		expect(cliOut).not.toContain(SECRET_TOKEN);
		expect(cliOut).not.toContain(SECOND_TOKEN);
	});

	test("never overwrites token file when COLAB_ACCESS_TOKEN_FILE matches persistent usage cache (direct, symlinked parent, or lock)", async () => {
		const stateDir = join(root, "state");
		const cacheFile = resolveUsageCacheFile({ XDG_STATE_HOME: stateDir }, root, "colab");
		const tokenBytes = writeTokenFile(cacheFile, { label: "colliding", accessToken: SECRET_TOKEN }, 0o600);

		const symlinkParent = join(root, "state-alias");
		symlinkSync(join(stateDir, "shuvquota"), symlinkParent);
		const aliasedTokenFile = join(symlinkParent, "colab-usage.json");

		for (const tokenPath of [cacheFile, aliasedTokenFile]) {
			const env = { XDG_STATE_HOME: stateDir, COLAB_ACCESS_TOKEN_FILE: tokenPath };
			let calls = 0;
			const provider = createColabProvider({
				home: root, env, now: () => NOW,
				sleep: async () => {},
				fetchFn: async url => {
					calls++;
					if (calls <= 2) {
						return url === COLAB_CCU_INFO_URL
							? makeResponse({ currentBalance: 77.5 })
							: makeResponse({ tier: "SUBSCRIPTION_TIER_PRO" });
					}
					return makeResponse("rate limited", { status: 429, headers: { "retry-after": "120" } });
				},
			});
			const snap = await loadSnapshot({ providers: [provider], now: new Date(NOW) });
			expect(snap.providers[0].accounts[0].status).toBe("ok");
			expect(snap.providers[0].accounts[0].windows[0].detail).toBe("77.5 CU");
			// Exact token file bytes and mode MUST remain untouched!
			expect(readFileSync(cacheFile, "utf8")).toBe(tokenBytes);
			expect(statSync(cacheFile).mode & 0o777).toBe(0o600);
			// In-memory cache still serves 429 fallback within the process without touching disk.
			const snap429 = await loadSnapshot({ providers: [provider], now: new Date(NOW + 60_000) });
			expect(snap429.providers[0].accounts[0].status).toBe("ok");
			expect(snap429.providers[0].accounts[0].windows[0].detail).toBe("77.5 CU");
			expect(readFileSync(cacheFile, "utf8")).toBe(tokenBytes);
		}

		// Lock file collision also preserves exact bytes.
		const lockFile = `${cacheFile}.lock`;
		const lockTokenBytes = writeTokenFile(lockFile, { label: "lock-collide", accessToken: SECOND_TOKEN }, 0o600);
		const lockProvider = createColabProvider({
			home: root,
			env: { XDG_STATE_HOME: stateDir, COLAB_ACCESS_TOKEN_FILE: lockFile },
			now: () => NOW,
			fetchFn: async url => url === COLAB_CCU_INFO_URL
				? makeResponse({ currentBalance: 12 })
				: makeResponse({}),
		});
		const lockSnap = await loadSnapshot({ providers: [lockProvider], now: new Date(NOW) });
		expect(lockSnap.providers[0].accounts[0].windows[0].detail).toBe("12 CU");
		expect(readFileSync(lockFile, "utf8")).toBe(lockTokenBytes);
		expect(statSync(lockFile).mode & 0o777).toBe(0o600);
	});

	test("guards Colab token file against Claude cache override and explicit injected file-backed caches", async () => {
		const tokenFile = join(root, "tokens", "colab.json");
		const tokenBytes = writeTokenFile(tokenFile, { label: "guarded", accessToken: SECRET_TOKEN }, 0o600);
		const parentAlias = join(root, "tokens-alias");
		symlinkSync(join(root, "tokens"), parentAlias);
		const assertIntact = () => { expect(readFileSync(tokenFile, "utf8")).toBe(tokenBytes); expect(statSync(tokenFile).mode & 0o777).toBe(0o600); };

		// (a) Claude cache override matching COLAB_ACCESS_TOKEN_FILE (direct and parent symlink) stays in memory.
		for (const claudeOverride of [tokenFile, join(parentAlias, "colab.json")]) {
			const cache = createUsageCache({ provider: "claude", home: root, env: { SHUVQUOTA_CLAUDE_USAGE_CACHE: claudeOverride, COLAB_ACCESS_TOKEN_FILE: tokenFile } });
			const key = usageCacheKey("claude", "acct-1");
			cache.set(key, { data: { windows: [{ id: "session", label: "Session", percentUsed: 20, percentRemaining: 80 }], extras: [] }, at: NOW });
			expect(cache.get(key)?.data.windows[0].percentRemaining).toBe(80);
			assertIntact();
		}

		// (b) Explicit injected createUsageCache({ file: tokenFile, provider: "colab" }) keeps memory fallback without overwriting tokenFile.
		let calls = 0;
		const provider = createColabProvider({
			tokenFile, usageCache: createUsageCache({ file: tokenFile, provider: "colab", env: {} }),
			now: () => NOW, sleep: async () => {},
			fetchFn: async url => ++calls <= 2
				? (url === COLAB_CCU_INFO_URL ? makeResponse({ currentBalance: 55.25 }) : makeResponse({ tier: "SUBSCRIPTION_TIER_PRO" }))
				: makeResponse("rate limited", { status: 429, headers: { "retry-after": "120" } }),
		});
		expect((await loadSnapshot({ providers: [provider], now: new Date(NOW) })).providers[0].accounts[0].windows[0].detail).toBe("55.25 CU");
		assertIntact();
		const replay = (await loadSnapshot({ providers: [provider], now: new Date(NOW + 60_000) })).providers[0].accounts[0];
		expect([replay.status, replay.windows[0].detail]).toEqual(["ok", "55.25 CU"]);
		assertIntact();
	});

	test("guards injected alias/../data against overwriting real/data or reclaiming stale real/data.lock", async () => {
		const realDir = join(root, "real");
		const childDir = join(realDir, "child");
		mkdirSync(childDir, { recursive: true });
		const alias = join(root, "alias");
		symlinkSync(childDir, alias);
		const injectedCachePath = `${alias}/../data`;

		for (const [name, tokenFile, ageStale] of [
			["data", join(realDir, "data"), false],
			["stale-lock", join(realDir, "data.lock"), true],
		]) {
			const tokenBytes = writeTokenFile(tokenFile, { label: name, accessToken: SECRET_TOKEN }, 0o600);
			if (ageStale) {
				const staleTime = (Date.now() - 20_000) / 1000;
				utimesSync(tokenFile, staleTime, staleTime);
			}
			let calls = 0;
			const provider = createColabProvider({
				tokenFile,
				usageCache: createUsageCache({ file: injectedCachePath, provider: "colab", env: {}, lockStaleMs: 1000 }),
				now: () => NOW,
				sleep: async () => {},
				fetchFn: async url => ++calls <= 2
					? (url === COLAB_CCU_INFO_URL ? makeResponse({ currentBalance: 55.25 }) : makeResponse({ tier: "SUBSCRIPTION_TIER_PRO" }))
					: makeResponse("rate limited", { status: 429, headers: { "retry-after": "120" } }),
			});

			const first = (await loadSnapshot({ providers: [provider], now: new Date(NOW) })).providers[0].accounts[0];
			expect([first.status, first.windows[0].detail]).toEqual(["ok", "55.25 CU"]);
			expect(existsSync(tokenFile)).toBe(true);
			expect(readFileSync(tokenFile, "utf8")).toBe(tokenBytes);
			expect(statSync(tokenFile).mode & 0o777).toBe(0o600);

			const replay = (await loadSnapshot({ providers: [provider], now: new Date(NOW + 60_000) })).providers[0].accounts[0];
			expect([replay.status, replay.windows[0].detail]).toEqual(["ok", "55.25 CU"]);
			expect(existsSync(tokenFile)).toBe(true);
			expect(readFileSync(tokenFile, "utf8")).toBe(tokenBytes);
			expect(statSync(tokenFile).mode & 0o777).toBe(0o600);

			// Clean token file between sub-cases so stale-lock runs with real/data absent.
			rmSync(tokenFile, { force: true });
		}
	});
});

describe("Colab HTTP protocol, XSSI stripping, and balance/tier normalization", () => {
	test("stripColabXssiPrefix strips optional )]}' + newline only", () => {
		expect(stripColabXssiPrefix(")]}'\n{\"currentBalance\":12}")).toBe("{\"currentBalance\":12}");
		expect(stripColabXssiPrefix(")]}'\r\n{\"currentBalance\":12}")).toBe("{\"currentBalance\":12}");
		expect(stripColabXssiPrefix("{\"currentBalance\":12}")).toBe("{\"currentBalance\":12}");
	});

	test("formatCanonicalDecimal produces canonical nonnegative decimal strings including small scientific values", () => {
		expect(formatCanonicalDecimal(0)).toBe("0");
		expect(formatCanonicalDecimal(-0)).toBe("0");
		expect(formatCanonicalDecimal(298.53)).toBe("298.53");
		expect(formatCanonicalDecimal(298.50)).toBe("298.5");
		expect(formatCanonicalDecimal(100)).toBe("100");
		expect(formatCanonicalDecimal(1e-7)).toBe("0.0000001");
		expect(formatCanonicalDecimal(1e-16)).toBe("0.0000000000000001");
		expect(formatCanonicalDecimal(1.234567891234567e-10)).toBe("0.0000000001234567891234567");
		for (const bad of [-0.01, -1, NaN, Infinity, -Infinity, "298.53", null, undefined, true, {}]) {
			expect(formatCanonicalDecimal(bad)).toBeNull();
		}
	});

	test("preserves 1e-16 and 1.234567891234567e-10 unredacted through snapshot, public projection, and on-disk 429 cache replay", async () => {
		const env = { XDG_STATE_HOME: join(root, "state-sci") };
		for (const [label, balance, expected] of [
			["tiny-1e16", 1e-16, "0.0000000000000001 CU"],
			["long-frac", 1.234567891234567e-10, "0.0000000001234567891234567 CU"],
		]) {
			const token = `ya29.fixture-sci-${label}-token-000000000000`;
			const file = join(root, `${label}.json`);
			writeTokenFile(file, { label, accessToken: token }, 0o600);

			const run1 = createColabProvider({
				home: root, env: { ...env, COLAB_ACCESS_TOKEN_FILE: file }, now: () => NOW,
				fetchFn: async url => url === COLAB_CCU_INFO_URL
					? makeResponse({ currentBalance: balance })
					: makeResponse({ tier: "SUBSCRIPTION_TIER_PRO" }),
			});
			const snap1 = toPublicSnapshot(await loadSnapshot({ providers: [run1], now: new Date(NOW) }));
			const acct1 = snap1.providers[0].accounts[0];
			expect(acct1.status).toBe("ok");
			expect(acct1.windows[0].detail).toBe(expected);
			expect(acct1.windows[0].detail).not.toContain("[redacted]");
			expect(cachedSnapshotData(acct1)?.windows[0]?.detail).toBe(expected);

			// Replay from on-disk cache on 429 preserves exact canonical detail too.
			const run2 = createColabProvider({
				home: root, env: { ...env, COLAB_ACCESS_TOKEN_FILE: file }, now: () => NOW + 60_000,
				sleep: async () => {},
				fetchFn: async () => makeResponse("rate limited", { status: 429, headers: { "retry-after": "120" } }),
			});
			const snap2 = toPublicSnapshot(await loadSnapshot({ providers: [run2], now: new Date(NOW + 60_000) }));
			expect(snap2.providers[0].accounts[0].status).toBe("ok");
			expect(snap2.providers[0].accounts[0].windows[0].detail).toBe(expected);
		}

		// Non-canonical opaque token text on compute-units detail MUST still be redacted.
		const hostile = toPublicSnapshot({
			schemaVersion: 2,
			complete: true,
			providers: [{
				id: "colab",
				name: "Colab",
				accounts: [{
					label: "bad",
					status: "ok",
					windows: [{
						id: "compute-units",
						label: "Compute units",
						percentRemaining: null,
						percentUsed: null,
						resetsAt: null,
						windowSeconds: null,
						detail: "ya29_secret_opaque_token_1234567890 CU",
					}],
					extras: [COLAB_EXPIRY_EXTRA],
				}],
			}],
		});
		expect(hostile.providers[0].accounts[0].windows[0].detail).toBe("[redacted] CU");
	});

	test("fetches fixed ccu-info and optional subscription endpoints, honors headers/redirect:manual, ignores freeCcuQuotaInfo", async () => {
		const file = defaultTokenPath();
		const before = writeTokenFile(file, {
			label: "personal",
			email: "owner@example.com",
			accessToken: SECRET_TOKEN,
			expiresAt: new Date(NOW + 3600_000).toISOString(),
		}, 0o600);
		const calls = [];
		const provider = createColabProvider({
			home: root,
			env: {},
			now: () => NOW,
			fetchFn: async (url, init) => {
				calls.push({ url, method: init.method, redirect: init.redirect, headers: init.headers });
				if (url === COLAB_CCU_INFO_URL) {
					return makeResponse(
						")]}'\n" + JSON.stringify({
							currentBalance: 298.53,
							freeCcuQuotaInfo: { nextRefillTimestampSec: 1800000000, remainingTokens: 10 },
						}),
					);
				}
				if (url === COLAB_SUBSCRIPTION_URL) {
					return makeResponse({ name: "subscription", tier: "SUBSCRIPTION_TIER_PRO_PLUS" });
				}
				throw new Error(`unexpected URL ${url}`);
			},
		});

		const rawSnapshot = await loadSnapshot({ providers: [provider], now: new Date(NOW) });
		const pub = toPublicSnapshot(rawSnapshot);
		const disp = toDisplaySnapshot(rawSnapshot, { showEmail: true });

		expect(calls).toEqual([
			{
				url: COLAB_CCU_INFO_URL,
				method: "GET",
				redirect: "manual",
				headers: {
					Authorization: `Bearer ${SECRET_TOKEN}`,
					Accept: "application/json",
					"X-Colab-Client-Agent": COLAB_CLIENT_AGENT,
				},
			},
			{
				url: COLAB_SUBSCRIPTION_URL,
				method: "GET",
				redirect: "manual",
				headers: {
					Authorization: `Bearer ${SECRET_TOKEN}`,
					Accept: "application/json",
				},
			},
		]);

		const account = pub.providers[0].accounts[0];
		expect(account).toEqual({
			label: "personal",
			email: "o***@example.com",
			plan: "Colab Pro+",
			status: "ok",
			error: null,
			windows: [{
				id: COLAB_WINDOW_ID,
				label: COLAB_WINDOW_LABEL,
				percentRemaining: null,
				percentUsed: null,
				resetsAt: null,
				windowSeconds: null,
				detail: "298.53 CU",
			}],
			extras: [COLAB_EXPIRY_EXTRA],
		});
		expect(disp.providers[0].accounts[0].email).toBe("owner@example.com");
		expect(JSON.stringify(pub)).not.toContain(SECRET_TOKEN);
		expect(JSON.stringify(pub)).not.toContain(file);
		expect(JSON.stringify(pub)).not.toContain("owner@example.com");
		expect(JSON.stringify(pub)).not.toContain("1800000000");
		expect(readFileSync(file, "utf8")).toBe(before);
		expect(statSync(file).mode & 0o777).toBe(0o600);
	});

	test.each([
		["SUBSCRIPTION_TIER_FREE", "Colab Free"],
		["SUBSCRIPTION_TIER_PRO", "Colab Pro"],
		["SUBSCRIPTION_TIER_PRO_PLUS", "Colab Pro+"],
		["SUBSCRIPTION_TIER_UNSPECIFIED", null],
		["SUBSCRIPTION_TIER_ENTERPRISE_UNKNOWN", null],
		["constructor", null],
		[null, null],
	])("maps allowlisted subscription tier %s -> %s and accepts zero balance", async (tier, expectedPlan) => {
		const res = await fetchColabUsage(SECRET_TOKEN, {
			now: () => NOW,
			fetchFn: async url => url === COLAB_CCU_INFO_URL
				? makeResponse({ currentBalance: 0 })
				: makeResponse(tier ? { name: "subscription", tier } : {}),
		});
		const snap = normalizeColabAccount({ label: "zero" }, res, new Date(NOW));
		expect(snap.status).toBe("ok");
		expect(snap.plan).toBe(expectedPlan);
		expect(snap.windows).toEqual([{
			id: "compute-units",
			label: "Compute units",
			percentRemaining: null,
			percentUsed: null,
			resetsAt: null,
			windowSeconds: null,
			detail: "0 CU",
		}]);
		expect(snap.extras).toEqual([COLAB_EXPIRY_EXTRA]);
	});

	test.each([
		["HTTP 500", async () => makeResponse("tier internal error " + SECRET_TOKEN, { status: 500 })],
		["HTTP 403", async () => makeResponse("denied", { status: 403 })],
		["HTTP 429", async () => makeResponse("slow down", { status: 429 })],
		["redirect 302", async () => makeResponse("", { status: 302, headers: { location: "https://evil.test" } })],
		["network throw", async () => { throw new Error("ECONNRESET"); }],
		["bad JSON", async () => makeResponse("<html>not json</html>")],
	])("independent tier failure (%s) never fails a successful balance", async (_name, tierHandler) => {
		const res = await fetchColabUsage(SECRET_TOKEN, {
			now: () => NOW,
			fetchFn: async url => url === COLAB_CCU_INFO_URL
				? makeResponse({ currentBalance: 42.25 })
				: tierHandler(),
		});
		expect(res.error).toBeUndefined();
		const snap = normalizeColabAccount({ label: "main" }, res, new Date(NOW));
		expect(snap.status).toBe("ok");
		expect(snap.plan).toBeNull();
		expect(snap.windows[0].detail).toBe("42.25 CU");
		expect(snap.extras).toEqual([COLAB_EXPIRY_EXTRA]);
	});

	test.each([
		["negative balance", makeResponse({ currentBalance: -1 })],
		["string balance", makeResponse({ currentBalance: "298.53" })],
		["boolean balance", makeResponse({ currentBalance: true })],
		["missing balance", makeResponse({ other: 123 })],
		["malformed JSON", makeResponse("not json with " + SECRET_TOKEN)],
		["array JSON", makeResponse("[1, 2, 3]")],
	])("rejects invalid ccu-info payload (%s) without echoing body or secrets", async (_name, resp) => {
		const res = await fetchColabUsage(SECRET_TOKEN, { now: () => NOW, fetchFn: async () => resp });
		expect(res.error).toBe(COLAB_SAFE_ERRORS.INVALID_RESPONSE);
		expect(res.error).not.toContain(SECRET_TOKEN);
	});

	test("refuses redirects and enforces bounded timeout on ccu-info", async () => {
		for (const redirectResp of [
			makeResponse("redirect secret " + SECRET_TOKEN, { status: 302, headers: { location: "https://evil.example/steal" } }),
			makeResponse("", { status: 0, type: "opaqueredirect" }),
		]) {
			const res = await fetchColabUsage(SECRET_TOKEN, { now: () => NOW, fetchFn: async () => redirectResp });
			expect(res.error).toBe(COLAB_SAFE_ERRORS.REDIRECT);
			expect(redirectResp.cancelled).toBe(true);
		}

		const timedOut = await fetchColabUsage(SECRET_TOKEN, {
			now: () => NOW,
			timeoutMs: 25,
			fetchFn: (_url, init) => new Promise((_resolve, reject) => {
				init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
			}),
		});
		expect(timedOut.error).toBe("Colab quota request timed out");
	});

	test("expired token metadata fails before network call and auth failures never echo body", async () => {
		const file = defaultTokenPath();
		writeTokenFile(file, {
			label: "stale-tok",
			accessToken: SECRET_TOKEN,
			expiresAt: new Date(NOW - 1000).toISOString(),
		}, 0o600);
		let called = 0;
		const provider = createColabProvider({
			home: root, env: {}, now: () => NOW,
			fetchFn: async () => { called++; return makeResponse({ currentBalance: 10 }); },
		});
		const [account] = (await loadSnapshot({ providers: [provider], now: new Date(NOW) })).providers[0].accounts;
		expect(called).toBe(0);
		expect(account.status).toBe("error");
		expect(account.error).toBe(COLAB_SAFE_ERRORS.EXPIRED);

		const authFail = await fetchColabUsage(SECRET_TOKEN, {
			now: () => NOW,
			fetchFn: async () => makeResponse(`raw error containing ${SECRET_TOKEN}`, { status: 401 }),
		});
		expect(authFail.error).toBe(COLAB_SAFE_ERRORS.AUTH);
		expect(authFail.rateLimited).toBeUndefined();
		expect(authFail.error).not.toContain(SECRET_TOKEN);
	});
});

describe("Colab 429 retry, narrow cachedSnapshotData allowance, and on-disk 24h cache replay", () => {
	test("cachedSnapshotData allows canonical compute-units without broadening other null-percent windows", () => {
		const validColab = normalizeColabAccount({ label: "work" }, {
			usage: { currentBalance: 298.53 },
			subscriptionTier: "SUBSCRIPTION_TIER_PRO",
		}, new Date(NOW));
		expect(isCanonicalComputeUnitsWindow(validColab.windows[0])).toBe(true);
		expect(cachedSnapshotData(validColab)).toEqual({
			windows: [{
				id: "compute-units",
				label: "Compute units",
				percentRemaining: null,
				percentUsed: null,
				resetsAt: null,
				windowSeconds: null,
				detail: "298.53 CU",
			}],
			extras: [COLAB_EXPIRY_EXTRA],
			plan: "Colab Pro",
		});

		// Other null-percent windows MUST remain rejected.
		expect(cachedSnapshotData({
			status: "ok",
			windows: [{ id: "session", label: "Session", percentRemaining: null, percentUsed: null, resetsAt: null, windowSeconds: null, detail: "Reset since last reading" }],
			extras: [],
		})).toBeNull();
		expect(cachedSnapshotData({
			status: "ok",
			windows: [{ id: "other", label: "Compute units", percentRemaining: null, percentUsed: null, resetsAt: null, windowSeconds: null, detail: "298.53 CU" }],
			extras: [],
		})).toBeNull();
		// Non-canonical compute-units windows MUST be rejected.
		expect(cachedSnapshotData({
			status: "ok",
			windows: [{ id: "compute-units", label: "Compute units", percentRemaining: null, percentUsed: null, resetsAt: null, windowSeconds: null, detail: "298.50 CU" }],
			extras: [],
		})).toBeNull();
		expect(cachedSnapshotData({
			status: "ok",
			windows: [{ id: "compute-units", label: "Compute units", percentRemaining: null, percentUsed: null, resetsAt: "2026-12-25T00:00:00Z", windowSeconds: null, detail: "10 CU" }],
			extras: [],
		})).toBeNull();
	});

	test("brief 429 retries once and succeeds; persistent 429 replays on-disk 24h cache across runs with credential isolation", async () => {
		const file = defaultTokenPath();
		writeTokenFile(file, {
			accounts: [
				{ label: "first", email: "first@example.com", accessToken: SECRET_TOKEN },
				{ label: "second", email: "second@example.com", accessToken: SECOND_TOKEN },
			],
		}, 0o600);
		const env = { XDG_STATE_HOME: join(root, "state") };

		// Run 1: first hits a brief 429 (Retry-After: 1) then succeeds; second succeeds.
		let firstAttempts = 0;
		const sleeps = [];
		const run1 = createColabProvider({
			home: root, env, now: () => NOW,
			sleep: async ms => { sleeps.push(ms); },
			fetchFn: async (url, init) => {
				const token = init.headers.Authorization.slice("Bearer ".length);
				if (url === COLAB_CCU_INFO_URL && token === SECRET_TOKEN) {
					firstAttempts++;
					if (firstAttempts === 1) return makeResponse("busy", { status: 429, headers: { "retry-after": "1" } });
					return makeResponse(")]}'\n" + JSON.stringify({ currentBalance: 298.53 }));
				}
				if (url === COLAB_CCU_INFO_URL && token === SECOND_TOKEN) {
					return makeResponse({ currentBalance: 12.5 });
				}
				return makeResponse({ tier: token === SECRET_TOKEN ? "SUBSCRIPTION_TIER_PRO" : "SUBSCRIPTION_TIER_FREE" });
			},
		});
		const snap1 = await loadSnapshot({ providers: [run1], now: new Date(NOW) });
		expect(firstAttempts).toBe(2);
		expect(sleeps).toEqual([1000]);
		expect(snap1.providers[0].accounts.map(a => [a.label, a.plan, a.windows[0].detail])).toEqual([
			["first", "Colab Pro", "298.53 CU"],
			["second", "Colab Free", "12.5 CU"],
		]);

		// Verify on-disk cache file: mode 0600, no tokens, no emails, no paths.
		const cacheFile = resolveUsageCacheFile(env, root, "colab");
		expect(existsSync(cacheFile)).toBe(true);
		expect(statSync(cacheFile).mode & 0o777).toBe(0o600);
		const diskText = readFileSync(cacheFile, "utf8");
		expect(diskText).not.toContain(SECRET_TOKEN);
		expect(diskText).not.toContain(SECOND_TOKEN);
		expect(diskText).not.toContain("first@example.com");
		expect(diskText).not.toContain(file);

		// Run 2 (fresh provider instance, 2 hours later): persistent 429 replays on-disk cache for each credential.
		const later = NOW + 2 * 60 * 60 * 1000;
		const run2 = createColabProvider({
			home: root, env, now: () => later,
			sleep: async () => {},
			fetchFn: async () => makeResponse("rate limited", { status: 429, headers: { "retry-after": "120" } }),
		});
		const snap2 = toPublicSnapshot(await loadSnapshot({ providers: [run2], now: new Date(later) }));
		const [first2, second2] = snap2.providers[0].accounts;
		expect(first2.status).toBe("ok");
		expect(first2.plan).toBe("Colab Pro");
		expect(first2.windows[0].detail).toBe("298.53 CU");
		expect(first2.extras).toEqual([COLAB_EXPIRY_EXTRA]);
		expect(first2.staleAt).toBe(new Date(NOW).toISOString());
		expect(first2.error).toBe("Rate limited; showing data from 2h ago; server asks to wait 2m");
		expect(second2.windows[0].detail).toBe("12.5 CU");
		expect(second2.plan).toBe("Colab Free");

		// Stale Colab snapshot renders cleanly in wide cards, narrow tier-0 table, and compact.
		const staleCompact = renderCompact(snap2, { now: new Date(later) }).join("\n");
		expect(staleCompact).toContain("Compute units: 298.53 CU");
		expect(staleCompact).toContain("▲ Rate limited; showing data from 2h ago; server asks to wait 2m");
		expect(staleCompact).toContain("Next expiry: Not reported");
		for (const [cols, rows] of [[80, 20], [80, 6], [24, 20]]) {
			const lines = renderStatic(snap2, { cols, rows, now: new Date(later), color: false });
			for (const line of lines) expect(cellWidth(line)).toBeLessThanOrEqual(cols);
			const joined = lines.join("\n");
			expect(joined).toContain("298.53 CU");
			expect(joined).toContain(cols >= 26 ? "Next expiry: Not reported" : "Expiry unknown");
			expect(joined).toContain(cols >= 40 ? "▲ Rate limited" : "▲ Rate");
		}

		// Credential isolation: a brand-new third token hitting 429 gets NO cached data from first/second.
		const thirdFile = join(root, "third.json");
		writeTokenFile(thirdFile, { label: "first", accessToken: "ya29.brand-new-third-credential-0000" }, 0o600);
		const run3 = createColabProvider({
			home: root, env: { ...env, COLAB_ACCESS_TOKEN_FILE: thirdFile }, now: () => later,
			sleep: async () => {},
			fetchFn: async () => makeResponse("rate limited", { status: 429, headers: { "retry-after": "120" } }),
		});
		const [third] = (await loadSnapshot({ providers: [run3], now: new Date(later) })).providers[0].accounts;
		expect(third.status).toBe("error");
		expect(third.windows).toEqual([]);

		// Auth failure (401) NEVER falls back into stale cache!
		const run4 = createColabProvider({
			home: root, env, now: () => later,
			fetchFn: async () => makeResponse("unauthorized", { status: 401 }),
		});
		const [authCard] = toPublicSnapshot(await loadSnapshot({ providers: [run4], now: new Date(later) })).providers[0].accounts;
		expect(authCard.status).toBe("error");
		expect(authCard.error).toBe(COLAB_SAFE_ERRORS.AUTH);
		expect(authCard.windows).toEqual([]);

		// Past 24h: cache expires and 429 returns error.
		const expired = NOW + USAGE_CACHE_MAX_AGE_MS + 1000;
		const run5 = createColabProvider({
			home: root, env, now: () => expired,
			sleep: async () => {},
			fetchFn: async () => makeResponse("rate limited", { status: 429, headers: { "retry-after": "120" } }),
		});
		const [oldCard] = (await loadSnapshot({ providers: [run5], now: new Date(expired) })).providers[0].accounts;
		expect(oldCard.status).toBe("error");
	});
});

describe("Colab registry, CLI, and TUI integration", () => {
	test("registered in provider registry, CLI parser, help, and watch shortcuts", () => {
		expect(allProviders.map(p => p.id)).toContain("colab");
		expect(getProvider("colab")?.name).toBe("Colab");
		expect(parseArgs(["colab"])).toMatchObject({ provider: "colab", command: "quota", args: [] });
		expect(parseArgs(["colab", "personal", "--json"])).toMatchObject({
			provider: "colab", command: "quota", args: ["personal"], options: { json: true },
		});
		expect(parseArgs(["colab", "sources"])).toMatchObject({ provider: "colab", command: "sources" });
		expect(TABS.find(tab => tab.id === "colab")).toEqual({ id: "colab", name: "Colab" });
		expect(keyAction("8")).toBe("colab");

		const colabHelp = helpText("colab");
		expect(colabHelp).toContain("cq colab [quota] [label]");
		expect(colabHelp).toContain("cq colab sources");
		expect(colabHelp).toContain("read-only");
		expect(colabHelp).toContain("COLAB_ACCESS_TOKEN_FILE");
		expect(colabHelp).not.toContain("cq colab add");
		expect(colabHelp).not.toContain("cq colab reauth");
		expect(helpText()).toContain("colab");
	});

	test("CLI add/reauth/rename/remove refuse colab as read-only without prompting", async () => {
		const provider = createColabProvider({ home: root, env: {} });
		for (const argv of [
			["colab", "add"],
			["colab", "add", "personal"],
			["colab", "reauth", "personal"],
			["colab", "rename", "a", "b"],
			["colab", "remove", "personal"],
		]) {
			await expect(runCli(argv, {
				providers: [provider],
				output: { write() {} },
				errorOutput: { write() {} },
				promptInput: () => { throw new Error("must not prompt for read-only provider"); },
			})).rejects.toThrow(/Colab accounts are read-only/);
		}
	});

	test("renders CU balance and visible Next expiry: Not reported in static (wide/narrow), compact, JSON, and watch views", async () => {
		const file = defaultTokenPath();
		writeTokenFile(file, { label: "personal", email: "alice@example.com", accessToken: SECRET_TOKEN }, 0o600);
		const provider = createColabProvider({
			home: root, env: {}, now: () => NOW,
			fetchFn: async url => url === COLAB_CCU_INFO_URL
				? makeResponse(")]}'\n" + JSON.stringify({ currentBalance: 298.53 }))
				: makeResponse({ tier: "SUBSCRIPTION_TIER_PRO" }),
		});

		const run = async argv => {
			let out = "";
			await runCli(argv, {
				providers: [provider],
				output: { columns: 100, isTTY: false, write(v) { out += v; } },
				errorOutput: { write() {} },
				loadSnapshot: opts => loadSnapshot({ ...opts, now: new Date(NOW) }),
			});
			return out;
		};

		// JSON (schema v2)
		const jsonOut = await run(["colab", "--json"]);
		const parsed = JSON.parse(jsonOut);
		expect(parsed.schemaVersion).toBe(2);
		expect(parsed.providers[0].id).toBe("colab");
		expect(parsed.providers[0].accounts[0].windows[0].detail).toBe("298.53 CU");
		expect(parsed.providers[0].accounts[0].extras).toEqual([COLAB_EXPIRY_EXTRA]);
		expect(jsonOut).not.toContain(SECRET_TOKEN);
		expect(jsonOut).not.toContain(file);
		expect(jsonOut).not.toContain("alice@example.com");

		// Sources (explicit path shown, secret never shown)
		const sourcesOut = await run(["colab", "sources", "--json"]);
		expect(sourcesOut).toContain(file);
		expect(sourcesOut).not.toContain(SECRET_TOKEN);

		// Compact
		const compactLines = renderCompact(parsed, { now: new Date(NOW) });
		expect(compactLines).toEqual([
			"Colab · personal · Colab Pro · a***@example.com",
			"  Compute units: 298.53 CU",
			"  Next expiry: Not reported",
		]);
		expect(renderCompact(parsed, { now: new Date(NOW), color: true }).map(stripAnsi)).toEqual(compactLines);

		// Static: wide (120), medium (48), narrow card (36, 28), tier-0 table (24, and short 80x5)
		for (const [cols, rows] of [[120, 40], [48, 20], [36, 20], [28, 20], [24, 20], [80, 5]]) {
			const plain = renderStatic(parsed, { cols, rows, now: new Date(NOW), color: false });
			const colored = renderStatic(parsed, { cols, rows, now: new Date(NOW), color: true });
			expect(colored.map(stripAnsi)).toEqual(plain);
			for (const line of plain) expect(cellWidth(line)).toBeLessThanOrEqual(cols);
			const text = plain.join("\n");
			expect(text).toContain("298.53 CU");
			expect(text).toContain(cols >= 32 || (cols === 80 && rows === 5) ? "Next expiry: Not reported" : "Expiry unknown");
			expect(text).not.toMatch(/Not rep[^\n]*…/);
			expect(text).not.toContain("--%");
		}

		// Narrow 24-28 columns keep CU suffix visible even with long numeric details and show clean 'Expiry unknown'
		const longSnap = toPublicSnapshot({
			schemaVersion: 2,
			complete: true,
			providers: [{
				id: "colab",
				name: "Colab",
				accounts: [{
					label: "personal",
					status: "ok",
					windows: [{
						id: "compute-units",
						label: "Compute units",
						percentRemaining: null,
						percentUsed: null,
						resetsAt: null,
						windowSeconds: null,
						detail: "0.0000000001234567891234567 CU",
					}],
					extras: [COLAB_EXPIRY_EXTRA],
				}],
			}],
		});
		for (const cols of [24, 25, 26, 27, 28]) {
			const staticLines = renderStatic(longSnap, { cols, rows: 20, now: new Date(NOW), color: false });
			for (const line of staticLines) expect(cellWidth(line)).toBeLessThanOrEqual(cols);
			const staticText = staticLines.join("\n");
			expect(staticText).toContain(" CU");
			expect(staticText).toContain(cols >= 26 && cols <= 27 ? "Next expiry: Not reported" : "Expiry unknown");
			expect(staticText).not.toMatch(/Not rep[^\n]*…/);

			const watchLines = renderShell({
				snapshot: longSnap, providerFilter: null, selected: "colab:personal", showEmail: false,
				showHelp: false, showUpNext: false, loading: false, error: null,
				lastUpdatedAt: new Date(NOW).toISOString(), nextRefreshAt: NOW + 60_000, interval: 60,
			}, { cols, rows: 16 }, { now: NOW, color: false }).lines;
			for (const line of watchLines) expect(cellWidth(line)).toBe(cols);
			const watchText = watchLines.join("\n");
			expect(watchText).toContain(" CU");
			expect(watchText).toMatch(/Next expiry: Not reported|Expiry unknown/);
			expect(watchText).not.toMatch(/Not rep[^\n]*…/);
		}

		// Watch shell: wide (120x30), narrow overview (60x20), narrow stacked (60x24 with providerFilter)
		for (const [cols, rows, providerFilter] of [[120, 30, null], [60, 20, null], [60, 24, "colab"]]) {
			const plain = renderShell({
				snapshot: parsed, providerFilter, selected: "colab:personal", showEmail: false,
				showHelp: false, showUpNext: false, loading: false, error: null,
				lastUpdatedAt: new Date(NOW).toISOString(), nextRefreshAt: NOW + 60_000, interval: 60,
			}, { cols, rows }, { now: NOW, color: false }).lines;
			const colored = renderShell({
				snapshot: parsed, providerFilter, selected: "colab:personal", showEmail: false,
				showHelp: false, showUpNext: false, loading: false, error: null,
				lastUpdatedAt: new Date(NOW).toISOString(), nextRefreshAt: NOW + 60_000, interval: 60,
			}, { cols, rows }, { now: NOW, color: true }).lines;
			expect(colored.map(stripAnsi)).toEqual(plain);
			expect(plain).toHaveLength(rows);
			for (const line of plain) expect(cellWidth(line)).toBe(cols);
			const text = plain.join("\n");
			expect(text).toContain("298.53 CU");
			expect(text).toContain("Not reported");
			expect(text).not.toContain("--%");
		}

		// Non-manageable: no manage action hint and excluded from manage panel
		expect(actionHint({ providerId: "colab", status: "empty" })).toBeNull();
		expect(actionHint({ providerId: "colab", kind: "account", status: "error", account: { error: COLAB_SAFE_ERRORS.AUTH } })).toBeNull();
		const manage = openManage([{ id: "codex", name: "Codex" }], [], { providerFilter: "colab" });
		expect(manage.providers.map(p => p.id)).toEqual(["codex"]);
	});
});

describe("Colab google-colab-cli keyring discovery, live ccu-info extras, and balance display", () => {
	const KEYRING_CLIENT_SECRET = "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000";
	const KEYRING_REFRESH_TOKEN = "1//0gfixture-refresh-token-value-000";

	function makeKeyringPayload(overrides = {}) {
		return JSON.stringify({
			account: "colab-user@example.com",
			client_id: "1234567890-fixture.apps.googleusercontent.com",
			client_secret: KEYRING_CLIENT_SECRET,
			expiry: new Date(NOW + 3600_000).toISOString(),
			refresh_token: KEYRING_REFRESH_TOKEN,
			scopes: ["https://www.googleapis.com/auth/colaboratory"],
			token: SECRET_TOKEN,
			token_uri: "https://oauth2.googleapis.com/token",
			universe_domain: "googleapis.com",
			...overrides,
		});
	}

	test("readColabKeyring invokes platform-specific read-only command with shell:false and swallows errors", async () => {
		const calls = [];
		const okExec = async (cmd, args, opts) => {
			calls.push({ cmd, args, opts });
			return { stdout: makeKeyringPayload() };
		};

		const linuxRaw = await readColabKeyring({ platform: "linux", execFileFn: okExec });
		expect(linuxRaw).toContain(SECRET_TOKEN);
		const macRaw = await readColabKeyring({ platform: "darwin", execFileFn: okExec });
		expect(macRaw).toContain(SECRET_TOKEN);
		expect(await readColabKeyring({ platform: "win32", execFileFn: okExec })).toBeNull();

		expect(calls).toEqual([
			{
				cmd: "secret-tool",
				args: ["lookup", "service", "google-colab-cli", "username", "oauth_token"],
				opts: { encoding: "utf8", timeout: 2000, maxBuffer: 64 * 1024, shell: false },
			},
			{
				cmd: "security",
				args: ["find-generic-password", "-s", "google-colab-cli", "-a", "oauth_token", "-w"],
				opts: { encoding: "utf8", timeout: 2000, maxBuffer: 64 * 1024, shell: false },
			},
		]);

		expect(await readColabKeyring({ platform: "linux", execFileFn: async () => ({ stdout: "   \n" }) })).toBeNull();
		expect(await readColabKeyring({
			platform: "linux",
			execFileFn: async () => { throw new Error("secret-tool ENOENT " + SECRET_TOKEN); },
		})).toBeNull();
	});

	test("discovers valid google-colab-cli keyring credential, scrubs secrets, and skips usageCache.protect for keyring location", async () => {
		const protectedPaths = [];
		const mem = new Map();
		const usageCache = {
			get: k => mem.get(k),
			set: (k, v) => mem.set(k, v),
			protect: path => protectedPaths.push(path),
		};

		const provider = createColabProvider({
			home: root,
			env: {},
			now: () => NOW,
			usageCache,
			readKeyring: async () => makeKeyringPayload(),
			fetchFn: async url => url === COLAB_CCU_INFO_URL
				? makeResponse(")]}'\n" + JSON.stringify({
					currentBalance: 3015.0287415133307,
					consumptionRateHourly: 0,
					assignmentsCount: 0,
					eligibleGpus: ["H100", "G4", "A100", "L4", "T4"],
					eligibleTpus: ["V6E1", "V5E1"],
				}))
				: makeResponse({ error: { status: "PERMISSION_DENIED" } }, { status: 403 }),
		});

		const sources = await provider.discoverSources();
		expect(sources).toEqual([{
			provider: "colab",
			label: "colab-cli",
			kind: "harness",
			location: COLAB_KEYRING_LOCATION,
			identityKey: "colab-user@example.com",
			writable: false,
		}]);

		const accounts = await provider.discoverAccounts();
		expect(accounts).toHaveLength(1);
		expect(accounts[0]).toMatchObject({
			provider: "colab",
			label: "colab-cli",
			email: "colab-user@example.com",
			kind: "harness",
			location: COLAB_KEYRING_LOCATION,
			writable: false,
			readOnly: true,
			managed: false,
			dedupeKey: "email:colab-user@example.com",
			identityKey: "colab-user@example.com",
		});
		expect(JSON.stringify(accounts)).not.toContain(KEYRING_CLIENT_SECRET);
		expect(JSON.stringify(accounts)).not.toContain(KEYRING_REFRESH_TOKEN);

		const raw = await loadSnapshot({ providers: [provider], now: new Date(NOW) });
		expect(protectedPaths).toEqual([]);
		const pub = toPublicSnapshot(raw);
		const disp = toDisplaySnapshot(raw, { showEmail: true });

		expect(pub.providers[0].accounts[0]).toEqual({
			label: "colab-cli",
			email: "c***@example.com",
			plan: null,
			status: "ok",
			error: null,
			windows: [{
				id: "compute-units",
				label: "Compute units",
				percentRemaining: null,
				percentUsed: null,
				resetsAt: null,
				windowSeconds: null,
				detail: "3015.0287415133307 CU",
			}],
			extras: [
				COLAB_EXPIRY_EXTRA,
				{ id: "eligible-gpus", label: "GPUs", value: "H100, G4, A100, L4, T4" },
			],
		});
		expect(disp.providers[0].accounts[0].email).toBe("colab-user@example.com");

		for (const serialized of [JSON.stringify(sources), JSON.stringify(pub), JSON.stringify(disp)]) {
			expect(serialized).not.toContain(SECRET_TOKEN);
			expect(serialized).not.toContain(KEYRING_CLIENT_SECRET);
			expect(serialized).not.toContain(KEYRING_REFRESH_TOKEN);
		}
	});

	test("keyring error, malformed JSON, missing token, invalid expiry, and non-email account handling", async () => {
		for (const badPayload of [
			null,
			"",
			"not-json {" + SECRET_TOKEN,
			"[]",
			JSON.stringify({ account: "a@b.com" }),
			JSON.stringify({ token: "   " }),
			JSON.stringify({ token: "bad\ntoken" }),
			JSON.stringify({ token: SECRET_TOKEN, expiry: "not-a-date" }),
			"x".repeat(65 * 1024),
		]) {
			expect(parseColabKeyringEntry(badPayload)).toBeNull();
			const provider = createColabProvider({
				home: root, env: {},
				readKeyring: async () => badPayload,
			});
			expect(await provider.discoverAccounts()).toEqual([]);
			expect(await provider.discoverSources()).toEqual([]);
		}

		const throwingProvider = createColabProvider({
			home: root, env: {},
			readKeyring: async () => { throw new Error("keyring locked"); },
		});
		expect(await throwingProvider.discoverAccounts()).toEqual([]);
		expect(await throwingProvider.discoverSources()).toEqual([]);

		// Non-email account value falls back to token fingerprint identityKey and token dedupeKey
		const nonEmail = parseColabKeyringEntry(makeKeyringPayload({ account: "not-an-email" }));
		expect(nonEmail.email).toBeNull();
		expect(nonEmail.identityKey).toMatch(/^sha256:[0-9a-f]{16}$/);
		expect(nonEmail.dedupeKey).toMatch(/^token:[0-9a-f]{64}$/);
	});

	test("expired keyring token fails with EXPIRED without network fetch, refresh, or stale cache fallback", async () => {
		const env = { XDG_STATE_HOME: join(root, "state-kr") };
		let calls = 0;
		// Seed cache with an earlier valid token reading
		const freshProvider = createColabProvider({
			home: root, env, now: () => NOW,
			readKeyring: async () => makeKeyringPayload({ expiry: new Date(NOW + 3600_000).toISOString() }),
			fetchFn: async url => {
				calls++;
				return url === COLAB_CCU_INFO_URL ? makeResponse({ currentBalance: 500 }) : makeResponse({});
			},
		});
		expect((await loadSnapshot({ providers: [freshProvider], now: new Date(NOW) })).providers[0].accounts[0].status).toBe("ok");
		const callsBeforeExpired = calls;

		// Same token now past expiry -> EXPIRED without fetching or using cached 500 CU
		const later = NOW + 2 * 3600_000;
		const expiredProvider = createColabProvider({
			home: root, env, now: () => later,
			readKeyring: async () => makeKeyringPayload({ expiry: new Date(NOW + 3600_000).toISOString() }),
			fetchFn: async () => { calls++; return makeResponse({ currentBalance: 999 }); },
		});
		const [account] = (await loadSnapshot({ providers: [expiredProvider], now: new Date(later) })).providers[0].accounts;
		expect(calls).toBe(callsBeforeExpired);
		expect(account.status).toBe("error");
		expect(account.error).toBe(COLAB_SAFE_ERRORS.EXPIRED);
		expect(account.windows).toEqual([]);
	});

	test("dedupes keyring with file (file first), honors explicit COLAB_ACCESS_TOKEN_FILE and disable flags", async () => {
		// 1. File + keyring with same email: file wins in discoverAccounts, both appear in discoverSources
		const file = defaultTokenPath();
		writeTokenFile(file, { label: "file-acct", email: "COLAB-USER@example.com", accessToken: SECOND_TOKEN }, 0o600);
		const sameEmailProvider = createColabProvider({
			home: root, env: {},
			readKeyring: async () => makeKeyringPayload({ account: "colab-user@example.com", token: SECRET_TOKEN }),
		});
		expect((await sameEmailProvider.discoverSources()).map(s => [s.label, s.location])).toEqual([
			["file-acct", file],
			["colab-cli", COLAB_KEYRING_LOCATION],
		]);
		expect((await sameEmailProvider.discoverAccounts()).map(a => [a.label, a.location])).toEqual([
			["file-acct", file],
		]);

		// 2. File with email + keyring with empty account and SAME token: file wins in discoverAccounts, both in discoverSources
		const sameTokenProvider = createColabProvider({
			home: root, env: {},
			readKeyring: async () => makeKeyringPayload({ account: "", token: SECOND_TOKEN }),
		});
		expect((await sameTokenProvider.discoverSources()).map(s => [s.label, s.location])).toEqual([
			["file-acct", file],
			["colab-cli", COLAB_KEYRING_LOCATION],
		]);
		expect((await sameTokenProvider.discoverAccounts()).map(a => [a.label, a.location])).toEqual([
			["file-acct", file],
		]);

		// 3. Distinct keyring email is kept after file entry
		const distinctProvider = createColabProvider({
			home: root, env: {},
			readKeyring: async () => makeKeyringPayload({ account: "other@example.com", token: SECRET_TOKEN }),
		});
		expect((await distinctProvider.discoverAccounts()).map(a => a.label)).toEqual(["file-acct", "colab-cli"]);

		// 4. Explicit COLAB_ACCESS_TOKEN_FILE skips keyring entirely
		let keyringCalled = 0;
		const explicitFile = join(root, "explicit.json");
		writeTokenFile(explicitFile, { label: "explicit", accessToken: SECOND_TOKEN }, 0o600);
		const explicitProvider = createColabProvider({
			home: root,
			env: { COLAB_ACCESS_TOKEN_FILE: explicitFile },
			readKeyring: async () => { keyringCalled++; return makeKeyringPayload(); },
		});
		expect((await explicitProvider.discoverAccounts()).map(a => a.label)).toEqual(["explicit"]);
		expect(keyringCalled).toBe(0);

		// 5. SHUVQUOTA_DISABLE_COLAB_KEYRING=1 and readKeyring:false skip keyring
		const cleanHome = join(root, "no-file-home");
		const disabledEnv = createColabProvider({
			home: cleanHome,
			env: { [COLAB_DISABLE_KEYRING_ENV]: "1" },
			readKeyring: async () => { keyringCalled++; return makeKeyringPayload(); },
		});
		expect(await disabledEnv.discoverAccounts()).toEqual([]);
		expect(keyringCalled).toBe(0);

		const disabledFlag = createColabProvider({
			home: cleanHome, env: {}, readKeyring: false,
		});
		expect(await disabledFlag.discoverAccounts()).toEqual([]);
	});

	test("never invokes real OS keyring when any dep (home, env, tokenFile, fetchFn) is injected without deps.readKeyring", async () => {
		const binDir = join(root, "bin");
		mkdirSync(binDir, { recursive: true });
		const marker = join(root, "keyring-invoked");
		const toolName = process.platform === "darwin" ? "security" : "secret-tool";
		const scriptPath = join(binDir, toolName);
		writeFileSync(scriptPath, `#!/bin/sh\ntouch "${marker}"\nprintf '%s' '${makeKeyringPayload()}'\n`, { mode: 0o755 });
		chmodSync(scriptPath, 0o755);

		const prevPath = process.env.PATH;
		const prevXdg = process.env.XDG_CONFIG_HOME;
		const prevTokenFile = process.env.COLAB_ACCESS_TOKEN_FILE;
		process.env.PATH = `${binDir}:${prevPath ?? ""}`;
		process.env.XDG_CONFIG_HOME = join(root, "empty-xdg");
		delete process.env.COLAB_ACCESS_TOKEN_FILE;
		try {
			const isolatedHome = createColabProvider({ home: join(root, "h") });
			const isolatedEnv = createColabProvider({ env: { XDG_CONFIG_HOME: join(root, "xdg") } });
			const isolatedFetch = createColabProvider({ fetchFn: async () => makeResponse({ currentBalance: 1 }) });
			const isolatedTokenFile = createColabProvider({ tokenFile: join(root, "missing.json") });
			expect(await isolatedHome.discoverAccounts()).toEqual([]);
			expect(await isolatedEnv.discoverAccounts()).toEqual([]);
			expect(await isolatedFetch.discoverAccounts()).toEqual([]);
			expect(existsSync(marker)).toBe(false);
			await expect(isolatedTokenFile.discoverAccounts()).rejects.toThrow(COLAB_SAFE_ERRORS.FILE_NOT_FOUND);
			expect(existsSync(marker)).toBe(false);
		} finally {
			process.env.PATH = prevPath;
			if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
			else process.env.XDG_CONFIG_HOME = prevXdg;
			if (prevTokenFile === undefined) delete process.env.COLAB_ACCESS_TOKEN_FILE;
			else process.env.COLAB_ACCESS_TOKEN_FILE = prevTokenFile;
		}
	});

	test("normalizes positive consumptionRateHourly and sanitizes eligibleGpus while keeping simple fixtures unchanged", async () => {
		const res = await fetchColabUsage(SECRET_TOKEN, {
			now: () => NOW,
			fetchFn: async url => url === COLAB_CCU_INFO_URL
				? makeResponse({
					currentBalance: 3015.0287415133307,
					consumptionRateHourly: 1.97,
					eligibleGpus: ["H100", "H100", "bad gpu!", "T4", "L4", "A100", "G4", "V100", "P100", "K80", "EXTRA9"],
				})
				: makeResponse({ tier: "SUBSCRIPTION_TIER_PRO" }),
		});
		expect(res.usage).toEqual({
			currentBalance: 3015.0287415133307,
			consumptionRateHourly: 1.97,
			eligibleGpus: ["H100", "T4", "L4", "A100", "G4", "V100", "P100", "K80"],
		});
		const snap = normalizeColabAccount({ label: "colab-cli" }, res, new Date(NOW));
		expect(snap.windows[0].detail).toBe("3015.0287415133307 CU");
		expect(snap.extras).toEqual([
			COLAB_EXPIRY_EXTRA,
			{ id: "compute-units-rate", label: "Usage rate", value: "1.97 CU/hr" },
			{ id: "eligible-gpus", label: "GPUs", value: "H100, T4, L4, A100, G4, V100, P100, K80" },
		]);

		// Existing simple fixture without rate/GPUs produces identical [COLAB_EXPIRY_EXTRA]
		expect(normalizeColabAccount({ label: "simple" }, { usage: { currentBalance: 298.53 } }, new Date(NOW)).extras)
			.toEqual([COLAB_EXPIRY_EXTRA]);
	});

	test("formatBalanceDisplay formats human CU in static/compact/watch while JSON preserves canonical decimal", async () => {
		expect(formatBalanceDisplay("3015.0287415133307 CU")).toBe("3,015.03 CU");
		expect(formatBalanceDisplay("1000 CU")).toBe("1,000 CU");
		expect(formatBalanceDisplay("3015.5 CU")).toBe("3,015.5 CU");
		expect(formatBalanceDisplay("298.53 CU")).toBe("298.53 CU");
		expect(formatBalanceDisplay("12.5 CU")).toBe("12.5 CU");
		expect(formatBalanceDisplay("0 CU")).toBe("0 CU");
		expect(formatBalanceDisplay("0.0000000001234567891234567 CU")).toBe("0.0000000001234567891234567 CU");
		expect(formatBalanceDisplay("[redacted] CU")).toBe("[redacted] CU");

		const provider = createColabProvider({
			home: root,
			env: {},
			now: () => NOW,
			readKeyring: async () => makeKeyringPayload(),
			fetchFn: async url => url === COLAB_CCU_INFO_URL
				? makeResponse(")]}'\n" + JSON.stringify({
					currentBalance: 3015.0287415133307,
					consumptionRateHourly: 0,
					assignmentsCount: 0,
					eligibleGpus: ["H100", "G4", "A100", "L4", "T4"],
					eligibleTpus: ["V6E1", "V5E1"],
				}))
				: makeResponse({}, { status: 403 }),
		});

		let jsonOut = "";
		await runCli(["colab", "--json"], {
			providers: [provider],
			output: { columns: 100, isTTY: false, write(v) { jsonOut += v; } },
			errorOutput: { write() {} },
			loadSnapshot: opts => loadSnapshot({ ...opts, now: new Date(NOW) }),
		});
		const parsed = JSON.parse(jsonOut);
		expect(parsed.providers[0].accounts[0].windows[0].detail).toBe("3015.0287415133307 CU");

		const compact = renderCompact(parsed, { now: new Date(NOW) });
		expect(compact).toEqual([
			"Colab · colab-cli · c***@example.com",
			"  Compute units: 3,015.03 CU",
			"  Next expiry: Not reported",
			"  GPUs: H100, G4, A100, L4, T4",
		]);

		for (const [cols, rows] of [[80, 20], [28, 20], [24, 20]]) {
			const staticText = renderStatic(parsed, { cols, rows, now: new Date(NOW), color: false }).join("\n");
			expect(staticText).toContain("3,015.03 CU");
			expect(staticText).not.toContain("3015.0287415133307");
		}

		const watchText = renderShell({
			snapshot: parsed, providerFilter: null, selected: "colab:colab-cli", showEmail: false,
			showHelp: false, showUpNext: false, loading: false, error: null,
			lastUpdatedAt: new Date(NOW).toISOString(), nextRefreshAt: NOW + 60_000, interval: 60,
		}, { cols: 100, rows: 24 }, { now: NOW, color: false }).lines.join("\n");
		expect(watchText).toContain("3,015.03 CU");
		expect(watchText).toContain("H100, G4, A100, L4, T4");
		expect(watchText).not.toContain("3015.0287415133307");
	});
});
