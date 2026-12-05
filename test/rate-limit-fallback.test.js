import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseRetryAfter, rateLimitMessage, sendWithRateLimitRetry, sleep } from "../lib/rate-limit.js";
import { resolveUsageCacheFile } from "../lib/usage-cache.js";
import { fetchUsage as fetchCodexUsage } from "../lib/codex-usage.js";
import { fetchGrokUsage } from "../lib/grok-usage.js";
import { fetchAntigravityUsage } from "../lib/antigravity-usage.js";
import { RESET_CREDITS_URL, USAGE_URL } from "../lib/constants.js";
import { resolveUsageCache, tokenFingerprint, usageCacheKey, withLastGoodUsage } from "../lib/providers/_util.js";
import { createCodexProvider } from "../lib/providers/codex.js";
import { createGrokProvider } from "../lib/providers/grok.js";
import { createAntigravityProvider } from "../lib/providers/antigravity.js";
import { createOpenCodeGoProvider } from "../lib/providers/opencode-go.js";
import { loadSnapshot } from "../lib/quota.js";
import { normalizeGenericAccount, toDisplaySnapshot, toPublicSnapshot } from "../lib/snapshot.js";
import { renderCompact } from "../lib/tui/render.js";
import { stripAnsi } from "../lib/tui/width.js";

const NOW = new Date("2026-01-10T00:00:00.000Z");
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

const codexUsage = (used = 25) => ({ rate_limit: {
	primary_window: { used_percent: used, reset_at: Math.floor((+NOW + 3 * HOUR) / 1000) },
	secondary_window: { used_percent: 60, limit_window_seconds: 604800, reset_at: Math.floor((+NOW + 2 * 24 * HOUR) / 1000) },
} });
const tooMany = (retryAfter = null) => new Response("slow down", {
	status: 429, headers: retryAfter === null ? {} : { "Retry-After": retryAfter },
});

let home;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "shuvquota-rate-limit-")); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

describe("Retry-After parsing", () => {
	test("delta seconds, HTTP-date, and junk", () => {
		expect(parseRetryAfter("3", 1000)).toBe(4000);
		expect(parseRetryAfter(" 0 ", 1000)).toBe(1000);
		expect(parseRetryAfter("1.5", 0)).toBe(1500);
		expect(parseRetryAfter("Sat, 10 Jan 2026 00:01:00 GMT", +NOW)).toBe(+NOW + MINUTE);
		expect(parseRetryAfter("soon", 0)).toBeNull();
		expect(parseRetryAfter("-5", 0)).toBeNull();
		expect(parseRetryAfter("", 0)).toBeNull();
		expect(parseRetryAfter(null, 0)).toBeNull();
	});

	test("error text counts down only for a known future deadline", () => {
		expect(rateLimitMessage(61_500, 0)).toBe("Rate limited; retry in 62 seconds");
		expect(rateLimitMessage(null, 0)).toBe("HTTP 429");
		expect(rateLimitMessage(0, 10, "Custom 429")).toBe("Custom 429");
	});

	test("sleep resolves early and clears its timer when aborted", async () => {
		const controller = new AbortController();
		const started = Date.now();
		const pending = sleep(60_000, controller.signal);
		controller.abort();
		await pending;
		expect(Date.now() - started).toBeLessThan(1000);
	});
});

describe("brief retry", () => {
	const run = async (replies, now = () => 0) => {
		const waits = [];
		let calls = 0;
		const response = await sendWithRateLimitRetry(async () => replies[calls++], {
			now, sleep: async ms => { waits.push(ms); },
		});
		return { response, waits, calls };
	};

	test("no Retry-After: waits 1s and retries once", async () => {
		const { response, waits, calls } = await run([tooMany(), Response.json({ ok: 1 })]);
		expect(response.status).toBe(200);
		expect(waits).toEqual([1000]);
		expect(calls).toBe(2);
	});

	test("Retry-After within 5s is honored; a second 429 is returned, not retried again", async () => {
		const { response, waits, calls } = await run([tooMany("4"), tooMany("4"), Response.json({})]);
		expect(response.status).toBe(429);
		expect(waits).toEqual([4000]);
		expect(calls).toBe(2);
	});

	test("Retry-After over 5s returns the 429 immediately without waiting", async () => {
		const { response, waits, calls } = await run([tooMany("6"), Response.json({})]);
		expect(response.status).toBe(429);
		expect(waits).toEqual([]);
		expect(calls).toBe(1);
	});
});

