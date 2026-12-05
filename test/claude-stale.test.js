import { expect, test } from "bun:test";
import { fetchClaudeOAuthUsage } from "../lib/claude-usage.js";
import { RETRY_PHRASE_RETRYING, usageCacheKey, withLastGoodUsage } from "../lib/providers/_util.js";
import { toClaudeUsageResult } from "../lib/providers/claude.js";
import { normalizeClaudeAccount, toPublicSnapshot } from "../lib/snapshot.js";
import { cardHeight, computeLayout } from "../lib/tui/layout.js";
import { renderCard, renderCompact, renderTable } from "../lib/tui/render.js";
import { stripAnsi } from "../lib/tui/width.js";

const MINUTE = 60 * 1000;

test("Claude waits 5, 10, 20, then 30 minutes on consecutive 429s and resets after success", async () => {
	let clock = 1000;
	let reply = "limit";
	const options = { now: () => clock, fetchFn: async () => reply === "limit"
		? new Response(null, { status: 429, headers: { "Retry-After": "0" } })
		: Response.json({ five_hour: { utilization: 10 } }) };
	const waits = [];
	for (let i = 0; i < 5; i++) {
		const result = await fetchClaudeOAuthUsage("fixture-backoff", options);
		waits.push((result.retryAt - clock) / MINUTE);
		clock = result.retryAt;
	}
	expect(waits).toEqual([5, 10, 20, 30, 30]);
	reply = "ok";
	expect((await fetchClaudeOAuthUsage("fixture-backoff", options)).success).toBe(true);
	reply = "limit";
	expect(((await fetchClaudeOAuthUsage("fixture-backoff", options)).retryAt - clock) / MINUTE).toBe(5);
});

test("Claude strike count resets after an hour clear of rate limits", async () => {
	let clock = 1000;
	const options = { now: () => clock, fetchFn: async () => new Response(null, { status: 429 }) };
	const first = await fetchClaudeOAuthUsage("fixture-strike-memory", options);
	clock = first.retryAt + 61 * MINUTE;
	expect(((await fetchClaudeOAuthUsage("fixture-strike-memory", options)).retryAt - clock) / MINUTE).toBe(5);
});

test("a 429 serves the last good reading with a stale notice; other failures stay errors", () => {
	const cache = new Map();
	const data = { five_hour: { utilization: 40 } };
	const normalize = (good, at) => normalizeClaudeAccount({ label: "work" }, good, at);
	const key = usageCacheKey("claude", "fixture-refresh");
	const claude = (raw, k, now) => withLastGoodUsage(toClaudeUsageResult(raw),
		{ key: k, cache, now, normalize, retryPhrase: RETRY_PHRASE_RETRYING });
	expect(claude({ success: false, status: 429, error: "Rate limited; retry in 300 seconds" }, key, 0))
		.toEqual({ error: "Rate limited; retry in 300 seconds" });
	expect(claude({ success: true, data }, key, 0)).toEqual({ usage: data });
	const stale = claude({ success: false, status: 429, error: "Rate limited; retry in 600 seconds", retryAt: 22 * MINUTE }, key, 12 * MINUTE);
	expect(stale).toMatchObject({ notice: "Rate limited; showing data from 12m ago; retrying in 10m", staleAt: new Date(0).toISOString(),
		rateLimitError: "Rate limited; retry in 600 seconds" });
	expect(stale.cached.windows.map(w => w.percentRemaining)).toEqual([60]);
	expect(claude({ success: false, status: 401, error: "HTTP 401" }, key, MINUTE)).toEqual({ error: "HTTP 401" });
	expect(claude({ success: false, status: 429, error: "x" }, usageCacheKey("claude", "other"), MINUTE)).toEqual({ error: "x" });
	expect(claude({ success: false, status: 429, error: "x" }, key, 25 * 60 * MINUTE)).toEqual({ error: "x" });
});

test("Claude relative resets in a replayed reading count from when it was read", () => {
	const readAt = new Date("2026-01-10T00:00:00.000Z");
	const account = normalizeClaudeAccount({ label: "work" }, {
		usage: { five_hour: { utilization: 40, reset_after_seconds: 3600 } },
		notice: "Rate limited; showing data from 30m ago",
		staleAt: readAt.toISOString(),
	}, new Date(+readAt + 30 * MINUTE));
	expect(account.windows[0].resetsAt).toBe("2026-01-10T01:00:00.000Z");
	expect(account.staleAt).toBe(readAt.toISOString());
});

