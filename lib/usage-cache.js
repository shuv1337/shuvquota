/**
 * Best-effort on-disk cache of the last good reading per account, one file
 * per provider, so a one-shot run (`sq --compact`, `sq --json`) that hits a
 * 429 can still show the last known windows with their age.
 *
 * An entry holds only an allowlisted, already-normalized view of the account
 * (windows, extras, plan; see `cachedSnapshotData` in lib/snapshot.js), the
 * time it was read, and for extras carried over from an earlier reading
 * (`carried`: extra id → time observed) when each was observed. Keys are full `sha256:` fingerprints computed by
 * `usageCacheKey` (never a token, email, or account id). Entries in any other
 * shape (including the v1 raw payloads) are ignored and dropped on the next
 * write. Every read or write failure is swallowed.
 *
 * Writers in different processes (publisher timers, watch, CLI)
 * serialize their read-merge-replace through a sibling `.lock` file created
 * with O_EXCL. A write that cannot take the lock within ~1s is skipped (the
 * reading stays in memory); a lock older than ~10s is treated as abandoned.
 * `get()` rereads the file when its mtime changes, so a long-lived process
 * sees readings other processes stored.
 *
 * Files: `<state>/shuvquota/<provider>-usage.json`, where `<state>` is
 * `$XDG_STATE_HOME` or `~/.local/state`. `SHUVQUOTA_USAGE_CACHE_DIR` replaces
 * the directory for every provider; Claude also honors its older
 * `SHUVQUOTA_CLAUDE_USAGE_CACHE` file override.
 */

