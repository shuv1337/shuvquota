/**
 * Read-only Google Colab compute-unit balance adapter.
 *
 * Reads access token JSON from a user-managed, regular, mode 0600 file at
 * `COLAB_ACCESS_TOKEN_FILE` (path only — never reads secrets from env/args) or
 * the default `$XDG_CONFIG_HOME/shuvquota/colab-access-token.json`
 * (`~/.config/shuvquota/colab-access-token.json`). When `COLAB_ACCESS_TOKEN_FILE`
 * is not explicitly set (and `SHUVQUOTA_DISABLE_COLAB_KEYRING !== "1"`), also
 * discovers `google-colab-cli`'s OS keyring entry read-only (`secret-tool` on
 * Linux, `security` on macOS). Never writes files or keyrings, refreshes,
 * mints tokens, touches ADC, or invokes the `colab` CLI.
 *
 * Protocol proof:
 *  - GET https://colab.research.google.com/tun/m/ccu-info?authuser=0
 *    (googlecolab/google-colab-cli consumption.py)
 *  - Optional GET https://colaboratory.googleapis.com/v1beta/subscription
 *    (Colab REST v1beta TopLevel/getSubscription)
 */

import { execFile } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { promisify } from "node:util";
import {
	COLAB_SAFE_ERRORS,
	formatCanonicalDecimal,
	maskEmail,
	normalizeColabAccount,
	sanitizeText,
} from "../snapshot.js";
import { formatColabPlanLabel } from "../plans.js";
import { rateLimitFields, rateLimitMessage, retryAtFromResponse, sendWithRateLimitRetry } from "../rate-limit.js";
import { COLAB_ACCESS_TOKEN_ENV, resolveColabTokenFile } from "../usage-cache.js";
import { isHardExpired, resolveUsageCache, tokenFingerprint, usageCacheKey, withLastGoodUsage } from "./_util.js";

export const COLAB_CCU_INFO_URL = "https://colab.research.google.com/tun/m/ccu-info?authuser=0";
export const COLAB_SUBSCRIPTION_URL = "https://colaboratory.googleapis.com/v1beta/subscription";
export const COLAB_CLIENT_AGENT = "colab-cli";
export const COLAB_TIMEOUT_MS = 15000;
export const COLAB_KEYRING_LOCATION = "keyring:google-colab-cli";
export const COLAB_KEYRING_SERVICE = "google-colab-cli";
export const COLAB_KEYRING_USERNAME = "oauth_token";
export const COLAB_DISABLE_KEYRING_ENV = "SHUVQUOTA_DISABLE_COLAB_KEYRING";
export const COLAB_KEYRING_TIMEOUT_MS = 2000;
export { COLAB_ACCESS_TOKEN_ENV, resolveColabTokenFile };

const execFileAsync = promisify(execFile);
const MAX_TOKEN_FILE_BYTES = 64 * 1024;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const GPU_LABEL_RE = /^[A-Za-z0-9._-]{1,24}$/;
const MAX_ELIGIBLE_GPUS = 8;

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

/**
 * Read the raw JSON credential written by `google-colab-cli` from the OS
 * keyring (`secret-tool` on Linux, `security` on macOS). Strictly read-only;
 * returns null on unsupported platforms, missing tools, locked keyrings,
 * timeouts, or empty output without throwing or leaking secrets.
 * @param {{ execFileFn?: Function, platform?: string }} [options]
 * @returns {Promise<string | null>}
 */
export async function readColabKeyring(options = {}) {
	const platform = options.platform ?? process.platform;
	const exec = options.execFileFn ?? execFileAsync;
	let command;
	let args;
	if (platform === "linux") {
		command = "secret-tool";
		args = ["lookup", "service", COLAB_KEYRING_SERVICE, "username", COLAB_KEYRING_USERNAME];
	} else if (platform === "darwin") {
		command = "security";
		args = ["find-generic-password", "-s", COLAB_KEYRING_SERVICE, "-a", COLAB_KEYRING_USERNAME, "-w"];
	} else {
		return null;
	}
	try {
		const { stdout } = await exec(command, args, {
			encoding: "utf8",
			timeout: COLAB_KEYRING_TIMEOUT_MS,
			maxBuffer: MAX_TOKEN_FILE_BYTES,
			shell: false,
		});
		return typeof stdout === "string" && stdout.trim() ? stdout : null;
	} catch {
		return null;
	}
}

