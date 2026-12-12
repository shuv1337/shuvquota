/**
 * Explicit Claude limit-reset claims (Claude Code's "cedar_ember" program).
 * Never called by quota discovery or refresh; never refreshes or writes credentials.
 */
import { randomUUID } from "node:crypto";
import * as defaultStore from "./credential-store.js";
import { CLAUDE_TOKEN_FIELDS, normalizeEntryTokens } from "./token-match.js";
import { isHardExpired } from "./providers/_util.js";
import { getClaudeUserAgent } from "./claude-identity.js";
import { fetchClaudeOrganizationUuid } from "./claude-profile.js";
import { classifyClaudeGrant, claudeResetInstant } from "./claude-limit-resets.js";
import { formatResetInstant } from "./display.js";
import {
	CLAUDE_OAUTH_BETA, CLAUDE_OAUTH_USAGE_URL, CLAUDE_OAUTH_VERSION, CLAUDE_ORGANIZATIONS_URL,
	CLAUDE_RESET_CLAIM_TIMEOUT_MS, CLAUDE_TIMEOUT_MS,
} from "./constants.js";

export const CLAUDE_RESET_TYPES = ["weekly", "fable", "session", "full"];
const TYPE_KINDS = { weekly: ["weekly"], fable: ["fable", "new-model"], session: ["session"], full: ["full"] };
const KIND_LABELS = { fable: "Fable", "new-model": "New-model (Fable)", weekly: "Weekly", session: "5-hour", full: "Full", other: "Other" };
const RESULTS = new Set(["reset", "already_used", "not_limited", "cooldown", "ineligible", "unavailable"]);
const REASONS = new Set([
	"config_off", "tier", "seat", "mobile", "surface", "cli_version", "no_grant", "tenure",
	"other_experiment", "unavailable", "unknown", "paused", "expired", "unknown_grant", "not_next_grant",
	"grant_id_required", "not_limited", "already_used", "cooldown", "stamp_indeterminate",
	"reset_unconfirmed", "needs_limit",
]);
const GRANT_ID = /^[a-z0-9_-]{1,40}$/;
const REQUEST_ID = /^[A-Za-z0-9_-]{1,64}$/;
const LIMIT_NAME = /^[a-z0-9_]{1,40}$/;
/** Exit code when a claim was sent but its outcome is unknown. */
export const UNCERTAIN_EXIT_CODE = 3;

/** A reset failure with a fixed, display-safe message and its exit code. */
export class ClaudeResetError extends Error {
	constructor(message, kind, exitCode = 1) {
		super(message);
		this.kind = kind;
		this.exitCode = exitCode;
	}
}

function resetError(message, kind, exitCode = 1) {
	return new ClaudeResetError(message, kind, exitCode);
}

/** Validate a cedar_ember grant identifier before any network call. */
export function validateClaudeGrantId(value) {
	if (typeof value !== "string" || !GRANT_ID.test(value)) {
		throw resetError("Claude grant IDs are 1-40 lowercase letters, digits, '_' or '-'.", "usage");
	}
	return value;
}

/** Validate a reset request (idempotency) identifier before any network call. */
export function validateClaudeRequestId(value) {
	if (typeof value !== "string" || !REQUEST_ID.test(value)) {
		throw resetError("Claude reset request IDs are 1-64 letters, digits, '_' or '-'.", "usage");
	}
	return value;
}

/** Fixed-vocabulary reason; anything else becomes "unknown". */
function safeReason(value) {
	if (value == null) return null;
	return REASONS.has(value) ? value : "unknown";
}

function headers(access, userAgent) {
	return {
		Authorization: `Bearer ${access}`,
		"anthropic-version": CLAUDE_OAUTH_VERSION,
		"anthropic-beta": CLAUDE_OAUTH_BETA,
		"User-Agent": userAgent,
	};
}