import { createHash, randomUUID } from "node:crypto";
import { closeSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { writeFileAtomic } from "./fs.js";
import { cachedSnapshotData } from "./snapshot.js";

export const USAGE_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const USAGE_CACHE_VERSION = 2;
export const COLAB_ACCESS_TOKEN_ENV = "COLAB_ACCESS_TOKEN_FILE";
const LOCK_TIMEOUT_MS = 1000;
const LOCK_STALE_MS = 10_000;
const LOCK_POLL_MS = 20;
const KEY_PATTERN = /^sha256:[0-9a-f]{64}$/;

/**
 * Cache key for one account identity: a full SHA-256 over the provider id and
 * the identity (a verified account id/email, or the credential itself). The
 * only accepted key shape; callers never pass their own strings as keys.
 * @param {string} provider
 * @param {unknown} identity
 * @returns {string | null}
 */
export function usageCacheKey(provider, identity) {
	if (typeof identity !== "string" || !identity) return null;
	return `sha256:${createHash("sha256").update(`shuvquota-usage\0${provider}\0${identity}`).digest("hex")}`;
}

/**
 * Resolve a provider's cache file path from the environment.
 * @param {NodeJS.ProcessEnv} [env=process.env]
 * @param {string} [home=homedir()]
 * @param {string} [provider="claude"]
 * @returns {string}
 */
export function resolveUsageCacheFile(env = process.env, home = homedir(), provider = "claude") {
	const id = String(provider).toLowerCase().replace(/[^a-z0-9-]+/g, "-") || "provider";
	if (id === "claude") {
		const override = env.SHUVQUOTA_CLAUDE_USAGE_CACHE?.trim();
		if (override) return canonicalDestination(override);
	}
	const dir = env.SHUVQUOTA_USAGE_CACHE_DIR?.trim();
	if (dir) return join(canonicalDestination(dir), `${id}-usage.json`);
	const stateHome = env.XDG_STATE_HOME?.trim();
	const base = stateHome && isAbsolute(stateHome) ? stateHome : join(home, ".local", "state");
	return join(base, "shuvquota", `${id}-usage.json`);
}

/** Resolve the read-only Colab token file path (COLAB_ACCESS_TOKEN_FILE or XDG config default). */
export function resolveColabTokenFile(env = process.env, home = homedir()) {
	const override = typeof env?.[COLAB_ACCESS_TOKEN_ENV] === "string" ? env[COLAB_ACCESS_TOKEN_ENV].trim() : "";
	if (override) return { path: override === "~" ? home : override.startsWith("~/") ? join(home, override.slice(2)) : resolve(override), configured: true };
	const configHome = typeof env?.XDG_CONFIG_HOME === "string" ? env.XDG_CONFIG_HOME.trim() : "";
	return { path: join(configHome && isAbsolute(configHome) ? configHome : join(home, ".config"), "shuvquota", "colab-access-token.json"), configured: false };
}

/**
 * Resolve a path through the OS (`realpathSync.native`) before lexical `..`
 * normalization so symlinked parents followed by `..` resolve to the kernel's
 * true destination even when the leaf or intermediate directories do not exist.
 */
function canonicalDestination(filePath) {
	const realpath = realpathSync.native ?? realpathSync;
	let current = filePath;
	const tail = [];
	for (;;) {
		try {
			const real = realpath(current);
			return tail.length ? resolve(real, ...tail.reverse()) : real;
		} catch {
			const parent = dirname(current);
			if (parent === current) return resolve(filePath);
			const segment = basename(current);
			if (segment) tail.push(segment);
			current = parent;
		}
	}
}
const sameDestination = (a, b) => canonicalDestination(a) === canonicalDestination(b);

/** @param {unknown} data */
function validData(data) {
	return Boolean(data) && typeof data === "object" && Array.isArray(data.windows) && data.windows.length > 0;
}

/**
 * @param {string} file
 * @returns {Map<string, { data: object, at: number }>}
 */
function readEntries(file) {
	const entries = new Map();
	try {
		const parsed = JSON.parse(readFileSync(file, "utf-8"));
		if (parsed?.version !== USAGE_CACHE_VERSION) return entries;
		for (const [key, entry] of Object.entries(parsed.entries ?? {})) {
			if (!KEY_PATTERN.test(key)) continue;
			if (!entry || typeof entry !== "object" || !Number.isFinite(entry.at)) continue;
			// Re-project on read: whatever is on disk passes the same allowlist as a fresh write.
			const data = cachedSnapshotData({ ...objectOrEmpty(entry.data), status: "ok" });
			if (!data) continue;
			const carried = carriedTimes(entry.carried, data, entry.at);
			entries.set(key, carried ? { data, at: entry.at, carried } : { data, at: entry.at });
		}
	} catch {
		// Missing or malformed cache: start empty.
	}
	return entries;
}

/**
 * Observation times of extras carried from an earlier reading: only ids
 * present in the entry's extras, only times no later than the entry's own.
 * @param {unknown} value
 * @param {{ extras: Array<{ id: string }> }} data
 * @param {number} at
 * @returns {Record<string, number> | null}
 */
function carriedTimes(value, data, at) {
	const ids = new Set(data.extras.map(extra => extra.id));
	const pairs = Object.entries(objectOrEmpty(value))
		.filter(([id, time]) => ids.has(id) && Number.isFinite(time) && time <= at);
	return pairs.length ? Object.fromEntries(pairs) : null;
}

/** @param {unknown} value */
function objectOrEmpty(value) {
	return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

/** @param {string} path @returns {{ ino: number, mtimeMs: number, file: boolean } | null} */
function lockIdentity(path) {
	try {
		const stats = lstatSync(path);
		return { ino: stats.ino, mtimeMs: stats.mtimeMs, file: stats.isFile() };
	} catch {
		return null;
	}
}

/**
 * Remove an abandoned lock without ever removing a live one. One `lstat` gives
 * the abandoned lock's inode and age together; the lock is then moved aside so
 * only one reclaimer gets it. If the moved inode is not the abandoned one, a new
 * owner took the path in between and its lock is linked back (it can only
 * linger, never be lost, and then ages out like any abandoned lock).
 * @param {string} lockPath
 * @param {number} abandonedIno
 * @returns {boolean} whether the lock path was freed
 */
export function reclaimLock(lockPath, abandonedIno) {
	const aside = `${lockPath}.${randomUUID()}.stale`;
	try {
		renameSync(lockPath, aside);
	} catch (error) {
		return error?.code === "ENOENT";
	}
	const moved = lockIdentity(aside);
	if (moved?.ino !== abandonedIno || !moved.file) {
		try {
			linkSync(aside, lockPath);
		} catch {
			// Another writer holds the path now.
		}
	}
	if (moved?.file) rmSync(aside, { force: true });
	return moved?.ino === abandonedIno && moved.file;
}

/** @param {string} file @returns {number | null} */
function mtimeOf(file) {
	try {
		return statSync(file).mtimeMs;
	} catch {
		return null;
	}
}

/** Block this thread for `ms` (the lock wait is short and bounded). */
function sleepSync(ms) {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Take `lockPath` with O_EXCL, retrying until `timeoutMs`; a lock older than
 * `staleMs` is removed as abandoned. Returns a release function, or null.
 * @param {string} lockPath
 * @param {{ timeoutMs: number, staleMs: number }} options
 * @returns {{ owns: () => boolean, release: () => void } | null}
 */
export function acquireLock(lockPath, { timeoutMs, staleMs }) {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		let fd = null;
		try {
			// Ownership is the inode plus a random token: inodes are reused as soon
			// as a file is deleted, so the inode alone cannot tell a new lock apart.
			fd = openSync(lockPath, "wx", 0o600);
			const token = randomUUID();
			if (writeSync(fd, token) !== token.length) throw new Error("short lock write");
			const own = fstatSync(fd).ino;
			closeSync(fd);
			fd = null;
			const owns = () => {
				try {
					return lockIdentity(lockPath)?.ino === own && readFileSync(lockPath, "utf-8") === token;
				} catch {
					return false;
				}
			};
			return { owns, release: () => { if (owns()) rmSync(lockPath, { force: true }); } };
		} catch (error) {
			if (fd !== null) {
				// Created but could not record ownership: remove it so it never lingers.
				try { closeSync(fd); } catch { /* already closed */ }
				rmSync(lockPath, { force: true });
				return null;
			}
			if (error?.code !== "EEXIST") return null;
		}
		const held = lockIdentity(lockPath);
		// Only a regular file can be our lock; anything else at that path is left alone.
		if (held && !held.file) return null;
		if (held && Date.now() - held.mtimeMs > staleMs && reclaimLock(lockPath, held.ino)) continue;
		const left = deadline - Date.now();
		if (left <= 0) return null;
		sleepSync(Math.min(LOCK_POLL_MS, left));
		if (Date.now() >= deadline) return null;
	}
}

/**
 * Create a Map-like cache (`get`/`set`) backed by a JSON file (mode 0600,
 * atomic replacement, lock-serialized merge with other processes' entries).
 * @param {{ provider?: string, file?: string, env?: NodeJS.ProcessEnv, home?: string, maxAgeMs?: number, lockTimeoutMs?: number, lockStaleMs?: number }} [options]
 * @returns {{ get: (key: string) => ({ data: object, at: number } | undefined), set: (key: string, value: { data: object, at: number }) => void }}
 */
export function createUsageCache(options = {}) {
	const maxAgeMs = options.maxAgeMs ?? USAGE_CACHE_MAX_AGE_MS;
	const provider = options.provider ?? "claude";
	const lockOptions = { timeoutMs: options.lockTimeoutMs ?? LOCK_TIMEOUT_MS, staleMs: options.lockStaleMs ?? LOCK_STALE_MS };
	let file = options.file ?? null;
	const entries = new Map();
	const protectedPaths = new Set();
	let loadedMtime;
	const envOf = () => options.env ?? process.env;
	const homeOf = () => options.home ?? homedir();
	const targetPath = () => canonicalDestination(file ??= resolveUsageCacheFile(envOf(), homeOf(), provider));
	/** Keep cache in memory when data or .lock would collide with the Colab token file. */
	const conflictsWithToken = target => {
		const candidates = [resolveColabTokenFile(envOf(), homeOf()).path, ...protectedPaths];
		if (options.env && process.env[COLAB_ACCESS_TOKEN_ENV]?.trim()) candidates.push(resolveColabTokenFile(process.env, homeOf()).path);
		return candidates.some(tokenPath => sameDestination(target, tokenPath) || sameDestination(`${target}.lock`, tokenPath));
	};
	/** Merge `disk` into memory, keeping the newer reading per key. */
	const absorb = disk => {
		for (const [key, value] of disk) {
			const mine = entries.get(key);
			if (!mine || mine.at <= value.at) entries.set(key, value);
		}
	};
	/** Reread the file when another process replaced it. */
	const refresh = () => {
		const target = targetPath();
		if (conflictsWithToken(target)) return;
		const mtime = mtimeOf(target);
		if (mtime === loadedMtime) return;
		loadedMtime = mtime;
		if (mtime !== null) absorb(readEntries(target));
	};
	return {
		protect(tokenPath) { if (typeof tokenPath === "string" && tokenPath.trim()) protectedPaths.add(tokenPath.trim()); },
		get(key) {
			if (!KEY_PATTERN.test(String(key))) return undefined;
			refresh();
			return entries.get(key);
		},
		set(key, value) {
			if (!KEY_PATTERN.test(String(key)) || !validData(value?.data) || !Number.isFinite(value?.at)) return;
			/** Never let an older reading replace a newer one (overlapping scans can finish out of order). */
			const keepNewer = () => {
				const current = entries.get(key);
				if (!current || current.at <= value.at) entries.set(key, value);
			};
			keepNewer();
			const target = targetPath();
			if (conflictsWithToken(target)) return;
			let lock = null;
			try {
				mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
				lock = acquireLock(`${target}.lock`, lockOptions);
				if (!lock) return; // Contended: keep serving from memory.
				absorb(readEntries(target));
				keepNewer();
				const cutoff = value.at - maxAgeMs;
				const kept = Object.fromEntries([...entries].filter(([, v]) => v.at >= cutoff));
				// A writer stalled past the stale threshold may have lost its lock; never overwrite then.
				if (!lock.owns()) return;
				writeFileAtomic(target, `${JSON.stringify({ version: USAGE_CACHE_VERSION, entries: kept })}\n`, { mode: 0o600 });
				loadedMtime = mtimeOf(target);
			} catch {
				// Unwritable cache: keep serving from memory.
			} finally {
				lock?.release();
			}
		},
	};
}

/** Process-wide default caches, one per provider id. */
const defaultCaches = new Map();

/**
 * The shared production cache for a provider (process environment, real home).
 * @param {string} provider
 */
export function defaultUsageCache(provider) {
	let cache = defaultCaches.get(provider);
	if (!cache) {
		cache = createUsageCache({ provider });
		defaultCaches.set(provider, cache);
	}
	return cache;
}
