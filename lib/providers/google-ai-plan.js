/**
 * Read-only Google AI Plan monthly quota adapter.
 *
 * Discovers an eligible OAuth credential owned by Shuvcode / OpenCode from
 * local stores only (`opencode.db` `credential` rows with integration
 * `google-ai-plan`, and optional `auth.json` entries). Never refreshes, mints,
 * or writes credentials, and never conflates the pilot monthly allowance with
 * Antigravity's separate limits.
 *
 * Protocol:
 *  - GET https://generativelanguage.googleapis.com/v1alpha:getUsagePerUserQuota
 *    (bearer access token, no body, no project/model query parameter, no DPoP)
 *    returns `remainingPercentage`, optional `resetTime` (RFC 3339), and
 *    optional `modelUsages[]` model shares.
 */

import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	GOOGLE_AI_PLAN_SAFE_ERRORS,
	maskEmail,
	normalizeGoogleAiPlanAccount,
	sanitizeText,
} from "../snapshot.js";
import { rateLimitMessage, retryAtFromResponse, sendWithRateLimitRetry } from "../rate-limit.js";
import { isHardExpired, resolveUsageCache, tokenFingerprint, usageCacheKey, withLastGoodUsage } from "./_util.js";

export { GOOGLE_AI_PLAN_SAFE_ERRORS };
export const GOOGLE_AI_PLAN_USAGE_URL = "https://generativelanguage.googleapis.com/v1alpha:getUsagePerUserQuota";
export const GOOGLE_AI_PLAN_TIMEOUT_MS = 15000;

