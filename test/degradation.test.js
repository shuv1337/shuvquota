import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runCli } from "../lib/cli.js";
import { CLAUDE_OAUTH_USAGE_URL as CLAUDE_USAGE_URL, RESET_CREDITS_URL, USAGE_URL } from "../lib/constants.js";
import { usageCacheKey, withLastGoodUsage } from "../lib/providers/_util.js";
import { createClaudeProvider } from "../lib/providers/claude.js";
import { createCodexProvider } from "../lib/providers/codex.js";
import { loadSnapshot } from "../lib/quota.js";
import { createUsageCache, resolveUsageCacheFile } from "../lib/usage-cache.js";
import { RESET_SINCE_READING, normalizeCachedAccount, normalizeClaudeAccount, normalizeCodexAccount, toDisplaySnapshot } from "../lib/snapshot.js";
import { renderCompact, renderStatic } from "../lib/tui/render.js";
import { stripAnsi } from "../lib/tui/width.js";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
// Wall-clock based: the CLI renders reset times against the real clock.
const NOW = Math.floor(Date.now() / MINUTE) * MINUTE;
const iso = ms => new Date(ms).toISOString();
const CLAUDE_RESETS_URL = `${CLAUDE_USAGE_URL}?cedar_ember=1&skip_spend=1`;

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

describe("replaying Codex banked resets", () => {
	const extras = (count, expiresAt) => [{ id: "banked-resets", label: "Banked resets", value: String(count) },
		...(expiresAt ? [{ id: "banked-expires", label: "Next banked expiry", value: expiresAt }] : [])];
	const replay = list => normalizeCachedAccount({}, { cached: { windows: [window("weekly", 40, iso(NOW + DAY))], extras: list },
		notice: "Rate limited; showing data from 1h ago", staleAt: iso(NOW - HOUR) }, new Date(NOW)).extras.map(extra => extra.id);

	test("a passed next expiry drops both the expiry and the count", () => {
		expect(replay(extras(2, iso(NOW - MINUTE)))).toEqual([]);
		expect(replay(extras(2, iso(NOW + MINUTE)))).toEqual(["banked-resets", "banked-expires"]);
		expect(replay(extras(2))).toEqual(["banked-resets"]);
	});
});

/**
 * Partial Codex successes (usage ok, reset-credit call failed) through the
 * real adapter, real fetch code, and the file cache. The usage endpoint's
 * payload carries its own summary `rate_limit_reset_credits.available_count`,
 * as the live endpoint does.
 */
