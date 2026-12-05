/** Read-only Cursor API keys from T3 Code (shuv2code) provider instances. Nothing is refreshed or written. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { normalizeGenericAccount } from "../snapshot.js";
import { rateLimitMessage, retryAtFromResponse, sendWithRateLimitRetry } from "../rate-limit.js";
import { resolveUsageCache, usageCacheKey, withLastGoodUsage } from "./_util.js";

/** Discover only explicitly configured T3 state, without changing its credentials. */
function readCursorAccounts(stateDir) {
	if (!stateDir) return [];
	let settings;
	try { settings = JSON.parse(readFileSync(join(stateDir, "settings.json"), "utf8")); }
	catch { return []; }
	const sources = [];
	for (const [id, instance] of Object.entries(settings.providerInstances ?? {})) {
		if (instance?.driver !== "cursor") continue;
		const variable = instance.environment?.find(item => item.name === "CURSOR_API_KEY");
		if (!variable) continue;
		let apiKey = variable.value;
		if (variable.sensitive && variable.valueRedacted) {
			const encode = value => Buffer.from(value).toString("base64url");
			try {
				apiKey = readFileSync(join(stateDir, "secrets", `provider-env-${encode(id)}-${encode(variable.name)}.bin`), "utf8");
			} catch { continue; }
		}
		if (typeof apiKey !== "string" || !apiKey.trim()) continue;
		apiKey = apiKey.trim();
		sources.push({ provider: "cursor", label: instance.displayName || id, apiKey,
			kind: "harness", location: join(stateDir, "settings.json"), writable: false,
			// Disabled instances still hold a valid key; enabled ones win duplicates.
			enabled: instance.enabled !== false,
			identityKey: createHash("sha256").update(apiKey).digest("hex") });
	}
	return sources;
}

async function exchangeKey(apiKey, fetchFn, options) {
	const session = await request("auth/exchange_user_api_key", apiKey, fetchFn, options);
	if (typeof session.accessToken !== "string" || !session.accessToken) {
		throw new Error("Cursor authentication returned no session token");
	}
	return session.accessToken;
}

/** A 429 that outlived the brief retry; `fetch` turns it into a stale fallback. */
function rateLimitError(response, now) {
	const retryAt = retryAtFromResponse(response, now);
	const error = new Error(rateLimitMessage(retryAt, now, "Cursor quota service returned HTTP 429"));
	error.rateLimited = true;
	if (retryAt !== null) error.retryAt = retryAt;
	return error;
}

async function request(path, token, fetchFn, options = {}) {
	const now = options.now ?? Date.now;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 15000);
	try {
		const response = await sendWithRateLimitRetry(() => fetchFn(`https://api2.cursor.sh/${path}`, {
			method: "POST", headers: { authorization: `Bearer ${token}`,
				"content-type": "application/json", "connect-protocol-version": "1" },
			body: "{}", signal: controller.signal,
		}), { sleep: options.sleep, now, signal: controller.signal });
		if (response.status === 429) {
			const error = rateLimitError(response, now());
			await response.body?.cancel?.().catch(() => {});
			throw error;
		}
		if (!response.ok) throw new Error([401, 403].includes(response.status)
			? "Cursor authentication required; reauthenticate in the source application"
			: `Cursor quota service returned HTTP ${response.status}`);
		return await response.json();
	} finally { clearTimeout(timer); }
}

/**
 * Exchange a stable API key for a fresh session, never refresh a harness session.
 * The account email comes from the same session; a failure to read it never fails the usage fetch.
 * @param {string} apiKey
 * @param {typeof fetch} [fetchFn]
 * @param {Map<string, string>|null} [emailCache] Emails by key hash, so each is looked up once per process.
 * @param {{ sleep?: Function, now?: () => number }} [options] 429 retry seams.
 */
