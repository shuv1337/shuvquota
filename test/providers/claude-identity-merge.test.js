import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClaudeProvider, mergeClaudeAccountsByIdentity } from "../../lib/providers/claude.js";
import { CLAUDE_OAUTH_PROFILE_URL, fetchClaudeProfileIdentity, readClaudeCodeAccountHint } from "../../lib/claude-profile.js";
import { MANAGED_STORE_FILENAMES } from "../../lib/credential-store.js";
import { loadSnapshot } from "../../lib/quota.js";

const NOW = Date.parse("2026-01-10T00:00:00.000Z");
const LATER = NOW + 24 * 60 * 60 * 1000;
const WORK = { key: "acct-work:org-work", email: "work@example.test" };
const PERSONAL = { key: "acct-me:org-me", email: "me@example.test" };

let home;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "shuvquota-claude-id-")); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

const row = (label, extra = {}) => ({ label, kind: "harness", access: `${label}-at`, refresh: `${label}-rt`, expires: LATER, ...extra });
const lookupFrom = table => {
	const calls = [];
	const lookup = async access => { calls.push(access); return table[access] ?? null; };
	return { lookup, calls };
};

test("sessions for the same account merge into the first managed card and gain its email", async () => {
	const { lookup } = lookupFrom({ "work-at": WORK, "shuv-at": PERSONAL, "claude-code-at": WORK });
	const merged = await mergeClaudeAccountsByIdentity([
		row("work", { kind: "managed", managed: true }),
		row("shuv", { kind: "managed", managed: true }),
		row("claude-code"),
	], { lookup, cache: new Map(), now: NOW });
	expect(merged.map(a => [a.label, a.email])).toEqual([["work", WORK.email], ["shuv", PERSONAL.email]]);
});

test("an expired session is never sent; its local hint still merges it", async () => {
	const { lookup, calls } = lookupFrom({ "work-at": WORK });
	const merged = await mergeClaudeAccountsByIdentity([
		row("work", { kind: "managed", managed: true }),
		row("claude-code", { expires: NOW - 1, identityHint: WORK }),
	], { lookup, cache: new Map(), now: NOW });
	expect(merged.map(a => a.label)).toEqual(["work"]);
	expect(calls).toEqual(["work-at"]);
});

test("unresolved sessions and different organizations never collapse", async () => {
	const { lookup } = lookupFrom({ "a-at": { key: "acct-1:org-a", email: null }, "b-at": { key: "acct-1:org-b", email: null } });
	const merged = await mergeClaudeAccountsByIdentity([row("a"), row("b"), row("x"), row("y", { expires: NOW - 1 })],
		{ lookup, cache: new Map(), now: NOW });
	expect(merged.map(a => a.label)).toEqual(["a", "b", "x", "y"]);
});

test("identities are cached by credential; failures retry only after a cooldown", async () => {
	const cache = new Map();
	const { lookup, calls } = lookupFrom({ "work-at": WORK });
	const accounts = [row("work"), row("broken")];
	await mergeClaudeAccountsByIdentity(accounts, { lookup, cache, now: NOW });
	await mergeClaudeAccountsByIdentity(accounts, { lookup, cache, now: NOW + 1000 });
	expect(calls).toEqual(["work-at", "broken-at"]);
	await mergeClaudeAccountsByIdentity(accounts, { lookup, cache, now: NOW + 10 * 60 * 1000 });
	expect(calls).toEqual(["work-at", "broken-at", "broken-at"]);
});

