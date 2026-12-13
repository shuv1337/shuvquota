import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseClaudeLimitResets, projectLimitReset } from "../lib/claude-limit-resets.js";
import { fetchClaudeLimitResets, fetchClaudeUsageWithResets } from "../lib/claude-usage.js";
import { createClaudeProvider, toClaudeUsageResult } from "../lib/providers/claude.js";
import { loadSnapshot } from "../lib/quota.js";
import { buildSnapshot, normalizeClaudeAccount, toDisplaySnapshot, toPublicSnapshot } from "../lib/snapshot.js";
import { formatLimitReset } from "../lib/display.js";
import { renderCompact, renderStatic } from "../lib/tui/render.js";
import { renderShell } from "../lib/tui/shell.js";
import { cellWidth } from "../lib/tui/width.js";

// Recorded GET shape; all grant identifiers and labels are fake, telemetry removed.
const fixture = JSON.parse(readFileSync(new URL("./fixtures/claude-limit-resets.json", import.meta.url), "utf8"));
const NOW = new Date("2026-11-10T00:00:00Z");
const USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const RESETS_URL = `${USAGE_URL}?cedar_ember=1&skip_spend=1`;
const usage = { seven_day: { utilization: 8, resets_at: "2026-11-15T18:00:00Z" }, spend: { enabled: true } };
const groups = [
	{ type: "new-model", count: 3, expiresAt: "2027-03-09T07:59:00.000Z" },
	{ type: "weekly", count: 1, expiresAt: "2026-12-16T04:59:00.000Z" },
];
const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });
const payload = grants => ({ cedar_ember: { eligible: true, grants } });
const grant = fixture.cedar_ember.grants[0];

