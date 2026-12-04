import { createHistoryView } from "./history-view.js?v=3";
import { providerIcon, providerMonogram } from "./providers.js?v=1";
import {
	buildOverview,
	describeExtras,
	formatAgo,
	formatCountdown,
	formatDuration,
	formatPercent,
	formatResetDate,
	formatShortfall,
} from "./quota-model.js?v=3";

const REFRESH_INTERVAL_MS = 5 * 60 * 1000;
const RENDER_INTERVAL_MS = 60 * 1000;
const REQUEST_TIMEOUT_MS = 75 * 1000;
const HOUR_MS = 3600000;
const THEME_KEY = "shuvquota.theme";
const THEME_COLORS = { "s2-dark": "#0c1119", classic: "#0b0e11" };

const state = {
	activeView: "overview",
	deferredInstallPrompt: null,
	exhaustedOpen: false,
	expandedFilterProviders: new Set(),
	hiddenAccounts: new Set(),
	hiddenProviders: new Set(),
	isLoading: false,
	isOffline: !navigator.onLine,
	lastRenderAt: 0,
	nextRefreshAt: Date.now() + REFRESH_INTERVAL_MS,
	openRows: new Set(),
	snapshot: null,
	stale: false,
};

const elements = {
	exhaustedToggle: document.querySelector("#exhausted-toggle"),
	emptyState: document.querySelector("#empty-state"),
	emptyStateDetail: document.querySelector("#empty-state span"),
	emptyStateTitle: document.querySelector("#empty-state strong"),
	filterButton: document.querySelector("#filter-button"),
	filterDialog: document.querySelector("#provider-dialog"),
	filterDone: document.querySelector("#filter-done"),
	filterNotes: [...document.querySelectorAll("[data-filter-note]")],
	filterOptions: document.querySelector("#provider-options"),
	filterShowAll: document.querySelector("#filter-show-all"),
	historyEmpty: document.querySelector("#history-empty"),
	historyList: document.querySelector("#history-list"),
	installState: document.querySelector("#install-state"),
	liveBadge: document.querySelector("#live-badge"),
	localState: document.querySelector(".local-state"),
	navItems: [...document.querySelectorAll("[data-view]")],
	nextScan: document.querySelector("#next-scan"),
	notice: document.querySelector("#notice"),
	overviewSummary: document.querySelector("#overview-summary"),
	providerList: document.querySelector("#provider-list"),
	railConnection: document.querySelector("#rail-connection"),
	railInstall: document.querySelector("#rail-install"),
	refreshButton: document.querySelector("#refresh-button"),
	scanState: document.querySelector("#scan-state"),
	settingsConnection: document.querySelector("#settings-connection"),
	settingsInstall: document.querySelector("#settings-install"),
	timezoneCopy: document.querySelector("#timezone-copy"),
	toast: document.querySelector("#toast"),
	updatedAt: document.querySelector("#updated-at"),
	views: [...document.querySelectorAll("[data-view-panel]")],
};

const historyView = createHistoryView({
	list: elements.historyList,
	empty: elements.historyEmpty,
});

function renderHistory() {
	if (state.activeView === "history") {
		historyView.refresh({
			snapshot: state.snapshot,
			hiddenProviders: state.hiddenProviders,
			hiddenAccounts: state.hiddenAccounts,
		});
	}
}

/**
 * Reads the view and hidden selection from a hash such as
 * `#overview?hide=codex&acct=cursor%2FCursor-3,claude%2Fwork`. Each list item is
 * encoded on its own, so labels containing commas survive.
 */
function readHash() {
	const [view, query = ""] = location.hash.slice(1).split("?");
	const lists = new Map();
	for (const pair of query.split("&")) {
		const [name, value = ""] = pair.split("=");
		const items = value.split(",").filter(Boolean).map(item => {
			try {
				return decodeURIComponent(item);
			} catch {
				return null;
			}
		});
		lists.set(name, new Set(items.filter(Boolean)));
	}
	return { view, hiddenProviders: lists.get("hide") ?? new Set(), hiddenAccounts: lists.get("acct") ?? new Set() };
}

/** Keeps the selection in the URL (not browser storage) so a reload keeps it. */
function writeHash() {
	const encode = set => [...set].map(encodeURIComponent).join(",");
	const params = [];
	if (state.hiddenProviders.size) params.push(`hide=${encode(state.hiddenProviders)}`);
	if (state.hiddenAccounts.size) params.push(`acct=${encode(state.hiddenAccounts)}`);
	history.replaceState(null, "", `#${state.activeView}${params.length ? `?${params.join("&")}` : ""}`);
}