test("provider scan shows one card per real account; sources stay physical", async () => {
	// Owned-row expiry checks use the real clock; never let this scan refresh.
	const fresh = Date.now() + 24 * 60 * 60 * 1000;
	writeFileSync(join(home, MANAGED_STORE_FILENAMES.claude), JSON.stringify({ accounts: [
		{ label: "work", enrollment: "independent", oauthToken: "work-at", oauthRefreshToken: "work-rt", oauthExpiresAt: fresh },
		{ label: "shuv", enrollment: "independent", oauthToken: "shuv-at", oauthRefreshToken: "shuv-rt", oauthExpiresAt: fresh },
	] }));
	const { lookup } = lookupFrom({ "work-at": WORK, "shuv-at": PERSONAL });
	const provider = createClaudeProvider({
		home, env: {}, now: () => NOW, identityCache: new Map(), fetchClaudeProfile: lookup,
		external: () => [row("claude-code", { expires: NOW - 1, identityHint: WORK }), row("opencode", { expires: NOW - 1 })],
		refresh: async () => { throw new Error("must not refresh"); },
		fetchUsage: async () => ({ usage: { seven_day: { utilization: 10, resets_at: new Date(LATER).toISOString() } } }),
	});
	const snapshot = await loadSnapshot({ providers: [provider], now: new Date(NOW) });
	expect(snapshot.providers[0].accounts.map(a => a.label).sort()).toEqual(["opencode", "shuv", "work"]);
	expect((await provider.discoverSources()).map(s => s.label)).toEqual(["work", "shuv", "claude-code", "opencode"]);
});

test("Shuvcode-only discovery follows harness logins and never falls back to another store", async () => {
	let rows = [{ label: "shuvcode", accessToken: "work-at", expiresAt: LATER, source: "fixture.db" }];
	const provider = createClaudeProvider({
		home, env: { SHUVQUOTA_CLAUDE_SOURCE: "shuvcode" }, identityCache: new Map(),
		fetchClaudeProfile: lookupFrom({ "work-at": WORK }).lookup,
		external: () => { throw new Error("must not discover other stores"); },
		loadShuvcode: () => rows,
	});
	expect(await provider.discoverAccounts({ now: NOW })).toMatchObject([
		{ label: "shuvcode", managed: false, readOnly: true, email: WORK.email },
	]);
	rows = [];
	expect(await provider.discoverAccounts({ now: NOW })).toEqual([]);
});

test("Shuvcode-only discovery adds owned logins and hides an expired Shuvcode copy of one", async () => {
	const fresh = Date.now() + 24 * 60 * 60 * 1000;
	writeFileSync(join(home, MANAGED_STORE_FILENAMES.claude), JSON.stringify({ accounts: [
		{ label: "work", enrollment: "independent", oauthToken: "work-at", oauthRefreshToken: "work-rt", oauthExpiresAt: fresh },
	] }));
	const rows = [
		{ label: "shuvcode", accessToken: "shuv-at", expiresAt: LATER, source: "fixture.db", email: PERSONAL.email },
		{ label: "shuvcode-2", accessToken: "old-at", expiresAt: NOW - 1, source: "fixture.db", email: "WORK@example.test" },
	];
	const { lookup, calls } = lookupFrom({ "work-at": WORK, "shuv-at": PERSONAL });
	const provider = createClaudeProvider({
		home, env: { SHUVQUOTA_CLAUDE_SOURCE: "shuvcode" }, identityCache: new Map(), fetchClaudeProfile: lookup,
		external: () => { throw new Error("must not discover other stores"); },
		loadShuvcode: () => rows,
	});
	expect((await provider.discoverAccounts({ now: NOW })).map(a => [a.label, a.managed, a.email]))
		.toEqual([["work", true, WORK.email], ["shuvcode", false, PERSONAL.email]]);
	expect(calls).not.toContain("old-at");
});

test("an expired external session stays when no other card has its email", async () => {
	const merged = await mergeClaudeAccountsByIdentity([
		row("work", { kind: "managed", managed: true }),
		row("other", { expires: NOW - 1, email: "other@example.test" }),
		row("live", { email: WORK.email }),
	], { lookup: lookupFrom({ "work-at": WORK }).lookup, cache: new Map(), now: NOW });
	expect(merged.map(a => a.label)).toEqual(["work", "other", "live"]);
});

test("injected credential fixtures never reach the network without an injected lookup", async () => {
	let fetched = false;
	const provider = createClaudeProvider({ home, env: {}, identityCache: new Map(), fetchFn: async () => { fetched = true; },
		external: () => [row("one"), row("two")] });
	expect(await provider.discoverAccounts()).toHaveLength(2);
	expect(fetched).toBe(false);
});