describe("Codex 429 handling", () => {
	test("usage 429 is retried once and then succeeds; reset credits stay merged", async () => {
		const seen = [];
		const waits = [];
		let usageCalls = 0;
		const usage = await fetchCodexUsage({ access: "fixture-access", accountId: "acct" }, {
			now: () => +NOW,
			sleep: async ms => { waits.push(ms); },
			fetchFn: async url => {
				seen.push(url);
				if (url === USAGE_URL) return ++usageCalls === 1 ? tooMany("2") : Response.json(codexUsage());
				return Response.json({ available_count: 1, credits: [] });
			},
		});
		expect(waits).toEqual([2000]);
		expect(seen.filter(url => url === USAGE_URL)).toHaveLength(2);
		expect(usage.error).toBeUndefined();
		expect(usage.rate_limit.primary_window.used_percent).toBe(25);
		expect(usage.rate_limit_reset_credits.available_count).toBe(1);
	});

	test("a long Retry-After is reported at once as rate limited with its deadline", async () => {
		const waits = [];
		const usage = await fetchCodexUsage({ access: "fixture-access" }, {
			now: () => +NOW,
			sleep: async ms => { waits.push(ms); },
			fetchFn: async () => tooMany("60"),
		});
		expect(waits).toEqual([]);
		expect(usage).toEqual({ error: "Rate limited; retry in 60 seconds", rateLimited: true, retryAt: +NOW + MINUTE });
	});

	test("a rate-limited reset-credit call never hides usage", async () => {
		const usage = await fetchCodexUsage({ access: "fixture-access" }, {
			now: () => +NOW,
			sleep: async () => {},
			fetchFn: async url => (url === RESET_CREDITS_URL ? tooMany("120") : Response.json(codexUsage(10))),
		});
		expect(usage.error).toBeUndefined();
		expect(usage.rate_limit.primary_window.used_percent).toBe(10);
	});
});

describe("other providers report rateLimited + retryAt", () => {
	test("Grok", async () => {
		const result = await fetchGrokUsage({ accessToken: "fixture-grok" }, {
			now: () => +NOW, sleep: async () => {}, fetchFn: async () => tooMany("30"),
		});
		expect(result).toMatchObject({ success: false, status: 429, rateLimited: true, retryAt: +NOW + 30_000 });
		expect(result.error).toBe("Rate limited; retry in 30 seconds");
	});

	test("Antigravity, including its project lookup", async () => {
		const quota = await fetchAntigravityUsage({ access: "fixture-ag", projectId: "p" }, {
			now: () => +NOW, sleep: async () => {}, fetchFn: async () => tooMany("Sat, 10 Jan 2026 00:10:00 GMT"),
		});
		expect(quota).toMatchObject({ success: false, rateLimited: true, retryAt: +NOW + 10 * MINUTE });
		const lookup = await fetchAntigravityUsage({ access: "fixture-ag" }, {
			now: () => +NOW, sleep: async () => {}, fetchFn: async () => tooMany("600"),
		});
		expect(lookup).toMatchObject({ success: false, rateLimited: true, retryAt: +NOW + 10 * MINUTE });
	});

	test("Grok and Antigravity adapters retry once through injected deps", async () => {
		let calls = 0;
		const waits = [];
		const fetchFn = async () => (++calls === 1 ? tooMany() : Response.json({ config: { creditUsagePercent: 20 } }));
		const provider = createGrokProvider({ home, env: {}, now: () => +NOW, fetchFn, sleep: async ms => { waits.push(ms); },
			external: () => [{ label: "pi", kind: "harness", source: "/fixture/auth.json", access: "fixture-grok", accountId: "xai-1" }] });
		const [account] = await provider.discoverAccounts();
		await provider.fetch(account, { now: NOW });
		expect(calls).toBe(2);
		expect(waits).toEqual([1000]);
	});
});

