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
/** Claim and ineligibility reasons Claude Code knows. */
const REASONS = new Set([
	"config_off", "tier", "seat", "mobile", "surface", "cli_version", "no_grant", "tenure",
	"other_experiment", "unavailable", "unknown", "paused", "expired", "unknown_grant", "not_next_grant",
	"grant_id_required", "not_limited", "already_used", "cooldown", "stamp_indeterminate",
	"reset_unconfirmed", "needs_limit",
]);
/** Reasons that mean the claim may have applied but was not confirmed. */
const UNCONFIRMED_REASONS = new Set(["stamp_indeterminate", "reset_unconfirmed"]);
/** A grant's `unavailable_reason`, worded as Claude Code words it. */
const STATUS_REASON_TEXT = {
	cooldown: "on cooldown",
	blocked_five_hour: "can't be used while you're at your 5-hour limit",
	blocked_seven_day: "can't be used while you're at your weekly limit",
	blocked_opus: "can't be used while you're at your Opus weekly limit",
	blocked_sonnet: "can't be used while you're at your Sonnet weekly limit",
	blocked_other: "can't be used while you're at another limit it doesn't refill",
	cannot_clear: "doesn't refill the limit you've reached",
	needs_limit: "usable once you reach a limit it refills",
	not_limited: "usable once you reach a limit it refills",
	unavailable: "unavailable right now",
	paused: "paused",
	expired: "expired",
	unknown: "unknown reason",
};
/** Limit names Claude Code itself recognizes in `cleared`; anything else is dropped. */
const CLEARED_LABELS = {
	five_hour: "5-hour",
	seven_day: "weekly",
	seven_day_overage_included: "weekly (overage included)",
	seven_day_opus: "Opus weekly",
	seven_day_sonnet: "Sonnet weekly",
	seven_day_cowork: "Cowork weekly",
	seven_day_omelette: "Omelette weekly",
	seven_day_oauth_apps: "OAuth apps weekly",
};
const GRANT_ID = /^[a-z0-9_-]{1,40}$/;
const REQUEST_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** Exit codes: nothing redeemed, usage error, outcome unknown. */
export const NOT_REDEEMED_EXIT_CODE = 1;
export const USAGE_EXIT_CODE = 2;
export const UNCERTAIN_EXIT_CODE = 3;

/** A reset failure with a fixed, display-safe message and its exit code. */
export class ClaudeResetError extends Error {
	constructor(message, kind, exitCode = NOT_REDEEMED_EXIT_CODE) {
		super(message);
		this.kind = kind;
		this.exitCode = exitCode;
	}
}

function resetError(message, kind, exitCode = NOT_REDEEMED_EXIT_CODE) {
	return new ClaudeResetError(message, kind, exitCode);
}

/** Validate a cedar_ember grant identifier before any network call. */
export function validateClaudeGrantId(value) {
	if (typeof value !== "string" || !GRANT_ID.test(value)) {
		throw resetError("Claude grant IDs are 1-40 lowercase letters, digits, '_' or '-'.", "usage", USAGE_EXIT_CODE);
	}
	return value;
}

/** Validate a reset request (idempotency) identifier before any network call. */
export function validateClaudeRequestId(value) {
	if (typeof value !== "string" || !REQUEST_ID.test(value)) {
		throw resetError("Claude reset request IDs are 1-64 letters, digits, '_' or '-'.", "usage", USAGE_EXIT_CODE);
	}
	return value;
}

/** Fixed-vocabulary reason; anything else becomes "unknown". */
function safeReason(value, allowed = REASONS) {
	if (value == null) return null;
	return allowed.has(value) ? value : "unknown";
}

const STATUS_REASONS = new Set(Object.keys(STATUS_REASON_TEXT));
const statusReason = value => safeReason(value, STATUS_REASONS);

function headers(access, userAgent) {
	return {
		Authorization: `Bearer ${access}`,
		"anthropic-version": CLAUDE_OAUTH_VERSION,
		"anthropic-beta": CLAUDE_OAUTH_BETA,
		"User-Agent": userAgent,
	};
}