function element(tagName, options = {}, children = []) {
	const node = document.createElement(tagName);
	if (options.className) node.className = options.className;
	if (options.text !== undefined) node.textContent = String(options.text);
	for (const [name, value] of Object.entries(options.attributes ?? {})) {
		if (value !== null && value !== undefined) node.setAttribute(name, String(value));
	}
	for (const child of children) {
		if (child) node.append(child);
	}
	return node;
}

/** @param {string} message @param {{label: string, run: () => void}} [action] */
function showToast(message, action) {
	const children = [element("span", { text: message })];
	if (action) {
		const button = element("button", { className: "toast-action", text: action.label, attributes: { type: "button" } });
		button.addEventListener("click", () => {
			elements.toast.hidden = true;
			action.run();
		});
		children.push(button);
	}
	elements.toast.replaceChildren(...children);
	elements.toast.hidden = false;
	window.clearTimeout(showToast.timeout);
	showToast.timeout = window.setTimeout(() => {
		elements.toast.hidden = true;
	}, action ? 7000 : 4200);
}

function setView(view, updateHash = true) {
	const allowed = new Set(["overview", "history", "settings"]);
	state.activeView = allowed.has(view) ? view : "overview";
	for (const item of elements.navItems) {
		const active = item.dataset.view === state.activeView;
		item.classList.toggle("is-active", active);
		if (active) item.setAttribute("aria-current", "page");
		else item.removeAttribute("aria-current");
	}
	for (const panel of elements.views) {
		const active = panel.dataset.viewPanel === state.activeView;
		panel.hidden = !active;
		panel.classList.toggle("is-active", active);
	}
	if (updateHash) writeHash();
	if (state.activeView === "overview") renderOverview();
	if (state.activeView === "history") renderHistory();
	document.querySelector(`#${state.activeView}-view`)?.focus({ preventScroll: true });
}

function providerSetupHint(providerId) {
	if (providerId === "opencode-go") return "Configure an OpenCode Go API key in Shuvcode.";
	if (providerId === "cursor") return "Configure Cursor API keys in T3 Code and set SHUVQUOTA_T3_STATE_DIR.";
	if (providerId === "grok") {
		return "Sign in with SuperGrok OAuth in pi, OpenCode, or Hermes.";
	}
	if (providerId === "antigravity") {
		return "Connect Google AI Pro in shuvcode, or set ANTIGRAVITY_REFRESH.";
	}
	return `Run shuvquota ${providerId} add to configure this provider.`;
}

/** Provider icon, or a monogram tile for a provider without one. */
function providerMark(provider) {
	const src = providerIcon(provider.id);
	if (src) return element("img", { className: "provider-mark", attributes: { src, alt: "", width: 20, height: 20 } });
	return element("span", {
		className: "provider-mark is-monogram",
		text: providerMonogram(provider.name),
		attributes: { "aria-hidden": "true" },
	});
}

function bar(className, remaining, riskId, label) {
	return element("progress", {
		className: `bar ${className}`,
		attributes: {
			max: "100",
			value: remaining ?? "0",
			"data-risk": riskId,
			"aria-label": `${label} remaining`,
		},
	});
}

const SVG_NS = "http://www.w3.org/2000/svg";
/** Limits at or above this are left unmarked: a pile of ticks at the full end says nothing. */
const TICK_MAX = 99;

/**
 * One bar for the primary limit. Each other limit with room used is a small
 * tick on the same track at its own remaining percent; the values are spelled
 * out for screen readers and in the hover title, and in full in the details.
 */
function renderMeter(rowState, primary, secondary, title) {
	const meter = element("span", { className: "row-meter" }, [
		bar("bar-primary", rowState.remaining, rowState.risk.id, primary?.label ?? title),
	]);
	if (secondary.length === 0) return meter;
	const others = secondary.map(window => `${window.label} ${formatPercent(window.remaining)}%`).join(", ");
	meter.setAttribute("title", `Other limits: ${others}`);
	meter.append(element("span", { className: "sr-only", text: `Other limits: ${others}.` }));
	const marked = secondary.filter(window => window.remaining < TICK_MAX);
	if (marked.length === 0) return meter;
	const svg = document.createElementNS(SVG_NS, "svg");
	svg.setAttribute("class", "meter-ticks");
	svg.setAttribute("viewBox", "0 0 100 10");
	svg.setAttribute("preserveAspectRatio", "none");
	svg.setAttribute("aria-hidden", "true");
	for (const window of marked) {
		const tick = document.createElementNS(SVG_NS, "rect");
		tick.setAttribute("x", String(Math.min(98.8, Math.max(0, window.remaining - 0.6))));
		tick.setAttribute("y", "0");
		tick.setAttribute("width", "1.2");
		tick.setAttribute("height", "10");
		tick.setAttribute("class", "meter-tick");
		svg.append(tick);
	}
	meter.append(svg);
	return meter;
}

