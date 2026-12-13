/**
 * Shared internals for lib/providers/*.js adapters.
 * Depends on: lib/credential-store.js, lib/token-match.js, lib/jwt.js
 *
 * `defineProvider(spec, deps)` turns a small per-provider spec into the full
 * adapter contract (discoverAccounts / discoverSources / fetch / normalize /
 * login). `deps` is the test injection seam: `home` (managed store root),
 * `external` (replaces every env/harness loader), `refresh`, `fetchUsage`,
 * `fetchProxx`, `loginProvider`, `fetchFn`, `env`, `now`, `sleep` (429 retry
 * wait), `usageCache` (last-known usage). Production uses the
 * spec defaults, which reuse the existing per-provider loader modules.
 *
 * Write discipline: the only persistence path is `fanOutManagedAccountTokens`
 * on this provider's own managed store, and only for independently-enrolled
 * rows. Env/harness credentials are never refreshed or written.
 * `login()` is pure — it returns the raw store row; the CLI persists it.
 */

import { createHash } from "node:crypto";
import { decodeJWT } from "../jwt.js";
import {
	listManagedAccounts,
	findManagedAccount,
	fanOutManagedAccountTokens,
	withManagedAccountLock,
	getManagedStorePath,
} from "../credential-store.js";
import { normalizeEntryTokens, updateEntryTokens } from "../token-match.js";
import { USAGE_CACHE_MAX_AGE_MS, createUsageCache, defaultUsageCache, usageCacheKey } from "../usage-cache.js";
import { cachedSnapshotData } from "../snapshot.js";

/** @param {unknown} value @returns {number | null} */
export function numberValue(value) {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim() !== "") {
		const parsed = Number(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return null;
}

/** @param {unknown} error @returns {string} */
export function errorText(error) {
	const text = error instanceof Error ? error.message : typeof error === "string" ? error : "";
	return text.replace(/\s+/g, " ").trim() || "Unknown error";
}

/** Short, non-reversible identity key for a token so `cq sources` never lists secrets. */
export function tokenFingerprint(token) {
	if (typeof token !== "string" || !token) return null;
	return `sha256:${createHash("sha256").update(token).digest("hex").slice(0, 16)}`;
}

/** Managed-store options from a call ctx plus factory deps. */
export function storeOptions(ctx = {}, deps = {}) {
	const home = ctx?.home ?? deps.home;
	return home ? { home } : {};
}

/** "45s", "12m", "3h 5m" */
export function formatSpan(ms) {
	const minutes = Math.floor(Math.max(0, ms) / 60000);
	if (minutes < 1) return `${Math.max(1, Math.round(ms / 1000))}s`;
	if (minutes < 60) return `${minutes}m`;
	return `${Math.floor(minutes / 60)}h${minutes % 60 ? ` ${minutes % 60}m` : ""}`;
}

/** Usage-cache key (full SHA-256 over provider + identity), re-exported for adapters. */
export { usageCacheKey };

/**
 * The last-known usage cache for a provider. `deps.usageCache` wins; a fixture
 * `home` gets a file cache under it; any other injected deps get an in-memory
 * Map so tests never touch the real state directory. Production (no deps)
 * shares the process-wide file cache.
 * @param {string} providerId
 * @param {object} [deps]
 */
export function resolveUsageCache(providerId, deps = {}) {
	if (deps.usageCache) return deps.usageCache;
	if (deps.home) return createUsageCache({ provider: providerId, home: deps.home, env: deps.env ?? {} });
	if (Object.keys(deps).length > 0) return new Map();
	return defaultUsageCache(providerId);
}

/**
 * Adapter failure result from a raw fetch failure, keeping the 429 marker.
 * @param {{ error?: string, rateLimited?: boolean, retryAt?: number }} raw
 * @param {string} fallbackError
 * @returns {{ error: string, rateLimited?: true, retryAt?: number }}
 */
export function usageFailure(raw, fallbackError) {
	const error = raw?.error ?? fallbackError;
	if (raw?.rateLimited !== true) return { error };
	return Number.isFinite(raw.retryAt) ? { error, rateLimited: true, retryAt: raw.retryAt } : { error, rateLimited: true };
}

/** The retry hint Claude can promise: its own cooldown retries then. */
export const RETRY_PHRASE_RETRYING = "retrying in";
/** Other providers only relay the server's Retry-After. */
export const RETRY_PHRASE_SERVER = "server asks to wait";

/** @param {unknown} data */
function usableCached(data) {
	return Boolean(data) && typeof data === "object" && Array.isArray(data.windows) && data.windows.length > 0;
}

/** @param {{ data: object, at: number } | undefined} entry @param {number} now */
function recentCached(entry, now) {
	return entry && usableCached(entry.data) && Number.isFinite(entry.at) && now - entry.at <= USAGE_CACHE_MAX_AGE_MS
		? entry : null;
}

/** @param {unknown} extra @param {number} now */
function isPastTime(extra, now) {
	const value = extra && typeof extra === "object" ? extra.value : null;
	return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value) && Date.parse(value) <= now;
}

