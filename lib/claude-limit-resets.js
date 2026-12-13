/** Pure Claude reset-grant normalization. No redemption or credential access. */

const TYPES = ["fable", "new-model", "weekly", "session", "full", "other"];
const LABELS = { fable: "Fable", "new-model": "New-model", weekly: "Weekly", session: "5-hour", full: "Full", other: "Other" };

function instant(value) {
	if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return null;
	const date = new Date(value);
	return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/** Construct a safe, identifier-free reset group for snapshots and JSON. */
export function projectLimitReset(value) {
	if (!value || !TYPES.includes(value.type) || !Number.isSafeInteger(value.count) || value.count <= 0) return null;
	return { type: value.type, count: value.count, expiresAt: instant(value.expiresAt),
		...(instant(value.startsAt) ? { startsAt: instant(value.startsAt) } : {}) };
}

/** Kind of one cedar_ember grant: fable, new-model, weekly, session, full, or other. */
export function classifyClaudeGrant(grant) {
	const namesFable = grant?.type === "fable" || (typeof grant?.label === "string" && /\bfable\b/i.test(grant.label));
	if (grant?.gives_back_weekly === true) return namesFable ? "fable" : "new-model";
	if (TYPES.includes(grant?.type)) return grant.type;
	const clears = Array.isArray(grant?.clears) ? grant.clears : [];
	const session = clears.includes("five_hour");
	const weekly = clears.some(value => typeof value === "string" && value.startsWith("seven_day"));
	return session && weekly ? "full" : session ? "session" : weekly ? "weekly" : "other";
}

/** ISO instant for a provider timestamp, or null when absent or malformed. */
export function claudeResetInstant(value) {
	return instant(value);
}

const WRAPPERS = ["usage", "quotas", "quota"];
const plainObject = value => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** Name of the payload's wrapper object, or null when the payload holds the fields itself. */
function wrapperKey(payload) {
	const key = WRAPPERS.find(name => payload[name] != null);
	return key && plainObject(payload[key]) ? key : null;
}

/**
 * The object holding Claude's limit fields and reset status: the usage payload
 * itself, or its `usage` / `quotas` / `quota` wrapper. Null for a non-object.
 */
export function claudeUsageRoot(payload) {
	if (!plainObject(payload)) return null;
	const key = wrapperKey(payload);
	return key ? payload[key] : payload;
}

/**
 * The cedar_ember status object of a usage payload, or null. The one place
 * that says where the status is. Any such object is the provider's answer
 * about held resets, including ineligible or with no grants.
 */
export function claudeLimitResetStatus(payload) {
	const block = claudeUsageRoot(payload)?.cedar_ember;
	if (plainObject(block)) return block;
	// A wrapper without its own status: the status may sit beside it.
	const top = plainObject(payload) ? payload.cedar_ember : null;
	return plainObject(top) ? top : null;
}

/** A copy of a usage payload object with this reset status where `claudeLimitResetStatus` reads it. */
export function withClaudeLimitResetStatus(payload, status) {
	const key = wrapperKey(payload);
	return key ? { ...payload, [key]: { ...payload[key], cedar_ember: status } } : { ...payload, cedar_ember: status };
}

/** Parse cedar_ember grants of a usage payload, grouping held resets by kind AND expiry. */
export function parseClaudeLimitResets(usage, now = new Date()) {
	const block = claudeLimitResetStatus(usage);
	if (block?.eligible !== true || !Array.isArray(block.grants)) return [];
	const groups = new Map();
	for (const grant of block.grants) {
		if (!grant || !Number.isSafeInteger(grant.resets_left) || grant.resets_left <= 0 || grant.paused === true) continue;
		const expiresAt = instant(grant.ends_at);
		const startsAt = instant(grant.starts_at);
		// Invalid supplied dates are not evidence of a usable banked reset.
		if ((grant.ends_at != null && !expiresAt) || (grant.starts_at != null && !startsAt)) continue;
		if (expiresAt && Date.parse(expiresAt) <= +now) continue;
		const futureStart = startsAt && Date.parse(startsAt) > +now ? startsAt : null;
		const type = classifyClaudeGrant(grant);
		const key = `${type}:${expiresAt}:${futureStart}`;
		const group = groups.get(key) ?? { type, count: 0, expiresAt,
			...(futureStart ? { startsAt: futureStart } : {}) };
		group.count += grant.resets_left;
		groups.set(key, group);
	}
	return [...groups.values()].filter(group => Number.isSafeInteger(group.count)).sort((a, b) =>
		TYPES.indexOf(a.type) - TYPES.indexOf(b.type) || (a.expiresAt ?? "z").localeCompare(b.expiresAt ?? "z")
		|| (a.startsAt ?? "").localeCompare(b.startsAt ?? ""));
}

/** True for the extra ids `claudeLimitResetExtras` produces: the total and each group. */
export function isClaudeLimitResetExtra(id) {
	return id === "limit-resets" || (typeof id === "string" && id.startsWith("limit-reset-"));
}

/** Build ordinary extras plus structured reset metadata; never copy grant IDs or labels. */
export function claudeLimitResetExtras(usage, now) {
	const groups = parseClaudeLimitResets(usage, now);
	if (!groups.length) return [];
	return [
		{ id: "limit-resets", label: "Limit resets", value: String(groups.reduce((sum, group) => sum + group.count, 0)) },
		...groups.map((reset, index) => ({
			id: `limit-reset-${reset.type}-${index + 1}`,
			label: `${LABELS[reset.type]} reset${reset.count === 1 ? "" : "s"}`,
			value: String(reset.count),
			reset,
		})),
	];
}
