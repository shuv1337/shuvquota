/**
 * Claude OAuth usage API fetch and result deduplication.
 * Depends on: lib/constants.js, lib/paths.js, lib/claude-accounts.js,
 * lib/claude-identity.js, lib/claude-limit-resets.js
 *
 * OAuth only. The v1 browser-cookie path — Chrome safe-storage decryption, the
 * sqlite3 cookie dump, `sk-ant-` session keys, and the cookie/bearer fallback
 * ladder against the web API — is gone. Harness OAuth tokens are read-only:
 * an expired one is reported as needing re-enrollment, never refreshed here.
 */

import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
	CLAUDE_CREDENTIALS_PATH,
	CLAUDE_MULTI_ACCOUNT_PATHS,
	CLAUDE_TIMEOUT_MS,
	CLAUDE_RESET_TIMEOUT_MS,
	CLAUDE_OAUTH_USAGE_URL,
	CLAUDE_OAUTH_VERSION,
	CLAUDE_OAUTH_BETA,
} from "./constants.js";
import { getClaudeUserAgent } from "./claude-identity.js";
import { claudeLimitResetStatus, claudeUsageRoot, withClaudeLimitResetStatus } from "./claude-limit-resets.js";
import { readClaudeCodeAccountHint } from "./claude-profile.js";
import { getOpencodeAuthPath } from "./paths.js";
import { loadClaudeAccountsFromFile } from "./claude-accounts.js";

/**
 * Read the Claude Code OAuth credential, if it can reach the usage API.
 * @returns {object[]}
 */
export function loadClaudeOAuthFromClaudeCode() {
	const credentialsPath = process.env.CLAUDE_CREDENTIALS_PATH || CLAUDE_CREDENTIALS_PATH;
	if (!existsSync(credentialsPath)) return [];

	try {
		const raw = readFileSync(credentialsPath, "utf-8");
		const parsed = JSON.parse(raw);
		const oauth = parsed?.claudeAiOauth ?? parsed?.claude_ai_oauth;

		if (!oauth?.accessToken) return [];

		// Check if token has user:profile scope (required for usage API)
		const scopes = oauth.scopes ?? [];
		if (!scopes.includes("user:profile")) {
			return [];
		}

		return [{
			label: "claude-code",
			accessToken: oauth.accessToken,
			refreshToken: oauth.refreshToken,
			expiresAt: oauth.expiresAt,
			subscriptionType: oauth.subscriptionType,
			rateLimitTier: oauth.rateLimitTier,
			scopes,
			source: credentialsPath,
			// ~/.claude.json describes the default credential file, not an override.
			identityHint: credentialsPath === CLAUDE_CREDENTIALS_PATH ? readClaudeCodeAccountHint() : null,
		}];
	} catch {
		return [];
	}
}

/** shuvcode's credential database (it migrated Claude out of auth.json). */
export function getShuvcodeDbPath() {
	return process.env.CLAUDE_SHUVCODE_DB_PATH
		|| join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "shuvcode", "opencode.db");
}

/**
 * Read Anthropic OAuth rows from a shuvcode/OpenCode credential database.
 * Read-only; the harness owns and refreshes them.
 * @param {string} path
 * @param {string} label - Base card label; later rows get `-2`, `-3`, ...
 * @param {{ DatabaseSync?: Function }} [options]
 * @returns {Promise<object[] | null>} null when there is no readable credential table
 */