const nonNegative = value => (Number.isSafeInteger(value) && value >= 0 ? value : null);

/** Identifier-bearing view of one grant; `id` goes to stderr only, never JSON. */
function projectGrant(grant, nextGrantId) {
	return {
		id: grant.id,
		kind: classifyClaudeGrant(grant),
		resetsLeft: nonNegative(grant.resets_left),
		expiresAt: claudeResetInstant(grant.ends_at),
		startsAt: claudeResetInstant(grant.starts_at),
		usableNow: grant.usable_now === true,
		useRequiresLimit: grant.use_requires_limit !== false,
		unavailableReason: statusReason(grant.unavailable_reason),
		next: grant.id === nextGrantId,
	};
}

/** Why a held grant cannot be claimed now, or null. */
function grantBlocker(grant, now) {
	if (!Number.isSafeInteger(grant.resets_left) || grant.resets_left <= 0) return { code: "spent" };
	if (grant.paused === true) return { code: "paused" };
	const ends = claudeResetInstant(grant.ends_at);
	const starts = claudeResetInstant(grant.starts_at);
	// Malformed dates are not evidence of either expiry or availability.
	if ((grant.ends_at != null && !ends) || (grant.starts_at != null && !starts)) return { code: "not_usable", reason: "unknown" };
	if (ends && Date.parse(ends) <= now) return { code: "expired" };
	if (starts && Date.parse(starts) > now) return { code: "not_started", startsAt: starts };
	if (grant.usable_now !== true) {
		const reason = statusReason(grant.unavailable_reason);
		if (grant.use_requires_limit !== false && [null, "not_limited", "needs_limit"].includes(reason)) {
			return { code: "requires_limit" };
		}
		return { code: "not_usable", reason: reason ?? "unknown" };
	}
	return null;
}

/** Soonest expiry first; a missing expiry sorts last; then Claude's next grant. */
function compareGrants(a, b) {
	if (a.expiresAt !== b.expiresAt) {
		if (a.expiresAt === null) return 1;
		if (b.expiresAt === null) return -1;
		const difference = Date.parse(a.expiresAt) - Date.parse(b.expiresAt);
		if (difference) return difference;
	}
	return Number(b.next) - Number(a.next);
}

function listedGrants(block) {
	return (Array.isArray(block?.grants) ? block.grants : [])
		.filter(grant => grant && typeof grant.id === "string" && GRANT_ID.test(grant.id));
}

/**
 * Choose the grant to claim from a cedar_ember status block (pure). Every check
 * always applies: eligibility, cooldown, held, unpaused, started, unexpired,
 * usable now, and the requested type. A grantId only pins which grant.
 * Otherwise the soonest-expiring usable grant wins, next_grant_id on ties.
 * @returns {{ grant: object, blocked: null } | { grant: object | null, blocked: object }}
 */
export function selectClaudeGrant(block, { type, grantId, now = Date.now() } = {}) {
	if (block?.eligible !== true) {
		return { grant: null, blocked: { code: "ineligible", reason: safeReason(block?.ineligible_reason) ?? "unknown" } };
	}
	const cooldown = claudeResetInstant(block?.cooldown_until);
	if (cooldown && Date.parse(cooldown) > now) return { grant: null, blocked: { code: "cooldown", until: cooldown } };
	const nextGrantId = block?.next_grant_id;
	const grants = listedGrants(block);
	const matches = grant => !type || TYPE_KINDS[type].includes(classifyClaudeGrant(grant));
	if (grantId !== undefined) {
		const grant = grants.find(item => item.id === grantId);
		if (!grant) return { grant: null, blocked: { code: "grant_not_listed" } };
		const projected = projectGrant(grant, nextGrantId);
		if (!matches(grant)) return { grant: projected, blocked: { code: "type_mismatch", type } };
		return { grant: projected, blocked: grantBlocker(grant, now) };
	}
	const candidates = grants.filter(matches);
	const usable = candidates.filter(grant => !grantBlocker(grant, now)).map(grant => projectGrant(grant, nextGrantId));
	if (usable.length) return { grant: usable.sort(compareGrants)[0], blocked: null };
	// Explain the soonest-expiring grant that is still held.
	const held = candidates.map(grant => ({ grant: projectGrant(grant, nextGrantId), blocker: grantBlocker(grant, now) }))
		.filter(item => !["spent", "expired"].includes(item.blocker.code))
		.sort((a, b) => compareGrants(a.grant, b.grant));
	if (!held.length) return { grant: null, blocked: { code: "no_grants", ...(type ? { type } : {}) } };
	return { grant: held[0].grant, blocked: held[0].blocker };
}