describe("shared last-known fallback", () => {
	function codexProvider(fetchUsage, usageCache, accounts = [{ label: "work", accountId: "acct-1", access: "fixture-at-1" }]) {
		return createCodexProvider({
			home, env: {}, now: () => +NOW, usageCache, fetchUsage,
			external: () => accounts.map(a => ({ kind: "harness", source: "/fixture/auth.json", refresh: null, expires: null, ...a })),
		});
	}
	const scan = async (provider, now = NOW) => (await loadSnapshot({ providers: [provider], now })).providers[0].accounts;

	test("success persists by identity fingerprint; a 429 then serves the fresh reading as stale ok", async () => {
		const cache = new Map();
		let reply = { usage: { ...codexUsage(25), email: "leak@example.com", user_id: "user-x", account_id: "acct-1" } };
		const provider = codexProvider(async () => reply, cache);
		const [fresh] = await scan(provider);
		expect(fresh.status).toBe("ok");
		expect(fresh.staleAt).toBeUndefined();
		expect([...cache.keys()]).toEqual([tokenFingerprint("acct-1")]);
		expect(JSON.stringify([...cache.entries()])).not.toContain("fixture-at-1");
		for (const echoed of ["leak@example.com", "user-x", "acct-1"]) expect(JSON.stringify([...cache.values()])).not.toContain(echoed);

		reply = { error: "Rate limited; retry in 240 seconds", rateLimited: true, retryAt: +NOW + 16 * MINUTE };
		const [stale] = await scan(provider, new Date(+NOW + 12 * MINUTE));
		expect(stale).toMatchObject({
			status: "ok",
			error: "Rate limited; showing data from 12m ago; retrying in 4m",
			staleAt: NOW.toISOString(),
		});
		expect(stale.windows.map(w => w.percentRemaining)).toEqual([75, 40]);
	});

	test("relative Codex resets in a stale reading count from when it was read", async () => {
		const readAt = +NOW - 30 * MINUTE;
		const cache = new Map([[tokenFingerprint("acct-1"), { data: { rate_limit: { primary_window: { used_percent: 10, reset_after_seconds: 3600 } } }, at: readAt }]]);
		const [account] = await scan(codexProvider(async () => ({ error: "HTTP 429", rateLimited: true }), cache));
		expect(account.windows[0].resetsAt).toBe(new Date(readAt + HOUR).toISOString());
	});

	test("a 429 with an expired (>24h) reading stays an error", async () => {
		const cache = new Map([[tokenFingerprint("acct-1"), { data: codexUsage(), at: +NOW - 25 * HOUR }]]);
		const [account] = await scan(codexProvider(async () => ({ error: "HTTP 429", rateLimited: true }), cache));
		expect(account.status).toBe("error");
		expect(account.error).toBe("HTTP 429");
		expect(account.staleAt).toBeUndefined();
	});

	test("non-429 failures never fall back", async () => {
		const cache = new Map([[tokenFingerprint("acct-1"), { data: codexUsage(), at: +NOW - MINUTE }]]);
		for (const reply of [{ error: "HTTP 500" }, { error: "HTTP 401" }, { error: "Request timed out" }]) {
			const [account] = await scan(codexProvider(async () => reply, cache));
			expect(account.status).toBe("error");
			expect(account.windows).toEqual([]);
		}
	});

	test("readings are isolated per account", async () => {
		const cache = new Map([[tokenFingerprint("acct-1"), { data: codexUsage(25), at: +NOW - MINUTE }]]);
		const provider = codexProvider(async () => ({ error: "HTTP 429", rateLimited: true }), cache, [
			{ label: "one", accountId: "acct-1", access: "fixture-at-1" },
			{ label: "two", accountId: "acct-2", access: "fixture-at-2" },
		]);
		const [one, two] = await scan(provider);
		expect(one).toMatchObject({ status: "ok", error: "Rate limited; showing data from 1m ago" });
		expect(two).toMatchObject({ status: "error", error: "HTTP 429" });
	});

	test("a matched proxx record still wins over the stale reading", async () => {
		const cache = new Map([[tokenFingerprint("acct-1"), { data: codexUsage(90), at: +NOW - MINUTE }]]);
		const provider = createCodexProvider({
			home, now: () => +NOW, usageCache: cache,
			env: { PROXX_AUTH_TOKEN: "fixture-proxx" },
			fetchProxx: async () => ({ success: true, data: { accounts: [] } }),
			fetchUsage: async () => ({ error: "HTTP 429", rateLimited: true }),
			external: () => [{ label: "work", kind: "harness", source: "/x", accountId: "acct-1", access: "fixture-at-1" }],
		});
		const result = await provider.fetch({ provider: "codex", label: "work", kind: "harness", readOnly: true,
			accountId: "acct-1", access: "fixture-at-1", remoteUsage: codexUsage(5) }, { now: NOW });
		expect(result).toEqual({ usage: codexUsage(5) });
	});

	test("the wrapper strips the internal marker and keeps extra success fields", () => {
		const cache = new Map();
		expect(withLastGoodUsage({ usage: { a: 1 }, readOnlyFallback: true }, "sha256:k", cache, 0))
			.toEqual({ usage: { a: 1 }, readOnlyFallback: true });
		expect(withLastGoodUsage({ error: "x", rateLimited: true, retryAt: 5 }, "sha256:none", cache, 0)).toEqual({ error: "x" });
		expect(withLastGoodUsage({ error: "x", rateLimited: true }, null, cache, 0)).toEqual({ error: "x" });
		expect(usageCacheKey("sha256:abc")).toBe("sha256:abc");
		expect(usageCacheKey("person@example.com")).toBe(tokenFingerprint("person@example.com"));
		expect(usageCacheKey("")).toBeNull();
	});

	test("file cache: per-provider file, 0600, fingerprint keys, no email or token", async () => {
		let reply = { usage: { groups: [{ id: "gemini", displayName: "Gemini", buckets: [{ bucketId: "5h", window: "5h", remainingFraction: 0.5 }] }] } };
		const external = () => [{ label: "ag", kind: "harness", source: "/fixture/ag.db", access: "fixture-ag-access",
			refresh: "fixture-ag-refresh", email: "person@example.com", projectId: "proj" }];
		const provider = createAntigravityProvider({ home, env: {}, now: () => +NOW, external, fetchUsage: async () => reply });
		await scan(provider);
		const file = resolveUsageCacheFile({}, home, "antigravity");
		expect(file).toBe(join(home, ".local", "state", "shuvquota", "antigravity-usage.json"));
		expect(statSync(file).mode & 0o777).toBe(0o600);
		const text = readFileSync(file, "utf-8");
		for (const secret of ["person@example.com", "fixture-ag-access", "fixture-ag-refresh"]) expect(text).not.toContain(secret);
		expect(Object.keys(JSON.parse(text).entries)).toEqual([tokenFingerprint("person@example.com")]);

		// A fresh provider instance (next one-shot run) falls back from disk.
		reply = { error: "HTTP 429", rateLimited: true };
		const later = createAntigravityProvider({ home, env: {}, now: () => +NOW, external, fetchUsage: async () => reply });
		const [account] = await scan(later, new Date(+NOW + 3 * HOUR + 5 * MINUTE));
		expect(account).toMatchObject({ status: "ok", error: "Rate limited; showing data from 3h 5m ago", staleAt: NOW.toISOString() });
	});

	test("cache file paths honor SHUVQUOTA_USAGE_CACHE_DIR and Claude's override", () => {
		expect(resolveUsageCacheFile({ SHUVQUOTA_USAGE_CACHE_DIR: "/tmp/sq-cache" }, home, "grok")).toBe("/tmp/sq-cache/grok-usage.json");
		expect(resolveUsageCacheFile({ SHUVQUOTA_USAGE_CACHE_DIR: "/tmp/sq-cache" }, home, "claude")).toBe("/tmp/sq-cache/claude-usage.json");
		expect(resolveUsageCacheFile({ SHUVQUOTA_CLAUDE_USAGE_CACHE: "/tmp/c.json", SHUVQUOTA_USAGE_CACHE_DIR: "/tmp/x" }, home, "claude")).toBe("/tmp/c.json");
		expect(resolveUsageCacheFile({ SHUVQUOTA_CLAUDE_USAGE_CACHE: "/tmp/c.json" }, home, "codex"))
			.toBe(join(home, ".local", "state", "shuvquota", "codex-usage.json"));
		expect(resolveUsageCacheFile({ XDG_STATE_HOME: "/xdg" }, home, "opencode-go")).toBe("/xdg/shuvquota/opencode-go-usage.json");
	});

	test("injected deps never fall back to the real state directory", () => {
		const cache = resolveUsageCache("codex", { fetchFn: async () => {} });
		expect(cache).toBeInstanceOf(Map);
		const injected = new Map();
		expect(resolveUsageCache("codex", { home, usageCache: injected })).toBe(injected);
	});

	test("OpenCode Go retries once, then falls back to its last reading", async () => {
		const cache = new Map();
		const waits = [];
		let replies = [Response.json({ usage: { rolling: { percent: 30 } } })];
		const provider = createOpenCodeGoProvider({ dbPaths: [], envKey: "fixture-go-key", dataHome: home, usageCache: cache,
			now: () => +NOW, sleep: async ms => { waits.push(ms); }, fetchFn: async () => replies.shift() });
		const [account] = await provider.discoverAccounts();
		expect((await provider.fetch(account, { now: NOW })).usage.windows).toHaveLength(1);
		replies = [tooMany(), tooMany("900")];
		const result = await provider.fetch(account, { now: new Date(+NOW + 2 * MINUTE) });
		expect(waits).toEqual([1000]);
		expect(result.notice).toBe("Rate limited; showing data from 2m ago; retrying in 13m");
		expect(JSON.stringify([...cache.keys()])).not.toContain("fixture-go-key");
		const snapshot = normalizeGenericAccount(account, result, NOW);
		expect(snapshot).toMatchObject({ status: "ok", staleAt: NOW.toISOString() });
		expect(snapshot.error).toBe(result.notice);
	});
});

