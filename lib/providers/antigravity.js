/**
 * Antigravity (Google AI Pro) provider adapter.
 * Depends on: lib/antigravity-accounts.js, lib/antigravity-tokens.js,
 * lib/antigravity-usage.js, lib/token-match.js, lib/providers/_util.js,
 * lib/providers/google-ai-plan.js
 *
 * Also combines the read-only Google AI Plan monthly quota into an Antigravity
 * account when a Shuvcode/OpenCode google-ai-plan credential has the same
 * normalized lowercased email. The Google AI Plan reading never fails the
 * Antigravity card and is never refreshed or written.
 *
 * Google does not rotate the refresh token, so an owned refresh only moves
 * access/expires. shuvcode/OpenCode SQLite credentials, the V1 accounts file,
 * and env blobs are read-only and never rotated.
 */

import { ANTIGRAVITY_V1_ACCOUNTS_PATH } from "../constants.js";
import {
	normalizeAntigravityAccount as parseAntigravityRow,
	loadAntigravityAccountsFromEnv,
	loadAntigravityAccountsFromV1File,
	loadAntigravityAccountsFromIntegrationDb,
	getAntigravityIntegrationDbPaths,
} from "../antigravity-accounts.js";
import { refreshAntigravityToken, isAntigravityTokenExpiring } from "../antigravity-tokens.js";
import { fetchAntigravityUsage } from "../antigravity-usage.js";
import { ANTIGRAVITY_TOKEN_FIELDS } from "../token-match.js";
import { GOOGLE_AI_PLAN_SAFE_ERRORS, normalizeAntigravityAccount } from "../snapshot.js";
import { defineProvider, tokenFingerprint, usageFailure } from "./_util.js";
import { createGoogleAiPlanProvider, googleAiPlan } from "./google-ai-plan.js";

/** @param {object} row - Row from antigravity-accounts.js loaders. @param {string} kind */
function fromRow(row, kind) {
	return {
		label: row.label, kind, source: row.source, access: row.access ?? null,
		refresh: row.refresh ?? null, expires: row.expires ?? null, projectId: row.projectId ?? null,
		email: row.email ?? null, paidTier: row.paidTier ?? null,
	};
}

/** Every env/harness Antigravity credential, one row per physical location. */
async function loadExternal() {
	const out = loadAntigravityAccountsFromEnv().map(row => fromRow(row, "env"));
	const v1Path = process.env.ANTIGRAVITY_V1_ACCOUNTS_PATH || ANTIGRAVITY_V1_ACCOUNTS_PATH;
	out.push(...loadAntigravityAccountsFromV1File(v1Path).map(row => fromRow(row, "harness")));
	for (const dbPath of getAntigravityIntegrationDbPaths()) {
		out.push(...(await loadAntigravityAccountsFromIntegrationDb(dbPath)).map(row => fromRow(row, "harness")));
	}
	return out;
}

/**
 * Google AI Plan helper for this provider instance. Production (`deps = {}`)
 * uses the shared helper; injected test deps never read the host's real
 * Shuvcode/OpenCode stores unless the test explicitly supplies a helper or its
 * deps.
 * @param {object} deps
 * @returns {object | null}
 */
function resolveAiPlanProvider(deps) {
	if (Object.hasOwn(deps, "googleAiPlan")) return deps.googleAiPlan ?? null;
	if (Object.hasOwn(deps, "googleAiPlanDeps")) {
		return deps.googleAiPlanDeps ? createGoogleAiPlanProvider(deps.googleAiPlanDeps) : null;
	}
	return Object.keys(deps).length > 0 ? null : googleAiPlan;
}

/**
 * Fetch the matching read-only Google AI Plan reading for an Antigravity
 * account, strictly by normalized lowercased email. Any failure is returned
 * as a safe error object; it never throws into the Antigravity fetch.
 * @param {object | null} aiPlanProvider
 * @param {object} account
 * @param {object} fetchDeps
 * @returns {Promise<object | null>}
 */