describe("Claude reset grant normalization", () => {
	test("recorded response groups new-model resets by gives_back_weekly before type=full", () => {
		expect(parseClaudeLimitResets(fixture, NOW)).toEqual(groups);
	});

	test("groups by expiry as well as type and sums resets_left, not resets_total", () => {
		const data = payload([
			{ ...grant, resets_left: 2, resets_total: 5 },
			{ ...grant, ends_at: "2026-12-20T00:00:00Z" },
		]);
		expect(parseClaudeLimitResets(data, NOW)).toEqual([
			{ type: "weekly", count: 2, expiresAt: groups[1].expiresAt },
			{ type: "weekly", count: 1, expiresAt: "2026-12-20T00:00:00.000Z" },
		]);
	});

	test("held but not usable_now grants still count; spent/paused/expired/malformed do not", () => {
		const data = payload([
			{ ...grant, usable_now: false, use_requires_limit: true },
			...[-1, 0, 1.5, "3", NaN, Infinity].map(resets_left => ({ ...grant, resets_left })),
			{ ...grant, paused: true },
			{ ...grant, ends_at: NOW.toISOString() },
			{ ...grant, ends_at: "invalid" },
			{ ...grant, starts_at: "invalid" },
			null,
		]);
		expect(parseClaudeLimitResets(data, NOW)).toEqual([groups[1]]);
	});

	test("future grants count separately and expose safe availability dates", () => {
		const startsAt = "2026-12-01T00:00:00.000Z";
		const result = parseClaudeLimitResets(payload([grant, { ...grant, starts_at: startsAt }]), NOW);
		expect(result).toEqual([groups[1], { ...groups[1], startsAt }]);
		const future = result[1];
		expect(projectLimitReset({ ...future, secret: "private" })).toEqual(future);
		expect(formatLimitReset(future, { timeZone: "UTC" })).toBe("1 · from Dec 1 · expires Dec 16");
		const account = normalizeClaudeAccount({ label: "future" }, { usage: payload([{ ...grant, starts_at: startsAt }]) }, NOW);
		const data = toPublicSnapshot(buildSnapshot([{ id: "claude", name: "Claude", accounts: [account] }]));
		expect(data.providers[0].accounts[0].extras[0].value).toBe("1");
		expect(data.providers[0].accounts[0].extras[1].reset.startsAt).toBe(startsAt);
		expect(renderCompact(data, { now: NOW, color: false }).join("\n")).toContain("from Nov 30, 2026, 16:00 PST");
	});

	test("missing blocks, unsupported plans and malformed grants are silent", () => {
		for (const data of [null, {}, { cedar_ember: null }, { cedar_ember: { eligible: false, grants: [grant] } }, { cedar_ember: { eligible: true, grants: {} } }]) {
			expect(parseClaudeLimitResets(data, NOW)).toEqual([]);
		}
	});

	test("missing expiry is unknown; older grants infer kinds from clears", () => {
		expect(parseClaudeLimitResets(payload([
			{ ...grant, type: undefined, clears: ["five_hour"], ends_at: null },
			{ ...grant, type: undefined, clears: ["five_hour", "seven_day"] },
			{ ...grant, type: undefined, clears: [] },
		]), NOW)).toEqual([
			{ type: "session", count: 1, expiresAt: null },
			{ type: "full", count: 1, expiresAt: groups[1].expiresAt },
			{ type: "other", count: 1, expiresAt: groups[1].expiresAt },
		]);
	});

	test("unclassified future grants count in Other, including public JSON and rendered total", () => {
		const data = payload([{ resets_left: 2, starts_at: "2026-12-01T00:00:00Z" }]);
		const expected = { type: "other", count: 2, expiresAt: null, startsAt: "2026-12-01T00:00:00.000Z" };
		expect(parseClaudeLimitResets(data, NOW)).toEqual([expected]);
		const account = normalizeClaudeAccount({ label: "future" }, { usage: data }, NOW);
		const snapshot = toPublicSnapshot(buildSnapshot([{ id: "claude", name: "Claude", accounts: [account] }]));
		expect(snapshot.providers[0].accounts[0].extras[1].reset).toEqual(expected);
		const output = renderCompact(snapshot, { now: NOW, color: false }).join("\n");
		expect(output).toContain("Limit resets: 2");
		expect(output).toContain("Other resets: 2 · from Nov 30, 2026, 16:00 PST");
	});

	test("Fable label requires an explicit API name, never just gives_back_weekly", () => {
		const modelGrant = fixture.cedar_ember.grants[1];
		expect(parseClaudeLimitResets(payload([modelGrant]), NOW)[0].type).toBe("new-model");
		for (const named of [{ ...modelGrant, type: "fable" }, { ...modelGrant, label: "Fable reset" }]) {
			expect(parseClaudeLimitResets(payload([named]), NOW)[0].type).toBe("fable");
		}
	});

	test("constructive reset projection keeps only recognized kind, count and ISO expiry", () => {
		expect(projectLimitReset({ ...groups[0], token: "fixture-secret", id: "private" })).toEqual(groups[0]);
		expect(projectLimitReset({ type: "private-name", count: 1 })).toBeNull();
		expect(projectLimitReset({ type: "weekly", count: -1 })).toBeNull();
	});
});

