import { clampPercent, riskFor } from "./quota-risk.js?v=16";

/** Fraction of a window that must have elapsed before a pace projection is trusted. */
export const PACE_MIN_ELAPSED_FRACTION = 0.1;

/** A projected run-dry time must precede the reset by this fraction of the window to count as "short". */
export const PACE_SHORT_MARGIN_FRACTION = 0.1;

const HOUR_MS = 3600000;
const DAY_MS = 86400000;
const NON_BREAKING_SPACES = /[\u202f\u00a0]/g;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

/**
 * @typedef {object} QuotaWindow
 * @property {string} id
 * @property {string} label
 * @property {number|null} percentRemaining
 * @property {number|null} [percentUsed]
 * @property {string|null} resetsAt ISO timestamp.
 * @property {number|null} windowSeconds Window length; null when the provider does not report it.
 */

/**
 * @typedef {object} QuotaAccount
 * @property {string} label
 * @property {string|null} email Already masked.
 * @property {string|null} plan
 * @property {"ok"|"error"|"loading"} status
 * @property {string|null} error
 * @property {QuotaWindow[]} windows
 * @property {{id: string, label: string, value: string, reset?: {expiresAt?: string}}[]} extras
 */

/**
 * @typedef {{id: "safe"|"watch"|"tight"|"exhausted"|"unknown", label: string, copy: string}} Risk
 */

/**
 * @typedef {object} Pace
 * @property {"early"|"idle"|"short"|"on-track"} status
 *   early: too little of the window has elapsed to project. idle: nothing used yet.
 *   short: projected to run dry at least 10% of the window before the reset.
 *   on-track: projected to last (or to miss by less than the margin).
 * @property {number} elapsedFraction Share of the window already elapsed, 0..1.
 * @property {number} burnPerHour Percentage points consumed per hour (0 for early/idle).
 * @property {number|null} emptyAt Projected epoch ms the window runs dry; null for early/idle.
 * @property {number} shortfallMs `resetsAt - emptyAt` when short, else 0.
 */

/**
 * @typedef {object} AccountState
 * @property {QuotaWindow|null} window The primary window.
 * @property {number|null} remaining Primary window percent remaining, clamped 0..100.
 * @property {"usable"|"exhausted"|"unknown"} bucket
 * @property {Risk} risk Percent tier, escalated one level when pace is short.
 * @property {Pace|null} pace Null when not computable, and always null for the "unknown" bucket.
 * @property {string} statusText Short row status: the shortfall text when pace is short, else `risk.label`.
 */

/**
 * @typedef {object} RowWindow
 * @property {string} id
 * @property {string} label
 * @property {number|null} remaining Clamped 0..100 or null.
 * @property {string|null} resetsAt ISO timestamp.
 * @property {boolean} isPrimary True for the window that represents the account in the compact row.
 * @property {string} riskId Percent-only tier (no pace escalation).
 * @property {Pace|null} pace
 */

/**
 * @typedef {object} Row
 * @property {string} key Stable and unique within the snapshot.
 * @property {{id: string, name: string, error: string|null}} provider
 * @property {QuotaAccount|null} account Null only for the "no account configured" placeholder row.
 * @property {AccountState} state
 * @property {string} title Account label for multi-account providers, otherwise the provider name.
 * @property {string|null} subtitle Plan and label (plan omitted when the label already contains it); for the placeholder row, why nothing is configured.
 * @property {string|null} notice Stale-data warning: `account.error` when status is "ok".
 * @property {RowWindow[]} windows Every window, in snapshot order.
 */

/**
 * @typedef {object} OverviewGroup
 * @property {{id: string, name: string, error: string|null}} provider
 * @property {{total: number, safe: number, watch: number, tight: number, exhausted: number, unknown: number, hidden: number}} counts
 *   `total` is every account; the risk ids (final, pace-escalated) cover visible accounts; `hidden` the rest.
 * @property {boolean} showHeader Render a provider header (multi-account, or all accounts hidden as exhausted).
 * @property {Row[]} rows Visible rows: usable (best first), then unknown. Exhausted rows are not included.
 */

/**
 * @typedef {object} Overview
 * @property {{accounts: number, usable: number, exhausted: number, unknown: number, hidden: number}} totals
 *   After the provider filters; `accounts` excludes hidden accounts, `hidden` counts them.
 * @property {{id: string, label: string, count: number}[]} chips All providers regardless of filter; first is "all".
 * @property {OverviewGroup[]} groups
 * @property {{count: number, rows: Row[], nextResetAt: number|null, lastResetAt: number|null}} exhausted
 *   Rows from all (filtered) providers; `nextResetAt`/`lastResetAt` are epoch ms of the earliest/latest primary reset.
 */