function paceText(pace) {
	if (pace?.status === "short") return formatShortfall(pace);
	if (pace?.status === "on-track") return "On pace";
	return "";
}

function describeTotals(totals) {
	if (totals.accounts === 0) return "No accounts";
	const parts = [`${totals.usable} usable`, `${totals.exhausted} exhausted`];
	if (totals.unknown > 0) parts.push(`${totals.unknown} unavailable`);
	return parts.join(" · ");
}

function describeCounts(counts) {
	const low = counts.watch + counts.tight;
	return [
		counts.safe ? `${counts.safe} ok` : "",
		low ? `${low} low` : "",
		counts.exhausted ? `${counts.exhausted} exhausted` : "",
		counts.unknown ? `${counts.unknown} unavailable` : "",
		counts.hidden ? `${counts.hidden} hidden` : "",
	].filter(Boolean).join(" · ");
}

function describeExhausted(exhausted, now) {
	const parts = [`${exhausted.count} exhausted`];
	if (exhausted.nextResetAt !== null) {
		const together = exhausted.lastResetAt - exhausted.nextResetAt <= HOUR_MS;
		const wait = exhausted.nextResetAt - now;
		if (wait <= 0) parts.push("reset due now");
		else parts.push(`${together ? "resets" : "next reset"} in ${formatDuration(wait)}`);
	}
	return parts.join(" · ");
}

function renderWindowDetail(window, now, rowRiskId) {
	const pace = paceText(window.pace);
	const riskId = window.isPrimary ? rowRiskId : window.riskId;
	return element("div", { className: "window-detail", attributes: { "data-risk": riskId } }, [
		element("span", { className: "window-label", text: window.label }),
		bar("bar-detail", window.remaining, riskId, window.label),
		element("span", {
			className: "window-pct",
			text: window.remaining === null ? "—" : `${formatPercent(window.remaining)}%`,
		}),
		element("span", {
			className: "window-reset",
			text: window.resetsAt
				? `Resets ${formatResetDate(window.resetsAt, now)} · ${formatCountdown(window.resetsAt, now)}`
				: "No reset time reported",
		}),
		element("span", {
			className: `window-pace${window.pace?.status === "short" ? " is-short" : ""}`,
			text: pace,
		}),
	]);
}

function renderDetails(row, now, provider) {
	const body = element("div", { className: "quota-details" });
	const { account } = row;
	if (!account) {
		body.append(element("p", { className: "detail-note", text: providerSetupHint(provider.id) }));
		return body;
	}
	if (account.status === "error") {
		body.append(element("p", { className: "detail-note is-alert", text: account.error ?? "Quota unavailable." }));
	} else if (account.status === "loading") {
		body.append(element("p", { className: "detail-note", text: "Loading quota…" }));
	} else if (row.windows.length === 0) {
		body.append(element("p", { className: "detail-note", text: "No quota windows reported." }));
	}
	for (const window of row.windows) body.append(renderWindowDetail(window, now, row.state.risk.id));

	const facts = describeExtras(account, now);
	if (account.email) facts.push({ label: "Account", value: account.email });
	if (facts.length > 0) {
		body.append(element("dl", { className: "detail-facts" }, facts.map(fact => element("div", {}, [
			element("dt", { text: fact.label }),
			element("dd", { text: fact.value }),
		]))));
	}
	if (row.notice) body.append(element("p", { className: "detail-note is-alert", text: `▲ ${row.notice}` }));
	const hide = element("button", {
		className: "detail-hide",
		text: "Hide this account",
		attributes: { type: "button", "data-focus-id": `hide:${row.key}` },
	});
	hide.addEventListener("click", () => hideAccount(row));
	body.append(hide);
	return body;
}

