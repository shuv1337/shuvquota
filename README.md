# shuvquota

A zero-dependency, self-managed quota monitor for **Codex, Claude, Grok,
Google AI Pro / Antigravity, Cursor, OpenCode Go, Google Colab, and Google AI
Plan**. Keep multiple accounts, check their quotas together, or watch them in a
responsive full-screen terminal view.

Requires Node.js 18 or newer. Optional discovery from SQLite-backed harness stores
requires a Node version with `node:sqlite`.

## Install

```sh
npm install -g shuvquota
# or
bun add -g shuvquota
```

`shuvquota` is also installed as `cq` and `sq`.

## Quick start

```sh
cq codex add personal
cq claude add work
cq                         # live full-screen view (default)
cq watch                   # live full-screen view
cq codex work              # one provider/account
cq --compact               # one line per metric
cq --json                  # redacted v2 snapshot
```

`cq quota` or `cq --once` runs once. Cards fill the available terminal width; short
terminals try more, narrower columns, then fall back to one aligned line per
quota window.

`cq` (or `cq watch`) is a full-screen app: provider tabs across the top, an account
sidebar with each account's lowest remaining quota, a detail pane for the
selected account (limits with reset countdowns, then details), and a status
bar. Press `u` for **Up next**, the soonest upcoming resets across all accounts, and `m`
to manage accounts without leaving the app.
Terminals under 72 columns drop the sidebar. Watch mode uses 24-bit colour in the
S2Code Dark theme; set `SHUVQUOTA_THEME=nightowl` (for example in `~/.shuvquota.env`)
for the previous Night Owl palette. `--no-color` or `NO_COLOR` renders the same
layout without colour.

