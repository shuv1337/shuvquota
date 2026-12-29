# shuvquota agent guide

## Product and runtime

`shuvquota` is a self-managed multi-account quota monitor for Codex, Claude, Grok,
Antigravity (including combined read-only Google AI Plan monthly quota), Cursor,
OpenCode Go, and Google Colab. Node.js >=18, ESM, **zero runtime dependencies**. Use Bun for tests
and the commands in `package.json`. Commit only after the
relevant checks and full `bun test` pass.

The migration plan is `PLAN-v2-tui-readonly.md`. Check its progress and
`docs/v2-plan-review.md` before interpreting incomplete migration work. Actual
validation evidence is in `docs/v2-validation.md`; model outcomes are in
`MODEL-NOTES-v2.md`.

## Ownership boundary

- Only independently enrolled shuvquota credentials are refreshable and writable.
  Managed-store rows without `enrollment: "independent"` are ignored on read and
  dropped on the next write; there is no legacy-row support. Re-adding the
  account creates the owned session.
- Harness and environment sources are read-only. Query a usable access token;
  return an enrollment-required error when it expires. Never refresh an external
  credential, including non-rotating Google sessions.
- xAI rotates refresh tokens. Serialize refresh by credential identity; update all
  owned entries holding the previous refresh token. External stores are never
  fan-out targets. Detect known shared sessions rather than rotating one copy.
- Google may omit a replacement refresh token; preserve the previous token.
- Managed writes preserve unknown root metadata, drop `activeLabel`, use atomic
  replacement and mode `0600`. Malformed existing files must not be silently
  overwritten as empty stores.
- There is no active identity or harness switch/sync operation in v2.

## Module boundaries

| Concern | Location |
| --- | --- |
| Entry/config bootstrap | `shuvquota.js`, `lib/env.js` |
| Command parsing/routing | `lib/cli.js` |
| Owned account CRUD/persistence | `lib/credential-store.js` |
| Account operations shared by CLI and TUI | `lib/accounts.js` |
| Explicit reset claims (never called by scans) | `lib/codex-resets.js`, `lib/claude-resets.js` |
| Provider registry/adapters | `lib/providers/` |
| Independent enrollment | `lib/provider-oauth.js`, existing OAuth helpers |
| Read-only discovery / raw provider HTTP | `lib/*-accounts.js`, `lib/*-usage.js`, `lib/*-tokens.js` |
| HTTP 429 brief retry / Retry-After parsing | `lib/rate-limit.js` |
| Last-known usage cache (stale fallback on 429) | `lib/usage-cache.js`, `withLastGoodUsage` in `lib/providers/_util.js` |
| Normalization and public/display projection | `lib/snapshot.js` |
| Parallel discovery/fetch/single-flight | `lib/quota.js` |
| Width/layout/rendering (one-shot cards and list) | `lib/tui/{width,layout,render}.js` |
| Watch shell (cell canvas, sidebar, detail pane) | `lib/tui/{canvas,shell}.js` |
| Watch state / terminal lifecycle and key parsing | `lib/tui/{app,terminal}.js` |
| Watch account panel state (pure) | `lib/tui/manage.js` |

The entry point has no barrel re-exports. Tests import the relevant `lib/` module
directly. Put new tests under `test/`; fixtures contain no real credentials.

## Shared contracts

Provider adapters expose `id`, `name`, `discoverAccounts`, `discoverSources`,
`fetch`, `normalize`, and `login`. Sources are physical and non-deduplicated;
accounts are deduplicated identities. proxx is an internal read-only Codex source,
merged by stable identity; it is not a separate provider. Missing remote identity
never collapses unrelated local records.

`loadSnapshot({ providers, labelFilter, onProgress })` takes provider objects.
Flights are keyed by provider identity/set and normalized label filter. Each
provider has at most four concurrent account fetches. Late subscribers receive
progress; callback failures must not abort the scan.

Snapshot schema is v2. Account status is exactly **`ok`, `error`, or `loading`**.
Low quota is successful data, not another status. Windows use
**`percentRemaining` and `resetsAt`**. Derive severity in presentation code.