/** When an extra in a cached reading was observed: its carry time, else the reading's. */
function observedAt(entry, id) {
	const at = entry.carried?.[id];
	return Number.isFinite(at) ? at : entry.at;
}

/**
 * The extra ids a partial success asks to keep from the previous reading. A
 * list names them one by one and skips those the fresh reading has. A
 * predicate names a family whose ids are not known in advance (Claude's
 * reset groups); it is kept whole, and only when the fresh reading has no
 * member of it.
 * @param {unknown} wanted - `string[]` or `(id: string) => boolean`
 * @param {object[]} fresh
 * @param {object[]} previous
 * @returns {string[]}
 */
function missingExtraIds(wanted, fresh, previous) {
	if (typeof wanted === "function") {
		if (fresh.some(extra => wanted(extra.id))) return [];
		return previous.map(extra => extra?.id).filter(id => typeof id === "string" && wanted(id));
	}
	return Array.isArray(wanted) ? wanted.filter(id => !fresh.some(extra => extra.id === id)) : [];
}

/**
 * Extras a partial success could not supply, taken from the previous reading:
 * only ids the fresh reading lacks (see `missingExtraIds`), only values
 * observed within the last 24h, and none at all when a candidate is a time
 * that has already passed (the values that went with it are out of date too).
 * A Claude reset group's expiry is not such a value: the normalizers recount
 * expired groups whenever carried extras are shown or replayed.
 * @param {object} data - fresh `cachedSnapshotData` view
 * @param {{ data: object, at: number, carried?: Record<string, number> } | null} previous
 * @param {unknown} wanted - `string[]` or `(id: string) => boolean`
 * @param {number} now
 * @returns {{ extras: object[], carried: Record<string, number> }}
 */
function carryExtras(data, previous, wanted, now) {
	const none = { extras: [], carried: {} };
	if (!previous) return none;
	const earlier = previous.data.extras ?? [];
	const found = missingExtraIds(wanted, data.extras, earlier)
		.map(id => ({ id, extra: earlier.find(extra => extra?.id === id), at: observedAt(previous, id) }))
		.filter(({ extra }) => extra);
	// A passed time invalidates the values that went with it, however old it is,
	// so check it before the age filter can hide it.
	if (found.some(({ extra }) => isPastTime(extra, now))) return none;
	const candidates = found.filter(({ at }) => now - at <= USAGE_CACHE_MAX_AGE_MS);
	return {
		extras: candidates.map(({ extra }) => extra),
		carried: Object.fromEntries(candidates.map(({ id, at }) => [id, at])),
	};
}

/**
 * Make the stored reading agree with an authoritative answer about a family
 * of extras (`{ match, extras }`): its members are replaced by `extras` and
 * lose their carried times. The reading keeps its own time and windows. This
 * is for a result that cannot be stored itself (a failure, or a success with
 * no window), so neither a replay nor a later carry shows values the provider
 * has since said are gone.
 * @param {{ get: Function, set: Function }} cache
 * @param {string} key
 * @param {unknown} known - `{ match: (id: string) => boolean, extras: object[] }`
 */
function settleKnownExtras(cache, key, known) {
	if (typeof known?.match !== "function") return;
	const entry = cache.get(key);
	if (!entry || !usableCached(entry.data)) return;
	const current = entry.data.extras ?? [];
	const fresh = Array.isArray(known.extras) ? known.extras : [];
	if (!fresh.length && !current.some(extra => known.match(extra?.id))) return;
	const data = cachedSnapshotData({
		...entry.data, status: "ok", extras: [...current.filter(extra => !known.match(extra?.id)), ...fresh],
	});
	if (!data) return;
	const carried = Object.entries(entry.carried ?? {}).filter(([id]) => !known.match(id));
	cache.set(key, carried.length ? { data, at: entry.at, carried: Object.fromEntries(carried) } : { data, at: entry.at });
}