describe("read-only usage read with reset grants", () => {
	// Cooldowns are module-wide per token: unique tokens keep reruns independent.
	const token = name => `fixture-${name}-${randomUUID()}`;
	const recorder = reply => {
		const calls = [];
		return { calls, fetchFn: async (url, options) => { calls.push({ url, options }); return reply(url, options); } };
	};

	test("one GET returns usage and grants, with the account bearer and the usage-client User-Agent", async () => {
		const access = token("combined");
		const { calls, fetchFn } = recorder(() => Response.json({ ...usage, spend: null, ...fixture }));
		const result = await fetchClaudeUsageWithResets(access, { fetchFn });
		expect(calls.map(call => call.url)).toEqual([RESETS_URL]);
		const { options } = calls[0];
		expect(options.method).toBe("GET");
		expect(options.body).toBeUndefined();
		expect(options.headers.Authorization).toBe(`Bearer ${access}`);
		expect(options.headers["User-Agent"]).toMatch(/^claude-cli\/\d+\.\d+\.\d+ \(external, cli\) shuvquota$/);
		expect(options.signal).toBeInstanceOf(AbortSignal);
		expect(result).toEqual({ success: true, data: { ...usage, spend: null, ...fixture } });
	});

	test("a usage-shaped answer without grants is final, even with every window null", async () => {
		for (const body of [usage, { ...usage, cedar_ember: null }, { five_hour: null, seven_day: null }]) {
			const { calls, fetchFn } = recorder(() => Response.json(body));
			expect(await fetchClaudeUsageWithResets(token("no-grants"), { fetchFn })).toEqual({ success: true, data: body });
			expect(calls.length).toBe(1);
		}
	});

	for (const mode of [429, 401, 403, 408, 500, "network", "abort", "invalid-json"]) {
		test(`${mode} on the usage read fails the scan without a second request`, async () => {
			const { calls, fetchFn } = recorder(() => {
				if (mode === "network") throw new Error("fixture failure");
				if (mode === "abort") throw new DOMException("fixture timeout", "AbortError");
				if (mode === "invalid-json") return new Response("not JSON");
				return new Response("denied", { status: mode });
			});
			const result = await fetchClaudeUsageWithResets(token(mode), { fetchFn, now: () => +NOW });
			expect(result.success).toBe(false);
			expect(calls.map(call => call.url)).toEqual([RESETS_URL]);
			if (mode === 429) expect(result).toMatchObject({ status: 429, retryAt: +NOW + 300000 });
			if (mode === "abort") expect(result.error).toBe("Request timed out");
		});
	}

	test("a 429 starts the cooldown: the next scan makes no request at all", async () => {
		const access = token("cooldown");
		let now = +NOW;
		const { calls, fetchFn } = recorder(() => new Response(null, { status: 429 }));
		await fetchClaudeUsageWithResets(access, { fetchFn, now: () => now });
		now += 299000;
		expect(await fetchClaudeUsageWithResets(access, { fetchFn, now: () => now })).toMatchObject({ success: false, status: 429 });
		expect(await fetchClaudeLimitResets(access, { fetchFn, now: () => now })).toBeNull();
		expect(calls.length).toBe(1);
	});

	for (const status of [400, 404, 422]) {
		test(`HTTP ${status} on the combined read falls back to the plain read once`, async () => {
			const { calls, fetchFn } = recorder(url => (url === USAGE_URL ? Response.json(usage) : new Response("unknown parameter", { status })));
			expect(await fetchClaudeUsageWithResets(token(status), { fetchFn })).toEqual({ success: true, data: usage });
			expect(calls.map(call => [call.url, call.options.method])).toEqual([[RESETS_URL, "GET"], [USAGE_URL, "GET"]]);
			expect(calls[1].options.headers["User-Agent"]).toBeUndefined();
		});
	}

	test("a 200 without the usage shape falls back once and keeps the reset status it carried", async () => {
		for (const [body, expected] of [[{}, usage], [null, usage], [[], usage], [fixture, { ...usage, ...fixture }]]) {
			const { calls, fetchFn } = recorder(url => Response.json(url === USAGE_URL ? usage : body));
			expect(await fetchClaudeUsageWithResets(token("shape"), { fetchFn })).toEqual({ success: true, data: expected });
			expect(calls.map(call => call.url)).toEqual([RESETS_URL, USAGE_URL]);
		}
	});

	test("a failed fallback is the result; it is never retried", async () => {
		for (const status of [400, 429, 401]) {
			const { calls, fetchFn } = recorder(() => new Response("no", { status: calls.length === 1 ? 400 : status }));
			expect(await fetchClaudeUsageWithResets(token("fallback-fails"), { fetchFn })).toMatchObject({ success: false, status });
			expect(calls.map(call => call.url)).toEqual([RESETS_URL, USAGE_URL]);
		}
	});

	test("a failed or unusable fallback still reports the reset status the combined read returned", async () => {
		for (const plain of [() => new Response(null, { status: 429 }), () => new Response("denied", { status: 401 }), () => Response.json([])]) {
			const { calls, fetchFn } = recorder(url => (url === USAGE_URL ? plain() : Response.json(fixture)));
			const result = await fetchClaudeUsageWithResets(token("status-kept"), { fetchFn });
			expect(result.resetStatus).toEqual(fixture.cedar_ember);
			expect(calls.length).toBe(2);
		}
	});

	test("only a usage reading ends a run of 429s: a 200 without limits before each one keeps the backoff", async () => {
		const access = token("backoff");
		let now = +NOW;
		let limited = true;
		const fetchFn = async url => (url === USAGE_URL && limited ? new Response(null, { status: 429 }) : Response.json(url === USAGE_URL ? usage : {}));
		const waits = [];
		for (let scan = 0; scan < 4; scan++) {
			const result = await fetchClaudeUsageWithResets(access, { fetchFn, now: () => now });
			waits.push((result.retryAt - now) / 60000);
			now = result.retryAt;
		}
		expect(waits).toEqual([5, 10, 20, 30]);
		limited = false;
		expect((await fetchClaudeUsageWithResets(access, { fetchFn, now: () => now })).success).toBe(true);
		limited = true;
		expect(((await fetchClaudeUsageWithResets(access, { fetchFn, now: () => now })).retryAt - now) / 60000).toBe(5);
	});

	test("the reset status is found, and placed, in one location for flat and wrapped usage", async () => {
		const shown = data => normalizeClaudeAccount({ label: "work" }, { usage: data }, NOW).extras.filter(e => e.reset).map(e => e.reset);
		for (const wrap of [body => body, body => ({ usage: body }), body => ({ quotas: body })]) {
			const held = toClaudeUsageResult({ success: true, data: wrap({ ...usage, ...fixture }) }, +NOW);
			expect(held.partialExtras).toBeUndefined();
			expect(held.knownExtras.extras.filter(e => e.reset).map(e => e.reset)).toEqual(groups);
			expect(shown(held.usage)).toEqual(groups);
			const silent = toClaudeUsageResult({ success: true, data: wrap(usage) }, +NOW);
			expect(silent.knownExtras).toBeUndefined();
			expect(silent.partialExtras("limit-reset-weekly-1")).toBe(true);
			// The fallback puts a status from the combined read where the normalizer reads it.
			const { fetchFn } = recorder(url => Response.json(url === USAGE_URL ? wrap(usage) : fixture));
			const merged = await fetchClaudeUsageWithResets(token("wrapped"), { fetchFn });
			expect(merged.data).toEqual(wrap({ ...usage, ...fixture }));
			expect(shown(merged.data)).toEqual(groups);
		}
	});

	test("the standalone status read caches for 15 minutes and isolates accounts", async () => {
		let now = +NOW;
		let calls = 0;
		const options = { now: () => now, fetchFn: async () => { calls++; return Response.json(fixture); } };
		const [account, other] = [token("cache"), token("cache-other")];
		expect(await fetchClaudeLimitResets(account, options)).toEqual(fixture.cedar_ember);
		now += 14 * 60 * 1000;
		expect(await fetchClaudeLimitResets(account, options)).toEqual(fixture.cedar_ember);
		expect(calls).toBe(1);
		await fetchClaudeLimitResets(other, options);
		expect(calls).toBe(2);
		now += 60 * 1000;
		await fetchClaudeLimitResets(account, options);
		expect(calls).toBe(3);
	});
});