async function fetchMatchingAiPlan(aiPlanProvider, account, fetchDeps) {
	if (!aiPlanProvider) return null;
	const email = typeof account?.email === "string" ? account.email.trim().toLowerCase() : "";
	if (!email) return null;
	try {
		const accounts = await aiPlanProvider.discoverAccounts();
		const matched = (Array.isArray(accounts) ? accounts : []).find(candidate => (
			typeof candidate?.email === "string" && candidate.email.trim().toLowerCase() === email
		));
		if (!matched) return null;
		const nowValue = typeof fetchDeps?.now === "function"
			? fetchDeps.now()
			: fetchDeps?.now instanceof Date
				? fetchDeps.now.getTime()
				: typeof fetchDeps?.now === "number" ? fetchDeps.now : undefined;
		const result = await aiPlanProvider.fetch(matched, {
			usageCache: fetchDeps?.usageCache,
			...(Number.isFinite(nowValue) ? { now: nowValue } : {}),
		});
		return result && typeof result === "object"
			? result
			: { error: GOOGLE_AI_PLAN_SAFE_ERRORS.UNAVAILABLE };
	} catch {
		return { error: GOOGLE_AI_PLAN_SAFE_ERRORS.UNAVAILABLE };
	}
}

/**
 * Add read-only Google AI Plan harness sources as Antigravity read-only
 * sources, without exposing tokens, refresh tokens, DPoP keys, or `sub`.
 * @param {object} provider
 * @param {object | null} aiPlanProvider
 */
function attachAiPlanSources(provider, aiPlanProvider) {
	const baseDiscover = provider.discoverSources.bind(provider);
	return {
		...provider,
		async discoverSources(ctx = {}) {
			const sources = await baseDiscover(ctx);
			if (!aiPlanProvider) return sources;
			try {
				const aiSources = await aiPlanProvider.discoverSources();
				for (const source of Array.isArray(aiSources) ? aiSources : []) {
					sources.push({
						provider: "antigravity",
						label: source.label,
						kind: source.kind ?? "harness",
						location: source.location,
						identityKey: source.identityKey ?? null,
						writable: false,
					});
				}
			} catch {
				// Optional read-only companion discovery must not hide Antigravity sources.
			}
			return sources;
		},
	};
}

/** @param {object} [deps] - Test injection seam; see _util.js `defineProvider`. */
export function createAntigravityProvider(deps = {}) {
	const aiPlanProvider = resolveAiPlanProvider(deps);
	const provider = defineProvider({
		id: "antigravity",
		name: "Antigravity",
		fieldMap: ANTIGRAVITY_TOKEN_FIELDS,
		normalizeSnapshot: normalizeAntigravityAccount,
		identityOf: account => account.email ?? account.refresh ?? account.access ?? null,
		identityKeyOf: account => account.email ?? account.projectId ?? tokenFingerprint(account.refresh ?? account.access),
		fromManaged: (base, raw) => {
			const parsed = parseAntigravityRow(raw, { label: base.label, source: base.source }) ?? {};
			return {
				...base,
				refresh: parsed.refresh ?? base.refresh,
				expires: parsed.expires ?? base.expires,
				projectId: parsed.projectId ?? null,
				email: parsed.email ?? null,
				paidTier: parsed.paidTier ?? null,
			};
		},
		external: loadExternal,
		isExpiring: tokens => isAntigravityTokenExpiring(tokens.access, tokens.expires),
		refresh: async (tokens, deps) => {
			const result = await refreshAntigravityToken(tokens.refresh, { fetchFn: deps.fetchFn });
			if (result.error) throw new Error(result.error);
			return { access: result.access, refresh: result.refresh ?? tokens.refresh, expires: result.expires };
		},
		fetchUsage: async (account, fetchDeps) => {
			const result = await fetchAntigravityUsage({ access: account.access, projectId: account.projectId },
				{ fetchFn: fetchDeps.fetchFn, sleep: fetchDeps.sleep, now: fetchDeps.now });
			if (!result.success) return usageFailure(result, "Antigravity quota unavailable");
			const aiPlan = await fetchMatchingAiPlan(aiPlanProvider, account, fetchDeps);
			return { usage: aiPlan ? { ...result.usage, aiPlan } : result.usage };
		},
		loginEntry: (entry, credential) => (
			typeof credential.projectId === "string" && credential.projectId ? { ...entry, projectId: credential.projectId } : entry
		),
	}, deps);
	return attachAiPlanSources(provider, aiPlanProvider);
}

export const antigravity = createAntigravityProvider();