function staleSnapshot() {
	const account = normalizeClaudeAccount({ label: "work" }, {
		usage: { five_hour: { utilization: 40, resets_at: "2026-01-10T03:00:00.000Z" }, seven_day: { utilization: 6 } },
		notice: "Rate limited; showing data from 12m ago; retrying in 10m",
	}, new Date("2026-01-10T00:00:00.000Z"));
	return { schemaVersion: 2, providers: [{ id: "claude", name: "Claude", accounts: [account] }] };
}

test("stale data normalizes as ok with its notice, and survives the public projection", () => {
	const account = staleSnapshot().providers[0].accounts[0];
	expect(account).toMatchObject({ status: "ok", error: "Rate limited; showing data from 12m ago; retrying in 10m" });
	expect(account.windows.map(w => w.percentRemaining)).toEqual([60, 94]);
	expect(toPublicSnapshot(staleSnapshot()).providers[0].accounts[0].error)
		.toBe("Rate limited; showing data from 12m ago; retrying in 10m");
});

test("renderers show the notice and keep exact card heights", () => {
	const opts = { now: new Date("2026-01-10T00:00:00.000Z"), color: false };
	const card = computeLayout(staleSnapshot(), { cols: 100 }).cards[0];
	for (const tier of [1, 2, 3]) {
		const lines = renderCard(card, { ...opts, tier, width: 70 });
		expect(lines).toHaveLength(cardHeight(card, tier));
		expect(lines.some(line => stripAnsi(line).includes("▲ Rate limited"))).toBe(true);
	}
	const table = renderTable(computeLayout(staleSnapshot(), { cols: 100, rows: 1 }), opts).map(stripAnsi);
	expect(table.some(line => line.includes("▲ Rate limited"))).toBe(true);
	expect(renderCompact(staleSnapshot(), opts).map(stripAnsi)).toContain("  ▲ Rate limited; showing data from 12m ago; retrying in 10m");
});

test("the last good reading survives across runs through the on-disk cache", async () => {
	const { mkdtempSync, rmSync, statSync, readFileSync, writeFileSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const { createUsageCache, resolveUsageCacheFile } = await import("../lib/claude-usage-cache.js");
	const home = mkdtempSync(join(tmpdir(), "shuvquota-usage-cache-"));
	try {
		const file = resolveUsageCacheFile({}, home);
		expect(file).toBe(join(home, ".local", "state", "shuvquota", "claude-usage.json"));
		writeFileSync(join(home, "garbage.json"), "{nope");
		expect(createUsageCache({ file: join(home, "garbage.json") }).get("sha256:k")).toBeUndefined();

		const data = { five_hour: { utilization: 40 } };
		const normalize = (good, at) => normalizeClaudeAccount({ label: "work" }, good, at);
		const [k, other, third] = ["a", "b", "c"].map(id => usageCacheKey("claude", id));
		const remember = (result, key, cache, now) => withLastGoodUsage(result, { key, cache, now, normalize, retryPhrase: RETRY_PHRASE_RETRYING });
		const first = createUsageCache({ home, env: {} });
		remember({ usage: data }, k, first, 0);
		expect(statSync(file).mode & 0o777).toBe(0o600);
		expect(readFileSync(file, "utf-8")).not.toContain("access");

		// A fresh process (new cache instance) falls back to the stored reading on a 429.
		const second = createUsageCache({ home, env: {} });
		expect(remember({ error: "HTTP 429", rateLimited: true, retryAt: 10 * MINUTE }, k, second, 5 * MINUTE))
			.toMatchObject({ notice: "Rate limited; showing data from 5m ago; retrying in 5m", staleAt: new Date(0).toISOString() });

		// Writers merge rather than clobber each other's accounts.
		remember({ usage: data }, other, second, MINUTE);
		remember({ usage: data }, third, createUsageCache({ home, env: {} }), MINUTE);
		const merged = createUsageCache({ home, env: {} });
		for (const key of [k, other, third]) expect(merged.get(key)).toBeDefined();
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});
