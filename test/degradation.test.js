import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../lib/cli.js";
import { RESET_CREDITS_URL, USAGE_URL } from "../lib/constants.js";
import { usageCacheKey, withLastGoodUsage } from "../lib/providers/_util.js";
import { createClaudeProvider } from "../lib/providers/claude.js";
import { createCodexProvider } from "../lib/providers/codex.js";
import { loadSnapshot } from "../lib/quota.js";
import { RESET_SINCE_READING, normalizeCachedAccount, normalizeCodexAccount, toDisplaySnapshot } from "../lib/snapshot.js";
import { renderCompact } from "../lib/tui/render.js";
import { stripAnsi } from "../lib/tui/width.js";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
// Wall-clock based: the CLI renders reset times against the real clock.
const NOW = Math.floor(Date.now() / MINUTE) * MINUTE;
const iso = ms => new Date(ms).toISOString();

let home;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "shuvquota-degradation-")); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

const tooMany = (retryAfter = null) => new Response("slow down", {
	status: 429, headers: retryAfter === null ? {} : { "Retry-After": retryAfter },
});

const window = (id, percentRemaining, resetsAt, windowSeconds = null) =>
	({ id, label: id, percentRemaining, percentUsed: 100 - percentRemaining, resetsAt, windowSeconds });

describe("replaying a last-known reading", () => {
	const stale = (cached, notice = "Rate limited; showing data from 6h ago") =>
		({ cached, notice, staleAt: iso(NOW - 6 * HOUR), rateLimitError: "HTTP 429" });

	test("a window whose reset passed since the reading has no known level; the others are unchanged", () => {
		const account = normalizeCachedAccount({ label: "work" }, stale({ windows: [
			window("session", 10, iso(NOW - 5 * HOUR), 18000),
			window("weekly", 40, iso(NOW + 2 * DAY), 604800),
		], extras: [] }), new Date(NOW));
		expect(account).toMatchObject({ status: "ok", error: "Rate limited; showing data from 6h ago", staleAt: iso(NOW - 6 * HOUR) });
		expect(account.windows).toEqual([
			{ id: "session", label: "session", percentRemaining: null, percentUsed: null, resetsAt: null, windowSeconds: 18000,
				detail: RESET_SINCE_READING },
			window("weekly", 40, iso(NOW + 2 * DAY), 604800),
		]);
	});

	test("every window reset: still ok with the notice, the data is just unknown", () => {
		const account = normalizeCachedAccount({ label: "work" }, stale({ windows: [
			window("session", 10, iso(NOW - HOUR)), window("weekly", 40, iso(NOW)),
		] }), new Date(NOW));
		expect(account.status).toBe("ok");
		expect(account.error).toBe("Rate limited; showing data from 6h ago");
		expect(account.windows.map(w => w.percentRemaining)).toEqual([null, null]);
		const snapshot = { schemaVersion: 2, providers: [{ id: "codex", name: "Codex", accounts: [account] }] };
		const lines = renderCompact(snapshot, { now: new Date(NOW), color: false }).map(stripAnsi);
		expect(lines).toContain(`  session: --% left (${RESET_SINCE_READING})`);
		expect(lines).toContain("  ▲ Rate limited; showing data from 6h ago");
	});

	test("a fresh reading with a past reset is left alone", () => {
		const account = normalizeCodexAccount({ label: "work" }, { usage: { rate_limit: {
			primary_window: { used_percent: 90, reset_at: Math.floor((NOW - HOUR) / 1000) },
		} } }, new Date(NOW));
		expect(account.windows[0]).toMatchObject({ percentRemaining: 10, resetsAt: iso(NOW - HOUR) });
		expect(account.windows[0].detail).toBeUndefined();
	});

	test("Claude reset grants are recounted against now", () => {
		const reset = (type, count, expiresAt, startsAt) => ({ type, count, expiresAt, ...(startsAt ? { startsAt } : {}) });
		const extras = [
			{ id: "limit-resets", label: "Limit resets", value: "6" },
			{ id: "limit-reset-weekly-1", label: "Weekly resets", value: "3", reset: reset("weekly", 3, iso(NOW - 20 * MINUTE)) },
			{ id: "limit-reset-weekly-2", label: "Weekly resets", value: "2", reset: reset("weekly", 2, iso(NOW + DAY), iso(NOW - MINUTE)) },
			{ id: "limit-reset-session-3", label: "5-hour reset", value: "1", reset: reset("session", 1, null, iso(NOW + HOUR)) },
		];
		const account = normalizeCachedAccount({}, stale({ windows: [window("weekly", 40, iso(NOW + DAY))], extras }), new Date(NOW));
		expect(account.extras).toEqual([
			{ id: "limit-resets", label: "Limit resets", value: "3" },
			{ id: "limit-reset-weekly-2", label: "Weekly resets", value: "2", reset: reset("weekly", 2, iso(NOW + DAY)) },
			{ id: "limit-reset-session-3", label: "5-hour reset", value: "1", reset: reset("session", 1, null, iso(NOW + HOUR)) },
		]);
		const gone = normalizeCachedAccount({}, stale({ windows: [window("weekly", 40, iso(NOW + DAY))], extras: extras.slice(0, 2) }), new Date(NOW));
		expect(gone.extras).toEqual([]);
	});
});