function renderRow(row, { now, showIcon }) {
	const { provider, account, state: rowState } = row;
	const primary = row.windows.find(window => window.isPrimary) ?? null;
	const secondary = row.windows.filter(window => !window.isPrimary && window.remaining !== null);
	const isEmpty = !account;
	const flagged = Boolean(row.notice) || account?.status === "error";

	const details = element("details", {
		className: "quota-entry",
		attributes: {
			"data-risk": rowState.risk.id,
			"data-bucket": rowState.bucket,
		},
	});
	details.open = state.openRows.has(row.key);
	details.addEventListener("toggle", () => {
		if (details.open) state.openRows.add(row.key);
		else state.openRows.delete(row.key);
	});

	const summary = element("summary", {
		className: `quota-row${isEmpty ? " is-empty" : ""}`,
		attributes: { "data-focus-id": `row:${row.key}` },
	});
	if (showIcon) summary.append(element("span", { className: "row-lead" }, [providerMark(provider)]));
	summary.append(element("span", { className: "row-name" }, [
		element("strong", { className: "row-title", text: row.title }),
		isEmpty ? null : element("span", { className: "row-subtitle", text: row.subtitle ?? "" }),
	]));
	summary.append(element("span", { className: "row-status" }, [
		isEmpty
			? element("span", { className: "row-window", text: row.subtitle ?? "" })
			: element("span", { className: "row-tone", text: rowState.statusText }),
		flagged ? element("span", { className: "row-flag", text: "▲", attributes: { title: row.notice ?? "Data unavailable" } }, [
			element("span", { className: "sr-only", text: " has a data notice" }),
		]) : null,
		primary ? element("span", { className: "row-window", text: primary.label }) : null,
	]));
	if (!isEmpty) {
		summary.append(element("span", { className: "row-pct" }, [
			document.createTextNode(formatPercent(rowState.remaining)),
			rowState.remaining === null ? null : element("small", { text: "%" }),
		]));
		summary.append(renderMeter(rowState, primary, secondary, row.title));
		summary.append(element("span", {
			className: "row-reset",
			text: primary?.resetsAt ? formatCountdown(primary.resetsAt, now) : "",
		}));
	}
	summary.append(element("img", {
		className: "row-chevron",
		attributes: { src: "/icons/ui/chevron-down.svg", alt: "", width: 14, height: 14 },
	}));
	details.append(summary, renderDetails(row, now, provider));
	return details;
}

function renderGroup(group, now) {
	const section = element("section", {
		className: "provider-group",
		attributes: { "data-provider": group.provider.id },
	});
	if (group.showHeader) {
		section.append(element("header", { className: "group-header" }, [
			providerMark(group.provider),
			element("h2", { className: "group-name", text: group.provider.name }),
			element("span", { className: "group-counts", text: describeCounts(group.counts) }),
		]));
	}
	section.append(...group.rows.map(row => renderRow(row, { now, showIcon: !group.showHeader })));
	return section;
}

function renderExhausted(exhausted, now) {
	if (exhausted.count === 0) return null;
	const fold = element("details", { className: "exhausted-fold", attributes: { id: "exhausted-accounts" } });
	const title = element("span");
	fold.open = state.exhaustedOpen;
	const sync = () => {
		state.exhaustedOpen = fold.open;
		const action = fold.open ? "Hide" : "Show";
		elements.exhaustedToggle.textContent = `${action} exhausted accounts`;
		elements.exhaustedToggle.setAttribute("aria-expanded", String(fold.open));
		title.textContent = `${action} ${describeExhausted(exhausted, now)}`;
	};
	sync();
	fold.addEventListener("toggle", () => {
		if (fold.isConnected) sync();
	});
	fold.append(
		element("summary", { attributes: { "data-focus-id": "exhausted" } }, [
			element("img", {
				className: "row-chevron",
				attributes: { src: "/icons/ui/chevron-down.svg", alt: "", width: 14, height: 14 },
			}),
			title,
		]),
		element("div", { className: "group-rows" }, exhausted.rows.map(row => renderRow(row, { now, showIcon: true }))),
	);
	return fold;
}

function describeSelection(shown, total) {
	if (shown.length <= 2) return shown.map(group => group.provider.name).join(" and ");
	return `${shown.length} of ${total} providers`;
}

/** Applies a new selection everywhere: URL, overview, history. */
function setHidden({ providers = state.hiddenProviders, accounts = state.hiddenAccounts }) {
	state.hiddenProviders = new Set(providers);
	state.hiddenAccounts = new Set(accounts);
	writeHash();
	renderOverview();
	renderHistory();
}

function showAll() {
	setHidden({ providers: [], accounts: [] });
}

function hideAccount(row) {
	const before = { providers: new Set(state.hiddenProviders), accounts: new Set(state.hiddenAccounts) };
	state.openRows.delete(row.key);
	setHidden({ accounts: [...state.hiddenAccounts, row.key] });
	showToast(`${row.title} hidden.`, { label: "Undo", run: () => setHidden(before) });
}

/** Every account row of a provider in the unfiltered overview, usable first. */
function providerRows(full, providerId) {
	const group = full.groups.find(item => item.provider.id === providerId);
	const rows = [...(group?.rows ?? []), ...full.exhausted.rows.filter(row => row.provider.id === providerId)];
	return rows.filter(row => row.account);
}

