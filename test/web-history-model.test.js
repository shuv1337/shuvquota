import { describe, expect, test } from "bun:test";
import {
	CHART,
	DEFAULT_RANGE_ID,
	RANGES,
	buildEntry,
	buildHistoryView,
	changeOverRange,
	entryRows,
	formatDelta,
	historyKeyFor,
	lastReset,
	normalizeHistory,
	rangeById,
	scaleRuns,
	selectSeries,
	snapshotFromHistory,
	splitAtGaps,
	windowIdsFor,
} from "../web/history-model.js";
import { buildOverview } from "../web/quota-model.js";

const NOW = Date.parse("2026-11-26T12:00:00.000Z");
const MIN = 60000;
const HOUR = 3600000;
const DAY = 86400000;
const INTERVAL = 15 * MIN;

/** Samples every 15 minutes ending at NOW; `values(i, t)` returns the account map for step i (0 = oldest). */
function sampleRun(count, values, { end = NOW, step = INTERVAL } = {}) {
	return Array.from({ length: count }, (_, index) => {
		const t = end - (count - 1 - index) * step;
		return { t, accounts: values(index, t) };
	});
}

function win(id, percentRemaining) {
	return { id, label: id.toUpperCase(), percentRemaining, resetsAt: null, windowSeconds: null };
}

function account(label, windows, extra = {}) {
	return { label, email: null, plan: null, status: "ok", error: null, extras: [], windows, ...extra };
}

describe("ranges", () => {
	test("offers 24h, 3d and 8d with 3d as the default", () => {
		expect(RANGES.map(range => range.id)).toEqual(["24h", "3d", "8d"]);
		expect(RANGES.map(range => range.ms)).toEqual([DAY, 3 * DAY, 8 * DAY]);
		expect(DEFAULT_RANGE_ID).toBe("3d");
	});

	test("rangeById falls back to the default for unknown ids", () => {
		expect(rangeById("8d").ms).toBe(8 * DAY);
		expect(rangeById("nope").id).toBe("3d");
	});
});

describe("normalizeHistory", () => {
	test("sorts oldest first, drops malformed samples and non-numeric values, clamps", () => {
		const history = normalizeHistory({
			sampleIntervalMs: 600000,
			retentionMs: 1000,
			samples: [
				{ at: "2026-11-26T11:00:00Z", accounts: { "a/x": { w: 50, bad: "7", nan: null, over: 140, under: -3 } } },
				{ at: "not a date", accounts: {} },
				{ at: "2026-11-26T10:00:00Z", accounts: { "a/x": { w: 60 }, "a/y": null } },
				{ accounts: {} },
				null,
			],
		});
		expect(history.sampleIntervalMs).toBe(600000);
		expect(history.retentionMs).toBe(1000);
		expect(history.samples.map(sample => sample.t)).toEqual([Date.parse("2026-11-26T10:00:00Z"), Date.parse("2026-11-26T11:00:00Z")]);
		expect(history.samples[0].accounts).toEqual({ "a/x": { w: 60 } });
		expect(history.samples[1].accounts["a/x"]).toEqual({ w: 50, over: 100, under: 0 });
	});

	test("tolerates garbage payloads and defaults the interval", () => {
		for (const payload of [null, undefined, 5, "x", {}, { samples: "no" }]) {
			const history = normalizeHistory(payload);
			expect(history.samples).toEqual([]);
			expect(history.sampleIntervalMs).toBe(900000);
			expect(history.retentionMs).toBeNull();
		}
	});
});

describe("selectSeries", () => {
	const samples = sampleRun(96, index => ({ "a/x": { w: 100 - index }, "a/y": index % 2 ? { v: 1 } : { w: 5 } }));

	test("returns only samples inside the inclusive range, oldest first", () => {
		const points = selectSeries(samples, "a/x", "w", { now: NOW, rangeMs: HOUR });
		expect(points).toHaveLength(5);
		expect(points[0].t).toBe(NOW - HOUR);
		expect(points.at(-1)).toEqual({ t: NOW, v: 100 - 95 });
	});

	test("skips samples where the account or window is missing", () => {
		const points = selectSeries(samples, "a/y", "w", { now: NOW, rangeMs: 2 * DAY });
		expect(points).toHaveLength(48);
		expect(selectSeries(samples, "a/none", "w", { now: NOW, rangeMs: DAY })).toEqual([]);
		expect(selectSeries(samples, "a/x", "none", { now: NOW, rangeMs: DAY })).toEqual([]);
	});

	test("ignores samples after now", () => {
		const points = selectSeries(samples, "a/x", "w", { now: NOW - HOUR, rangeMs: DAY });
		expect(points.at(-1).t).toBe(NOW - HOUR);
	});

	test("windowIdsFor lists the windows seen in range in first-seen order", () => {
		expect(windowIdsFor(samples, "a/y", { now: NOW, rangeMs: DAY })).toEqual(["w", "v"]);
		expect(windowIdsFor(samples, "a/x", { now: NOW, rangeMs: DAY })).toEqual(["w"]);
	});
});

