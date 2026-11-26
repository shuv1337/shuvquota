import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHistoryStore } from "../lib/history-store.js";
import { createShuvquotaServer } from "../lib/shuvquota-server.js";

const MIN = 60 * 1000;
const T0 = Date.parse("2026-03-10T12:00:00.000Z");

let dir;
let file;
let clock;
let current;
const servers = [];

function snapshotAt(ms, percent = 80, extra = {}) {
	return {
		schemaVersion: 2,
		generatedAt: new Date(ms).toISOString(),
		providers: [{
			id: "codex",
			name: "Codex",
			accounts: [{ label: "main", status: "ok", windows: [{ id: "5h", percentRemaining: percent }], ...extra }],
		}],
	};
}

async function start(options = {}) {
	const server = createShuvquotaServer({
		quotaLoader: async () => current,
		now: () => new Date(clock),
		...options,
	});
	servers.push(server);
	await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
	return `http://127.0.0.1:${server.address().port}`;
}

function store(overrides = {}) {
	return createHistoryStore({ file, now: () => new Date(clock), ...overrides });
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "shuvquota-history-api-"));
	file = join(dir, "history.jsonl");
	clock = T0;
	current = snapshotAt(T0);
});

afterEach(async () => {
	while (servers.length) {
		const server = servers.pop();
		await new Promise(resolve => server.close(resolve));
	}
	rmSync(dir, { recursive: true, force: true });
});

test("/api/history without a store returns the contract shape with no samples", async () => {
	const origin = await start();
	const response = await fetch(`${origin}/api/history`);
	expect(response.status).toBe(200);
	expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
	expect(response.headers.get("cache-control")).toBe("private, no-store, max-age=0");
	expect(await response.json()).toEqual({
		schemaVersion: 1,
		generatedAt: "2026-03-10T12:00:00.000Z",
		retentionMs: 691_200_000,
		sampleIntervalMs: 900_000,
		samples: [],
	});
});

test("/api/quota records a sample, throttled, and /api/history serves it", async () => {
	const origin = await start({ history: store() });
	for (let i = 0; i < 3; i += 1) expect((await fetch(`${origin}/api/quota`)).status).toBe(200);
	let body = await (await fetch(`${origin}/api/history`)).json();
	expect(body.samples).toEqual([{ at: "2026-03-10T12:00:00.000Z", accounts: { "codex/main": { "5h": 80 } } }]);

	clock = T0 + 15 * MIN;
	current = snapshotAt(clock, 71.26);
	await fetch(`${origin}/api/quota`);
	body = await (await fetch(`${origin}/api/history`)).json();
	expect(body.schemaVersion).toBe(1);
	expect(body.retentionMs).toBe(691_200_000);
	expect(body.sampleIntervalMs).toBe(900_000);
	expect(body.samples.map(sample => sample.accounts["codex/main"]["5h"])).toEqual([80, 71.3]);
	expect(readFileSync(file, "utf-8").split("\n").filter(Boolean)).toHaveLength(2);
});

test("history response reports the store's configured interval and retention", async () => {
	const origin = await start({ history: store({ sampleIntervalMs: 1000, retentionMs: 5000 }) });
	const body = await (await fetch(`${origin}/api/history`)).json();
	expect(body.sampleIntervalMs).toBe(1000);
	expect(body.retentionMs).toBe(5000);
});

test("HEAD /api/history returns headers without a body", async () => {
	const origin = await start({ history: store() });
	await fetch(`${origin}/api/quota`);
	const get = await fetch(`${origin}/api/history`);
	const body = await get.text();
	const head = await fetch(`${origin}/api/history`, { method: "HEAD" });
	expect(head.status).toBe(200);
	expect(head.headers.get("content-type")).toBe("application/json; charset=utf-8");
	expect(head.headers.get("cache-control")).toBe("private, no-store, max-age=0");
	expect(Number(head.headers.get("content-length"))).toBe(Buffer.byteLength(body));
	expect(await head.text()).toBe("");
});

test("a snapshot stuffed with extra fields leaks nothing to the file or responses", async () => {
	current = snapshotAt(T0, 64, {
		email: "person@example.com",
		plan: "Max",
		token: "tok-abc123",
		sourcePath: "/home/secret/.codex/auth.json",
		extras: [{ id: "credits", label: "Credits", value: "$99" }],
	});
	current.accessToken = "sk-leak";
	current.providers[0].path = "/home/secret/dir";
	const origin = await start({ history: store() });
	await fetch(`${origin}/api/quota`);
	const history = await (await fetch(`${origin}/api/history`)).text();
	const onDisk = readFileSync(file, "utf-8");
	for (const text of [history, onDisk]) {
		for (const secret of ["person@example.com", "Max", "tok-abc123", "secret", "$99", "sk-leak"]) {
			expect(text).not.toContain(secret);
		}
	}
	expect(JSON.parse(history).samples[0].accounts).toEqual({ "codex/main": { "5h": 64 } });
});

test("stale and errored accounts are not recorded through the server", async () => {
	current = snapshotAt(T0, 50, { error: "rate limited" });
	const origin = await start({ history: store() });
	await fetch(`${origin}/api/quota`);
	expect((await (await fetch(`${origin}/api/history`)).json()).samples).toEqual([]);
	expect(existsSync(file)).toBe(false);
});

test("an unwritable history path never breaks /api/quota or /api/history", async () => {
	const blocker = join(dir, "blocker");
	writeFileSync(blocker, "x");
	const broken = createHistoryStore({ file: join(blocker, "nested", "history.jsonl"), now: () => new Date(clock) });
	const origin = await start({ history: broken });
	const quota = await fetch(`${origin}/api/quota`);
	expect(quota.status).toBe(200);
	expect((await quota.json()).generatedAt).toBe(current.generatedAt);
	const history = await fetch(`${origin}/api/history`);
	expect(history.status).toBe(200);
	expect((await history.json()).samples).toHaveLength(1);
});

test("a throwing store is contained", async () => {
	const hostile = {
		record() { throw new Error("boom"); },
		read() { throw new Error("boom"); },
	};
	const origin = await start({ history: hostile });
	expect((await fetch(`${origin}/api/quota`)).status).toBe(200);
	const history = await fetch(`${origin}/api/history`);
	expect(history.status).toBe(200);
	expect((await history.json()).samples).toEqual([]);
});

test("a failed load does not record history", async () => {
	const origin = await start({
		history: store(),
		quotaLoader: async () => { throw new Error("nope"); },
	});
	expect((await fetch(`${origin}/api/quota`)).status).toBe(503);
	expect((await (await fetch(`${origin}/api/history`)).json()).samples).toEqual([]);
	expect(existsSync(file)).toBe(false);
});

test("a default server (no history option) writes nothing", async () => {
	const saved = { file: process.env.SHUVQUOTA_HISTORY_FILE, state: process.env.XDG_STATE_HOME };
	process.env.SHUVQUOTA_HISTORY_FILE = join(dir, "env-history.jsonl");
	process.env.XDG_STATE_HOME = dir;
	try {
		const origin = await start();
		await fetch(`${origin}/api/quota`);
		await fetch(`${origin}/api/history`);
		expect(readdirSync(dir)).toEqual([]);
		expect((await (await fetch(`${origin}/api/history`)).json()).samples).toEqual([]);
	} finally {
		if (saved.file === undefined) delete process.env.SHUVQUOTA_HISTORY_FILE;
		else process.env.SHUVQUOTA_HISTORY_FILE = saved.file;
		if (saved.state === undefined) delete process.env.XDG_STATE_HOME;
		else process.env.XDG_STATE_HOME = saved.state;
	}
});
