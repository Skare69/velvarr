# Code-scanning alert triage — runbook

Status: refreshed 2026-12-18 at commit `4fff4b9`. Supersedes the 2026-12-15
VELV-368 hand-off report. Goal: zero open high code-scanning alerts before the
next release review. Every fix or dismissal carries a written reason.

The steps below need repo-admin `gh` access. The worker has no GitHub token:
the alerts API returns `401` unauthenticated, and the security UI needs a
session.

## What changed since 2026-12-15

The code side of the confirmed alert classes has landed on `main`:

- `ac3a13d` compares the parsed release URL against the full origin and the
  path prefix (`src/server/update.ts`). `tests/update.test.ts` pins dot-segment
  and non-string `html_url` payloads.
- `5502ced` turns `hashToken` into HMAC-SHA256 keyed with `VELVARR_SECRET_KEY`
  (`src/server/storage.ts:1108`), with tests in `tests/storage.test.ts`.
- The VELV-366 fixes landed: `referrerIsSameOrigin`
  (`src/lib/contracts.ts:78`) replaced the raw referrer prefix check at
  `src/components/performer.tsx:1594`, and `imgSrc` guards artwork URLs
  (`src/components/shared.tsx:1028`).

CodeQL runs on every push to `main` and closes fixed alerts on the next
analysis. The "27 open (26 high, 1 medium)" figure in older reports is stale.
List the current open set first; some alerts may already show as Fixed.

## Step 1 — list the open alerts

```sh
gh api 'repos/Skare69/velvarr/code-scanning/alerts?state=open&per_page=100' \
  --jq '.[] | "\(.number) \(.rule.id) \(.rule.security_severity_level) \(.most_recent_instance.location.path // "?"):\(.most_recent_instance.location.start_line // 0)"'
```

## Step 2 — match each open alert to a site

| Rule | Site at `4fff4b9` | Action |
|---|---|---|
| `js/insufficient-password-hash` | `src/server/security.ts:221-229` | dismiss, reason R1 |
| `js/insufficient-password-hash` | `src/server/storage.ts:1108` | dismiss, reason R2 |
| `js/insufficient-password-hash` | `src/app/api/[...path]/admission.ts:64-67` | dismiss, reason R3 |
| `js/incomplete-url-substring-sanitization` | `src/server/update.ts` | expect Fixed; if open, dismiss, reason R4 |
| `js/incomplete-url-substring-sanitization` | `src/components/performer.tsx` | expect Fixed; do not dismiss a live finding |
| `js/incomplete-url-substring-sanitization` | `src/components/shared.tsx` | expect Fixed; do not dismiss a live finding |
| `js/file-system-race` | `src/server/storage.ts:598` | dismiss, reason R5 |
| `js/file-system-race` | `src/server/artwork-store.ts:102` | dismiss, reason R6 |
| `js/file-system-race` | `src/server/artwork-store.ts:158` | dismiss, reason R6a |
| `js/file-system-race` | `tests/artwork-store-races.test.ts` | dismiss with reason `used_in_tests` |
| `js/request-forgery` | `src/server/http.ts:424` (`:481` fetch) | dismiss, reason R7 |
| `js/request-forgery` | `src/server/notify.ts:60`, `:91` | dismiss, reason R8 |
| `js/request-forgery` | `src/server/prose-chat.ts:373`, `:535`, `:621` | dismiss, reason R9 |
| `js/request-forgery` | `src/server/tpdb-merge.ts:176` | dismiss, reason R10 |
| `js/request-forgery` | `src/server/judgment.ts:176` | dismiss, reason R11 |

Match by the alert's file and line, not by the alert number. Which sites hold
open alerts is only known from the listing. If an open alert names no site in
this table, fix or dismiss it in the same pass with its own written reason.

## Step 3 — dismiss the false positives

In the UI: open the alert, use "Dismiss alert", pick `false positive`
(`used_in_tests` for the test fixture row), and paste the reason text as the
comment. With the API:

```sh
gh api -X PATCH repos/Skare69/velvarr/code-scanning/alerts/ALERT_NUMBER \
  -f state=dismissed \
  -f reason=false_positive \
  -F comment='PASTE THE MATCHING R TEXT HERE'
```

Reason texts:

- **R1 — `src/server/security.ts:221-229` `verifySetupSecret`:** False
  positive: hashes the operator-provided setup secret (`VELVARR_SETUP_SECRET`,
  length 32 or more, enforced before the compare) with SHA-256 only to run
  `timingSafeEqual`. Velvarr stores no user passwords; sign-in authenticates
  credentials against Jellyfin.
