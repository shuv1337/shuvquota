/**
 * Claude account identity: a read-only profile lookup plus Claude Code's
 * local record of its logged-in account. Never refreshes or writes credentials.
 *
 * Claude OAuth credentials carry no account id, so the refresh token is the
 * only local identity. Two sessions for the same Anthropic account therefore
 * look unrelated until their real account is resolved here.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CLAUDE_OAUTH_BETA, CLAUDE_OAUTH_VERSION, CLAUDE_TIMEOUT_MS } from "./constants.js";

export const CLAUDE_OAUTH_PROFILE_URL = "https://api.anthropic.com/api/oauth/profile";

/**
 * Stable identity key for an Anthropic account within one organization.
 * Quota is per organization, so the same user in two organizations stays two cards.
 * @param {unknown} accountUuid
 * @param {unknown} organizationUuid
 * @returns {string | null}
 */
export function claudeIdentityKey(accountUuid, organizationUuid) {
	if (typeof accountUuid !== "string" || !accountUuid) return null;
	return `${accountUuid}:${typeof organizationUuid === "string" ? organizationUuid : ""}`;
}

/** GET the OAuth profile: `{ status, data }`, with data null on HTTP failure; status 0 on transport/JSON failure. */
async function requestClaudeProfile(accessToken, options = {}) {
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), CLAUDE_TIMEOUT_MS);
	try {
		const res = await (options.fetchFn ?? fetch)(CLAUDE_OAUTH_PROFILE_URL, {
			method: "GET",
			headers: {
				Authorization: `Bearer ${accessToken}`,
				"anthropic-version": CLAUDE_OAUTH_VERSION,
				"anthropic-beta": CLAUDE_OAUTH_BETA,
			},
			signal: controller.signal,
		});
		if (!res.ok) {
			await res.body?.cancel();
			return { status: res.status, data: null };
		}
		return { status: res.status, data: await res.json() };
	} catch {
		return { status: 0, data: null };
	} finally {
		clearTimeout(timeout);
	}
}

/**
 * Resolve the account behind an access token.
 * @param {string} accessToken
 * @param {{ fetchFn?: typeof fetch }} [options]
 * @returns {Promise<{ key: string, email: string | null } | null>} null when unavailable
 */
export async function fetchClaudeProfileIdentity(accessToken, options = {}) {
	const { data } = await requestClaudeProfile(accessToken, options);
	const key = claudeIdentityKey(data?.account?.uuid, data?.organization?.uuid);
	if (!key) return null;
	const email = data.account.email_address ?? data.account.email;
	return { key, email: typeof email === "string" && email ? email : null };
}

/**
 * Resolve the organization a token acts for, for organization-scoped calls.
 * The UUID is a request path component only; callers must never display it.
 * @param {string} accessToken
 * @param {{ fetchFn?: typeof fetch }} [options]
 * @returns {Promise<{ organizationUuid: string } | { failure: "auth" | "rate_limited" | "unavailable" }>}
 */
export async function fetchClaudeOrganizationUuid(accessToken, options = {}) {
	const { status, data } = await requestClaudeProfile(accessToken, options);
	if (status === 401 || status === 403) return { failure: "auth" };
	if (status === 429) return { failure: "rate_limited" };
	const organizationUuid = data?.organization?.uuid;
	return typeof organizationUuid === "string" && /^[A-Za-z0-9-]{1,64}$/.test(organizationUuid)
		? { organizationUuid } : { failure: "unavailable" };
}

/**
 * Claude Code's own record of its logged-in account (`oauthAccount` in
 * `~/.claude.json`), used when its credential is too stale to query.
 * @param {string} [path]
 * @returns {{ key: string, email: string | null } | null}
 */
export function readClaudeCodeAccountHint(path = join(homedir(), ".claude.json")) {
	try {
		const account = JSON.parse(readFileSync(path, "utf-8"))?.oauthAccount;
		const key = claudeIdentityKey(account?.accountUuid, account?.organizationUuid);
		if (!key) return null;
		return { key, email: typeof account.emailAddress === "string" && account.emailAddress ? account.emailAddress : null };
	} catch {
		return null;
	}
}
