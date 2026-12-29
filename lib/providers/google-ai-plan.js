/**
 * Read-only Google AI Plan monthly quota adapter.
 *
 * Discovers an eligible OAuth credential owned by Shuvcode / OpenCode from
 * local stores only (`opencode.db` `credential` rows with integration
 * `google-ai-plan`, and optional `auth.json` entries). Never refreshes, mints,
 * or writes credentials, and never conflates the pilot monthly allowance with
 * Antigravity's separate limits.
 *
 * SQLite is opened read-only with a short busy timeout against regular,
 * non-symlinked `.db` and WAL sibling paths. Read-only avoids SQL/data writes
 * to `.db` and `-wal` and avoids `immutable=1` (which can corrupt reads while
 * an active Shuvcode writer holds the database). SQLite WAL readers still
 * coordinate through the `-shm` shared-memory reader lock, so a read-only
 * connection may create/open that sibling; it is not a claim of zero
 * filesystem writes to `-shm`.
 *
 * Protocol:
 *  - GET https://generativelanguage.googleapis.com/v1alpha:getUsagePerUserQuota
 *    (bearer access token, no body, no project/model query parameter, no DPoP)
 *    returns `remainingPercentage`, optional `resetTime` (RFC 3339), and
 *    optional `modelUsages[]` model shares.
 */

import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
	GOOGLE_AI_PLAN_SAFE_ERRORS,
	maskEmail,
	normalizeGoogleAiPlanAccount,
	redactIdentityText,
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
const GOOGLE_AI_PLAN_MODEL_ID_RE = /^[a-z][a-z0-9.-]{0,39}$/;
const GOOGLE_AI_PLAN_MODEL_TOKEN_PREFIX_RE = /^(?:ya29\.|sk-|ghp_|gho_|aiza|eyj)/i;
const EMAIL_RE = /^[^\s@<>]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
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
		if (!isSafeGoogleAiPlanModelId(modelId)) continue;
		if (typeof used !== "number" || !Number.isFinite(used) || used < 0 || used > 100) continue;
		output.push({ modelId, usedPercentage: used });
		if (output.length >= MAX_MODEL_USAGES) break;
	}
	return output;
}

/**
 * Collect secret strings from a credential field, including nested/stringified
 * object values, so labels can be scrubbed before truncation and before
 * refresh/DPoP/sub values are discarded.
 * @param {unknown} candidate
 * @param {Set<string>} secrets
 * @param {Set<object>} [seen]
 * @param {number} [depth]
 */
function collectSecretStrings(candidate, secrets, seen = new Set(), depth = 0) {
	if (depth > 5 || candidate === null || candidate === undefined) return;
	if (typeof candidate === "string") {
		const trimmed = candidate.trim();
		if (trimmed.length >= 3) secrets.add(trimmed);
		return;
	}
	if (typeof candidate !== "object") return;
	if (seen.has(candidate)) return;
	seen.add(candidate);
	try {
		const serialized = JSON.stringify(candidate);
		if (typeof serialized === "string" && serialized.length >= 3) secrets.add(serialized);
	} catch {
		// Not serializable; nested strings are still collected below.
	}
	const children = Array.isArray(candidate) ? candidate : Object.values(candidate);
	for (const child of children) collectSecretStrings(child, secrets, seen, depth + 1);
}

/**
 * Local secret set for credential parsing (never stored or returned).
 * @param {Record<string, unknown>} value
 * @param {Record<string, unknown>} metadataRecord
 * @param {string} accessToken
 * @param {{ location?: unknown }} metadata
 * @returns {Set<string>}
 */
