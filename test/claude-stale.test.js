import { expect, test } from "bun:test";
import { fetchClaudeOAuthUsage } from "../lib/claude-usage.js";
import { withLastGoodUsage } from "../lib/providers/claude.js";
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
	expect(withLastGoodUsage({ success: false, status: 429, error: "Rate limited; retry in 300 seconds" }, "k", cache, 0))
		.toEqual({ error: "Rate limited; retry in 300 seconds" });
	expect(withLastGoodUsage({ success: true, data }, "k", cache, 0)).toEqual({ usage: data });
	expect(withLastGoodUsage({ success: false, status: 429, retryAt: 22 * MINUTE }, "k", cache, 12 * MINUTE))
		.toEqual({ usage: data, notice: "Rate limited; showing data from 12m ago; retrying in 10m" });
	expect(withLastGoodUsage({ success: false, status: 401, error: "HTTP 401" }, "k", cache, MINUTE)).toEqual({ error: "HTTP 401" });
	expect(withLastGoodUsage({ success: false, status: 429, error: "x" }, "other", cache, MINUTE)).toEqual({ error: "x" });
	expect(withLastGoodUsage({ success: false, status: 429, error: "x" }, "k", cache, 25 * 60 * MINUTE)).toEqual({ error: "x" });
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
