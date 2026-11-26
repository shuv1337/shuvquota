import { describe, expect, test } from "bun:test";
import {
	PACE_MIN_ELAPSED_FRACTION,
	PACE_SHORT_MARGIN_FRACTION,
	accountState,
	buildOverview,
	describeExtras,
	formatAgo,
	formatCountdown,
	formatDuration,
	formatPercent,
	formatResetDate,
	formatShortfall,
	primaryWindow,
	projectPace,
} from "../web/quota-model.js";
import { riskFor } from "../web/quota-risk.js";

const NOW = Date.parse("2026-11-26T02:00:00.000Z");
const MIN = 60000;
const HOUR = 3600000;
const DAY = 86400000;
const WEEK_SECONDS = 604800;
const LA = { locale: "en-US", timeZone: "America/Los_Angeles" };

function win(id, percentRemaining, extra = {}) {
	return { id, label: id, percentRemaining, percentUsed: percentRemaining === null ? null : 100 - percentRemaining, resetsAt: null, windowSeconds: null, ...extra };
}

/** A window with a weekly length that resets `untilResetMs` after NOW. */
function weekly(percentRemaining, untilResetMs, extra = {}) {
	return win("weekly", percentRemaining, {
		resetsAt: new Date(NOW + untilResetMs).toISOString(),
		windowSeconds: WEEK_SECONDS,
		...extra,
	});
}

function account(label, windows, extra = {}) {
	return { label, email: null, plan: null, status: "ok", error: null, windows, extras: [], ...extra };
}

function cursorSeat(label, apiRemaining, resetsAt = "2026-12-04T04:52:44.000Z") {
	return account(label, [
		win("api", apiRemaining, { resetsAt }),
		win("total", 80, { resetsAt }),
		win("auto", 100, { resetsAt }),
	]);
}

function provider(id, name, accounts, error = null) {
	return { id, name, error, accounts };
}

function snapshot(providers) {
	return { schemaVersion: 2, generatedAt: new Date(NOW).toISOString(), providers };
}

describe("primaryWindow", () => {
	test("cursor prefers the api window even when another window is lower", () => {
		const seat = account("seat", [win("total", 5), win("api", 70), win("auto", 90)]);
		expect(primaryWindow(seat, "cursor").id).toBe("api");
	});

	test("cursor falls back to the lowest percent when api is not numeric", () => {
		const seat = account("seat", [win("api", null), win("total", 40), win("auto", 20)]);
		expect(primaryWindow(seat, "cursor").id).toBe("auto");
	});

	test("cursor falls back when there is no api window", () => {
		const seat = account("seat", [win("total", 40), win("auto", 60)]);
		expect(primaryWindow(seat, "cursor").id).toBe("total");
	});

	test("other providers use the lowest percent even when an api window exists", () => {
		const other = account("x", [win("api", 70), win("weekly", 30), win("session", 90)]);
		expect(primaryWindow(other, "claude").id).toBe("weekly");
	});

	test("keeps the first window on ties and treats 0 as numeric", () => {
		expect(primaryWindow(account("x", [win("a", 10), win("b", 10)]), "claude").id).toBe("a");
		expect(primaryWindow(account("x", [win("a", 10), win("b", 0)]), "claude").id).toBe("b");
	});

	test("returns null without usable windows", () => {
		expect(primaryWindow(null, "cursor")).toBeNull();
		expect(primaryWindow(account("x", []), "claude")).toBeNull();
		expect(primaryWindow({ windows: "nope" }, "claude")).toBeNull();
		expect(primaryWindow(account("x", [win("a", null), win("b", "n/a"), null]), "claude")).toBeNull();
	});
});