/**
 * Parse and validate a `google-colab-cli` keyring JSON payload into a
 * read-only harness account entry, or return null when empty/malformed.
 * @param {unknown} raw
 */
export function parseColabKeyringEntry(raw) {
	if (typeof raw !== "string") return null;
	const trimmed = raw.trim();
	if (!trimmed || Buffer.byteLength(raw, "utf8") > MAX_TOKEN_FILE_BYTES) return null;
	let parsed;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return null;
	}
	const root = plainObject(parsed);
	if (!root) return null;
	const rawToken = typeof root.token === "string"
		? root.token
		: typeof root.accessToken === "string"
			? root.accessToken
			: typeof root.access_token === "string" ? root.access_token : null;
	const accessToken = rawToken ? rawToken.trim() : "";
	if (!accessToken || CONTROL_CHAR_RE.test(accessToken)) return null;
	let expires = null;
	try {
		expires = parseOptionalExpiry(root);
	} catch {
		return null;
	}
	const candidateEmail = [root.email, root.account].find(value => typeof value === "string" && maskEmail(value));
	const email = candidateEmail ? sanitizeText(candidateEmail, 254) : null;
	const tokenDigest = createHash("sha256").update(accessToken).digest("hex");
	return {
		provider: "colab",
		label: "colab-cli",
		email,
		accessToken,
		expires,
		kind: "harness",
		location: COLAB_KEYRING_LOCATION,
		writable: false,
		readOnly: true,
		managed: false,
		dedupeKey: email ? `email:${email.toLowerCase()}` : `token:${tokenDigest}`,
		identityKey: email ?? tokenFingerprint(accessToken),
	};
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
 * Extract allowlisted GPU accelerator labels from `ccu-info.eligibleGpus`.
 * @param {unknown} value
 * @returns {string[]}
 */
function parseEligibleGpus(value) {
	if (!Array.isArray(value)) return [];
	const seen = new Set();
	const out = [];
	for (const item of value) {
		if (typeof item !== "string") continue;
		const label = item.trim();
		if (!GPU_LABEL_RE.test(label) || seen.has(label)) continue;
		seen.add(label);
		out.push(label);
		if (out.length >= MAX_ELIGIBLE_GPUS) break;
	}
	return out;
}

/**
 * Fetch Colab compute-unit balance from the fixed `ccu-info` endpoint, then
 * optionally query `v1beta/subscription` for the allowlisted plan tier.
 * Refuses redirects, enforces a bounded timeout, strips optional XSSI prefix,
 * validates finite nonnegative numeric `currentBalance`, and never echoes raw
 * response bodies or credentials.
 * @param {string} accessToken
 * @param {{ fetchFn?: typeof fetch, now?: () => number, sleep?: Function, timeoutMs?: number }} [options]
 * @returns {Promise<{ usage?: { currentBalance: number, consumptionRateHourly?: number, eligibleGpus?: string[] }, subscriptionTier?: string, error?: string, rateLimited?: true, retryAt?: number }>}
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
		const consumptionRateHourly = typeof body.consumptionRateHourly === "number"
			&& Number.isFinite(body.consumptionRateHourly)
			&& body.consumptionRateHourly > 0
			&& formatCanonicalDecimal(body.consumptionRateHourly) !== null
			? body.consumptionRateHourly
			: null;
		const eligibleGpus = parseEligibleGpus(body.eligibleGpus);
		const subscriptionTier = await fetchColabSubscriptionTier(accessToken, { fetchFn, timeoutMs });
		const usage = {
			currentBalance,
			...(consumptionRateHourly !== null ? { consumptionRateHourly } : {}),
			...(eligibleGpus.length > 0 ? { eligibleGpus } : {}),
		};
		return {
			usage,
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
 *   readKeyring?: (() => Promise<string | null>) | false,
 *   fetchFn?: typeof fetch,
 *   now?: () => number,
 *   sleep?: Function,
 *   timeoutMs?: number,
 *   usageCache?: { get: Function, set: Function },
 * }} [deps]
 */