describe("a partial success keeps the cached extras it could not supply", () => {
	const key = usageCacheKey("codex", "acct-1");
	const normalize = (good, at) => normalizeCodexAccount({}, good, at);
	const ids = ["banked-resets", "banked-expires"];
	const usage = (used, credits) => ({ rate_limit: { primary_window: { used_percent: used, reset_at: Math.floor((NOW + 3 * HOUR) / 1000) } },
		...(credits ? { rate_limit_reset_credits: credits } : {}) });
	const extrasOf = cache => cache.get(key).data.extras.map(extra => [extra.id, extra.value]);

	test("fresh windows are stored with the previous banked resets; the result drops the marker", () => {
		const cache = new Map();
		withLastGoodUsage({ usage: usage(10, { available_count: 2, credits: [{ expires_at: iso(NOW + 5 * DAY) }] }) }, { key, cache, now: NOW - HOUR, normalize });
		const result = withLastGoodUsage({ usage: usage(30), partialExtras: ids }, { key, cache, now: NOW, normalize });
		expect(result).toEqual({ usage: usage(30) });
		expect(cache.get(key).data.windows[0].percentRemaining).toBe(70);
		expect(cache.get(key).at).toBe(NOW);
		expect(extrasOf(cache)).toEqual([["banked-resets", "2"], ["banked-expires", iso(NOW + 5 * DAY)]]);
	});

	test("nothing is carried when the fresh reading has its own, the old expiry passed, or the old reading is too old", () => {
		const seed = (now, expiresAt) => {
			const cache = new Map();
			withLastGoodUsage({ usage: usage(10, { available_count: 2, credits: [{ expires_at: expiresAt }] }) }, { key, cache, now, normalize });
			return cache;
		};
		const own = seed(NOW - HOUR, iso(NOW + DAY));
		withLastGoodUsage({ usage: usage(30, { available_count: 0 }), partialExtras: ids }, { key, cache: own, now: NOW, normalize });
		expect(extrasOf(own)).toEqual([["banked-resets", "0"]]);
		const passed = seed(NOW - HOUR, iso(NOW - MINUTE));
		withLastGoodUsage({ usage: usage(30), partialExtras: ids }, { key, cache: passed, now: NOW, normalize });
		expect(extrasOf(passed)).toEqual([]);
		const old = seed(NOW - 25 * HOUR, iso(NOW + DAY));
		withLastGoodUsage({ usage: usage(30), partialExtras: ids }, { key, cache: old, now: NOW, normalize });
		expect(extrasOf(old)).toEqual([]);
	});
});

/**
 * End to end through `runCli`: real providers, real `loadSnapshot`, real
 * file cache under a temporary home. Each run builds a fresh provider, like a
 * separate `sq` process.
 */