describe("projectPace", () => {
	test("exports the documented constants", () => {
		expect(PACE_MIN_ELAPSED_FRACTION).toBe(0.1);
		expect(PACE_SHORT_MARGIN_FRACTION).toBe(0.1);
	});

	test("flags a weekly window that will run dry days early", () => {
		const pace = projectPace(weekly(39.7, 4 * DAY + 18 * HOUR), NOW);
		expect(pace.status).toBe("short");
		expect(pace.shortfallMs / DAY).toBeGreaterThan(3.2);
		expect(pace.shortfallMs / DAY).toBeLessThan(3.4);
		expect(pace.elapsedFraction).toBeCloseTo(2.25 / 7, 6);
		expect(pace.emptyAt).toBeGreaterThan(NOW);
		expect(pace.emptyAt).toBeLessThan(NOW + 4 * DAY + 18 * HOUR);
		expect(pace.burnPerHour).toBeCloseTo(60.3 / 54, 3);
		expect(formatShortfall(pace)).toBe("Out ~3.3d early");
	});

	test("is early when under a tenth of the window has elapsed", () => {
		const pace = projectPace(weekly(88, 6 * DAY + 20 * HOUR), NOW);
		expect(pace.status).toBe("early");
		expect(pace.emptyAt).toBeNull();
		expect(pace.shortfallMs).toBe(0);
		expect(pace.burnPerHour).toBe(0);
		expect(pace.elapsedFraction).toBeCloseTo(4 / 168, 6);
	});

	test("the early cutoff is exactly a tenth of the window", () => {
		const windowMs = WEEK_SECONDS * 1000;
		expect(projectPace(weekly(50, windowMs * 0.9 + 1), NOW).status).toBe("early");
		expect(projectPace(weekly(50, windowMs * 0.9), NOW).status).toBe("short");
	});

	test("is idle when nothing has been used past the early threshold", () => {
		const pace = projectPace(weekly(100, 3 * DAY), NOW);
		expect(pace.status).toBe("idle");
		expect(pace.emptyAt).toBeNull();
		expect(pace.burnPerHour).toBe(0);
	});

	test("is on-track when usage lasts past the reset", () => {
		const pace = projectPace(weekly(80, 3.5 * DAY), NOW);
		expect(pace.status).toBe("on-track");
		expect(pace.shortfallMs).toBe(0);
		expect(pace.emptyAt).toBeGreaterThan(NOW + 3.5 * DAY);
	});

	test("the margin separates a near miss from a short projection", () => {
		// With 25% used after elapsed fraction e, the window empties 3 * e * W from now,
		// so the margin before reset is (1 - 4e) * W: 0.12 W at e=0.22, 0.08 W at e=0.23.
		const windowMs = WEEK_SECONDS * 1000;
		const at = e => projectPace(weekly(75, (1 - e) * windowMs), NOW);
		expect(at(0.22).status).toBe("short");
		expect(at(0.22).shortfallMs / windowMs).toBeCloseTo(0.12, 6);
		expect(at(0.23).status).toBe("on-track");
	});

	test("a projection that misses the reset by a hair is on-track", () => {
		const pace = projectPace(weekly(50, 3.5 * DAY - HOUR), NOW);
		expect(pace.status).toBe("on-track");
		expect(pace.shortfallMs).toBe(0);
	});

	test("returns null when it cannot be computed", () => {
		expect(projectPace(null, NOW)).toBeNull();
		expect(projectPace(undefined, NOW)).toBeNull();
		expect(projectPace(weekly(null, DAY), NOW)).toBeNull();
		expect(projectPace(weekly("n/a", DAY), NOW)).toBeNull();
		expect(projectPace(weekly(50, DAY, { windowSeconds: null }), NOW)).toBeNull();
		expect(projectPace(weekly(50, DAY, { windowSeconds: 0 }), NOW)).toBeNull();
		expect(projectPace(weekly(50, DAY, { windowSeconds: -5 }), NOW)).toBeNull();
		expect(projectPace(weekly(50, DAY, { windowSeconds: Infinity }), NOW)).toBeNull();
		expect(projectPace(weekly(50, DAY, { resetsAt: null }), NOW)).toBeNull();
		expect(projectPace(weekly(50, DAY, { resetsAt: "garbage" }), NOW)).toBeNull();
		expect(projectPace(weekly(50, 0), NOW)).toBeNull();
		expect(projectPace(weekly(50, -HOUR), NOW)).toBeNull();
		expect(projectPace(weekly(0, DAY), NOW)).toBeNull();
		// Window start in the future: 10-hour window that resets in 20 hours.
		expect(projectPace(weekly(50, 20 * HOUR, { windowSeconds: 36000 }), NOW)).toBeNull();
	});

	test("a window that has just started is early, not null", () => {
		expect(projectPace(weekly(100, WEEK_SECONDS * 1000), NOW).status).toBe("early");
	});
});