/**
 * @param {unknown} value
 * @returns {number|null} Epoch ms for a parseable ISO string or finite number.
 */
function parseTime(value) {
	if (typeof value === "string" && value) {
		const parsed = Date.parse(value);
		return Number.isNaN(parsed) ? null : parsed;
	}
	if (typeof value === "number" && Number.isFinite(value)) return value;
	return null;
}

/**
 * @param {unknown} value
 * @returns {unknown[]}
 */
function objectsIn(value) {
	return Array.isArray(value) ? value.filter(item => item && typeof item === "object") : [];
}

/**
 * Pick the window that represents an account in a compact row. For Cursor that
 * is the `api` window when it reports a number (seats are rotated on API
 * usage); otherwise the window with the lowest numeric `percentRemaining`
 * (first in snapshot order on ties).
 * @param {QuotaAccount|null|undefined} account
 * @param {string} providerId
 * @returns {QuotaWindow|null}
 */
export function primaryWindow(account, providerId) {
	const windows = objectsIn(account?.windows);
	if (providerId === "cursor") {
		const api = windows.find(window => window.id === "api" && clampPercent(window.percentRemaining) !== null);
		if (api) return api;
	}
	let best = null;
	let bestPercent = Infinity;
	for (const window of windows) {
		const percent = clampPercent(window.percentRemaining);
		if (percent !== null && percent < bestPercent) {
			best = window;
			bestPercent = percent;
		}
	}
	return best;
}

/**
 * Straight-line projection of whether a window runs dry before it resets.
 * Returns null when it cannot be computed: no window, non-numeric percent,
 * `windowSeconds` not a positive finite number (always the case for Cursor),
 * unparseable `resetsAt`, reset already due, nothing remaining, or a window
 * start in the future.
 * @param {QuotaWindow|null|undefined} window
 * @param {number} now Epoch milliseconds.
 * @returns {Pace|null}
 */
export function projectPace(window, now) {
	if (!window || typeof window !== "object" || !Number.isFinite(now)) return null;
	const remaining = clampPercent(window.percentRemaining);
	if (remaining === null || remaining === 0) return null;
	const seconds = window.windowSeconds;
	if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) return null;
	const resetsAt = parseTime(window.resetsAt);
	if (resetsAt === null || resetsAt <= now) return null;
	const windowMs = seconds * 1000;
	const elapsedMs = now - (resetsAt - windowMs);
	if (elapsedMs < 0) return null;
	const elapsedFraction = Math.min(1, elapsedMs / windowMs);
	const used = 100 - remaining;
	if (elapsedMs < PACE_MIN_ELAPSED_FRACTION * windowMs) {
		return { status: "early", elapsedFraction, burnPerHour: 0, emptyAt: null, shortfallMs: 0 };
	}
	if (used <= 0) {
		return { status: "idle", elapsedFraction, burnPerHour: 0, emptyAt: null, shortfallMs: 0 };
	}
	const burnPerMs = used / elapsedMs;
	const emptyAt = now + remaining / burnPerMs;
	const burnPerHour = burnPerMs * HOUR_MS;
	const margin = resetsAt - emptyAt;
	if (margin >= PACE_SHORT_MARGIN_FRACTION * windowMs) {
		return { status: "short", elapsedFraction, burnPerHour, emptyAt, shortfallMs: margin };
	}
	return { status: "on-track", elapsedFraction, burnPerHour, emptyAt, shortfallMs: 0 };
}

/**
 * @param {Risk} risk
 * @returns {Risk} A new object one level more severe (tight stays tight).
 */
function escalate(risk) {
	if (risk.id === "safe") return { id: "watch", label: "Watch", copy: "Projected to run out early" };
	if (risk.id === "watch") return { id: "tight", label: "Low", copy: "Projected to run out early" };
	if (risk.id === "tight") return { ...risk, copy: "Projected to run out early" };
	return { ...risk };
}

/**
 * Everything the UI needs to know about one account. When pace is short the
 * percent-only risk from `riskFor` is escalated one level (safe to watch,
 * watch to tight) and `statusText` becomes the shortfall text.
 * @param {QuotaAccount|null|undefined} account
 * @param {string} providerId
 * @param {number} now Epoch milliseconds.
 * @returns {AccountState}
 */