describe("projection and rendering of stale accounts", () => {
	async function staleSnapshot() {
		const provider = createCodexProvider({
			home, env: {}, now: () => +NOW,
			usageCache: new Map([[tokenFingerprint("acct-1"), { data: codexUsage(25), at: +NOW - 12 * MINUTE }]]),
			fetchUsage: async () => ({ error: "HTTP 429", rateLimited: true, retryAt: +NOW + 4 * MINUTE }),
			external: () => [{ label: "work", kind: "harness", source: "/home/someone/.codex/auth.json", accountId: "acct-1",
				access: "fixture-secret-access", email: "person@example.com" }],
		});
		return loadSnapshot({ providers: [provider], now: NOW });
	}

	test("public projection copies staleAt and still masks and drops everything else", async () => {
		const snapshot = await staleSnapshot();
		const pub = toPublicSnapshot(snapshot);
		const account = pub.providers[0].accounts[0];
		expect(account.status).toBe("ok");
		expect(account.staleAt).toBe(new Date(+NOW - 12 * MINUTE).toISOString());
		expect(account.error).toBe("Rate limited; showing data from 12m ago; retrying in 4m");
		expect(account.email).toBe("p***@example.com");
		expect(Object.keys(account).sort()).toEqual(["email", "error", "extras", "label", "plan", "staleAt", "status", "windows"]);
		const text = JSON.stringify(pub);
		for (const secret of ["person@", "fixture-secret-access", "acct-1", "/home/someone"]) expect(text).not.toContain(secret);
		expect(pub.summary).toMatchObject({ okCount: 1, errorCount: 0 });

		const display = toDisplaySnapshot(snapshot, { showEmail: true }).providers[0].accounts[0];
		expect(display.staleAt).toBe(account.staleAt);
		expect(display.email).toBe("person@example.com");
	});

	test("staleAt is dropped from error accounts and junk values", () => {
		const pub = toPublicSnapshot({ providers: [{ id: "codex", accounts: [
			{ label: "a", status: "error", error: "HTTP 429", windows: [], staleAt: NOW.toISOString() },
			{ label: "b", status: "ok", windows: [{ id: "w", label: "W", percentRemaining: 5, percentUsed: 95 }], staleAt: "not a date" },
		] }] });
		for (const account of pub.providers[0].accounts) expect(account.staleAt).toBeUndefined();
	});

	test("--compact shows the stale notice under the account", async () => {
		const lines = renderCompact(await staleSnapshot(), { now: NOW, color: false }).map(stripAnsi);
		expect(lines).toContain("  ▲ Rate limited; showing data from 12m ago; retrying in 4m");
	});
});