describe("accountState", () => {
	test("classifies buckets", () => {
		expect(accountState(cursorSeat("s", 50), "cursor", NOW).bucket).toBe("usable");
		expect(accountState(cursorSeat("s", 0), "cursor", NOW).bucket).toBe("exhausted");
		expect(accountState(null, "cursor", NOW).bucket).toBe("unknown");
		expect(accountState(account("s", [win("api", 50)], { status: "error", error: "boom" }), "cursor", NOW).bucket).toBe("unknown");
		expect(accountState(account("s", [win("api", 50)], { status: "loading" }), "cursor", NOW).bucket).toBe("unknown");
		expect(accountState(account("s", []), "cursor", NOW).bucket).toBe("unknown");
		expect(accountState(account("s", [win("api", null)]), "cursor", NOW).bucket).toBe("unknown");
	});

	test("an ok account carrying a stale-data error stays usable", () => {
		const stale = account("s", [win("api", 50)], { error: "Using cached data" });
		const state = accountState(stale, "cursor", NOW);
		expect(state.bucket).toBe("usable");
		expect(state.remaining).toBe(50);
	});

	test("exposes the clamped remaining and the primary window", () => {
		const state = accountState(account("s", [win("weekly", 142)]), "claude", NOW);
		expect(state.remaining).toBe(100);
		expect(state.window.id).toBe("weekly");
		expect(accountState(null, "claude", NOW).remaining).toBeNull();
	});

	test("without a short pace the risk is the percent tier and statusText is its label", () => {
		const state = accountState(account("s", [win("api", 60)]), "claude", NOW);
		expect(state.risk).toEqual({ id: "safe", label: "Comfortable", copy: "Healthy runway" });
		expect(state.statusText).toBe("Comfortable");
		expect(state.pace).toBeNull();
		expect(accountState(cursorSeat("s", 0), "cursor", NOW).statusText).toBe("Exhausted");
	});

	test("a short pace escalates safe to watch and uses the shortfall as status", () => {
		const seat = account("s", [weekly(58, 5 * DAY)]);
		const pace = projectPace(seat.windows[0], NOW);
		expect(pace.status).toBe("short");
		const state = accountState(seat, "claude", NOW);
		expect(riskFor(seat, seat.windows[0]).id).toBe("safe");
		expect(state.risk.id).toBe("watch");
		expect(state.statusText).toBe(formatShortfall(pace));
	});

	test("a short pace escalates watch to tight and keeps tight at tight", () => {
		const watch = accountState(account("s", [weekly(45, 4 * DAY)]), "claude", NOW);
		expect(watch.pace.status).toBe("short");
		expect(watch.risk.id).toBe("tight");

		const tight = accountState(account("s", [weekly(10, 4 * DAY)]), "claude", NOW);
		expect(tight.pace.status).toBe("short");
		expect(tight.risk.id).toBe("tight");
	});

	test("returns a new risk object and does not mutate what riskFor returned", () => {
		const seat = account("s", [weekly(58, 5 * DAY)]);
		const base = riskFor(seat, seat.windows[0]);
		const snapshotOfBase = { ...base };
		const state = accountState(seat, "claude", NOW);
		expect(state.risk).not.toBe(base);
		expect(base).toEqual(snapshotOfBase);
		expect(riskFor(seat, seat.windows[0])).toEqual(snapshotOfBase);
	});

	test("pace is not computed for unavailable accounts", () => {
		const errored = account("s", [weekly(58, 5 * DAY)], { status: "error", error: "x" });
		const state = accountState(errored, "claude", NOW);
		expect(state.pace).toBeNull();
		expect(state.risk.id).toBe("unknown");
		expect(state.statusText).toBe("Unavailable");
	});

	test("cursor windows never project pace", () => {
		expect(accountState(cursorSeat("s", 40), "cursor", NOW).pace).toBeNull();
	});
});