- **R2 — `src/server/storage.ts:1108` `hashToken`:** False positive: an
  HMAC-SHA256 keyed with `VELVARR_SECRET_KEY` hashes session tokens for
  lookup. The token is 256 bits of `crypto.randomBytes` output minted at
  issuance, never a password. Rotating the key invalidates every session.
- **R3 — `src/app/api/[...path]/admission.ts:64-67` `sessionCacheKey`:** False
  positive: SHA-256 builds an in-memory Map cache key from the Jellyfin base
  URL and the bearer access token, so tokens never sit as plain map keys. A
  cache index, not password storage.
- **R4 — `src/server/update.ts`:** False positive at the time of the flag; the
  site now compares the parsed URL origin and path
  (`ac3a13d`), so a lookalike host or a dot-segment payload fails the check.
- **R5 — `src/server/storage.ts:598` `restrictDatabaseFiles`:** False
  positive: the function only tightens SQLite file modes to `0o600`. The data
  directory is created `0o700`; the worst case of the checked window is a
  skipped chmod on a file replaced inside an owner-only directory. No
  privilege boundary is crossed.
- **R6 — `src/server/artwork-store.ts:102` `withFreshFile`:** False positive:
  reads and freshness-checks go through one open file descriptor (`openSync`
  then `fstatSync`), so the path cannot change between check and use. Only the
  sweep removes files; a lost race returns a cache miss, never a wrong read.
- **R6a — `src/server/artwork-store.ts:158` `writeFileAtomic`:** False
  positive: writes go to a fresh UUID temp file and rename into place, so a
  crash leaves at most an unlinked temp file under a `0o700` directory.
- **R7 — `src/server/http.ts:424` `send`:** False positive: the fetch target
  is `validateBaseUrl(baseUrl) + validatePath(path)`. Base URLs come from
  operator-only integration settings; `validateBaseUrl` restricts plain HTTP
  to loopback or trusted private addresses behind `VELVARR_ALLOW_HTTP=1`;
  `validatePath` requires a leading `/`, caps the length, and rejects control
  characters; redirects are refused (`redirect: "error"`). Anonymous users
  cannot set the host.
- **R8 — `src/server/notify.ts:60`, `:91`:** False positive: the webhook URL
  is an operator-configured Discord webhook, accepted only when it matches a
  strict regex pinning `https://discord.com` or `discordapp.com` with the
  `/api/webhooks/<id>/<token>` path and no dot segments
  (`src/lib/discord-settings.ts`); sends use `redirect: "error"`.
- **R9 — `src/server/prose-chat.ts:373`, `:535`, `:621`:** False positive: the
  chat server URL is operator configuration; the model probes pin the hostname
  against the configured or Anthropic host before fetching; calls set
  `redirect: "error"` and a timeout signal.
- **R10 — `src/server/tpdb-merge.ts:176`:** False positive: the host is the
  operator-configured TPDB site URL through `validateBaseUrl`; the path is a
  fixed `/movies/<id>/merge` template; redirects are handled manually, never
  followed.
- **R11 — `src/server/judgment.ts:176`:** False positive: the SDK fetch
  targets the operator-configured chat endpoint; the local-Ollama override
  only strips the `authorization` header and adds `redirect: "error"`.

Other sha256 sites in `src` hash image bytes, URL strings, and sorted id lists
(ETags, content addressing, cache keys); no alert names them. Do not dismiss a
site before the listing names it.

## Step 4 — re-run and verify

Dismissals take effect at once. Fix closures need a CodeQL run: they fire on
every push to `main` and on the weekly Monday schedule, so a merged fix closes
its alert without a manual re-run. Then confirm:

```sh
gh api 'repos/Skare69/velvarr/code-scanning/alerts?state=open' \
  --jq '.[] | .rule.id + " " + (.most_recent_instance.location.path // "?")'
```

The release review requires zero open high alerts at this point. Reopen any
dismissal whose alert location does not match the reason's site, and leave
`.github/workflows/codeql.yml` untouched (2026-12-15 decision: `tests/**`
stays scanned).

## The medium alert

The rule is only known from the listing. Checks against plausible medium
classes come up clean: no `dangerouslySetInnerHTML` or `.innerHTML` in `src`,
no `console.*` call interpolates a token or key, and the prose text regexes
are linear. Open the alert, match it to a row above if it shares that site,
otherwise fix or dismiss it with its own written reason.

## Verified vs inferred

Verified at `4fff4b9`: the landed fixes and their tests, every quoted site's
current code, the `401` on the unauthenticated alerts API, the session-gated
security UI, and the clean `codeql.yml`. Inferred: which sites hold open
alerts today, the alert-to-number mapping, and the medium alert's rule.
