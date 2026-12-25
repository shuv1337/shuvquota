/**
 * Read-only Google Colab compute-unit balance adapter.
 *
 * Reads access token JSON from a user-managed, regular, mode 0600 file at
 * `COLAB_ACCESS_TOKEN_FILE` (path only — never reads secrets from env/args) or
 * the default `$XDG_CONFIG_HOME/shuvquota/colab-access-token.json`
 * (`~/.config/shuvquota/colab-access-token.json`). Never writes, refreshes,
 * mints tokens, touches keyrings/ADC, or invokes external CLIs.
 *
 * Protocol proof:
 *  - GET https://colab.research.google.com/tun/m/ccu-info?authuser=0
 *    (googlecolab/google-colab-cli consumption.py)
 *  - Optional GET https://colaboratory.googleapis.com/v1beta/subscription
 *    (Colab REST v1beta TopLevel/getSubscription)
 */

import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import {
	COLAB_SAFE_ERRORS,
	formatCanonicalDecimal,
	maskEmail,
	normalizeColabAccount,
	sanitizeText,
} from "../snapshot.js";
import { formatColabPlanLabel } from "../plans.js";
import { rateLimitFields, rateLimitMessage, retryAtFromResponse, sendWithRateLimitRetry } from "../rate-limit.js";
import { resolveUsageCacheFile } from "../usage-cache.js";
import { isHardExpired, resolveUsageCache, tokenFingerprint, usageCacheKey, withLastGoodUsage } from "./_util.js";

export const COLAB_CCU_INFO_URL = "https://colab.research.google.com/tun/m/ccu-info?authuser=0";
export const COLAB_SUBSCRIPTION_URL = "https://colaboratory.googleapis.com/v1beta/subscription";
export const COLAB_CLIENT_AGENT = "colab-cli";
export const COLAB_TIMEOUT_MS = 15000;
export const COLAB_ACCESS_TOKEN_ENV = "COLAB_ACCESS_TOKEN_FILE";

const MAX_TOKEN_FILE_BYTES = 64 * 1024;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

/**
 * Resolve the read-only Colab access-token JSON file path from env/home.
 * Only a file path is read from `COLAB_ACCESS_TOKEN_FILE`, never a secret.
 * @param {NodeJS.ProcessEnv} [env=process.env]
 * @param {string} [home=homedir()]
 * @returns {{ path: string, configured: boolean }}
 */
export function resolveColabTokenFile(env = process.env, home = homedir()) {
	const override = typeof env?.[COLAB_ACCESS_TOKEN_ENV] === "string"
		? env[COLAB_ACCESS_TOKEN_ENV].trim()
		: "";
	if (override) {
		const expanded = override === "~"
			? home
			: override.startsWith("~/")
				? join(home, override.slice(2))
				: resolve(override);
		return { path: expanded, configured: true };
	}
	const configHome = typeof env?.XDG_CONFIG_HOME === "string" ? env.XDG_CONFIG_HOME.trim() : "";
	const base = configHome && isAbsolute(configHome) ? configHome : join(home, ".config");
	return { path: join(base, "shuvquota", "colab-access-token.json"), configured: false };
}

/**
 * Strip Google's optional XSSI protection prefix (`)]}'` followed by newline).
 * @param {unknown} text
 * @returns {string}
 */
export function stripColabXssiPrefix(text) {
	if (typeof text !== "string") return "";
	return text.replace(/^\)\]\}'\r?\n/, "");
}

/**
 * Parse optional expiry metadata (`expiresAt`, `expires_at`, `expires`, `expiry`)
 * into epoch milliseconds, or return null when absent. Throws on invalid values.
 * @param {Record<string, unknown>} raw
 * @returns {number | null}
 */
function parseOptionalExpiry(raw) {
	const value = raw.expiresAt ?? raw.expires_at ?? raw.expires ?? raw.expiry;
	if (value === undefined || value === null || value === "") return null;
	if (typeof value === "number") {
		if (!Number.isFinite(value) || value <= 0) throw new Error(COLAB_SAFE_ERRORS.MALFORMED_FILE);
		return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
	}
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (!trimmed) return null;
		if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
			const numeric = Number(trimmed);
			if (!Number.isFinite(numeric) || numeric <= 0) throw new Error(COLAB_SAFE_ERRORS.MALFORMED_FILE);
			return numeric < 1e12 ? Math.round(numeric * 1000) : Math.round(numeric);
		}
		const parsed = Date.parse(trimmed);
		if (!Number.isFinite(parsed)) throw new Error(COLAB_SAFE_ERRORS.MALFORMED_FILE);
		return parsed;
	}
	throw new Error(COLAB_SAFE_ERRORS.MALFORMED_FILE);
}

