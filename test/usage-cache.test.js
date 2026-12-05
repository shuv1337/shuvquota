import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { USAGE_CACHE_VERSION, acquireLock, createUsageCache, reclaimLock, usageCacheKey } from "../lib/usage-cache.js";

const MODULE = fileURLToPath(new URL("../lib/usage-cache.js", import.meta.url));
const reading = (percentUsed = 10) => ({ windows: [{ id: "w", label: "W", percentUsed, percentRemaining: 100 - percentUsed }], extras: [] });
const stored = file => JSON.parse(readFileSync(file, "utf-8"));

let dir;
let file;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "shuvquota-usage-cache-"));
	file = join(dir, "codex-usage.json");
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

test("concurrent writers in separate processes all survive the merge", async () => {
	const script = join(dir, "writer.mjs");
	writeFileSync(script, [
		`const { createUsageCache, usageCacheKey } = await import(${JSON.stringify(MODULE)});`,
		"const [file, id, startAt] = process.argv.slice(2);",
		"while (Date.now() < Number(startAt)) { /* start together */ }",
		"createUsageCache({ file, lockTimeoutMs: 5000 }).set(usageCacheKey(\"codex\", id), { data: { windows: [{ id: \"w\", label: \"W\", percentUsed: 1 }] }, at: Date.now() });",
	].join("\n"));
	const startAt = Date.now() + 1500;
	const ids = Array.from({ length: 12 }, (_, index) => `writer-${index}`);
	await Promise.all(ids.map(id => new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [script, file, id, String(startAt)], { stdio: "ignore" });
		child.on("error", reject);
		child.on("exit", code => (code === 0 ? resolve() : reject(new Error(`writer exited ${code}`))));
	})));
	const keys = Object.keys(stored(file).entries).sort();
	expect(keys).toEqual(ids.map(id => usageCacheKey("codex", id)).sort());
	expect(existsSync(`${file}.lock`)).toBe(false);
}, 20_000);

test("an abandoned lock is stolen; a held one makes the write skip but keeps memory", () => {
	const lock = `${file}.lock`;
	const key = usageCacheKey("codex", "a");
	writeFileSync(lock, "dead-process");
	const old = (Date.now() - 20_000) / 1000;
	utimesSync(lock, old, old);
	createUsageCache({ file }).set(key, { data: reading(), at: 1 });
	expect(Object.keys(stored(file).entries)).toEqual([key]);
	expect(existsSync(lock)).toBe(false);

	writeFileSync(lock, "live-process");
	const other = usageCacheKey("codex", "b");
	const contended = createUsageCache({ file, lockTimeoutMs: 50 });
	const before = readFileSync(file, "utf-8");
	contended.set(other, { data: reading(), at: 2 });
	expect(readFileSync(file, "utf-8")).toBe(before);
	expect(contended.get(other)).toEqual({ data: reading(), at: 2 });
	expect(readFileSync(lock, "utf-8")).toBe("live-process");
});

test("get() sees readings another process stored after the first read", () => {
	const server = createUsageCache({ file });
	const key = usageCacheKey("codex", "late");
	expect(server.get(key)).toBeUndefined();
	createUsageCache({ file }).set(key, { data: reading(30), at: 5 });
	expect(server.get(key)).toMatchObject({ data: { windows: [{ percentRemaining: 70 }] }, at: 5 });
	const second = usageCacheKey("codex", "later");
	createUsageCache({ file }).set(second, { data: reading(40), at: 6 });
	expect(server.get(second)?.at).toBe(6);
	expect(server.get(key)?.at).toBe(5);
});

