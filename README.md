# shuvquota

A zero-dependency, self-managed quota monitor for **Codex, Claude, Grok, and
Google AI Pro / Antigravity**. Keep multiple accounts, check their quotas together,
or watch them in a responsive full-screen terminal view.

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
instants, formatted in Pacific time (the renderer's display time zone). Unsupported plans or failed optional reads show nothing. This is
read-only: shuvquota never applies, claims, or redeems a Claude reset. See
[the data-source notes](docs/claude-limit-resets.md).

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
`cq codex reauth <label>`, before retrying. Watch, quota scans, and the web dashboard
remain read-only with respect to resets.

This uses the internal ChatGPT `/backend-api/wham/rate-limit-reset-credits/consume`
endpoint, verified against [OpenAI's Codex implementation](https://github.com/openai/codex/blob/336b19ab26e0d4e36b16d8a21d668632cd800207/codex-rs/backend-client/src/client/rate_limit_resets.rs).
It is not a stable public API; integration tests use fixtures, not live redemption.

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
| `2`–`7` | Codex, Claude, Grok, Antigravity, Cursor, OpenCode Go |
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
the All or Cursor tab) with the selected account preselected. Inside it:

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
The panel manages only shuvquota's own stores; Cursor and harness sessions stay
read-only. Every change triggers a rescan.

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
card. Codex, Grok, Antigravity, Cursor, and OpenCode Go make one immediate
second attempt when the server asks to wait at most 5 seconds (`Retry-After`,
or 1 second when it sends none). If the limit persists, the account keeps its
last good reading (up to 24 hours old) marked `▲ Rate limited; showing data from
… ago`, followed by `; retrying in …` for Claude (whose cooldown retries then)
or `; server asks to wait …` for the others when the server says. The account
stays `ok` and carries `staleAt` (when that reading was taken) in `--json` and
the dashboard. Other failures never fall back. Readings persist across one-shot
runs in `~/.local/state/shuvquota/<provider>-usage.json` (or under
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

## Web dashboard / PWA

```sh
shuvquota-server
# development
bun run app
```

The dashboard defaults to `http://127.0.0.1:4789`. It uses the same in-process
quota loader as the CLI, with a public-data projection, a short cache, and
single-flight requests. The host allowlist, security headers, and static-file
path restrictions remain enabled. `/api/health` and `/api/quota` use schema v2.

Account emails are masked (`j***@example.com`) by default. If the dashboard is
only reachable by you, set `SHUVQUOTA_DASHBOARD_FULL_EMAILS=1` to send full
addresses instead; nothing else in the projection changes. Cursor seats get
their email from the account behind each API key, looked up once per server run.

The dashboard uses the S2Code Dark palette. Open it once with `?theme=classic` for
the previous palette (remembered in that browser); `?theme=s2-dark` switches back.

### Quota history

The server keeps a small on-disk history so the dashboard can draw trends that
survive a reload. `GET /api/history` (HEAD works too) returns:

```json
{
  "schemaVersion": 1,
  "generatedAt": "2026-03-10T12:00:00.000Z",
  "retentionMs": 691200000,
  "sampleIntervalMs": 900000,
  "samples": [
    { "at": "2026-03-10T11:45:00.000Z", "accounts": { "codex/main": { "5h": 80, "weekly": 61.5 } } }
  ]
}
```

`samples` are oldest first. Account keys are `<provider id>/<account label>`;
values are `percentRemaining` per window id, rounded to one decimal. Only
those fields are stored: no email, plan, error text, extras, or paths. Accounts
that are not `ok`, or that are showing stale data with an `error`, are skipped.

- **Sampling only happens while the dashboard is being viewed.** A sample is a
  side effect of a successful `/api/quota` response; there is no background timer,
  because provider usage endpoints rate-limit. History therefore has gaps while
  the dashboard is closed.
- **At most one sample every 15 minutes**, judged by the snapshot's `generatedAt`.
- **Samples are kept for 8 days.** Expired samples are dropped on load and as new
  ones arrive; the file is rewritten atomically once 96 expired or malformed lines
  have accumulated, so it stays bounded.
- **Storage** is JSON Lines at `$XDG_STATE_HOME/shuvquota/history.jsonl`, falling
  back to `~/.local/state/shuvquota/history.jsonl` (directory `0700`, file `0600`).
  Set `SHUVQUOTA_HISTORY_FILE` to use another path.
- History is best-effort. An unreadable, unwritable, or corrupt history file never
  affects quota responses, and malformed lines are skipped. Delete the file to reset.

Without a history store (any server created without the `history` option) nothing
is recorded and `/api/history` returns `samples: []`.

## Migrating from v1

v2 removes Factory and Synthetic, the standalone proxx namespace,
and harness-switching/synchronization commands (`switch`, `sync`, `set-plan`).
Removed command forms exit 2 with a v1 migration hint.

The v1 command surface remains available through **`npx shuvquota@1 …`**. The local
`v1.1.25-final` tag preserves the pre-migration source.

`--local`, `--native`, `--no-factory`, `--billing-day`, `--oauth`, `--manual`,
`--dry-run`, `--no-browser`, `--base-url`, and `--token` are removed. Use the unified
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
adapters, owned credential store, snapshot pipeline, CLI, server, and terminal UI;
tests import modules directly. No runtime dependencies are required.

### Cursor accounts from T3 Code

Cursor API keys are read from a T3 Code (shuv2code) state directory, set with
`SHUVQUOTA_T3_STATE_DIR=/path/to/t3/userdata` in `~/.shuvquota.env`. Both inline
keys and T3's `provider-env-*.bin` secret references are supported. Every Cursor
instance with a key becomes an account under its T3 display name, whether or not
it is enabled in T3; duplicate keys are fetched once, under the enabled instance's
name. Cursor's API-key session carries no email, so these cards show none. `cq cursor`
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
lists all physical sources. Remove the setting to restore automatic discovery;
restart the dashboard service after changing it.

`SHUVQUOTA_DISABLED_PROVIDERS=grok` hides a provider from default CLI/dashboard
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
