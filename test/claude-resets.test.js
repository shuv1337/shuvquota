import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as claudeResets from "../lib/claude-resets.js";
import { addManagedAccount, getManagedStorePath } from "../lib/credential-store.js";
import { parseArgs, runCli } from "../lib/cli.js";

const { claimClaudeReset, selectClaudeGrant, presentClaudeReset } = claudeResets;

// Synthetic identifiers only; every one of these must stay out of output.
const TOKEN = "fixture-access-token";
const REFRESH = "fixture-refresh-token";
const ORG = "11111111-2222-3333-4444-555555555555";
const ACCOUNT = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const EMAIL = "person@example.com";
const SECRETS = [TOKEN, REFRESH, ORG, ACCOUNT, EMAIL, "server-secret"];
const NOW = Date.parse("2026-12-12T00:00:00Z");
const UA = "claude-cli/2.1.337 (external, cli) shuvquota";
const STATUS_URL = "https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1";
const PROFILE_URL = "https://api.anthropic.com/api/oauth/profile";
const CLAIM_URL = `https://api.anthropic.com/api/organizations/${ORG}/reset_rate_limits`;

const grant = (id, extra = {}) => ({
	id, label: "Synthetic label", resets_total: 1, resets_left: 1,
	starts_at: "2026-11-01T00:00:00Z", ends_at: "2027-01-31T00:00:00Z", clears: ["seven_day"],
	paused: false, usable_now: true, use_requires_limit: false, type: "weekly",
	gives_back_weekly: false, unavailable_reason: null, ...extra,
});
const weekly = grant("g-weekly", { ends_at: "2026-12-16T04:59:00+00:00" });
const fable = grant("g-fable", { type: "full", gives_back_weekly: true, ends_at: "2027-03-09T07:59:00Z" });
const session = grant("g-session", { type: "session", clears: ["five_hour"], ends_at: "2026-12-14T00:00:00Z",
	usable_now: false, use_requires_limit: true });
const block = (grants = [weekly, fable, session], extra = {}) => ({
	eligible: true, ineligible_reason: null, at_limit: false, exhausted: [], grants,
	next_grant_id: null, weekly_resets_at: null, cooldown_until: null, ...extra,
});

const row = { label: "work", raw: { enrollment: "independent", oauthToken: TOKEN, oauthRefreshToken: REFRESH,
	oauthExpiresAt: NOW + 3600_000, email: EMAIL } };
const storeOf = rows => ({ listManagedAccounts: provider => (provider === "claude" ? rows : []) });

/** Route GET status/profile and POST claim; record every call. */
function fakeApi({ status = () => Response.json({ cedar_ember: block() }),
	profile = () => Response.json({ account: { uuid: ACCOUNT, email_address: EMAIL }, organization: { uuid: ORG } }),
	claim = () => Response.json({ result: "reset", reason: null, resets_left: 0, cleared: ["seven_day"], weekly_resets_at: null }),
} = {}) {
	const calls = [];
	const fetchFn = async (url, init = {}) => {
		calls.push({ url, method: init.method, headers: init.headers, body: init.body });
		if (init.method === "GET" && url === STATUS_URL) return status();
		if (init.method === "GET" && url === PROFILE_URL) return profile();
		if (init.method === "POST" && url === CLAIM_URL) return claim(init);
		throw new Error(`unexpected ${init.method} ${url}`);
	};
	return { calls, fetchFn, posts: () => calls.filter(call => call.method === "POST") };
}

const base = api => ({ store: storeOf([row]), fetchFn: api.fetchFn, userAgent: UA, now: NOW });