test("only full-hash keys and v2 readings with windows are accepted", () => {
	const good = usageCacheKey("codex", "good");
	writeFileSync(file, JSON.stringify({ version: USAGE_CACHE_VERSION, entries: {
		[good]: { data: reading(), at: 1 },
		"sha256:abc": { data: reading(), at: 1 },
		[`sha256:${"a".repeat(64)}`]: { data: { windows: [] }, at: 1 },
		[`sha256:${"b".repeat(64)}`]: { data: { access_token: "x" }, at: 1 },
	} }));
	const cache = createUsageCache({ file });
	expect(cache.get(good)).toBeDefined();
	expect(cache.get("sha256:abc")).toBeUndefined();
	expect(cache.get(`sha256:${"a".repeat(64)}`)).toBeUndefined();
	expect(cache.get(`sha256:${"b".repeat(64)}`)).toBeUndefined();
	cache.set("sha256:k", { data: reading(), at: 2 });
	cache.set(usageCacheKey("codex", "empty"), { data: { windows: [] }, at: 2 });
	cache.set(usageCacheKey("codex", "next"), { data: reading(), at: 2 });
	expect(Object.keys(stored(file).entries).sort()).toEqual([good, usageCacheKey("codex", "next")].sort());

	// A v1 (raw payload) file is ignored and replaced on the next write.
	writeFileSync(file, JSON.stringify({ version: 1, entries: { "sha256:0123456789abcdef": { data: { email: "x@example.com" }, at: 1 } } }));
	const fresh = createUsageCache({ file });
	expect(fresh.get("sha256:0123456789abcdef")).toBeUndefined();
	fresh.set(good, { data: reading(), at: 3 });
	expect(readFileSync(file, "utf-8")).not.toContain("x@example.com");
	expect(stored(file).version).toBe(USAGE_CACHE_VERSION);
});

test("something other than a lock file at the lock path is never removed and the write is skipped", () => {
	const lock = `${file}.lock`;
	mkdirSync(lock);
	writeFileSync(join(lock, "keep"), "unrelated");
	const old = (Date.now() - 20_000) / 1000;
	utimesSync(lock, old, old);
	const started = Date.now();
	createUsageCache({ file, lockTimeoutMs: 50 }).set(usageCacheKey("codex", "a"), { data: reading(), at: 1 });
	expect(Date.now() - started).toBeLessThan(1000);
	expect(readFileSync(join(lock, "keep"), "utf-8")).toBe("unrelated");
	expect(existsSync(file)).toBe(false);
});

test("a writer that lost its lock (reclaimed while stalled) knows it and releases nothing", () => {
	const lockPath = `${file}.lock`;
	const lock = acquireLock(lockPath, { timeoutMs: 50, staleMs: 10_000 });
	expect(lock.owns()).toBe(true);
	rmSync(lockPath);
	writeFileSync(lockPath, "");
	expect(lock.owns()).toBe(false);
	lock.release();
	expect(existsSync(lockPath)).toBe(true);
});

test("reclaiming a stale lock never removes a lock a new owner took meanwhile", () => {
	const lock = `${file}.lock`;
	writeFileSync(lock, "dead-owner");
	const abandoned = statSync(lock).ino;
	rmSync(lock);
	writeFileSync(`${lock}.keep`, "");
	writeFileSync(lock, "new-owner");
	expect(statSync(lock).ino).not.toBe(abandoned);
	expect(reclaimLock(lock, abandoned)).toBe(false);
	expect(readFileSync(lock, "utf-8")).toBe("new-owner");
	expect(reclaimLock(lock, statSync(lock).ino)).toBe(true);
	expect(existsSync(lock)).toBe(false);
});

test("an older reading never replaces a newer one written by another process", () => {
	const key = usageCacheKey("codex", "a");
	createUsageCache({ file }).set(key, { data: reading(20), at: 200 });
	createUsageCache({ file }).set(key, { data: reading(10), at: 100 });
	expect(createUsageCache({ file }).get(key).at).toBe(200);
});

test("entries already on disk are re-projected through the allowlist", () => {
	const good = usageCacheKey("codex", "good");
	const bad = usageCacheKey("codex", "bad");
	writeFileSync(file, JSON.stringify({ version: USAGE_CACHE_VERSION, entries: {
		[good]: { at: 1, data: { windows: [{ id: "w", label: "W", percentRemaining: 40 }, {}], extras: [], access_token: "fixture-token" } },
		[bad]: { at: 1, data: { windows: [{}], extras: [] } },
	} }));
	const cache = createUsageCache({ file });
	expect(cache.get(bad)).toBeUndefined();
	const entry = cache.get(good);
	expect(entry.data.windows.map(window => window.percentRemaining)).toEqual([40]);
	expect(JSON.stringify(entry)).not.toContain("fixture-token");
	cache.set(usageCacheKey("codex", "c"), { data: reading(), at: 2 });
	expect(readFileSync(file, "utf-8")).not.toContain("fixture-token");
});
