import { buildOverview, formatAgo, formatPercent, primaryWindow } from "./quota-model.js?v=3";

const DAY_MS = 86400000;

/** Used when the endpoint does not report its sampling interval. */
export const DEFAULT_SAMPLE_INTERVAL_MS = 900000;

/** Two consecutive samples further apart than this many sample intervals are not joined by a line. */
export const GAP_INTERVALS = 3;

/** A rise of at least this many points between consecutive samples is read as a quota reset. */
export const RESET_MIN_RISE = 5;

/** Time ranges offered by the range switch. */
export const RANGES = Object.freeze([
	Object.freeze({ id: "24h", label: "24h", name: "24 hours", ms: DAY_MS }),
	Object.freeze({ id: "3d", label: "3d", name: "3 days", ms: 3 * DAY_MS }),
	Object.freeze({ id: "8d", label: "8d", name: "8 days", ms: 8 * DAY_MS }),
]);

export const DEFAULT_RANGE_ID = "3d";

/** Sparkline geometry in viewBox units; the vertical scale is always 0..100 percent. */
export const CHART = Object.freeze({ width: 300, height: 48, padX: 2, padY: 4 });

/**
 * @typedef {object} HistorySample
 * @property {number} t Epoch ms.
 * @property {Record<string, Record<string, number>>} accounts Account key to window id to percent remaining.
 */

/**
 * @typedef {object} Point
 * @property {number} t Epoch ms.
 * @property {number} v Percent remaining, 0..100.
 */

/**
 * @typedef {object} Line
 * @property {string} id Window id.
 * @property {string} label
 * @property {boolean} isPrimary
 * @property {number} pointCount Samples in range.
 * @property {string[]} paths SVG path data, one per gap-free run of samples.
 * @property {number|null} current Current percent (snapshot value, else the last sample in range).
 */

/**
 * @typedef {object} Entry
 * @property {string} key
 * @property {string} providerId
 * @property {string} title
 * @property {string|null} subtitle
 * @property {string} riskId
 * @property {number|null} current Primary window percent remaining now.
 * @property {string|null} primaryLabel
 * @property {boolean} hasChart False when no window has two samples in range.
 * @property {Line[]} lines Muted windows first, the primary window last (drawn on top).
 * @property {number|null} delta Primary window change across the range, in points.
 * @property {string} deltaText
 * @property {{at: number, ago: string}|null} reset Latest rise of the primary window in range.
 * @property {string} description Text alternative for the chart.
 */

/**
 * @param {string} id
 * @returns {{id: string, label: string, name: string, ms: number}} The matching range, else the default.
 */
export function rangeById(id) {
	return RANGES.find(range => range.id === id) ?? RANGES.find(range => range.id === DEFAULT_RANGE_ID);
}

/**
 * Validate and order a `/api/history` payload. Tolerates anything: bad samples
 * and non-numeric values are dropped, samples are sorted oldest first.
 * @param {unknown} payload
 * @returns {{samples: HistorySample[], sampleIntervalMs: number, retentionMs: number|null}}
 */
export function normalizeHistory(payload) {
	const source = payload && typeof payload === "object" ? /** @type {Record<string, unknown>} */ (payload) : {};
	const interval = Number(source.sampleIntervalMs);
	const retention = Number(source.retentionMs);
	/** @type {HistorySample[]} */
	const samples = [];
	for (const raw of Array.isArray(source.samples) ? source.samples : []) {
		const t = typeof raw?.at === "string" ? Date.parse(raw.at) : NaN;
		if (Number.isNaN(t) || !raw.accounts || typeof raw.accounts !== "object") continue;
		/** @type {HistorySample["accounts"]} */
		const accounts = {};
		for (const [key, windows] of Object.entries(raw.accounts)) {
			if (!windows || typeof windows !== "object") continue;
			const clean = {};
			for (const [windowId, value] of Object.entries(windows)) {
				if (typeof value === "number" && Number.isFinite(value)) clean[windowId] = Math.max(0, Math.min(100, value));
			}
			accounts[key] = clean;
		}
		samples.push({ t, accounts });
	}
	samples.sort((left, right) => left.t - right.t);
	return {
		samples,
		sampleIntervalMs: Number.isFinite(interval) && interval > 0 ? interval : DEFAULT_SAMPLE_INTERVAL_MS,
		retentionMs: Number.isFinite(retention) && retention > 0 ? retention : null,
	};
}