/** Run the real CLI with the real reset module, injecting only fetch, clock, UA and store. */
async function cli(args, api, store = storeOf([row])) {
	let stdout = ""; let stderr = ""; let exitCode; let error = null;
	const claudeResetsDep = { ...claudeResets,
		claimClaudeReset: (label, options) => claimClaudeReset(label, { ...options, fetchFn: api.fetchFn, userAgent: UA, now: NOW }) };
	try {
		exitCode = await runCli(args, {
			providers: [{ id: "claude" }, { id: "codex" }], store, claudeResets: claudeResetsDep,
			output: { write: text => { stdout += text; } }, errorOutput: { write: text => { stderr += text; } },
			loadSnapshot: () => { throw new Error("must not scan"); },
		});
	} catch (caught) { error = caught; }
	for (const secret of SECRETS) {
		expect(stdout).not.toContain(secret);
		expect(stderr).not.toContain(secret);
		expect(error?.message ?? "").not.toContain(secret);
	}
	return { stdout, stderr, exitCode: error ? error.exitCode ?? 1 : exitCode ?? 0, error };
}

describe("Claude grant selection", () => {
	test("picks the soonest-expiring usable grant and filters by type", () => {
		expect(selectClaudeGrant(block(), { now: NOW }).grant.id).toBe("g-weekly");
		expect(selectClaudeGrant(block(), { type: "fable", now: NOW }).grant).toMatchObject({ id: "g-fable", kind: "new-model" });
		expect(selectClaudeGrant(block(), { type: "weekly", now: NOW }).grant.id).toBe("g-weekly");
		expect(selectClaudeGrant(block(), { type: "session", now: NOW }))
			.toMatchObject({ grant: { id: "g-session" }, blocked: { code: "requires_limit" } });
		expect(selectClaudeGrant(block(), { type: "full", now: NOW })).toEqual({ grant: null, blocked: { code: "no_grants", type: "full" } });
		expect(selectClaudeGrant(block([grant("g-f", { type: "fable", gives_back_weekly: false })]), { type: "fable", now: NOW }).grant.kind)
			.toBe("fable");
	});

	test("skips spent, paused, expired, future and unusable grants", () => {
		const skipped = [
			grant("spent", { resets_left: 0, ends_at: "2026-12-13T00:00:00Z" }),
			grant("paused", { paused: true, ends_at: "2026-12-13T00:00:00Z" }),
			grant("expired", { ends_at: "2026-12-11T00:00:00Z" }),
			grant("future", { starts_at: "2026-12-13T00:00:00Z", ends_at: "2026-12-13T12:00:00Z" }),
			grant("unusable", { usable_now: false, use_requires_limit: false, unavailable_reason: "seat", ends_at: "2026-12-13T00:00:00Z" }),
			grant("bad-date", { ends_at: "tomorrow" }),
			grant("BAD ID", { ends_at: "2026-12-13T00:00:00Z" }),
		];
		expect(selectClaudeGrant(block([...skipped, weekly]), { now: NOW }).grant.id).toBe("g-weekly");
		// Spent and expired grants are not explained; the soonest still-held one is.
		expect(selectClaudeGrant(block([skipped[0], skipped[2], skipped[3]]), { now: NOW }).blocked)
			.toEqual({ code: "not_started", startsAt: "2026-12-13T00:00:00.000Z" });
		expect(selectClaudeGrant(block([skipped[4]]), { now: NOW }).blocked).toEqual({ code: "not_usable", reason: "seat" });
		expect(selectClaudeGrant(block([skipped[1]]), { now: NOW }).blocked).toEqual({ code: "paused" });
		expect(selectClaudeGrant(block(skipped.slice(0, 1).concat(skipped[2])), { now: NOW }).blocked).toEqual({ code: "no_grants" });
	});

	test("prefers next_grant_id on equal expiry and puts missing expiry last", () => {
		const a = grant("a"); const b = grant("b"); const open = grant("open", { ends_at: null });
		expect(selectClaudeGrant(block([open, a, b]), { now: NOW }).grant.id).toBe("a");
		expect(selectClaudeGrant(block([open, a, b], { next_grant_id: "b" }), { now: NOW }).grant).toMatchObject({ id: "b", next: true });
		expect(selectClaudeGrant(block([open]), { now: NOW }).grant.id).toBe("open");
	});

	test("refuses ineligible and cooling-down accounts with allowlisted reasons", () => {
		expect(selectClaudeGrant(block([], { eligible: false, ineligible_reason: "surface" }), { now: NOW }).blocked)
			.toEqual({ code: "ineligible", reason: "surface" });
		expect(selectClaudeGrant(block([], { eligible: false, ineligible_reason: "\x1b[31mserver-secret" }), { now: NOW }).blocked)
			.toEqual({ code: "ineligible", reason: "unknown" });
		expect(selectClaudeGrant(block(undefined, { cooldown_until: "2026-12-12T06:00:00Z" }), { now: NOW }).blocked)
			.toEqual({ code: "cooldown", until: "2026-12-12T06:00:00.000Z" });
		expect(selectClaudeGrant(block(undefined, { cooldown_until: "2026-12-11T06:00:00Z" }), { now: NOW }).grant.id).toBe("g-weekly");
	});

	test("an explicit grant must be listed, of the requested type, and usable unless retrying", () => {
		expect(selectClaudeGrant(block(), { grantId: "missing", now: NOW }).blocked).toEqual({ code: "grant_not_listed" });
		expect(selectClaudeGrant(block(), { grantId: "g-fable", type: "weekly", now: NOW }).blocked)
			.toEqual({ code: "type_mismatch", type: "weekly" });
		expect(selectClaudeGrant(block(), { grantId: "g-session", now: NOW }).blocked).toEqual({ code: "requires_limit" });
		expect(selectClaudeGrant(block(), { grantId: "g-session", retry: true, now: NOW }).blocked).toBeNull();
		const spent = block([grant("used", { resets_left: 0 })], { eligible: false, cooldown_until: "2026-12-13T00:00:00Z" });
		expect(selectClaudeGrant(spent, { grantId: "used", retry: true, now: NOW })).toMatchObject({ grant: { id: "used" }, blocked: null });
	});
});