Claude accounts with banked **Limit resets** show the total and groups (New-model,
weekly, Other, etc.) with their expiry dates in the detail pane and `--compact`.
`--json` includes each group's `reset: { type, count, expiresAt }` metadata in
account extras, with optional `startsAt` for future grants; timestamps are ISO
instants, formatted in Pacific time (the renderer's display time zone). Unsupported plans show nothing. Usage and
held resets come from one request per scan. If a reading arrives without a
reset status, the last-known resets (seen within 24 hours, not expired) stay
on the card; a status that lists none removes them. Quota and
watch views are read-only: only the explicit `cq claude reset` command below
claims a Claude reset. See [the data-source notes](docs/claude-limit-resets.md).

### Use a Codex banked reset

```sh
cq codex reset personal
cq codex reset personal --credit-id <credit-id> --request-id <unique-operation-id>
```

This explicit command **spends one banked reset immediately**, without an additional
prompt. It requires an exact, independently enrolled managed account label;
external/harness accounts cannot redeem resets. Omit `--credit-id` to let Codex
choose a credit. `--json` reports `code`, `windowsReset`, and `requestId`.

The request ID is printed to stderr before the request. If a timeout, HTTP error,
or unexpected response leaves the result uncertain, check quota first. Retry only
with **the same `--request-id`, account, and credit selection**; a fresh ID could
spend another reset. There are no automatic retries. Outcomes are `reset`,
`nothing_to_reset`, `no_credit`, and `already_redeemed`; only `reset` reports a
newly applied reset.

The command never refreshes or writes credentials. If its access token has expired,
run `cq codex quota <label>` to use the existing managed refresh flow, or
`cq codex reauth <label>`, before retrying. Watch and quota scans
remain read-only with respect to resets.

This uses the internal ChatGPT `/backend-api/wham/rate-limit-reset-credits/consume`
endpoint, verified against [OpenAI's Codex implementation](https://github.com/openai/codex/blob/336b19ab26e0d4e36b16d8a21d668632cd800207/codex-rs/backend-client/src/client/rate_limit_resets.rs).
It is not a stable public API; integration tests use fixtures, not live redemption.

### Claim a Claude limit reset

```sh
cq claude reset work --dry-run                 # show what would be claimed; sends nothing
cq claude reset work --type weekly
cq claude reset work --retry --grant-id <id> --request-id <id>   # settle an uncertain claim
```

This explicit command **claims one held limit reset immediately**, without an
additional prompt, for an exact, independently enrolled managed Claude label;
external/harness accounts are refused. It first reads the current grants. Without
`--grant-id` it picks the usable grant that expires soonest (preferring Claude's
own "next" grant on a tie), optionally limited by `--type`: `weekly`, `session`
(5-hour), `full`, or `fable` (new-model/Fable resets that give back weekly usage).
`--grant-id` only pins which grant; every check still applies. Ineligible
accounts, cooldowns, and spent, paused, expired, not-yet-started, or
not-usable-now grants are never sent: the command explains why (for example
“usable once you reach a limit it refills” or “can't be used while you're at your
5-hour limit”) and exits 1. If the status read fails (rate limit, server error,
rejected token), nothing is sent and it exits 1. A grant may be usable only at the
limit it clears; Claude then answers `not_limited` and nothing is redeemed.

`--dry-run` does everything except the claim (it reads status and the account
profile) and prints the chosen grant — kind, resets left, expiry in Pacific time,
whether it is usable now and whether it needs the limit — exiting 0 only if a claim
would be sent. `--json` prints `{ provider, dryRun, wouldClaim, grant, blocked }`.
A real run that sends nothing prints
`{ provider, result: "not_sent", grant, blocked }` with `blocked: { code, … }`.
`grant` never includes its ID.

For a real claim, the request ID and grant ID are printed to stderr before the single
POST. There are no automatic retries. Flag values are required: a value flag
followed by another flag (`--request-id --dry-run`) is a usage error.

| Exit | Meaning |
| --- | --- |
| 0 | `reset` (cleared limits, resets left) or `already_used`, without an unconfirmed reason |
| 1 | Nothing redeemed: `not_limited`, `cooldown`, `ineligible`, no qualifying grant, a failed status/profile read before sending, or HTTP 401/403 on the claim |
| 2 | Usage error (missing flag values, malformed IDs, bad flag combinations); nothing is sent |
| 3 | **Uncertain**: result `unavailable` (any reason), an unconfirmed reason (`stamp_indeterminate`, `reset_unconfirmed`), HTTP 429, other HTTP errors or redirects, timeouts, network errors, malformed or unknown responses |

After exit 3, check `cq claude quota <label>`, then run the printed
`cq claude reset <label> --retry --grant-id <id> --request-id <id>`; never generate
a new ID (the request ID is Claude's idempotency key; a fresh one could claim
another reset). `--retry` requires both IDs, cannot be combined with `--dry-run` or
`--type`, and resends exactly the same request regardless of current usability,
since a spent grant is expected after an unconfirmed success. If Claude no longer
lists the grant, it says so and still resends (Claude answers safely, e.g.
`already_used`). If a retry cannot be sent or settled, it exits 3 again.
`--json` reports `{ provider, result, reason, resetsLeft, cleared, weeklyResetsAt,
grant: { kind, expiresAt }, requestId }` (plus `uncertain: true` for exit 3, with
the retry command on stderr) and never includes tokens, emails, or
account/organization IDs. `cleared` lists only limit names Claude Code recognizes.

The command never refreshes or writes credentials. If the access token has expired,
run `cq claude quota <label>` (managed refresh) or `cq claude reauth <label>` first.
The protocol is the one Claude Code uses internally (see
[the data-source notes](docs/claude-limit-resets.md)); it is not a stable public API,
and no live claim was sent during development.

### Watch controls

| Key | Action |
| --- | --- |
| `q`, Ctrl-C | Quit and restore the terminal |
| `m` | Manage accounts (see below) |
| `r` | Refresh now |
| `u` | Show or hide Up next (upcoming resets across all accounts) |
| `e` | Toggle email visibility |
| `?` | Toggle help |
| `1` | All providers |
| `2`–`8` | Codex, Claude, Grok, Antigravity, Cursor, OpenCode Go, Colab |
| `j`/`k`, arrows | Select the next/previous account |
| PgUp/PgDn | Jump several accounts |
| `+`/`-` | Increase/decrease refresh interval by 15 seconds |

Click provider tabs, account rows, the status-bar controls, or account-management
controls; use the mouse wheel to move through accounts. On narrow screens, click
the active provider tab to cycle filters. Hold Shift to select terminal text if
your terminal supports it.

The default interval is 3 minutes (180 seconds); the minimum is 15. `cq tui` and `cq -w` are
watch aliases. Use `--once` to force one-shot output. Redirected input or output
falls back to a static view. A failed scan preserves the last completed view and
shows a stale marker; individual account failures appear on their own cards.

### Managing accounts in watch mode

`m` opens the account panel, scoped to the current provider tab (all providers on
the All or read-only tabs) with the selected account preselected. Inside it:

| Key | Action |
| --- | --- |
| `a` | Add an account: pick the provider with ←/→, type a label, Enter to sign in |
| `r` | Reauthenticate the selected account |
| `n` | Rename the selected account |
| `d` | Remove the selected account (confirm with `y`) |
| `j`/`k`, arrows | Move the selection |
| Esc, `q`, `m` | Close the panel |

Sign-in runs inside the panel. Your browser opens to the provider's login page and
the panel shows the URL too: Ctrl-Y copies it to the clipboard (OSC 52, where the
terminal allows it) and Ctrl-O reopens the browser. When the provider shows a code
(Claude), or over SSH and without a display, paste the code or redirect URL into the
field and press Enter. Esc cancels; a cancelled sign-in never saves a credential.
The panel manages only shuvquota's own stores; Cursor, OpenCode Go, Colab, and
harness sessions stay read-only. Google AI Plan credentials stay read-only and
their monthly quota is combined into matching Antigravity accounts. Every change
triggers a rescan.

When Anthropic rate-limits quota reads, Claude waits at least five minutes (or a
longer `Retry-After`) before another request. The card shows the remaining wait.
Grok quota access can differ between OAuth sessions for the same account. Native
Grok Build sessions in `~/.grok/auth.json` (or `$GROK_HOME/auth.json`) are discovered
read-only. If a managed session gets a Code CLI permission denial, shuvquota can
query another unexpired session with the same verified account ID. It never
refreshes or modifies the native session. The quota card marks that fallback.

## Managed accounts

Every provider supports the same commands:

```sh
cq <provider> add [label]
cq <provider> reauth <label>
cq <provider> rename <old> <new>
cq <provider> remove <label>
cq accounts
cq sources
```

`add` obtains a new OAuth session through provider login. `reauth` replaces the
selected managed credential with a new login. Rename and remove affect only
shuvquota's store.

| Provider | Owned store |
| --- | --- |
| `codex` | `~/.codex-accounts.json` |
| `claude` | `~/.claude-accounts.json` |
| `grok` | `~/.grok-accounts.json` |
| `antigravity` | `~/.antigravity-accounts.json` |

Writes are atomic and use file mode `0600`. Old `activeLabel` metadata is ignored
and removed on the next write. Pre-v2 rows without shuvquota's independent-enrollment
stamp are ignored and dropped on the next write; add those accounts again.

### Credential ownership

Shuvquota refreshes independently enrolled credentials and persists rotated tokens
only in its own stores. It never selects an active identity or writes credentials
into Codex CLI, Claude Code, OpenCode, pi, Hermes, or other harness stores.

External stores and environment credentials are optional read-only quota sources.
Their usable access tokens can be queried; expired external credentials require
independent enrollment with `cq <provider> add`. Shuvquota does not refresh these
external sessions. `cq sources` lists every physical source, including duplicates;
quota views deduplicate account identities and prefer managed labels.

Claude credentials carry no account id, so quota views resolve each usable
Claude session's real account once through Anthropic's OAuth profile endpoint
(cached per credential; expired tokens are never sent). Claude Code's expired
session falls back to its own `oauthAccount` record in `~/.claude.json`.
When Anthropic rate-limits a Claude account, shuvquota waits 5, 10, 20, then
30 minutes between attempts.

For every provider, a rate-limited (HTTP 429) usage request does not blank the
card. Codex, Grok, Antigravity (including its combined Google AI Plan reading), Cursor, OpenCode Go, and Colab make one immediate
second attempt when the server asks to wait at most 5 seconds (`Retry-After`,
or 1 second when it sends none). If the limit persists, the account keeps its
last good reading (up to 24 hours old) marked `▲ Rate limited; showing data from
… ago`, followed by `; retrying in …` for Claude (whose cooldown retries then)
or `; server asks to wait …` for the others when the server says. The account
stays `ok` and carries `staleAt` (when that reading was taken) in `--json`.
A window that has reset since that reading shows `--%` with "Reset since last
reading" (`--% left (Reset since last reading)` in `--compact`;
`percentRemaining`/`percentUsed`/`resetsAt` are `null` in `--json`). Claude
reset grants that have expired since are no longer counted, and a Codex
banked-reset count whose next expiry has passed is no longer shown.
Other failures never fall back. Readings persist across one-shot runs in `~/.local/state/shuvquota/<provider>-usage.json` (or under
`$XDG_STATE_HOME`; mode `0600`). Only the normalized windows, extras, and plan
are stored, keyed by a SHA-256 of the account identity, never a token, email,
or account id; concurrent writers serialize through a sibling `.lock` file.
Set `SHUVQUOTA_USAGE_CACHE_DIR` to use another directory.
Shuvcode's Claude login is read from its credential database
(`~/.local/share/shuvcode/opencode.db`, Node 22.5+ for `node:sqlite`). OpenCode's
`auth.json` is read only until OpenCode keeps credentials in its own database.
Sessions for the same account and organization merge into one card, and a
managed label wins. Sessions whose account cannot be resolved stay separate.

If you have exactly one account for a provider but older sessions lack matching
identity metadata, set `SHUVQUOTA_SINGLE_ACCOUNT_PROVIDERS=claude,antigravity` in
`~/.shuvquota.env` (list only providers where this is true). Quota views select one
session per listed provider, preferring an independently managed session or a
usable access token over expired copies. `cq sources` still lists every source.
Remove a provider from this setting when you add a second account. Claude rarely
needs it now that sessions merge by real account.

`cq accounts` prints labels and ownership status, never credentials.
`cq sources --json` intentionally includes source paths; quota JSON and the web API
do not.

## Provider configuration

Optional environment settings can be loaded from `~/.shuvquota.env`. Existing
process environment values take precedence. Keep this file private.

- **Codex / Claude:** use their provider login flows. Headless login presents a
  URL and the callback/code instructions appropriate to that provider.
- **Grok:** uses xAI OAuth PKCE. The known loopback client uses port `56121`.
- **Antigravity:** configure `ANTIGRAVITY_CLIENT_ID` and
  `ANTIGRAVITY_CLIENT_SECRET` for the installed-app flow. No client secret is
  included in the package. The loopback redirect uses port `36742`.
- **proxx:** optional read-only Codex quota source, configured through
  `PROXX_BASE_URL` and `PROXX_AUTH_TOKEN`. It has no separate namespace or provider
  snapshot. Remote failures retain local results.
- **Grok display plan:** existing `~/.grok-plan-override.json` and `planOverride`
  metadata remain display-only; edit them directly if needed.

OAuth endpoints, source evidence, client assumptions, and unverified live checks
are recorded in [the OAuth validation notes](docs/v2-oauth.md). A successful login
does not guarantee every subscription has access to every provider service.

## Output and privacy

Emails are masked by default. Use `--show-email` to reveal the email field in local
terminal/JSON output. The web API always applies its public projection. ANSI and
control characters from remote display text are sanitized.

```sh
cq --json
cq quota work --compact
cq watch --interval 90
cq --show-email
cq --no-color
```

`NO_COLOR` is also honored. Reset clocks use Pacific Time (`America/Los_Angeles`),
with PST/PDT as appropriate; machine timestamps are ISO 8601.

Completed quota snapshots use `schemaVersion: 2`, a `generatedAt` timestamp, and
an ordered `providers` array. Accounts contain labels, optional email/plan,
`status` (`ok`, `error`, or `loading`), windows, and optional extras. Window fields
are `id`, `label`, `percentRemaining`, `resetsAt`, and optional `detail`.
Quota snapshots do not contain raw provider responses, tokens, or source paths.

## Web dashboard

The local web dashboard and `shuvquota-server` have been retired. The web view
is now [quota.shuv.app](https://quota.shuv.app), the Executor Quota app
(`executor-apps/apps/quota`), fed by a publisher that runs `sq --json`. Keep the
`--json` schema above stable for it.

## Migrating from v1

v2 removes Factory and Synthetic, the standalone proxx namespace,
and harness-switching/synchronization commands (`switch`, `sync`, `set-plan`).
Removed command forms exit 2 with a v1 migration hint.

The v1 command surface remains available through **`npx shuvquota@1 …`**. The local
`v1.1.25-final` tag preserves the pre-migration source.

`--local`, `--native`, `--no-factory`, `--billing-day`, `--oauth`, `--manual`,
`--no-browser`, `--base-url`, and `--token` are removed, as is `--dry-run`
everywhere except `cq claude reset`. Use the unified
ownership policy and environment configuration described above. Pre-v2 rows in
the managed stores are ignored; add those accounts again.

The JSON shape is breaking: consume the v2 `providers[].accounts[].windows[]`
model, not v1's raw provider-keyed responses.

## Development

```sh
bun test
bun run preflight
bun run release:pack
```

Tests use fixture credentials and mocked HTTP calls. `lib/` contains the provider
adapters, owned credential store, snapshot pipeline, CLI, and terminal UI;
tests import modules directly. No runtime dependencies are required.

### Cursor accounts from T3 Code

Cursor API keys are read from a T3 Code (shuv2code) state directory, set with
`SHUVQUOTA_T3_STATE_DIR=/path/to/t3/userdata` in `~/.shuvquota.env`. Both inline
keys and T3's `provider-env-*.bin` secret references are supported. Every Cursor
instance with a key becomes an account under its T3 display name, whether or not
it is enabled in T3; duplicate keys are fetched once, under the enabled instance's
name. Cursor's API-key session carries no email, so each card's email comes from
Cursor's account lookup (once per key per process); it is omitted if that fails. `cq cursor`
shows quota and `cq cursor sources` lists the physical sources. These accounts
are read-only: manage their keys and names in T3 Code, not `cq add` or `reauth`.
They do not use an owned shuvquota credential store.

The adapter exchanges each API key through Cursor's own API-key login endpoint,
then reads the dashboard usage endpoint. It never rotates a harness refresh token,
persists the returned session, or writes T3 configuration. Total usage, Auto, and API
windows use Cursor's reported percentages, with the reported billing-cycle reset.
These endpoints were verified with the installed Cursor CLI's protocol; they are
not a guaranteed public quota API.

Set `SHUVQUOTA_CLAUDE_SOURCE=shuvcode` in `~/.shuvquota.env` to monitor only
Shuvcode's Claude logins plus accounts enrolled with `cq claude add`. New scans
reread its credential database; Shuvcode handles refresh of its own logins.
Shuvcode refreshes only the login it is using, so enroll any other account with
`cq claude add <label>`: shuvquota refreshes that login itself, and an expired
Shuvcode copy with the same account email is hidden. `cq claude sources` still
lists all physical sources. Remove the setting to restore automatic discovery.

`SHUVQUOTA_DISABLED_PROVIDERS=grok` hides a provider from default CLI
scans without deleting its credentials. Explicit commands such as `cq grok`
remain available. Multiple provider IDs may be separated by commas.

Cursor's Total usage is its reported bonus-inclusive percentage, not the remaining
purchased allowance.

### OpenCode Go

OpenCode Go reads API keys from Shuvcode or OpenCode credentials, or from
`OPENCODE_GO_API_KEY`. These sources are read-only; manage keys in their source.
The provider queries OpenCode’s usage endpoint for rolling five-hour, weekly,
and monthly limits. Database discovery requires a runtime with `node:sqlite`
(Node 22.5+); the environment and OpenCode auth file also work on Node 18.
The endpoint reports subscription usage, not credit balance.

### Google Colab

Google Colab is a read-only compute-unit balance source. Configure a regular,
mode `0600` JSON file at `~/.config/shuvquota/colab-access-token.json` (or
`$XDG_CONFIG_HOME/shuvquota/colab-access-token.json`), or point
`COLAB_ACCESS_TOKEN_FILE` (for example in `~/.shuvquota.env`) at another path.
`COLAB_ACCESS_TOKEN_FILE` accepts only a file path; access tokens are never read
from environment variables or CLI arguments.

Single-account format:

```json
{
  "accessToken": "<google-oauth-access-token>",
  "label": "personal",
  "email": "user@example.com",
  "expiresAt": "2026-12-25T00:00:00Z"
}
```

Multi-account files may wrap entries in `{ "accounts": [ ... ] }`. `accessToken`
(or `access_token`) is required; `label`, `email`, and `expiresAt` (`expires_at`,
`expires`, or `expiry` as ISO 8601 or epoch seconds/ms) are optional.

Shuvquota queries `GET https://colab.research.google.com/tun/m/ccu-info?authuser=0`
for `currentBalance` and reports a single `compute-units` window with canonical
`<decimal> CU` detail (`percentRemaining`, `percentUsed`, `resetsAt`, and
`windowSeconds` are all `null`). It optionally queries
`GET https://colaboratory.googleapis.com/v1beta/subscription` with the same
access token to map `SUBSCRIPTION_TIER_FREE`, `SUBSCRIPTION_TIER_PRO`, and
`SUBSCRIPTION_TIER_PRO_PLUS` to `Colab Free`, `Colab Pro`, and `Colab Pro+`;
tier failures never fail the balance, and plan is never derived from balances.

Verified Colab endpoints do not expose an exact paid compute-unit expiry date
(Google's rolling 90-day policy does not imply an exact per-account expiry date,
and `freeCcuQuotaInfo.nextRefillTimestampSec` is not paid expiry), so shuvquota
always displays `Next expiry: Not reported`.

Shuvquota never writes or modifies the token file or keyring, does not mint or
refresh tokens, and does not invoke ADC or the `colab` CLI. When
`COLAB_ACCESS_TOKEN_FILE` is not explicitly set (and
`SHUVQUOTA_DISABLE_COLAB_KEYRING !== "1"`), it also checks `google-colab-cli`'s
OS keyring entry read-only (`secret-tool` on Linux, `security` on macOS).
Unattended monitoring requires a separate external process or provider that
periodically refreshes the keyring or writes a fresh mode `0600` token file.
`cq colab sources` lists the configured paths/keyring source; quota JSON and
terminal views never emit paths or tokens.

### Google AI Plan (combined into Antigravity)

Google AI Plan is a strictly read-only monthly quota source combined into the
matching Antigravity account (same normalized lowercased email) rather than a
standalone provider or tab. It discovers an eligible OAuth credential only from
local Shuvcode / OpenCode stores (`~/.local/share/shuvcode/opencode.db`,
`~/.local/share/opencode/opencode.db` rows with integration `google-ai-plan`, and
optional `auth.json` entries). It never refreshes or mints tokens, never writes
those stores, and never keeps `refresh` or DPoP keys. If the saved access token
is locally expired, no request is sent and the Antigravity card stays `ok` with
an `AI Plan Monthly: Token expired; refresh in Shuvcode` extra.

It queries `GET https://generativelanguage.googleapis.com/v1alpha:getUsagePerUserQuota`
with the bearer token and no body, project/model parameter, or DPoP header.
`remainingPercentage` is strictly validated in `[0, 100]` (explicit `0` is
preserved; missing, null, or non-numeric values are unavailable, never zero).
A matching `ok` Antigravity card gains an `ai-plan-monthly` window labeled
`AI Plan Monthly` (`percentUsed = 100 − remaining`, `windowSeconds: null`),
optional model-share extras from `modelUsages[]`, and an `ai-plan-observed-at`
extra while keeping Antigravity's own Gemini and Claude/GPT windows. Plan is not
fabricated. A Google AI Plan failure (expired token, 401/403, redirect,
unavailable) never fails Antigravity; it adds one `ai-plan-status` extra
(`Token expired; refresh in Shuvcode`, `Sign in with Shuvcode`, or
`Unavailable`). `cq antigravity sources` also lists read-only
`google-ai-plan` harness locations; quota JSON and terminal views never emit
paths, tokens, or the internal `sub` claim.

Model-share extras on `antigravity` survive public/display redaction only after
strict model-ID validation (hex/opaque/token-like IDs are dropped), and stale
`model-*` extras are dropped on 429 replay after `resetTime` passes. There is no
standalone `cq google-ai-plan` command or shortcut.