describe("buildOverview", () => {
	const multi = snapshot([
		provider("claude", "Claude", [account("work", [weekly(58, 5 * DAY)], { plan: "Max" })]),
		provider("cursor", "Cursor", [
			cursorSeat("seat-10", 100),
			cursorSeat("seat-2", 100),
			cursorSeat("seat-3", 40),
			cursorSeat("seat-4", 0, "2026-12-04T04:52:44.000Z"),
			cursorSeat("seat-5", 0, "2026-12-01T04:52:44.000Z"),
			account("seat-6", [], { status: "error", error: "bad token" }),
		]),
		provider("antigravity", "Antigravity", []),
		provider("codex", "Codex", [cursorSeat("only", 0, "2026-12-02T00:00:00.000Z")]),
	]);

	test("chips list every provider with account counts, led by all", () => {
		const { chips } = buildOverview(multi, { now: NOW });
		expect(chips).toEqual([
			{ id: "all", label: "All", count: 8 },
			{ id: "claude", label: "Claude", count: 1 },
			{ id: "cursor", label: "Cursor", count: 6 },
			{ id: "antigravity", label: "Antigravity", count: 0 },
			{ id: "codex", label: "Codex", count: 1 },
		]);
	});

	test("totals count accounts by bucket and skip placeholders", () => {
		expect(buildOverview(multi, { now: NOW }).totals).toEqual({ accounts: 8, usable: 4, exhausted: 3, unknown: 1, hidden: 0 });
	});

	test("groups follow snapshot provider order", () => {
		const { groups } = buildOverview(multi, { now: NOW });
		expect(groups.map(group => group.provider.id)).toEqual(["claude", "cursor", "antigravity", "codex"]);
	});

	test("orders usable rows by remaining then numeric-aware label, then unknown rows", () => {
		const cursor = buildOverview(multi, { now: NOW }).groups[1];
		expect(cursor.rows.map(row => row.account.label)).toEqual(["seat-2", "seat-10", "seat-3", "seat-6"]);
		expect(cursor.rows.map(row => row.state.bucket)).toEqual(["usable", "usable", "usable", "unknown"]);
	});

	test("pulls exhausted rows out of groups, ordered by provider then label", () => {
		const { exhausted, groups } = buildOverview(multi, { now: NOW });
		expect(exhausted.count).toBe(3);
		expect(exhausted.rows.map(row => row.key)).toEqual(["cursor/seat-4", "cursor/seat-5", "codex/only"]);
		for (const group of groups) {
			expect(group.rows.every(row => row.state.bucket !== "exhausted")).toBe(true);
		}
		expect(exhausted.nextResetAt).toBe(Date.parse("2026-12-01T04:52:44.000Z"));
		expect(exhausted.lastResetAt).toBe(Date.parse("2026-12-04T04:52:44.000Z"));
	});

	test("exhausted reset bounds are null when no reset time is known", () => {
		const snap = snapshot([provider("cursor", "Cursor", [account("a", [win("api", 0)]), account("b", [win("api", 0)])])]);
		const { exhausted } = buildOverview(snap, { now: NOW });
		expect(exhausted.count).toBe(2);
		expect(exhausted.nextResetAt).toBeNull();
		expect(exhausted.lastResetAt).toBeNull();
	});

	test("counts use the final risk id over every account of the provider", () => {
		const { groups } = buildOverview(multi, { now: NOW });
		expect(groups[1].counts).toEqual({ total: 6, safe: 2, watch: 1, tight: 0, exhausted: 2, unknown: 1, hidden: 0 });
		expect(groups[0].counts).toEqual({ total: 1, safe: 0, watch: 1, tight: 0, exhausted: 0, unknown: 0, hidden: 0 });
	});

	test("a provider whose accounts are all exhausted stays as a header-only group", () => {
		const snap = snapshot([provider("cursor", "Cursor", [cursorSeat("a", 0), cursorSeat("b", 0), cursorSeat("c", 0)])]);
		const { groups, exhausted } = buildOverview(snap, { now: NOW });
		expect(groups).toHaveLength(1);
		expect(groups[0].rows).toEqual([]);
		expect(groups[0].showHeader).toBe(true);
		expect(groups[0].counts.exhausted).toBe(3);
		expect(exhausted.count).toBe(3);
	});

	test("showHeader rules", () => {
		const { groups } = buildOverview(multi, { now: NOW });
		const byId = Object.fromEntries(groups.map(group => [group.provider.id, group]));
		expect(byId.cursor.showHeader).toBe(true);
		expect(byId.claude.showHeader).toBe(false);
		expect(byId.antigravity.showHeader).toBe(false);
		expect(byId.codex.showHeader).toBe(true);
	});

	test("a zero-account provider yields one placeholder row", () => {
		const snap = snapshot([
			provider("antigravity", "Antigravity", [], "Connect Google AI Pro."),
			provider("grok", "Grok", []),
		]);
		const { groups, totals, chips } = buildOverview(snap, { now: NOW });
		expect(totals.accounts).toBe(0);
		expect(chips[0].count).toBe(0);
		expect(groups).toHaveLength(2);
		const row = groups[0].rows[0];
		expect(groups[0].rows).toHaveLength(1);
		expect(groups[0].showHeader).toBe(false);
		expect(groups[0].counts.total).toBe(0);
		expect(row.account).toBeNull();
		expect(row.state.bucket).toBe("unknown");
		expect(row.key).toBe("antigravity/empty");
		expect(row.title).toBe("Antigravity");
		expect(row.subtitle).toBe("Connect Google AI Pro.");
		expect(row.windows).toEqual([]);
		expect(groups[1].rows[0].subtitle).toBe("No account configured");
		expect(groups[1].provider.error).toBeNull();
	});

	test("duplicate labels get distinct keys and unique labels stay plain", () => {
		const snap = snapshot([provider("cursor", "Cursor", [cursorSeat("dup", 50), cursorSeat("solo", 50), cursorSeat("dup", 20)])]);
		const keys = buildOverview(snap, { now: NOW }).groups[0].rows.map(row => row.key);
		expect(keys.sort()).toEqual(["cursor/dup#0", "cursor/dup#2", "cursor/solo"]);
	});

	test("providerFilter restricts groups, exhausted and totals but not chips", () => {
		const all = buildOverview(multi, { now: NOW });
		const filtered = buildOverview(multi, { now: NOW, providerFilter: "cursor" });
		expect(filtered.chips).toEqual(all.chips);
		expect(filtered.groups.map(group => group.provider.id)).toEqual(["cursor"]);
		expect(filtered.totals).toEqual({ accounts: 6, usable: 3, exhausted: 2, unknown: 1, hidden: 0 });
		expect(filtered.exhausted.count).toBe(2);
		expect(filtered.exhausted.rows.every(row => row.provider.id === "cursor")).toBe(true);
		expect(buildOverview(multi, { now: NOW, providerFilter: "nothing" }).groups).toEqual([]);
	});

	test("hiddenProviders drops several providers but keeps every chip", () => {
		const all = buildOverview(multi, { now: NOW });
		const ids = all.groups.map(group => group.provider.id);
		const hidden = buildOverview(multi, { now: NOW, hiddenProviders: new Set(["cursor"]) });
		expect(hidden.chips).toEqual(all.chips);
		expect(hidden.groups.map(group => group.provider.id)).toEqual(ids.filter(id => id !== "cursor"));
		expect(hidden.exhausted.rows.some(row => row.provider.id === "cursor")).toBe(false);
		expect(hidden.totals.accounts).toBe(all.totals.accounts - 6);
		const none = buildOverview(multi, { now: NOW, hiddenProviders: ids });
		expect(none.groups).toEqual([]);
		expect(none.totals).toEqual({ accounts: 0, usable: 0, exhausted: 0, unknown: 0, hidden: 0 });
		expect(buildOverview(multi, { now: NOW, hiddenProviders: [] }).groups.length).toBe(ids.length);
	});

	test("hiddenAccounts drops rows by key from groups, the fold and totals", () => {
		const all = buildOverview(multi, { now: NOW });
		const cursor = all.groups.find(group => group.provider.id === "cursor");
		const usableKey = cursor.rows[0].key;
		const exhaustedKey = all.exhausted.rows.find(row => row.provider.id === "cursor").key;
		const hidden = buildOverview(multi, { now: NOW, hiddenAccounts: [usableKey, exhaustedKey] });
		const group = hidden.groups.find(item => item.provider.id === "cursor");
		expect(group.rows.map(row => row.key)).not.toContain(usableKey);
		expect(group.rows.map(row => row.title)).toEqual(cursor.rows.slice(1).map(row => row.title));
		expect(hidden.exhausted.rows.map(row => row.key)).not.toContain(exhaustedKey);
		expect(hidden.exhausted.count).toBe(all.exhausted.count - 1);
		expect(group.counts.hidden).toBe(2);
		expect(group.counts.total).toBe(cursor.counts.total);
		expect(group.counts.exhausted).toBe(cursor.counts.exhausted - 1);
		expect(hidden.totals.hidden).toBe(2);
		expect(hidden.totals.accounts).toBe(all.totals.accounts - 2);
		expect(hidden.chips).toEqual(all.chips);
	});

	test("a provider with every account hidden has no group", () => {
		const all = buildOverview(multi, { now: NOW });
		const keys = [
			...all.groups.find(group => group.provider.id === "cursor").rows,
			...all.exhausted.rows.filter(row => row.provider.id === "cursor"),
		].map(row => row.key);
		const hidden = buildOverview(multi, { now: NOW, hiddenAccounts: keys });
		expect(hidden.groups.map(group => group.provider.id)).not.toContain("cursor");
		expect(hidden.exhausted.rows.some(row => row.provider.id === "cursor")).toBe(false);
		expect(hidden.totals.hidden).toBe(keys.length);
	});

	test("titles and subtitles for multi-account providers", () => {
		const row = buildOverview(multi, { now: NOW }).groups[1].rows[0];
		expect(row.title).toBe("seat-2");
		expect(row.subtitle).toBeNull();
		const withPlan = snapshot([
			provider("claude", "Claude", [account("a", [win("w", 50)], { plan: "Max" }), account("b", [win("w", 40)])]),
		]);
		const rows = buildOverview(withPlan, { now: NOW }).groups[0].rows;
		expect(rows.map(r => [r.title, r.subtitle])).toEqual([["a", "Max"], ["b", null]]);
	});

	test("titles and subtitles for single-account providers", () => {
		const build = acct => buildOverview(snapshot([provider("codex", "Codex", [acct])]), { now: NOW }).groups[0].rows[0];
		expect(build(account("work", [win("w", 50)], { plan: "Pro" }))).toMatchObject({ title: "Codex", subtitle: "Pro · work" });
		expect(build(account("Pro 20x", [win("w", 50)]))).toMatchObject({ title: "Codex", subtitle: "Pro 20x" });
		expect(build(account("", [win("w", 50)], { plan: "Pro" }))).toMatchObject({ title: "Codex", subtitle: "Pro" });
		expect(build(account("", [win("w", 50)])).subtitle).toBeNull();
		expect(build(account("Codex", [win("w", 50)])).subtitle).toBeNull();
	});

	test("never emits a missing-plan placeholder", () => {
		const json = JSON.stringify(buildOverview(multi, { now: NOW }));
		expect(json).not.toContain("Plan not reported");
	});

	test("notice carries the account error only for ok accounts", () => {
		const snap = snapshot([
			provider("claude", "Claude", [
				account("stale", [win("w", 50)], { error: "Using cached data" }),
				account("down", [win("w", 50)], { status: "error", error: "bad token" }),
				account("fine", [win("w", 60)]),
			]),
		]);
		const rows = Object.fromEntries(buildOverview(snap, { now: NOW }).groups[0].rows.map(row => [row.account.label, row]));
		expect(rows.stale.notice).toBe("Using cached data");
		expect(rows.stale.state.bucket).toBe("usable");
		expect(rows.down.notice).toBeNull();
		expect(rows.fine.notice).toBeNull();
	});

	test("row windows list every window with primary flag, percent-only risk and pace", () => {
		const acct = account("a", [
			weekly(58, 5 * DAY),
			win("session", 90, { resetsAt: new Date(NOW + HOUR).toISOString(), windowSeconds: 18000 }),
			win("odd", null),
		]);
		const snap = snapshot([provider("claude", "Claude", [acct])]);
		const row = buildOverview(snap, { now: NOW }).groups[0].rows[0];
		expect(row.windows.map(w => w.id)).toEqual(["weekly", "session", "odd"]);
		expect(row.windows.map(w => w.isPrimary)).toEqual([true, false, false]);
		expect(row.windows[0]).toMatchObject({ remaining: 58, riskId: "safe", label: "weekly" });
		expect(row.windows[0].pace.status).toBe("short");
		expect(row.state.risk.id).toBe("watch");
		expect(row.windows[1].pace.status).toBe("on-track");
		expect(row.windows[2]).toMatchObject({ remaining: null, riskId: "unknown", pace: null, resetsAt: null });
	});

	test("tolerates malformed input", () => {
		const empty = {
			totals: { accounts: 0, usable: 0, exhausted: 0, unknown: 0, hidden: 0 },
			chips: [{ id: "all", label: "All", count: 0 }],
			groups: [],
			exhausted: { count: 0, rows: [], nextResetAt: null, lastResetAt: null },
		};
		expect(buildOverview(null, { now: NOW })).toEqual(empty);
		expect(buildOverview(undefined, { now: NOW })).toEqual(empty);
		expect(buildOverview({}, { now: NOW })).toEqual(empty);
		expect(buildOverview({ providers: "x" }, { now: NOW })).toEqual(empty);
		expect(buildOverview({ providers: [null, 3, "x"] }, { now: NOW })).toEqual(empty);
		expect(() => buildOverview(null)).not.toThrow();
	});

	test("tolerates missing arrays and non-numeric percents inside providers", () => {
		const snap = {
			providers: [
				{ id: "claude", name: "Claude" },
				{ id: "cursor", name: "Cursor", accounts: [null, { label: "a" }, { label: "b", windows: [{ id: "x", percentRemaining: "n/a" }, null], extras: 7 }] },
			],
		};
		let overview;
		expect(() => {
			overview = buildOverview(snap, { now: NOW });
		}).not.toThrow();
		expect(overview.totals).toEqual({ accounts: 2, usable: 0, exhausted: 0, unknown: 2, hidden: 0 });
		expect(overview.groups[0].rows[0].account).toBeNull();
		expect(overview.groups[1].rows.map(row => row.state.bucket)).toEqual(["unknown", "unknown"]);
		expect(overview.groups[1].rows[1].windows).toHaveLength(1);
	});
});