export function accountState(account, providerId, now) {
	const window = primaryWindow(account, providerId);
	const remaining = clampPercent(window?.percentRemaining);
	const unavailable = !account || account.status === "error" || account.status === "loading" || remaining === null;
	/** @type {"usable"|"exhausted"|"unknown"} */
	const bucket = unavailable ? "unknown" : remaining === 0 ? "exhausted" : "usable";
	const pace = bucket === "unknown" ? null : projectPace(window, now);
	let risk = riskFor(account, window);
	if (pace?.status === "short") risk = escalate(risk);
	else risk = { ...risk };
	return {
		window,
		remaining,
		bucket,
		risk,
		pace,
		statusText: pace?.status === "short" ? formatShortfall(pace) : risk.label,
	};
}

const LABEL_COLLATOR = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

/**
 * @param {Row} left
 * @param {Row} right
 * @returns {number}
 */
function compareLabels(left, right) {
	return LABEL_COLLATOR.compare(left.account?.label ?? "", right.account?.label ?? "");
}

/**
 * @param {{id: string, name: string, error: string|null}} provider
 * @param {QuotaAccount|null} account
 * @param {number} index Position in the provider's account list.
 * @param {string} key
 * @param {boolean} multi Whether the provider has two or more accounts.
 * @param {number} now
 * @returns {Row}
 */
function buildRow(provider, account, index, key, multi, now) {
	const state = accountState(account, provider.id, now);
	const label = typeof account?.label === "string" && account.label ? account.label : null;
	const plan = typeof account?.plan === "string" && account.plan ? account.plan : null;
	const title = multi ? (label ?? `Account ${index + 1}`) : provider.name;
	let subtitle;
	if (multi) subtitle = plan;
	else {
		// A label such as "Pro 20x" already names the plan "Pro".
		const planInLabel = plan && label && label.toLowerCase().includes(plan.toLowerCase());
		const parts = [planInLabel ? null : plan, label && label !== title ? label : null].filter(Boolean);
		subtitle = parts.length ? parts.join(" · ") : null;
	}
	const windows = objectsIn(account?.windows).map(window => ({
		id: String(window.id ?? ""),
		label: String(window.label ?? window.id ?? ""),
		remaining: clampPercent(window.percentRemaining),
		resetsAt: typeof window.resetsAt === "string" ? window.resetsAt : null,
		isPrimary: window === state.window,
		riskId: riskFor({ status: "ok" }, window).id,
		pace: projectPace(window, now),
	}));
	return {
		key,
		provider,
		account,
		state,
		title,
		subtitle,
		notice: account?.status === "ok" && typeof account.error === "string" && account.error ? account.error : null,
		windows,
	};
}

/**
 * @returns {Overview}
 */
function emptyOverview() {
	return {
		totals: { accounts: 0, usable: 0, exhausted: 0, unknown: 0, hidden: 0 },
		chips: [{ id: "all", label: "All", count: 0 }],
		groups: [],
		exhausted: { count: 0, rows: [], nextResetAt: null, lastResetAt: null },
	};
}

/**
 * Turn a snapshot into the structure the overview list renders: provider
 * chips, one group per provider (usable rows ordered best-first), and a
 * separate folded list of exhausted accounts. Tolerates a null or malformed
 * snapshot by returning an empty structure.
 *
 * A provider with no accounts yields a group with one placeholder row whose
 * `account` is null; it does not count toward `totals`.
 * @param {{providers?: unknown}|null|undefined} snapshot Schema v2 snapshot from `/api/quota`.
 * @param {{now: number, providerFilter?: string|null, hiddenProviders?: Iterable<string>|null, hiddenAccounts?: Iterable<string>|null}} options
 *   `now` is epoch ms. `providerFilter` keeps only one provider id; `hiddenProviders` drops the listed ids;
 *   `hiddenAccounts` drops rows by `Row.key`. All restrict groups, exhausted and totals, never chips.
 *   Hidden accounts are counted in `counts.hidden` and `totals.hidden` and nowhere else; a provider whose
 *   accounts are all hidden has no group. Keys and titles are computed before hiding, so they stay stable.
 * @returns {Overview}
 */