test("profile lookup parses account and organization, and fails closed", async () => {
	let request;
	const ok = await fetchClaudeProfileIdentity("token", { fetchFn: async (url, init) => {
		request = { url, auth: init.headers.Authorization };
		return Response.json({ account: { uuid: "acct", email: "me@example.test" }, organization: { uuid: "org" } });
	} });
	expect(ok).toEqual({ key: "acct:org", email: "me@example.test" });
	expect(request).toEqual({ url: CLAUDE_OAUTH_PROFILE_URL, auth: "Bearer token" });
	expect(await fetchClaudeProfileIdentity("t", { fetchFn: async () => new Response("no", { status: 401 }) })).toBeNull();
	expect(await fetchClaudeProfileIdentity("t", { fetchFn: async () => Response.json({ account: {} }) })).toBeNull();
	expect(await fetchClaudeProfileIdentity("t", { fetchFn: async () => { throw new Error("down"); } })).toBeNull();
});

test("Claude Code account hint reads oauthAccount and tolerates missing files", () => {
	const path = join(home, ".claude.json");
	writeFileSync(path, JSON.stringify({ oauthAccount: { accountUuid: "acct", organizationUuid: "org", emailAddress: "me@example.test" } }));
	expect(readClaudeCodeAccountHint(path)).toEqual({ key: "acct:org", email: "me@example.test" });
	expect(readClaudeCodeAccountHint(join(home, "missing.json"))).toBeNull();
});

test("shuvcode database credentials load read-only; non-OAuth and malformed rows are skipped", async () => {
	const { DatabaseSync } = await import("node:sqlite");
	const path = join(home, "opencode.db");
	const db = new DatabaseSync(path);
	db.exec("CREATE TABLE credential (id TEXT, integration_id TEXT, label TEXT, value TEXT, time_updated INTEGER)");
	const insert = db.prepare("INSERT INTO credential VALUES (?, ?, ?, ?, ?)");
	insert.run("1", "anthropic", "me@example.test", JSON.stringify({ type: "oauth", access: "new-at", refresh: "new-rt", expires: LATER }), 2);
	insert.run("2", "anthropic", "old", JSON.stringify({ type: "oauth", access: "old-at", refresh: "old-rt", expires: 1 }), 1);
	insert.run("3", "anthropic", "key", JSON.stringify({ type: "api", key: "sk" }), 3);
	insert.run("4", "anthropic", "bad", "{", 4);
	insert.run("5", "openai", "OpenAI", JSON.stringify({ type: "oauth", access: "x" }), 5);
	db.close();
	const { loadClaudeOAuthFromShuvcode } = await import("../../lib/claude-usage.js");
	expect(await loadClaudeOAuthFromShuvcode(path)).toEqual([
		{ label: "shuvcode", accessToken: "new-at", refreshToken: "new-rt", expiresAt: LATER, source: path, email: "me@example.test" },
		{ label: "shuvcode-2", accessToken: "old-at", refreshToken: "old-rt", expiresAt: 1, source: path },
	]);
	expect(await loadClaudeOAuthFromShuvcode(join(home, "missing.db"))).toEqual([]);
});

test("OpenCode auth.json is ignored once its database holds credentials, and used otherwise", async () => {
	const { DatabaseSync } = await import("node:sqlite");
	const { loadClaudeOAuthFromOpenCodeStores } = await import("../../lib/claude-usage.js");
	const saved = process.env.XDG_DATA_HOME;
	process.env.XDG_DATA_HOME = home;
	try {
		const dir = join(home, "opencode");
		const { mkdirSync } = await import("node:fs");
		mkdirSync(dir);
		writeFileSync(join(dir, "auth.json"), JSON.stringify({ anthropic: { type: "oauth", access: "stale-at", refresh: "stale-rt", expires: 1 } }));
		expect((await loadClaudeOAuthFromOpenCodeStores()).map(a => a.accessToken)).toEqual(["stale-at"]);
		const db = new DatabaseSync(join(dir, "opencode.db"));
		db.exec("CREATE TABLE credential (id TEXT, integration_id TEXT, label TEXT, value TEXT, time_updated INTEGER)");
		db.prepare("INSERT INTO credential VALUES (?, ?, ?, ?, ?)").run("1", "anthropic", "default", JSON.stringify({ type: "key", key: "sk" }), 1);
		db.close();
		expect(await loadClaudeOAuthFromOpenCodeStores()).toEqual([]);
	} finally {
		if (saved === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = saved;
	}
});