describe("formatPercent", () => {
	test("never reads 0 while quota remains or 100 while some is used", () => {
		expect(formatPercent(0)).toBe("0");
		expect(formatPercent(0.0001)).toBe("<1");
		expect(formatPercent(0.9)).toBe("<1");
		expect(formatPercent(1)).toBe("1");
		expect(formatPercent(1.2)).toBe("1");
		expect(formatPercent(1.5)).toBe("2");
		expect(formatPercent(50.4)).toBe("50");
		expect(formatPercent(99)).toBe("99");
		expect(formatPercent(99.6)).toBe("99");
		expect(formatPercent(99.99)).toBe("99");
		expect(formatPercent(100)).toBe("100");
		expect(formatPercent(120)).toBe("100");
		expect(formatPercent(-3)).toBe("0");
	});

	test("shows a dash for non-numeric values", () => {
		for (const value of [null, undefined, "", "abc", NaN, Infinity]) expect(formatPercent(value)).toBe("—");
	});
});

describe("formatDuration", () => {
	test("never shows three units", () => {
		expect(formatDuration(8 * DAY + 2 * HOUR + 30 * MIN)).toBe("8d 2h");
		expect(formatDuration(3 * HOUR + 45 * MIN + 59000)).toBe("3h 45m");
		expect(formatDuration(12 * MIN)).toBe("12m");
		expect(formatDuration(DAY)).toBe("1d 0h");
		expect(formatDuration(HOUR)).toBe("1h 0m");
	});

	test("unit edges", () => {
		expect(formatDuration(0)).toBe("<1m");
		expect(formatDuration(59999)).toBe("<1m");
		expect(formatDuration(MIN)).toBe("1m");
		expect(formatDuration(HOUR - 1)).toBe("59m");
		expect(formatDuration(DAY - 1)).toBe("23h 59m");
		expect(formatDuration(-5 * MIN)).toBe("<1m");
		expect(formatDuration(NaN)).toBe("—");
		expect(formatDuration("x")).toBe("—");
	});
});

