import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DEFAULT_RETENTION_MS,
	DEFAULT_SAMPLE_INTERVAL_MS,
	HISTORY_REWRITE_STALE_LINES,
	createHistoryStore,
	resolveHistoryFile,
	sampleFromSnapshot,
} from "../lib/history-store.js";

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const T0 = Date.parse("2026-03-10T12:00:00.000Z");

/** Plain-JSON view, so assertions ignore null prototypes. */
const plain = value => JSON.parse(JSON.stringify(value));

function snapshot(generatedAt, windows = [{ id: "5h", percentRemaining: 80 }], extra = {}) {
	return {
		schemaVersion: 2,
		generatedAt: new Date(generatedAt).toISOString(),
		providers: [
			{
				id: "codex",
				name: "Codex",
				accounts: [{ label: "main", status: "ok", windows, ...extra }],
			},
		],
	};
}

let dir;
let file;
let clock;

function makeStore(overrides = {}) {
	return createHistoryStore({ file, now: () => new Date(clock), ...overrides });
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "shuvquota-history-"));
	file = join(dir, "state", "history.jsonl");
	clock = T0;
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

function lines() {
	return readFileSync(file, "utf-8").split("\n").filter(Boolean);
}

describe("resolveHistoryFile", () => {
	test("prefers SHUVQUOTA_HISTORY_FILE, then XDG_STATE_HOME, then ~/.local/state", () => {
		expect(resolveHistoryFile({ SHUVQUOTA_HISTORY_FILE: "/x/h.jsonl", XDG_STATE_HOME: "/s" }, "/home/u")).toBe("/x/h.jsonl");
		expect(resolveHistoryFile({ XDG_STATE_HOME: "/s" }, "/home/u")).toBe("/s/shuvquota/history.jsonl");
		expect(resolveHistoryFile({}, "/home/u")).toBe("/home/u/.local/state/shuvquota/history.jsonl");
		expect(resolveHistoryFile({ SHUVQUOTA_HISTORY_FILE: "  ", XDG_STATE_HOME: "relative" }, "/home/u"))
			.toBe("/home/u/.local/state/shuvquota/history.jsonl");
	});

	test("defaults are 15 minutes and 8 days", () => {
		expect(DEFAULT_SAMPLE_INTERVAL_MS).toBe(900_000);
		expect(DEFAULT_RETENTION_MS).toBe(691_200_000);
	});
});