async function readClaudeIntegrationDb(path, label, options = {}) {
	if (!path || !existsSync(path)) return null;
	let DatabaseSync = options.DatabaseSync;
	if (!DatabaseSync) {
		try { ({ DatabaseSync } = await import("node:sqlite")); } catch { return null; }
	}
	let database;
	try {
		database = new DatabaseSync(path, { readOnly: true });
		const table = database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'credential'").get();
		if (!table) return null;
		const rows = database.prepare(
			"SELECT value, label FROM credential WHERE integration_id = ? ORDER BY time_updated DESC",
		).all("anthropic");
		return rows.flatMap(row => {
			let value = row.value;
			try { if (typeof value === "string") value = JSON.parse(value); } catch { return []; }
			if (value?.type !== "oauth" || typeof value.access !== "string" || !value.access) return [];
			// The harness labels logins with the account email; keep it as a hint.
			const email = typeof row.label === "string" && /^[^\s@]+@[^\s@]+$/.test(row.label) ? row.label : null;
			return [{ accessToken: value.access, refreshToken: value.refresh, expiresAt: value.expires, source: path,
				...(email ? { email } : {}) }];
		}).map((account, index) => ({ label: index ? `${label}-${index + 1}` : label, ...account }));
	} catch {
		return null;
	} finally {
		try { database?.close(); } catch { /* already closed */ }
	}
}

/**
 * Read shuvcode's Anthropic OAuth credentials. Node versions without
 * node:sqlite return an empty list.
 * @param {string} [path]
 * @param {{ DatabaseSync?: Function }} [options]
 * @returns {Promise<object[]>}
 */
export async function loadClaudeOAuthFromShuvcode(path = getShuvcodeDbPath(), options = {}) {
	return (await readClaudeIntegrationDb(path, "shuvcode", options)) ?? [];
}

/**
 * Read OpenCode's Claude login. Once OpenCode keeps credentials in its
 * database, its auth.json is a migration leftover and is ignored; without a
 * readable credential table, auth.json is still the source.
 * @param {{ dbPath?: string, DatabaseSync?: Function }} [options]
 * @returns {Promise<object[]>}
 */
export async function loadClaudeOAuthFromOpenCodeStores(options = {}) {
	const dbPath = options.dbPath ?? join(dirname(getOpencodeAuthPath()), "opencode.db");
	return (await readClaudeIntegrationDb(dbPath, "opencode", options)) ?? loadClaudeOAuthFromOpenCode();
}

/**
 * Load Claude OAuth account from OpenCode auth.json
 * @returns {Array<{ label: string, accessToken: string, refreshToken?: string, expiresAt?: number, source: string }>}
 */
export function loadClaudeOAuthFromOpenCode() {
	const authPath = getOpencodeAuthPath();
	if (!existsSync(authPath)) return [];

	try {
		const raw = readFileSync(authPath, "utf-8");
		const parsed = JSON.parse(raw);
		const anthropic = parsed?.anthropic;

		if (!anthropic?.access) return [];

		return [{
			label: "opencode",
			accessToken: anthropic.access,
			refreshToken: anthropic.refresh,
			expiresAt: anthropic.expires,
			source: authPath,
		}];
	} catch {
		return [];
	}
}

/**
 * Load Claude OAuth accounts from environment variable
 * Format: JSON array with { label, accessToken, refreshToken?, ... }
 * @returns {Array<{ label: string, accessToken: string, ... }>}
 */
export function loadClaudeOAuthFromEnv() {
	const envAccounts = process.env.CLAUDE_OAUTH_ACCOUNTS;
	if (!envAccounts) return [];

	try {
		const parsed = JSON.parse(envAccounts);
		const accounts = Array.isArray(parsed) ? parsed : parsed?.accounts ?? [];
		return accounts
			.filter(a => a?.label && a?.accessToken)
			.map(a => ({ ...a, source: "env:CLAUDE_OAUTH_ACCOUNTS" }));
	} catch {
		return [];
	}
}

/**
 * Deduplicate Claude OAuth accounts by refresh token
 * This handles the case where the same Claude account is sourced from multiple files
 * (e.g., claude-code and opencode both storing the same credentials)
 *
 * We use refreshToken because:
 * - Access tokens change on refresh, but refresh tokens stay constant
 * - Two entries with same refresh token are the same underlying account
 * @param {Array<{accessToken: string, refreshToken?: string, ...}>} accounts - Array of accounts
 * @returns {Array<{accessToken: string, ...}>} Deduplicated accounts
 */