function collectCredentialSecrets(value, metadataRecord, accessToken, metadata) {
	const secrets = new Set();
	collectSecretStrings(accessToken, secrets);
	for (const key of ["refresh", "refresh_token", "refreshToken", "dpopKey", "dpop_key"]) {
		collectSecretStrings(value[key], secrets);
	}
	collectSecretStrings(metadataRecord.sub, secrets);
	collectSecretStrings(value.sub, secrets);
	collectSecretStrings(metadata.location, secrets);
	return secrets;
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
	const secrets = collectCredentialSecrets(value, metadataRecord, accessToken, metadata);
	const rowLabelCandidate = redactIdentityText(metadata.rowLabel, 80, secrets)
		?? redactIdentityText(value.label, 80, secrets);
	const emailCandidates = [
		metadataRecord.email,
		value.email,
		metadata.rowLabel,
		value.label,
	];
	let email = null;
	for (const candidate of emailCandidates) {
		if (typeof candidate !== "string" || CONTROL_CHAR_RE.test(candidate)) continue;
		const clean = sanitizeText(candidate, 254, secrets);
		if (clean !== candidate) continue;
		if (!EMAIL_RE.test(candidate) || !maskEmail(candidate)) continue;
		email = candidate;
		break;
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
 * Validate the SQLite database and its WAL/SHM siblings via `lstatSync`
 * before opening: all present paths must be regular files, never symlinks.
 * @param {string} filePath
 * @returns {boolean}
 */
function hasSafeSqliteFiles(filePath) {
	let stats;
	try {
		stats = lstatSync(filePath);
	} catch {
		return false;
	}
	if (stats.isSymbolicLink() || !stats.isFile()) return false;
	for (const suffix of ["-wal", "-shm"]) {
		let sibling;
		try {
			sibling = lstatSync(`${filePath}${suffix}`);
		} catch (error) {
			if (error?.code === "ENOENT") continue;
			return false;
		}
		if (sibling.isSymbolicLink() || !sibling.isFile()) return false;
	}
	return true;
}

/**
 * @param {unknown} response
 * @returns {Promise<void>}
 */
async function cancelResponseBody(response) {
	try {
		await response?.body?.cancel?.();
	} catch {
		// Body already consumed or not cancellable.
	}
}

/**
 * @param {unknown} response
 * @returns {boolean}
 */
function hasOversizedContentLength(response) {
	const header = response?.headers?.get?.("content-length");
	if (typeof header !== "string") return false;
	const trimmed = header.trim();
	if (!/^\d+$/.test(trimmed)) return false;
	return Number(trimmed) > MAX_RESPONSE_BYTES;
}

/**
 * Read a bounded response body, streaming incrementally when a reader exists.
 * @param {unknown} response
 * @returns {Promise<string | null>} text, or null when over the byte cap
 */
async function readBoundedResponseText(response) {
	const body = response?.body;
	if (typeof body?.getReader === "function") {
		const reader = body.getReader();
		const chunks = [];
		let total = 0;
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				if (value === undefined || value === null) continue;
				const chunkBytes = typeof value === "string"
					? Buffer.byteLength(value, "utf8")
					: (typeof value.byteLength === "number" ? value.byteLength : 0);
				total += chunkBytes;
				if (total > MAX_RESPONSE_BYTES) {
					try { await reader.cancel(); } catch { /* ignore cancel failures */ }
					return null;
				}
				chunks.push(value);
			}
		} finally {
			try { reader.releaseLock?.(); } catch { /* ignore release failures */ }
		}
		if (chunks.every(chunk => typeof chunk === "string")) return chunks.join("");
		const parts = chunks.map(chunk => {
			if (typeof chunk === "string") return Buffer.from(chunk, "utf8");
			if (Buffer.isBuffer(chunk)) return chunk;
			if (chunk instanceof Uint8Array) return Buffer.from(chunk);
			if (chunk instanceof ArrayBuffer) return Buffer.from(chunk);
			if (ArrayBuffer.isView(chunk)) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
			return Buffer.from(String(chunk), "utf8");
		});
		return new TextDecoder("utf-8").decode(Buffer.concat(parts));
	}
	const text = await response.text();
	return Buffer.byteLength(text, "utf8") > MAX_RESPONSE_BYTES ? null : text;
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
	const dataHome = () => {
		if (typeof deps.dataHome === "string" && deps.dataHome.trim()) return deps.dataHome;
		const env = deps.env ?? process.env;
		const xdg = typeof env.XDG_DATA_HOME === "string" ? env.XDG_DATA_HOME.trim() : "";
		if (xdg && isAbsolute(xdg)) return xdg;
		return join(deps.home ?? homedir(), ".local", "share");
	};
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
			if (!DatabaseSync || !hasSafeSqliteFiles(path)) continue;
			let db = null;
			try {
				// readOnly avoids SQL/data writes to .db and -wal; immutable=1 would
				// risk corruption against an active Shuvcode writer. WAL readers
				// still coordinate through -shm (may create/open that sibling).
				db = new DatabaseSync(path, { readOnly: true, timeout: 1000 });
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
			return accounts.map(account => {
				let identityKey;
				if (typeof account.identityKey === "string" && account.identityKey.startsWith("sub:")) {
					identityKey = account.identityKey;
				} else if (account.email) {
					identityKey = maskEmail(account.email);
				} else {
					identityKey = account.dedupeKey;
				}
				return {
					provider: "google-ai-plan",
					label: redactIdentityText(account.label, 80, tokens) ?? "Google AI Plan",
					email: sanitizeText(account.email, 254, tokens) ?? null,
					kind: "harness",
					location: account.location,
					identityKey: identityKey == null ? null : sanitizeText(identityKey, 254, tokens),
					writable: false,
				};
			});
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
					await cancelResponseBody(response);
					return { error: GOOGLE_AI_PLAN_SAFE_ERRORS.REDIRECT };
				}
				if (response.status === 429) {
					const retryAt = retryAtFromResponse(response, at);
					await cancelResponseBody(response);
					return remember({
						error: rateLimitMessage(retryAt, at, "Google AI Plan quota service returned HTTP 429"),
						rateLimited: true,
						...(retryAt !== null ? { retryAt } : {}),
					});
				}
				if (response.status === 401 || response.status === 403) {
					await cancelResponseBody(response);
					return { error: GOOGLE_AI_PLAN_SAFE_ERRORS.UNAUTHENTICATED };
				}
				if (!response.ok) {
					await cancelResponseBody(response);
					return { error: `Google AI Plan quota service returned HTTP ${response.status}` };
				}
				if (hasOversizedContentLength(response)) {
					await cancelResponseBody(response);
					return { error: GOOGLE_AI_PLAN_SAFE_ERRORS.UNAVAILABLE };
				}
				const text = await readBoundedResponseText(response);
				if (text === null) return { error: GOOGLE_AI_PLAN_SAFE_ERRORS.UNAVAILABLE };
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