/** Identifier-bearing view of one grant; `id` goes to stderr only, never JSON. */
function projectGrant(grant, nextGrantId) {
	return {
		id: grant.id,
		kind: classifyClaudeGrant(grant),
		resetsLeft: Number.isSafeInteger(grant.resets_left) ? grant.resets_left : null,
		expiresAt: claudeResetInstant(grant.ends_at),
		startsAt: claudeResetInstant(grant.starts_at),
		usableNow: grant.usable_now === true,
		useRequiresLimit: grant.use_requires_limit !== false,
		unavailableReason: safeReason(grant.unavailable_reason),
		next: grant.id === nextGrantId,
	};
}

/** Why a held grant cannot be claimed now, or null. */
function grantBlocker(grant, now) {
	if (!Number.isSafeInteger(grant.resets_left) || grant.resets_left <= 0) return { code: "spent" };
	if (grant.paused === true) return { code: "paused" };
	const ends = claudeResetInstant(grant.ends_at);
	if ((grant.ends_at != null && !ends) || (ends && Date.parse(ends) <= now)) return { code: "expired" };
	const starts = claudeResetInstant(grant.starts_at);
	if (grant.starts_at != null && !starts) return { code: "not_usable", reason: "unknown" };
	if (starts && Date.parse(starts) > now) return { code: "not_started", startsAt: starts };
	if (grant.usable_now !== true) {
		const reason = safeReason(grant.unavailable_reason);
		if (grant.use_requires_limit !== false && [null, "not_limited", "needs_limit"].includes(reason)) {
			return { code: "requires_limit" };
		}
		return { code: "not_usable", reason };
	}
	return null;
}

const expiryOrder = grant => (grant.expiresAt ? Date.parse(grant.expiresAt) : Infinity);

/**
 * Choose the grant to claim from a cedar_ember status block (pure).
 * Without grantId: held, unpaused, started, unexpired, usable_now grants of the
 * requested type; soonest expiry first, next_grant_id on ties. With retry
 * (explicit grant and request IDs), only listing and type are checked.
 * @returns {{ grant: object, blocked: null } | { grant: object | null, blocked: object }}
 */
export function selectClaudeGrant(block, { type, grantId, retry = false, now = Date.now() } = {}) {
	if (!retry && block?.eligible !== true) {
		return { grant: null, blocked: { code: "ineligible", reason: safeReason(block?.ineligible_reason) ?? "unknown" } };
	}
	const cooldown = claudeResetInstant(block?.cooldown_until);
	if (!retry && cooldown && Date.parse(cooldown) > now) return { grant: null, blocked: { code: "cooldown", until: cooldown } };
	const nextGrantId = block?.next_grant_id;
	const grants = (Array.isArray(block?.grants) ? block.grants : [])
		.filter(grant => grant && typeof grant.id === "string" && GRANT_ID.test(grant.id));
	const matches = grant => !type || TYPE_KINDS[type].includes(classifyClaudeGrant(grant));
	if (grantId !== undefined) {
		const grant = grants.find(item => item.id === grantId);
		if (!grant) return { grant: null, blocked: { code: "grant_not_listed" } };
		const projected = projectGrant(grant, nextGrantId);
		if (!matches(grant)) return { grant: projected, blocked: { code: "type_mismatch", type } };
		const blocker = retry ? null : grantBlocker(grant, now);
		return { grant: projected, blocked: blocker };
	}
	const candidates = grants.filter(matches);
	const usable = candidates.filter(grant => !grantBlocker(grant, now)).map(grant => projectGrant(grant, nextGrantId));
	if (usable.length) {
		usable.sort((a, b) => expiryOrder(a) - expiryOrder(b) || Number(b.next) - Number(a.next));
		return { grant: usable[0], blocked: null };
	}
	// Explain the soonest-expiring grant that is still held.
	const held = candidates.map(grant => ({ grant: projectGrant(grant, nextGrantId), blocker: grantBlocker(grant, now) }))
		.filter(item => !["spent", "expired"].includes(item.blocker.code))
		.sort((a, b) => expiryOrder(a.grant) - expiryOrder(b.grant) || Number(b.grant.next) - Number(a.grant.next));
	if (!held.length) return { grant: null, blocked: { code: "no_grants", ...(type ? { type } : {}) } };
	return { grant: held[0].grant, blocked: held[0].blocker };
}

