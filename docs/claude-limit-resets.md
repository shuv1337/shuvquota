# Claude limit resets: source evidence and the claim command

## Source

Verified against Claude Code **2.1.319** and a live OAuth account on
**November 9, 2026 (PST)**.

- Ordinary `GET https://api.anthropic.com/api/oauth/usage` returned
  `cedar_ember: null`. The weekly limits alone do not expose held resets.
- Claude Code's installed bundle has a distinct status read:
  `GET /api/oauth/usage?cedar_ember=1&skip_spend=1`.
  Its `ne` path selector calls this the `cedar_ember` read;
  `re` uses `jt.get`; `m6n` reads `response.cedar_ember`.
- The usage HTTP client supplies the User-Agent
  `claude-cli/2.1.319 (external, cli)`. Without it (including with the
  unrelated `claude-code/2.1.319` profile-client User-Agent), the server
  returned HTTP 200 with `eligible: false`, `ineligible_reason: "surface"`.
- The same existing OAuth access token, with that usage-client User-Agent,
  returned HTTP 200 and four grants. shuvquota appends its own name to the
  compatibility User-Agent; the live CLI check confirmed that also works.
  This version string is a protocol compatibility hint, not a dependency on
  a locally installed Claude executable. The identity string lives in
  `lib/constants.js`; a lazy, process-cached `claude --version` probe uses
  `node:child_process.execFile` without a shell, with a 1.5-second timeout.
  Missing, malformed, older, or timed-out versions fall back to **2.1.319**;
  newer installed versions raise the User-Agent version. Failures are cached too.
  A blank reset section may mean the **User-Agent is out of date**, not that
  the account has no grants.
- `claude --help` exposes no non-interactive quota/status command. `--print`
  runs a model prompt, so it was not used for discovery.
- Re-checked read-only on **December 12, 2026 (PST)** with the Claude Code
  User-Agent: `GET /api/oauth/usage?cedar_ember=1&skip_spend=1` returns the
  full usage shape (`five_hour`, `seven_day` with `utilization` and
  `resets_at`, `seven_day_opus` / `sonnet` / `oauth_apps` / `cowork` /
  `omelette`, `limits[]`, `extra_usage`) together with `cedar_ember`; only
  `spend` is null. shuvquota does not read `spend`, so this one request
  serves a whole quota scan.

The GET uses the existing OAuth bearer, `anthropic-version: 2023-06-01`, and
`anthropic-beta: oauth-2025-04-20`. No browser cookies or new credentials are needed.

## Fields and safety

`cedar_ember.eligible` gates the optional display. Each element of
`cedar_ember.grants` has:

- `resets_left`: remaining count (not the original `resets_total`).
- `ends_at`: expiry; `starts_at`: beginning of availability.
- `gives_back_weekly`: groups as “New-model resets”, even when `type` is `full`.
  “Fable” is used only if the API explicitly names it in `type` or `label`;
  arbitrary API labels are never copied into output.
- `type`: otherwise `session`, `weekly`, or `full`; older grants can be
  classified from `clears` (`five_hour` versus weekly limits). Unclassifiable
  grants with remaining resets go into “Other”, preserving the held total.
- `paused`: paused grants are not counted as available.

Spent, expired, or malformed grants are omitted. Future grants count toward the
held total and show “from <date>”; groups preserve distinct availability dates. A held reset may have
`usable_now: false` because it requires hitting a limit; that does **not** mean
it has been spent. Missing expiry remains unknown rather than inventing a date.
Groups preserve distinct expiry dates even when their types match.

**Read-only proof:** the installed client separates this GET status read from
its redemption function (below). Quota scans and watch only ever GET. No
external credential was refreshed or written.

## Claim protocol (`cq claude reset`)

Extracted from Claude Code **2.1.337**'s embedded source, where the program is
called `cedar_ember`. **No claim was sent live during development**; every test
uses an injected fetch, and any smoke check used an isolated `HOME` with a fetch
guard that throws on non-GET.

- Status: the GET above. Each grant has `id` (`/^[a-z0-9_-]{1,40}$/`), `label`,
  `resets_total`, `resets_left`, `starts_at`, `ends_at`, `clears`, `paused`,
  `usable_now`, `use_requires_limit` (default true), `percent_used`, `blocking`,
  `type` (`session`/`weekly`/`full`), `gives_back_weekly`, and
  `unavailable_reason`. The block also has `eligible`, `ineligible_reason`,
  `at_limit`, `exhausted`, `next_grant_id`, `weekly_resets_at`, `cooldown_until`.
