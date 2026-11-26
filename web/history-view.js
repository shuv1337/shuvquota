import { formatPercent } from "./quota-model.js?v=3";
import { providerIcon } from "./providers.js?v=1";
import { CHART, DEFAULT_RANGE_ID, RANGES, buildHistoryView, normalizeHistory } from "./history-model.js?v=3";

const SVG_NS = "http://www.w3.org/2000/svg";
const FETCH_TIMEOUT_MS = 10000;
const GRID_PERCENTS = [100, 50, 0];

/**
 * @param {string} tagName
 * @param {string} [className]
 * @param {string} [text]
 * @returns {HTMLElement}
 */
function html(tagName, className, text) {
	const node = document.createElement(tagName);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

/**
 * @param {string} tagName
 * @param {Record<string, string>} attributes
 * @param {string} [className]
 * @returns {SVGElement}
 */
function svg(tagName, attributes, className) {
	const node = document.createElementNS(SVG_NS, tagName);
	for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
	if (className) node.setAttribute("class", className);
	return node;
}

/**
 * @param {import("./history-model.js").Entry} entry
 * @returns {SVGElement}
 */
function renderChart(entry) {
	const chart = svg(
		"svg",
		{
			viewBox: `0 0 ${CHART.width} ${CHART.height}`,
			preserveAspectRatio: "none",
			role: "img",
			"aria-label": entry.description,
			focusable: "false",
		},
		"hist-svg",
	);
	const top = CHART.padY;
	const span = CHART.height - 2 * CHART.padY;
	for (const percent of GRID_PERCENTS) {
		const y = top + (1 - percent / 100) * span;
		chart.append(svg("path", { d: `M0 ${y}H${CHART.width}` }, percent === 50 ? "hist-grid is-mid" : "hist-grid"));
	}
	for (const line of entry.lines) {
		const className = line.isPrimary ? "hist-line is-primary" : "hist-line";
		for (const d of line.paths) chart.append(svg("path", { d }, className));
	}
	return chart;
}

/**
 * @param {import("./history-model.js").Entry} entry
 * @returns {HTMLElement}
 */
function renderIcon(entry) {
	const shell = html("span", "hist-icon");
	const src = providerIcon(entry.providerId);
	if (src) {
		const img = html("img");
		img.src = src;
		img.alt = "";
		shell.append(img);
	} else {
		shell.classList.add("is-monogram");
		shell.textContent = (entry.providerId.charAt(0) || "?").toUpperCase();
	}
	return shell;
}

/**
 * @param {import("./history-model.js").Entry} entry
 * @returns {HTMLElement}
 */
function renderEntry(entry) {
	const item = html("li", "hist-entry");
	item.dataset.risk = entry.riskId;
	const head = html("div", "hist-head");
	const identity = html("div", "hist-id");
	identity.append(html("strong", "hist-title", entry.title));
	const detail = [entry.subtitle, entry.primaryLabel].filter(Boolean).join(" \u00b7 ");
	if (detail) identity.append(html("span", "hist-subtitle", detail));
	const figure = html("div", "hist-figure");
	const value = html("span", "hist-value", entry.current === null ? "\u2014" : formatPercent(entry.current));
	if (entry.current !== null) value.append(html("small", "", "%"));
	const meta = html("span", "hist-delta");
	const parts = [];
	if (entry.hasChart && entry.reset) parts.push(`reset ${entry.reset.ago}`);
	if (entry.hasChart) parts.push(entry.deltaText);
	meta.textContent = parts.join(" \u00b7 ");
	figure.append(value, meta);
	head.append(renderIcon(entry), identity, figure);
	item.append(head);

	if (entry.hasChart) {
		const frame = html("div", "hist-chart");
		frame.append(renderChart(entry));
		item.append(frame);
	} else {
		item.append(html("p", "hist-sparse", "Not enough history in this range yet."));
	}
	return item;
}

/**
 * @param {import("./history-model.js").Entry[]} entries
 * @returns {HTMLElement}
 */
function renderEntries(entries) {
	const list = html("ul", "hist-entries");
	list.append(...entries.map(renderEntry));
	return list;
}

/**
 * @param {Set<string>} left
 * @param {Set<string>} right
 * @returns {boolean}
 */
function sameSet(left, right) {
	return left.size === right.size && [...left].every(item => right.has(item));
}

/**
 * Sparkline history for every account. DOM and fetch layer only; the
 * computation lives in `history-model.js`.
 * `hiddenProviders` and `hiddenAccounts` (row keys) leave accounts out; changing
 * them re-renders without refetching.
 * @param {{ list: HTMLElement, empty: HTMLElement }} elements
 * @returns {{ refresh: (context?: { snapshot?: object|null, hiddenProviders?: Set<string>, hiddenAccounts?: Set<string> }) => Promise<void> }}
 */
export function createHistoryView({ list, empty }) {
	let rangeId = DEFAULT_RANGE_ID;
	let exhaustedOpen = false;
	let sequence = 0;
	/** @type {AbortController|null} */
	let inflight = null;
	/** @type {ReturnType<typeof normalizeHistory>|null} */
	let history = null;
	/** @type {object|null} */
	let snapshot = null;
	/** @type {Set<string>} */
	let hiddenProviders = new Set();
	/** @type {Set<string>} */
	let hiddenAccounts = new Set();
	/** @type {object|null} */
	let lastSnapshot = null;
	let rendered = false;

	const toolbar = html("div", "hist-toolbar");
	const rangeGroup = html("div", "hist-range");
	rangeGroup.setAttribute("role", "group");
	rangeGroup.setAttribute("aria-label", "Time range");
	/** @type {Map<string, HTMLButtonElement>} */
	const rangeButtons = new Map();
	for (const range of RANGES) {
		const button = html("button", "hist-range-button", range.label);
		button.type = "button";
		button.setAttribute("aria-label", `Last ${range.name}`);
		button.addEventListener("click", () => {
			if (rangeId === range.id) return;
			rangeId = range.id;
			syncRange();
			if (history) render();
		});
		rangeButtons.set(range.id, button);
		rangeGroup.append(button);
	}
	const status = html("p", "hist-status");
	status.setAttribute("role", "status");
	status.hidden = true;
	toolbar.append(html("span", "hist-toolbar-label", "Showing the last"), rangeGroup);
	const body = html("div", "hist-body");

	function syncRange() {
		for (const [id, button] of rangeButtons) button.setAttribute("aria-pressed", String(id === rangeId));
	}
	syncRange();

	/** @param {string} message */
	function showMessage(message) {
		empty.hidden = true;
		list.replaceChildren(html("p", "hist-message", message));
		rendered = false;
	}

	function render() {
		if (!history || history.samples.length === 0) {
			list.replaceChildren();
			empty.hidden = false;
			rendered = false;
			return;
		}
		empty.hidden = true;
		const view = buildHistoryView({ snapshot, history, rangeId, now: Date.now(), hiddenProviders, hiddenAccounts });
		const children = [];
		if (view.visible.length === 0 && view.exhausted.length === 0) {
			children.push(html("p", "hist-message", "Everything is hidden. Use the filter on the Overview to choose what to show."));
		}
		if (view.visible.length) children.push(renderEntries(view.visible));
		if (view.exhausted.length) {
			const fold = html("details", "hist-exhausted");
			fold.open = exhaustedOpen;
			fold.addEventListener("toggle", () => {
				exhaustedOpen = fold.open;
			});
			const count = view.exhausted.length;
			fold.append(html("summary", "", `Exhausted \u00b7 ${count} ${count === 1 ? "account" : "accounts"}`), renderEntries(view.exhausted));
			children.push(fold);
		}
		body.replaceChildren(...children);
		if (toolbar.parentNode !== list) list.replaceChildren(toolbar, status, body);
		rendered = true;
	}

	return {
		async refresh(context = {}) {
			snapshot = context?.snapshot ?? null;
			const nextHidden = context?.hiddenProviders ?? new Set();
			const nextAccounts = context?.hiddenAccounts ?? new Set();
			const filterOnly = rendered && history && snapshot === lastSnapshot
				&& (!sameSet(nextHidden, hiddenProviders) || !sameSet(nextAccounts, hiddenAccounts));
			hiddenProviders = new Set(nextHidden);
			hiddenAccounts = new Set(nextAccounts);
			lastSnapshot = snapshot;
			if (filterOnly) {
				render();
				return;
			}
			const current = ++sequence;
			inflight?.abort();
			const controller = new AbortController();
			inflight = controller;
			if (!rendered) showMessage("Loading history\u2026");
			const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
			try {
				const response = await fetch("/api/history", { cache: "no-store", signal: controller.signal, headers: { accept: "application/json" } });
				if (!response.ok) throw new Error(`History request failed: ${response.status}`);
				const payload = await response.json();
				if (current !== sequence) return;
				history = normalizeHistory(payload);
				status.hidden = true;
				render();
			} catch {
				if (current !== sequence) return;
				if (history && rendered) {
					status.textContent = "Couldn\u2019t update history. Showing the last loaded data.";
					status.hidden = false;
				} else {
					showMessage("History is unavailable right now. It will try again after the next scan.");
				}
			} finally {
				clearTimeout(timer);
				if (inflight === controller) inflight = null;
			}
		},
	};
}
