/**
 * Shared v2 quota snapshot model (`schemaVersion: 2`).
 * Depends on: lib/plans.js
 *
 * Normalization is constructive: every DTO is rebuilt field by field from an
 * allowlist, so unknown provider fields, credentials, account IDs, and
 * filesystem paths can never reach a snapshot by omission. Internal snapshots
 * may retain a full email for terminal rendering; `toPublicSnapshot` masks the
 * email and redacts every other free-text field, including errors, plans,
 * labels, window details, and extras.
 */

import {
	formatClaudePlanLabel,
	formatCodexPlanLabel,
	formatColabPlanLabel,
	formatGrokPlanLabel,
} from "./plans.js";

import { claudeLimitResetExtras, claudeUsageRoot, projectLimitReset } from "./claude-limit-resets.js";

export const SNAPSHOT_SCHEMA_VERSION = 2;

/** Fixed provider display order. Unknown providers keep input order after these. */
export const PROVIDER_ORDER = Object.freeze(["codex", "claude", "grok", "antigravity", "cursor", "opencode-go", "colab"]);

const PROVIDER_NAMES = Object.freeze({
	codex: "Codex",
	claude: "Claude",
	grok: "SuperGrok",
	antigravity: "Antigravity",
	cursor: "Cursor",
	"opencode-go": "OpenCode Go",
	colab: "Colab",
});

/** Reserved absolute-balance window contract for Google Colab. */
export const COLAB_WINDOW_ID = "compute-units";
export const COLAB_WINDOW_LABEL = "Compute units";
export const COLAB_EXPIRY_EXTRA = Object.freeze({
	id: "compute-units-expiry",
	label: "Next expiry",
	value: "Not reported",
});
/** Canonical nonnegative decimal followed by " CU" (e.g. "298.53 CU", "0 CU"). */
export const CANONICAL_CU_DETAIL_RE = /^(?:0|[1-9]\d*)(?:\.\d*[1-9])? CU$/;

/** Static, path-free, secret-free setup and fetch error messages for Colab. */
export const COLAB_SAFE_ERRORS = Object.freeze({
	FILE_NOT_FOUND: "Colab access token file not found; create a mode 0600 JSON file",
	NOT_REGULAR_FILE: "Colab access token file must be a regular file (not a symlink or directory)",
	BAD_MODE: "Colab access token file must have mode 0600 (chmod 600)",
	MALFORMED_FILE: "Colab access token file is unreadable or malformed; expected JSON with accessToken",
	EXPIRED: "Colab access token expired; update the read-only token file",
	AUTH: "Colab authentication required; update the read-only token file",
	REDIRECT: "Colab quota service returned an unexpected redirect",
	INVALID_RESPONSE: "Colab quota response had an invalid compute unit balance",
});
const COLAB_SAFE_ERROR_SET = new Set(Object.values(COLAB_SAFE_ERRORS));

/** Static, path-free, secret-free setup and fetch error messages for Google AI Plan. */
export const GOOGLE_AI_PLAN_SAFE_ERRORS = Object.freeze({
	EXPIRED: "Google AI Plan access token expired; refresh in Shuvcode",
	UNAUTHENTICATED: "Google AI Plan authentication required; sign in with Shuvcode",
	UNAVAILABLE: "Google AI Plan quota data unavailable",
	REDIRECT: "Google AI Plan quota service returned an unexpected redirect",
});
const GOOGLE_AI_PLAN_SAFE_ERROR_SET = new Set(Object.values(GOOGLE_AI_PLAN_SAFE_ERRORS));

/** Validated Google AI Plan model-share extras survive generic opaque-token redaction. */
const GOOGLE_AI_PLAN_MODEL_ID_RE = /^[a-z][a-z0-9.-]{0,39}$/;
const GOOGLE_AI_PLAN_MODEL_TOKEN_PREFIX_RE = /^(?:ya29\.|sk-|ghp_|gho_|aiza|eyj)/i;
const GOOGLE_AI_PLAN_MODEL_SHARE_VALUE_RE = /^(?:100(?:\.0{1,6})?|(?:0|[1-9]\d?)(?:\.\d{1,6})?)%$/;
const MAX_GOOGLE_AI_PLAN_MODEL_USAGES = 8;
const MAX_GOOGLE_AI_PLAN_MODEL_EXTRA_ID_LENGTH = 40;
const MAX_AI_PLAN_CACHE_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * The only statuses a v2 account may carry. Severity is deliberately absent:
 * a low window is still `ok`, and colour/urgency is computed downstream from
 * `percentRemaining` (plan §3.3 thresholds, migrated in Phase 6).
 */
export const ACCOUNT_STATUSES = Object.freeze(["loading", "ok", "error"]);

/** Shown when a fetch succeeded but carried no window we could parse. */
const NO_DATA_ERROR = "Quota data unavailable";

// ─────────────────────────────────────────────────────────────────────────────
// Primitive coercion
// ─────────────────────────────────────────────────────────────────────────────

/**
 * @param {unknown} value
 * @returns {Record<string, unknown> | null}
 */
function objectValue(value) {
	return value && typeof value === "object" && !Array.isArray(value)
		? /** @type {Record<string, unknown>} */ (value)
		: null;
}

/**
 * @param {unknown} value
 * @returns {number | null}
 */
function numberValue(value) {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim()) {
		const parsed = Number(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return null;
}

/**
 * @param {unknown} value
 * @returns {number | null}
 */
function clampPercent(value) {
	const parsed = numberValue(value);
	if (parsed === null) return null;
	return Math.min(100, Math.max(0, parsed));
}

/**
 * Claude historically returned ratios for non-integer values below one.
 * @param {unknown} value
 * @returns {number | null}
 */
function clampClaudePercent(value) {
	let parsed = numberValue(value);
	if (parsed === null) return null;
	if (parsed > 0 && parsed < 1) parsed *= 100;
	return Math.min(100, Math.max(0, parsed));
}

/**
 * Convert untrusted display text into a short, control-free string.
 * @param {unknown} value
 * @param {number} [maxLength=80]
 * @param {Set<string> | Array<string> | null} [secrets=null]
 * @returns {string | null}
 */
export function sanitizeText(value, maxLength = 80, secrets = null) {
	const scrubbed = secrets ? scrubSecrets(value, secrets) : value;
	if (typeof scrubbed !== "string") return null;
	const text = scrubbed
		.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
		.replace(/[<>&]/g, "")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, maxLength);
	return text || null;
}

/**
 * Mask an email while keeping enough of its domain to distinguish accounts.
 * Values that are not plausibly an address are dropped rather than reflected.
 * @param {unknown} value
 * @returns {string | null}
 */
export function maskEmail(value) {
	const email = sanitizeText(value, 254);
	if (!email) return null;
	const at = email.lastIndexOf("@");
	if (at <= 0 || at === email.length - 1) return null;
	const local = email.slice(0, at).trim();
	const domain = email.slice(at + 1).trim().toLowerCase();
	if (!local || !/^[a-z0-9.-]+$/i.test(domain) || !domain.includes(".")) return null;
	return `${local.charAt(0)}***@${domain}`;
}

