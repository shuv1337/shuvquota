/**
 * Best-effort on-disk cache of the last successful usage reading per account,
 * one file per provider, so a one-shot run (`sq --compact`, `sq --json`) that
 * hits a 429 can still show the last known windows with their age.
 *
 * Entries hold only the usage payload and the time it was read, keyed by a
 * `sha256:` fingerprint of the account identity (never a token or an email).
 * Every read or write failure is swallowed.
 *
 * Files: `<state>/shuvquota/<provider>-usage.json`, where `<state>` is
 * `$XDG_STATE_HOME` or `~/.local/state`. `SHUVQUOTA_USAGE_CACHE_DIR` replaces
 * the directory for every provider; Claude also honors its older
 * `SHUVQUOTA_CLAUDE_USAGE_CACHE` file override.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { writeFileAtomic } from "./fs.js";

export const USAGE_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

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
		if (override) return resolve(override);
	}
	const dir = env.SHUVQUOTA_USAGE_CACHE_DIR?.trim();
	if (dir) return join(resolve(dir), `${id}-usage.json`);
	const stateHome = env.XDG_STATE_HOME?.trim();
	const base = stateHome && isAbsolute(stateHome) ? stateHome : join(home, ".local", "state");
	return join(base, "shuvquota", `${id}-usage.json`);
}

/**
 * @param {string} file
 * @returns {Map<string, { data: object, at: number }>}
 */
function readEntries(file) {
	const entries = new Map();
	try {
		const parsed = JSON.parse(readFileSync(file, "utf-8"));
		for (const [key, entry] of Object.entries(parsed?.entries ?? {})) {
			if (typeof key !== "string" || !key.startsWith("sha256:")) continue;
			if (!entry || typeof entry !== "object" || !entry.data || typeof entry.data !== "object") continue;
			if (!Number.isFinite(entry.at)) continue;
			entries.set(key, { data: entry.data, at: entry.at });
		}
	} catch {
		// Missing or malformed cache: start empty.
	}
	return entries;
}

/**
 * Create a Map-like cache (`get`/`set`) backed by a JSON file (mode 0600,
 * atomic replacement, merged with entries other processes wrote meanwhile).
 * @param {{ provider?: string, file?: string, env?: NodeJS.ProcessEnv, home?: string, maxAgeMs?: number }} [options]
 * @returns {{ get: (key: string) => ({ data: object, at: number } | undefined), set: (key: string, value: { data: object, at: number }) => void }}
 */
export function createUsageCache(options = {}) {
	const maxAgeMs = options.maxAgeMs ?? USAGE_CACHE_MAX_AGE_MS;
	const provider = options.provider ?? "claude";
	let file = options.file ?? null;
	let memory = null;
	const path = () => file ??= resolveUsageCacheFile(options.env ?? process.env, options.home ?? homedir(), provider);
	const load = () => memory ??= readEntries(path());
	return {
		get(key) {
			return load().get(key);
		},
		set(key, value) {
			load().set(key, value);
			try {
				// Merge with entries other processes wrote since we loaded.
				const merged = readEntries(path());
				for (const [k, v] of memory) {
					const other = merged.get(k);
					if (!other || other.at <= v.at) merged.set(k, v);
				}
				const cutoff = value.at - maxAgeMs;
				const entries = Object.fromEntries([...merged].filter(([, v]) => v.at >= cutoff));
				writeFileAtomic(path(), `${JSON.stringify({ version: 1, entries })}\n`, { mode: 0o600 });
			} catch {
				// Unwritable cache: keep serving from memory.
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