- Organization: `organization.uuid` from `GET /api/oauth/profile`
  (`fetchClaudeOrganizationUuid` in `lib/claude-profile.js`). It is only a path
  component and is never printed.
- Claim: `POST /api/organizations/{organizationUuid}/reset_rate_limits` with
  `{ program: "cedar_ember", grant_id, request_id }`, the same OAuth bearer,
  `anthropic-version`, `anthropic-beta`, compatibility User-Agent, and
  `Content-Type: application/json`. `request_id` (`/^[A-Za-z0-9_-]{1,64}$/`) is
  the idempotency key: Claude Code makes a fresh random ID per claim and reuses
  it when retrying an unsettled claim of the same grant. Timeout: 25 seconds.
- Response: `{ result, reason, resets_left, cleared, weekly_resets_at }`, with
  `result` one of `reset`, `already_used`, `not_limited`, `cooldown`,
  `ineligible`, `unavailable`. `reason` is checked against a fixed allowlist
  (`config_off`, `tier`, `seat`, `mobile`, `surface`, `cli_version`, `no_grant`,
  `tenure`, `other_experiment`, `unavailable`, `unknown`, `paused`, `expired`,
  `unknown_grant`, `not_next_grant`, `grant_id_required`, `not_limited`,
  `already_used`, `cooldown`, `stamp_indeterminate`, `reset_unconfirmed`,
  `needs_limit`); anything else is shown as `unknown`. `cleared` keeps only the
  limit names Claude Code recognizes (`five_hour`, `seven_day`,
  `seven_day_overage_included`, `seven_day_opus`, `seven_day_sonnet`,
  `seven_day_cowork`, `seven_day_omelette`, `seven_day_oauth_apps`), shown with
  readable names. Raw bodies are never echoed.