describe("splitAtGaps", () => {
	const point = minutes => ({ t: NOW + minutes * MIN, v: 50 });

	test("keeps samples one interval apart together", () => {
		expect(splitAtGaps([point(0), point(15), point(30)], 3 * INTERVAL)).toHaveLength(1);
	});

	test("keeps a single missed sample and breaks past three intervals", () => {
		expect(splitAtGaps([point(0), point(30)], 3 * INTERVAL)).toHaveLength(1);
		expect(splitAtGaps([point(0), point(45)], 3 * INTERVAL)).toHaveLength(1);
		const runs = splitAtGaps([point(0), point(15), point(61), point(76)], 3 * INTERVAL);
		expect(runs.map(run => run.length)).toEqual([2, 2]);
	});

	test("handles empty and single-point input", () => {
		expect(splitAtGaps([], INTERVAL)).toEqual([]);
		expect(splitAtGaps([point(0)], INTERVAL)).toEqual([[point(0)]]);
	});

	test("a seven hour gap splits a nightly series", () => {
		const points = sampleRun(40, () => ({}), { step: INTERVAL }).map(sample => ({ t: sample.t, v: 10 }));
		const shifted = points.map((p, i) => (i >= 20 ? { ...p, t: p.t + 7 * HOUR } : p));
		expect(splitAtGaps(shifted, 3 * INTERVAL).map(run => run.length)).toEqual([20, 20]);
	});
});

describe("scaleRuns", () => {
	const options = { start: 0, end: 100, width: 104, height: 108, padX: 2, padY: 4 };

	test("maps time to x and percent to y with 100 at the top", () => {
		const [d] = scaleRuns(
			[
				[
					{ t: 0, v: 100 },
					{ t: 50, v: 50 },
					{ t: 100, v: 0 },
				],
			],
			options,
		);
		expect(d).toBe("M2,4L52,54L102,104");
	});

	test("one path per run, and a single-point run becomes a zero-length segment", () => {
		const paths = scaleRuns([[{ t: 0, v: 0 }], [{ t: 10, v: 100 }, { t: 20, v: 100 }]], options);
		expect(paths).toEqual(["M2,104L2,104", "M12,4L22,4"]);
	});

	test("clamps out-of-range values and times; handles a zero-width span", () => {
		expect(scaleRuns([[{ t: -50, v: 250 }]], options)).toEqual(["M2,4L2,4"]);
		expect(scaleRuns([[{ t: 5, v: -5 }]], { ...options, start: 5, end: 5 })).toEqual(["M102,104L102,104"]);
	});

	test("defaults to the chart geometry", () => {
		const [d] = scaleRuns([[{ t: 0, v: 100 }, { t: 1, v: 0 }]], { start: 0, end: 1 });
		expect(d).toBe(`M${CHART.padX},${CHART.padY}L${CHART.width - CHART.padX},${CHART.height - CHART.padY}`);
	});
});

describe("change and reset", () => {
	test("changeOverRange is last minus first and needs two points", () => {
		expect(changeOverRange([])).toBeNull();
		expect(changeOverRange([{ t: 0, v: 40 }])).toBeNull();
		expect(changeOverRange([{ t: 0, v: 80 }, { t: 1, v: 60 }, { t: 2, v: 68 }])).toEqual({ first: 80, last: 68, delta: -12 });
	});

	test("lastReset returns the latest rise of at least five points", () => {
		const points = [80, 70, 100, 90, 60, 98, 97].map((v, index) => ({ t: index * HOUR, v }));
		expect(lastReset(points)).toEqual({ at: 5 * HOUR, rise: 38 });
		expect(lastReset(points.slice(0, 5))).toEqual({ at: 2 * HOUR, rise: 30 });
		expect(lastReset([{ t: 0, v: 50 }, { t: 1, v: 54 }])).toBeNull();
		expect(lastReset([])).toBeNull();
	});

	test("formatDelta uses a real minus sign and rounds", () => {
		expect(formatDelta(-12)).toBe("\u221212 pts");
		expect(formatDelta(8.4)).toBe("+8 pts");
		expect(formatDelta(-1)).toBe("\u22121 pt");
		expect(formatDelta(0.3)).toBe("no change");
		expect(formatDelta(null)).toBe("\u2014");
	});
});