export function buildOverview(snapshot, { now, providerFilter = null, hiddenProviders = null, hiddenAccounts = null } = {}) {
	const overview = emptyOverview();
	const hidden = new Set(hiddenProviders ?? []);
	const hiddenKeys = new Set(hiddenAccounts ?? []);
	const providers = objectsIn(snapshot?.providers);
	let allCount = 0;
	/** @type {Row[]} */
	const exhaustedRows = [];

	for (const raw of providers) {
		const provider = {
			id: String(raw.id ?? ""),
			name: String(raw.name ?? raw.id ?? ""),
			error: typeof raw.error === "string" && raw.error ? raw.error : null,
		};
		const accounts = objectsIn(raw.accounts);
		allCount += accounts.length;
		overview.chips.push({ id: provider.id, label: provider.name, count: accounts.length });
		if (providerFilter !== null && providerFilter !== undefined && providerFilter !== provider.id) continue;
		if (hidden.has(provider.id)) continue;

		const counts = { total: accounts.length, safe: 0, watch: 0, tight: 0, exhausted: 0, unknown: 0, hidden: 0 };
		if (accounts.length === 0) {
			const placeholder = buildRow(provider, null, 0, `${provider.id}/empty`, false, now);
			placeholder.subtitle = provider.error ?? "No account configured";
			overview.groups.push({ provider, counts, showHeader: false, rows: [placeholder] });
			continue;
		}

		const labelUses = new Map();
		for (const account of accounts) labelUses.set(account.label, (labelUses.get(account.label) ?? 0) + 1);
		const multi = accounts.length >= 2;
		const rows = accounts.map((account, index) => {
			const base = `${provider.id}/${account.label ?? ""}`;
			const key = labelUses.get(account.label) > 1 ? `${base}#${index}` : base;
			return buildRow(provider, account, index, key, multi, now);
		});

		const usable = [];
		const unknown = [];
		const exhausted = [];
		for (const row of rows) {
			if (hiddenKeys.has(row.key)) {
				counts.hidden += 1;
				overview.totals.hidden += 1;
				continue;
			}
			counts[row.state.risk.id] += 1;
			overview.totals.accounts += 1;
			overview.totals[row.state.bucket] += 1;
			(row.state.bucket === "usable" ? usable : row.state.bucket === "exhausted" ? exhausted : unknown).push(row);
		}
		usable.sort((left, right) => right.state.remaining - left.state.remaining || compareLabels(left, right));
		unknown.sort(compareLabels);
		exhausted.sort(compareLabels);
		exhaustedRows.push(...exhausted);
		if (counts.hidden === rows.length) continue;

		const visible = [...usable, ...unknown];
		overview.groups.push({ provider, counts, showHeader: multi || visible.length === 0, rows: visible });
	}

	overview.chips[0].count = allCount;
	const resets = exhaustedRows.map(row => parseTime(row.state.window?.resetsAt)).filter(time => time !== null);
	overview.exhausted = {
		count: exhaustedRows.length,
		rows: exhaustedRows,
		nextResetAt: resets.length ? Math.min(...resets) : null,
		lastResetAt: resets.length ? Math.max(...resets) : null,
	};
	return overview;
}

/**
 * Format a percent so a row never reads 0 while quota remains, or 100 while
 * some is used: "—" (non-numeric), "0", "<1", an integer 1..99, or "100".
 * @param {unknown} value
 * @returns {string}
 */
export function formatPercent(value) {
	const percent = clampPercent(value);
	if (percent === null) return "—";
	if (percent === 0) return "0";
	if (percent < 1) return "<1";
	if (percent >= 100) return "100";
	return String(Math.min(99, Math.round(percent)));
}

/**
 * Format a span of time with at most two units: "8d 2h", "3h 45m", "12m", "<1m".
 * @param {number} ms
 * @returns {string} "—" when not a finite number.
 */
export function formatDuration(ms) {
	if (typeof ms !== "number" || !Number.isFinite(ms)) return "—";
	const minutes = Math.floor(ms / 60000);
	if (minutes < 1) return "<1m";
	const days = Math.floor(minutes / 1440);
	const hours = Math.floor((minutes % 1440) / 60);
	if (days > 0) return `${days}d ${hours}h`;
	if (hours > 0) return `${hours}h ${minutes % 60}m`;
	return `${minutes}m`;
}

/**
 * Countdown to a reset: "in 8d 2h", "due now" when at or past, "—" when unparseable.
 * @param {string|null|undefined} resetsAt ISO timestamp.
 * @param {number} now Epoch milliseconds.
 * @returns {string}
 */
export function formatCountdown(resetsAt, now) {
	const time = parseTime(resetsAt);
	if (time === null) return "—";
	if (time <= now) return "due now";
	return `in ${formatDuration(time - now)}`;
}