function failureMessage(failure, what) {
	if (failure === "auth") {
		return `Claude rejected the access token while ${what}. Run cq claude quota <label> (managed refresh) or cq claude reauth <label>, then retry.`;
	}
	if (failure === "rate_limited") return `Claude rate limited ${what}. Try again later.`;
	return `Could not complete ${what}. Try again later.`;
}

async function readResetStatus(access, { fetchFn, userAgent }) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), CLAUDE_TIMEOUT_MS);
	try {
		const response = await fetchFn(`${CLAUDE_OAUTH_USAGE_URL}?cedar_ember=1&skip_spend=1`, {
			method: "GET", headers: headers(access, userAgent), signal: controller.signal,
		});
		if (!response.ok) {
			await response.body?.cancel();
			return { failure: response.status === 401 || response.status === 403 ? "auth"
				: response.status === 429 ? "rate_limited" : "unavailable" };
		}
		const block = (await response.json())?.cedar_ember;
		return block && typeof block === "object" ? { block } : { failure: "unavailable" };
	} catch {
		return { failure: "unavailable" };
	} finally {
		clearTimeout(timer);
	}
}

function managedAccess(label, { store, home, now }) {
	if (typeof label !== "string" || !label.trim()) throw resetError("Provide an exact managed account label.", "usage");
	const rows = store.listManagedAccounts("claude", home ? { home } : {})
		.filter(row => row.label === label && row.raw?.enrollment === "independent");
	if (rows.length !== 1) {
		throw resetError("Reset requires exactly one independently enrolled Claude account with this label. Use cq claude add <label>.", "precondition");
	}
	const tokens = normalizeEntryTokens(rows[0].raw, CLAUDE_TOKEN_FIELDS);
	if (typeof tokens.access !== "string" || !tokens.access || isHardExpired(tokens.access, tokens.expires, now)) {
		throw resetError("Claude access token is missing or expired. Refresh via cq claude quota <label>, or use cq claude reauth <label>, then retry.", "precondition");
	}
	return tokens.access;
}

function normalizeClaim(body) {
	if (!body || typeof body !== "object" || !RESULTS.has(body.result)) return null;
	return {
		result: body.result,
		reason: safeReason(body.reason),
		resetsLeft: Number.isSafeInteger(body.resets_left) && body.resets_left >= 0 ? body.resets_left : null,
		cleared: Array.isArray(body.cleared) ? body.cleared.filter(name => typeof name === "string" && LIMIT_NAME.test(name)) : [],
		weeklyResetsAt: claudeResetInstant(body.weekly_resets_at),
	};
}

/**
 * Claim (or, with dryRun, only select) one held Claude limit reset on an exact
 * owned label. POSTs at most once; no retries, refreshes, or credential writes.
 * Pass the same grantId and requestId to retry an uncertain claim.
 */
