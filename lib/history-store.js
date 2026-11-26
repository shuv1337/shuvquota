/**
 * Best-effort on-disk quota history for the dashboard server.
 *
 * Samples are disposable telemetry: every failure to read, write, or create the
 * store is swallowed, and malformed lines are skipped rather than rejected.
 * A sample is built constructively from a snapshot and holds only sanitized
 * provider ids, account labels, window ids, and clamped percentages.
 */

import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { writeFileAtomic } from "./fs.js";
import { sanitizeText } from "./snapshot.js";

export const DEFAULT_SAMPLE_INTERVAL_MS = 15 * 60 * 1000;
export const DEFAULT_RETENTION_MS = 8 * 24 * 60 * 60 * 1000;

/** Expired or malformed lines tolerated on disk before the file is rewritten. */
export const HISTORY_REWRITE_STALE_LINES = 96;

const MAX_ID_LENGTH = 80;

/**
 * Resolve the history file path from the environment.
 * @param {NodeJS.ProcessEnv} [env=process.env]
 * @param {string} [home=homedir()]
 * @returns {string}
 */
export function resolveHistoryFile(env = process.env, home = homedir()) {
	const override = env.SHUVQUOTA_HISTORY_FILE?.trim();
	if (override) return resolve(override);
	const stateHome = env.XDG_STATE_HOME?.trim();
	const base = stateHome && isAbsolute(stateHome) ? stateHome : join(home, ".local", "state");
	return join(base, "shuvquota", "history.jsonl");
}

/**
 * @param {unknown} value
 * @returns {number | null} Percentage clamped to 0..100, one decimal.
 */
function cleanPercent(value) {
	if (typeof value !== "number" || !Number.isFinite(value)) return null;
	return Math.round(Math.min(100, Math.max(0, value)) * 10) / 10;
}

/**
 * @param {unknown} value
 * @returns {number | null} Epoch milliseconds, or null when unparseable.
 */