export async function fetchCursorUsage(apiKey, fetchFn = fetch, emailCache = null, options = {}) {
	const access = await exchangeKey(apiKey, fetchFn, options);
	const cacheKey = createHash("sha256").update(apiKey).digest("hex");
	const cached = emailCache?.get(cacheKey) ?? null;
	const [result, email] = await Promise.all([
		fetchSessionUsage(access, fetchFn, options),
		cached ?? fetchEmail(access, fetchFn, options),
	]);
	if (email) emailCache?.set(cacheKey, email);
	return email ? { ...result, email } : result;
}

async function fetchEmail(access, fetchFn, options) {
	try {
		const me = await request("aiserver.v1.DashboardService/GetMe", access, fetchFn, options);
		return typeof me?.email === "string" && me.email.includes("@") ? me.email : null;
	} catch {
		return null;
	}
}

async function fetchSessionUsage(access, fetchFn, options) {
	const usage = await request("aiserver.v1.DashboardService/GetCurrentPeriodUsage", access, fetchFn, options);
	const reset = Number(usage.billingCycleEnd);
	const resetsAt = Number.isFinite(reset) && reset > 0
		? new Date(reset < 1e12 ? reset * 1000 : reset).toISOString() : usage.billingCycleEnd;
	const windows = [];
	// API (third-party models such as Opus) is listed first: it runs out first.
	for (const [id, label, field] of [
		["api", "API", "apiPercentUsed"],
		["total", "Total usage", "totalPercentUsed"],
		["auto", "Auto", "autoPercentUsed"],
	]) {
		const value = usage.planUsage?.[field];
		if (typeof value === "number" && Number.isFinite(value)) {
			windows.push({ id, label, percentUsed: value, resetsAt });
		}
	}
	return { usage: { windows } };
}

/** Build the read-only Cursor adapter with isolated discovery and HTTP test seams. */
export function createCursorProvider(deps = {}) {
	const fetchFn = deps.fetchFn ?? fetch;
	const emailCache = new Map();
	const usageCache = resolveUsageCache("cursor", deps);
	const now = () => (deps.now ? deps.now() : Date.now());
	const readAccounts = () => readCursorAccounts(deps.stateDir ?? process.env.SHUVQUOTA_T3_STATE_DIR);
	const discoverSources = () => readAccounts().map(account => ({
		provider: "cursor", label: account.label, kind: account.kind,
		location: account.location, identityKey: account.identityKey, writable: false,
	}));
	return {
		id: "cursor", name: "Cursor", discoverSources,
		async discoverAccounts() {
			// Every instance with a key is an account; a key shared by several is fetched once.
			// A known email rides on the account (not the usage cache) so stale cards keep it.
			const keys = new Set();
			return readAccounts().sort((a, b) => Number(b.enabled) - Number(a.enabled)).filter(account => {
				if (keys.has(account.apiKey)) return false;
				keys.add(account.apiKey);
				return true;
			}).map(account => {
				const email = emailCache.get(account.identityKey);
				return email ? { ...account, email } : account;
			});
		},
		async fetch(account, ctx = {}) {
			let result;
			try {
				result = await fetchCursorUsage(account.apiKey, fetchFn, emailCache, { sleep: deps.sleep, now });
			} catch (error) {
				// Other failures keep surfacing as thrown errors (error cards).
				if (error?.rateLimited !== true) throw error;
				result = { error: error.message, rateLimited: true, ...(Number.isFinite(error.retryAt) ? { retryAt: error.retryAt } : {}) };
			}
			const at = ctx.now instanceof Date ? ctx.now.getTime() : now();
			return withLastGoodUsage(result, {
				key: usageCacheKey("cursor", account.apiKey), cache: usageCache, now: at,
				normalize: (good, date) => normalizeGenericAccount(account, good, date),
			});
		},
		normalize: normalizeGenericAccount,
		async login() { throw new Error("Configure read-only Cursor accounts in T3 Code"); },
	};
}

export const cursor = createCursorProvider();