/**
 * Relative age: "just now" (under 5 s, or in the future), "12s ago", "3m ago",
 * "2h ago", "3d ago"; "—" when unparseable.
 * @param {string|null|undefined} iso ISO timestamp.
 * @param {number} now Epoch milliseconds.
 * @returns {string}
 */
export function formatAgo(iso, now) {
	const time = parseTime(iso);
	if (time === null) return "—";
	const seconds = Math.floor((now - time) / 1000);
	if (seconds < 5) return "just now";
	if (seconds < 60) return `${seconds}s ago`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ago`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours}h ago`;
	return `${Math.floor(hours / 24)}d ago`;
}

/**
 * @param {number} time Epoch ms.
 * @param {string|undefined} timeZone
 * @returns {{year: number, month: number, day: number}} Calendar date in the zone.
 */
function calendarDate(time, timeZone) {
	const parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "numeric", day: "numeric" }).formatToParts(time);
	const pick = type => Number(parts.find(part => part.type === type)?.value);
	return { year: pick("year"), month: pick("month"), day: pick("day") };
}

/**
 * Format a clock time for a reset: "Today 2:12 PM", "Tomorrow 2:00 AM", or
 * "Dec 2, 2:12 PM" (with the year only when it differs from the current one).
 * Today/Tomorrow are judged in the same time zone used for formatting.
 * Narrow no-break spaces from Intl are normalised to plain spaces.
 * @param {string|null|undefined} resetsAt ISO timestamp.
 * @param {number} now Epoch milliseconds.
 * @param {{locale?: string, timeZone?: string}} [options]
 * @returns {string} "—" when unparseable.
 */
export function formatResetDate(resetsAt, now, { locale, timeZone } = {}) {
	const time = parseTime(resetsAt);
	if (time === null) return "—";
	const target = calendarDate(time, timeZone);
	const current = calendarDate(now, timeZone);
	const dayDelta = Math.round(
		(Date.UTC(target.year, target.month - 1, target.day) - Date.UTC(current.year, current.month - 1, current.day)) / DAY_MS,
	);
	const clock = new Intl.DateTimeFormat(locale, { timeZone, hour: "numeric", minute: "2-digit" }).format(time);
	let prefix;
	if (dayDelta === 0) prefix = "Today";
	else if (dayDelta === 1) prefix = "Tomorrow";
	else {
		const dateOptions = { timeZone, month: "short", day: "numeric" };
		if (target.year !== current.year) dateOptions.year = "numeric";
		prefix = `${new Intl.DateTimeFormat(locale, dateOptions).format(time)},`;
	}
	return `${prefix} ${clock}`.replace(NON_BREAKING_SPACES, " ");
}

/**
 * Describe how early a short pace runs out: "Out ~3.3d early" (36 h or more),
 * "Out ~14h early" (whole hours, floored), "Out ~30m early" (floored, at least 1).
 * @param {Pace|null|undefined} pace
 * @returns {string} "" unless `pace.status === "short"`.
 */
export function formatShortfall(pace) {
	if (pace?.status !== "short") return "";
	const ms = pace.shortfallMs;
	if (ms >= 36 * HOUR_MS) return `Out ~${(ms / DAY_MS).toFixed(1)}d early`;
	if (ms >= HOUR_MS) return `Out ~${Math.floor(ms / HOUR_MS)}h early`;
	return `Out ~${Math.max(1, Math.floor(ms / 60000))}m early`;
}

/**
 * Turn `account.extras` into display lines for the expanded details. Entries
 * with an empty value are dropped; the snapshot's own labels are kept; a value
 * that is an ISO timestamp is shown via `formatResetDate`. An entry carrying
 * `reset.expiresAt` (Claude limit resets) gets " · expires <date>" appended so
 * repeated labels stay distinguishable.
 * @param {QuotaAccount|null|undefined} account
 * @param {number} now Epoch milliseconds.
 * @param {{locale?: string, timeZone?: string}} [options]
 * @returns {{label: string, value: string}[]}
 */
export function describeExtras(account, now, options = {}) {
	const lines = [];
	for (const extra of objectsIn(account?.extras)) {
		const raw = extra.value === null || extra.value === undefined ? "" : String(extra.value).trim();
		if (!raw) continue;
		let value = ISO_TIMESTAMP.test(raw) && parseTime(raw) !== null ? formatResetDate(raw, now, options) : raw;
		const expiresAt = extra.reset?.expiresAt;
		if (parseTime(expiresAt) !== null) value += ` · expires ${formatResetDate(expiresAt, now, options)}`;
		lines.push({ label: String(extra.label ?? extra.id ?? ""), value });
	}
	return lines;
}