describe("sampleFromSnapshot", () => {
	test("keys accounts by provider id and label with rounded, clamped percentages", () => {
		const sample = sampleFromSnapshot(snapshot(T0, [
			{ id: "5h", percentRemaining: 42.46 },
			{ id: "weekly", percentRemaining: 140 },
			{ id: "extra", percentRemaining: -5 },
		]));
		expect(plain(sample)).toEqual({
			at: "2026-03-10T12:00:00.000Z",
			accounts: { "codex/main": { "5h": 42.5, weekly: 100, extra: 0 } },
		});
	});

	test("skips non-ok, errored, and non-finite windows; empty snapshots yield null", () => {
		const base = snapshot(T0).providers[0];
		const result = sampleFromSnapshot({
			generatedAt: new Date(T0).toISOString(),
			providers: [{
				id: "codex",
				accounts: [
					{ label: "good", status: "ok", windows: [{ id: "5h", percentRemaining: 10 }, { id: "bad", percentRemaining: Number.NaN }, { id: "str", percentRemaining: "9" }, { id: "nil", percentRemaining: null }] },
					{ label: "stale", status: "ok", error: "rate limited", windows: [{ id: "5h", percentRemaining: 50 }] },
					{ label: "failed", status: "error", windows: [{ id: "5h", percentRemaining: 60 }] },
					{ label: "loading", status: "loading", windows: [{ id: "5h", percentRemaining: 70 }] },
					{ label: "empty", status: "ok", windows: [] },
					{ label: "inf", status: "ok", windows: [{ id: "5h", percentRemaining: Infinity }] },
				],
			}, base],
		});
		expect(plain(result.accounts)).toEqual({ "codex/good": { "5h": 10 }, "codex/main": { "5h": 80 } });
		expect(sampleFromSnapshot({ generatedAt: new Date(T0).toISOString(), providers: [{ id: "codex", accounts: [{ label: "x", status: "error", windows: [] }] }] })).toBeNull();
		expect(sampleFromSnapshot({ generatedAt: new Date(T0).toISOString(), providers: [] })).toBeNull();
		expect(sampleFromSnapshot(null)).toBeNull();
		expect(sampleFromSnapshot({ providers: snapshot(T0).providers })).toBeNull();
		expect(sampleFromSnapshot({ generatedAt: "nonsense", providers: snapshot(T0).providers })).toBeNull();
	});

	test("copies only permitted fields, whatever else the snapshot carries", () => {
		const stuffed = {
			generatedAt: new Date(T0).toISOString(),
			accessToken: "sk-top-secret-token",
			providers: [{
				id: "codex",
				name: "Codex",
				path: "/home/secret/.codex/auth.json",
				accounts: [{
					label: "main",
					status: "ok",
					email: "person@example.com",
					plan: "Pro",
					token: "tok-abc123",
					refreshToken: "refresh-xyz",
					sourcePath: "/home/secret/.config/auth.json",
					extras: [{ id: "credits", label: "Credits", value: "$12" }],
					raw: { accountId: "acct-999" },
					windows: [{
						id: "5h",
						label: "5 hour",
						percentRemaining: 55,
						resetsAt: "2026-03-10T17:00:00Z",
						detail: "secret detail",
						token: "win-token",
					}],
				}],
			}],
		};
		const store = makeStore();
		expect(store.record(stuffed)).toBe(true);
		const onDisk = readFileSync(file, "utf-8");
		const inMemory = JSON.stringify(store.read());
		for (const text of [onDisk, inMemory, JSON.stringify(sampleFromSnapshot(stuffed))]) {
			for (const secret of ["person@example.com", "Pro", "tok-abc123", "refresh-xyz", "secret", "acct-999", "$12", "sk-top", "detail", "Credits", "resetsAt", "2026-03-10T17"]) {
				expect(text).not.toContain(secret);
			}
		}
		expect(plain(JSON.parse(onDisk))).toEqual({
			at: "2026-03-10T12:00:00.000Z",
			accounts: { "codex/main": { "5h": 55 } },
		});
	});

	test("sanitizes identifiers and tolerates prototype-looking keys", () => {
		const sample = sampleFromSnapshot({
			generatedAt: new Date(T0).toISOString(),
			providers: [{
				id: "co<dex>",
				accounts: [{ label: "__proto__", status: "ok", windows: [{ id: "__proto__", percentRemaining: 5 }] }],
			}],
		});
		expect(Object.keys(sample.accounts)).toEqual(["codex/__proto__"]);
		expect(plain(sample).accounts["codex/__proto__"].__proto__).toBe(5);
	});
});