export function deduplicateClaudeOAuthAccounts(accounts) {
	const seenTokens = new Set();
	return accounts.filter(account => {
		if (!account.accessToken) return true; // Keep accounts without token (shouldn't happen)
		// Use refresh token if available (stays constant), otherwise fall back to access token
		const tokenKey = account.refreshToken
			? account.refreshToken.substring(0, 50)
			: account.accessToken.substring(0, 50);
		if (seenTokens.has(tokenKey)) return false;
		seenTokens.add(tokenKey);
		return true;
	});
}

/**
 * Fingerprint a usage payload by utilization values only.
 * Reset times are excluded since they differ by milliseconds between calls.
 * @param {object | null} usage
 * @returns {string}
 */
export function buildClaudeUsageFingerprint(usage) {
	if (!usage || typeof usage !== "object") return "null";

	const legacyParts = [
		usage.five_hour?.utilization ?? "null",
		usage.seven_day?.utilization ?? "null",
		usage.seven_day_opus?.utilization ?? "null",
		usage.seven_day_sonnet?.utilization ?? "null",
		usage.seven_day_fable?.utilization ?? "null",
	];

	const limits = Array.isArray(usage.limits)
		? usage.limits.map(limit => {
			const model = limit?.scope?.model;
			const modelName = typeof model === "string"
				? model
				: model?.display_name ?? model?.displayName ?? model?.name ?? model?.id ?? "";
			const surface = limit?.scope?.surface;
			const surfaceName = typeof surface === "string"
				? surface
				: surface?.display_name ?? surface?.displayName ?? surface?.name ?? surface?.id ?? "";
			const percent = limit?.percent ?? limit?.utilization ?? limit?.used_percent ?? "null";
			return [limit?.kind ?? "", limit?.group ?? "", modelName, surfaceName, percent].join(":");
		}).sort()
		: [];

	return `${legacyParts.join("|")}|limits=${limits.join(";")}`;
}

/**
 * Drop results that describe the same account reached through different tokens.
 * @param {Array<{success?: boolean, usage?: object}>} results
 * @returns {Array<object>}
 */
export function deduplicateClaudeResultsByUsage(results) {
	const seen = new Set();
	return results.filter(result => {
		if (!result.success || !result.usage) return true; // Keep errors/failures

		const fingerprint = buildClaudeUsageFingerprint(result.usage);

		if (seen.has(fingerprint)) return false;
		seen.add(fingerprint);
		return true;
	});
}

/**
 * Load all Claude OAuth accounts from all sources
 * Sources (in priority order):
 *   1. CLAUDE_OAUTH_ACCOUNTS env var
 *   2. ~/.claude-accounts.json (accounts with oauthToken field)
 *   3. ~/.claude/.credentials.json (Claude Code)       [skipped when local=true]
 *   4. ~/.local/share/opencode/auth.json (OpenCode)    [skipped when local=true]
 * Deduplicates by accessToken to prevent showing same account twice
 * @param {{ local?: boolean }} [options] - When local=true, skip harness auth files
 * @returns {Array<{ label: string, accessToken: string, refreshToken?: string, expiresAt?: number, subscriptionType?: string, rateLimitTier?: string, source: string }>}
 */