describe("a partial success keeps the cached extras it could not supply", () => {
	let clock;
	const usage = (count, used = 10) => ({
		rate_limit: { primary_window: { used_percent: used, reset_at: Math.floor((clock + 3 * HOUR) / 1000) } },
		...(count === null ? {} : { rate_limit_reset_credits: { available_count: count } }),
	});
	const detailed = (count, expiresAt) => Response.json({ available_count: count, credits: [{ expires_at: expiresAt }] });
	const failed = () => new Response("", { status: 500 });
	async function read(at, usageBody, credits) {
		clock = at;
		const provider = createCodexProvider({ home, env: {}, now: () => clock, sleep: async () => {},
			fetchFn: async url => (url === USAGE_URL ? (usageBody ? Response.json(usageBody) : tooMany("60")) : credits()),
			external: () => [{ label: "work", kind: "harness", source: "/fixture", accountId: "acct-1", access: "fixture-codex", refresh: null, expires: null }] });
		const snapshot = await loadSnapshot({ providers: [provider], now: new Date(clock) });
		return snapshot.providers[0].accounts[0];
	}
	const banked = account => account.extras.filter(extra => extra.id.startsWith("banked")).map(extra => [extra.id, extra.value]);
	const expiry = iso(NOW + 10 * DAY);

	test("the summary count stays fresh and only the missing expiry is carried", async () => {
		await read(NOW - 2 * HOUR, usage(2), () => detailed(2, expiry));
		const partial = await read(NOW - HOUR, usage(2, 30), failed);
		expect(banked(partial)).toEqual([["banked-resets", "2"]]);
		const stale = await read(NOW, null, failed);
		expect(stale).toMatchObject({ status: "ok", staleAt: iso(NOW - HOUR) });
		expect(stale.windows[0].percentRemaining).toBe(70);
		expect(banked(stale)).toEqual([["banked-resets", "2"], ["banked-expires", expiry]]);
	});

	test("a fresh summary count of 0 never gets an old expiry attached", async () => {
		await read(NOW - 2 * HOUR, usage(2), () => detailed(2, expiry));
		await read(NOW - HOUR, usage(0, 30), failed);
		expect(banked(await read(NOW, null, failed))).toEqual([["banked-resets", "0"]]);
	});

	test("without a summary both values are carried, with their own observation time", async () => {
		await read(NOW - 2 * HOUR, usage(null), () => detailed(3, expiry));
		await read(NOW - HOUR, usage(null, 30), failed);
		const stored = JSON.parse(readFileSync(resolveUsageCacheFile({}, home, "codex"), "utf-8"));
		const [entry] = Object.values(stored.entries);
		expect(entry.at).toBe(NOW - HOUR);
		expect(entry.carried).toEqual({ "banked-resets": NOW - 2 * HOUR, "banked-expires": NOW - 2 * HOUR });
		expect(banked(await read(NOW, null, failed))).toEqual([["banked-resets", "3"], ["banked-expires", expiry]]);
	});

	test("a carried value is never older than 24h: not carried again, not replayed", async () => {
		// Partial successes every 12h after one full reading (Astra's repro).
		const t0 = NOW - 49 * HOUR;
		await read(t0, usage(null), () => detailed(3, expiry));
		await read(t0 + 12 * HOUR, usage(null, 20), failed);
		await read(t0 + 24 * HOUR, usage(null, 30), failed);
		expect(banked(await read(t0 + 25 * HOUR, null, failed))).toEqual([]);
		await read(t0 + 36 * HOUR, usage(null, 40), failed);
		const [entry] = Object.values(JSON.parse(readFileSync(resolveUsageCacheFile({}, home, "codex"), "utf-8")).entries);
		expect(entry.carried).toBeUndefined();
		expect(entry.data.extras.filter(extra => extra.id.startsWith("banked"))).toEqual([]);
		await read(t0 + 48 * HOUR, usage(null, 50), failed);
		const stale = await read(NOW, null, failed);
		expect(stale).toMatchObject({ status: "ok", error: "Rate limited; showing data from 1h ago; server asks to wait 1m" });
		expect(banked(stale)).toEqual([]);
	});

	test("a carried expiry that has passed is not carried, and takes its count with it", async () => {
		await read(NOW - 2 * HOUR, usage(null), () => detailed(1, iso(NOW - 90 * MINUTE)));
		await read(NOW - HOUR, usage(null, 30), failed);
		expect(banked(await read(NOW, null, failed))).toEqual([]);
	});

	test("a passed expiry still invalidates its count after the expiry itself aged past 24h", async () => {
		// Astra's repro: full reading 25h ago, positive summary 4h ago, expiry 2h ago.
		await read(NOW - 25 * HOUR, usage(2), () => detailed(2, iso(NOW - 2 * HOUR)));
		await read(NOW - 4 * HOUR, usage(2, 30), failed);
		expect(banked(await read(NOW - 90 * MINUTE, null, failed))).toEqual([]);
		expect(banked(await read(NOW, null, failed))).toEqual([]);
		await read(NOW + HOUR, usage(null, 40), failed);
		expect(banked(await read(NOW + 2 * HOUR, null, failed))).toEqual([]);
	});

	test("the wrapper carries per id and never hands the marker to the normalizer", () => {
		const cache = new Map();
		const key = usageCacheKey("codex", "acct-1");
		const normalize = (good, at) => normalizeCodexAccount({}, good, at);
		const body = credits => ({ rate_limit: { primary_window: { used_percent: 1 } }, rate_limit_reset_credits: credits });
		withLastGoodUsage({ usage: body({ available_count: 2, credits: [{ expires_at: expiry }] }) }, { key, cache, now: NOW - HOUR, normalize });
		const partial = { usage: body({ available_count: 3 }), partialExtras: ["banked-resets", "banked-expires"] };
		expect(withLastGoodUsage(partial, { key, cache, now: NOW, normalize })).toEqual({ usage: partial.usage });
		expect(cache.get(key).data.extras.map(extra => [extra.id, extra.value])).toEqual([["banked-resets", "3"], ["banked-expires", expiry]]);
		expect(cache.get(key).carried).toEqual({ "banked-expires": NOW - HOUR });
	});

	test("a predicate keeps a whole family, only when the fresh reading has none of it, and shows it on request", () => {
		const cache = new Map();
		const key = usageCacheKey("claude", "refresh-1");
		const family = id => id.startsWith("limit-reset");
		const options = { key, cache, now: NOW, normalize: (good, at) => normalizeClaudeAccount({}, good, at) };
		const grants = (...counts) => ({ eligible: true, grants: counts.map(resets_left => ({ type: "weekly", resets_left, ends_at: iso(NOW + resets_left * DAY) })) });
		const body = cedar_ember => ({ seven_day: { utilization: 10 }, cedar_ember });
		const stored = () => cache.get(key).data.extras.map(extra => [extra.id, extra.value]);
		const held = [["limit-resets", "3"], ["limit-reset-weekly-1", "1"], ["limit-reset-weekly-2", "2"]];

		withLastGoodUsage({ usage: body(grants(1, 2)) }, { ...options, now: NOW - HOUR });
		const partial = { usage: body(null), partialExtras: family };
		expect(withLastGoodUsage(partial, options)).toEqual({ usage: partial.usage });
		expect(stored()).toEqual(held);
		expect(cache.get(key).carried).toEqual(Object.fromEntries(held.map(([id]) => [id, NOW - HOUR])));
		const shown = withLastGoodUsage(partial, { ...options, showCarried: true });
		expect(shown.carriedExtras.map(extra => [extra.id, extra.value])).toEqual(held);
		// A reading with its own members replaces the family instead of mixing with it.
		expect(withLastGoodUsage({ usage: body(grants(5)), partialExtras: family }, { ...options, showCarried: true }))
			.toEqual({ usage: body(grants(5)) });
		expect(stored()).toEqual([["limit-resets", "5"], ["limit-reset-weekly-1", "5"]]);
		expect(cache.get(key).carried).toBeUndefined();
	});

	test("the file cache only keeps carried times for extras the entry has, never later than the entry", () => {
		const file = resolveUsageCacheFile({}, home, "codex");
		const key = usageCacheKey("codex", "acct-1");
		const data = { windows: [window("weekly", 40, iso(NOW + DAY))], extras: [{ id: "banked-resets", label: "Banked resets", value: "2" }] };
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, JSON.stringify({ version: 2, entries: { [key]: { data, at: NOW,
			carried: { "banked-resets": NOW - HOUR, "banked-expires": NOW - HOUR, credits: NOW + HOUR } } } }));
		expect(createUsageCache({ provider: "codex", home, env: {} }).get(key).carried).toEqual({ "banked-resets": NOW - HOUR });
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
	// The usage endpoint carries its own banked-reset summary count.
	const codexUsage = (readAt, used = 90, banked = 1) => ({ rate_limit: {
		primary_window: { used_percent: used, reset_at: Math.floor((readAt + HOUR) / 1000) },
		secondary_window: { used_percent: 60, limit_window_seconds: 604800, reset_at: Math.floor((readAt + 2 * DAY) / 1000) },
	}, rate_limit_reset_credits: { available_count: banked } });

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
		await json(codex(async url => (url === USAGE_URL ? Response.json(codexUsage(clock, 10, 2))
			: Response.json({ available_count: 2, credits: [{ expires_at: iso(NOW + 5 * DAY) }] }))));
		clock = NOW - 30 * MINUTE;
		const partial = await json(codex(async url => (url === USAGE_URL ? Response.json(codexUsage(clock, 30, 2)) : new Response("", { status: 500 }))));
		expect(partial.extras.filter(extra => extra.id.startsWith("banked")).map(extra => extra.value)).toEqual(["2"]);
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
		// Claude's cooldowns are module-wide per token: a unique token keeps reruns independent.
		const token = `fixture-claude-${randomUUID()}`;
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
			home, env: {}, now: () => clock, fetchFn: async url => { expect(url).toBe(CLAUDE_RESETS_URL); calls++; return reply(); },
			external: () => [{ label: "work", kind: "harness", source: "/fixture/claude.json",
				access: token, refresh: `${token}-refresh`, expires: null }],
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

	describe("Claude limit resets across readings", () => {
		// Claude's cooldowns are module-wide per token: a unique token keeps reruns independent.
		let token;
		let calls;
		beforeEach(() => { token = `fixture-claude-${randomUUID()}`; calls = []; });
		const claude = reply => createClaudeProvider({
			home, env: {}, now: () => clock,
			fetchFn: async (url, options) => { calls.push([url, options.method]); return reply(url); },
			external: () => [{ label: "work", kind: "harness", source: "/fixture/claude.json",
				access: token, refresh: `${token}-refresh`, expires: null }],
		});
		const windows = () => ({
			five_hour: { utilization: 40, resets_at: iso(clock + 3 * HOUR) },
			seven_day: { utilization: 10, resets_at: iso(clock + 3 * DAY) },
		});
		const grants = (...list) => ({ eligible: true, grants: list.map(([resets_left, ends]) => ({ type: "weekly", resets_left, ends_at: iso(ends) })) });
		// One usage read that answers with this reset status (`undefined`: no such field).
		const answering = status => () => Response.json({ ...windows(), spend: null, ...(status === undefined ? {} : { cedar_ember: status }) });
		// The combined read is refused, so the plain read (no reset status) answers.
		const paramsRejected = url => (url === CLAUDE_RESETS_URL ? new Response("unknown parameter", { status: 400 }) : Response.json(windows()));
		const resets = account => account.extras.filter(extra => extra.id.startsWith("limit-reset")).map(extra => [extra.id, extra.value]);
		const resetLines = lines => lines.filter(line => /reset(s)?: \d/.test(line)).map(line => line.replace(/ ·.*/, ""));
		const GET = url => [url, "GET"];

		test("a reading without a reset status keeps the last-known resets; a status with none removes them", async () => {
			clock = NOW - 3 * HOUR;
			const full = await json(claude(answering(grants([1, NOW - HOUR], [2, NOW + 7 * DAY]))));
			expect(resets(full)).toEqual([["limit-resets", "3"], ["limit-reset-weekly-1", "1"], ["limit-reset-weekly-2", "2"]]);
			expect(calls).toEqual([GET(CLAUDE_RESETS_URL)]);

			clock = NOW - 2 * HOUR;
			calls = [];
			const kept = await json(claude(paramsRejected));
			expect(calls).toEqual([GET(CLAUDE_RESETS_URL), GET(CLAUDE_USAGE_URL)]);
			expect(kept).toMatchObject({ status: "ok", error: null });
			expect(kept.staleAt).toBeUndefined();
			expect(kept.extras).toEqual([...full.extras]);
			expect(resetLines(await compact(claude(paramsRejected)))).toEqual(["  Limit resets: 3", "  Weekly reset: 1", "  Weekly resets: 2"]);

			// The group that expired since it was observed is no longer counted.
			clock = NOW;
			calls = [];
			const later = await json(claude(answering(null)));
			expect(calls).toEqual([GET(CLAUDE_RESETS_URL)]);
			expect(later.windows.map(w => w.percentRemaining)).toEqual([60, 90]);
			expect(resets(later)).toEqual([["limit-resets", "2"], ["limit-reset-weekly-2", "2"]]);
			expect(resetLines(await compact(claude(answering(undefined))))).toEqual(["  Limit resets: 2", "  Weekly resets: 2"]);

			// A 429 replays the stored reading, carried resets included, with one request.
			clock = NOW + MINUTE;
			calls = [];
			const limited = await json(claude(() => tooMany()));
			expect(calls).toEqual([GET(CLAUDE_RESETS_URL)]);
			expect(limited).toMatchObject({ status: "ok", staleAt: iso(NOW), error: "Rate limited; showing data from 1m ago; retrying in 5m" });
			expect(resets(limited)).toEqual([["limit-resets", "2"], ["limit-reset-weekly-2", "2"]]);

			// Any reset status is authoritative: no grants means the resets are gone for good.
			clock = NOW + 10 * MINUTE;
			for (const status of [grants(), { eligible: false, ineligible_reason: "tier" }]) {
				expect(resets(await json(claude(answering(status))))).toEqual([]);
				expect(resetLines(await compact(claude(paramsRejected)))).toEqual([]);
				expect(resets(await json(claude(answering(null))))).toEqual([]);
				await json(claude(answering(grants([4, NOW + 7 * DAY]))));
				clock += MINUTE;
			}
		});

		test("a reset status that arrives without usable windows still corrects the stored resets", async () => {
			const statusOnly = status => url => (url === CLAUDE_RESETS_URL ? Response.json({ cedar_ember: status }) : tooMany());
			const held = count => (count ? [["limit-resets", String(count)], ["limit-reset-weekly-1", String(count)]] : []);
			clock = NOW - 4 * HOUR;
			expect(resets(await json(claude(answering(grants([3, NOW + 7 * DAY])))))).toEqual(held(3));

			// Status without limits, and the plain fallback is rate limited: the replay follows the status.
			for (const [left, status] of [[1, grants([1, NOW + 7 * DAY])], [0, grants()], [0, { eligible: false, ineligible_reason: "tier" }]]) {
				clock += 31 * MINUTE;
				calls = [];
				const limited = await json(claude(statusOnly(status)));
				expect(calls).toEqual([GET(CLAUDE_RESETS_URL), GET(CLAUDE_USAGE_URL)]);
				expect(limited).toMatchObject({ status: "ok", staleAt: iso(NOW - 4 * HOUR) });
				expect(resets(limited)).toEqual(held(left));
				clock += 31 * MINUTE;
				expect(resets(await json(claude(() => tooMany())))).toEqual(held(left));
			}
			// So does a later reading that has no status of its own.
			clock += 31 * MINUTE;
			expect(resets(await json(claude(answering(null))))).toEqual([]);
			expect(resetLines(await compact(claude(answering(undefined))))).toEqual([]);
		});

		test("a top-level reset status beside wrapped windows is read too", async () => {
			for (const wrapper of ["usage", "quotas", "quota"]) {
				token = `fixture-claude-${randomUUID()}`;
				clock = NOW - 2 * HOUR;
				expect(resets(await json(claude(answering(grants([2, NOW + 7 * DAY])))))).toHaveLength(2);
				clock = NOW - HOUR;
				const wrapped = status => () => Response.json({ [wrapper]: windows(), cedar_ember: status });
				expect(resets(await json(claude(wrapped(grants([1, NOW + 7 * DAY])))))).toEqual([["limit-resets", "1"], ["limit-reset-weekly-1", "1"]]);
				expect(resets(await json(claude(wrapped(grants()))))).toEqual([]);
				expect(resets(await json(claude(answering(null))))).toEqual([]);
				clock = NOW;
				expect(resets(await json(claude(() => tooMany())))).toEqual([]);
			}
		});

		test("a reset status beside all-null windows corrects the stored resets too", async () => {
			clock = NOW - 2 * HOUR;
			await json(claude(answering(grants([2, NOW + 7 * DAY]))));
			clock = NOW - HOUR;
			const empty = await json(claude(() => Response.json({ five_hour: null, seven_day: null, cedar_ember: grants() })));
			expect(empty).toMatchObject({ status: "error", windows: [] });
			expect(calls.length).toBe(2);

			clock = NOW;
			const limited = await json(claude(() => tooMany()));
			expect(limited).toMatchObject({ status: "ok", staleAt: iso(NOW - 2 * HOUR) });
			expect(limited.windows.map(w => w.percentRemaining)).toEqual([60, 90]);
			expect(resets(limited)).toEqual([]);
			clock = NOW + 10 * MINUTE;
			expect(resets(await json(claude(answering(null))))).toEqual([]);
		});

		test("resets observed more than 24h ago are neither shown, carried again, nor replayed", async () => {
			clock = NOW - 25 * HOUR;
			await json(claude(answering(grants([2, NOW + 7 * DAY]))));
			clock = NOW - 2 * HOUR;
			expect(resets(await json(claude(answering(null))))).toEqual([["limit-resets", "2"], ["limit-reset-weekly-1", "2"]]);

			clock = NOW;
			const limited = await json(claude(() => tooMany()));
			expect(limited).toMatchObject({ status: "ok", staleAt: iso(NOW - 2 * HOUR) });
			expect(resets(limited)).toEqual([]);

			clock = NOW + 10 * MINUTE;
			expect(resets(await json(claude(answering(null))))).toEqual([]);
			expect(resetLines(await compact(claude(answering(null))))).toEqual([]);
			const [entry] = Object.values(JSON.parse(readFileSync(resolveUsageCacheFile({}, home, "claude"), "utf-8")).entries);
			expect(entry.carried).toBeUndefined();
			expect(entry.data.extras).toEqual([]);
		});
	});
});

test("display projection keeps an unknown replayed window as null", () => {
	const account = normalizeCachedAccount({ label: "work" }, { cached: { windows: [window("session", 10, iso(NOW - HOUR))] },
		notice: "Rate limited; showing data from 2h ago", staleAt: iso(NOW - 2 * HOUR) }, new Date(NOW));
	const display = toDisplaySnapshot({ providers: [{ id: "codex", name: "Codex", accounts: [account] }] }).providers[0].accounts[0];
	expect(display.windows[0]).toMatchObject({ percentRemaining: null, resetsAt: null, detail: RESET_SINCE_READING });
	expect(display.status).toBe("ok");
});

test("static output shows the detail of a window with no reset time", () => {
	const account = normalizeCachedAccount({ label: "work" }, { cached: { windows: [
		window("session", 10, iso(NOW - HOUR)), window("weekly", 40, iso(NOW + 2 * DAY)),
	] }, notice: "Rate limited; showing data from 2h ago", staleAt: iso(NOW - 2 * HOUR) }, new Date(NOW));
	const snapshot = { schemaVersion: 2, providers: [{ id: "codex", name: "Codex", accounts: [account] }] };
	for (const cols of [60, 100]) {
		const lines = renderStatic(snapshot, { cols, now: new Date(NOW), color: false }).map(stripAnsi);
		const session = lines.find(line => line.includes("session"));
		expect(session).toContain("--%");
		expect(session).toContain("Reset since");
		expect(lines.find(line => line.includes("weekly"))).not.toContain("Reset since");
	}
});

test("static output shows the detail when every window reset since the reading", () => {
	const account = normalizeCachedAccount({ label: "work" }, { cached: { windows: [
		window("session", 10, iso(NOW - HOUR)), window("weekly", 40, iso(NOW - MINUTE)),
	] }, notice: "Rate limited; showing data from 2h ago", staleAt: iso(NOW - 2 * HOUR) }, new Date(NOW));
	const snapshot = { schemaVersion: 2, providers: [{ id: "codex", name: "Codex", accounts: [account] }] };
	for (const cols of [60, 100]) {
		const lines = renderStatic(snapshot, { cols, now: new Date(NOW), color: false }).map(stripAnsi);
		for (const id of ["session", "weekly"]) {
			const line = lines.find(text => text.includes(id));
			expect(line).toContain("--%");
			expect(line).toContain("Reset since");
		}
	}
});

test("normalizeCachedAccount still accepts options as its third argument", () => {
	const result = { cached: { windows: [window("weekly", 40, iso(Date.now() + DAY))] }, notice: "Rate limited; showing data from 1m ago" };
	expect(normalizeCachedAccount({}, result, { index: 2 }).label).toBe("Account 3");
	expect(normalizeCachedAccount({}, result, new Date(NOW), { index: 0 }).label).toBe("Account 1");
	expect(normalizeCachedAccount({}, { ...result, cached: { windows: [window("s", 5, iso(NOW))] } }, NOW + 1).windows[0].percentRemaining).toBeNull();
});