/**
 * The cached view to replay: carried extras observed more than 24h ago are
 * dropped, so no value on the card is older than the cache allows.
 * @param {{ data: object, at: number, carried?: Record<string, number> }} entry
 * @param {number} now
 */
function replayable(entry, now) {
	if (!entry.carried) return entry.data;
	// Past times stay regardless of age so the normalizer can invalidate the
	// values they belong to (Codex drops the banked count with its expiry).
	const extras = (entry.data.extras ?? [])
		.filter(extra => isPastTime(extra, now) || now - observedAt(entry, extra?.id) <= USAGE_CACHE_MAX_AGE_MS);
	return { ...entry.data, extras };
}

/**
 * Remember a good reading; on a rate-limited failure, answer with the last
 * good reading (at most 24h old) plus a stale notice and its `staleAt` time
 * instead of blanking the card. Every other failure stays an error.
 *
 * Results use the adapter shape: `{ usage, partialExtras?, knownExtras?, ... }`
 * on success, or `{ error, rateLimited?: true, retryAt?: number, knownExtras? }`
 * on failure. A success is stored only if `normalize` turns it into an `ok`
 * snapshot with at least one window, and only as the allowlisted
 * `cachedSnapshotData` view. A success that could not supply some extras names them in `partialExtras`, as a list
 * of ids or a predicate over ids; the stored reading keeps the previous
 * reading's values for them (see `carryExtras`) instead of losing them, with
 * each carried value's own observation time in the entry's `carried` map.
 * Carried values older than 24h are neither carried again nor replayed. With
 * `showCarried`, the success also gets them as `carriedExtras`, for a
 * normalizer that shows them on the fresh card. A result of either kind may
 * carry `knownExtras`, an authoritative answer about a family of extras; when
 * the result itself is not stored, the stored reading is corrected to it (see
 * `settleKnownExtras`) before any replay. A fallback is
 * `{ cached, notice, staleAt, rateLimitError }`; every normalizer in
 * lib/snapshot.js renders it through `normalizeCachedAccount`.
 * @param {object} result
 * @param {{
 *   key: string | null, cache: { get: Function, set: Function }, now: number,
 *   normalize?: (result: object, now: Date) => object, retryPhrase?: string,
 *   showCarried?: boolean,
 * }} options
 * @returns {object}
 */
export function withLastGoodUsage(result, { key, cache, now, normalize, retryPhrase = RETRY_PHRASE_SERVER, showCarried = false }) {
	if (!result || typeof result !== "object") return result;
	if (!result.error) {
		const { partialExtras, knownExtras, ...success } = result;
		let data = null;
		if (key && normalize && success.usage && typeof success.usage === "object") {
			try {
				data = cachedSnapshotData(normalize(success, new Date(now)));
			} catch {
				// Unnormalizable reading: not a last good one.
			}
		}
		if (data) {
			const { extras, carried } = partialExtras
				? carryExtras(data, recentCached(cache.get(key), now), partialExtras, now)
				: { extras: [] };
			cache.set(key, extras.length
				? { data: { ...data, extras: [...data.extras, ...extras] }, at: now, carried }
				: { data, at: now });
			if (showCarried && extras.length) return { ...success, carriedExtras: extras };
		} else if (key) {
			settleKnownExtras(cache, key, knownExtras);
		}
		return success;
	}
	const { rateLimited, retryAt, knownExtras, ...failure } = result;
	if (key) settleKnownExtras(cache, key, knownExtras);
	const previous = rateLimited === true && key ? recentCached(cache.get(key), now) : null;
	if (!previous) return failure;
	const retry = retryAt > now ? `; ${retryPhrase} ${formatSpan(retryAt - now)}` : "";
	return {
		cached: replayable(previous, now),
		notice: `Rate limited; showing data from ${formatSpan(now - previous.at)} ago${retry}`,
		staleAt: new Date(previous.at).toISOString(),
		rateLimitError: failure.error,
	};
}