export function loadAllClaudeOAuthAccounts(options = {}) {
	const all = [];
	const seenLabels = new Set();

	// 1. Environment variable
	for (const account of loadClaudeOAuthFromEnv()) {
		if (!seenLabels.has(account.label)) {
			seenLabels.add(account.label);
			all.push(account);
		}
	}

	// 2. Multi-account file (accounts with oauthToken)
	// When SKU fields are missing, backfill from Claude Code credentials if the
	// refresh/access token matches (common after oauth import without plan metadata).
	const credentialSkuByRefresh = new Map();
	const credentialSkuByAccess = new Map();
	for (const cred of loadClaudeOAuthFromClaudeCode()) {
		if (cred.refreshToken) {
			credentialSkuByRefresh.set(cred.refreshToken, {
				subscriptionType: cred.subscriptionType ?? null,
				rateLimitTier: cred.rateLimitTier ?? null,
			});
		}
		if (cred.accessToken) {
			credentialSkuByAccess.set(cred.accessToken, {
				subscriptionType: cred.subscriptionType ?? null,
				rateLimitTier: cred.rateLimitTier ?? null,
			});
		}
	}
	for (const path of CLAUDE_MULTI_ACCOUNT_PATHS) {
		const accounts = loadClaudeAccountsFromFile(path);
		for (const account of accounts) {
			if (account.oauthToken && !seenLabels.has(account.label)) {
				seenLabels.add(account.label);
				const sku = (
					account.subscriptionType || account.rateLimitTier
						? null
						: credentialSkuByRefresh.get(account.oauthRefreshToken)
							?? credentialSkuByAccess.get(account.oauthToken)
							?? null
				);
				all.push({
					label: account.label,
					accessToken: account.oauthToken,
					// Pass through new OAuth metadata fields (optional, may be null for legacy accounts)
					refreshToken: account.oauthRefreshToken || null,
					expiresAt: account.oauthExpiresAt || null,
					scopes: account.oauthScopes || null,
					subscriptionType: account.subscriptionType || sku?.subscriptionType || null,
					rateLimitTier: account.rateLimitTier || sku?.rateLimitTier || null,
					planOverride: account.planOverride || null,
					source: account.source,
				});
			}
		}
	}

	// 3. Claude Code credentials (skip in local mode)
	if (!options.local) {
		for (const account of loadClaudeOAuthFromClaudeCode()) {
			if (!seenLabels.has(account.label)) {
				seenLabels.add(account.label);
				all.push(account);
			}
		}
	}

	// 4. OpenCode credentials (skip in local mode)
	if (!options.local) {
		for (const account of loadClaudeOAuthFromOpenCode()) {
			if (!seenLabels.has(account.label)) {
				seenLabels.add(account.label);
				all.push(account);
			}
		}
	}

	// 5. Deduplicate by accessToken (same account from multiple sources with different labels)
	return deduplicateClaudeOAuthAccounts(all);
}

/** Per-token `{ retryAt, strikes }`; strikes double the wait on repeated 429s. */
const usageCooldowns = new Map();
const RATE_LIMIT_COOLDOWN_MS = 5 * 60 * 1000;
const RATE_LIMIT_MAX_COOLDOWN_MS = 30 * 60 * 1000;
/** A 429 this long after the last cooldown ended starts over at the base wait. */
const RATE_LIMIT_STRIKE_MEMORY_MS = 60 * 60 * 1000;
const resetCooldowns = new Map();
const resetCache = new Map();
const RESET_CACHE_MS = 15 * 60 * 1000;

/** Wait 5, 10, 20, then 30 minutes for consecutive 429s, or longer if Retry-After asks. */
function cooldownDeadline(res, now, strikes = 1) {
	const header = res.headers?.get("retry-after");
	const seconds = header === null || header === undefined ? NaN : Number(header);
	const requestedAt = Number.isFinite(seconds) ? now + seconds * 1000 : Date.parse(header ?? "");
	const wait = Math.min(RATE_LIMIT_COOLDOWN_MS * 2 ** (strikes - 1), RATE_LIMIT_MAX_COOLDOWN_MS);
	return Math.max(now + wait, Number.isFinite(requestedAt) ? requestedAt : 0);
}

function rateLimitResult(retryAt, now) {
	return { success: false, status: 429, retryAt,
		error: `Rate limited; retry in ${Math.max(1, Math.ceil((retryAt - now) / 1000))} seconds` };
}

/** The usage read that also returns held reset grants (`cedar_ember`) and skips spend. */
const CLAUDE_USAGE_WITH_RESETS_URL = `${CLAUDE_OAUTH_USAGE_URL}?cedar_ember=1&skip_spend=1`;