/** Checking a provider shows it with all its accounts; unchecking hides it. */
function setProviderShown(providerId, keys, shown) {
	const providers = new Set(state.hiddenProviders);
	const accounts = new Set(state.hiddenAccounts);
	if (shown) {
		providers.delete(providerId);
		for (const key of keys) accounts.delete(key);
	} else {
		providers.add(providerId);
	}
	setHidden({ providers, accounts });
}

/** Ticking an account of a hidden provider shows the provider with only that account. */
function setAccountShown(providerId, key, keys, shown) {
	const providers = new Set(state.hiddenProviders);
	const accounts = new Set(state.hiddenAccounts);
	if (shown && providers.has(providerId)) {
		providers.delete(providerId);
		for (const other of keys) accounts.add(other);
	}
	if (shown) accounts.delete(key);
	else accounts.add(key);
	setHidden({ providers, accounts });
}

function accountStatus(row) {
	const percent = row.state.remaining === null ? "—" : `${formatPercent(row.state.remaining)}%`;
	return `${percent} · ${row.state.statusText}`;
}

function renderAccountOption(row, providerHidden, keys) {
	const id = `filter-account-${row.key}`;
	const checkbox = element("input", { attributes: { type: "checkbox", id, "data-focus-id": `filter-account:${row.key}` } });
	checkbox.checked = !providerHidden && !state.hiddenAccounts.has(row.key);
	checkbox.addEventListener("change", () => setAccountShown(row.provider.id, row.key, keys, checkbox.checked));
	return element("li", { className: "account-option", attributes: { "data-risk": row.state.risk.id } }, [
		element("label", { attributes: { for: id } }, [
			checkbox,
			element("span", { className: "account-option-name", text: row.account.label ?? row.title }),
			element("span", { className: "account-option-status", text: accountStatus(row) }),
		]),
	]);
}

function renderFilterOption(group, full, allIds) {
	const { provider, counts } = group;
	const rows = providerRows(full, provider.id);
	const keys = rows.map(row => row.key);
	const providerHidden = state.hiddenProviders.has(provider.id);
	const hiddenCount = providerHidden ? keys.length : keys.filter(key => state.hiddenAccounts.has(key)).length;
	const allHidden = providerHidden || (keys.length > 0 && hiddenCount === keys.length);
	const id = `filter-${provider.id}`;
	const checkbox = element("input", {
		attributes: { type: "checkbox", id, "data-focus-id": `filter:${provider.id}` },
	});
	checkbox.checked = !allHidden;
	checkbox.indeterminate = !allHidden && hiddenCount > 0;
	// A click on a partly shown provider arrives as unchecked; treat it as "show all of it".
	const partly = checkbox.indeterminate;
	checkbox.addEventListener("change", () => setProviderShown(provider.id, keys, partly || checkbox.checked));
	let summary = counts.total === 0
		? (provider.error ?? "Not configured")
		: describeCounts(counts) || (counts.total === 1 ? "1 account" : `${counts.total} accounts`);
	if (!allHidden && hiddenCount > 0) summary = `${hiddenCount} of ${keys.length} hidden`;
	const only = element("button", {
		className: "option-only",
		text: "Only",
		attributes: { type: "button", "aria-label": `Show only ${provider.name}`, "data-focus-id": `only:${provider.id}` },
	});
	only.addEventListener("click", () => {
		const accounts = [...state.hiddenAccounts].filter(key => !keys.includes(key));
		setHidden({ providers: allIds.filter(other => other !== provider.id), accounts });
	});

	const line = element("div", { className: "provider-option-line" }, [
		element("label", { attributes: { for: id } }, [
			checkbox,
			providerMark(provider),
			element("span", { className: "option-copy" }, [
				element("strong", { text: provider.name }),
				element("span", { text: summary }),
			]),
		]),
	]);
	const item = element("li", { className: "provider-option" }, [line]);
	if (rows.length > 0) {
		const expanded = state.expandedFilterProviders.has(provider.id);
		const listId = `filter-accounts-${provider.id}`;
		const toggle = element("button", {
			className: "option-expand",
			attributes: {
				type: "button",
				"aria-expanded": String(expanded),
				"aria-controls": listId,
				"aria-label": `Choose ${provider.name} accounts`,
				"data-focus-id": `expand:${provider.id}`,
			},
		}, [element("img", { attributes: { src: "/icons/ui/chevron-down.svg", alt: "", width: 14, height: 14 } })]);
		toggle.addEventListener("click", () => {
			if (expanded) state.expandedFilterProviders.delete(provider.id);
			else state.expandedFilterProviders.add(provider.id);
			renderOverview();
		});
		line.append(toggle);
		item.append(element("ul", {
			className: "account-options",
			attributes: { id: listId, hidden: expanded ? null : "" },
		}, expanded ? rows.map(row => renderAccountOption(row, providerHidden, keys)) : []));
	}
	line.append(only);
	return item;
}

