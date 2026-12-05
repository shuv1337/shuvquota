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
import { RETRY_PHRASE_RETRYING, resolveUsageCache, usageCacheKey, withLastGoodUsage } from "../lib/providers/_util.js";
import { createCodexProvider } from "../lib/providers/codex.js";
import { createGrokProvider } from "../lib/providers/grok.js";
import { createAntigravityProvider } from "../lib/providers/antigravity.js";
import { createCursorProvider } from "../lib/providers/cursor.js";
import { createOpenCodeGoProvider } from "../lib/providers/opencode-go.js";
import { loadSnapshot } from "../lib/quota.js";
import { normalizeCachedAccount, normalizeCodexAccount, normalizeGenericAccount, safePublicError, toDisplaySnapshot, toPublicSnapshot } from "../lib/snapshot.js";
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

	test("a retry that throws or is aborted returns the first 429", async () => {
		const first = tooMany("1");
		let calls = 0;
		const thrown = await sendWithRateLimitRetry(async () => {
			if (calls++ === 0) return first;
			throw new Error("socket hang up");
		}, { now: () => 0, sleep: async () => {} });
		expect(thrown).toBe(first);
		const controller = new AbortController();
		const second = tooMany();
		calls = 0;
		const aborted = await sendWithRateLimitRetry(async () => (calls++ === 0 ? second : Response.json({})), {
			now: () => 0, signal: controller.signal, sleep: async () => { controller.abort(); },
		});
		expect(aborted).toBe(second);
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

	test("a long Retry-After is reported at once as rate limited with its deadline; the 429 body is released", async () => {
		const waits = [];
		const replies = [];
		const usage = await fetchCodexUsage({ access: "fixture-access" }, {
			now: () => +NOW,
			sleep: async ms => { waits.push(ms); },
			fetchFn: async () => { const reply = tooMany("60"); replies.push(reply); return reply; },
		});
		expect(waits).toEqual([]);
		expect(usage).toEqual({ error: "Rate limited; retry in 60 seconds", rateLimited: true, retryAt: +NOW + MINUTE });
		expect(replies).toHaveLength(2);
		for (const reply of replies) expect(reply.bodyUsed).toBe(true);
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
	const codexKey = id => usageCacheKey("codex", id);
	function codexProvider(fetchUsage, usageCache, accounts = [{ label: "work", accountId: "acct-1", access: "fixture-at-1" }]) {
		return createCodexProvider({
			home, env: {}, now: () => +NOW, usageCache, fetchUsage,
			external: () => accounts.map(a => ({ kind: "harness", source: "/fixture/auth.json", refresh: null, expires: null, ...a })),
		});
	}
	const scan = async (provider, now = NOW) => (await loadSnapshot({ providers: [provider], now })).providers[0].accounts;
	const limited = (retryAt) => ({ error: "HTTP 429", rateLimited: true, ...(retryAt ? { retryAt } : {}) });

	test("success stores an allowlisted reading; a 429 then serves it as stale ok", async () => {
		const cache = new Map();
		let reply = { usage: { ...codexUsage(25), email: "leak@example.com", user_id: "user-x", account_id: "acct-1",
			access_token: "fixture-leaked-token",
			rate_limit_reset_credits: { available_count: 2, account_id: "nested-acct", email: "nested@example.com", credits: [] } } };
		const provider = codexProvider(async () => reply, cache);
		const [fresh] = await scan(provider);
		expect(fresh.status).toBe("ok");
		expect(fresh.staleAt).toBeUndefined();
		expect([...cache.keys()]).toEqual([codexKey("acct-1")]);
		const [entry] = cache.values();
		expect(Object.keys(entry.data).sort()).toEqual(["extras", "windows"]);
		const stored = JSON.stringify(entry);
		for (const secret of ["leak@", "user-x", "acct-1", "fixture-leaked-token", "fixture-at-1", "nested-acct", "nested@", "work"]) {
			expect(stored).not.toContain(secret);
		}

		reply = { error: "Rate limited; retry in 240 seconds", rateLimited: true, retryAt: +NOW + 16 * MINUTE };
		const [stale] = await scan(provider, new Date(+NOW + 12 * MINUTE));
		expect(stale).toMatchObject({
			label: "work",
			status: "ok",
			error: "Rate limited; showing data from 12m ago; server asks to wait 4m",
			staleAt: NOW.toISOString(),
		});
		expect(stale.windows.map(w => w.percentRemaining)).toEqual([75, 40]);
		expect(stale.extras.find(e => e.id === "banked-resets")?.value).toBe("2");
		// The non-Claude phrasing survives the public whitelist and downstream rate-limit matching.
		expect(safePublicError(stale.error)).toBe(stale.error);
		expect(/rate[ -]?limit/i.test(stale.error)).toBe(true);
	});

	test("relative resets are fixed when the reading is stored, so replays keep the original time", async () => {
		const cache = new Map();
		let reply = { usage: { rate_limit: { primary_window: { used_percent: 10, reset_after_seconds: 3600 } } } };
		const provider = codexProvider(async () => reply, cache);
		await scan(provider);
		reply = limited();
		const [account] = await scan(provider, new Date(+NOW + 30 * MINUTE));
		expect(account.windows[0].resetsAt).toBe(new Date(+NOW + HOUR).toISOString());
	});

	test("a 429 with an expired (>24h) reading stays an error", async () => {
		const cache = new Map();
		let reply = { usage: codexUsage() };
		const provider = codexProvider(async () => reply, cache);
		await scan(provider, new Date(+NOW - 25 * HOUR));
		reply = limited();
		const [account] = await scan(provider);
		expect(account.status).toBe("error");
		expect(account.error).toBe("HTTP 429");
		expect(account.staleAt).toBeUndefined();
	});

	test("non-429 failures never fall back", async () => {
		const cache = new Map();
		let reply = { usage: codexUsage() };
		const provider = codexProvider(async () => reply, cache);
		await scan(provider, new Date(+NOW - MINUTE));
		for (reply of [{ error: "HTTP 500" }, { error: "HTTP 401" }, { error: "Request timed out" }]) {
			const [account] = await scan(provider);
			expect(account.status).toBe("error");
			expect(account.windows).toEqual([]);
		}
	});

	test("a reading with no windows is never admitted, and never produces a stale notice", async () => {
		const cache = new Map();
		let reply = { usage: codexUsage(25) };
		const provider = codexProvider(async () => reply, cache);
		await scan(provider, new Date(+NOW - 10 * MINUTE));
		reply = { usage: {} };
		const [empty] = await scan(provider, new Date(+NOW - 5 * MINUTE));
		expect(empty.status).toBe("error");
		reply = limited();
		const [stale] = await scan(provider);
		expect(stale).toMatchObject({ status: "ok", error: "Rate limited; showing data from 10m ago" });

		// Only an empty reading ever seen: the 429 stays a plain error.
		const lonely = codexProvider(async () => reply, new Map(), [{ label: "two", accountId: "acct-2", access: "fixture-at-2" }]);
		reply = { usage: {} };
		await scan(lonely, new Date(+NOW - MINUTE));
		reply = limited();
		const [plain] = await scan(lonely);
		expect(plain).toMatchObject({ status: "error", error: "HTTP 429" });
		expect(plain.error).not.toContain("showing data");

		// A tampered cached view with no usable window reports the 429, not a notice.
		const forged = normalizeCodexAccount({ label: "x" }, { cached: { windows: [{ nope: true }].slice(1) }, notice: "Rate limited; showing data from 1m ago",
			staleAt: NOW.toISOString(), rateLimitError: "HTTP 429" });
		expect(forged).toMatchObject({ status: "error", error: "HTTP 429" });
		expect(normalizeCachedAccount({}, { cached: { windows: [] }, rateLimitError: "HTTP 429" }).error).toBe("HTTP 429");
	});

	test("readings are isolated per account", async () => {
		const cache = new Map();
		let reply = { usage: codexUsage(25) };
		const accounts = [
			{ label: "one", accountId: "acct-1", access: "fixture-at-1" },
			{ label: "two", accountId: "acct-2", access: "fixture-at-2" },
		];
		await scan(codexProvider(async () => reply, cache, accounts.slice(0, 1)), new Date(+NOW - MINUTE));
		reply = limited();
		const [one, two] = await scan(codexProvider(async () => reply, cache, accounts));
		expect(one).toMatchObject({ status: "ok", error: "Rate limited; showing data from 1m ago" });
		expect(two).toMatchObject({ status: "error", error: "HTTP 429" });
	});

	test("Antigravity credentials without a verified email never share a reading through a common project", async () => {
		const cache = new Map();
		const bucket = fraction => ({ usage: { groups: [{ id: "gemini", displayName: "Gemini", buckets: [{ bucketId: "5h", window: "5h", remainingFraction: fraction }] }] } });
		const replies = { "fixture-ag-a": bucket(0.58), "fixture-ag-b": limited() };
		const provider = createAntigravityProvider({ home, env: {}, now: () => +NOW, usageCache: cache,
			fetchUsage: async account => replies[account.access],
			external: () => ["a", "b"].map(id => ({ label: id, kind: "harness", source: `/fixture/${id}.db`,
				access: `fixture-ag-${id}`, refresh: `fixture-ag-refresh-${id}`, projectId: "shared-project" })) });
		const [a, b] = await scan(provider);
		expect(a.status).toBe("ok");
		expect(b).toMatchObject({ status: "error", error: "HTTP 429" });
		expect([...cache.keys()]).toEqual([usageCacheKey("antigravity", "fixture-ag-refresh-a")]);
	});

	test("a matched proxx record still wins over the stale reading", async () => {
		const cache = new Map();
		let reply = { usage: codexUsage(90) };
		const provider = createCodexProvider({
			home, now: () => +NOW, usageCache: cache, env: {},
			fetchUsage: async () => reply,
			external: () => [],
		});
		const account = { provider: "codex", label: "work", kind: "harness", readOnly: true, accountId: "acct-1", access: "fixture-at-1" };
		await provider.fetch(account, { now: NOW });
		reply = limited();
		expect(await provider.fetch({ ...account, remoteUsage: codexUsage(5) }, { now: NOW })).toEqual({ usage: codexUsage(5) });
	});

	test("Grok keeps a read-only fallback session's 429 so the last reading still shows", async () => {
		const cache = new Map();
		let primary = Response.json({ config: { creditUsagePercent: 30 } });
		const fallbackReply = () => tooMany("120");
		let clock = +NOW;
		const provider = createGrokProvider({ home, env: {}, now: () => clock, usageCache: cache, sleep: async () => {},
			fetchFn: async (_url, init) => (init.headers.Authorization === "Bearer fixture-grok-primary" ? primary : fallbackReply()),
			external: () => [
				{ label: "native", kind: "harness", source: "/fixture/native.json", access: "fixture-grok-primary", accountId: "xai-1" },
				{ label: "pi", kind: "harness", source: "/fixture/pi.json", access: "fixture-grok-fallback", accountId: "xai-1" },
			] });
		const [account] = await provider.discoverAccounts();
		expect((await provider.fetch(account, { now: NOW })).usage).toBeDefined();
		primary = Response.json({ error: "User does not have Grok Code CLI permission" }, { status: 403 });
		clock = +NOW + 5 * MINUTE;
		const result = await provider.fetch(account, { now: new Date(clock) });
		expect(result.notice).toBe("Rate limited; showing data from 5m ago; server asks to wait 2m");
		const snapshot = provider.normalize(account, result, new Date(+NOW + 5 * MINUTE));
		expect(snapshot).toMatchObject({ status: "ok", staleAt: NOW.toISOString() });
		expect(snapshot.windows[0].percentRemaining).toBe(70);
	});

	test("the wrapper strips the internal marker and keeps extra success fields", () => {
		const cache = new Map();
		const normalize = (good, at) => normalizeGenericAccount({}, good, at);
		const key = usageCacheKey("cursor", "fixture-key");
		expect(withLastGoodUsage({ usage: { windows: [{ id: "a", label: "A", percentUsed: 1 }] }, email: "x@example.com" }, { key, cache, now: 0, normalize }))
			.toEqual({ usage: { windows: [{ id: "a", label: "A", percentUsed: 1 }] }, email: "x@example.com" });
		expect(withLastGoodUsage({ error: "x", rateLimited: true, retryAt: 5 }, { key: usageCacheKey("cursor", "none"), cache, now: 0 })).toEqual({ error: "x" });
		expect(withLastGoodUsage({ error: "x", rateLimited: true }, { key: null, cache, now: 0 })).toEqual({ error: "x" });
		expect(withLastGoodUsage({ error: "x", rateLimited: true, retryAt: 90_000 }, { key, cache, now: 30_000, retryPhrase: RETRY_PHRASE_RETRYING }).notice)
			.toBe("Rate limited; showing data from 30s ago; retrying in 1m");
		expect(usageCacheKey("codex", "person@example.com")).toMatch(/^sha256:[0-9a-f]{64}$/);
		expect(usageCacheKey("codex", "x")).not.toBe(usageCacheKey("grok", "x"));
		expect(usageCacheKey("codex", "")).toBeNull();
	});

	test("file cache: per-provider file, 0600, full-hash keys, no email or token", async () => {
		let reply = { usage: { groups: [{ id: "gemini", displayName: "Gemini", buckets: [{ bucketId: "5h", window: "5h", remainingFraction: 0.5 }] }] } };
		const external = () => [{ label: "ag", kind: "harness", source: "/fixture/ag.db", access: "fixture-ag-access",
			refresh: "fixture-ag-refresh", email: "person@example.com", projectId: "proj" }];
		const provider = createAntigravityProvider({ home, env: {}, now: () => +NOW, external, fetchUsage: async () => reply });
		await scan(provider);
		const file = resolveUsageCacheFile({}, home, "antigravity");
		expect(file).toBe(join(home, ".local", "state", "shuvquota", "antigravity-usage.json"));
		expect(statSync(file).mode & 0o777).toBe(0o600);
		const text = readFileSync(file, "utf-8");
		for (const secret of ["person@example.com", "fixture-ag-access", "fixture-ag-refresh", "proj"]) expect(text).not.toContain(secret);
		expect(Object.keys(JSON.parse(text).entries)).toEqual([usageCacheKey("antigravity", "person@example.com")]);

		// A fresh provider instance (next one-shot run) falls back from disk.
		reply = limited();
		const later = createAntigravityProvider({ home, env: {}, now: () => +NOW, external, fetchUsage: async () => reply });
		const [account] = await scan(later, new Date(+NOW + 3 * HOUR + 5 * MINUTE));
		expect(account).toMatchObject({ status: "ok", error: "Rate limited; showing data from 3h 5m ago", staleAt: NOW.toISOString(),
			email: "person@example.com" });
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
		expect(result.notice).toBe("Rate limited; showing data from 2m ago; server asks to wait 13m");
		expect(JSON.stringify([...cache.entries()])).not.toContain("fixture-go-key");
		const snapshot = provider.normalize(account, result, NOW);
		expect(snapshot).toMatchObject({ status: "ok", staleAt: NOW.toISOString() });
		expect(snapshot.error).toBe(result.notice);
	});

	test("Cursor stale cards keep the email learned from the account side, not from the cache", async () => {
		const { mkdirSync, writeFileSync } = await import("node:fs");
		const stateDir = join(home, "t3");
		mkdirSync(stateDir);
		writeFileSync(join(stateDir, "settings.json"), JSON.stringify({ providerInstances: {
			one: { driver: "cursor", displayName: "Personal", environment: [{ name: "CURSOR_API_KEY", value: "fixture-cursor-key" }] },
		} }));
		const cache = new Map();
		let usageReply = () => Response.json({ billingCycleEnd: "1791504000000", planUsage: { totalPercentUsed: 40 } });
		const provider = createCursorProvider({ stateDir, usageCache: cache, now: () => +NOW, sleep: async () => {},
			fetchFn: async url => {
				if (url.endsWith("exchange_user_api_key")) return Response.json({ accessToken: "fixture-cursor-access" });
				if (url.endsWith("GetMe")) return Response.json({ email: "seat.owner@example.com" });
				return usageReply();
			} });
		await loadSnapshot({ providers: [provider], now: NOW });
		expect(JSON.stringify([...cache.entries()])).not.toContain("seat.owner");
		const limitedReplies = [];
		usageReply = () => { const reply = tooMany("600"); limitedReplies.push(reply); return reply; };
		const snapshot = await loadSnapshot({ providers: [provider], now: new Date(+NOW + MINUTE) });
		expect(limitedReplies.length).toBeGreaterThan(0);
		for (const reply of limitedReplies) expect(reply.bodyUsed).toBe(true);
		const account = snapshot.providers[0].accounts[0];
		expect(account).toMatchObject({ status: "ok", email: "seat.owner@example.com", staleAt: NOW.toISOString() });
		expect(account.windows.map(w => w.percentRemaining)).toEqual([60]);
	});
});

describe("projection and rendering of stale accounts", () => {
	async function staleSnapshot() {
		const cache = new Map();
		let reply = { usage: codexUsage(25) };
		const deps = {
			home, env: {}, now: () => +NOW, usageCache: cache,
			fetchUsage: async () => reply,
			external: () => [{ label: "work", kind: "harness", source: "/home/someone/.codex/auth.json", accountId: "acct-1",
				access: "fixture-secret-access", email: "person@example.com" }],
		};
		await loadSnapshot({ providers: [createCodexProvider(deps)], now: new Date(+NOW - 12 * MINUTE) });
		reply = { error: "HTTP 429", rateLimited: true, retryAt: +NOW + 4 * MINUTE };
		return loadSnapshot({ providers: [createCodexProvider(deps)], now: NOW });
	}

	test("public projection copies staleAt and still masks and drops everything else", async () => {
		const snapshot = await staleSnapshot();
		const pub = toPublicSnapshot(snapshot);
		const account = pub.providers[0].accounts[0];
		expect(account.status).toBe("ok");
		expect(account.staleAt).toBe(new Date(+NOW - 12 * MINUTE).toISOString());
		expect(account.error).toBe("Rate limited; showing data from 12m ago; server asks to wait 4m");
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
		expect(lines).toContain("  ▲ Rate limited; showing data from 12m ago; server asks to wait 4m");
	});
});
