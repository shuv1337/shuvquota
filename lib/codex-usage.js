/**
 * Codex usage API fetch.
 * Depends on: lib/constants.js, lib/rate-limit.js
 */

import { RESET_CREDITS_URL, USAGE_URL } from "./constants.js";
import { rateLimitFields, rateLimitMessage, retryAtFromResponse, sendWithRateLimitRetry } from "./rate-limit.js";

/**
 * @typedef {{ fetchFn?: typeof fetch, sleep?: (ms: number, signal?: AbortSignal) => Promise<void>, now?: () => number }} CodexFetchOptions
 */

/**
 * Fetch JSON from a Codex backend endpoint for one account. A 429 is retried
 * once when the server asks for a short wait, then reported as
 * `{ error, rateLimited: true, retryAt? }`.
 * @param {string} url - Backend endpoint URL
 * @param {object} account - Codex account
 * @param {object} [extraHeaders] - Endpoint-specific headers
 * @param {CodexFetchOptions} [options]
 * @returns {Promise<object>}
 */
async function fetchCodexJson(url, account, extraHeaders = {}, options = {}) {
	const now = options.now ?? Date.now;
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), 15000);
	const headers = {
		Authorization: `Bearer ${account.access}`,
		accept: "application/json",
		originator: "codex_cli_rs",
		...extraHeaders,
	};
	if (account.accountId) {
		headers["chatgpt-account-id"] = account.accountId;
	}

	try {
		const res = await sendWithRateLimitRetry(() => (options.fetchFn ?? fetch)(url, {
			method: "GET",
			headers,
			signal: controller.signal,
		}), { sleep: options.sleep, now, signal: controller.signal });
		if (res.status === 429) {
			const retryAt = retryAtFromResponse(res, now());
			await res.body?.cancel?.().catch(() => {});
			return { error: rateLimitMessage(retryAt, now()), ...rateLimitFields(retryAt) };
		}
		if (!res.ok) {
			return { error: `HTTP ${res.status}` };
		}
		return await res.json();
	} catch (e) {
		return { error: e.message };
	} finally {
		clearTimeout(timeout);
	}
}

/**
 * Fetch detailed banked reset credits for a Codex account.
 * @param {object} account - Codex account
 * @param {CodexFetchOptions} [options]
 * @returns {Promise<object>}
 */
export async function fetchResetCredits(account, options = {}) {
	return fetchCodexJson(RESET_CREDITS_URL, account, {
		"OpenAI-Beta": "codex-1",
		originator: "Codex Desktop",
	}, options);
}

/**
 * Add detailed reset credits to the ordinary usage payload without discarding
 * summary fields already returned by the usage endpoint.
 * @param {object} usage - Usage endpoint payload
 * @param {object} resetCredits - Reset-credit endpoint payload
 * @returns {object}
 */
export function mergeResetCredits(usage, resetCredits) {
	if (!usage || usage.error || !resetCredits || resetCredits.error) return usage;

	const usageRoot = usage.usage && typeof usage.usage === "object" ? usage.usage : usage;
	const existing = usageRoot.rate_limit_reset_credits;
	const merged = {
		...(existing && typeof existing === "object" ? existing : {}),
		...resetCredits,
	};

	if (usageRoot === usage) {
		return { ...usage, rate_limit_reset_credits: merged };
	}
	return { ...usage, usage: { ...usageRoot, rate_limit_reset_credits: merged } };
}

/**
 * Fetch Codex quota usage and enrich it with detailed banked reset credits.
 * Reset-credit failures do not hide otherwise valid quota usage.
 * @param {object} account - Codex account
 * @param {CodexFetchOptions} [options]
 * @returns {Promise<object>}
 */
export async function fetchUsage(account, options = {}) {
	return (await fetchUsageWithResetStatus(account, options)).usage;
}

/**
 * `fetchUsage`, also reporting whether usage succeeded while the reset-credit
 * call failed (the usage then lacks the detailed banked resets).
 * @param {object} account - Codex account
 * @param {CodexFetchOptions} [options]
 * @returns {Promise<{ usage: object, resetCreditsFailed: boolean }>}
 */
export async function fetchUsageWithResetStatus(account, options = {}) {
	const [usage, resetCredits] = await Promise.all([
		fetchCodexJson(USAGE_URL, account, {}, options),
		fetchResetCredits(account, options),
	]);
	const resetCreditsFailed = Boolean(usage && !usage.error) && (!resetCredits || Boolean(resetCredits.error));
	return { usage: mergeResetCredits(usage, resetCredits), resetCreditsFailed };
}