const MAX_AUTH_FILE_BYTES = 64 * 1024;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_MODEL_USAGES = 32;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
const RFC3339_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * Strip Google's optional XSSI protection prefix (`)]}'` followed by newline).
 * @param {unknown} text
 * @returns {string}
 */
export function stripGoogleAiPlanXssiPrefix(text) {
	if (typeof text !== "string") return "";
	return text.replace(/^\)\]\}'\r?\n/, "");
}

/**
 * @param {unknown} value
 * @returns {Record<string, unknown> | null}
 */
function plainObject(value) {
	return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

/**
 * Parse a credential value that may arrive as JSON text or an object.
 * @param {unknown} raw
 * @returns {unknown}
 */
function parseMaybeJson(raw) {
	if (typeof raw !== "string") return raw;
	try {
		return JSON.parse(raw);
	} catch {
		return null;
	}
}

/**
 * Parse optional expiry metadata (`expires`, `expiresAt`, `expires_at`) into
 * epoch milliseconds, or null when absent or invalid.
 * @param {Record<string, unknown>} raw
 * @returns {number | null}
 */
function parseOptionalExpiry(raw) {
	const value = raw.expires ?? raw.expiresAt ?? raw.expires_at;
	if (value === undefined || value === null || value === "") return null;
	if (typeof value === "number") {
		if (!Number.isFinite(value) || value <= 0) return null;
		return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
	}
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (!trimmed) return null;
		if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
			const numeric = Number(trimmed);
			if (!Number.isFinite(numeric) || numeric <= 0) return null;
			return numeric < 1e12 ? Math.round(numeric * 1000) : Math.round(numeric);
		}
		const parsed = Date.parse(trimmed);
		return Number.isFinite(parsed) ? parsed : null;
	}
	return null;
}

/**
 * Validate and normalize an RFC 3339 `resetTime` to an ISO instant, or null.
 * @param {unknown} value
 * @returns {string | null}
 */
function normalizeRfc3339(value) {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	if (!RFC3339_RE.test(trimmed)) return null;
	const parsed = Date.parse(trimmed);
	return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

/**
 * Validate optional model-share entries from the provider response. Invalid
 * entries are ignored; the normalizer sorts and bounds what it displays.
 * @param {unknown} value
 * @returns {Array<{ modelId: string, usedPercentage: number }>}
 */
function parseModelUsages(value) {
	if (!Array.isArray(value)) return [];
	const output = [];
	for (const item of value) {
		const record = plainObject(item);
		if (!record) continue;
		const modelId = typeof record.modelId === "string" ? record.modelId.trim() : "";
		const used = record.usedPercentage;
		if (!MODEL_ID_RE.test(modelId)) continue;
		if (typeof used !== "number" || !Number.isFinite(used) || used < 0 || used > 100) continue;
		output.push({ modelId, usedPercentage: used });
		if (output.length >= MAX_MODEL_USAGES) break;
	}
	return output;
}

/**
 * Normalize one Google AI Plan credential into a read-only harness account.
 * Accepts only OAuth credentials; secrets such as `refresh` and `dpopKey` are
 * never retained, and `sub` is hashed into the identity key instead of kept.
 * @param {unknown} rawValue
 * @param {{ rowLabel?: unknown, location?: string }} [metadata]
 * @returns {object | null}
 */
export function parseGoogleAiPlanCredential(rawValue, metadata = {}) {
	const parsed = parseMaybeJson(rawValue);
	const value = plainObject(parsed);
	if (!value) return null;
	if (value.type !== undefined && value.type !== null) {
		if (typeof value.type !== "string") return null;
		const type = value.type.trim().toLowerCase();
		if (type && type !== "oauth") return null;
	}
	const rawToken = value.access ?? value.access_token ?? value.accessToken;
	const accessToken = typeof rawToken === "string" ? rawToken.trim() : "";
	if (!accessToken || CONTROL_CHAR_RE.test(accessToken)) return null;

	const metadataRecord = plainObject(value.metadata) ?? {};
	const rowLabelCandidate = sanitizeText(metadata.rowLabel, 80)
		?? sanitizeText(value.label, 80);
	const emailCandidates = [
		metadataRecord.email,
		value.email,
		typeof metadata.rowLabel === "string" ? metadata.rowLabel : null,
		typeof value.label === "string" ? value.label : null,
	];
	let email = null;
	for (const candidate of emailCandidates) {
		if (typeof candidate !== "string" || !maskEmail(candidate)) continue;
		const clean = sanitizeText(candidate, 254);
		if (clean) {
			email = clean;
			break;
		}
	}
	const label = rowLabelCandidate ?? email ?? "Google AI Plan";
	const expires = parseOptionalExpiry(value);
	const sub = typeof metadataRecord.sub === "string" && metadataRecord.sub.trim()
		&& !CONTROL_CHAR_RE.test(metadataRecord.sub)
		? metadataRecord.sub.trim().slice(0, 256)
		: null;
	const tokenDigest = createHash("sha256").update(accessToken).digest("hex");
	const subKey = sub ? `sub:${createHash("sha256").update(sub).digest("hex")}` : null;
	const emailKey = email ? `email:${email.toLowerCase()}` : null;
	const dedupeKey = subKey ?? emailKey ?? `token:${tokenDigest}`;
	const identityKey = subKey ?? email?.toLowerCase() ?? tokenFingerprint(accessToken);
	return {
		provider: "google-ai-plan",
		label,
		email,
		accessToken,
		expires,
		kind: "harness",
		location: metadata.location ?? "auth.json",
		writable: false,
		readOnly: true,
		managed: false,
		dedupeKey,
		identityKey,
	};
}

/**
 * Read an optional local auth.json file read-only, bounded and without
 * following symlinks. Missing or malformed files are ignored quietly.
 * @param {string} filePath
 * @param {(raw: unknown, metadata: { location: string }) => void} add
 */
function readAuthCredentialFile(filePath, add) {
	let fd = null;
	try {
		const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
		fd = openSync(filePath, flags);
		const stats = fstatSync(fd);
		if (!stats.isFile() || stats.size <= 0 || stats.size > MAX_AUTH_FILE_BYTES) return;
		const parsed = JSON.parse(readFileSync(fd, "utf8"));
		const root = plainObject(parsed);
		if (!root) return;
		const entry = root["google-ai-plan"];
		if (Array.isArray(entry)) {
			for (const item of entry) add(item, { location: filePath });
		} else if (entry !== undefined && entry !== null) {
			add(entry, { location: filePath });
		}
	} catch {
		// Optional source.
	} finally {
		if (fd !== null) {
			try { closeSync(fd); } catch { /* already closed */ }
		}
	}
}

/**
 * Build the read-only Google AI Plan provider adapter with injectable seams.
 * @param {{
 *   dataHome?: string,
 *   home?: string,
 *   env?: NodeJS.ProcessEnv,
 *   dbPaths?: string[],
 *   authPaths?: string[],
 *   DatabaseSync?: Function,
 *   fetchFn?: typeof fetch,
 *   now?: () => number,
 *   sleep?: Function,
 *   timeoutMs?: number,
 *   usageCache?: { get: Function, set: Function },
 * }} [deps]
 */
export function createGoogleAiPlanProvider(deps = {}) {
	const usageCache = resolveUsageCache("google-ai-plan", deps);
	const now = () => (deps.now ? deps.now() : Date.now());
	const dataHome = () => deps.dataHome
		?? deps.env?.XDG_DATA_HOME
		?? process.env.XDG_DATA_HOME
		?? join(deps.home ?? homedir(), ".local", "share");
	const dbPaths = () => deps.dbPaths ?? [
		join(dataHome(), "shuvcode", "opencode.db"),
		join(dataHome(), "opencode", "opencode.db"),
	];
	const authPaths = () => deps.authPaths ?? [
		join(dataHome(), "shuvcode", "auth.json"),
		join(dataHome(), "opencode", "auth.json"),
	];

	async function physical() {
		const accounts = [];
		const addCredential = (raw, metadata) => {
			const account = parseGoogleAiPlanCredential(raw, metadata);
			if (account) accounts.push(account);
		};
		let DatabaseSync = deps.DatabaseSync;
		if (!DatabaseSync) {
			try { ({ DatabaseSync } = await import("node:sqlite")); } catch { /* optional */ }
		}
		for (const path of dbPaths()) {
			if (!DatabaseSync || !existsSync(path)) continue;
			let db = null;
			try {
				db = new DatabaseSync(path, { readOnly: true });
				const rows = db.prepare(
					"SELECT id, label, value FROM credential WHERE integration_id = ? ORDER BY time_updated DESC",
				).all("google-ai-plan");
				for (const row of rows) {
					addCredential(row.value, { rowLabel: row.label, location: path });
				}
			} catch {
				// Optional source.
			} finally {
				try { db?.close(); } catch { /* ignore close failures */ }
			}
		}
		for (const path of authPaths()) readAuthCredentialFile(path, addCredential);
		return accounts;
	}

	return {
		id: "google-ai-plan",
		name: "Google AI Plan",
		async discoverSources() {
			const accounts = await physical();
			const tokens = new Set(accounts.map(account => account.accessToken));
			return accounts.map(account => ({
				provider: "google-ai-plan",
				label: sanitizeText(account.label, 80, tokens) ?? "Google AI Plan",
				email: sanitizeText(account.email, 254, tokens) ?? null,
				kind: "harness",
				location: account.location,
				writable: false,
			}));
		},
		async discoverAccounts() {
			const accounts = await physical();
			const seen = new Set();
			return accounts.filter(account => {
				if (seen.has(account.dedupeKey)) return false;
				seen.add(account.dedupeKey);
				return true;
			});
		},
		async fetch(account, ctx = {}) {
			const at = ctx.now instanceof Date ? ctx.now.getTime() : typeof ctx.now === "number" ? ctx.now : now();
			if (!account?.accessToken) return { error: GOOGLE_AI_PLAN_SAFE_ERRORS.EXPIRED };
			const expiresAt = typeof account.expires === "number"
				? account.expires
				: parseOptionalExpiry({ expires: account.expires });
			if (isHardExpired(account.accessToken, expiresAt, at)) {
				return { error: GOOGLE_AI_PLAN_SAFE_ERRORS.EXPIRED };
			}
			const remember = result => withLastGoodUsage(result, {
				key: usageCacheKey("google-ai-plan", account.identityKey ?? account.email ?? account.accessToken),
				cache: usageCache,
				now: at,
				normalize: (good, date) => normalizeGoogleAiPlanAccount(account, good, date),
			});
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), deps.timeoutMs ?? GOOGLE_AI_PLAN_TIMEOUT_MS);
			const fetchFn = deps.fetchFn ?? fetch;
			try {
				const response = await sendWithRateLimitRetry(
					() => fetchFn(GOOGLE_AI_PLAN_USAGE_URL, {
						method: "GET",
						redirect: "manual",
						headers: {
							Authorization: `Bearer ${account.accessToken}`,
							Accept: "application/json",
						},
						signal: controller.signal,
					}),
					{ sleep: deps.sleep, now: () => at, signal: controller.signal },
				);
				const isRedirect = response?.type === "opaqueredirect"
					|| (typeof response?.status === "number" && response.status >= 300 && response.status < 400);
				if (isRedirect) {
					await response?.body?.cancel?.().catch(() => {});
					return { error: GOOGLE_AI_PLAN_SAFE_ERRORS.REDIRECT };
				}
				if (response.status === 429) {
					const retryAt = retryAtFromResponse(response, at);
					await response.body?.cancel?.().catch(() => {});
					return remember({
						error: rateLimitMessage(retryAt, at, "Google AI Plan quota service returned HTTP 429"),
						rateLimited: true,
						...(retryAt !== null ? { retryAt } : {}),
					});
				}
				if (response.status === 401 || response.status === 403) {
					await response.body?.cancel?.().catch(() => {});
					return { error: GOOGLE_AI_PLAN_SAFE_ERRORS.UNAUTHENTICATED };
				}
				if (!response.ok) {
					await response.body?.cancel?.().catch(() => {});
					return { error: `Google AI Plan quota service returned HTTP ${response.status}` };
				}
				const text = await response.text();
				if (Buffer.byteLength(text, "utf8") > MAX_RESPONSE_BYTES) {
					return { error: GOOGLE_AI_PLAN_SAFE_ERRORS.UNAVAILABLE };
				}
				let parsed;
				try {
					parsed = JSON.parse(stripGoogleAiPlanXssiPrefix(text));
				} catch {
					return { error: GOOGLE_AI_PLAN_SAFE_ERRORS.UNAVAILABLE };
				}
				const body = plainObject(parsed);
				if (!body) return { error: GOOGLE_AI_PLAN_SAFE_ERRORS.UNAVAILABLE };
				const remaining = body.remainingPercentage;
				if (typeof remaining !== "number" || !Number.isFinite(remaining) || remaining < 0 || remaining > 100) {
					return { error: GOOGLE_AI_PLAN_SAFE_ERRORS.UNAVAILABLE };
				}
				return remember({
					usage: {
						remainingPercentage: Object.is(remaining, -0) ? 0 : remaining,
						resetTime: normalizeRfc3339(body.resetTime),
						modelUsages: parseModelUsages(body.modelUsages),
						observedAt: new Date(at).toISOString(),
					},
				});
			} catch (error) {
				if (controller.signal.aborted || error?.name === "AbortError") {
					return { error: "Google AI Plan quota request timed out" };
				}
				return { error: "Google AI Plan quota request failed" };
			} finally {
				clearTimeout(timer);
			}
		},
		normalize: normalizeGoogleAiPlanAccount,
		async login() {
			throw new Error("Google AI Plan accounts are read-only; sign in via Shuvcode.");
		},
	};
}

export const googleAiPlan = createGoogleAiPlanProvider();