describe("CLI degradation", () => {
	let clock;
	let restoreExitCode;
	beforeEach(() => { clock = NOW; restoreExitCode = process.exitCode; });
	afterEach(() => { process.exitCode = restoreExitCode; });

	async function sq(args, provider) {
		let text = "";
		const before = process.exitCode;
		await runCli(args, {
			providers: [provider],
			output: { columns: 100, isTTY: false, write(value) { text += value; } },
			errorOutput: { write() {} },
			loadSnapshot: options => loadSnapshot({ ...options, now: new Date(clock) }),
		});
		expect(process.exitCode).toBe(before);
		return text;
	}
	const json = async provider => JSON.parse(await sq(["--json"], provider)).providers[0].accounts[0];
	const compact = async provider => stripAnsi(await sq(["--compact"], provider)).split("\n");

	function codex(fetchFn, waits = []) {
		return createCodexProvider({
			home, env: {}, now: () => clock, fetchFn, sleep: async ms => { waits.push(ms); },
			external: () => [{ label: "work", kind: "harness", source: "/fixture/auth.json", accountId: "acct-1",
				access: "fixture-codex-access", refresh: null, expires: null }],
		});
	}
	const codexUsage = (readAt, used = 90) => ({ rate_limit: {
		primary_window: { used_percent: used, reset_at: Math.floor((readAt + HOUR) / 1000) },
		secondary_window: { used_percent: 60, limit_window_seconds: 604800, reset_at: Math.floor((readAt + 2 * DAY) / 1000) },
	} });

	test("first-ever 429 with no cache: an error card with the rate-limit message", async () => {
		const fetchFn = async () => tooMany("60");
		const account = await json(codex(fetchFn));
		expect(account).toMatchObject({ status: "error", error: "Rate limited; retry in 60 seconds", windows: [] });
		expect(account.staleAt).toBeUndefined();
		const lines = await compact(codex(fetchFn));
		expect(lines).toContain("  error: Rate limited; retry in 60 seconds");
		expect(lines.some(line => line.includes("▲"))).toBe(false);
	});

	test("good reading then 429: ok with notice and staleAt; a window reset since then shows --%", async () => {
		const readAt = NOW - 6 * HOUR;
		clock = readAt;
		const good = await json(codex(async url => (url === USAGE_URL ? Response.json(codexUsage(readAt)) : Response.json({ available_count: 1 }))));
		expect(good).toMatchObject({ status: "ok", error: null });

		clock = NOW;
		const limited = async () => tooMany("60");
		const account = await json(codex(limited));
		const notice = "Rate limited; showing data from 6h ago; server asks to wait 1m";
		expect(account).toMatchObject({ status: "ok", error: notice, staleAt: iso(readAt) });
		expect(account.windows.map(w => [w.id, w.percentRemaining, w.resetsAt, w.detail ?? null])).toEqual([
			["session", null, null, RESET_SINCE_READING],
			["weekly", 40, iso(readAt + 2 * DAY), null],
		]);
		expect(account.extras.find(extra => extra.id === "banked-resets")?.value).toBe("1");

		const lines = await compact(codex(limited));
		expect(lines).toContain(`  Session: --% left (${RESET_SINCE_READING})`);
		expect(lines.some(line => /^ {2}Weekly: 40% left, resets \S/.test(line))).toBe(true);
		expect(lines).toContain(`  ▲ ${notice}`);
	});

	test("a partial success keeps banked resets for the next replay", async () => {
		clock = NOW - 2 * HOUR;
		await json(codex(async url => (url === USAGE_URL ? Response.json(codexUsage(clock, 10))
			: Response.json({ available_count: 2, credits: [{ expires_at: iso(NOW + 5 * DAY) }] }))));
		clock = NOW - 30 * MINUTE;
		const partial = await json(codex(async url => (url === USAGE_URL ? Response.json(codexUsage(clock, 30)) : new Response("", { status: 500 }))));
		expect(partial.extras.find(extra => extra.id === "banked-resets")).toBeUndefined();
		clock = NOW;
		const account = await json(codex(async () => tooMany("60")));
		expect(account).toMatchObject({ status: "ok", staleAt: iso(NOW - 30 * MINUTE) });
		expect(account.windows.map(w => w.percentRemaining)).toEqual([70, 40]);
		expect(account.extras.map(extra => [extra.id, extra.value])).toEqual([["banked-resets", "2"], ["banked-expires", iso(NOW + 5 * DAY)], ["source", "Read-only"]]);
	});

	test("429 with a short Retry-After then 200: fresh data after one retry, no notice", async () => {
		const waits = [];
		let usageCalls = 0;
		const fetchFn = async url => {
			if (url === RESET_CREDITS_URL) return Response.json({ available_count: 0 });
			return ++usageCalls === 1 ? tooMany("2") : Response.json(codexUsage(NOW, 25));
		};
		const account = await json(codex(fetchFn, waits));
		expect(usageCalls).toBe(2);
		expect(waits).toEqual([2000]);
		expect(account).toMatchObject({ status: "ok", error: null });
		expect(account.staleAt).toBeUndefined();
		expect(account.windows.map(w => w.percentRemaining)).toEqual([75, 40]);

		usageCalls = 0;
		const lines = await compact(codex(fetchFn, []));
		expect(lines.some(line => line.includes("▲"))).toBe(false);
		expect(lines.some(line => line.startsWith("  Session: 75% left"))).toBe(true);
	});

	test("Claude: a 429 starts a cooldown; during it the cache answers without a network call", async () => {
		const readAt = NOW - 30 * MINUTE;
		let calls = 0;
		let reply = () => Response.json({
			five_hour: { utilization: 40, resets_at: iso(readAt + 3 * HOUR) },
			seven_day: { utilization: 10, resets_at: iso(readAt + 3 * DAY) },
			cedar_ember: { eligible: true, grants: [
				{ type: "weekly", resets_left: 1, ends_at: iso(readAt + 10 * MINUTE) },
				{ type: "weekly", resets_left: 2, ends_at: iso(readAt + 7 * DAY) },
			] },
		});
		const claude = () => createClaudeProvider({
			home, env: {}, now: () => clock, fetchFn: async () => { calls++; return reply(); },
			external: () => [{ label: "work", kind: "harness", source: "/fixture/claude.json",
				access: "fixture-claude-degradation", refresh: "fixture-claude-degradation-refresh", expires: null }],
		});
		clock = readAt;
		const fresh = await json(claude());
		expect(fresh.extras.find(extra => extra.id === "limit-resets")?.value).toBe("3");
		expect(calls).toBe(1);

		clock = NOW;
		reply = () => tooMany();
		const limited = await json(claude());
		expect(calls).toBe(2);
		expect(limited).toMatchObject({ status: "ok", staleAt: iso(readAt),
			error: "Rate limited; showing data from 30m ago; retrying in 5m" });
		// The grant that expired 10 minutes after the reading is no longer counted.
		expect(limited.extras.find(extra => extra.id === "limit-resets")?.value).toBe("2");

		clock = NOW + 2 * MINUTE;
		const lines = await compact(claude());
		expect(calls).toBe(2);
		expect(lines).toContain("  ▲ Rate limited; showing data from 32m ago; retrying in 3m");
		expect(lines.some(line => line.startsWith("  Session: 60% left, resets "))).toBe(true);
		expect(lines).toContain("  Limit resets: 2");
	});
});

test("display projection keeps an unknown replayed window as null", () => {
	const account = normalizeCachedAccount({ label: "work" }, { cached: { windows: [window("session", 10, iso(NOW - HOUR))] },
		notice: "Rate limited; showing data from 2h ago", staleAt: iso(NOW - 2 * HOUR) }, new Date(NOW));
	const display = toDisplaySnapshot({ providers: [{ id: "codex", name: "Codex", accounts: [account] }] }).providers[0].accounts[0];
	expect(display.windows[0]).toMatchObject({ percentRemaining: null, resetsAt: null, detail: RESET_SINCE_READING });
	expect(display.status).toBe("ok");
});