describe("historyKeyFor and snapshotFromHistory", () => {
	test("strips only the duplicate-label suffix", () => {
		expect(historyKeyFor("cursor/Cursor-1")).toBe("cursor/Cursor-1");
		expect(historyKeyFor("cursor/dup#2")).toBe("cursor/dup");
	});

	test("derives providers and accounts from the latest sample of each key", () => {
		const samples = [
			{ t: 1, accounts: { "codex/Pro": { weekly: 80 }, "claude/old": { weekly: 10 } } },
			{ t: 2, accounts: { "codex/Pro": { weekly: 70 }, "claude/a": { session: 50, weekly: 40 }, "claude/b": { weekly: 0 } } },
		];
		const snapshot = snapshotFromHistory(samples);
		expect(snapshot.providers.map(provider => [provider.id, provider.name, provider.accounts.map(a => a.label)])).toEqual([
			["codex", "Codex", ["Pro"]],
			["claude", "Claude", ["a", "b", "old"]],
		]);
		expect(snapshot.providers[0].accounts[0].windows[0].percentRemaining).toBe(70);
		const overview = buildOverview(snapshot, { now: NOW });
		expect(overview.exhausted.rows.map(row => row.key)).toEqual(["claude/b"]);
	});
});

describe("entryRows", () => {
	test("follows Overview order, drops placeholder rows and separates exhausted rows", () => {
		const snapshot = {
			providers: [
				{ id: "codex", name: "Codex", accounts: [account("Pro", [win("weekly", 40)])] },
				{ id: "grok", name: "Grok", accounts: [] },
				{
					id: "cursor",
					name: "Cursor",
					accounts: [account("C-1", [win("api", 10)]), account("C-2", [win("api", 0)]), account("C-3", [win("api", 90)])],
				},
			],
		};
		const rows = entryRows(buildOverview(snapshot, { now: NOW }));
		expect(rows.visible.map(row => row.key)).toEqual(["codex/Pro", "cursor/C-3", "cursor/C-1"]);
		expect(rows.exhausted.map(row => row.key)).toEqual(["cursor/C-2"]);
	});
});

describe("buildEntry", () => {
	const snapshot = {
		providers: [
			{
				id: "claude",
				name: "Claude",
				accounts: [account("shuv", [win("session", 70), win("weekly", 30)]), account("other", [win("weekly", 50)])],
			},
		],
	};
	const rowFor = key => entryRows(buildOverview(snapshot, { now: NOW })).visible.find(row => row.key === key);
	const base = { now: NOW, rangeMs: 3 * DAY, rangeName: "3 days", sampleIntervalMs: INTERVAL };

	test("builds lines with the primary window last, the change and a text alternative", () => {
		const samples = sampleRun(20, index => ({ "claude/shuv": { session: 100 - index, weekly: 60 - index } }));
		const entry = buildEntry(rowFor("claude/shuv"), samples, base);
		expect(entry.title).toBe("shuv");
		expect(entry.hasChart).toBe(true);
		expect(entry.lines.map(line => [line.id, line.isPrimary])).toEqual([
			["session", false],
			["weekly", true],
		]);
		expect(entry.primaryLabel).toBe("WEEKLY");
		expect(entry.current).toBe(30);
		expect(entry.delta).toBe(-19);
		expect(entry.deltaText).toBe("\u221219 pts");
		expect(entry.lines[1].paths).toHaveLength(1);
		expect(entry.description).toContain("WEEKLY (main): 30% remaining, down 19 points over the last 3 days");
		expect(entry.description).toContain("SESSION: 70% remaining, down 19 points");
		expect(entry.description.indexOf("WEEKLY")).toBeLessThan(entry.description.indexOf("SESSION"));
	});

	test("breaks the path at a gap and reports a reset", () => {
		const samples = [
			...sampleRun(6, index => ({ "claude/other": { weekly: 20 - index } }), { end: NOW - 10 * HOUR }),
			...sampleRun(6, () => ({ "claude/other": { weekly: 100 } }), { end: NOW }),
		];
		const entry = buildEntry(rowFor("claude/other"), samples, base);
		expect(entry.lines).toHaveLength(1);
		expect(entry.lines[0].paths).toHaveLength(2);
		expect(entry.reset?.ago).toBe("1h ago");
		expect(entry.delta).toBe(80);
		expect(entry.description).toContain("up 80 points");
		expect(entry.description).toContain("Quota reset seen");
	});

	test("fewer than two points in range means no chart", () => {
		const samples = [
			{ t: NOW - 5 * DAY, accounts: { "claude/other": { weekly: 50 } } },
			{ t: NOW - 1000, accounts: { "claude/other": { weekly: 49 } } },
		];
		const entry = buildEntry(rowFor("claude/other"), samples, base);
		expect(entry.hasChart).toBe(false);
		expect(entry.deltaText).toBe("\u2014");
		expect(entry.description).toContain("Not enough samples");
		const none = buildEntry(rowFor("claude/shuv"), [], base);
		expect(none.hasChart).toBe(false);
		expect(none.lines).toEqual([]);
	});

	test("the range decides which samples count", () => {
		const samples = sampleRun(300, index => ({ "claude/other": { weekly: 100 - index / 4 } }));
		const day = buildEntry(rowFor("claude/other"), samples, { ...base, rangeMs: DAY });
		const week = buildEntry(rowFor("claude/other"), samples, { ...base, rangeMs: 8 * DAY });
		expect(day.lines[0].pointCount).toBe(97);
		expect(week.lines[0].pointCount).toBe(300);
	});

	test("uses an account's history windows when its row carries none", () => {
		const errored = { providers: [{ id: "cursor", name: "Cursor", accounts: [account("bad", [], { status: "error", error: "x" }), account("ok", [win("api", 40)])] }] };
		const row = entryRows(buildOverview(errored, { now: NOW })).visible.find(item => item.key === "cursor/bad");
		const samples = sampleRun(10, index => ({ "cursor/bad": { total: 80 - index, api: 60 - index, auto: 100 } }));
		const entry = buildEntry(row, samples, base);
		expect(entry.lines.map(line => line.id)).toEqual(["total", "auto", "api"]);
		expect(entry.primaryLabel).toBe("api");
		expect(entry.hasChart).toBe(true);
	});
});

