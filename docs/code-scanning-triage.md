# Code-scanning alert triage — runbook

Status: 2026-12-18. The authoritative open-alert listing (27 alerts: 26 high,
1 medium, numbers 60-87) came from repo-admin `gh` on the host. Code state:
`main` plus the artwork-gate fix on this branch (`c1250459`). This file
replaces its first draft and the inferred 2026-12-15 mapping (VELV-368): most
inferred sites were never flagged. Alert 77 resolved the same day from the
alert body: dismiss as false positive.

Goal: zero open high code-scanning alerts before the next release review. The
steps need repo-admin `gh` access; the worker gets `401` unauthenticated.

## What the listing actually flags

| Rule | Severity | Count | Where |
|---|---|---|---|
| `js/file-system-race` | high | 18 | 14 test fixtures, 2 artwork-store cache reads, 2 dev scripts |
| `js/incomplete-url-substring-sanitization` | high | 4 | 1 src gate (fixed, alert 62), 3 test fixtures |
| `js/insufficient-password-hash` | high | 2 | the shared `credentialTag` helper |
| `js/remote-property-injection` | high | 1 | `src/components/shared.tsx:1208` — false positive (D9) |
| `js/insecure-temporary-file` | high | 1 | `scripts/mutation-delta.mjs` |
| `js/stack-trace-exposure` | medium | 1 | `tests/fixture.ts` |

The 2026-12-15 inferred sites (the sha256 trio in `security.ts`,
`storage.ts`, `admission.ts`; `update.ts`; `http.ts` `send`; the notify
webhook; prose-chat; tpdb-merge) are not in the listing: the landed fixes
closed those classes, or CodeQL never flagged them.

## Fixed by code

Alert 62 — `src/server/provider-rows.ts` `isProviderImageUrl`. The stashdb
`/images/` path pin accepted percent-encoded segments. WHATWG parsing folds
literal dot segments, but `%2e`/`%2f` survive parsing and decode on the
upstream host, so `/images/%2e%2e/…` walked out of `/images/` server-side
while the prefix check passed. The gate now refuses any percent-encoded
stashdb pathname; a real artwork URL carries none. Red run recorded before
the fix (the new asserts failed at `tests/providers.test.ts:2636`). The
alert auto-closes as Fixed on the first CodeQL run after this merges.

Alerts 80-87 (`js/file-system-race`) sit in test fixtures: each one pairs a
stat or exists check with a later read or open of the same path. Fixed on
VELV-451: every site now reads through one descriptor (`readViaDescriptor`
in `tests/setup.ts`) or proves existence with an open, so no check-then-use
window stays. The first CodeQL run after the merge closes them as Fixed;
the dismissal list below no longer includes them.

## Dismissals

Run these after the merge, on the first CodeQL run that follows, so the
fixed alert closes on its own and no fixed code gets dismissed. Match each
alert number against the table before dismissing; reopen any dismissal whose
alert location does not match the reason's site.

| Alerts | Location | GitHub reason | Comment id |
|---|---|---|---|
| 60, 61 | `credentialTag` (`src/server/providers.ts:386`, `src/server/judgment.ts:145`) | false positive | D1 |
| 69, 70 | `src/server/artwork-store.ts:106`, `:253` | false positive | D2 |
| 67 | `scripts/backup.mjs:66` | won't fix | D3 |
| 68 | `scripts/setup.mjs:86` | won't fix | D4 |
| 78 | `scripts/mutation-delta.mjs:142` | won't fix | D5 |
| 71-76 | test fixtures (`api.test.ts`, `providers.test.ts`, `backup-modes.test.ts`, `setup-script.test.ts`) | used in tests | D6 |
| 63, 64, 65 | test fixtures (`discord-settings.test.ts:121`, `notify.test.ts:221`, `providers.test.ts:2435`) | used in tests | D7 |
| 66 | `tests/fixture.ts:74` (the one medium) | used in tests | D8 |
| 77 | `src/components/shared.tsx:1208` | false positive | D9 |

Rationales:

- **D1 (60, 61):** False positive: `credentialTag` HMACs SHA-256 over a
  per-process nonce and a purpose string, with the credential as the HMAC
  key. It fingerprints credentials for in-process cache keys and the guarded
  provider clear. Nothing password-like is stored or verified, the tag is
  not reversible, and a restart invalidates every tag by design.
- **D2 (69, 70):** False positive: the artwork store reads
  content-addressed files (sha256 hex names) inside the `0o700` data
  directory. `withFreshFile` holds one descriptor from open through
  `fstatSync`, so the check and the read cannot split; only the process
  writes these files, and a lost race degrades to a cache miss that
  re-fetches the artwork. No privilege boundary is crossed.
