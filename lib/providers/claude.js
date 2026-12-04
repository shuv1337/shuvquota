/**
 * Claude (Anthropic OAuth) provider adapter.
 * Depends on: lib/claude-accounts.js, lib/claude-tokens.js, lib/claude-usage.js,
 * lib/token-match.js, lib/providers/_util.js
 *
 * Managed rows use the Claude field aliases (oauthToken / oauthRefreshToken /
 * oauthExpiresAt). Claude Code, OpenCode, and env credentials are read-only:
 * an expired one is reported, never rotated. Claude has no account id, so
 * identity is the refresh token (constant across rotations); sources expose
 * only a fingerprint of it. Quota views then merge sessions that resolve to the
 * same Anthropic account (profile lookup, or Claude Code's local account
 * record); sessions whose account cannot be resolved stay separate.
 */

import { CLAUDE_MULTI_ACCOUNT_PATHS } from "../constants.js";
import { loadClaudeAccountsFromEnv, loadClaudeAccountsFromFile } from "../claude-accounts.js";
import { refreshClaudeToken, isClaudeOauthTokenExpiring } from "../claude-tokens.js";
import { loadClaudeOAuthFromClaudeCode, loadClaudeOAuthFromOpenCodeStores, loadClaudeOAuthFromShuvcode, loadClaudeOAuthFromEnv, fetchClaudeUsageWithResets } from "../claude-usage.js";
import { getManagedStorePath } from "../credential-store.js";
import { CLAUDE_TOKEN_FIELDS } from "../token-match.js";
import { normalizeClaudeAccount } from "../snapshot.js";
import { fetchClaudeProfileIdentity } from "../claude-profile.js";
import { createUsageCache } from "../claude-usage-cache.js";
import { defineProvider, isHardExpired, managedAccountBase, numberValue, readManaged, storeOptions, tokenFingerprint } from "./_util.js";

/**
 * Last successful usage per credential, shown (marked stale) while rate limited.
 * Persisted so one-shot runs can fall back to a reading from an earlier run.
 */
const lastGoodUsage = createUsageCache();
const LAST_GOOD_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** "45s", "12m", "3h 5m" */
function formatSpan(ms) {
	const minutes = Math.floor(Math.max(0, ms) / 60000);
	if (minutes < 1) return `${Math.max(1, Math.round(ms / 1000))}s`;
	if (minutes < 60) return `${minutes}m`;
	return `${Math.floor(minutes / 60)}h${minutes % 60 ? ` ${minutes % 60}m` : ""}`;
}

/**
 * Remember successful usage; on a 429, answer with the last good reading and a
 * stale notice instead of blanking the card. Other failures stay errors.
 * @param {object} result - `fetchClaudeUsageWithResets` result
 * @param {string | null} key - credential fingerprint
 * @param {Map<string, { data: object, at: number }>} cache
 * @param {number} now
 */
export function withLastGoodUsage(result, key, cache, now) {
	if (result.success) {
		if (key) cache.set(key, { data: result.data, at: now });
		return { usage: result.data };
	}
	const error = result.error ?? "Claude usage unavailable";
	const previous = key ? cache.get(key) : null;
	if (result.status !== 429 || !previous || now - previous.at > LAST_GOOD_MAX_AGE_MS) return { error };
	const retry = result.retryAt > now ? `; retrying in ${formatSpan(result.retryAt - now)}` : "";
	return { usage: previous.data, notice: `Rate limited; showing data from ${formatSpan(now - previous.at)} ago${retry}` };
}

/** Resolved identities by credential fingerprint; failures retry after a cooldown. */
const identityCache = new Map();
const IDENTITY_RETRY_MS = 5 * 60 * 1000;

/**
 * Resolve one session's Anthropic account: a verified profile lookup first,
 * then a local hint. Hard-expired tokens are never sent.
 */