/** Filter button, dialog options and the "showing" notes, from the unfiltered overview. */
function renderFilter(full, overview) {
	const allIds = full.groups.map(group => group.provider.id);
	const hiddenProviders = new Set(allIds.filter(id => state.hiddenProviders.has(id)));
	const shown = full.groups.filter(group => !hiddenProviders.has(group.provider.id));
	const hiddenAccounts = overview.totals.hidden;
	const filtered = hiddenProviders.size > 0 || hiddenAccounts > 0;

	const parts = [];
	if (hiddenProviders.size > 0) parts.push(shown.length === 0 ? "No providers selected" : `Showing ${describeSelection(shown, allIds.length)}`);
	if (hiddenAccounts > 0) parts.push(`${hiddenAccounts} ${hiddenAccounts === 1 ? "account" : "accounts"} hidden`);
	const label = parts.join(" · ");

	elements.filterButton.hidden = allIds.length === 0;
	elements.filterButton.classList.toggle("is-filtered", filtered);
	elements.filterButton.setAttribute("aria-label", filtered
		? `Choose providers and accounts: ${label}`
		: "Choose providers and accounts, showing all");
	elements.filterOptions.replaceChildren(...full.groups.map(group => renderFilterOption(group, full, allIds)));
	elements.filterShowAll.disabled = !filtered;

	for (const note of elements.filterNotes) {
		note.hidden = !filtered;
		note.querySelector("[data-filter-label]").textContent = label;
	}
	const nothingShown = filtered && overview.groups.length === 0 && overview.exhausted.count === 0;
	return { filtered, nothingShown };
}

function openFilter() {
	if (!elements.filterDialog.open) elements.filterDialog.showModal();
	elements.filterButton.setAttribute("aria-expanded", "true");
}

/** Rebuilds the overview from the current snapshot, keeping focus, open rows and the filter. */
function renderOverview() {
	state.lastRenderAt = Date.now();
	if (!state.snapshot) {
		elements.providerList.replaceChildren(element("div", {
			className: "loading-row",
			text: state.isLoading ? "Scanning local provider quotas…" : "Quota data has not loaded yet.",
		}));
		elements.filterButton.hidden = true;
		elements.exhaustedToggle.hidden = true;
		elements.emptyState.hidden = true;
		elements.overviewSummary.textContent = state.isLoading ? "Scanning providers…" : "No data yet";
		return;
	}
	const now = Date.now();
	const full = buildOverview(state.snapshot, { now });
	const overview = buildOverview(state.snapshot, {
		now,
		hiddenProviders: state.hiddenProviders,
		hiddenAccounts: state.hiddenAccounts,
	});

	const focused = document.activeElement?.closest?.("[data-focus-id]")?.dataset.focusId ?? null;
	const filter = renderFilter(full, overview);
	const exhausted = renderExhausted(overview.exhausted, now);
	elements.exhaustedToggle.hidden = !exhausted;
	if (exhausted) elements.exhaustedToggle.setAttribute("aria-controls", exhausted.id);
	else elements.exhaustedToggle.removeAttribute("aria-controls");
	elements.providerList.replaceChildren(
		...overview.groups.map(group => renderGroup(group, now)),
		...[exhausted].filter(Boolean),
	);
	if (focused) {
		const target = [...document.querySelectorAll("[data-focus-id]")].find(node => node.dataset.focusId === focused);
		target?.focus({ preventScroll: true });
	}

	elements.overviewSummary.textContent = describeTotals(overview.totals);
	elements.emptyState.hidden = overview.groups.length > 0 || Boolean(exhausted);
	elements.emptyStateTitle.textContent = filter.nothingShown ? "Everything is hidden." : "No accounts to show.";
	elements.emptyStateDetail.textContent = filter.nothingShown
		? "Choose what to show with the filter button, or show all."
		: "Add a provider account with the shuvquota CLI, then refresh.";

	const partialProviders = state.snapshot.providers?.filter(provider => provider.error) ?? [];
	const notices = [];
	if (state.stale) notices.push("Showing the last in-memory scan; live quota is currently unavailable.");
	if (partialProviders.length > 0) {
		notices.push(`Incomplete data from ${partialProviders.map(provider => provider.name ?? provider.id).join(", ")}.`);
	}
	elements.notice.textContent = notices.join(" ");
	elements.notice.hidden = notices.length === 0;
}