- **D3 (67):** Won't fix: `scripts/backup.mjs` is an operator-run local
  backup helper. The `EEXIST` guard refuses overwrites; the checked window
  crosses no privilege boundary on a single-user machine, and
  `tests/backup-modes.test.ts` pins the refusal behavior.
- **D4 (68):** Won't fix: `scripts/setup.mjs` is an operator-run bootstrap
  for the operator's own machine. The check-then-write window on
  `.env.local` crosses no privilege boundary in a single-user setup, and
  `tests/setup-script.test.ts` pins the refusal behavior.
- **D5 (78):** Won't fix: `scripts/mutation-delta.mjs` is a developer-only
  mutation-gate helper. It creates its throwaway config directory with
  `fs.mkdtempSync` (random suffix) in the OS temp dir and removes it after
  the run; no multi-user boundary exists on the machine that runs it.
- **D6 (71-76, 80-87):** Used in tests: the fixtures deliberately touch file
  metadata (`utimesSync`, `statSync`, `symlinkSync`, mode pins) to exercise
  the refusal, freshness and race paths. No production code path runs these
  files.
- **D7 (63, 64, 65):** Used in tests: the fixtures assert on a local mock
  server and on serialized output by substring; no sanitization decision
  rides on the check.
- **D8 (66):** Used in tests: the fixture server returns error details to
  the in-process test client only. Production error bodies use the
  `{ error: { code, message } }` envelope and never include a stack.
- **D9 (77):** False positive: the flagged line is the cleanup of a local
  `AbortController` created inside the same callback
  (`const abort = new AbortController()`); it cancels only the component's
  own in-flight `api()` calls. No remote data is written into an object
  property, and the request path encodes `media.id`. The alert anchor is
  stale: the pre-fix file held a type comment at that line.

## Commands

List the open alerts:

```sh
gh api 'repos/Skare69/velvarr/code-scanning/alerts?state=open&per_page=100' \
  --jq '.[] | "\(.number) \(.rule.id) \(.rule.security_severity_level) \(.most_recent_instance.location.path // "?"):\(.most_recent_instance.location.start_line // 0)"'
```

Dismiss (repeat per alert number; paste the matching one-line comment):

```sh
gh api -X PATCH repos/Skare69/velvarr/code-scanning/alerts/ALERT \
  -f state=dismissed -f reason=false_positive -F comment='D1 TEXT'
```

Ready-made block — check the listing first, then run:

```sh
for a in 60 61 69 70; do
  gh api -X PATCH repos/Skare69/velvarr/code-scanning/alerts/$a \
    -f state=dismissed -f reason=false_positive \
    -F comment='False positive: credentialTag HMACs over a per-process nonce and purpose with the credential as the HMAC key; cache-key fingerprint only, nothing password-like stored, not reversible, restart invalidates.' ; done
for a in 67 68; do
  gh api -X PATCH repos/Skare69/velvarr/code-scanning/alerts/$a \
    -f state=dismissed -f reason=wont_fix \
    -F comment="Won't fix: operator-run local script on a single-user machine; the refusal behavior is pinned by tests; no privilege boundary in the checked window." ; done
gh api -X PATCH repos/Skare69/velvarr/code-scanning/alerts/78 \
  -f state=dismissed -f reason=wont_fix \
  -F comment='Won'"'"'t fix: developer-only mutation-gate helper; throwaway config dir comes from fs.mkdtempSync and is removed after the run.'
gh api -X PATCH repos/Skare69/velvarr/code-scanning/alerts/77 \
  -f state=dismissed -f reason=false_positive \
  -F comment='False positive: the flagged line is the cleanup of a local AbortController created in the same callback; it cancels only its own in-flight api() calls; no remote data is written into an object property.'
for a in 63 64 65 66 71 72 73 74 75 76; do
  gh api -X PATCH repos/Skare69/velvarr/code-scanning/alerts/$a \
    -f state=dismissed -f reason=used_in_tests \
    -F comment='Used in tests: fixture code exercising refusal, freshness, race and error paths; no production code path runs this file.' ; done
```

Alert 66 (medium) is in the last loop.

Verify zero open high alerts afterwards:

```sh
gh api 'repos/Skare69/velvarr/code-scanning/alerts?state=open' \
  --jq '.[] | .rule.id + " " + (.most_recent_instance.location.path // "?")'
```

CodeQL runs on every push to `main` and on the weekly Monday schedule, so a
merged fix closes its alert without a manual re-run. Leave
`.github/workflows/codeql.yml` untouched (2026-12-15 decision: `tests/**`
stays scanned).

## Verified vs inferred

Verified: the listing numbers, rules and locations came from the
authenticated API on the host; every src site was read at the current
commit; the artwork-gate weakness was reproduced by a failing test and
fixed; the scripts' `mkdtempSync` and refusal guards were read; alert 77's
body came from the owner's alert view (stale anchor, local controller).
Inferred: which two of the D2 lines each of alerts 69 and 70 names exactly.