describe("formatCountdown", () => {
	test("counts down, then says due", () => {
		expect(formatCountdown(new Date(NOW + 8 * DAY + 2 * HOUR).toISOString(), NOW)).toBe("in 8d 2h");
		expect(formatCountdown(new Date(NOW + 30 * 1000).toISOString(), NOW)).toBe("in <1m");
		expect(formatCountdown(new Date(NOW).toISOString(), NOW)).toBe("due now");
		expect(formatCountdown(new Date(NOW - DAY).toISOString(), NOW)).toBe("due now");
	});

	test("dash without a parseable time", () => {
		expect(formatCountdown(null, NOW)).toBe("—");
		expect(formatCountdown(undefined, NOW)).toBe("—");
		expect(formatCountdown("garbage", NOW)).toBe("—");
	});
});

describe("formatAgo", () => {
	const ago = ms => formatAgo(new Date(NOW - ms).toISOString(), NOW);

	test("buckets by unit", () => {
		expect(ago(0)).toBe("just now");
		expect(ago(4999)).toBe("just now");
		expect(ago(5000)).toBe("5s ago");
		expect(ago(12 * 1000)).toBe("12s ago");
		expect(ago(59999)).toBe("59s ago");
		expect(ago(MIN)).toBe("1m ago");
		expect(ago(3 * MIN + 20000)).toBe("3m ago");
		expect(ago(HOUR)).toBe("1h ago");
		expect(ago(2 * HOUR + 59 * MIN)).toBe("2h ago");
		expect(ago(DAY)).toBe("1d ago");
		expect(ago(3 * DAY + 5 * HOUR)).toBe("3d ago");
	});

	test("future timestamps read as just now; unparseable as a dash", () => {
		expect(formatAgo(new Date(NOW + HOUR).toISOString(), NOW)).toBe("just now");
		expect(formatAgo(null, NOW)).toBe("—");
		expect(formatAgo("nope", NOW)).toBe("—");
	});
});