async function resolveIdentity(account, lookup, cache, now) {
	const token = account.refresh ?? account.access;
	if (!token) return account.identityHint ?? null;
	const cacheKey = tokenFingerprint(token);
	const cached = cache.get(cacheKey);
	if (cached?.identity) return cached.identity;
	const canQuery = lookup && account.access && !isHardExpired(account.access, account.expires, now)
		&& !(cached && cached.retryAt > now);
	if (canQuery) {
		const identity = await lookup(account.access);
		cache.set(cacheKey, identity ? { identity } : { retryAt: now + IDENTITY_RETRY_MS });
		if (identity) return identity;
	}
	return account.identityHint ?? null;
}

/**
 * Collapse sessions that belong to the same Anthropic account. The first
 * managed session wins its group (discovery lists managed rows first).
 * Unresolved sessions are kept, except a hard-expired external one whose
 * email matches another card.
 * @param {object[]} local
 * @param {{ lookup: ((access: string) => Promise<{ key: string, email: string | null } | null>) | null, cache: Map<string, object>, now: number }} options
 */
export async function mergeClaudeAccountsByIdentity(local, { lookup, cache, now }) {
	const identities = await Promise.all(local.map(account => resolveIdentity(account, lookup, cache, now)));
	const out = [];
	const byKey = new Map();
	const stale = [];
	local.forEach((account, index) => {
		const identity = identities[index];
		if (!identity) {
			if (!account.managed && account.email && isHardExpired(account.access, account.expires, now)) stale.push(out.length);
			out.push(account);
			return;
		}
		const existing = byKey.get(identity.key);
		if (existing !== undefined) {
			const kept = out[existing];
			if (!kept.email && (account.email || identity.email)) out[existing] = { ...kept, email: account.email || identity.email };
			return;
		}
		byKey.set(identity.key, out.length);
		out.push(account.email || !identity.email ? account : { ...account, email: identity.email });
	});
	// An expired external session that cannot be looked up only shows an error;
	// drop it when a usable card already carries the same account email.
	const emailOf = account => account.email?.toLowerCase() ?? null;
	const covered = new Set(out.filter((_, index) => !stale.includes(index)).map(emailOf).filter(Boolean));
	return out.filter((account, index) => !stale.includes(index) || !covered.has(emailOf(account)));
}

/** Rows from claude-usage.js loaders (accessToken/refreshToken/expiresAt). */
function fromOauthRow(raw, kind) {
	return {
		label: raw.label, kind, source: raw.source, access: raw.accessToken ?? null,
		refresh: raw.refreshToken ?? null, expires: numberValue(raw.expiresAt),
		subscriptionType: raw.subscriptionType ?? null, rateLimitTier: raw.rateLimitTier ?? null,
		planOverride: raw.planOverride ?? null, identityHint: raw.identityHint ?? null,
		...(raw.email ? { email: raw.email } : {}),
	};
}

/** Rows from claude-accounts.js loaders (oauthToken/oauthRefreshToken/oauthExpiresAt). */
function fromStoreRow(raw, kind, source) {
	return {
		label: raw.label, kind, source, access: raw.oauthToken ?? null,
		refresh: raw.oauthRefreshToken ?? null, expires: numberValue(raw.oauthExpiresAt),
		subscriptionType: raw.subscriptionType ?? null, rateLimitTier: raw.rateLimitTier ?? null,
		planOverride: raw.planOverride ?? null,
	};
}

/** Every env/harness Claude credential, one row per physical location. */
async function loadExternal(opts) {
	const managedPath = getManagedStorePath("claude", opts);
	const out = [
		...loadClaudeOAuthFromEnv().map(raw => fromOauthRow(raw, "env")),
		...loadClaudeAccountsFromEnv().map(raw => fromStoreRow(raw, "env", "env:CLAUDE_ACCOUNTS")),
	];
	for (const path of CLAUDE_MULTI_ACCOUNT_PATHS) {
		if (path === managedPath) continue;
		out.push(...loadClaudeAccountsFromFile(path).map(raw => fromStoreRow(raw, "harness", path)));
	}
	out.push(...loadClaudeOAuthFromClaudeCode().map(raw => fromOauthRow(raw, "harness")));
	out.push(...(await loadClaudeOAuthFromShuvcode()).map(raw => fromOauthRow(raw, "harness")));
	out.push(...(await loadClaudeOAuthFromOpenCodeStores()).map(raw => fromOauthRow(raw, "harness")));
	return out;
}