function failureMessage(failure, what) {
	if (failure === "auth") {
		return `Claude rejected the access token while ${what}. Run cq claude quota <label> (managed refresh) or cq claude reauth <label>.`;
	}
	if (failure === "rate_limited") return `Claude rate limited ${what}.`;
	return `Could not complete ${what}.`;
}

/** The only safe way to settle an attempt whose outcome is unknown. */
export function claudeRetryCommand(grantId, requestId) {
	return `cq claude reset <label> --retry --grant-id ${grantId} --request-id ${requestId}`;
}

function uncertainGuidance(grantId, requestId) {
	return `Check cq claude quota <label>, then rerun ${claudeRetryCommand(grantId, requestId)}. Do not generate a new ID.`;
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

function managedAccess(label, { store, home, now, exitCode }) {
	if (typeof label !== "string" || !label.trim()) throw resetError("Provide an exact managed account label.", "usage", USAGE_EXIT_CODE);
	const rows = store.listManagedAccounts("claude", home ? { home } : {})
		.filter(row => row.label === label && row.raw?.enrollment === "independent");
	if (rows.length !== 1) {
		throw resetError("Reset requires exactly one independently enrolled Claude account with this label. Use cq claude add <label>.", "precondition", exitCode);
	}
	const tokens = normalizeEntryTokens(rows[0].raw, CLAUDE_TOKEN_FIELDS);
	if (typeof tokens.access !== "string" || !tokens.access || isHardExpired(tokens.access, tokens.expires, now)) {
		throw resetError("Claude access token is missing or expired. Refresh via cq claude quota <label>, or use cq claude reauth <label>, then retry.", "precondition", exitCode);
	}
	return tokens.access;
}

function normalizeClaim(body) {
	if (!body || typeof body !== "object" || !RESULTS.has(body.result)) return null;
	return {
		result: body.result,
		reason: safeReason(body.reason),
		resetsLeft: nonNegative(body.resets_left),
		cleared: Array.isArray(body.cleared) ? body.cleared.filter(name => Object.hasOwn(CLEARED_LABELS, name)) : [],
		weeklyResetsAt: claudeResetInstant(body.weekly_resets_at),
	};
}

/** Unsettled per Claude Code: result unavailable, or an unconfirmed-stamp reason without success. */
function isUnsettled(claim) {
	return claim.result === "unavailable"
		|| (!["reset", "already_used"].includes(claim.result) && UNCONFIRMED_REASONS.has(claim.reason));
}

/**
 * Claim (or, with dryRun, only select) one held Claude limit reset on an exact
 * owned label. POSTs at most once; no automatic retries, refreshes, or
 * credential writes. `retry` resends an earlier uncertain claim: it needs the
 * same grantId and requestId and skips usability checks, since a spent grant is
 * the expected state after an unconfirmed success.
 */
export async function claimClaudeReset(label, {
	type, grantId, requestId, retry = false, dryRun = false, store = defaultStore, home,
	fetchFn = globalThis.fetch, userAgent, now = Date.now(),
	timeoutMs = CLAUDE_RESET_CLAIM_TIMEOUT_MS, onBeforeSend = () => {},
} = {}) {
	if (type !== undefined && !CLAUDE_RESET_TYPES.includes(type)) {
		throw resetError(`--type must be one of ${CLAUDE_RESET_TYPES.join(", ")}.`, "usage", USAGE_EXIT_CODE);
	}
	if (grantId !== undefined) validateClaudeGrantId(grantId);
	if (requestId !== undefined) validateClaudeRequestId(requestId);
	if (retry && (grantId === undefined || requestId === undefined)) {
		throw resetError("--retry requires both --grant-id and --request-id from the earlier attempt.", "usage", USAGE_EXIT_CODE);
	}
	if (retry && (dryRun || type !== undefined)) {
		throw resetError("--retry cannot be combined with --dry-run or --type.", "usage", USAGE_EXIT_CODE);
	}
	// A retry that cannot be sent leaves the earlier attempt unresolved.
	const pending = retry ? UNCERTAIN_EXIT_CODE : NOT_REDEEMED_EXIT_CODE;
	const notSent = retry ? `Nothing was sent; the earlier attempt is still unresolved. ${uncertainGuidance(grantId, requestId)}`
		: "Nothing was sent.";
	const id = requestId ?? randomUUID();
	const access = managedAccess(label, { store, home, now, exitCode: pending });
	const agent = userAgent ?? await getClaudeUserAgent();

	const status = await readResetStatus(access, { fetchFn, userAgent: agent });
	if (!status.block) throw resetError(`${failureMessage(status.failure, "the reset status read")} ${notSent}`, status.failure, pending);
	let grant;
	let listed = true;
	if (retry) {
		const found = listedGrants(status.block).find(item => item.id === grantId);
		listed = Boolean(found);
		grant = found ? projectGrant(found, status.block.next_grant_id)
			: { id: grantId, kind: null, resetsLeft: null, expiresAt: null, startsAt: null,
				usableNow: null, useRequiresLimit: null, unavailableReason: null, next: false };
	} else {
		const selection = selectClaudeGrant(status.block, { type, grantId, now });
		if (selection.blocked) return { sent: false, dryRun, grant: selection.grant, blocked: selection.blocked };
		grant = selection.grant;
	}

	const profile = await fetchClaudeOrganizationUuid(access, { fetchFn });
	if (!profile.organizationUuid) {
		throw resetError(`${failureMessage(profile.failure, "the account profile read")} ${notSent}`, profile.failure, pending);
	}
	if (dryRun) return { sent: false, dryRun, grant, blocked: null };

	await onBeforeSend({ requestId: id, grantId: grant.id, retry, listed });
	const guidance = uncertainGuidance(grant.id, id);
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const response = await fetchFn(`${CLAUDE_ORGANIZATIONS_URL}/${encodeURIComponent(profile.organizationUuid)}/reset_rate_limits`, {
			method: "POST",
			headers: { ...headers(access, agent), "Content-Type": "application/json", accept: "application/json" },
			body: JSON.stringify({ program: "cedar_ember", grant_id: grant.id, request_id: id }),
			// Never replay a claim to another location.
			redirect: "error",
			signal: controller.signal,
		});
		if (!response.ok) {
			await response.body?.cancel().catch(() => {});
			if (response.status === 401 || response.status === 403) {
				throw resetError(`${failureMessage("auth", "the reset claim")} No reset was confirmed. Afterwards, rerun ${claudeRetryCommand(grant.id, id)}.`,
					"auth", pending);
			}
			const what = response.status === 429 ? "Claude rate limited the reset claim" : "The reset claim failed";
			throw resetError(`${what}; the reset result is uncertain. ${guidance}`, "uncertain", UNCERTAIN_EXIT_CODE);
		}
		const claim = normalizeClaim(await response.json());
		if (!claim) throw new Error("response");
		return { sent: true, dryRun: false, retry, listed, grant, blocked: null, requestId: id,
			uncertain: isUnsettled(claim), ...claim };
	} catch (error) {
		if (error instanceof ClaudeResetError) throw error;
		// Transport errors (including refused redirects) and server bodies are not safe display strings.
		throw resetError(`Reset result is uncertain. ${guidance}`, "uncertain", UNCERTAIN_EXIT_CODE);
	} finally {
		clearTimeout(timer);
	}
}