/**
 * The overview disambiguates duplicate labels as `provider/label#index`; the
 * history store keys accounts as `provider/label`.
 * @param {string} rowKey Overview row key.
 * @returns {string} History account key.
 */
export function historyKeyFor(rowKey) {
	return String(rowKey).replace(/#\d+$/, "");
}

/**
 * Build a snapshot-shaped object from history alone, for when no `/api/quota`
 * snapshot has loaded. Each account carries its most recent known values.
 * Provider names are the capitalised provider ids.
 * @param {HistorySample[]} samples
 * @returns {{providers: object[]}}
 */
export function snapshotFromHistory(samples) {
	/** @type {Map<string, {id: string, name: string, accounts: object[]}>} */
	const providers = new Map();
	const seen = new Set();
	for (let index = samples.length - 1; index >= 0; index -= 1) {
		for (const [key, values] of Object.entries(samples[index].accounts)) {
			if (seen.has(key)) continue;
			seen.add(key);
			const slash = key.indexOf("/");
			const providerId = slash > 0 ? key.slice(0, slash) : key;
			const label = slash > 0 ? key.slice(slash + 1) : key;
			if (!providers.has(providerId)) {
				providers.set(providerId, { id: providerId, name: providerId.charAt(0).toUpperCase() + providerId.slice(1), accounts: [] });
			}
			providers.get(providerId).accounts.push({
				label,
				email: null,
				plan: null,
				status: "ok",
				error: null,
				extras: [],
				windows: Object.entries(values).map(([id, percentRemaining]) => ({ id, label: id, percentRemaining, resetsAt: null, windowSeconds: null })),
			});
		}
	}
	return { providers: [...providers.values()] };
}

/**
 * Rows in Overview order: group order, then each group's row order; exhausted
 * rows (the Overview's folded list) are returned separately. Placeholder rows
 * for providers without accounts are dropped.
 * @param {ReturnType<typeof buildOverview>} overview
 * @returns {{visible: import("./quota-model.js").Row[], exhausted: import("./quota-model.js").Row[]}}
 */
export function entryRows(overview) {
	const visible = overview.groups.flatMap(group => group.rows).filter(row => row.account);
	return { visible, exhausted: overview.exhausted.rows.filter(row => row.account) };
}

/**
 * Samples of one window of one account within a time range.
 * @param {HistorySample[]} samples Oldest first.
 * @param {string} key History account key.
 * @param {string} windowId
 * @param {{now: number, rangeMs: number}} options Range is `[now - rangeMs, now]`, inclusive.
 * @returns {Point[]}
 */
export function selectSeries(samples, key, windowId, { now, rangeMs }) {
	const start = now - rangeMs;
	/** @type {Point[]} */
	const points = [];
	for (const sample of samples) {
		if (sample.t < start || sample.t > now) continue;
		const value = sample.accounts[key]?.[windowId];
		if (typeof value === "number" && Number.isFinite(value)) points.push({ t: sample.t, v: value });
	}
	return points;
}

/**
 * Window ids recorded for an account in a time range, in first-seen order.
 * @param {HistorySample[]} samples
 * @param {string} key
 * @param {{now: number, rangeMs: number}} options
 * @returns {string[]}
 */
export function windowIdsFor(samples, key, { now, rangeMs }) {
	const start = now - rangeMs;
	const ids = new Set();
	for (const sample of samples) {
		if (sample.t < start || sample.t > now) continue;
		for (const id of Object.keys(sample.accounts[key] ?? {})) ids.add(id);
	}
	return [...ids];
}

/**
 * Split a series into runs where consecutive points are no further apart than
 * `maxGapMs`, so unobserved time is never drawn as a straight segment.
 * @param {Point[]} points Oldest first.
 * @param {number} maxGapMs
 * @returns {Point[][]}
 */
export function splitAtGaps(points, maxGapMs) {
	/** @type {Point[][]} */
	const runs = [];
	let run = [];
	for (const point of points) {
		if (run.length && point.t - run[run.length - 1].t > maxGapMs) {
			runs.push(run);
			run = [];
		}
		run.push(point);
	}
	if (run.length) runs.push(run);
	return runs;
}

/**
 * @param {number} value
 * @returns {string} At most one decimal.
 */
function coordinate(value) {
	return String(Math.round(value * 10) / 10);
}

/**
 * Scale runs of points to SVG path data. Time maps linearly onto the width
 * from `start` to `end`; percent maps onto the height with 100 at the top.
 * A single-point run becomes a zero-length segment, which a round line cap
 * draws as a dot.
 * @param {Point[][]} runs
 * @param {{start: number, end: number, width?: number, height?: number, padX?: number, padY?: number}} options
 * @returns {string[]} One path `d` per run.
 */
export function scaleRuns(runs, { start, end, width = CHART.width, height = CHART.height, padX = CHART.padX, padY = CHART.padY }) {
	const span = end - start;
	const innerWidth = width - 2 * padX;
	const innerHeight = height - 2 * padY;
	const x = t => padX + (span > 0 ? Math.max(0, Math.min(1, (t - start) / span)) : 1) * innerWidth;
	const y = v => padY + (1 - Math.max(0, Math.min(100, v)) / 100) * innerHeight;
	return runs.map(run => {
		const coords = run.map(point => `${coordinate(x(point.t))},${coordinate(y(point.v))}`);
		return coords.length === 1 ? `M${coords[0]}L${coords[0]}` : `M${coords.join("L")}`;
	});
}

/**
 * Change across a series: last value minus first, in percentage points.
 * Positive when a reset lifted the window back up.
 * @param {Point[]} points
 * @returns {{first: number, last: number, delta: number}|null} Null with fewer than two points.
 */
export function changeOverRange(points) {
	if (points.length < 2) return null;
	const first = points[0].v;
	const last = points[points.length - 1].v;
	return { first, last, delta: last - first };
}

/**
 * Latest rise between consecutive samples (a reset). A reset that happened
 * during a gap in sampling is still seen, as the rise across that gap.
 * @param {Point[]} points
 * @param {number} [minRise]
 * @returns {{at: number, rise: number}|null} `at` is the first sample that showed the higher value.
 */
export function lastReset(points, minRise = RESET_MIN_RISE) {
	for (let index = points.length - 1; index > 0; index -= 1) {
		const rise = points[index].v - points[index - 1].v;
		if (rise >= minRise) return { at: points[index].t, rise };
	}
	return null;
}

/**
 * @param {number|null} delta Percentage points.
 * @returns {string} "−12 pts", "+8 pts", "no change", or "—" when unknown.
 */
export function formatDelta(delta) {
	if (delta === null || !Number.isFinite(delta)) return "—";
	const rounded = Math.round(delta);
	if (rounded === 0) return "no change";
	const unit = Math.abs(rounded) === 1 ? "pt" : "pts";
	return `${rounded < 0 ? "\u2212" : "+"}${Math.abs(rounded)} ${unit}`;
}

/**
 * @param {number|null} current
 * @returns {string}
 */
function percentWords(current) {
	return current === null ? "not reported" : `${formatPercent(current)}% remaining`;
}

/**
 * Text alternative for a chart: per window, the current value and how it moved.
 * @param {Line[]} lines
 * @param {{rangeName: string, changes: Map<string, {delta: number}|null>, reset: {ago: string}|null}} context
 * @returns {string}
 */
export function describeLines(lines, { rangeName, changes, reset }) {
	const ordered = [...lines].sort((left, right) => Number(right.isPrimary) - Number(left.isPrimary));
	const parts = ordered.map(line => {
		const change = changes.get(line.id);
		let movement;
		if (!change) movement = `not enough samples in the last ${rangeName}`;
		else {
			const rounded = Math.round(change.delta);
			if (rounded === 0) movement = `unchanged over the last ${rangeName}`;
			else movement = `${rounded < 0 ? "down" : "up"} ${Math.abs(rounded)} ${Math.abs(rounded) === 1 ? "point" : "points"} over the last ${rangeName}`;
		}
		return `${line.label}${line.isPrimary && ordered.length > 1 ? " (main)" : ""}: ${percentWords(line.current)}, ${movement}`;
	});
	if (reset) parts.push(`Quota reset seen ${reset.ago}`);
	return `${parts.join(". ")}.`;
}

/**
 * Everything one account entry needs: its lines as path data, the change over
 * the range, the latest reset and a text alternative. Pure; `now` is passed in.
 * @param {import("./quota-model.js").Row} row Overview row (supplies key, names, current values).
 * @param {HistorySample[]} samples Oldest first.
 * @param {{now: number, rangeMs: number, rangeName?: string, sampleIntervalMs?: number}} options
 * @returns {Entry}
 */
export function buildEntry(row, samples, { now, rangeMs, rangeName = "range", sampleIntervalMs = DEFAULT_SAMPLE_INTERVAL_MS }) {
	const key = historyKeyFor(row.key);
	const range = { now, rangeMs };
	const maxGapMs = GAP_INTERVALS * sampleIntervalMs;
	const start = now - rangeMs;

	let windows = row.windows.map(window => ({ id: window.id, label: window.label, isPrimary: window.isPrimary, current: window.remaining }));
	if (windows.length === 0) {
		const ids = windowIdsFor(samples, key, range);
		const latest = Object.fromEntries(ids.map(id => [id, selectSeries(samples, key, id, range).at(-1)?.v ?? null]));
		const primary = primaryWindow({ windows: ids.map(id => ({ id, percentRemaining: latest[id] })) }, row.provider.id);
		windows = ids.map(id => ({ id, label: id, isPrimary: id === primary?.id, current: latest[id] }));
	}

	/** @type {Line[]} */
	const lines = [];
	const changes = new Map();
	let primaryPoints = [];
	for (const window of windows) {
		const points = selectSeries(samples, key, window.id, range);
		const change = changeOverRange(points);
		changes.set(window.id, change);
		if (window.isPrimary) primaryPoints = points;
		if (points.length === 0) continue;
		lines.push({
			id: window.id,
			label: window.label,
			isPrimary: window.isPrimary,
			pointCount: points.length,
			paths: scaleRuns(splitAtGaps(points, maxGapMs), { start, end: now }),
			current: window.current ?? points[points.length - 1].v,
		});
	}
	lines.sort((left, right) => Number(left.isPrimary) - Number(right.isPrimary));

	const primary = windows.find(window => window.isPrimary) ?? null;
	const change = changeOverRange(primaryPoints);
	const resetHit = lastReset(primaryPoints);
	const reset = resetHit ? { at: resetHit.at, ago: formatAgo(new Date(resetHit.at).toISOString(), now) } : null;
	const hasChart = lines.some(line => line.pointCount >= 2);
	return {
		key,
		providerId: row.provider.id,
		title: row.title,
		subtitle: row.subtitle,
		riskId: row.state.risk.id,
		current: row.state.remaining,
		primaryLabel: primary?.label ?? null,
		hasChart,
		lines,
		delta: change ? change.delta : null,
		deltaText: formatDelta(change ? change.delta : null),
		reset,
		description: hasChart
			? describeLines(lines, { rangeName, changes, reset })
			: `Not enough samples in the last ${rangeName} to draw a chart.`,
	};
}

/**
 * Everything the view renders for one history payload and snapshot. Without a usable snapshot
 * the accounts come from the history keys alone. Accounts of `hiddenProviders`, and rows whose key is in
 * `hiddenAccounts`, are left out.
 * @param {{snapshot: object|null, history: ReturnType<typeof normalizeHistory>, rangeId: string, now: number, hiddenProviders?: Iterable<string>|null, hiddenAccounts?: Iterable<string>|null}} input
 * @returns {{visible: Entry[], exhausted: Entry[], range: ReturnType<typeof rangeById>}}
 */
export function buildHistoryView({ snapshot, history, rangeId, now, hiddenProviders = null, hiddenAccounts = null }) {
	const range = rangeById(rangeId);
	let rows = entryRows(buildOverview(snapshot, { now }));
	if (rows.visible.length === 0 && rows.exhausted.length === 0) {
		rows = entryRows(buildOverview(snapshotFromHistory(history.samples), { now }));
	}
	if (hiddenProviders || hiddenAccounts) {
		const hidden = new Set(hiddenProviders ?? []);
		const hiddenKeys = new Set(hiddenAccounts ?? []);
		const shown = row => !hidden.has(row.provider.id) && !hiddenKeys.has(row.key);
		rows = { visible: rows.visible.filter(shown), exhausted: rows.exhausted.filter(shown) };
	}
	const options = { now, rangeMs: range.ms, rangeName: range.name, sampleIntervalMs: history.sampleIntervalMs };
	return {
		range,
		visible: rows.visible.map(row => buildEntry(row, history.samples, options)),
		exhausted: rows.exhausted.map(row => buildEntry(row, history.samples, options)),
	};
}