/** Account record for an owned managed row. */
function fromManagedClaude(base, raw) {
	return {
		...base,
		email: raw.email ?? null,
		subscriptionType: raw.subscriptionType ?? null,
		rateLimitTier: raw.rateLimitTier ?? null,
		planOverride: raw.planOverride ?? null,
	};
}

/** @param {object} [deps] - Test injection seam; see _util.js `defineProvider`. */
export function createClaudeProvider(deps = {}) {
	const usageCache = deps.lastGoodUsage
		?? (deps.home || deps.env ? createUsageCache({ home: deps.home, env: deps.env ?? {} }) : lastGoodUsage);
	const provider = defineProvider({
		id: "claude",
		name: "Claude",
		fieldMap: CLAUDE_TOKEN_FIELDS,
		normalizeSnapshot: normalizeClaudeAccount,
		identityOf: account => account.refresh ?? account.access ?? null,
		identityKeyOf: account => tokenFingerprint(account.refresh ?? account.access),
		fromManaged: fromManagedClaude,
		external: loadExternal,
		// Injected credential fixtures never reach the network unless a lookup is injected too.
		remote: async (local, ctx, deps) => mergeClaudeAccountsByIdentity(local, {
			lookup: deps.fetchClaudeProfile
				?? (deps.external ? null : access => fetchClaudeProfileIdentity(access, { fetchFn: deps.fetchFn })),
			cache: deps.identityCache ?? identityCache,
			now: ctx?.now instanceof Date ? ctx.now.getTime() : typeof ctx?.now === "number" ? ctx.now : (deps.now?.() ?? Date.now()),
		}),
		isExpiring: tokens => isClaudeOauthTokenExpiring(numberValue(tokens.expires)),
		refresh: async tokens => {
			const refreshed = await refreshClaudeToken(tokens.refresh);
			if (!refreshed?.accessToken) return null;
			return {
				access: refreshed.accessToken,
				refresh: refreshed.refreshToken ?? tokens.refresh,
				expires: Date.now() + refreshed.expiresIn * 1000,
			};
		},
		fetchUsage: async account => {
			const result = await fetchClaudeUsageWithResets(account.access);
			const token = account.refresh ?? account.access;
			return withLastGoodUsage(result, token ? tokenFingerprint(token) : null,
				usageCache, deps.now?.() ?? Date.now());
		},
	}, deps);
	const discoverAll = provider.discoverAccounts;
	// Shuvcode-only mode: owned logins (refreshed here) plus Shuvcode's logins.
	// Shuvcode refreshes only its active login, so an owned login covers the rest.
	provider.discoverAccounts = async (ctx = {}) => {
		if ((deps.env ?? process.env).SHUVQUOTA_CLAUDE_SOURCE !== "shuvcode") return discoverAll(ctx);
		const owned = readManaged("claude", CLAUDE_TOKEN_FIELDS, storeOptions(ctx, deps))
			.map(row => fromManagedClaude(managedAccountBase("claude", row), row.raw));
		const rows = await (deps.loadShuvcode ?? loadClaudeOAuthFromShuvcode)();
		return mergeClaudeAccountsByIdentity([...owned, ...rows.map(raw => ({
			...fromOauthRow(raw, "harness"), provider: "claude", managed: false, readOnly: true,
		}))], {
			lookup: deps.fetchClaudeProfile ?? (access => fetchClaudeProfileIdentity(access, { fetchFn: deps.fetchFn })),
			cache: deps.identityCache ?? identityCache,
			now: Number(ctx.now ?? deps.now?.() ?? Date.now()),
		});
	};
	return provider;
}

export const claude = createClaudeProvider();