describe("formatResetDate", () => {
	test("today, tomorrow and later dates in a pinned time zone", () => {
		// NOW is Nov 25, 6:00 PM in Los Angeles.
		expect(formatResetDate("2026-11-26T07:12:00.000Z", NOW, LA)).toBe("Today 11:12 PM");
		expect(formatResetDate("2026-11-26T10:00:00.000Z", NOW, LA)).toBe("Tomorrow 2:00 AM");
		expect(formatResetDate("2026-12-02T22:12:00.000Z", NOW, LA)).toBe("Dec 2, 2:12 PM");
	});

	test("adds the year only when it differs from the current one", () => {
		expect(formatResetDate("2027-01-05T22:12:00.000Z", NOW, LA)).toBe("Jan 5, 2027, 2:12 PM");
		expect(formatResetDate("2026-12-31T22:12:00.000Z", NOW, LA)).toBe("Dec 31, 2:12 PM");
	});

	test("judges today and tomorrow in the formatting time zone", () => {
		const at = Date.parse("2026-11-25T23:00:00.000Z");
		const reset = "2026-11-26T03:00:00.000Z";
		expect(formatResetDate(reset, at, LA)).toBe("Today 7:00 PM");
		expect(formatResetDate(reset, at, { locale: "en-US", timeZone: "UTC" })).toBe("Tomorrow 3:00 AM");
	});

	test("year boundary: a reset on Jan 1 is tomorrow on Dec 31", () => {
		const at = Date.parse("2026-12-31T20:00:00.000Z");
		expect(formatResetDate("2027-01-01T20:00:00.000Z", at, LA)).toBe("Tomorrow 12:00 PM");
	});

	test("uses plain spaces and tolerates missing options", () => {
		expect(formatResetDate("2026-12-02T22:12:00.000Z", NOW, LA)).not.toMatch(/[\u202f\u00a0]/);
		expect(typeof formatResetDate("2026-12-02T22:12:00.000Z", NOW)).toBe("string");
	});

	test("dash when unparseable", () => {
		expect(formatResetDate(null, NOW, LA)).toBe("—");
		expect(formatResetDate("garbage", NOW, LA)).toBe("—");
	});
});