function kindLabel(kind) {
	return KIND_LABELS[kind] ?? "Claude";
}

/** Human description of one grant: kind, resets left, expiry in the given zone. */
export function describeClaudeGrant(grant, { timeZone } = {}) {
	if (!grant?.kind) return "requested grant (not listed by Claude)";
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
		case "requires_limit": return `${which} is usable once you reach a limit it refills.`;
		default: return `${which} is not usable now: ${STATUS_REASON_TEXT[blocked.reason] ?? STATUS_REASON_TEXT.unknown}.`;
	}
}

const RESULT_MESSAGES = {
	already_used: "Already used: this reset was redeemed before; no additional reset was used.",
	not_limited: "Not at the limit this reset clears; nothing was redeemed.",
	cooldown: "Limit resets are on cooldown; nothing was redeemed.",
	ineligible: "Account is not eligible for limit resets; nothing was redeemed.",
};

/**
 * Present a claimClaudeReset outcome: `{ lines, json, exitCode, notice }`.
 * `notice` (stderr, JSON mode) carries retry guidance for uncertain outcomes.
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
			const why = grant.unavailableReason ? ` (${STATUS_REASON_TEXT[grant.unavailableReason]})` : "";
			lines.push(`Usable now: ${grant.usableNow ? "yes" : "no"}${why}`);
			lines.push(`Requires being at its limit: ${grant.useRequiresLimit ? "yes" : "no"}`);
		}
		if (wouldClaim && grant?.useRequiresLimit) {
			lines.push("Claude may answer not_limited unless you are at the limit this reset clears.");
		}
		if (outcome.blocked) lines.push(blockedMessage(outcome.blocked, grant, { timeZone }));
		lines.push(wouldClaim ? "Dry run: no claim was sent." : outcome.dryRun ? "No claim would be sent." : "Nothing was sent.");
		const blocked = outcome.blocked ? { ...outcome.blocked } : null;
		return {
			lines, exitCode: wouldClaim ? 0 : NOT_REDEEMED_EXIT_CODE, notice: null,
			json: outcome.dryRun ? { provider: "claude", dryRun: true, wouldClaim, grant: grantDetail, blocked }
				: { provider: "claude", result: "not_sent", grant: grantDetail, blocked },
		};
	}
	const cleared = outcome.cleared.map(name => CLEARED_LABELS[name]).join(", ");
	const reason = outcome.reason ? ` Reason: ${outcome.reason}.` : "";
	let message;
	let notice = null;
	let exitCode = NOT_REDEEMED_EXIT_CODE;
	if (outcome.uncertain) {
		notice = `Reset result is uncertain (Claude answered ${outcome.result}${outcome.reason ? `, ${outcome.reason}` : ""}`
			+ `${cleared ? `; reported cleared: ${cleared}` : ""}). ${uncertainGuidance(grant.id, outcome.requestId)}`;
		message = notice;
		exitCode = UNCERTAIN_EXIT_CODE;
	} else if (outcome.result === "reset") {
		message = `Reset applied${cleared ? `; cleared ${cleared}` : ""}`
			+ `${outcome.resetsLeft === null ? "" : `; ${outcome.resetsLeft} left`}.`
			+ (outcome.weeklyResetsAt ? ` Weekly limit now resets ${formatResetInstant(outcome.weeklyResetsAt, { compact: false, timeZone })}.` : "")
			+ reason;
		exitCode = 0;
	} else {
		message = RESULT_MESSAGES[outcome.result] + reason;
		if (outcome.result === "already_used") exitCode = 0;
	}
	return {
		lines: [message], exitCode, notice,
		json: {
			provider: "claude", result: outcome.result, reason: outcome.reason, resetsLeft: outcome.resetsLeft,
			cleared: outcome.cleared, weeklyResetsAt: outcome.weeklyResetsAt,
			grant: { kind: grant?.kind ?? null, expiresAt: grant?.expiresAt ?? null }, requestId: outcome.requestId,
			...(outcome.uncertain ? { uncertain: true } : {}),
		},
	};
}