/**
 * Hard expiry for credentials this process cannot rotate. Uses the JWT `exp`
 * claim when the access token carries one (loaders sometimes stamp a fake
 * `expires` placeholder), otherwise the stored expiry. Never the refresh buffer.
 * @param {unknown} access
 * @param {unknown} expires
 * @param {number} [now]
 */
export function isHardExpired(access, expires, now = Date.now()) {
	const exp = typeof access === "string" ? decodeJWT(access)?.exp : null;
	if (typeof exp === "number" && Number.isFinite(exp)) return exp * 1000 <= now;
	const at = numberValue(expires);
	return at !== null && at > 0 && at <= now;
}

/** Managed rows with canonical tokens resolved through the provider field map. */
export function readManaged(providerId, fieldMap, opts = {}) {
	const location = getManagedStorePath(providerId, opts);
	return listManagedAccounts(providerId, opts).map(row => ({
		...row, location, tokens: normalizeEntryTokens(row.raw, fieldMap),
	}));
}

/** Base account record for an owned managed row. */
export function managedAccountBase(providerId, row) {
	return {
		provider: providerId, label: row.label, kind: "managed", managed: true,
		readOnly: false, source: row.location,
		access: row.tokens.access ?? null, refresh: row.tokens.refresh ?? null,
		expires: numberValue(row.tokens.expires),
	};
}

/**
 * Managed rows always win identity collisions; external candidates are then
 * deduplicated among themselves. Candidates without an identity are kept.
 * @template T
 * @param {T[]} physical
 * @param {(account: T) => string | null | undefined} identityOf
 */
export function mergeManagedWins(physical, identityOf) {
	const managed = physical.filter(account => account.managed);
	const seen = new Set(managed.map(identityOf).filter(Boolean));
	const out = [...managed];
	for (const account of physical) {
		if (account.managed) continue;
		const identity = identityOf(account);
		if (identity && seen.has(identity)) continue;
		if (identity) seen.add(identity);
		out.push(account);
	}
	return out;
}

/**
 * Refresh tokens this row must never rotate: every env/harness credential the
 * provider can see.
 */
async function sharedRefreshTokens(handlers) {
	const shared = new Set();
	for (const token of (await handlers.externalRefreshTokens?.()) ?? []) if (token) shared.add(token);
	return shared;
}

/**
 * Refresh an independently-enrolled managed row at most once, inside the
 * per-credential lock, rereading the row first so a concurrent scan that
 * already rotated the shared refresh token is adopted instead of repeated.
 * Refuses to rotate a refresh token that any external session still holds. Persists via fan-out to every owned row sharing the token.
 * @returns {Promise<{ ok: boolean, tokens?: Record<string, unknown>, entry?: object, refreshed?: boolean, error?: string }>}
 */
export function ensureFreshManaged(providerId, label, handlers, opts = {}) {
	return withManagedAccountLock(providerId, label, async () => {
		const found = findManagedAccount(providerId, label, opts);
		if (!found) return { ok: false, error: `Managed ${providerId} account '${label}' not found` };
		const current = normalizeEntryTokens(found.entry, handlers.fieldMap);
		if (!handlers.isExpiring(current)) return { ok: true, tokens: current, entry: found.entry, refreshed: false };
		if (!current.refresh) return { ok: false, error: `${providerId} session expired and has no refresh token — run: cq ${providerId} reauth ${label}` };
		const shared = await sharedRefreshTokens(handlers);
		if (shared.has(current.refresh)) {
			return { ok: false, error: `${providerId} refresh token is shared with an external session; refusing to rotate it — run: cq ${providerId} reauth ${label}` };
		}
		let refreshed;
		try {
			refreshed = await handlers.refresh(current);
		} catch (error) {
			return { ok: false, error: errorText(error) };
		}
		if (!refreshed?.access) return { ok: false, error: `${providerId} token refresh failed — run: cq ${providerId} reauth ${label}` };
		fanOutManagedAccountTokens(
			providerId, refreshed,
			{ previousRefresh: current.refresh, previousAccess: current.access },
			opts,
		);
		const latest = findManagedAccount(providerId, label, opts) ?? found;
		return { ok: true, tokens: normalizeEntryTokens(latest.entry, handlers.fieldMap), entry: latest.entry, refreshed: true };
	}, opts);
}

/**
 * Resolve a usable access token. External credentials are checked for
 * hard expiry only and never refreshed; owned rows go through the lock.
 */