- A grant's `unavailable_reason` is checked against Claude Code's own list and
  worded as it words them: `cooldown`, `blocked_five_hour` / `blocked_seven_day` /
  `blocked_opus` / `blocked_sonnet` (“can't be used while you're at your … limit”),
  `blocked_other` (“… another limit it doesn't refill”), `cannot_clear`
  (“doesn't refill the limit you've reached”), `needs_limit` (“usable once you
  reach a limit it refills”), and `unavailable`. Others show as unknown.

**Early use caveat:** Claude Code offers a claim “anytime” for a grant with
`usable_now: true` whose `ends_at` is in the future. When `use_requires_limit` is
true the grant is typically usable only once you are at the limit it clears;
otherwise the server answers `not_limited` (nothing redeemed). A grant with
`usable_now: false` and `use_requires_limit` is reported as “usable once you reach
a limit it refills” and is never sent. The server may also insist on its
`next_grant_id` (`not_next_grant`).

**Unsettled results:** Claude Code treats `result: "unavailable"` as unsettled (it
keeps the request ID and applies `cleared`), and `stamp_indeterminate` /
`reset_unconfirmed` mean unconfirmed, even alongside `reset` or `already_used`. shuvquota reports these, HTTP 429 on the
claim, other HTTP errors, refused redirects (the POST uses `redirect: "error"`),
timeouts and malformed responses as **uncertain** (exit 3) and prints the
`--retry --grant-id <id> --request-id <id>` command. `--retry` resends exactly
that request, skipping usability checks (a spent grant is expected after an
unconfirmed success), and still sends if the grant is no longer listed.

Outcome handling (`lib/claude-resets.js`): `reset`/`already_used` exit 0;
`not_limited`/`cooldown`/`ineligible` exit 1 (nothing redeemed); status/profile
failures exit 1 before anything is sent (3 under `--retry`, because the earlier
attempt stays unresolved); 401/403 on the claim exit 1 (3 under `--retry`); usage
errors exit 2. There is exactly one POST per invocation, and none without passing
every local check unless `--retry` is given.

## Implementation

- `lib/claude-usage.js`: `fetchClaudeUsageWithResets` makes **one GET per scan**,
  the status read above, and uses its body for both the limits and
  `cedar_ember`. It goes through `fetchClaudeOAuthUsage`, so it has the usage
  timeout (15 seconds), the per-token 429 cooldown (5, 10, 20, then 30 minutes,
  or longer if Retry-After asks) and the same error results. Earlier versions
  made a second, optional GET for the grants; when it was rate limited the scan
  succeeded without them and the resets vanished from the card and from the
  stored last-known reading (issue #12).
- Fallback: the plain `GET /api/oauth/usage` is tried once, and only when the
  combined read is refused as a request (a 4xx other than 401, 403, 408 or 429)
  or answers 200 without the usage shape (no `five_hour` / `seven_day*` /
  `limits` field). A 429, 401/403, timeout, network error or unreadable body is
  the scan's result; nothing is retried. Only a 200 with the usage shape ends a
  run of 429s, so a 200 without limits followed by a rate-limited fallback
  still backs off 5, 10, 20, then 30 minutes.
- A reset status the combined read returned is never lost in the fallback: it
  is put into the plain reading, or reported beside a plain read that failed.
  For scans, `claudeLimitResetStatus` in `lib/claude-limit-resets.js` is the
  one place that says where the status is in a usage payload (top level, or
  inside a `usage` / `quotas` / `quota` wrapper); detection, the fallback and
  normalization all use it. The claim command's own status read is unchanged.
- A successful reading with no `cedar_ember` object (the plain fallback, or a
  null block) says nothing about held resets. The Claude adapter marks the
  reset extras as partial (`partialExtras` in `lib/providers/_util.js`), so the
  last-known groups stay on the card and in the stored reading, with their own
  observation time: they are dropped once that is more than 24 hours old, and
  groups whose expiry has passed are no longer counted. Any `cedar_ember`
  object is authoritative, including `eligible: false` or no grants: nothing is
  carried, so redeemed or expired resets disappear. That holds even when the
  response cannot become the stored reading (the status came without limits and
  the fallback failed, or every window was null): the stored reading's reset
  extras are replaced by what the status says (`knownExtras`), so neither a
  rate-limited replay nor a later reading without a status brings them back.
- `fetchClaudeLimitResets` (the standalone status read with a five-second
  timeout and a 15-minute in-memory cache keyed by a SHA-256 token hash) is no
  longer called by scans.
- `lib/claude-limit-resets.js`: pure grouping and constructive projection;
  provider grant identifiers, labels, and telemetry never reach output.
- Snapshot extras contain a total and one entry per type/expiry group. Group
  entries include `reset: { type, count, expiresAt }` in both local and public
  JSON, alongside the existing `id`, `label`, and `value` fields. `expiresAt`
  is an ISO instant or null. Future grants also carry an optional ISO `startsAt`.
  Existing extras are unchanged.
- Display helpers format expiry at presentation time, honoring the terminal
  renderer's time zone (Pacific by default). Compact output includes year,
  clock, and zone; the TUI uses short dates to fit the detail pane.
- Credential ownership and refresh policy are unchanged. Both the v2 provider
  and the legacy read-only account helper use the single combined read.
- `lib/claude-resets.js`: the explicit claim command. Selection is pure
  (`selectClaudeGrant`, reusing `classifyClaudeGrant`); malformed grant dates
  count as not usable (unknown), never as expired; only exact independently
  enrolled managed labels with an unexpired access token are accepted, and the
  command never refreshes.

## Validation

The fixture in `test/fixtures/claude-limit-resets.json` records the observed
response shape and quota fields, with synthetic grant IDs/labels and telemetry
removed. It contains no tokens or account identifiers.

Tests cover the single GET per scan (bearer, User-Agent, no second request after
429/401/403/5xx/timeout/network errors), the one-time plain fallback, keeping and
dropping last-known resets, type/expiry grouping, malformed/spent/paused
and future grants, privacy projection, JSON, compact/static/watch rendering,
time zones, and the real provider pipeline with isolated fixture credentials.

The results below were recorded on November 9, 2026, when the display was
first added. They are kept as a record, not as current numbers: the suite has
grown since, and the `web/` directory was later retired with the local dashboard.

- Full `bun test`: **765 passed, 0 failed**.
- `bun run release:pack`: passed; `lib/` and `web/` were packaged.
- `git diff --check`: passed.
- `bun run preflight`: passed on the clean committed tree. Before committing,
  only the expected uncommitted-work check failed; metadata/files passed.

Live worktree CLI output from the same day (`claude work --compact --no-color`, GET-only guard):

```text
Claude · work
  Weekly: 92% left, resets 09:59 Sun
  Fable weekly: 98% left, resets 09:59 Sun
  Limit resets: 4
  New-model resets: 3 · expire Mar 8, 2027, 23:59 PST
  Weekly reset: 1 · expires Dec 15, 2026, 20:59 PST
```

The current account usage differs from the earlier screenshot; the banked
counts and expiries match it. No reset was consumed.
