/**
 * Claude's usage cache: the generic per-provider cache in lib/usage-cache.js
 * with its historical defaults (`claude-usage.json`,
 * `SHUVQUOTA_CLAUDE_USAGE_CACHE`). Kept for existing imports.
 */

export { USAGE_CACHE_MAX_AGE_MS, createUsageCache, resolveUsageCacheFile } from "./usage-cache.js";