export async function resolveCredential(providerId, name, account, handlers, opts, now = Date.now()) {
	if (!account.managed || account.readOnly) {
		if (!account.access) return { error: `${name} credential has no access token — run: cq ${providerId} add` };
		if (isHardExpired(account.access, account.expires, now)) return { error: `${name} session expired — run: cq ${providerId} add` };
		return { access: account.access, expires: account.expires };
	}
	const fresh = await ensureFreshManaged(providerId, account.label, handlers, opts);
	if (!fresh.ok) return { error: fresh.error };
	if (!fresh.tokens.access) return { error: `${name} credential has no access token — run: cq ${providerId} reauth ${account.label}` };
	return { access: fresh.tokens.access, expires: numberValue(fresh.tokens.expires), entry: fresh.entry };
}

/**
 * `loginProvider(providerId, ctx)` from lib/provider-oauth.js, accepted only as
 * an independent enrollment with an access token. Never persists.
 */
export async function runProviderOauthLogin(providerId, ctx = {}) {
	const mod = await import("../provider-oauth.js");
	if (typeof mod.loginProvider !== "function") return null;
	const result = await mod.loginProvider(providerId, ctx);
	if (!result || typeof result !== "object") return null;
	if (result.enrollment !== "independent") return null;
	if (typeof result.accessToken !== "string" || !result.accessToken) return null;
	return result;
}

/**
 * Run the OAuth login and shape the result into a raw managed-store row using
 * the provider's field map (Claude rows get oauthToken/… keys, the rest
 * access/refresh/expires). Accepts either accessToken/… or access/… input.
 */
export async function loginManaged(providerId, fieldMap, ctx = {}, deps = {}) {
	const credential = deps.loginProvider
		? await deps.loginProvider(providerId, ctx)
		: await runProviderOauthLogin(providerId, ctx);
	const access = credential?.accessToken ?? credential?.access;
	if (typeof access !== "string" || !access || credential.enrollment !== "independent") {
		throw new Error(`${providerId} login did not return an independent credential.`);
	}
	const entry = {};
	if (typeof ctx.label === "string" && ctx.label) entry.label = ctx.label;
	updateEntryTokens(entry, {
		access,
		refresh: credential.refreshToken ?? credential.refresh ?? null,
		expires: numberValue(credential.expiresAt ?? credential.expires),
	}, fieldMap);
	if (typeof credential.email === "string" && credential.email) entry.email = credential.email;
	return { entry, credential };
}

/** Append the read-only marker for env/harness/remote credentials. */
export function finishSnapshot(account, snapshot) {
	if (!account?.readOnly) return snapshot;
	const extras = Array.isArray(snapshot?.extras) ? snapshot.extras : [];
	return { ...snapshot, extras: [...extras, { id: "source", label: "Source", value: "Read-only" }] };
}

/**
 * Build a provider adapter from a spec.
 * @param {{
 *   id: string, name: string, fieldMap: Record<string, string[]>,
 *   normalizeSnapshot: Function, identityOf: Function, identityKeyOf?: Function,
 *   fromManaged: (base: object, raw: object, tokens: object) => object,
 *   external: (opts: object, deps: object) => object[] | Promise<object[]>,
 *   isExpiring: (tokens: object) => boolean,
 *   refresh: (tokens: object, deps: object, account: object) => Promise<object | null>,
 *   fetchUsage: (account: object, deps: object) => Promise<object>,
 *   remote?: (local: object[], ctx: object, deps: object) => Promise<object[]>,
 *   loginEntry?: (entry: object, credential: object) => object,
 *   retryPhrase?: string, showCarriedExtras?: boolean,
 * }} spec
 * @param {object} [deps]
 */