describe("Claude reset claim", () => {
	test("posts exactly once with program, grant, request ID, organization and compat headers", async () => {
		const api = fakeApi();
		const seen = [];
		const outcome = await claimClaudeReset("work", { ...base(api), requestId: "req_1",
			onBeforeSend: ids => { seen.push({ ...ids, posts: api.posts().length }); } });
		expect(seen).toEqual([{ requestId: "req_1", grantId: "g-weekly", posts: 0 }]);
		expect(api.calls.map(call => `${call.method} ${call.url}`)).toEqual([
			`GET ${STATUS_URL}`, `GET ${PROFILE_URL}`, `POST ${CLAIM_URL}`]);
		const [post] = api.posts();
		expect(JSON.parse(post.body)).toEqual({ program: "cedar_ember", grant_id: "g-weekly", request_id: "req_1" });
		expect(post.headers).toMatchObject({ Authorization: `Bearer ${TOKEN}`, "anthropic-version": "2023-06-01",
			"anthropic-beta": "oauth-2025-04-20", "User-Agent": UA, "Content-Type": "application/json" });
		expect(api.calls[0].headers["User-Agent"]).toBe(UA);
		expect(outcome).toMatchObject({ sent: true, result: "reset", resetsLeft: 0, cleared: ["seven_day"], requestId: "req_1" });
	});

	test("generates a fresh valid request ID per claim and reuses a supplied one", async () => {
		const api = fakeApi();
		await claimClaudeReset("work", base(api));
		await claimClaudeReset("work", base(api));
		await claimClaudeReset("work", { ...base(api), grantId: "g-weekly", requestId: "retry-1" });
		await claimClaudeReset("work", { ...base(api), grantId: "g-weekly", requestId: "retry-1" });
		const ids = api.posts().map(call => JSON.parse(call.body).request_id);
		expect(ids[0]).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
		expect(ids[0]).not.toBe(ids[1]);
		expect(ids.slice(2)).toEqual(["retry-1", "retry-1"]);
	});

	test("an uncertain retry may proceed with explicit IDs when status is rate limited", async () => {
		const limited = () => new Response("server-secret", { status: 429 });
		const api = fakeApi({ status: limited });
		const outcome = await claimClaudeReset("work", { ...base(api), grantId: "g-weekly", requestId: "retry-1" });
		expect(outcome).toMatchObject({ sent: true, grant: { id: "g-weekly", kind: null } });
		const fresh = fakeApi({ status: limited });
		await expect(claimClaudeReset("work", { ...base(fresh), grantId: "g-weekly" })).rejects.toMatchObject({ kind: "rate_limited" });
		expect(fresh.posts()).toHaveLength(0);
	});

	test("status and profile failures never post", async () => {
		for (const [where, status, kind] of [["status", 401, "auth"], ["status", 403, "auth"], ["status", 429, "rate_limited"],
			["status", 500, "unavailable"], ["profile", 401, "auth"], ["profile", 429, "rate_limited"], ["profile", 503, "unavailable"]]) {
			const api = fakeApi({ [where]: () => new Response("server-secret", { status }) });
			const error = await claimClaudeReset("work", base(api)).catch(caught => caught);
			expect(error).toMatchObject({ kind, exitCode: 1 });
			expect(error.message).toContain("Nothing was sent");
			expect(api.posts()).toHaveLength(0);
		}
		const noOrg = fakeApi({ profile: () => Response.json({ account: { uuid: ACCOUNT } }) });
		await expect(claimClaudeReset("work", base(noOrg))).rejects.toMatchObject({ kind: "unavailable" });
		expect(noOrg.posts()).toHaveLength(0);
	});

	test("malformed IDs and types are rejected before any network call", async () => {
		for (const options of [{ grantId: "BAD" }, { grantId: "x".repeat(41) }, { requestId: "has.dot" },
			{ requestId: "x".repeat(65) }, { requestId: "" }, { type: "monthly" }]) {
			const api = fakeApi();
			await expect(claimClaudeReset("work", { ...base(api), ...options })).rejects.toThrow();
			expect(api.calls).toHaveLength(0);
		}
		for (const args of [["claude", "reset", "work", "--grant-id=BAD"], ["claude", "reset", "work", "--request-id=a.b"],
			["claude", "reset", "work", "--type=monthly"], ["claude", "reset", "work", "--credit-id=c1"],
			["claude", "quota", "--dry-run"], ["claude", "quota", "--type=weekly"]]) {
			expect(() => parseArgs(args)).toThrow();
		}
		expect(parseArgs(["claude", "reset", "work", "--type", "fable", "--grant-id", "g-1", "--request-id=r_1", "--dry-run"]))
			.toMatchObject({ provider: "claude", command: "reset", args: ["work"],
				options: { type: "fable", grantId: "g-1", requestId: "r_1", dryRun: true } });
	});

	test("refuses missing, external, duplicate and expired accounts without any request or refresh", async () => {
		for (const rows of [[], [{ ...row, label: "other" }], [{ ...row, raw: { ...row.raw, enrollment: undefined } }],
			[row, row], [{ ...row, raw: { ...row.raw, oauthExpiresAt: NOW - 1 } }],
			[{ ...row, raw: { ...row.raw, oauthToken: null } }]]) {
			const api = fakeApi();
			await expect(claimClaudeReset("work", { ...base(api), store: storeOf(rows) })).rejects.toMatchObject({ exitCode: 1 });
			expect(api.calls).toHaveLength(0);
		}
	});

	test("leaves the owned credential file unchanged", async () => {
		const home = mkdtempSync(join(tmpdir(), "claude-reset-test-"));
		try {
			addManagedAccount("claude", { label: "work", ...row.raw }, { home });
			const path = getManagedStorePath("claude", { home });
			const before = readFileSync(path, "utf8");
			const api = fakeApi();
			await claimClaudeReset("work", { home, fetchFn: api.fetchFn, userAgent: UA, now: NOW });
			expect(api.posts()).toHaveLength(1);
			expect(readFileSync(path, "utf8")).toBe(before);
		} finally { rmSync(home, { recursive: true, force: true }); }
	});

	test.each([
		[401, "auth", 1], [403, "auth", 1], [429, "rate_limited", 1], [500, "uncertain", 3], [502, "uncertain", 3], [409, "uncertain", 3],
	])("HTTP %d on the claim is %s, without the raw body", async (status, kind, exitCode) => {
		const api = fakeApi({ claim: () => new Response("server-secret", { status }) });
		const error = await claimClaudeReset("work", { ...base(api), requestId: "req_1" }).catch(caught => caught);
		expect(error).toMatchObject({ kind, exitCode });
		expect(error.message).toContain("--grant-id g-weekly --request-id req_1");
		expect(error.message).not.toContain("server-secret");
		expect(api.posts()).toHaveLength(1);
	});

	test("transport errors, non-JSON, unknown results and timeouts are uncertain", async () => {
		for (const claim of [() => { throw new Error(`server-secret ${TOKEN}`); }, () => new Response("server-secret"),
			() => Response.json({ result: "surprise" }), () => Response.json(null), () => Response.json(["reset"])]) {
			const api = fakeApi({ claim });
			const error = await claimClaudeReset("work", { ...base(api), requestId: "req_1" }).catch(caught => caught);
			expect(error).toMatchObject({ kind: "uncertain", exitCode: 3 });
			expect(error.message).toContain("do not generate a new ID");
			for (const secret of SECRETS) expect(error.message).not.toContain(secret);
			expect(api.posts()).toHaveLength(1);
		}
		const hang = fakeApi({ claim: init => new Promise((_, reject) =>
			init.signal.addEventListener("abort", () => reject(new Error("aborted")))) });
		await expect(claimClaudeReset("work", { ...base(hang), timeoutMs: 5 })).rejects.toMatchObject({ kind: "uncertain" });
	});
});