/**
 * Fetch usage, respecting an account-specific cooldown after HTTP 429.
 * With `resets`, the same request also asks for held reset grants; that read
 * needs the Claude Code User-Agent, otherwise Anthropic answers
 * ineligible_reason: "surface". HTTP failures carry their `status`.
 * @param {string} accessToken - OAuth access token with user:profile scope
 * @param {{ resets?: boolean, fetchFn?: Function, now?: () => number }} [options]
 * @returns {Promise<{ success: boolean, data?: object, error?: string, status?: number, retryAt?: number }>}
 */
export async function fetchClaudeOAuthUsage(accessToken, options = {}) {
	const now = options.now?.() ?? Date.now();
	const key = createHash("sha256").update(accessToken).digest("hex");
	const cooldown = usageCooldowns.get(key);
	if (cooldown?.retryAt > now) return rateLimitResult(cooldown.retryAt, now);
	for (const [storedKey, entry] of usageCooldowns) {
		if (entry.retryAt + RATE_LIMIT_STRIKE_MEMORY_MS <= now) usageCooldowns.delete(storedKey);
	}
	const userAgent = options.resets ? await getClaudeUserAgent() : null;
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), CLAUDE_TIMEOUT_MS);

	try {
		const res = await (options.fetchFn ?? fetch)(options.resets ? CLAUDE_USAGE_WITH_RESETS_URL : CLAUDE_OAUTH_USAGE_URL, {
			method: "GET",
			headers: {
				Authorization: `Bearer ${accessToken}`,
				"anthropic-version": CLAUDE_OAUTH_VERSION,
				"anthropic-beta": CLAUDE_OAUTH_BETA,
				...(userAgent ? { "User-Agent": userAgent } : {}),
			},
			signal: controller.signal,
		});

		if (res.status === 429) {
			const strikes = (usageCooldowns.get(key)?.strikes ?? 0) + 1;
			const deadline = cooldownDeadline(res, now, strikes);
			usageCooldowns.set(key, { retryAt: deadline, strikes });
			await res.body?.cancel();
			return rateLimitResult(deadline, now);
		}
		if (!res.ok) {
			const body = await res.text().catch(() => "");
			return {
				success: false,
				status: res.status,
				error: `HTTP ${res.status}: ${body.slice(0, 200) || res.statusText}`,
			};
		}

		const data = await res.json();
		// Only a usage reading ends a run of 429s; a 200 without limits may be followed by one.
		if (hasUsageShape(data)) usageCooldowns.delete(key);
		return { success: true, data };
	} catch (err) {
		const message = err.name === "AbortError" ? "Request timed out" : err.message;
		return { success: false, error: message };
	} finally {
		clearTimeout(timeout);
	}
}

/**
 * Read only the held reset grants (Claude Code 2.1.319's status read), with a
 * short timeout and a 15-minute in-memory cache. Quota scans do not call this:
 * they get the grants from the usage read itself (`fetchClaudeUsageWithResets`).
 * No refresh or reset action is performed; any failure answers null.
 */
export async function fetchClaudeLimitResets(accessToken, options = {}) {
	const now = options.now?.() ?? Date.now();
	const key = createHash("sha256").update(accessToken).digest("hex");
	for (const [storedKey, entry] of resetCache) {
		if (entry.expiresAt <= now) resetCache.delete(storedKey);
	}
	for (const [storedKey, deadline] of resetCooldowns) {
		if (deadline <= now) resetCooldowns.delete(storedKey);
	}
	if (usageCooldowns.get(key)?.retryAt > now || resetCooldowns.get(key) > now) return null;
	if (resetCache.has(key)) return resetCache.get(key).value;
	const userAgent = await getClaudeUserAgent();
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), CLAUDE_RESET_TIMEOUT_MS);
	try {
		const res = await (options.fetchFn ?? fetch)(CLAUDE_USAGE_WITH_RESETS_URL, {
			method: "GET",
			headers: {
				Authorization: `Bearer ${accessToken}`,
				"anthropic-version": CLAUDE_OAUTH_VERSION,
				"anthropic-beta": CLAUDE_OAUTH_BETA,
				"User-Agent": userAgent,
			},
			signal: controller.signal,
		});
		if (res.status === 429) resetCooldowns.set(key, cooldownDeadline(res, now));
		if (!res.ok) {
			await res.body?.cancel();
			return null;
		}
		const value = claudeLimitResetStatus(await res.json());
		resetCache.set(key, { value, expiresAt: now + RESET_CACHE_MS });
		return value;
	} catch {
		return null;
	} finally {
		clearTimeout(timeout);
	}
}