A provider fetch result that failed on HTTP 429 carries `rateLimited: true`
(and `retryAt` when known). The shared wrapper (`withLastGoodUsage`) stores a
success only as the allowlisted `cachedSnapshotData` view (normalized windows,
extras, plan; ≥1 window) under `usageCacheKey(provider, identity)`, where the
identity is the verified account id/email or else the credential itself.
`cachedSnapshotData` keeps windows with numeric `percentRemaining`, plus a
narrow explicit allowance for Colab's reserved canonical `compute-units`
absolute-balance window (`percentRemaining`/`percentUsed`/`resetsAt`/`windowSeconds`
all `null` and canonical `<decimal> CU` detail) without broadening other
null-percent windows. A later 429 is answered with that reading (≤24h) as
`{ cached, notice, staleAt, rateLimitError }`; every normalizer renders it via
`normalizeCachedAccount` (status stays `ok`, `staleAt` copied onto the account).
Replay is evaluated against now: a window whose `resetsAt` has passed gets null
percentages and `resetsAt` plus detail "Reset since last reading"; expired
Claude grant extras are dropped and the total recounted; a Codex
`banked-expires` that has passed drops it and `banked-resets`. A success that
could not supply some extras names them in `partialExtras`: a list of ids
(Codex: from its usage summary count, so a count of 0 never gets an expiry),
or a predicate over ids for a family kept whole and only when the fresh
reading has none of it (Claude reset extras, when the usage has no
`cedar_ember` object). The stored reading keeps the previous values for those
ids only, recording each one's observation time in the entry's `carried` map.
A carried value older than 24h is neither carried again nor replayed. Claude
(`showCarriedExtras`) also shows carried extras on the fresh card, recounted
against now like a replay; any `cedar_ember` object, even ineligible or with
no grants, is authoritative and carries nothing. A result of either kind may
carry `knownExtras` (`{ match, extras }`), an authoritative answer about a
family of extras: when the result is not stored itself (a failure, or a
success with no window), the stored reading's members of that family are
replaced by it and lose their carried times, so no replay or later carry
shows values the provider has said are gone. Claude sends one for every reset
status it receives. For quota scans, `claudeLimitResetStatus` in
`lib/claude-limit-resets.js` is the only place that says where the status is
in a usage payload. Other failures never fall back.

A Claude scan makes one usage GET per account
(`?cedar_ember=1&skip_spend=1`, Claude Code User-Agent) for both windows and
held resets. The plain usage GET is tried once, only when that read is refused
as a request (4xx other than 401/403/408/429) or answers 200 without the usage
shape; never after a 429, 401/403, timeout or network error. Only a 200 with
the usage shape ends a run of 429 strikes.

Google Colab (`colab`, `lib/providers/colab.js`) is a read-only provider reading
a regular mode `0600` JSON token file (`COLAB_ACCESS_TOKEN_FILE` path-only env
or `$XDG_CONFIG_HOME/shuvquota/colab-access-token.json`) and, when
`COLAB_ACCESS_TOKEN_FILE` is not explicitly configured (and
`SHUVQUOTA_DISABLE_COLAB_KEYRING !== "1"`), optionally discovering
`google-colab-cli`'s OS keyring token read-only (`secret-tool` on Linux,
`security` on macOS, `shell: false`, failing quietly on error). It never reads
secrets from env/args, never writes managed stores, token files, or keyrings,
never refreshes or mints tokens, and never invokes the `colab` CLI or ADC;
unattended monitoring requires a separate provider of fresh tokens. It queries
fixed `GET /tun/m/ccu-info?authuser=0` (refusing redirects, bounded timeout,
stripping optional `)]}'\n`, validating finite nonnegative `currentBalance`, plus
optional allowlisted `consumptionRateHourly > 0` -> `compute-units-rate` and
`eligibleGpus` -> `eligible-gpus` extras while keeping `windows[0].detail`
canonical `<decimal> CU`) and optionally
`GET https://colaboratory.googleapis.com/v1beta/subscription` for the fixed
`Colab Free` / `Colab Pro` / `Colab Pro+` plan mapping (independent tier
failures never fail balance; never derive plan from balances). Verified APIs do
not expose exact paid expiry (Google's rolling 90-day policy does not imply an
exact date, and `freeCcuQuotaInfo.nextRefillTimestampSec` is not paid expiry),
so `ok` accounts always emit extra `compute-units-expiry`
(`Next expiry: Not reported`). Auth failures (401/403) and expired token
metadata never fall back to stale cache.