function updateFreshness() {
	elements.updatedAt.textContent = state.snapshot?.generatedAt
		? `Updated ${formatAgo(state.snapshot.generatedAt, Date.now())}`
		: state.isLoading ? "Scanning…" : "Not updated yet";
}

function updateConnectionUi() {
	const offline = state.isOffline;
	elements.localState.classList.toggle("is-offline", offline);
	elements.railConnection.textContent = offline ? "Offline shell" : "Local data";
	elements.liveBadge.textContent = offline ? "OFFLINE" : state.stale ? "STALE" : "LIVE · LOCAL";
	elements.settingsConnection.textContent = offline ? "Offline" : state.stale ? "Stale" : state.snapshot ? "Connected" : "Waiting";
	if (offline) {
		elements.scanState.textContent = state.snapshot ? "Offline · showing the last scan" : "Offline · live quota unavailable";
	}
}

function updateScanUi() {
	elements.refreshButton.classList.toggle("is-busy", state.isLoading);
	elements.refreshButton.setAttribute("aria-busy", String(state.isLoading));
	elements.refreshButton.setAttribute("aria-label", state.isLoading ? "Refreshing quota" : "Refresh quota now");
	if (state.isLoading) {
		elements.scanState.textContent = "Scanning local providers";
	} else if (state.stale) {
		elements.scanState.textContent = "Live scan unavailable";
	} else if (state.snapshot) {
		elements.scanState.textContent = "Scan complete";
	} else {
		elements.scanState.textContent = "Waiting for first scan";
	}
	updateFreshness();
	updateConnectionUi();
}

async function refreshQuota({ manual = false } = {}) {
	if (state.isLoading) return;
	state.isLoading = true;
	updateScanUi();
	if (!state.snapshot) renderOverview();
	const controller = new AbortController();
	const timeout = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
	try {
		const response = await fetch("/api/quota", {
			cache: "no-store",
			credentials: "same-origin",
			headers: { Accept: "application/json" },
			signal: controller.signal,
		});
		const snapshot = await response.json();
		if (!response.ok) throw new Error("Quota service unavailable");
		if (snapshot?.schemaVersion !== 2 || !Array.isArray(snapshot.providers)) {
			throw new Error("Unsupported quota snapshot");
		}
		state.snapshot = snapshot;
		state.stale = false;
		state.isOffline = false;
		state.nextRefreshAt = Date.now() + REFRESH_INTERVAL_MS;
		if (manual) showToast("Quota runway refreshed.");
	} catch (error) {
		state.stale = Boolean(state.snapshot);
		state.isOffline = !navigator.onLine;
		if (manual || !state.snapshot) {
			showToast(error?.name === "AbortError" ? "Quota scan timed out." : "Live quota is unavailable.");
		}
	} finally {
		window.clearTimeout(timeout);
		state.isLoading = false;
		updateScanUi();
		renderOverview();
		renderHistory();
	}
}

function updateCountdown() {
	const remaining = state.nextRefreshAt - Date.now();
	if (remaining <= 0) {
		elements.nextScan.textContent = document.hidden ? "Next scan when this tab is visible" : "Next scan due now";
		if (!document.hidden && !state.isLoading && navigator.onLine) refreshQuota();
		return;
	}
	const seconds = Math.ceil(remaining / 1000);
	const minutes = Math.floor(seconds / 60);
	const rest = String(seconds % 60).padStart(2, "0");
	elements.nextScan.textContent = `Next scan in ${minutes}:${rest}`;
}

function tick() {
	updateCountdown();
	if (document.hidden) return;
	updateFreshness();
	if (state.activeView === "overview" && state.snapshot && Date.now() - state.lastRenderAt >= RENDER_INTERVAL_MS) {
		renderOverview();
	}
}

function isInstalled() {
	return window.matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
}

function updateInstallUi() {
	if (isInstalled()) {
		elements.installState.textContent = "Installed and running as a standalone app.";
		elements.settingsInstall.hidden = true;
		elements.railInstall.hidden = true;
		return;
	}
	elements.settingsInstall.hidden = false;
	elements.railInstall.hidden = false;
	if (state.deferredInstallPrompt) {
		elements.installState.textContent = "Ready to install on this device.";
		elements.settingsInstall.disabled = false;
	} else {
		elements.installState.textContent = "Use your browser's Add to Home Screen action.";
		elements.settingsInstall.disabled = false;
	}
}