/**
 * @param {unknown} value
 * @returns {Record<string, unknown> | null}
 */
function plainObject(value) {
	return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

/**
 * Validate and normalize one entry from the read-only Colab access-token JSON.
 * @param {unknown} value
 * @param {number} index
 * @param {string} filePath
 */
function parseTokenEntry(value, index, filePath) {
	const raw = plainObject(value);
	if (!raw) throw new Error(COLAB_SAFE_ERRORS.MALFORMED_FILE);
	const rawToken = typeof raw.accessToken === "string"
		? raw.accessToken
		: typeof raw.access_token === "string" ? raw.access_token : null;
	const accessToken = rawToken ? rawToken.trim() : "";
	if (!accessToken || CONTROL_CHAR_RE.test(accessToken)) {
		throw new Error(COLAB_SAFE_ERRORS.MALFORMED_FILE);
	}
	if (raw.label !== undefined && raw.label !== null && typeof raw.label !== "string") {
		throw new Error(COLAB_SAFE_ERRORS.MALFORMED_FILE);
	}
	const label = typeof raw.label === "string" && raw.label.trim()
		? raw.label.trim()
		: index === 0 ? "default" : `default-${index + 1}`;
	if (raw.email !== undefined && raw.email !== null && typeof raw.email !== "string") {
		throw new Error(COLAB_SAFE_ERRORS.MALFORMED_FILE);
	}
	const email = typeof raw.email === "string" && maskEmail(raw.email) ? sanitizeText(raw.email, 254) : null;
	const expires = parseOptionalExpiry(raw);
	const tokenDigest = createHash("sha256").update(accessToken).digest("hex");
	return {
		provider: "colab",
		label,
		email,
		accessToken,
		expires,
		kind: "harness",
		location: filePath,
		writable: false,
		readOnly: true,
		managed: false,
		dedupeKey: email ? `email:${email.toLowerCase()}` : `token:${tokenDigest}`,
		identityKey: email ?? tokenFingerprint(accessToken),
	};
}

/**
 * Safely read and validate the read-only Colab access-token JSON file.
 * Enforces regular file (`O_NOFOLLOW` + `fstat`), strict mode `0600`, and
 * bounded size before parsing. Never echoes paths or contents in errors.
 * @param {string} filePath
 * @param {{ configured?: boolean }} [options]
 * @returns {Array<ReturnType<typeof parseTokenEntry>>}
 */
export function readColabTokenFile(filePath, { configured = false } = {}) {
	let fd = null;
	try {
		const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
		try {
			fd = openSync(filePath, flags);
		} catch (error) {
			if (error?.code === "ENOENT") {
				if (configured) throw new Error(COLAB_SAFE_ERRORS.FILE_NOT_FOUND);
				return [];
			}
			if (error?.code === "ELOOP" || error?.code === "EISDIR") {
				throw new Error(COLAB_SAFE_ERRORS.NOT_REGULAR_FILE);
			}
			throw new Error(COLAB_SAFE_ERRORS.MALFORMED_FILE);
		}
		const stats = fstatSync(fd);
		if (!stats.isFile()) {
			throw new Error(COLAB_SAFE_ERRORS.NOT_REGULAR_FILE);
		}
		if ((stats.mode & 0o777) !== 0o600) {
			throw new Error(COLAB_SAFE_ERRORS.BAD_MODE);
		}
		if (stats.size <= 0 || stats.size > MAX_TOKEN_FILE_BYTES) {
			throw new Error(COLAB_SAFE_ERRORS.MALFORMED_FILE);
		}
		let parsed;
		try {
			parsed = JSON.parse(readFileSync(fd, "utf8"));
		} catch {
			throw new Error(COLAB_SAFE_ERRORS.MALFORMED_FILE);
		}
		const root = plainObject(parsed);
		if (!root) throw new Error(COLAB_SAFE_ERRORS.MALFORMED_FILE);
		if (Array.isArray(root.accounts)) {
			return root.accounts.map((entry, index) => parseTokenEntry(entry, index, filePath));
		}
		return [parseTokenEntry(root, 0, filePath)];
	} finally {
		if (fd !== null) {
			try { closeSync(fd); } catch { /* already closed */ }
		}
	}
}

/** @param {string} filePath */
function pathExists(filePath) {
	try {
		lstatSync(filePath);
		return true;
	} catch {
		return false;
	}
}

/**
 * Resolve a destination path through existing parent symlinks so a symlinked
 * parent alias pointing at the same file is detected without creating files.
 * @param {string} filePath
 * @returns {string}
 */
function canonicalDestination(filePath) {
	const resolved = resolve(filePath);
	try {
		return realpathSync(resolved);
	} catch {
		try {
			return join(realpathSync(dirname(resolved)), basename(resolved));
		} catch {
			return resolved;
		}
	}
}

/**
 * Whether two file paths refer to the same destination (including via a
 * symlinked parent directory).
 * @param {string} left
 * @param {string} right
 * @returns {boolean}
 */
function sameDestination(left, right) {
	return canonicalDestination(left) === canonicalDestination(right);
}

/** @param {Response} response */
function isRedirectResponse(response) {
	return response?.type === "opaqueredirect"
		|| (typeof response?.status === "number" && response.status >= 300 && response.status < 400);
}

/**
 * Optional Google Colab subscription tier lookup (`v1beta/subscription`).
 * Any failure (HTTP error, redirect, timeout, network, malformed JSON, unknown
 * tier) returns null so it can never fail a successful compute-unit balance.
 * @param {string} accessToken
 * @param {{ fetchFn?: typeof fetch, timeoutMs?: number }} [options]
 * @returns {Promise<string | null>}
 */
export async function fetchColabSubscriptionTier(accessToken, options = {}) {
	const fetchFn = options.fetchFn ?? fetch;
	const timeoutMs = options.timeoutMs ?? COLAB_TIMEOUT_MS;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const response = await fetchFn(COLAB_SUBSCRIPTION_URL, {
			method: "GET",
			redirect: "manual",
			headers: {
				Authorization: `Bearer ${accessToken}`,
				Accept: "application/json",
			},
			signal: controller.signal,
		});
		if (isRedirectResponse(response) || !response?.ok) {
			await response?.body?.cancel?.().catch(() => {});
			return null;
		}
		const text = await response.text();
		if (text.length > MAX_RESPONSE_BYTES) return null;
		const parsed = plainObject(JSON.parse(stripColabXssiPrefix(text)));
		if (!parsed) return null;
		const rawTier = typeof parsed.tier === "string"
			? parsed.tier
			: typeof parsed.subscriptionTier === "string" ? parsed.subscriptionTier : null;
		return formatColabPlanLabel(rawTier) ? rawTier.trim() : null;
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Fetch Colab compute-unit balance from the fixed `ccu-info` endpoint, then
 * optionally query `v1beta/subscription` for the allowlisted plan tier.
 * Refuses redirects, enforces a bounded timeout, strips optional XSSI prefix,
 * validates finite nonnegative numeric `currentBalance`, and never echoes raw
 * response bodies or credentials.
 * @param {string} accessToken
 * @param {{ fetchFn?: typeof fetch, now?: () => number, sleep?: Function, timeoutMs?: number }} [options]
 * @returns {Promise<{ usage?: { currentBalance: number }, subscriptionTier?: string, error?: string, rateLimited?: true, retryAt?: number }>}
 */
export async function fetchColabUsage(accessToken, options = {}) {
	const fetchFn = options.fetchFn ?? fetch;
	const now = options.now ?? Date.now;
	const timeoutMs = options.timeoutMs ?? COLAB_TIMEOUT_MS;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const response = await sendWithRateLimitRetry(
			() => fetchFn(COLAB_CCU_INFO_URL, {
				method: "GET",
				redirect: "manual",
				headers: {
					Authorization: `Bearer ${accessToken}`,
					Accept: "application/json",
					"X-Colab-Client-Agent": COLAB_CLIENT_AGENT,
				},
				signal: controller.signal,
			}),
			{ sleep: options.sleep, now, signal: controller.signal },
		);
		if (isRedirectResponse(response)) {
			await response.body?.cancel?.().catch(() => {});
			return { error: COLAB_SAFE_ERRORS.REDIRECT };
		}
		if (response.status === 429) {
			const retryAt = retryAtFromResponse(response, now());
			await response.body?.cancel?.().catch(() => {});
			return {
				error: rateLimitMessage(retryAt, now(), "Colab quota service returned HTTP 429"),
				...rateLimitFields(retryAt),
			};
		}
		if (response.status === 401 || response.status === 403) {
			await response.body?.cancel?.().catch(() => {});
			return { error: COLAB_SAFE_ERRORS.AUTH };
		}
		if (!response.ok) {
			await response.body?.cancel?.().catch(() => {});
			return { error: `Colab quota service returned HTTP ${response.status}` };
		}
		const text = await response.text();
		if (text.length > MAX_RESPONSE_BYTES) {
			return { error: COLAB_SAFE_ERRORS.INVALID_RESPONSE };
		}
		let parsed;
		try {
			parsed = JSON.parse(stripColabXssiPrefix(text));
		} catch {
			return { error: COLAB_SAFE_ERRORS.INVALID_RESPONSE };
		}
		const body = plainObject(parsed);
		if (!body || formatCanonicalDecimal(body.currentBalance) === null) {
			return { error: COLAB_SAFE_ERRORS.INVALID_RESPONSE };
		}
		const currentBalance = body.currentBalance === 0 ? 0 : body.currentBalance;
		const subscriptionTier = await fetchColabSubscriptionTier(accessToken, { fetchFn, timeoutMs });
		return {
			usage: { currentBalance },
			...(subscriptionTier ? { subscriptionTier } : {}),
		};
	} catch (error) {
		if (controller.signal.aborted || error?.name === "AbortError") {
			return { error: "Colab quota request timed out" };
		}
		return { error: "Colab quota request failed" };
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Build the read-only Google Colab provider adapter with injectable seams.
 * @param {{
 *   env?: NodeJS.ProcessEnv,
 *   home?: string,
 *   tokenFile?: string,
 *   fetchFn?: typeof fetch,
 *   now?: () => number,
 *   sleep?: Function,
 *   timeoutMs?: number,
 *   usageCache?: { get: Function, set: Function },
 * }} [deps]
 */
export function createColabProvider(deps = {}) {
	const persistentCache = resolveUsageCache("colab", deps);
	const memoryCache = new Map();
	const now = () => (deps.now ? deps.now() : Date.now());
	const envOf = () => deps.env ?? process.env;
	const homeOf = () => deps.home ?? homedir();
	const resolveFile = () => {
		if (typeof deps.tokenFile === "string" && deps.tokenFile.trim()) {
			return { path: resolve(deps.tokenFile.trim()), configured: true };
		}
		return resolveColabTokenFile(envOf(), homeOf());
	};
	const cacheFor = tokenPath => {
		if (deps.usageCache) return deps.usageCache;
		const cacheEnv = deps.home ? (deps.env ?? {}) : envOf();
		const cachePath = resolveUsageCacheFile(cacheEnv, homeOf(), "colab");
		if (sameDestination(tokenPath, cachePath) || sameDestination(tokenPath, `${cachePath}.lock`)) {
			return memoryCache;
		}
		return persistentCache;
	};

	return {
		id: "colab",
		name: "Colab",
		async discoverSources() {
			const { path, configured } = resolveFile();
			try {
				const accounts = readColabTokenFile(path, { configured });
				const tokens = new Set(accounts.map(account => account.accessToken));
				return accounts.map(account => ({
					provider: "colab",
					label: sanitizeText(account.label, 80, tokens) ?? "default",
					kind: account.kind,
					location: account.location,
					identityKey: account.identityKey == null ? null : sanitizeText(account.identityKey, 254, tokens),
					writable: false,
				}));
			} catch {
				if (!configured && !pathExists(path)) return [];
				return [{
					provider: "colab",
					label: "default",
					kind: "harness",
					location: path,
					identityKey: null,
					writable: false,
				}];
			}
		},
		async discoverAccounts() {
			const { path, configured } = resolveFile();
			const physical = readColabTokenFile(path, { configured });
			const seen = new Set();
			return physical.filter(account => {
				if (seen.has(account.dedupeKey)) return false;
				seen.add(account.dedupeKey);
				return true;
			});
		},
		async fetch(account, ctx = {}) {
			const at = ctx.now instanceof Date ? ctx.now.getTime() : typeof ctx.now === "number" ? ctx.now : now();
			if (!account?.accessToken || isHardExpired(account.accessToken, account.expires, at)) {
				return { error: COLAB_SAFE_ERRORS.EXPIRED };
			}
			const result = await fetchColabUsage(account.accessToken, {
				fetchFn: deps.fetchFn,
				now: () => at,
				sleep: deps.sleep,
				timeoutMs: deps.timeoutMs,
			});
			const tokenPath = typeof account.location === "string" && account.location
				? account.location
				: resolveFile().path;
			return withLastGoodUsage(result, {
				key: usageCacheKey("colab", account.accessToken),
				cache: cacheFor(tokenPath),
				now: at,
				normalize: (good, date) => normalizeColabAccount(account, good, date),
			});
		},
		normalize: normalizeColabAccount,
		async login() {
			throw new Error("Colab accounts are read-only; configure a mode 0600 JSON file at COLAB_ACCESS_TOKEN_FILE or ~/.config/shuvquota/colab-access-token.json");
		},
	};
}

export const colab = createColabProvider();