describe("formatShortfall", () => {
	const short = shortfallMs => ({ status: "short", shortfallMs });

	test("scales from days to hours to minutes", () => {
		expect(formatShortfall(short(3.3 * DAY))).toBe("Out ~3.3d early");
		expect(formatShortfall(short(36 * HOUR))).toBe("Out ~1.5d early");
		expect(formatShortfall(short(36 * HOUR - 1))).toBe("Out ~35h early");
		expect(formatShortfall(short(14.4 * HOUR))).toBe("Out ~14h early");
		expect(formatShortfall(short(HOUR))).toBe("Out ~1h early");
		expect(formatShortfall(short(HOUR - 1))).toBe("Out ~59m early");
		expect(formatShortfall(short(30 * MIN))).toBe("Out ~30m early");
		expect(formatShortfall(short(10))).toBe("Out ~1m early");
	});

	test("is empty unless the pace is short", () => {
		expect(formatShortfall(null)).toBe("");
		expect(formatShortfall(undefined)).toBe("");
		expect(formatShortfall({ status: "on-track", shortfallMs: 0 })).toBe("");
		expect(formatShortfall({ status: "early", shortfallMs: 5 * DAY })).toBe("");
	});
});

describe("describeExtras", () => {
	test("keeps labels, formats timestamps and drops empty values", () => {
		const acct = account("a", [], {
			extras: [
				{ id: "credits", label: "Credits", value: "55,896" },
				{ id: "banked-resets", label: "Banked resets", value: "2" },
				{ id: "banked-expires", label: "Next banked expiry", value: "2026-12-01T22:53:32.471Z" },
				{ id: "empty", label: "Empty", value: "" },
				{ id: "blank", label: "Blank", value: "   " },
				{ id: "nil", label: "Nil", value: null },
				null,
			],
		});
		expect(describeExtras(acct, NOW, LA)).toEqual([
			{ label: "Credits", value: "55,896" },
			{ label: "Banked resets", value: "2" },
			{ label: "Next banked expiry", value: "Dec 1, 2:53 PM" },
		]);
	});

	test("appends the expiry of per-type limit resets", () => {
		const acct = account("a", [], {
			extras: [
				{ id: "limit-resets", label: "Limit resets", value: "2" },
				{ id: "limit-reset-weekly-2", label: "Weekly reset", value: "1", reset: { type: "weekly", count: 1, expiresAt: "2026-12-10T22:00:00.000Z" } },
				{ id: "limit-reset-fable-1", label: "Fable reset", value: "1", reset: { type: "fable", count: 1, expiresAt: "bad" } },
				{ id: "source", label: "Source", value: "Read-only" },
			],
		});
		expect(describeExtras(acct, NOW, LA)).toEqual([
			{ label: "Limit resets", value: "2" },
			{ label: "Weekly reset", value: "1 · expires Dec 10, 2:00 PM" },
			{ label: "Fable reset", value: "1" },
			{ label: "Source", value: "Read-only" },
		]);
	});

	test("returns an empty list when there is nothing to show", () => {
		expect(describeExtras(account("a", []), NOW, LA)).toEqual([]);
		expect(describeExtras(null, NOW, LA)).toEqual([]);
		expect(describeExtras({ extras: "x" }, NOW)).toEqual([]);
	});
});

test("single-account subtitle drops a plan the label already names", () => {
	const snapshot = {
		providers: [{
			id: "codex",
			name: "Codex",
			accounts: [{ label: "Pro 20x", plan: "Pro", status: "ok", windows: [], extras: [] }],
		}],
	};
	expect(buildOverview(snapshot, { now: 0 }).groups[0].rows[0].subtitle).toBe("Pro 20x");
});