Google AI Plan (`lib/providers/google-ai-plan.js`) is a strictly read-only
monthly helper combined into matching `antigravity` accounts by normalized
lowercased email; it is not a standalone provider, CLI command, tab, or
normalizer (never use Antigravity's `3p` Claude/GPT windows for Gemini). It
discovers OAuth credentials from Shuvcode/OpenCode `opencode.db` `credential`
rows with integration `google-ai-plan` and optional bounded `auth.json` entries.
SQLite paths and present `-wal`/`-shm` siblings are validated with `lstatSync`
as regular non-symlink files, then opened with
`new DatabaseSync(path, { readOnly: true, timeout: 1000 })`; `auth.json` uses
`O_NOFOLLOW`. Read-only avoids SQL/data writes to `.db` and `-wal` and avoids
`immutable=1` (which can corrupt reads while an active Shuvcode writer holds
the database), but SQLite WAL readers still coordinate through the `-shm`
shared-memory reader lock and may create/open that sibling, so this is not a
claim of zero filesystem writes to `-shm`. It never
writes/refreshes/mints credentials and retains neither `refresh` nor DPoP keys
(and never exposes `sub` beyond a hashed internal identity/cache key). Locally
expired tokens (JWT `exp` or stored expiry) return the static expired error
before any HTTP request and never use stale cache. It queries fixed
`GET https://generativelanguage.googleapis.com/v1alpha:getUsagePerUserQuota`
with bearer authorization only (no body, project/model parameter, or DPoP),
refuses redirects, enforces a bounded timeout/response (streaming byte cap plus
`Content-Length` pre-check), and falls back to the last good reading only on
HTTP 429. `remainingPercentage` is strictly a finite number in `[0, 100]`
(explicit `0` preserved; missing/null/non-numeric is unavailable). An `ok`
matching Antigravity account gets an `ai-plan-monthly` window (`AI Plan Monthly`,
`percentUsed = 100 − remaining`, `windowSeconds: null`), optional validated
model-share extras (strict lowercase model IDs with canonical `model-...` extra
IDs survive public redaction only for `antigravity` and are dropped on
post-reset cached replay, including `ai-plan-monthly`), and an
`ai-plan-observed-at` (`AI Plan observed`) extra; plan stays null and the
Antigravity windows remain untouched. A Google AI Plan failure (expired,
401/403, unavailable, redirect) keeps Antigravity `ok` and emits one
`ai-plan-status` extra (`Token expired; refresh in Shuvcode`,
`Sign in with Shuvcode`, or `Unavailable`); auth and every other failure never
fall back to stale cache. `antigravity.discoverSources()` includes read-only
`google-ai-plan` harness sources as `provider: "antigravity"`, `writable: false`
when the helper is active. In `createAntigravityProvider(deps)`, injected test
deps (`Object.keys(deps).length > 0`) must never read the host's real
Shuvcode/OpenCode stores unless `deps.googleAiPlan` or `deps.googleAiPlanDeps`
is explicitly supplied; production (`deps = {}`) uses the shared helper.

Public projection is constructive: copy permitted fields, sanitize every display
string, and always mask email. `toPublicSnapshot()` never accepts an email reveal
option; it has no production caller now and is kept as the documented boundary for
future consumers. Local JSON/terminal use `toDisplaySnapshot({…}, { showEmail })`; reveal
only email, not paths, tokens, account IDs, or arbitrary raw fields. Source paths
are exposed only by explicit `sources` output. The local web dashboard is retired;
the web view is the Executor Quota app (quota.shuv.app), fed by `sq --json`, so
keep that output's schema stable.

`renderStatic` and `renderCompact` return arrays of lines. Layout is pure and
bounded by terminal cell width, including CJK/combining/emoji sequences. Test
actual v2 snapshot fixtures across module boundaries; fixture-only unit tests can
hide schema drift. Terminal lifecycle changes require real PTY checks in addition
to fake-stream unit tests: full-width final cells, stale redraw tails, process
exit, raw mode, and paused stdin have all produced bugs during this migration.
Keys are parsed in `terminal.js` (`parseKeys`), not readline: Bun's keypress
decoder holds a lone ESC, so Esc never arrives and the next key becomes Alt+key.
Check modal keys under both `bun` and `node` in a PTY.

## Adding a provider

1. Establish an independent login protocol and ownership policy before adding a
   refresh path. Record source evidence and unverified live assumptions separately.
2. Add the adapter and explicit owned-store mapping; reuse generic token field
   normalization and atomic store operations.
3. Add snapshot normalization without raw payloads or credential provenance.
4. Test discovery, physical source duplicates, managed refresh serialization,
   external-file immutability, public privacy, and renderer integration.
5. Update CLI/provider ordering and user documentation together (and the Executor
   Quota app's provider mapping in `executor-apps/apps/quota` if it changes).

OAuth client secrets stay out of source. Antigravity uses
`ANTIGRAVITY_CLIENT_ID` / `ANTIGRAVITY_CLIENT_SECRET` from the environment. See
`docs/v2-oauth.md` when changing enrollment protocols or client assumptions.

## Style and validation

- Tabs, double quotes, semicolons, trailing newline; use `node:` built-in imports.
- Exported functions have concise JSDoc. Keep pure normalization separate from I/O.
- Optional reads may return empty results; destructive writes reject malformed
  stores. Provider HTTP calls use timeouts and clean up timers in `finally`.
- Restore environment variables and fetch mocks after tests. Avoid live credential
  access in tests and smoke checks; use an isolated home and fixture loaders.
  Under Bun, `os.homedir()` ignores `process.env.HOME` assigned at runtime: set
  `HOME` when launching a smoke harness and assert `homedir()` before importing
  store code, or pass `home` explicitly.
- `bun test`, `bun run preflight`, and `bun run release:pack` are release checks.
  The preflight clean-tree check can fail during work; report that separately from
  code failures. `package.json` must continue publishing `lib/`.