async function requestInstall() {
	if (!state.deferredInstallPrompt) {
		showToast("Use your browser menu and choose Add to Home Screen.");
		return;
	}
	state.deferredInstallPrompt.prompt();
	const choice = await state.deferredInstallPrompt.userChoice;
	state.deferredInstallPrompt = null;
	showToast(choice.outcome === "accepted" ? "shuvquota installation started." : "Installation dismissed.");
	updateInstallUi();
}

function initializeNavigation() {
	for (const item of elements.navItems) {
		item.addEventListener("click", () => setView(item.dataset.view));
	}
	window.addEventListener("hashchange", () => {
		const { view, hiddenProviders, hiddenAccounts } = readHash();
		state.hiddenProviders = hiddenProviders;
		state.hiddenAccounts = hiddenAccounts;
		setView(view, false);
	});
	const initial = readHash();
	state.hiddenProviders = initial.hiddenProviders;
	state.hiddenAccounts = initial.hiddenAccounts;
	setView(initial.view || "overview", false);
}

function initializeEvents() {
	elements.refreshButton.addEventListener("click", () => refreshQuota({ manual: true }));
	elements.exhaustedToggle.addEventListener("click", () => {
		const fold = document.getElementById("exhausted-accounts");
		if (!fold) return;
		fold.open = !fold.open;
		if (fold.open) fold.querySelector("summary").focus();
	});
	elements.filterButton.addEventListener("click", openFilter);
	elements.filterDone.addEventListener("click", () => elements.filterDialog.close());
	elements.filterShowAll.addEventListener("click", showAll);
	elements.filterDialog.addEventListener("close", () => elements.filterButton.setAttribute("aria-expanded", "false"));
	// The sheet fills the dialog, so a click whose target is the dialog itself landed on the backdrop.
	elements.filterDialog.addEventListener("click", event => {
		if (event.target === elements.filterDialog) elements.filterDialog.close();
	});
	for (const note of elements.filterNotes) {
		note.querySelector("[data-filter-open]").addEventListener("click", openFilter);
		note.querySelector("[data-filter-clear]").addEventListener("click", showAll);
	}
	elements.railInstall.addEventListener("click", requestInstall);
	elements.settingsInstall.addEventListener("click", requestInstall);
	window.addEventListener("beforeinstallprompt", event => {
		event.preventDefault();
		state.deferredInstallPrompt = event;
		updateInstallUi();
	});
	window.addEventListener("appinstalled", () => {
		state.deferredInstallPrompt = null;
		showToast("shuvquota is installed.");
		updateInstallUi();
	});
	window.addEventListener("offline", () => {
		state.isOffline = true;
		state.stale = Boolean(state.snapshot);
		updateScanUi();
		renderOverview();
	});
	window.addEventListener("online", () => {
		state.isOffline = false;
		updateScanUi();
		refreshQuota();
	});
	document.addEventListener("visibilitychange", () => {
		if (document.hidden) return;
		if (state.snapshot && state.activeView === "overview") renderOverview();
		updateFreshness();
		if (Date.now() >= state.nextRefreshAt && navigator.onLine) refreshQuota();
	});
}

async function registerServiceWorker() {
	if (!("serviceWorker" in navigator)) return;
	try {
		await navigator.serviceWorker.register("/sw.js", { scope: "/" });
	} catch {
		showToast("Offline shell setup is unavailable in this browser.");
	}
}

/** Apply S2Code Dark, or the classic palette when chosen with `?theme=classic` (remembered). */
function applyTheme() {
	let theme = new URLSearchParams(window.location.search).get("theme")?.trim().toLowerCase();
	try {
		if (Object.hasOwn(THEME_COLORS, theme ?? "")) window.localStorage.setItem(THEME_KEY, theme);
		else theme = window.localStorage.getItem(THEME_KEY);
	} catch { /* Storage unavailable: use the URL choice for this load only. */ }
	if (!Object.hasOwn(THEME_COLORS, theme ?? "")) theme = "s2-dark";
	if (theme === "s2-dark") delete document.documentElement.dataset.theme;
	else document.documentElement.dataset.theme = theme;
	document.querySelector('meta[name="theme-color"]')?.setAttribute("content", THEME_COLORS[theme]);
}

function initialize() {
	applyTheme();
	const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
	elements.timezoneCopy.textContent = timezone
		? `All times use ${timezone}`
		: "All times use your local timezone";
	initializeNavigation();
	initializeEvents();
	updateInstallUi();
	updateScanUi();
	updateCountdown();
	window.setInterval(tick, 1000);
	registerServiceWorker();
	refreshQuota();
}

initialize();