export async function claimClaudeReset(label, {
	type, grantId, requestId, dryRun = false, store = defaultStore, home,
	fetchFn = globalThis.fetch, userAgent, now = Date.now(),
	timeoutMs = CLAUDE_RESET_CLAIM_TIMEOUT_MS, onBeforeSend = () => {},
} = {}) {
	if (type !== undefined && !CLAUDE_RESET_TYPES.includes(type)) {
		throw resetError(`--type must be one of ${CLAUDE_RESET_TYPES.join(", ")}.`, "usage");
	}
	if (grantId !== undefined) validateClaudeGrantId(grantId);
	if (requestId !== undefined) validateClaudeRequestId(requestId);
	const retry = grantId !== undefined && requestId !== undefined;
	const id = requestId ?? randomUUID();
	const access = managedAccess(label, { store, home, now });
	const agent = userAgent ?? await getClaudeUserAgent();

	const status = await readResetStatus(access, { fetchFn, userAgent: agent });
	let selection;
	if (status.block) selection = selectClaudeGrant(status.block, { type, grantId, retry, now });
	else if (retry && status.failure !== "auth") {
		// A retry of an uncertain claim may proceed without fresh status.
		selection = { grant: { id: grantId, kind: null, resetsLeft: null, expiresAt: null, startsAt: null,
			usableNow: null, useRequiresLimit: null, unavailableReason: null, next: false }, blocked: null };
	} else {
		throw resetError(`${failureMessage(status.failure, "the reset status read")} Nothing was sent.`, status.failure);
	}
	const { grant, blocked } = selection;
	if (blocked) return { sent: false, dryRun, grant, blocked };

	const profile = await fetchClaudeOrganizationUuid(access, { fetchFn });
	if (!profile.organizationUuid) {
		throw resetError(`${failureMessage(profile.failure, "the account profile read")} Nothing was sent.`, profile.failure);
	}
	if (dryRun) return { sent: false, dryRun, grant, blocked: null };

	await onBeforeSend({ requestId: id, grantId: grant.id });
	const retryHint = `reuse --grant-id ${grant.id} --request-id ${id} with the same account; do not generate a new ID`;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	let response;
	try {
		response = await fetchFn(`${CLAUDE_ORGANIZATIONS_URL}/${encodeURIComponent(profile.organizationUuid)}/reset_rate_limits`, {
			method: "POST",
			headers: { ...headers(access, agent), "Content-Type": "application/json", accept: "application/json" },
			body: JSON.stringify({ program: "cedar_ember", grant_id: grant.id, request_id: id }),
			signal: controller.signal,
		});
		if (response.status === 401 || response.status === 403 || response.status === 429) {
			await response.body?.cancel();
			const failure = response.status === 429 ? "rate_limited" : "auth";
			throw resetError(`${failureMessage(failure, "the reset claim")} No reset was confirmed; to retry, ${retryHint}.`, failure);
		}
		if (!response.ok) throw new Error("status");
		const claim = normalizeClaim(await response.json());
		if (!claim) throw new Error("response");
		return { sent: true, dryRun: false, grant, blocked: null, requestId: id, ...claim };
	} catch (error) {
		if (error instanceof ClaudeResetError) throw error;
		// Transport errors and server bodies are not safe display strings.
		throw resetError(`Reset result is uncertain. Check cq claude quota <label> before retrying; ${retryHint}.`, "uncertain", UNCERTAIN_EXIT_CODE);
	} finally {
		clearTimeout(timer);
	}
}

function kindLabel(kind) {
	return KIND_LABELS[kind] ?? "Claude";
}

/** Human description of one grant: kind, resets left, expiry in the given zone. */
export function describeClaudeGrant(grant, { timeZone } = {}) {
	if (!grant?.kind) return "requested grant (status unavailable)";
	return [
		`${kindLabel(grant.kind)} reset`,
		...(grant.resetsLeft === null ? [] : [`${grant.resetsLeft} left`]),
		grant.expiresAt ? `expires ${formatResetInstant(grant.expiresAt, { compact: false, timeZone })}` : "no expiry reported",
	].join(" · ");
}

function blockedMessage(blocked, grant, { timeZone }) {
	const when = value => formatResetInstant(value, { compact: false, timeZone });
	const which = grant?.kind ? `${kindLabel(grant.kind)} reset` : "That grant";
	switch (blocked.code) {
		case "ineligible": return `Account is not eligible for Claude limit resets (${blocked.reason}).`;
		case "cooldown": return `Claude limit resets are on cooldown until ${when(blocked.until)}.`;
		case "no_grants": return blocked.type ? `No held ${blocked.type} resets.` : "No held limit resets.";
		case "grant_not_listed": return "Claude does not list that grant ID for this account.";
		case "type_mismatch": return `That grant is a ${kindLabel(grant?.kind)} reset, not ${blocked.type}.`;
		case "spent": return `${which} has no resets left.`;
		case "paused": return `${which} is paused.`;
		case "expired": return `${which} has expired.`;
		case "not_started": return `${which} becomes usable ${when(blocked.startsAt)}.`;
		case "requires_limit": return `${which} is usable once you reach the limit it refills.`;
		default: return `${which} is not usable now (${blocked.reason ?? "unknown"}).`;
	}
}