function escapeRegExp(s) {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const SENSITIVE_KEY_RE = /^(access_?token|refresh_?token|oauth_?token|oauth_?refresh_?token|id_?token|token|tokens|api_?key|secret|client_?secret|password|account_?id|org(anization)?_?id|credentials_?path|config_?path|location|access|refresh)$/i;

const IGNORED_SECRET_WORDS = new Set([
	"[redacted]", "null", "undefined", "true", "false",
	"remote", "local", "default", "none", "unknown",
	"read", "write", "admin", "user",
]);

function isSensitiveKey(key) {
	if (typeof key !== "string") return false;
	if (SENSITIVE_KEY_RE.test(key)) return true;
	if (/.*(token|secret|api_?key)$/i.test(key) && !/^(token_?count|token_?usage|total_?tokens)$/i.test(key)) {
		return true;
	}
	return false;
}

function isValidSecretValue(value) {
	if (typeof value !== "string") return false;
	const str = String(value).trim();
	if (str.length < 3) return false;
	if (IGNORED_SECRET_WORDS.has(str.toLowerCase())) return false;
	// Do not treat emails as secrets (email display is preserved/handled separately)
	if (str.includes("@") && str.includes(".")) return false;
	return true;
}

/**
 * Collect known sensitive values (tokens, credentials, account IDs, paths)
 * from raw context objects with bounded traversal.
 * @param {...unknown} sources
 * @returns {Set<string>}
 */
export function collectKnownSecrets(...sources) {
	const secrets = new Set();
	const seen = new Set();
	let nodeCount = 0;

	function walk(obj, depth, isParentSensitive = false) {
		if (!obj || typeof obj !== "object" || depth > 5 || nodeCount > 250) return;
		if (seen.has(obj)) return;
		seen.add(obj);

		if (Array.isArray(obj)) {
			for (const item of obj) {
				nodeCount++;
				if (nodeCount > 250) break;
				if (typeof item === "string" || typeof item === "number") {
					if (isParentSensitive && isValidSecretValue(item)) {
						secrets.add(String(item).trim());
					}
				} else if (item && typeof item === "object") {
					walk(item, depth + 1, isParentSensitive);
				}
			}
			return;
		}

		for (const [key, value] of Object.entries(obj)) {
			nodeCount++;
			if (nodeCount > 250) break;
			const sensitive = isSensitiveKey(key);
			if (typeof value === "string" || typeof value === "number") {
				if (sensitive && isValidSecretValue(value)) {
					secrets.add(String(value).trim());
				}
			} else if (value && typeof value === "object") {
				walk(value, depth + 1, sensitive);
			}
		}
	}

	for (const source of sources) {
		if (source instanceof Set) {
			for (const item of source) {
				if (isValidSecretValue(item)) secrets.add(String(item).trim());
			}
		} else if (source && typeof source === "object") {
			walk(source, 0, false);
		}
	}

	return secrets;
}

/**
 * Scrub known secrets from free text.
 * @param {unknown} value
 * @param {Set<string> | Array<string> | null | undefined} secrets
 * @returns {string | null}
 */
export function scrubSecrets(value, secrets) {
	if (typeof value !== "string" || !value) return typeof value === "string" ? value : null;
	if (!secrets) return value;
	const list = secrets instanceof Set || Array.isArray(secrets) ? Array.from(secrets) : [];
	const items = list.filter(s => typeof s === "string" && s.trim().length >= 3 && s !== "[redacted]");
	if (items.length === 0) return value;

	items.sort((a, b) => b.length - a.length);

	let out = value;
	for (const secret of items) {
		const pattern = new RegExp(escapeRegExp(secret), "gi");
		out = out.replace(pattern, "[redacted]");
	}
	out = out.replace(/(\[redacted\]\s*)+/gi, "[redacted] ").trim();
	if (out === "[redacted]") return "[redacted]";
	return out;
}

/** Scrub raw context before allowlisting/truncation discards the evidence. */
function scrubContext(value, inherited = collectKnownSecrets(value)) {
	const seen = new Set();
	let remaining = 10_000;
	function visit(item, secrets, depth) {
		if (typeof item === "string") return scrubSecrets(item, secrets);
		if (!item || typeof item !== "object") return item;
		if (item instanceof Date) return item;
		if (item instanceof Error) return new Error(scrubSecrets(item.message, secrets));
		if (depth > 12 || remaining-- <= 0 || seen.has(item)) return null;
		seen.add(item);
		const local = collectKnownSecrets(secrets, item);
		const output = Array.isArray(item)
			? item.map(child => visit(child, local, depth + 1))
			: Object.fromEntries(Object.entries(item).map(([key, child]) => [key, visit(child, local, depth + 1)]));
		seen.delete(item);
		return output;
	}
	return visit(value, inherited, 0);
}

const REDACTION_PATTERNS = Object.freeze([
	/[a-z][a-z0-9+.-]*:\/\/\S+/gi,                                        // URLs
	/[a-z]:\\[^\s]*/gi,                                                    // Windows paths
	/(?:~|\.{1,2})?\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+\/?/g,           // POSIX paths
	/\b[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,        // JWTs
	/[^\s@]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,                               // emails
	/\b[A-Za-z0-9_-]{24,}\b/g,                                             // opaque tokens
]);

/**
 * Sanitize free text and strip anything that could carry identity or secrets:
 * URLs, filesystem paths, JWTs, email addresses, and long opaque tokens.
 * @param {unknown} value
 * @param {number} [maxLength=80]
 * @param {Set<string> | Array<string> | null} [secrets=null]
 * @returns {string | null}
 */
export function redactPublicText(value, maxLength = 80, secrets = null) {
	const text = sanitizeText(value, 1024, secrets);
	if (!text) return null;
	let out = text;
	for (const pattern of REDACTION_PATTERNS) {
		out = out.replace(pattern, "[redacted]");
	}
	out = out.replace(/(\[redacted\]\s*)+/g, "[redacted] ").replace(/\s+/g, " ").trim();
	if (out === "[redacted]") return "[redacted]";
	return out.slice(0, maxLength).trim() || null;
}

const EMAIL_SPLIT_RE = /([^\s@()<>[\]{}"',;:]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/;

/**
 * Like `redactPublicText`, for identity fields (account label, plan): an email
 * is masked to "s***@example.com" instead of erased, so accounts labelled by
 * address stay distinguishable. Everything else is redacted as free text.
 * @param {unknown} value
 * @param {number} [maxLength=80]
 * @param {Set<string> | Array<string> | null} [secrets=null]
 * @returns {string | null}
 */
export function redactIdentityText(value, maxLength = 80, secrets = null) {
	const text = sanitizeText(value, 1024, secrets);
	if (!text) return null;
	const out = text.split(EMAIL_SPLIT_RE)
		.map((part, index) => index % 2 === 1
			? (maskEmail(part) ?? "[redacted]")
			: (part.trim()
				? `${part.match(/^\s*/)[0]}${redactPublicText(part, 1024) ?? ""}${part.match(/\s*$/)[0]}`
				: part))
		.join("")
		.replace(/\s+/g, " ")
		.trim();
	return out.slice(0, maxLength).trim() || null;
}

/**
 * Collapse any error into a small set of browser-safe categories.
 * @param {unknown} error
 * @returns {string | null}
 */
export function safePublicError(error) {
	const message = typeof error === "string" ? error : "";
	if (!message) return null;
	if (message === "This Grok session lacks Code CLI access") return message;
	if (COLAB_SAFE_ERROR_SET.has(message)) return message;
	if (GOOGLE_AI_PLAN_SAFE_ERROR_SET.has(message)) return message;
	const rateLimit = message.match(/^Rate limited; retry in (\d+) seconds$/);
	if (rateLimit) return `Rate limited; retry in ${rateLimit[1]} seconds`;
	const stale = message.match(/^Rate limited; showing data from (\d+[hms](?: \d+m)?) ago(?:; (retrying in|server asks to wait) (\d+[hms](?: \d+m)?))?$/);
	if (stale) return `Rate limited; showing data from ${stale[1]} ago${stale[2] ? `; ${stale[2]} ${stale[3]}` : ""}`;
	const enrollment = message.match(/\bcq (codex|claude|grok|antigravity) (add|reauth)\b/);
	if (enrollment) return `Authentication required; run cq ${enrollment[1]} ${enrollment[2]}`;
	if (/timeout|timed out|abort/i.test(message)) return "Quota request timed out";
	if (/401|403|auth|token|login|session|credential/i.test(message)) return "Authentication required";
	if (/no accounts?|not found/i.test(message)) return "No accounts found";
	const http = message.match(/http\s+(\d{3})/i);
	if (http) return `Quota service returned HTTP ${http[1]}`;
	return "Quota data unavailable";
}

/**
 * Internal error text: keeps the message specific enough to act on, but strips
 * paths, tokens, URLs, and addresses so no snapshot ever carries them.
 * @param {unknown} error
 * @param {Set<string> | Array<string> | null} [secrets=null]
 * @returns {string | null}
 */
export function sanitizeErrorText(error, secrets = null) {
	if (error === null || error === undefined) return null;
	const message = typeof error === "string"
		? error
		: (error instanceof Error ? error.message : String(error));
	return redactPublicText(message, 200, secrets);
}

/**
 * @param {unknown} value
 * @returns {Date}
 */
function resolveDate(value) {
	if (value instanceof Date && !Number.isNaN(value.getTime())) return value;
	if (typeof value === "string" || typeof value === "number") {
		const parsed = new Date(value);
		if (!Number.isNaN(parsed.getTime())) return parsed;
	}
	return new Date();
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function isoOrNull(value) {
	if (value instanceof Date) {
		return Number.isNaN(value.getTime()) ? null : value.toISOString();
	}
	if (typeof value !== "string" || !value.trim()) return null;
	const parsed = new Date(value);
	return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

/**
 * Stable ISO timestamp from ISO text, epoch seconds/milliseconds, or a relative
 * number of seconds from `now`.
 * @param {unknown} value
 * @param {Date} now
 * @param {boolean} [relative=false]
 * @returns {string | null}
 */
function isoTimestamp(value, now, relative = false) {
	const numeric = numberValue(value);
	let date;
	if (numeric !== null) {
		date = relative
			? new Date(now.getTime() + numeric * 1000)
			: new Date(Math.abs(numeric) >= 1e12 ? numeric : numeric * 1000);
	} else if (typeof value === "string" && value.trim()) {
		date = new Date(value);
	} else {
		return null;
	}
	return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function slug(value) {
	const text = typeof value === "string" ? value : String(value ?? "");
	return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40)
		|| "limit";
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function humanize(value) {
	const text = sanitizeText(value, 60);
	if (!text) return "Additional limit";
	return text.replace(/[_-]+/g, " ").replace(/\b\w/g, letter => letter.toUpperCase());
}

// ─────────────────────────────────────────────────────────────────────────────
// Window normalization
// ─────────────────────────────────────────────────────────────────────────────

/**
 * @param {Record<string, unknown>} window
 * @param {Date} now
 * @param {{ claude?: boolean, defaultWindowSeconds?: number | null }} [options]
 * @returns {{ percentUsed: number, percentRemaining: number, resetsAt: string | null, windowSeconds: number | null } | null}
 */
export function normalizeWindowValues(window, now, options = {}) {
	const source = objectValue(window);
	if (!source) return null;
	const at = resolveDate(now);
	const percentFn = options.claude ? clampClaudePercent : clampPercent;
	let percentUsed = percentFn(
		source.used_percent ?? source.usedPercent ?? source.percent_used
			?? source.percentUsed ?? source.usagePercent ?? source.percent ?? source.utilization,
	);
	let percentRemaining = percentFn(
		source.remaining_percent ?? source.remainingPercent
			?? source.percent_remaining ?? source.percentRemaining,
	);
	if (percentUsed === null && percentRemaining !== null) percentUsed = 100 - percentRemaining;
	if (percentRemaining === null && percentUsed !== null) percentRemaining = 100 - percentUsed;
	if (percentUsed === null || percentRemaining === null) return null;

	const resetAbsolute = source.reset_at ?? source.resetAt ?? source.resets_at ?? source.resetsAt;
	const resetRelative = source.reset_after_seconds ?? source.resetAfterSeconds ?? source.resetInSec;
	const resetsAt = isoTimestamp(resetAbsolute, at) ?? isoTimestamp(resetRelative, at, true);
	const parsedWindowSeconds = numberValue(
		source.limit_window_seconds ?? source.limitWindowSeconds
			?? source.window_seconds ?? source.windowSeconds,
	);
	const windowSeconds = parsedWindowSeconds !== null && parsedWindowSeconds >= 0
		? parsedWindowSeconds
		: options.defaultWindowSeconds ?? null;
	return {
		percentUsed: clampPercent(percentUsed),
		percentRemaining: clampPercent(percentRemaining),
		resetsAt,
		windowSeconds,
	};
}

/**
 * @param {Array<object>} windows
 * @param {Set<string>} seen
 * @param {string} id
 * @param {string} label
 * @param {unknown} rawWindow
 * @param {Date} now
 * @param {{ claude?: boolean, defaultWindowSeconds?: number | null, detail?: unknown }} [options]
 */
function addWindow(windows, seen, id, label, rawWindow, now, options = {}) {
	if (!rawWindow || seen.has(id)) return;
	const values = normalizeWindowValues(rawWindow, now, options);
	if (!values) return;
	seen.add(id);
	const window = { id, label, ...values };
	const detail = redactPublicText(options.detail, 60);
	if (detail) window.detail = detail;
	windows.push(window);
}

/**
 * Preserve validated canonical Colab numeric detail without running the
 * opaque-token redactor across harmless high-precision decimals; all other
 * details go through `redactPublicText`.
 * @param {Record<string, unknown>} record
 * @param {string} id
 * @param {number | null} percentRemaining
 * @param {number | null} percentUsed
 * @param {string | null} resetsAt
 * @param {number | null} windowSeconds
 * @param {Set<string> | Array<string> | null} [secrets=null]
 * @returns {string | null}
 */
function coerceWindowDetail(record, id, percentRemaining, percentUsed, resetsAt, windowSeconds, secrets = null) {
	if (id === COLAB_WINDOW_ID
		&& percentRemaining === null
		&& percentUsed === null
		&& resetsAt === null
		&& windowSeconds === null
		&& typeof record.detail === "string"
		&& record.detail.length <= 60
		&& CANONICAL_CU_DETAIL_RE.test(record.detail)) {
		return record.detail;
	}
	return redactPublicText(record.detail, 60, secrets);
}

/**
 * Rebuild a window from an allowlist. Used on provider-supplied normalizer
 * output so injected adapters cannot smuggle extra fields into a snapshot.
 * @param {unknown} value
 * @param {number} index
 * @returns {object | null}
 */
function coerceWindow(value, index, secrets = null) {
	const record = objectValue(value);
	if (!record) return null;
	let percentRemaining = clampPercent(record.percentRemaining);
	let percentUsed = clampPercent(record.percentUsed);
	if (percentRemaining === null && percentUsed !== null) percentRemaining = 100 - percentUsed;
	if (percentUsed === null && percentRemaining !== null) percentUsed = 100 - percentRemaining;
	const windowSeconds = numberValue(record.windowSeconds);
	const id = slug(record.id ?? `limit-${index + 1}`);
	const resetsAt = isoOrNull(record.resetsAt);
	const normalizedSeconds = windowSeconds !== null && windowSeconds >= 0 ? windowSeconds : null;
	const window = {
		id,
		label: redactPublicText(record.label, 40, secrets) ?? "Limit",
		percentRemaining,
		percentUsed,
		resetsAt,
		windowSeconds: normalizedSeconds,
	};
	const detail = coerceWindowDetail(record, id, percentRemaining, percentUsed, resetsAt, normalizedSeconds, secrets);
	if (detail) window.detail = detail;
	return window;
}

/**
 * Strict canonical Google AI Plan model ID: lowercase model-shaped identifier
 * with at least one hyphen, at most one dot, no `..`, no token prefixes, and
 * no long bare hex/opaque runs.
 * @param {unknown} value
 * @returns {boolean}
 */
function isSafeGoogleAiPlanModelId(value) {
	if (typeof value !== "string") return false;
	if (!GOOGLE_AI_PLAN_MODEL_ID_RE.test(value)) return false;
	if (value.includes("..")) return false;
	if ((value.match(/\./g) ?? []).length > 1) return false;
	if (!value.includes("-")) return false;
	if (/[.-]$/.test(value)) return false;
	if (GOOGLE_AI_PLAN_MODEL_TOKEN_PREFIX_RE.test(value)) return false;
	if (/[0-9a-f]{16,}/.test(value) || /[a-z0-9]{20,}/.test(value)) return false;
	return true;
}

/**
 * Canonical model-share extra ID: `"model-" + slug(label)` capped to 40 chars,
 * with an optional `-<digits>` collision suffix that keeps the final ID <= 40.
 * @param {string} label
 * @param {number | null} [collision=null]
 * @returns {string}
 */
function googleAiPlanModelExtraId(label, collision = null) {
	const suffix = collision === null ? "" : `-${collision}`;
	const stem = `model-${slug(label)}`
		.slice(0, Math.max(1, MAX_GOOGLE_AI_PLAN_MODEL_EXTRA_ID_LENGTH - suffix.length))
		.replace(/-+$/, "");
	return `${stem}${suffix}`;
}

/**
 * Validated Google AI Plan model-share extras: strict model IDs, finite
 * percentages in `[0, 100]`, deduplicated, sorted, and bounded.
 * @param {Record<string, unknown>} usage
 * @returns {Array<{ id: string, label: string, value: string }>}
 */
function googleAiPlanModelExtras(usage) {
	const extras = [];
	const validModels = [];
	const seenModels = new Set();
	for (const rawModel of Array.isArray(usage.modelUsages) ? usage.modelUsages : []) {
		const model = objectValue(rawModel);
		if (!model) continue;
		const modelId = typeof model.modelId === "string" ? model.modelId.trim() : "";
		const usedPercentage = model.usedPercentage;
		if (!isSafeGoogleAiPlanModelId(modelId)) continue;
		if (typeof usedPercentage !== "number"
			|| !Number.isFinite(usedPercentage)
			|| usedPercentage < 0
			|| usedPercentage > 100) continue;
		if (seenModels.has(modelId)) continue;
		seenModels.add(modelId);
		validModels.push({ modelId, usedPercentage });
	}
	validModels.sort((left, right) => right.usedPercentage - left.usedPercentage
		|| left.modelId.localeCompare(right.modelId));
	const seenExtraIds = new Set();
	for (const { modelId, usedPercentage } of validModels.slice(0, MAX_GOOGLE_AI_PLAN_MODEL_USAGES)) {
		const rounded = Number(usedPercentage.toFixed(6));
		const display = String(Object.is(rounded, -0) ? 0 : rounded);
		const value = `${display}%`;
		if (!GOOGLE_AI_PLAN_MODEL_SHARE_VALUE_RE.test(value)) continue;
		let id = googleAiPlanModelExtraId(modelId);
		let suffix = 2;
		while (seenExtraIds.has(id)) id = googleAiPlanModelExtraId(modelId, suffix++);
		seenExtraIds.add(id);
		extras.push({ id, label: modelId, value });
	}
	return extras;
}

/**
 * Validate the narrow canonical shape of a Google AI Plan model-share extra so
 * realistic model IDs (which may exceed the generic 24-character opaque-token
 * threshold) survive public/display projection without loosening redaction for
 * other providers' extras.
 * @param {string | null} providerId
 * @param {string | null} id
 * @param {unknown} label
 * @param {unknown} value
 * @returns {boolean}
 */
function isSafeGoogleAiPlanModelExtra(providerId, id, label, value) {
	if (providerId !== null && providerId !== "antigravity") return false;
	if (typeof id !== "string" || id.length > MAX_GOOGLE_AI_PLAN_MODEL_EXTRA_ID_LENGTH) return false;
	if (typeof label !== "string" || !isSafeGoogleAiPlanModelId(label)) return false;
	if (typeof value !== "string" || !GOOGLE_AI_PLAN_MODEL_SHARE_VALUE_RE.test(value)) return false;
	const full = `model-${slug(label)}`;
	const noSuffix = full.slice(0, MAX_GOOGLE_AI_PLAN_MODEL_EXTRA_ID_LENGTH).replace(/-+$/, "");
	if (id === noSuffix) return true;
	const match = /^(.*)-(\d+)$/.exec(id);
	if (!match) return false;
	const suffix = `-${match[2]}`;
	if (suffix.length >= MAX_GOOGLE_AI_PLAN_MODEL_EXTRA_ID_LENGTH) return false;
	const expectedStem = full
		.slice(0, MAX_GOOGLE_AI_PLAN_MODEL_EXTRA_ID_LENGTH - suffix.length)
		.replace(/-+$/, "");
	return match[1] === expectedStem;
}

/**
 * @param {unknown} value
 * @param {number} index
 * @param {Set<string> | Array<string> | null} [secrets=null]
 * @param {string | null} [providerId=null]
 * @returns {{ id: string, label: string, value: string } | null}
 */
function coerceExtra(value, index, secrets = null, providerId = null) {
	const record = objectValue(value);
	if (!record) return null;
	const explicitId = record.id !== undefined && record.id !== null ? slug(record.id) : null;
	const safeModelLabel = typeof record.label === "string" ? sanitizeText(record.label, 40, secrets) : null;
	const safeModelValue = typeof record.value === "string" ? sanitizeText(record.value, 60, secrets) : null;
	const modelExtra = isSafeGoogleAiPlanModelExtra(providerId, explicitId, record.label, record.value)
		&& safeModelLabel === record.label
		&& safeModelValue === record.value;
	if ((providerId === null || providerId === "antigravity") && explicitId?.startsWith("model-") && !modelExtra) return null;
	const label = modelExtra ? safeModelLabel : redactPublicText(record.label, 40, secrets);
	const rawText = typeof record.value === "number" ? String(record.value) : record.value;
	const text = modelExtra ? safeModelValue : redactPublicText(rawText, 60, secrets);
	if (!label || !text) return null;
	const reset = projectLimitReset(record.reset);
	return { id: explicitId ?? slug(label ?? `extra-${index + 1}`), label, value: text, ...(reset ? { reset } : {}) };
}

// ─────────────────────────────────────────────────────────────────────────────
// Account snapshot construction
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Resolve the pair (status, error) for a finished account.
 *
 * A low window is still `ok`: severity is a rendering concern computed from
 * `percentRemaining`, not a status. A soft failure that still produced windows
 * also stays `ok` and keeps its message, so a partially degraded account is
 * not reported as a dead one. A fetch that produced no parseable window is an
 * error with a safe, generic message — there is nothing to show.
 * @param {{ error?: string | null, hardError?: boolean, windows?: Array<object> }} input
 * @returns {{ status: "ok" | "error", error: string | null }}
 */
function resolveAccountState(input) {
	const windows = Array.isArray(input.windows) ? input.windows : [];
	const error = input.error ?? null;
	if (input.hardError === true) return { status: "error", error: error ?? NO_DATA_ERROR };
	if (windows.length === 0) return { status: "error", error: error ?? NO_DATA_ERROR };
	return { status: "ok", error };
}

/**
 * @param {{
 *   label?: unknown, index?: number, email?: unknown, plan?: unknown,
 *   error?: string | null, hardError?: boolean,
 *   windows?: Array<object>, extras?: Array<object>,
 *   secrets?: unknown, staleAt?: unknown, providerId?: string | null,
 * }} input
 * @param {Set<string> | Array<string> | null} [secrets=null]
 * @returns {object}
 */
function buildAccountSnapshot(input, secrets = null) {
	const allSecrets = collectKnownSecrets(input?.secrets, secrets);
	const providerId = typeof input?.providerId === "string" ? input.providerId : null;
	const rawWindows = Array.isArray(input.windows) ? input.windows : [];
	const windows = rawWindows.map((w, i) => coerceWindow(w, i, allSecrets)).filter(Boolean);
	const extras = (Array.isArray(input.extras) ? input.extras : [])
		.map((e, i) => coerceExtra(e, i, allSecrets, providerId))
		.filter(Boolean);
	const { status, error } = resolveAccountState({
		error: input.error ?? null,
		hardError: input.hardError === true,
		windows,
	});
	const staleAt = status === "ok" ? isoOrNull(input.staleAt) : null;
	return {
		label: redactIdentityText(input.label, 60, allSecrets)
			?? (typeof input.index === "number" ? `Account ${input.index + 1}` : "Account"),
		// Internal snapshots keep the full address for terminal rendering.
		email: sanitizeText(input.email, 254),
		plan: redactIdentityText(input.plan, 40, allSecrets),
		status,
		error: scrubSecrets(error, allSecrets),
		windows,
		extras,
		...(staleAt ? { staleAt } : {}),
	};
}

/**
 * Rebuild an account snapshot from an allowlist. Applied to every provider
 * `normalize()` result so adapters cannot leak credentials, IDs, or paths.
 *
 * `allowLoading` is set only when re-coercing snapshots this module already
 * built. A provider's `normalize()` has finished by definition, so a
 * "loading" status coming from one is discarded rather than pinning an
 * account in the skeleton state forever.
 * @param {unknown} value
 * @param {{ account?: unknown, index?: number, allowLoading?: boolean, secrets?: unknown, providerId?: string }} [options]
 * @returns {object}
 */
export function coerceAccountSnapshot(value, options = {}) {
	const fallback = objectValue(options.account) ?? {};
	const providerId = typeof options.providerId === "string"
		? options.providerId
		: (typeof fallback.provider === "string" ? fallback.provider : null);
	const accountSecrets = collectKnownSecrets(value, options.account, options.secrets);
	const record = objectValue(scrubContext(value, accountSecrets)) ?? {};
	const windows = (Array.isArray(record.windows) ? record.windows : [])
		.map((w, i) => coerceWindow(w, i, accountSecrets))
		.filter(Boolean);
	const extras = (Array.isArray(record.extras) ? record.extras : [])
		.map((e, i) => coerceExtra(e, i, accountSecrets, providerId))
		.filter(Boolean);
	const rawError = sanitizeErrorText(record.error, accountSecrets);
	const provided = typeof record.status === "string" && ACCOUNT_STATUSES.includes(record.status)
		? record.status
		: null;
	if (options.allowLoading === true && provided === "loading") {
		return {
			label: redactIdentityText(record.label ?? fallback.label, 60, accountSecrets)
				?? (typeof options.index === "number" ? `Account ${options.index + 1}` : "Account"),
			email: sanitizeText(record.email ?? fallback.email, 254),
			plan: redactIdentityText(record.plan, 40, accountSecrets),
			status: "loading",
			error: rawError,
			windows,
			extras,
		};
	}
	// A normalizer may report a soft failure alongside usable windows (Claude
	// does this for partial data); that stays `ok` and keeps its message. Only
	// an explicit "error" status forces the account to error on its own.
	const { status, error } = resolveAccountState({
		error: rawError,
		hardError: provided === "error",
		windows,
	});
	const staleAt = status === "ok" ? isoOrNull(record.staleAt) : null;
	return {
		label: redactIdentityText(record.label ?? fallback.label, 60, accountSecrets)
			?? (typeof options.index === "number" ? `Account ${options.index + 1}` : "Account"),
		email: sanitizeText(record.email ?? fallback.email, 254),
		plan: redactIdentityText(record.plan, 40, accountSecrets),
		status,
		error,
		windows,
		extras,
		...(staleAt ? { staleAt } : {}),
	};
}

/**
 * Skeleton card shown before an account's quota resolves.
 * @param {unknown} account
 * @param {{ index?: number, account?: unknown, secrets?: unknown }} [options]
 * @returns {object}
 */
export function createLoadingAccountSnapshot(account, options = {}) {
	const record = objectValue(account) ?? {};
	const secrets = collectKnownSecrets(account, options.account, options.secrets);
	return {
		label: redactIdentityText(record.label, 60, secrets)
			?? (typeof options.index === "number" ? `Account ${options.index + 1}` : "Account"),
		email: sanitizeText(record.email, 254),
		plan: null,
		status: "loading",
		error: null,
		windows: [],
		extras: [],
	};
}

/**
 * @param {unknown} account
 * @param {unknown} error
 * @param {{ index?: number, account?: unknown, secrets?: unknown }} [options]
 * @returns {object}
 */
export function createErrorAccountSnapshot(account, error, options = {}) {
	const record = objectValue(account) ?? {};
	const secrets = collectKnownSecrets(account, options.account, options.secrets);
	return {
		label: redactIdentityText(record.label, 60, secrets)
			?? (typeof options.index === "number" ? `Account ${options.index + 1}` : "Account"),
		email: sanitizeText(record.email, 254),
		plan: null,
		status: "error",
		error: sanitizeErrorText(error, secrets) ?? NO_DATA_ERROR,
		windows: [],
		extras: [],
	};
}

/**
 * @param {unknown} account
 * @param {unknown} result
 * @returns {Record<string, unknown>}
 */
function mergeEntry(account, result) {
	return scrubContext({ ...(objectValue(account) ?? {}), ...(objectValue(result) ?? {}) },
		collectKnownSecrets(account, result));
}

/**
 * Soft notice and data time of a last-known (rate-limited) fallback result.
 * The notice is shown like a partial failure: the account stays `ok`.
 * @param {Record<string, unknown>} entry
 * @returns {{ notice: string | null, staleAt: string | null }}
 */
function staleFallback(entry) {
	return { notice: sanitizeErrorText(entry.notice), staleAt: isoOrNull(entry.staleAt) };
}

/**
 * Format a finite nonnegative number as a canonical base-10 decimal string
 * without scientific notation, leading zeros, or trailing fractional zeros.
 * Rejects non-numbers, negatives, NaN, Infinity, and values whose canonical
 * decimal form exceeds the 57-char budget for `"<decimal> CU"`.
 * @param {unknown} value
 * @returns {string | null}
 */
export function formatCanonicalDecimal(value) {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
	if (value === 0) return "0";
	const raw = String(value);
	let decimal = raw;
	if (/[eE]/.test(raw)) {
		const [mantissa, expPart] = raw.toLowerCase().split("e");
		const exp = Number(expPart);
		if (!Number.isInteger(exp)) return null;
		const [intPart, fracPart = ""] = mantissa.split(".");
		const digits = `${intPart}${fracPart}`;
		const point = intPart.length + exp;
		if (point <= 0) {
			if (2 + -point + digits.length > 57) return null;
			decimal = `0.${"0".repeat(-point)}${digits}`;
		} else if (point >= digits.length) {
			if (point > 57) return null;
			decimal = `${digits}${"0".repeat(point - digits.length)}`;
		} else {
			decimal = `${digits.slice(0, point)}.${digits.slice(point)}`;
		}
	}
	if (decimal.includes(".")) {
		decimal = decimal.replace(/\.?0+$/, "");
	}
	return decimal.length <= 57 && /^(?:0|[1-9]\d*)(?:\.\d*[1-9])?$/.test(decimal) ? decimal : null;
}

/**
 * Narrow explicit allowance for Colab's reserved canonical absolute-balance
 * window (`compute-units`), without broadening other null-percent windows.
 * @param {unknown} window
 * @returns {boolean}
 */
export function isCanonicalComputeUnitsWindow(window) {
	const record = objectValue(window);
	return Boolean(record)
		&& record.id === COLAB_WINDOW_ID
		&& record.label === COLAB_WINDOW_LABEL
		&& record.percentRemaining === null
		&& record.percentUsed === null
		&& record.resetsAt === null
		&& record.windowSeconds === null
		&& typeof record.detail === "string"
		&& CANONICAL_CU_DETAIL_RE.test(record.detail);
}

/**
 * The allowlisted view of a successful account snapshot that may be persisted
 * as its last good reading: coerced windows, extras (minus the per-source
 * marker), and plan. Labels, emails, ids, tokens, and raw payloads are never
 * included. Null unless the snapshot is `ok` with at least one window.
 * @param {unknown} snapshot - a normalizer result
 * @param {string | null} [providerId=null]
 * @returns {{ windows: object[], extras: object[], plan?: string } | null}
 */
export function cachedSnapshotData(snapshot, providerId = null) {
	const record = objectValue(snapshot);
	if (!record || record.status !== "ok") return null;
	const windows = (Array.isArray(record.windows) ? record.windows : [])
		.map((window, index) => coerceWindow(window, index))
		.filter(window => window && (window.percentRemaining !== null || isCanonicalComputeUnitsWindow(window)));
	if (windows.length === 0) return null;
	const extras = (Array.isArray(record.extras) ? record.extras : [])
		.filter(extra => objectValue(extra)?.id !== "source")
		.map((extra, index) => coerceExtra(extra, index, null, providerId))
		.filter(Boolean);
	const plan = redactIdentityText(record.plan, 40);
	return { windows, extras, ...(plan ? { plan } : {}) };
}

/**
 * @param {unknown} result
 * @returns {boolean}
 */
function isCachedResult(result) {
	return Boolean(objectValue(objectValue(result)?.cached));
}

export const RESET_SINCE_READING = "Reset since last reading";
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T/;

/**
 * A replayed window whose reset time has passed no longer has a known level:
 * its percentages become null, its reset time null (the next one is unknown),
 * and it says why. Other windows are returned unchanged.
 * @param {unknown} value
 * @param {number} now
 */
function replayWindow(value, now) {
	const window = objectValue(value);
	const resetsAt = Date.parse(window?.resetsAt ?? "");
	if (!window || !Number.isFinite(resetsAt) || resetsAt > now) return value;
	return { ...window, percentRemaining: null, percentUsed: null, resetsAt: null, detail: RESET_SINCE_READING };
}

/**
 * Replayed Claude reset grants are recounted against now: groups that expired
 * since the reading are dropped, a start that has passed is cleared, and the
 * "Limit resets" total is recomputed (and dropped at zero).
 * @param {unknown} extras
 * @param {number} now
 * @returns {unknown[]}
 */
function replayLimitResets(extras, now) {
	const list = Array.isArray(extras) ? extras : [];
	if (!list.some(extra => objectValue(objectValue(extra)?.reset))) return list;
	const live = list.flatMap(value => {
		const extra = objectValue(value);
		const reset = objectValue(extra?.reset);
		if (!reset) return [value];
		if (Date.parse(reset.expiresAt ?? "") <= now) return [];
		if (!(Date.parse(reset.startsAt ?? "") <= now)) return [value];
		const { startsAt: _started, ...active } = reset;
		return [{ ...extra, reset: active }];
	});
	const total = live.reduce((sum, extra) => sum + (objectValue(extra?.reset)?.count ?? 0), 0);
	return live.flatMap(extra => (objectValue(extra)?.id !== "limit-resets" ? [extra]
		: total > 0 ? [{ ...extra, value: String(total) }] : []));
}

/**
 * A replayed Codex banked-reset reading whose next expiry has passed no longer
 * has a known count: both the expiry and the count are dropped.
 * @param {unknown[]} extras
 * @param {number} now
 * @returns {unknown[]}
 */
function replayBankedResets(extras, now) {
	const expiry = extras.find(extra => objectValue(extra)?.id === "banked-expires");
	const at = typeof expiry?.value === "string" && ISO_INSTANT.test(expiry.value) ? Date.parse(expiry.value) : NaN;
	if (!(at <= now)) return extras;
	return extras.filter(extra => !["banked-expires", "banked-resets"].includes(objectValue(extra)?.id));
}

/**
 * Account snapshot for a last-known reading served while rate limited
 * (`{ cached, notice, staleAt, rateLimitError }` from the shared fetch path).
 * Identity comes from the current account, never from the cache. A reading
 * with no usable window reports the rate-limit error instead of a notice.
 * The reading is replayed against `now`: windows that reset since then lose
 * their percentages (see `replayWindow`) and expired reset grants are dropped.
 * Such windows still count, so the account stays `ok` with its notice.
 * The older `(account, result, options)` form is still accepted (now = current time).
 * @param {unknown} account
 * @param {unknown} result
 * @param {Date | string | number | { index?: number }} [now]
 * @param {{ index?: number, providerId?: string }} [options]
 * @returns {object}
 */
export function normalizeCachedAccount(account, result, now = new Date(), options = undefined) {
	if (options === undefined && objectValue(now) && !(now instanceof Date)) {
		options = now;
		now = new Date();
	}
	options ??= {};
	const base = objectValue(account) ?? {};
	const providerId = typeof options.providerId === "string"
		? options.providerId
		: (typeof base.provider === "string" ? base.provider : null);
	const record = objectValue(result) ?? {};
	const cached = objectValue(record.cached) ?? {};
	const at = resolveDate(now).getTime();
	const common = {
		label: base.label,
		index: options.index,
		email: record.email ?? base.email,
		secrets: account,
		providerId,
	};
	const windows = Array.isArray(cached.windows) ? cached.windows : [];
	let replayedWindows = windows.map(window => replayWindow(window, at));
	const monthlyReset = replayedWindows.some(window => {
		const item = objectValue(window);
		return (item?.id === "monthly" || item?.id === "ai-plan-monthly")
			&& item?.detail === RESET_SINCE_READING;
	});
	const rawExtras = Array.isArray(cached.extras) ? cached.extras : [];
	let replayedExtras = monthlyReset
		? rawExtras.filter(extra => !String(objectValue(extra)?.id ?? "").startsWith("model-"))
		: rawExtras;
	// A combined Antigravity reading must not renew the 24h lifetime of embedded
	// Google AI Plan data when the outer snapshot itself is replayed.
	if (replayedWindows.some(window => objectValue(window)?.id === "ai-plan-monthly")) {
		const observedExtra = rawExtras.find(extra => objectValue(extra)?.id === "ai-plan-observed-at");
		const observedValue = objectValue(observedExtra)?.value;
		const observedMs = typeof observedValue === "string" && observedValue.trim()
			? Date.parse(observedValue)
			: typeof observedValue === "number" && Number.isFinite(observedValue)
				? (Math.abs(observedValue) < 1e12 ? observedValue * 1000 : observedValue)
				: NaN;
		if (!Number.isFinite(observedMs) || at - observedMs > MAX_AI_PLAN_CACHE_AGE_MS) {
			replayedWindows = replayedWindows.filter(window => objectValue(window)?.id !== "ai-plan-monthly");
			replayedExtras = replayedExtras.filter(extra => {
				const id = String(objectValue(extra)?.id ?? "");
				return !id.startsWith("model-") && id !== "ai-plan-observed-at" && id !== "ai-plan-status";
			});
		}
	}
	const snapshot = buildAccountSnapshot({
		...common,
		plan: cached.plan,
		error: sanitizeErrorText(record.notice),
		windows: replayedWindows,
		extras: replayBankedResets(replayLimitResets(replayedExtras, at), at),
		staleAt: record.staleAt,
	});
	if (snapshot.status === "ok") return snapshot;
	return buildAccountSnapshot({
		...common,
		error: sanitizeErrorText(record.rateLimitError) ?? NO_DATA_ERROR,
		hardError: true,
	});
}

// ─────────────────────────────────────────────────────────────────────────────
// Per-provider normalizers (adapted from the v1 projection)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * @param {Record<string, unknown>} usage
 * @param {Date} now
 * @returns {{ availableCount: number, nextExpiresAt: string | null } | null}
 */
function normalizeBankedResets(usage, now) {
	const raw = objectValue(usage.rate_limit_reset_credits ?? usage.rateLimitResetCredits);
	if (!raw) return null;
	const credits = Array.isArray(raw.credits) ? raw.credits : [];
	const expirations = credits
		.map(credit => {
			const item = objectValue(credit);
			return item ? isoTimestamp(item.expires_at ?? item.expiresAt, now) : null;
		})
		.filter(Boolean)
		.sort();
	const count = numberValue(raw.available_count ?? raw.availableCount);
	return {
		availableCount: Math.max(0, Math.floor(count ?? expirations.length)),
		nextExpiresAt: expirations[0] ?? null,
	};
}

/**
 * Display value for the Codex purchased-credit balance, or null when the
 * account has no credits.
 * @param {Record<string, unknown>} usage
 * @returns {string | null}
 */
function normalizeCodexCredits(usage) {
	const raw = objectValue(usage.credits);
	if (!raw) return null;
	if (raw.unlimited === true) return "Unlimited";
	if ((raw.has_credits ?? raw.hasCredits) === false) return null;
	const balance = numberValue(raw.balance);
	if (balance === null) return null;
	return Math.max(0, Math.floor(balance)).toLocaleString("en-US");
}

/**
 * @param {unknown} account
 * @param {unknown} result
 * @param {Date | string | number} [now]
 * @param {{ index?: number }} [options]
 * @returns {object}
 */
export function normalizeCodexAccount(account, result, now = new Date(), options = {}) {
	if (isCachedResult(result)) return normalizeCachedAccount(account, result, now, options);
	const entry = mergeEntry(account, result);
	const stale = staleFallback(entry);
	// Relative resets (`reset_after_seconds`) in a last-known reading count
	// from when it was read, not from now.
	const at = resolveDate(stale.staleAt ?? now);
	const rawUsage = objectValue(entry.usage);
	const usage = objectValue(rawUsage?.usage) ?? rawUsage ?? {};
	const rateLimit = objectValue(usage.rate_limit ?? usage.rateLimit) ?? {};
	const primary = objectValue(rateLimit.primary_window ?? rateLimit.primaryWindow
		?? usage.primary ?? usage.session ?? usage.fiveHour);
	const secondary = objectValue(rateLimit.secondary_window ?? rateLimit.secondaryWindow
		?? usage.secondary ?? usage.weekly ?? usage.week);
	const windows = [];
	const seen = new Set();
	const primarySeconds = numberValue(primary?.limit_window_seconds ?? primary?.limitWindowSeconds);
	const primaryIsWeekly = primarySeconds !== null && primarySeconds >= 6 * 24 * 60 * 60;
	addWindow(
		windows,
		seen,
		primaryIsWeekly ? "weekly" : "session",
		primaryIsWeekly ? "Weekly" : "Session",
		primary,
		at,
	);
	addWindow(windows, seen, "weekly", "Weekly", secondary, at);

	const additional = Array.isArray(usage.additional_rate_limits)
		? usage.additional_rate_limits
		: Array.isArray(usage.additionalRateLimits) ? usage.additionalRateLimits : [];
	additional.forEach((rawAdditional, additionalIndex) => {
		const item = objectValue(rawAdditional);
		if (!item) return;
		const name = humanize(item.limit_name ?? item.limitName ?? item.name ?? `Additional ${additionalIndex + 1}`);
		const key = slug(name);
		const nested = objectValue(item.rate_limit ?? item.rateLimit) ?? item;
		addWindow(
			windows,
			seen,
			`additional-${key}-primary`,
			name,
			objectValue(nested.primary_window ?? nested.primaryWindow ?? nested.window ?? nested),
			at,
		);
		addWindow(
			windows,
			seen,
			`additional-${key}-secondary`,
			`${name} weekly`,
			objectValue(nested.secondary_window ?? nested.secondaryWindow),
			at,
		);
	});

	const hardError = sanitizeErrorText(entry.error ?? rawUsage?.error);
	const extras = [];
	const credits = normalizeCodexCredits(usage);
	if (credits) extras.push({ id: "credits", label: "Credits", value: credits });
	const banked = normalizeBankedResets(usage, at);
	if (banked) {
		extras.push({ id: "banked-resets", label: "Banked resets", value: String(banked.availableCount) });
		if (banked.nextExpiresAt) {
			extras.push({ id: "banked-expires", label: "Next banked expiry", value: banked.nextExpiresAt });
		}
	}

	return buildAccountSnapshot({
		label: entry.label,
		index: options.index,
		email: entry.email,
		plan: formatCodexPlanLabel(
			entry.planType ?? entry.plan_type ?? usage.plan_type ?? usage.planType,
			{ planOverride: entry.planOverride ?? entry.plan_override },
		),
		error: hardError ?? stale.notice,
		hardError: Boolean(hardError),
		windows,
		extras,
		staleAt: stale.staleAt,
	});
}

/**
 * @param {Record<string, unknown>} scope
 * @returns {string | null}
 */
function claudeScopeName(scope) {
	const model = scope.model;
	if (typeof model === "string") return sanitizeText(model);
	const modelObject = objectValue(model);
	const modelName = modelObject?.display_name ?? modelObject?.displayName ?? modelObject?.name;
	if (modelName) return sanitizeText(modelName);
	const surface = scope.surface;
	if (typeof surface === "string") return sanitizeText(surface);
	const surfaceObject = objectValue(surface);
	return sanitizeText(surfaceObject?.display_name ?? surfaceObject?.displayName ?? surfaceObject?.name);
}

/**
 * @param {unknown} account
 * @param {unknown} result
 * @param {Date | string | number} [now]
 * @param {{ index?: number }} [options]
 * @returns {object}
 */
export function normalizeClaudeAccount(account, result, now = new Date(), options = {}) {
	if (isCachedResult(result)) return normalizeCachedAccount(account, result, now, options);
	const entry = mergeEntry(account, result);
	const current = resolveDate(now);
	// Window resets in a replayed reading count from when it was read.
	const at = resolveDate(isoOrNull(entry.staleAt) ?? current);
	const usage = claudeUsageRoot(entry.usage) ?? {};
	const windows = [];
	const seen = new Set();
	const legacy = [
		["session", "Session", usage.five_hour ?? usage.fiveHour, 5 * 60 * 60],
		["weekly", "Weekly", usage.seven_day ?? usage.sevenDay, 7 * 24 * 60 * 60],
		["opus-weekly", "Opus weekly", usage.seven_day_opus ?? usage.sevenDayOpus, 7 * 24 * 60 * 60],
		["sonnet-weekly", "Sonnet weekly", usage.seven_day_sonnet ?? usage.sevenDaySonnet, 7 * 24 * 60 * 60],
	];
	for (const [id, label, rawWindow, seconds] of legacy) {
		addWindow(windows, seen, id, label, objectValue(rawWindow), at, {
			claude: true,
			defaultWindowSeconds: seconds,
		});
	}

	const limits = Array.isArray(usage.limits) ? usage.limits : [];
	limits.forEach((rawLimit, limitIndex) => {
		const limit = objectValue(rawLimit);
		if (!limit) return;
		const kind = String(limit.kind ?? "");
		const group = String(limit.group ?? "");
		const scopedName = claudeScopeName(objectValue(limit.scope) ?? {});
		let id;
		let label;
		let defaultWindowSeconds = null;
		if (scopedName) {
			id = `${slug(scopedName)}-${group === "weekly" || kind.startsWith("weekly") ? "weekly" : "limit"}`;
			label = `${humanize(scopedName)}${id.endsWith("weekly") ? " weekly" : ""}`;
			if (id.endsWith("weekly")) defaultWindowSeconds = 7 * 24 * 60 * 60;
		} else if (group === "session" || kind === "session") {
			id = "session";
			label = "Session";
			defaultWindowSeconds = 5 * 60 * 60;
		} else if (kind === "weekly_all" || group === "weekly") {
			id = "weekly";
			label = "Weekly";
			defaultWindowSeconds = 7 * 24 * 60 * 60;
		} else {
			id = `limit-${limitIndex + 1}`;
			label = humanize(kind || group || `Limit ${limitIndex + 1}`);
		}
		addWindow(windows, seen, id, label, limit, at, { claude: true, defaultWindowSeconds });
	});

	const accountObject = objectValue(entry.account) ?? {};
	const nestedAccount = objectValue(accountObject.account) ?? {};
	const entryError = sanitizeErrorText(entry.error);
	const partial = objectValue(entry.errors);
	const failed = entry.success === false || Boolean(entryError);
	// A partial failure is soft: if any window survived, the account is still
	// `ok` and carries this message alongside its data.
	// A stale reading (rate limited, last good data shown) is also soft.
	const error = entryError ?? sanitizeErrorText(entry.notice)
		?? (partial ? "Some quota data is unavailable" : null);

	return buildAccountSnapshot({
		label: entry.label,
		index: options.index,
		email: accountObject.email ?? accountObject.email_address ?? nestedAccount.email ?? entry.email,
		plan: formatClaudePlanLabel(
			entry.subscriptionType ?? accountObject.plan ?? accountObject.plan_type ?? accountObject.planType,
			entry.rateLimitTier ?? accountObject.rateLimitTier ?? accountObject.rate_limit_tier,
			{ planOverride: entry.planOverride ?? entry.plan_override ?? accountObject.planOverride },
		),
		error,
		hardError: failed,
		windows,
		// Last-known resets carried for a reading without a reset status are
		// recounted against now, like a replayed reading.
		extras: [...claudeLimitResetExtras(entry.usage, current), ...replayLimitResets(entry.carriedExtras, current.getTime())],
		staleAt: entry.staleAt,
	});
}

/**
 * @param {unknown} account
 * @param {unknown} result
 * @param {Date | string | number} [now]
 * @param {{ index?: number }} [options]
 * @returns {object}
 */
export function normalizeGrokAccount(account, result, now = new Date(), options = {}) {
	if (isCachedResult(result)) return normalizeCachedAccount(account, result, now, options);
	const entry = mergeEntry(account, result);
	const at = resolveDate(now);
	const usage = objectValue(entry.usage) ?? {};
	const period = objectValue(usage.period) ?? {};
	const startAt = isoTimestamp(period.start, at);
	const resetsAt = isoTimestamp(period.end, at);
	const periodSeconds = startAt && resetsAt
		? Math.max(0, (Date.parse(resetsAt) - Date.parse(startAt)) / 1000)
		: null;
	const windows = [];
	const seen = new Set(["credits"]);
	const mainPercent = clampPercent(usage.creditUsagePercent ?? usage.credit_usage_percent);
	if (mainPercent !== null) {
		windows.push({
			id: "credits",
			label: "Credits",
			percentUsed: mainPercent,
			percentRemaining: 100 - mainPercent,
			resetsAt,
			windowSeconds: periodSeconds,
		});
	}
	const products = Array.isArray(usage.products) ? usage.products : [];
	products.forEach((rawProduct, productIndex) => {
		const product = objectValue(rawProduct);
		if (!product) return;
		const percent = clampPercent(product.usagePercent ?? product.usage_percent);
		if (percent === null) return;
		const label = humanize(product.product ?? `Product ${productIndex + 1}`);
		let id = `product-${slug(label)}`;
		if (seen.has(id)) id = `${id}-${productIndex + 1}`;
		seen.add(id);
		windows.push({
			id,
			label,
			percentUsed: percent,
			percentRemaining: 100 - percent,
			resetsAt,
			windowSeconds: periodSeconds,
		});
	});

	const error = sanitizeErrorText(entry.error);
	const stale = staleFallback(entry);
	return buildAccountSnapshot({
		label: entry.label,
		index: options.index,
		email: entry.email,
		plan: formatGrokPlanLabel(entry.tier, {
			plan: entry.plan,
			planType: entry.planType,
			planOverride: entry.planOverride ?? entry.plan_override,
		}),
		error: error ?? stale.notice,
		hardError: Boolean(error),
		windows,
		staleAt: stale.staleAt,
	});
}

/**
 * @param {unknown} account
 * @param {unknown} result
 * @param {Date | string | number} [now]
 * @param {{ index?: number }} [options]
 * @returns {object}
 */
export function normalizeAntigravityAccount(account, result, now = new Date(), options = {}) {
	if (isCachedResult(result)) {
		return normalizeCachedAccount(account, result, now, { ...options, providerId: "antigravity" });
	}
	const entry = mergeEntry(account, result);
	const at = resolveDate(now);
	const usage = objectValue(entry.usage) ?? {};
	const groups = Array.isArray(usage.groups) ? usage.groups : [];
	const windows = [];
	const seen = new Set();
	for (const rawGroup of groups) {
		const group = objectValue(rawGroup);
		if (!group) continue;
		const groupName = sanitizeText(group.displayName ?? group.id) ?? "Models";
		const buckets = Array.isArray(group.buckets) ? group.buckets : [];
		for (const rawBucket of buckets) {
			const bucket = objectValue(rawBucket);
			if (!bucket) continue;
			const remaining = clampPercent(
				typeof bucket.percentRemaining === "number"
					? bucket.percentRemaining
					: typeof bucket.remainingFraction === "number"
						? bucket.remainingFraction * 100
						: null,
			);
			if (remaining === null) continue;
			const windowName = sanitizeText(bucket.window) === "5h"
				? "5h"
				: sanitizeText(bucket.window) === "weekly"
					? "Weekly"
					: sanitizeText(bucket.displayName) ?? "Limit";
			const label = groupName === "Gemini Models" || slug(groupName) === "gemini"
				? windowName
				: `${humanize(groupName)} ${windowName}`.trim();
			let id = slug(`${group.id ?? groupName}-${bucket.bucketId ?? windowName}`);
			if (seen.has(id)) id = `${id}-${windows.length + 1}`;
			seen.add(id);
			windows.push({
				id,
				label,
				percentUsed: 100 - remaining,
				percentRemaining: remaining,
				resetsAt: isoTimestamp(bucket.resetTime ?? bucket.reset_time, at),
				windowSeconds: bucket.window === "5h" ? 5 * 60 * 60
					: bucket.window === "weekly" ? 7 * 24 * 60 * 60
						: null,
			});
		}
	}
	const extras = [];
	const aiPlan = objectValue(usage.aiPlan);
	if (aiPlan) {
		if (isCachedResult(aiPlan)) {
			const replayed = normalizeCachedAccount(account, aiPlan, at, { providerId: "antigravity" });
			const observedExtra = replayed.extras.find(extra => extra.id === "observed-at");
			const observedAt = isoTimestamp(observedExtra?.value, at) ?? isoTimestamp(aiPlan.staleAt, at);
			const observedMs = observedAt ? Date.parse(observedAt) : NaN;
			if (!Number.isFinite(observedMs) || at.getTime() - observedMs > MAX_AI_PLAN_CACHE_AGE_MS) {
				extras.push({ id: "ai-plan-status", label: "AI Plan Monthly", value: "Unavailable" });
			} else {
				const aiWindow = replayed.windows.find(window => window.id === "monthly") ?? replayed.windows[0];
				if (aiWindow && !seen.has("ai-plan-monthly")) {
					seen.add("ai-plan-monthly");
					windows.push({ ...aiWindow, id: "ai-plan-monthly", label: "AI Plan Monthly" });
				}
				for (const extra of replayed.extras) {
					if (extra.id === "observed-at") continue;
					extras.push(extra);
				}
				extras.push({ id: "ai-plan-observed-at", label: "AI Plan observed", value: observedAt });
				extras.push({ id: "ai-plan-status", label: "AI Plan Monthly", value: "Cached after rate limit" });
			}
		} else {
			const aiUsage = objectValue(aiPlan.usage);
			const rawRemaining = aiUsage?.remainingPercentage;
			const percentRemaining = typeof rawRemaining === "number"
				&& Number.isFinite(rawRemaining)
				&& rawRemaining >= 0
				&& rawRemaining <= 100
				? (Object.is(rawRemaining, -0) ? 0 : rawRemaining)
				: null;
			if (percentRemaining !== null && aiUsage) {
				if (!seen.has("ai-plan-monthly")) {
					seen.add("ai-plan-monthly");
					windows.push({
						id: "ai-plan-monthly",
						label: "AI Plan Monthly",
						percentRemaining,
						percentUsed: Math.max(0, Math.min(100, Number((100 - percentRemaining).toFixed(6)))),
						resetsAt: isoTimestamp(aiUsage.resetTime, at),
						windowSeconds: null,
					});
				}
				extras.push(...googleAiPlanModelExtras(aiUsage));
				const observedAt = isoTimestamp(aiUsage.observedAt, at) ?? at.toISOString();
				extras.push({ id: "ai-plan-observed-at", label: "AI Plan observed", value: observedAt });
			} else {
				const safeError = safePublicError(typeof aiPlan.error === "string" ? aiPlan.error : null);
				const value = safeError === GOOGLE_AI_PLAN_SAFE_ERRORS.EXPIRED
					? "Token expired; refresh in Shuvcode"
					: safeError === GOOGLE_AI_PLAN_SAFE_ERRORS.UNAUTHENTICATED
						? "Sign in with Shuvcode"
						: "Unavailable";
				extras.push({ id: "ai-plan-status", label: "AI Plan Monthly", value });
			}
		}
	}
	const error = sanitizeErrorText(entry.error);
	const stale = staleFallback(entry);
	const paidTier = sanitizeText(entry.paidTier ?? entry.paid_tier, 40);
	return buildAccountSnapshot({
		label: entry.label,
		index: options.index,
		email: entry.email,
		plan: paidTier === "g1-pro-tier" ? "Google AI Pro" : paidTier,
		providerId: "antigravity",
		error: error ?? stale.notice,
		hardError: Boolean(error),
		windows,
		extras,
		staleAt: stale.staleAt,
	});
}

/**
 * Normalize a Google Colab compute-unit balance reading.
 * An ok account has a single absolute window (`compute-units`) with null
 * percentages/resets and canonical `<decimal> CU` detail, optional allowlisted
 * subscription tier plan, and an explicit `Next expiry: Not reported` extra.
 * Never fakes percentages, resets, dates, or plan from balance.
 * @param {unknown} account
 * @param {unknown} result
 * @param {Date | string | number} [now]
 * @param {{ index?: number }} [options]
 * @returns {object}
 */
export function normalizeColabAccount(account, result, now = new Date(), options = {}) {
	if (isCachedResult(result)) return normalizeCachedAccount(account, result, now, options);
	const entry = mergeEntry(account, result);
	const stale = staleFallback(entry);
	const error = sanitizeErrorText(entry.error);
	const usage = objectValue(entry.usage) ?? {};
	const formatted = formatCanonicalDecimal(usage.currentBalance);
	const windows = formatted !== null ? [{
		id: COLAB_WINDOW_ID,
		label: COLAB_WINDOW_LABEL,
		percentRemaining: null,
		percentUsed: null,
		resetsAt: null,
		windowSeconds: null,
		detail: `${formatted} CU`,
	}] : [];
	const extras = [];
	if (!error && windows.length > 0) {
		extras.push({ ...COLAB_EXPIRY_EXTRA });
		const rate = typeof usage.consumptionRateHourly === "number" && usage.consumptionRateHourly > 0
			? formatCanonicalDecimal(usage.consumptionRateHourly)
			: null;
		if (rate !== null) {
			extras.push({
				id: "compute-units-rate",
				label: "Usage rate",
				value: `${rate} CU/hr`,
			});
		}
		if (Array.isArray(usage.eligibleGpus)) {
			const gpus = [];
			const seenGpus = new Set();
			for (const item of usage.eligibleGpus) {
				if (typeof item !== "string") continue;
				const label = item.trim();
				if (!/^[A-Za-z0-9._-]{1,24}$/.test(label) || seenGpus.has(label)) continue;
				seenGpus.add(label);
				gpus.push(label);
				if (gpus.length >= 8) break;
			}
			if (gpus.length > 0) {
				extras.push({
					id: "eligible-gpus",
					label: "GPUs",
					value: gpus.join(", "),
				});
			}
		}
	}
	return buildAccountSnapshot({
		label: entry.label,
		index: options.index,
		email: entry.email,
		plan: formatColabPlanLabel(entry.subscriptionTier ?? usage.subscriptionTier),
		error: error ?? stale.notice,
		hardError: Boolean(error),
		windows,
		extras,
		staleAt: stale.staleAt,
	});
}

/**
 * Normalize a Google AI Plan monthly quota reading.
 * An ok account has one `monthly` window (`windowSeconds: null`), strict
 * `remainingPercentage` validation that never coerces missing/null values to
 * zero, optional model-share extras, and an observation timestamp extra.
 * @param {unknown} account
 * @param {unknown} result
 * @param {Date | string | number} [now]
 * @param {{ index?: number }} [options]
 * @returns {object}
 */
export function normalizeGoogleAiPlanAccount(account, result, now = new Date(), options = {}) {
	if (isCachedResult(result)) {
		return normalizeCachedAccount(account, result, now, { ...options, providerId: "antigravity" });
	}
	const entry = mergeEntry(account, result);
	const at = resolveDate(now);
	const usage = objectValue(entry.usage) ?? {};
	const rawRemaining = usage.remainingPercentage;
	const percentRemaining = typeof rawRemaining === "number"
		&& Number.isFinite(rawRemaining)
		&& rawRemaining >= 0
		&& rawRemaining <= 100
		? (Object.is(rawRemaining, -0) ? 0 : rawRemaining)
		: null;
	const windows = percentRemaining === null ? [] : [{
		id: "monthly",
		label: "Monthly",
		percentRemaining,
		percentUsed: Math.max(0, Math.min(100, Number((100 - percentRemaining).toFixed(6)))),
		resetsAt: isoTimestamp(usage.resetTime, at),
		windowSeconds: null,
	}];
	const error = sanitizeErrorText(entry.error)
		?? (windows.length === 0 ? GOOGLE_AI_PLAN_SAFE_ERRORS.UNAVAILABLE : null);
	const stale = staleFallback(entry);
	const extras = [];
	if (!error && windows.length > 0) {
		extras.push(...googleAiPlanModelExtras(usage));
		const observedAt = isoTimestamp(usage.observedAt, at) ?? at.toISOString();
		extras.push({ id: "observed-at", label: "Observed", value: observedAt });
	}
	return buildAccountSnapshot({
		label: entry.label,
		index: options.index,
		email: entry.email,
		plan: null,
		providerId: "antigravity",
		error: error ?? stale.notice,
		hardError: Boolean(error),
		windows,
		extras,
		staleAt: stale.staleAt,
	});
}

/**
 * Fallback for providers that supply no `normalize()` and are not one of the
 * four known ids. Understands `{ error }` and `{ usage: { windows: [...] } }`.
 * @param {unknown} account
 * @param {unknown} result
 * @param {Date | string | number} [now]
 * @param {{ index?: number }} [options]
 * @returns {object}
 */
export function normalizeGenericAccount(account, result, now = new Date(), options = {}) {
	if (isCachedResult(result)) return normalizeCachedAccount(account, result, now, options);
	const entry = mergeEntry(account, result);
	const at = resolveDate(now);
	const usage = objectValue(entry.usage) ?? {};
	const rawWindows = Array.isArray(usage.windows) ? usage.windows : [];
	const windows = [];
	const seen = new Set();
	rawWindows.forEach((rawWindow, windowIndex) => {
		const item = objectValue(rawWindow);
		if (!item) return;
		const label = sanitizeText(item.label, 40) ?? `Limit ${windowIndex + 1}`;
		let id = slug(item.id ?? label);
		if (seen.has(id)) id = `${id}-${windowIndex + 1}`;
		addWindow(windows, seen, id, label, item, at, { detail: item.detail });
	});
	const error = sanitizeErrorText(entry.error);
	const stale = staleFallback(entry);
	return buildAccountSnapshot({
		label: entry.label,
		index: options.index,
		email: entry.email,
		plan: entry.plan,
		error: error ?? stale.notice,
		hardError: Boolean(error),
		windows,
		staleAt: stale.staleAt,
	});
}

/**
 * Normalizers keyed by provider id, matching the plan §3.2 `normalize` slot.
 * Production adapters can reference these directly.
 */
export const ACCOUNT_NORMALIZERS = Object.freeze({
	codex: normalizeCodexAccount,
	claude: normalizeClaudeAccount,
	grok: normalizeGrokAccount,
	antigravity: normalizeAntigravityAccount,
	cursor: normalizeGenericAccount,
	"opencode-go": normalizeGenericAccount,
	colab: normalizeColabAccount,
});

/**
 * @param {string} id
 * @returns {string}
 */
export function defaultProviderName(id) {
	return PROVIDER_NAMES[id] ?? humanize(id);
}

// ─────────────────────────────────────────────────────────────────────────────
// Snapshot assembly
// ─────────────────────────────────────────────────────────────────────────────

/**
 * @param {{ id?: unknown, name?: unknown, accounts?: unknown, error?: unknown, loading?: unknown }} input
 * @param {{ allowLoading?: boolean }} [options]
 * @returns {object}
 */
export function buildProviderSnapshot(input = {}, options = {}) {
	const record = objectValue(scrubContext(input)) ?? {};
	const id = slug(record.id ?? "provider");
	const allowLoading = options.allowLoading === true;
	const accounts = (Array.isArray(record.accounts) ? record.accounts : [])
		.map((account, index) => coerceAccountSnapshot(account, { index, allowLoading, providerId: id }));
	return {
		id,
		name: redactPublicText(record.name, 40) ?? defaultProviderName(id),
		accounts,
		error: sanitizeErrorText(record.error),
		loading: record.loading === true,
	};
}

/**
 * Counts by status only. A low-quota account is a successful one, so it counts
 * in `okCount`; how urgent it looks is decided downstream from
 * `percentRemaining`.
 * @param {Array<object>} providers
 * @returns {{ providerCount: number, accountCount: number, loadingCount: number, okCount: number, errorCount: number }}
 */
function buildSummary(providers) {
	const accounts = providers.flatMap(provider => provider.accounts);
	return {
		providerCount: providers.length,
		accountCount: accounts.length,
		loadingCount: accounts.filter(account => account.status === "loading").length,
		okCount: accounts.filter(account => account.status === "ok").length,
		errorCount: accounts.filter(account => account.status === "error").length,
	};
}

/**
 * Assemble a full snapshot. `generatedAt` stays null until the scan completes,
 * so in-flight progress frames are never mistaken for a finished scan.
 *
 * `allowLoading` is for callers assembling their own progress frames from
 * skeletons this module produced; without it a pending account would be
 * rewritten as a finished one on every frame.
 * @param {Array<object>} providers
 * @param {{ generatedAt?: unknown, startedAt?: unknown, complete?: boolean, allowLoading?: boolean }} [options]
 * @returns {object}
 */
export function buildSnapshot(providers, options = {}) {
	const allowLoading = options.allowLoading === true;
	const list = (Array.isArray(providers) ? providers : [])
		.map(provider => buildProviderSnapshot(provider, { allowLoading }));
	const complete = options.complete === true;
	return {
		schemaVersion: SNAPSHOT_SCHEMA_VERSION,
		startedAt: isoOrNull(options.startedAt),
		generatedAt: complete ? isoOrNull(options.generatedAt) : null,
		complete,
		providers: list,
		summary: buildSummary(list),
	};
}

// ─────────────────────────────────────────────────────────────────────────────
// Public projection
// ─────────────────────────────────────────────────────────────────────────────

/**
 * @param {unknown} value
 * @param {number} index
 * @returns {object | null}
 */
function toPublicWindow(value, index) {
	const record = objectValue(value);
	if (!record) return null;
	const percentRemaining = clampPercent(record.percentRemaining);
	const percentUsed = clampPercent(record.percentUsed);
	const windowSeconds = numberValue(record.windowSeconds);
	const id = slug(record.id ?? `limit-${index + 1}`);
	const resetsAt = isoOrNull(record.resetsAt);
	const normalizedSeconds = windowSeconds !== null && windowSeconds >= 0 ? windowSeconds : null;
	const window = {
		id,
		label: redactPublicText(record.label, 40) ?? "Limit",
		percentRemaining,
		percentUsed,
		resetsAt,
		windowSeconds: normalizedSeconds,
	};
	const detail = coerceWindowDetail(record, id, percentRemaining, percentUsed, resetsAt, normalizedSeconds);
	if (detail) window.detail = detail;
	return window;
}

/**
 * @param {unknown} value
 * @param {number} index
 * @param {string | null} [providerId=null]
 * @returns {object | null}
 */
function toPublicExtra(value, index, providerId = null) {
	const record = objectValue(value);
	if (!record) return null;
	const explicitId = record.id !== undefined && record.id !== null ? slug(record.id) : null;
	const modelExtra = isSafeGoogleAiPlanModelExtra(providerId, explicitId, record.label, record.value);
	if ((providerId === null || providerId === "antigravity") && explicitId?.startsWith("model-") && !modelExtra) return null;
	const label = modelExtra ? sanitizeText(record.label, 40) : redactPublicText(record.label, 40);
	const rawText = typeof record.value === "number" ? String(record.value) : record.value;
	const text = modelExtra ? sanitizeText(record.value, 60) : redactPublicText(rawText, 60);
	if (!label || !text) return null;
	const reset = projectLimitReset(record.reset);
	return { id: explicitId ?? slug(label ?? `extra-${index + 1}`), label, value: text, ...(reset ? { reset } : {}) };
}

/**
 * @param {unknown} value
 * @param {number} index
 * @param {{ showEmail?: boolean, providerId?: string }} options
 * @returns {object}
 */
function toPublicAccount(value, index, options) {
	const record = objectValue(value) ?? {};
	const windows = (Array.isArray(record.windows) ? record.windows : [])
		.map(toPublicWindow)
		.filter(Boolean);
	const providerId = typeof options.providerId === "string" ? options.providerId : null;
	const extras = (Array.isArray(record.extras) ? record.extras : [])
		.map((extra, extraIndex) => toPublicExtra(extra, extraIndex, providerId))
		.filter(Boolean);
	const provided = typeof record.status === "string" && ACCOUNT_STATUSES.includes(record.status)
		? record.status
		: null;
	const rawError = safePublicError(typeof record.error === "string" ? record.error : null);
	const { status, error } = provided === "loading"
		? { status: "loading", error: rawError }
		: resolveAccountState({ error: rawError, hardError: provided === "error", windows });
	const staleAt = status === "ok" ? isoOrNull(record.staleAt) : null;
	return {
		label: redactIdentityText(record.label, 40) ?? `Account ${index + 1}`,
		email: options.showEmail === true
			? (maskEmail(record.email) ? sanitizeText(record.email, 254) : null)
			: maskEmail(record.email),
		plan: redactIdentityText(record.plan, 40),
		status,
		error,
		windows,
		extras,
		...(staleAt ? { staleAt } : {}),
	};
}

/**
 * @param {unknown} value
 * @param {number} index
 * @param {{ showEmail?: boolean }} options
 * @returns {object}
 */
function toPublicProvider(value, index, options) {
	const record = objectValue(value) ?? {};
	const id = slug(record.id ?? `provider-${index + 1}`);
	return {
		id,
		name: redactPublicText(record.name, 40) ?? defaultProviderName(id),
		accounts: (Array.isArray(record.accounts) ? record.accounts : [])
			.map((account, accountIndex) => toPublicAccount(account, accountIndex, { ...options, providerId: id })),
		error: safePublicError(typeof record.error === "string" ? record.error : null),
		loading: record.loading === true,
	};
}

/**
 * @param {unknown} snapshot
 * @param {{ showEmail?: boolean }} options
 * @returns {object}
 */
function project(snapshot, options) {
	const root = objectValue(scrubContext(snapshot)) ?? {};
	const providers = (Array.isArray(root.providers) ? root.providers : [])
		.map((provider, index) => toPublicProvider(provider, index, options));
	const complete = root.complete === true;
	return {
		schemaVersion: SNAPSHOT_SCHEMA_VERSION,
		startedAt: isoOrNull(root.startedAt),
		generatedAt: complete ? isoOrNull(root.generatedAt) : null,
		complete,
		providers,
		summary: buildSummary(providers),
	};
}

/**
 * Project an internal snapshot into the only shape safe to send to the browser
 * or to any untrusted consumer. Built field by field from an allowlist: emails
 * are always masked, every other free-text field is redacted, errors are
 * collapsed to a generic category, and credentials, account IDs, and paths
 * cannot appear because nothing copies them. There is no option to widen this.
 * @param {unknown} snapshot
 * @returns {object}
 */
export function toPublicSnapshot(snapshot) {
	return project(snapshot, { showEmail: false });
}

/**
 * Local-terminal projection for CLI `--json`, where the operator already has
 * filesystem access to the credentials behind these accounts and an opt-in
 * flag can show the address in full.
 *
 * Identical to `toPublicSnapshot` in every other respect — same allowlist,
 * same redaction of labels, plans, details, extras, and errors — so this is a
 * widening of exactly one field and never a bypass. `sq --json` uses it, and
 * the Quota publisher reads that output, so never pass `showEmail: true` to
 * anything that crosses a process boundary.
 * @param {unknown} snapshot
 * @param {{ showEmail?: boolean }} [options]
 * @returns {object}
 */
export function toDisplaySnapshot(snapshot, options = {}) {
	return project(snapshot, { showEmail: options.showEmail === true });
}