export function createColabProvider(deps = {}) {
	const usageCache = resolveUsageCache("colab", deps);
	const now = () => (deps.now ? deps.now() : Date.now());
	const envOf = () => deps.env ?? process.env;
	const homeOf = () => deps.home ?? homedir();
	const hasInjectedDeps = Object.keys(deps).length > 0;
	const keyringReader = deps.readKeyring === false || deps.readKeyring === null
		? null
		: typeof deps.readKeyring === "function"
			? deps.readKeyring
			: hasInjectedDeps ? null : readColabKeyring;
	const resolveFile = () => {
		if (typeof deps.tokenFile === "string" && deps.tokenFile.trim()) {
			return { path: resolve(deps.tokenFile.trim()), configured: true };
		}
		return resolveColabTokenFile(envOf(), homeOf());
	};
	const discoverKeyringAccount = async configured => {
		if (configured || !keyringReader) return null;
		if (envOf()?.[COLAB_DISABLE_KEYRING_ENV] === "1") return null;
		try {
			return parseColabKeyringEntry(await keyringReader());
		} catch {
			return null;
		}
	};

	return {
		id: "colab",
		name: "Colab",
		async discoverSources() {
			const { path, configured } = resolveFile();
			const keyringAccount = await discoverKeyringAccount(configured);
			const sources = [];
			const tokens = new Set();
			if (keyringAccount?.accessToken) tokens.add(keyringAccount.accessToken);
			try {
				const accounts = readColabTokenFile(path, { configured });
				for (const account of accounts) {
					if (account.accessToken) tokens.add(account.accessToken);
				}
				for (const account of accounts) {
					sources.push({
						provider: "colab",
						label: sanitizeText(account.label, 80, tokens) ?? "default",
						kind: account.kind,
						location: account.location,
						identityKey: account.identityKey == null ? null : sanitizeText(account.identityKey, 254, tokens),
						writable: false,
					});
				}
			} catch {
				if (configured || pathExists(path)) {
					sources.push({
						provider: "colab",
						label: "default",
						kind: "harness",
						location: path,
						identityKey: null,
						writable: false,
					});
				}
			}
			if (keyringAccount) {
				sources.push({
					provider: "colab",
					label: sanitizeText(keyringAccount.label, 80, tokens) ?? "colab-cli",
					kind: keyringAccount.kind,
					location: keyringAccount.location,
					identityKey: keyringAccount.identityKey == null ? null : sanitizeText(keyringAccount.identityKey, 254, tokens),
					writable: false,
				});
			}
			return sources;
		},
		async discoverAccounts() {
			const { path, configured } = resolveFile();
			const physical = readColabTokenFile(path, { configured });
			const keyringAccount = await discoverKeyringAccount(configured);
			if (keyringAccount) physical.push(keyringAccount);
			const seenEmails = new Set();
			const seenTokens = new Set();
			return physical.filter(account => {
				const emailKey = typeof account.email === "string" && account.email
					? account.email.toLowerCase()
					: null;
				const tokenKey = createHash("sha256").update(account.accessToken).digest("hex");
				if ((emailKey && seenEmails.has(emailKey)) || seenTokens.has(tokenKey)) {
					return false;
				}
				if (emailKey) seenEmails.add(emailKey);
				seenTokens.add(tokenKey);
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
			if (account.location !== COLAB_KEYRING_LOCATION) {
				const tokenPath = typeof account.location === "string" && account.location
					? account.location
					: resolveFile().path;
				usageCache.protect?.(tokenPath);
			}
			return withLastGoodUsage(result, {
				key: usageCacheKey("colab", account.accessToken),
				cache: usageCache,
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