const RESULT_MESSAGES = {
	already_used: "Already used: this reset was redeemed before; no additional reset was used.",
	not_limited: "Not at the limit this reset clears; nothing was redeemed.",
	cooldown: "Limit resets are on cooldown; nothing was redeemed.",
	ineligible: "Account is not eligible for limit resets; nothing was redeemed.",
	unavailable: "This reset is unavailable; nothing was redeemed.",
};

/**
 * Present a claimClaudeReset outcome: `{ lines, json, exitCode }`.
 * JSON never contains tokens, grant/organization/account IDs, or emails.
 */
export function presentClaudeReset(outcome, { timeZone } = {}) {
	const grant = outcome.grant;
	const grantDetail = grant ? {
		kind: grant.kind, resetsLeft: grant.resetsLeft, expiresAt: grant.expiresAt, startsAt: grant.startsAt,
		usableNow: grant.usableNow, useRequiresLimit: grant.useRequiresLimit, unavailableReason: grant.unavailableReason,
	} : null;
	if (!outcome.sent) {
		const wouldClaim = !outcome.blocked;
		const lines = [];
		if (grant) lines.push(`${outcome.dryRun && wouldClaim ? "Would claim" : "Grant"}: ${describeClaudeGrant(grant, { timeZone })}`);
		if (grant?.kind) {
			lines.push(`Usable now: ${grant.usableNow ? "yes" : "no"}${grant.unavailableReason ? ` (${grant.unavailableReason})` : ""}`);
			lines.push(`Requires being at its limit: ${grant.useRequiresLimit ? "yes" : "no"}`);
		}
		if (wouldClaim && grant?.useRequiresLimit) {
			lines.push("Claude may answer not_limited unless you are at the limit this reset clears.");
		}
		if (outcome.blocked) lines.push(blockedMessage(outcome.blocked, grant, { timeZone }));
		lines.push(wouldClaim ? "Dry run: no claim was sent." : outcome.dryRun ? "No claim would be sent." : "Nothing was sent.");
		const blocked = outcome.blocked ? { ...outcome.blocked } : null;
		return {
			lines, exitCode: wouldClaim ? 0 : 1,
			json: outcome.dryRun ? { provider: "claude", dryRun: true, wouldClaim, grant: grantDetail, blocked }
				: { provider: "claude", result: "not_sent", grant: grantDetail, blocked },
		};
	}
	let message = RESULT_MESSAGES[outcome.result];
	if (outcome.result === "reset") {
		message = `Reset applied${outcome.cleared.length ? `; cleared ${outcome.cleared.join(", ")}` : ""}`
			+ `${outcome.resetsLeft === null ? "" : `; ${outcome.resetsLeft} left`}.`
			+ (outcome.weeklyResetsAt ? ` Weekly limit now resets ${formatResetInstant(outcome.weeklyResetsAt, { compact: false, timeZone })}.` : "");
	}
	if (outcome.reason) message += ` Reason: ${outcome.reason}.`;
	return {
		lines: [message],
		exitCode: ["reset", "already_used"].includes(outcome.result) ? 0 : 1,
		json: {
			provider: "claude", result: outcome.result, reason: outcome.reason, resetsLeft: outcome.resetsLeft,
			cleared: outcome.cleared, weeklyResetsAt: outcome.weeklyResetsAt,
			grant: { kind: grant?.kind ?? null, expiresAt: grant?.expiresAt ?? null }, requestId: outcome.requestId,
		},
	};
}