describe("cq claude reset", () => {
	test.each([
		["reset", null, 0, "Reset applied; cleared seven_day; 0 left."],
		["already_used", "already_used", 0, "Already used"],
		["not_limited", "not_limited", 1, "nothing was redeemed"],
		["cooldown", "cooldown", 1, "on cooldown; nothing was redeemed"],
		["ineligible", "tier", 1, "not eligible"],
		["unavailable", "not_next_grant", 1, "unavailable; nothing was redeemed"],
	])("maps result %s to its message and exit code", async (result, reason, exitCode, text) => {
		const api = fakeApi({ claim: () => Response.json({ result, reason, resets_left: 0, cleared: ["seven_day"], weekly_resets_at: null }) });
		const run = await cli(["claude", "reset", "work", "--request-id=req_1"], api);
		expect(run.exitCode).toBe(exitCode);
		expect(run.stdout).toContain(text);
		if (reason && result !== "reset") expect(run.stdout).toContain(`Reason: ${reason}.`);
		expect(run.stderr).toBe("Reset request ID: req_1\nGrant ID: g-weekly\n");
		expect(api.posts()).toHaveLength(1);
	});

	test("sanitizes reasons, cleared limit names and timestamps from the server", async () => {
		const api = fakeApi({ claim: () => Response.json({ result: "reset", reason: "server-secret", resets_left: -2,
			cleared: ["five_hour", "\x1b[2Jserver-secret", 7], weekly_resets_at: "2026-12-19T17:00:00Z", extra: "server-secret" }) });
		const run = await cli(["claude", "reset", "work", "--json", "--request-id=req_1"], api);
		expect(run.exitCode).toBe(0);
		expect(JSON.parse(run.stdout)).toEqual({ provider: "claude", result: "reset", reason: "unknown", resetsLeft: null,
			cleared: ["five_hour"], weeklyResetsAt: "2026-12-19T17:00:00.000Z",
			grant: { kind: "weekly", expiresAt: "2026-12-16T04:59:00.000Z" }, requestId: "req_1" });
		const text = await cli(["claude", "reset", "work", "--request-id=req_1"], api);
		expect(text.stdout).toContain("Weekly limit now resets Dec 19, 2026, 09:00 PST.");
	});

	test("dry run reports the chosen grant in Pacific time and never posts", async () => {
		const api = fakeApi();
		const run = await cli(["claude", "reset", "work", "--dry-run"], api);
		expect(run.exitCode).toBe(0);
		expect(run.stdout).toContain("Would claim: Weekly reset · 1 left · expires Dec 15, 2026, 20:59 PST");
		expect(run.stdout).toContain("Usable now: yes");
		expect(run.stdout).toContain("Dry run: no claim was sent.");
		expect(run.stderr).toBe("");
		const json = await cli(["claude", "reset", "work", "--dry-run", "--json", "--type=fable"], api);
		expect(JSON.parse(json.stdout)).toEqual({ provider: "claude", dryRun: true, wouldClaim: true,
			grant: { kind: "new-model", resetsLeft: 1, expiresAt: "2027-03-09T07:59:00.000Z", startsAt: "2026-11-01T00:00:00.000Z",
				usableNow: true, useRequiresLimit: false, unavailableReason: null }, blocked: null });
		expect(json.stdout).not.toContain("g-fable");
		expect(api.calls.every(call => call.method === "GET")).toBe(true);
	});

	test("dry run and real run exit non-zero without posting when nothing qualifies", async () => {
		const api = fakeApi();
		const dry = await cli(["claude", "reset", "work", "--dry-run", "--type=session"], api);
		expect(dry.exitCode).toBe(1);
		expect(dry.stdout).toContain("usable once you reach the limit it refills");
		expect(dry.stdout).toContain("No claim would be sent.");
		const dryJson = await cli(["claude", "reset", "work", "--dry-run", "--json", "--type=full"], api);
		expect(dryJson.exitCode).toBe(1);
		expect(JSON.parse(dryJson.stdout)).toMatchObject({ wouldClaim: false, grant: null, blocked: { code: "no_grants", type: "full" } });
		const real = await cli(["claude", "reset", "work", "--type=session"], api);
		expect(real.exitCode).toBe(1);
		expect(real.stdout).toContain("Nothing was sent.");
		expect(real.stderr).toBe("");
		const ineligible = fakeApi({ status: () => Response.json({ cedar_ember: block([], { eligible: false, ineligible_reason: "tier" }) }) });
		const refused = await cli(["claude", "reset", "work"], ineligible);
		expect(refused.stdout).toContain("not eligible for Claude limit resets (tier)");
		expect(refused.exitCode).toBe(1);
		expect(api.posts().length + ineligible.posts().length).toBe(0);
		expect(api.calls.some(call => call.url === PROFILE_URL)).toBe(false);
	});

	test("failures surface as safe errors with the retry IDs", async () => {
		const api = fakeApi({ claim: () => new Response("server-secret", { status: 503 }) });
		const run = await cli(["claude", "reset", "work", "--json"], api);
		expect(run.exitCode).toBe(3);
		expect(run.stdout).toBe("");
		const requestId = /Reset request ID: (\S+)/.exec(run.stderr)[1];
		expect(run.error.message).toContain(`--grant-id g-weekly --request-id ${requestId}`);
		const external = await cli(["claude", "reset", "work"], fakeApi(), storeOf([{ ...row, raw: { ...row.raw, enrollment: "harness" } }]));
		expect(external.exitCode).toBe(1);
		expect(external.error.message).toContain("independently enrolled");
	});

	test("help documents the Claude reset command", async () => {
		const run = await cli(["--help"], fakeApi());
		expect(run.stdout).toContain("cq claude reset <label>");
		expect(run.stdout).toContain("--dry-run");
		expect(presentClaudeReset({ sent: false, dryRun: true, grant: null, blocked: { code: "grant_not_listed" } }).exitCode).toBe(1);
	});
});