/** True when a 200 body has the usage shape: any limit field, even a null one. */
function hasUsageShape(data) {
	const root = claudeUsageRoot(data);
	return Boolean(root) && Object.keys(root).some(field => /^(five_hour|fiveHour|seven_day|sevenDay|limits$)/.test(field));
}

/** A 4xx that refuses the request itself: not the credential (401/403), a timeout (408) or the rate (429). */
function refusesRequest(result) {
	return !result.success && result.status >= 400 && result.status < 500 && ![401, 403, 408, 429].includes(result.status);
}

/**
 * Usage and held reset grants in one GET per scan. The plain usage read is
 * tried once, and only when the combined read is refused as a request or
 * answers 200 without the usage shape; never after a 429, 401/403, timeout or
 * network error. A reset status the combined read did return is never lost:
 * it is put into the plain reading, or returned as `resetStatus` beside a
 * plain read that failed or has no usage object.
 * @param {string} accessToken
 * @param {{ fetchFn?: Function, now?: () => number }} [options]
 * @returns {Promise<{ success: boolean, data?: object, error?: string, status?: number, retryAt?: number, resetStatus?: object }>}
 */
export async function fetchClaudeUsageWithResets(accessToken, options = {}) {
	const combined = await fetchClaudeOAuthUsage(accessToken, { ...options, resets: true });
	if (combined.success ? hasUsageShape(combined.data) : !refusesRequest(combined)) return combined;
	const plain = await fetchClaudeOAuthUsage(accessToken, { ...options, resets: false });
	const status = claudeLimitResetStatus(combined.data);
	if (!status || claudeLimitResetStatus(plain.data)) return plain;
	return claudeUsageRoot(plain.data)
		? { ...plain, data: withClaudeLimitResetStatus(plain.data, status) }
		: { ...plain, resetStatus: status };
}

/**
 * Query usage for a discovered Claude OAuth account.
 *
 * Read-only: these credentials belong to Claude Code, OpenCode, or the
 * environment, so an expired token is reported rather than refreshed. Owned
 * accounts are refreshed by the provider adapter before reaching this call.
 *
 * The check is hard expiry, not the refresh buffer: a token inside the buffer
 * is still accepted by the usage endpoint, and since nothing here can rotate
 * it, rejecting it early would report a failure the API would not have given.
 * @param {{ label: string, accessToken: string, expiresAt?: number | null }} account
 * @returns {Promise<{ success: boolean, label: string, source: string, usage?: object, error?: string }>}
 */
export async function fetchClaudeOAuthUsageForAccount(account) {
	const describe = extra => ({
		label: account.label,
		source: account.source,
		subscriptionType: account.subscriptionType,
		rateLimitTier: account.rateLimitTier,
		planOverride: account.planOverride ?? null,
		...extra,
	});

	if (typeof account.expiresAt === "number" && account.expiresAt <= Date.now()) {
		return describe({
			success: false,
			error: account.refreshToken
				? "OAuth token expired - refresh token cannot be rotated for a read-only credential, run 'claude /login'"
				: "OAuth token expired - refresh token missing, run 'claude /login'",
		});
	}

	const result = await fetchClaudeUsageWithResets(account.accessToken);
	if (!result.success) {
		return describe({ success: false, error: result.error });
	}
	return describe({ success: true, usage: result.data });
}