describe("createHistoryStore", () => {
	test("throttles by snapshot generatedAt and ignores duplicates", () => {
		const store = makeStore();
		expect(store.record(snapshot(T0))).toBe(true);
		expect(store.record(snapshot(T0))).toBe(false);
		expect(store.record(snapshot(T0 + 14 * MIN + 59_000))).toBe(false);
		expect(store.record(snapshot(T0 - MIN))).toBe(false);
		clock = T0 + 15 * MIN;
		expect(store.record(snapshot(T0 + 15 * MIN))).toBe(true);
		expect(store.read().map(sample => sample.at)).toEqual([
			"2026-03-10T12:00:00.000Z",
			"2026-03-10T12:15:00.000Z",
		]);
		expect(lines()).toHaveLength(2);
	});

	test("honors a custom interval and produces no sample for an empty snapshot", () => {
		const store = makeStore({ sampleIntervalMs: MIN });
		expect(store.record(snapshot(T0, []))).toBe(false);
		expect(store.record(snapshot(T0))).toBe(true);
		expect(store.record(snapshot(T0 + MIN))).toBe(true);
		expect(store.sampleIntervalMs).toBe(MIN);
		expect(lines()).toHaveLength(2);
	});

	test("reloads from disk across store instances", () => {
		const first = makeStore();
		first.record(snapshot(T0, [{ id: "5h", percentRemaining: 70 }]));
		clock = T0 + 20 * MIN;
		first.record(snapshot(clock, [{ id: "5h", percentRemaining: 60 }]));

		const second = makeStore();
		expect(plain(second.read())).toEqual(plain(first.read()));
		expect(second.read()).toHaveLength(2);
		// The throttle survives a restart.
		expect(second.record(snapshot(clock + 5 * MIN))).toBe(false);
		expect(second.record(snapshot(clock + 15 * MIN))).toBe(true);
		expect(makeStore().read()).toHaveLength(3);
	});

	test("a missing file is an empty history and creates nothing on read", () => {
		const store = makeStore();
		expect(store.read()).toEqual([]);
		expect(() => statSync(file)).toThrow();
		expect(() => statSync(join(dir, "state"))).toThrow();
	});

	test("drops expired samples on load", () => {
		mkdirSync(join(dir, "state"), { recursive: true });
		const old = { at: new Date(T0 - 9 * DAY).toISOString(), accounts: { "codex/main": { "5h": 1 } } };
		const edge = { at: new Date(T0 - 8 * DAY + MIN).toISOString(), accounts: { "codex/main": { "5h": 2 } } };
		const fresh = { at: new Date(T0 - MIN).toISOString(), accounts: { "codex/main": { "5h": 3 } } };
		writeFileSync(file, [old, edge, fresh].map(sample => JSON.stringify(sample)).join("\n") + "\n");
		const store = makeStore();
		expect(plain(store.read()).map(sample => sample.accounts["codex/main"]["5h"])).toEqual([2, 3]);
	});

	test("drops expired samples as new ones arrive and keeps the file bounded", () => {
		const store = makeStore({ sampleIntervalMs: MIN });
		const rows = HISTORY_REWRITE_STALE_LINES;
		const retention = DEFAULT_RETENTION_MS;
		// Fill the file with one sample per minute right at the start of the window.
		for (let i = 0; i < rows; i += 1) {
			clock = T0 + i * MIN;
			store.record(snapshot(clock, [{ id: "5h", percentRemaining: 50 }]));
		}
		expect(lines()).toHaveLength(rows);
		// Jump past retention: every earlier sample has expired.
		clock = T0 + retention + rows * MIN;
		store.record(snapshot(clock, [{ id: "5h", percentRemaining: 40 }]));
		// Expired rows reached the rewrite threshold, so the file was replaced.
		expect(lines()).toHaveLength(1);
		expect(store.read()).toHaveLength(1);

		// Below the threshold, appends keep stale lines but memory is correct.
		for (let i = 1; i <= 3; i += 1) {
			clock += MIN;
			store.record(snapshot(clock, [{ id: "5h", percentRemaining: 30 }]));
		}
		expect(lines().length).toBeLessThanOrEqual(1 + 3 + HISTORY_REWRITE_STALE_LINES);
		clock += retention + MIN;
		store.record(snapshot(clock, [{ id: "5h", percentRemaining: 20 }]));
		expect(store.read()).toHaveLength(1);
	});

	test("rewrites on load when enough expired and malformed lines accumulated", () => {
		mkdirSync(join(dir, "state"), { recursive: true });
		const rows = [];
		for (let i = 0; i < HISTORY_REWRITE_STALE_LINES; i += 1) {
			rows.push(JSON.stringify({ at: new Date(T0 - 20 * DAY + i * MIN).toISOString(), accounts: { "codex/main": { "5h": 9 } } }));
		}
		rows.push(JSON.stringify({ at: new Date(T0 - MIN).toISOString(), accounts: { "codex/main": { "5h": 33 } } }));
		writeFileSync(file, `${rows.join("\n")}\n`);
		const store = makeStore();
		expect(store.read()).toHaveLength(1);
		expect(lines()).toHaveLength(1);
		expect(statSync(file).mode & 0o777).toBe(0o600);
		expect(readdirSync(join(dir, "state"))).toEqual(["history.jsonl"]);
	});

	test("skips malformed lines instead of failing the load", () => {
		mkdirSync(join(dir, "state"), { recursive: true });
		const good = { at: new Date(T0 - MIN).toISOString(), accounts: { "codex/main": { "5h": 12.34 } } };
		writeFileSync(file, [
			"not json",
			"{\"at\": ",
			"null",
			"[]",
			JSON.stringify({ at: "bad", accounts: { a: { b: 1 } } }),
			JSON.stringify({ at: good.at, accounts: "nope" }),
			JSON.stringify({ at: good.at, accounts: { "codex/x": { "5h": "50" } } }),
			JSON.stringify(good),
			"",
		].join("\n"));
		const store = makeStore();
		expect(plain(store.read())).toEqual([{ at: good.at, accounts: { "codex/main": { "5h": 12.3 } } }]);
		expect(store.record(snapshot(T0 + 20 * MIN))).toBe(true);
	});

	test("re-projects stored lines so hand-edited extras never reach readers", () => {
		mkdirSync(join(dir, "state"), { recursive: true });
		writeFileSync(file, `${JSON.stringify({
			at: new Date(T0 - MIN).toISOString(),
			email: "person@example.com",
			accounts: { "codex/main": { "5h": 5, note: "hi" }, "codex/other": "x" },
		})}\n`);
		const result = JSON.stringify(makeStore().read());
		expect(result).not.toContain("person@example.com");
		expect(result).not.toContain("hi");
		expect(JSON.parse(result)).toEqual([{ at: new Date(T0 - MIN).toISOString(), accounts: { "codex/main": { "5h": 5 } } }]);
	});

	test("creates the directory 0700 and the file 0600", () => {
		const store = makeStore();
		store.record(snapshot(T0));
		expect(statSync(join(dir, "state")).mode & 0o777).toBe(0o700);
		expect(statSync(file).mode & 0o777).toBe(0o600);
		clock = T0 + 20 * MIN;
		store.record(snapshot(clock));
		expect(statSync(file).mode & 0o777).toBe(0o600);
	});

	test("sorts samples oldest first when the file is out of order", () => {
		mkdirSync(join(dir, "state"), { recursive: true });
		const a = { at: new Date(T0 - 2 * MIN).toISOString(), accounts: { "codex/main": { "5h": 1 } } };
		const b = { at: new Date(T0 - 40 * MIN).toISOString(), accounts: { "codex/main": { "5h": 2 } } };
		writeFileSync(file, `${JSON.stringify(a)}\n${JSON.stringify(b)}\n`);
		expect(makeStore().read().map(sample => sample.at)).toEqual([b.at, a.at]);
	});

	test("a path that cannot be written keeps working in memory and never throws", () => {
		// The history path's parent is a regular file, so mkdir and writes fail.
		const blocker = join(dir, "blocker");
		writeFileSync(blocker, "x");
		const store = createHistoryStore({ file: join(blocker, "history.jsonl"), now: () => new Date(clock) });
		expect(() => store.record(snapshot(T0))).not.toThrow();
		clock = T0 + 20 * MIN;
		expect(store.record(snapshot(clock))).toBe(true);
		expect(store.read()).toHaveLength(2);
	});

	test("a directory in place of the file is treated as an empty, unwritable history", () => {
		mkdirSync(file, { recursive: true });
		const store = makeStore();
		expect(store.read()).toEqual([]);
		expect(() => store.record(snapshot(T0))).not.toThrow();
		expect(store.read()).toHaveLength(1);
	});

	test("recovers by rewriting after a failed write once the path works again", () => {
		const stateDir = join(dir, "state");
		mkdirSync(stateDir, { recursive: true });
		const store = makeStore();
		const rootCanBypass = process.getuid?.() === 0;
		chmodSync(stateDir, 0o500);
		try {
			store.record(snapshot(T0));
		} finally {
			chmodSync(stateDir, 0o700);
		}
		clock = T0 + 20 * MIN;
		store.record(snapshot(clock));
		expect(store.read()).toHaveLength(2);
		if (!rootCanBypass) expect(makeStore().read()).toHaveLength(2);
		expect(readdirSync(stateDir)).toEqual(["history.jsonl"]);
	});

	test("a garbage file is not fatal", () => {
		mkdirSync(join(dir, "state"), { recursive: true });
		writeFileSync(file, Buffer.from([0xff, 0xfe, 0x00, 0x0a, 0x7b]));
		const store = makeStore();
		expect(store.read()).toEqual([]);
		expect(store.record(snapshot(T0))).toBe(true);
	});

	test("retention and interval default to 8 days and 15 minutes", () => {
		const store = makeStore();
		expect(store.retentionMs).toBe(8 * DAY);
		expect(store.sampleIntervalMs).toBe(15 * MIN);
	});
});