export function defineProvider(spec, deps = {}) {
	const { id, name } = spec;
	const usageCache = resolveUsageCache(id, deps);
	// Verified identity when the provider has one, else the credential itself:
	// distinct credentials never share a reading on a weaker key.
	const cacheKeyOf = account => usageCacheKey(id, spec.identityOf(account) ?? account.refresh ?? account.access);
	const loadExternal = async opts => {
		const rows = await (deps.external ?? spec.external)(opts, deps);
		return rows.map(row => ({ provider: id, managed: false, readOnly: true, ...row }));
	};
	const nowMs = ctx => {
		if (ctx?.now instanceof Date) return ctx.now.getTime();
		if (typeof ctx?.now === "number") return ctx.now;
		return deps.now ? deps.now() : Date.now();
	};

	/** Every physical credential, managed rows first, no deduplication. */
	async function physical(ctx) {
		const opts = storeOptions(ctx, deps);
		const managed = readManaged(id, spec.fieldMap, opts)
			.map(row => spec.fromManaged(managedAccountBase(id, row), row.raw, row.tokens));
		return [...managed, ...await loadExternal(opts)];
	}

	async function discoverAccounts(ctx = {}) {
		const local = mergeManagedWins(await physical(ctx), spec.identityOf);
		let accounts = local;
		try {
			accounts = spec.remote ? await spec.remote(local, ctx, deps) : local;
		} catch { /* Optional remote discovery must not hide local accounts. */ }
		const singleAccountProviders = String((deps.env ?? process.env).SHUVQUOTA_SINGLE_ACCOUNT_PROVIDERS ?? "")
			.split(",").map(value => value.trim().toLowerCase());
		if (!singleAccountProviders.includes(id) || accounts.length < 2) return accounts;
		// Only collapse unrelated sessions when the user explicitly confirms this
		// provider has one identity. Source listing and refresh ownership stay physical.
		const rank = account => {
			if (account.managed && !account.readOnly && account.refresh) return 3;
			if (account.access && !isHardExpired(account.access, account.expires, nowMs(ctx))) return 2;
			return account.access ? 1 : 0;
		};
		let best = accounts[0];
		for (const account of accounts.slice(1)) {
			if (rank(account) > rank(best)
				|| (rank(account) === rank(best) && (account.expires ?? 0) > (best.expires ?? 0))) best = account;
		}
		return [{ ...best, email: best.email ?? accounts.find(account => account.email)?.email ?? null }];
	}

	async function discoverSources(ctx = {}) {
		let remote = [];
		try {
			remote = spec.remote ? await spec.remote([], ctx, deps) : [];
		} catch { /* Optional remote discovery must not hide local sources. */ }
		const identityKeyOf = spec.identityKeyOf ?? spec.identityOf;
		return [...await physical(ctx), ...remote].map(account => ({
			provider: id,
			label: account.label,
			kind: account.kind,
			location: account.source,
			identityKey: identityKeyOf(account) ?? null,
			writable: Boolean(account.managed && !account.readOnly),
		}));
	}

	async function fetchAccount(account, ctx = {}) {
		try {
			if (account.kind === "remote") return { usage: account.remoteUsage };
			const opts = storeOptions(ctx, deps);
			const handlers = {
				fieldMap: spec.fieldMap,
				isExpiring: spec.isExpiring,
				refresh: tokens => (deps.refresh ?? spec.refresh)(tokens, deps, account),
				externalRefreshTokens: async () => (await loadExternal(opts)).map(row => row.refresh),
			};
			// A local card matched to a remote (proxx) record keeps the remote usage
			// as a fallback when its own credential cannot be used; otherwise a
			// rate-limited fetch falls back to the last-known reading.
			const fallback = result => (result?.error && account.remoteUsage ? { usage: account.remoteUsage } : result);
			const credential = await resolveCredential(id, name, account, handlers, opts, nowMs(ctx));
			if (credential.error) return fallback({ error: credential.error });
			const result = await (deps.fetchUsage ?? spec.fetchUsage)({ ...account, access: credential.access }, deps);
			if (result?.error && account.remoteUsage) return fallback(result);
			return withLastGoodUsage(result, {
				key: cacheKeyOf(account), cache: usageCache, now: nowMs(ctx),
				normalize: (good, at) => spec.normalizeSnapshot(account, good, at, {}),
				retryPhrase: spec.retryPhrase,
				showCarried: spec.showCarriedExtras === true,
			});
		} catch (error) {
			return account.remoteUsage ? { usage: account.remoteUsage } : { error: errorText(error) };
		}
	}

	function normalize(account, result, now = new Date(), options = {}) {
		return finishSnapshot(account, spec.normalizeSnapshot(account, result, now, options));
	}

	async function login(ctx = {}) {
		const { entry, credential } = await loginManaged(id, spec.fieldMap, ctx, deps);
		return spec.loginEntry ? spec.loginEntry(entry, credential) : entry;
	}

	return { id, name, discoverAccounts, discoverSources, fetch: fetchAccount, normalize, login };
}
