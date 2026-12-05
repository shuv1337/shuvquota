/**
 * Shared HTTP 429 helpers for provider usage fetches: Retry-After parsing, a
 * single brief in-request retry, and the `rateLimited` result marker that
 * lib/providers/_util.js turns into a last-known (stale) fallback.
 *
 * Claude does not use the retry: it keeps its own per-token cooldown in
 * lib/claude-usage.js.
 */

/** Retry immediately only when the server asks for at most this long. */
export const RATE_LIMIT_RETRY_MAX_WAIT_MS = 5000;
/** Wait used when a 429 carries no Retry-After header. */
export const RATE_LIMIT_RETRY_DEFAULT_MS = 1000;

/**
 * Parse a Retry-After header (delta seconds or HTTP-date) into an epoch-ms
 * deadline. Returns null when the header is absent or unparseable.
 * @param {unknown} header
 * @param {number} [now=Date.now()]
 * @returns {number | null}
 */
export function parseRetryAfter(header, now = Date.now()) {
	if (typeof header !== "string" || !header.trim()) return null;
	const text = header.trim();
	if (/^\d+(\.\d+)?$/.test(text)) return now + Math.round(Number(text) * 1000);
	// An HTTP-date always names its month; bare numbers like "-5" are not dates.
	if (!/[a-z]{3}/i.test(text)) return null;
	const at = Date.parse(text);
	return Number.isFinite(at) ? at : null;
}

/**
 * Retry deadline from a response's Retry-After header.
 * @param {{ headers?: { get?: (name: string) => string | null } }} response
 * @param {number} [now=Date.now()]
 * @returns {number | null}
 */
export function retryAtFromResponse(response, now = Date.now()) {
	const header = typeof response?.headers?.get === "function" ? response.headers.get("retry-after") : null;
	return parseRetryAfter(header, now);
}

/**
 * Error text for a 429: a countdown when the deadline is known, else `fallback`.
 * @param {number | null | undefined} retryAt
 * @param {number} now
 * @param {string} [fallback="HTTP 429"]
 * @returns {string}
 */
export function rateLimitMessage(retryAt, now, fallback = "HTTP 429") {
	if (!Number.isFinite(retryAt) || retryAt <= now) return fallback;
	return `Rate limited; retry in ${Math.max(1, Math.ceil((retryAt - now) / 1000))} seconds`;
}

/**
 * The marker fields a provider result carries for a 429.
 * @param {number | null} retryAt
 * @returns {{ rateLimited: true, retryAt?: number }}
 */
export function rateLimitFields(retryAt) {
	return Number.isFinite(retryAt) ? { rateLimited: true, retryAt } : { rateLimited: true };
}

/**
 * Resolve after `ms`; the timer is cleared if the signal aborts first.
 * @param {number} ms
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
export function sleep(ms, signal) {
	return new Promise(resolve => {
		if (signal?.aborted) return resolve();
		const done = () => {
			clearTimeout(timer);
			signal?.removeEventListener?.("abort", done);
			resolve();
		};
		const timer = setTimeout(done, Math.max(0, ms));
		signal?.addEventListener?.("abort", done, { once: true });
	});
}

/**
 * Send a request; on HTTP 429 retry it once, after Retry-After (or 1s when
 * absent), but only if that wait is at most 5s. Longer waits return the 429
 * at once. The discarded 429 body is cancelled. If the wait is aborted or the
 * retry itself fails, the first 429 is returned so callers still see a rate
 * limit (and can fall back to a last good reading).
 * @param {() => Promise<Response>} send
 * @param {{ sleep?: (ms: number, signal?: AbortSignal) => Promise<void>, now?: () => number, signal?: AbortSignal, maxWaitMs?: number }} [options]
 * @returns {Promise<Response>}
 */
export async function sendWithRateLimitRetry(send, options = {}) {
	const now = options.now ?? Date.now;
	const first = await send();
	if (first?.status !== 429) return first;
	const retryAt = retryAtFromResponse(first, now());
	const wait = retryAt === null ? RATE_LIMIT_RETRY_DEFAULT_MS : Math.max(0, retryAt - now());
	if (wait > (options.maxWaitMs ?? RATE_LIMIT_RETRY_MAX_WAIT_MS)) return first;
	try {
		await first.body?.cancel?.();
	} catch {
		// Body already consumed or not cancellable.
	}
	try {
		await (options.sleep ?? sleep)(wait, options.signal);
		if (options.signal?.aborted) return first;
		return await send();
	} catch {
		return first;
	}
}