describe("buildHistoryView", () => {
	const history = normalizeHistory({
		sampleIntervalMs: INTERVAL,
		samples: sampleRun(40, index => ({ "codex/Pro": { weekly: 90 - index }, "cursor/C-1": { api: 0 }, "cursor/C-2": { api: 70 } })).map(sample => ({
			at: new Date(sample.t).toISOString(),
			accounts: sample.accounts,
		})),
	});
	const snapshot = {
		providers: [
			{ id: "codex", name: "Codex", accounts: [account("Pro", [win("weekly", 50)])] },
			{ id: "cursor", name: "Cursor", accounts: [account("C-1", [win("api", 0)]), account("C-2", [win("api", 70)])] },
		],
	};

	test("orders entries like the Overview and folds exhausted accounts", () => {
		const view = buildHistoryView({ snapshot, history, rangeId: "24h", now: NOW });
		expect(view.range.id).toBe("24h");
		expect(view.visible.map(entry => entry.key)).toEqual(["codex/Pro", "cursor/C-2"]);
		expect(view.exhausted.map(entry => entry.key)).toEqual(["cursor/C-1"]);
	});

	test("derives entries from the history keys when there is no snapshot", () => {
		for (const missing of [null, { providers: [] }]) {
			const view = buildHistoryView({ snapshot: missing, history, rangeId: "3d", now: NOW });
			expect(view.visible.map(entry => entry.title)).toEqual(["Codex", "C-2"]);
			expect(view.exhausted.map(entry => entry.key)).toEqual(["cursor/C-1"]);
			expect(view.visible[0].hasChart).toBe(true);
		}
	});

	test("hidden providers are left out, with or without a snapshot", () => {
		for (const source of [snapshot, null]) {
			const view = buildHistoryView({ snapshot: source, history, rangeId: "3d", now: NOW, hiddenProviders: new Set(["cursor"]) });
			expect(view.visible.map(entry => entry.key)).toEqual(["codex/Pro"]);
			expect(view.exhausted).toEqual([]);
		}
		const none = buildHistoryView({ snapshot, history, rangeId: "3d", now: NOW, hiddenProviders: ["codex", "cursor"] });
		expect(none.visible).toEqual([]);
		expect(none.exhausted).toEqual([]);
	});

	test("hidden accounts are left out by key", () => {
		const view = buildHistoryView({ snapshot, history, rangeId: "3d", now: NOW, hiddenAccounts: new Set(["cursor/C-1"]) });
		expect(view.visible.map(entry => entry.key)).toEqual(["codex/Pro", "cursor/C-2"]);
		expect(view.exhausted).toEqual([]);
	});

	test("an account in the snapshot without history gets an entry with no chart", () => {
		const extra = { providers: [{ id: "grok", name: "Grok", accounts: [account("g", [win("weekly", 20)])] }] };
		const view = buildHistoryView({ snapshot: extra, history, rangeId: "3d", now: NOW });
		expect(view.visible).toHaveLength(1);
		expect(view.visible[0].hasChart).toBe(false);
	});
});