function snapshot() {
	return buildSnapshot([{ id: "claude", name: "Claude", accounts: [normalizeClaudeAccount(
		{ label: "personal", email: "person@example.test" }, { usage: { ...usage, ...fixture } }, NOW,
	)] }], { complete: true, generatedAt: NOW });
}

describe("snapshot → JSON → terminal", () => {
	test("invalid display time zone falls back to local dates, for starts and expiry", () => {
		const reset = { ...groups[0], startsAt: "2027-01-01T00:00:00Z" };
		for (const compact of [true, false]) {
			expect(formatLimitReset(reset, { compact, timeZone: "Not/AZone" })).toBe(formatLimitReset(reset, { compact }));
		}
	});

	test("public and local JSON retain safe typed groups and total, never grant identifiers", () => {
		for (const project of [toDisplaySnapshot, toPublicSnapshot]) {
			const data = project(snapshot());
			const extras = data.providers[0].accounts[0].extras;
			expect(extras[0]).toEqual({ id: "limit-resets", label: "Limit resets", value: "4" });
			expect(extras.slice(1).map(e => e.reset)).toEqual(groups);
			expect(JSON.stringify(data)).not.toContain("fixture-grant");
			expect(JSON.stringify(data)).not.toContain("person@example.test");
		}
	});

	test("compact and static render count/type/expiry; formatting supports local zone and DST", () => {
		const data = toDisplaySnapshot(snapshot());
		const compact = renderCompact(data, { now: NOW, color: false }).join("\n");
		expect(compact).toContain("Limit resets: 4");
		expect(compact).toContain("New-model resets: 3 · expire Mar 8, 2027, 23:59 PST");
		expect(compact).toContain("Weekly reset: 1 · expires Dec 15, 2026, 20:59 PST");
		const lines = renderStatic(data, { cols: 180, now: NOW, color: false });
		expect(lines.join("\n")).toContain("new-model resets 3 · expire Mar 8");
		expect(lines.every(line => cellWidth(line) <= 180)).toBe(true);
		expect(formatLimitReset(groups[0], { timeZone: "UTC" })).toBe("3 · expire Mar 9");
		expect(formatLimitReset({ ...groups[0], expiresAt: "2027-07-01T07:59:00Z" }, { timeZone: "America/Los_Angeles", compact: false })).toContain("PDT");
		expect(formatLimitReset({ ...groups[0], expiresAt: null })).toBe("3");
		expect(formatLimitReset({ ...groups[0], expiresAt: "2027-07-01T00:00:00Z" }, { timeZone: "UTC", compact: false })).toBe("3 · expire Jul 1, 2027, 00:00 UTC");
	});

	test("watch detail pane includes groups and stays within narrow/wide geometry", () => {
		for (const cols of [60, 80, 120]) {
			const rendered = renderShell({ snapshot: toDisplaySnapshot(snapshot()), providerFilter: null, selected: null, interval: 180 }, { cols, rows: 40 }, { now: +NOW, color: false });
			const lines = rendered.lines ?? rendered;
			expect(lines.length).toBe(40);
			expect(lines.every(line => cellWidth(line) === cols)).toBe(true);
			if (cols === 120) {
				expect(lines.join("\n")).toContain("New-model resets");
				expect(lines.join("\n")).toContain("3 · expire Mar 8");
				expect(lines.join("\n")).toContain("1 · expires Dec 15");
			}
		}
	});

	test("real adapter fetch path makes one GET per account without changing external files", async () => {
		const home = mkdtempSync(join(tmpdir(), "sq-reset-test-"));
		const file = join(home, "credentials.json");
		const contents = JSON.stringify({ fixture: "read-only" });
		writeFileSync(file, contents);
		try {
			const calls = [];
			globalThis.fetch = async (url, options) => {
				expect(options.method).toBe("GET");
				calls.push([url, options.headers.Authorization]);
				return Response.json(options.headers.Authorization === "Bearer fixture-account-1" ? { ...usage, ...fixture } : usage);
			};
			const provider = createClaudeProvider({ home, env: {}, now: () => +NOW,
				external: () => [1, 2].map(n => ({ label: `account-${n}`, kind: "harness", source: file, access: `fixture-account-${n}`, refresh: `fixture-refresh-${n}`, expires: +NOW + 1000 })),
				refresh: () => { throw new Error("Must never refresh external credentials"); },
			});
			const data = await loadSnapshot({ providers: [provider], now: NOW });
			const [first, second] = data.providers[0].accounts;
			expect(first.extras.filter(e => e.reset).map(e => e.reset)).toEqual(groups);
			expect(second.extras.filter(e => e.reset)).toEqual([]);
			expect(calls.sort()).toEqual([[RESETS_URL, "Bearer fixture-account-1"], [RESETS_URL, "Bearer fixture-account-2"]]);
			expect(readFileSync(file, "utf8")).toBe(contents);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});