function parseTime(value) {
	if (typeof value !== "string") return null;
	const ms = Date.parse(value);
	return Number.isFinite(ms) ? ms : null;
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Build a sample from a snapshot. Returns null when there is nothing to record.
 * Accounts that are not `ok`, or that carry an `error` (stale cached data), are
 * skipped, as are windows without a finite `percentRemaining`.
 * @param {unknown} snapshot
 * @returns {{ at: string, accounts: Record<string, Record<string, number>> } | null}
 */
export function sampleFromSnapshot(snapshot) {
	if (!isRecord(snapshot) || !Array.isArray(snapshot.providers)) return null;
	const atMs = parseTime(snapshot.generatedAt);
	if (atMs === null) return null;
	const accounts = Object.create(null);
	let count = 0;
	for (const provider of snapshot.providers) {
		if (!isRecord(provider) || !Array.isArray(provider.accounts)) continue;
		const providerId = sanitizeText(provider.id, MAX_ID_LENGTH);
		if (!providerId) continue;
		for (const account of provider.accounts) {
			if (!isRecord(account) || account.status !== "ok" || account.error) continue;
			if (!Array.isArray(account.windows)) continue;
			const label = sanitizeText(account.label, MAX_ID_LENGTH);
			if (!label) continue;
			const key = `${providerId}/${label}`;
			const windows = accounts[key] ?? Object.create(null);
			let recorded = 0;
			for (const window of account.windows) {
				if (!isRecord(window)) continue;
				const id = sanitizeText(window.id, MAX_ID_LENGTH);
				const percent = cleanPercent(window.percentRemaining);
				if (!id || percent === null) continue;
				windows[id] = percent;
				recorded += 1;
			}
			if (recorded === 0) continue;
			if (!(key in accounts)) count += 1;
			accounts[key] = windows;
		}
	}
	if (count === 0) return null;
	return { at: new Date(atMs).toISOString(), accounts };
}

/**
 * Rebuild a stored line into a sample, copying only permitted fields.
 * @param {unknown} value
 * @returns {{ at: string, accounts: Record<string, Record<string, number>> } | null}
 */
function sampleFromStored(value) {
	if (!isRecord(value) || !isRecord(value.accounts)) return null;
	const atMs = parseTime(value.at);
	if (atMs === null) return null;
	const accounts = Object.create(null);
	let count = 0;
	for (const [key, stored] of Object.entries(value.accounts)) {
		if (!isRecord(stored)) continue;
		const cleanKey = sanitizeText(key, MAX_ID_LENGTH * 2 + 1);
		if (!cleanKey) continue;
		const windows = Object.create(null);
		let recorded = 0;
		for (const [id, percent] of Object.entries(stored)) {
			const cleanId = sanitizeText(id, MAX_ID_LENGTH);
			const cleanValue = cleanPercent(percent);
			if (!cleanId || cleanValue === null) continue;
			windows[cleanId] = cleanValue;
			recorded += 1;
		}
		if (recorded === 0) continue;
		accounts[cleanKey] = windows;
		count += 1;
	}
	if (count === 0) return null;
	return { at: new Date(atMs).toISOString(), accounts };
}

/**
 * Create a best-effort history store.
 *
 * Rewrite rule: appends are the normal path. Once `HISTORY_REWRITE_STALE_LINES`
 * expired or malformed lines accumulate on disk (checked on load and on each
 * record), or after a failed write, the whole file is replaced atomically with
 * the retained samples. The file therefore holds at most the retention window
 * plus that many stale lines.
 * @param {{ file: string, now?: () => Date, sampleIntervalMs?: number, retentionMs?: number }} options
 * @returns {{
 *   readonly file: string,
 *   readonly sampleIntervalMs: number,
 *   readonly retentionMs: number,
 *   record: (snapshot: unknown) => boolean,
 *   read: () => Array<{ at: string, accounts: Record<string, Record<string, number>> }>,
 * }}
 */
export function createHistoryStore(options) {
	const file = options.file;
	const now = options.now ?? (() => new Date());
	const sampleIntervalMs = options.sampleIntervalMs ?? DEFAULT_SAMPLE_INTERVAL_MS;
	const retentionMs = options.retentionMs ?? DEFAULT_RETENTION_MS;

	let samples = [];
	let loaded = false;
	let staleOnDisk = 0;
	let needsRewrite = false;

	const prune = () => {
		const cutoff = now().getTime() - retentionMs;
		const kept = samples.filter(sample => Date.parse(sample.at) >= cutoff);
		const dropped = samples.length - kept.length;
		samples = kept;
		return dropped;
	};

	const rewrite = () => {
		const body = samples.map(sample => `${JSON.stringify(sample)}\n`).join("");
		writeFileAtomic(file, body, { mode: 0o600 });
		staleOnDisk = 0;
		needsRewrite = false;
	};

	const load = () => {
		if (loaded) return;
		loaded = true;
		let text = "";
		try {
			text = readFileSync(file, "utf-8");
		} catch {
			return;
		}
		let lines = 0;
		const parsed = [];
		for (const line of text.split("\n")) {
			if (!line.trim()) continue;
			lines += 1;
			try {
				const sample = sampleFromStored(JSON.parse(line));
				if (sample) parsed.push(sample);
			} catch {
				// Malformed line: skipped.
			}
		}
		parsed.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
		samples = parsed;
		prune();
		staleOnDisk = lines - samples.length;
		if (staleOnDisk >= HISTORY_REWRITE_STALE_LINES) {
			try {
				rewrite();
			} catch {
				// Unwritable store: keep serving from memory.
			}
		}
	};

	return {
		file,
		sampleIntervalMs,
		retentionMs,

		/**
		 * Record a sample from the snapshot unless throttled. Never throws.
		 * @param {unknown} snapshot
		 * @returns {boolean} Whether a sample was added.
		 */
		record(snapshot) {
			try {
				load();
				const sample = sampleFromSnapshot(snapshot);
				if (!sample) return false;
				if (Date.parse(sample.at) < now().getTime() - retentionMs) return false;
				const last = samples[samples.length - 1];
				if (last && Date.parse(sample.at) - Date.parse(last.at) < sampleIntervalMs) return false;
				samples.push(sample);
				staleOnDisk += prune();
				try {
					if (needsRewrite || staleOnDisk >= HISTORY_REWRITE_STALE_LINES) {
						rewrite();
					} else {
						mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
						appendFileSync(file, `${JSON.stringify(sample)}\n`, { mode: 0o600 });
					}
				} catch {
					needsRewrite = true;
				}
				return true;
			} catch {
				return false;
			}
		},

		/**
		 * Retained samples, oldest first. Never throws.
		 * @returns {Array<{ at: string, accounts: Record<string, Record<string, number>> }>}
		 */
		read() {
			try {
				load();
				staleOnDisk += prune();
				return samples.slice();
			} catch {
				return [];
			}
		},
	};
}
