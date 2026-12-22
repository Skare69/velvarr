# How Velvarr works

Velvarr is a discovery and request app for adult media. Household members
browse movies, scenes, performers, and studios from two metadata providers
(TPDB and StashDB), request titles into Whisparr, and watch approved titles in
Jellyfin through a credential-free link. It is a single Next.js (Node 24)
process backed by one SQLite file: the UI, the JSON API, and two background
loops (acquisition and discovery) run in that one server. Administrators
approve requests; an acquisition worker records every delivery attempt in
SQLite before it touches the network, so a crash never loses or duplicates an
add. With Prowlarr configured, Search also lists indexer releases and sends a
chosen one to Whisparr, or straight into Transmission when it is configured
([Release requests](#release-requests)).

## Architecture

```mermaid
flowchart LR
  browser["Velvarr app shell"]
  api["API dispatch"]
  admission["Session + rate gate"]
  routes["Domain routes"]
  metadata["Metadata adapters"]
  store["Store (SQLite)"]
  worker["Acquisition worker"]
  whisparrApi["Whisparr adapter"]
  jellyfinApi["Jellyfin adapter"]
  discovery["Discovery cache loop"]
  boot["Server boot hook"]
  tpdb["TPDB"]
  stashdb["StashDB"]
  whisparr["Whisparr (Eros)"]
  jellyfin["Jellyfin"]

  browser -->|"HTTP /api/*"| api
  api -->|"session + rate check"| admission
  api -->|"dispatch matched route"| routes
  admission -->|"config + sessions"| store
  routes -->|"catalog reads"| metadata
  routes -->|"requests + follows"| store
  routes -->|"playback"| jellyfinApi
  routes -->|"request state"| store
  metadata -->|"REST"| tpdb
  metadata -->|"GraphQL"| stashdb
  boot -->|"initializeStorage"| store
  boot -->|"startAcquisitionLoop"| worker
  boot -->|"startDiscoveryLoop"| discovery
  worker -->|"due list + claims"| store
  worker -->|"deliver + observe"| whisparrApi
  whisparrApi -->|"REST /api/v3"| whisparr
  jellyfinApi -->|"REST"| jellyfin
  discovery -->|"refresh shelves"| metadata
```

- **Velvarr app shell** — `src/components/VelvarrApp.tsx` (views:
  discover, facets, titles, following, search, requests, library, admin,
  settings); the URL is the state (`?view=…`). Cards and hooks live in
  `src/components/shared.tsx`.
- **API dispatch** — `src/app/api/[...path]/route.ts`; exact matching over the
  folded route table (`routeTable()` in `registry.ts`, where a new domain
  module joins). Every mutation passes the origin/CSRF gate
  (`guardMutation` in `src/server/security.ts`) before route matching.
- **Session + rate gate** — `src/app/api/[...path]/admission.ts`; the
  session cookie resolved to the `AuthContext` every handler receives,
  plus the request rate budget.
- **Security helpers** — `src/server/security.ts`; the origin/CSRF gate,
  the sign-in attempt limits, and the session cookie write and read.
- **Domain routes** — `src/app/api/[...path]/routes/` (`auth.ts`,
  `requests.ts`, `follows.ts`, `catalog.ts`, `browse.ts`, `library.ts`,
  `admin.ts`, `discover.ts`); each exports `RouteDef[]`.
- **Metadata adapters** — `src/server/providers.ts` (TPDB REST, StashDB
  GraphQL) and `src/server/browse.ts` (grid filters); read-only provider
  access, with metadata in memory and resized artwork on disk.
- **Store (SQLite)** — `src/server/storage.ts`; migrations and prepared
  statements. Tables: `config`, `accounts`, `sessions`,
  `catalog_identities`, `requests`, `acquisitions`,
  `performer_follows`, `discover_cache`. Credentials are encrypted with
  `VELVARR_SECRET_KEY`; `loadKey`, `encryptString`, and `decryptString`
  live here, and `getConfig`, `saveConfig`, and `getSession` call them.
- **Acquisition worker** — `src/server/acquisition.ts`; 60 s cadence,
  20-item batches, claim tokens, and Discord notifications via
  `src/server/notify.ts`.
- **Whisparr adapter** — `src/server/whisparr.ts` (add, find by exact
  identity, observe).
- **Transmission adapter** — `src/server/transmission.ts` (RPC client with
  the session-id handshake, torrent add, torrent-get progress, torrent info
  hash).
- **Jellyfin adapter** — `src/server/jellyfin.ts` (auth, libraries,
  playback resolution).
- **Discovery cache loop** — `src/server/discovery.ts`; warms the
  `discover_cache` table so shelves render without waiting on providers.
- **Server boot hook** — `src/instrumentation.ts`; opens storage once,
  recovers abandoned work, starts both loops, handles SIGTERM/SIGINT.
- **TPDB** — theporndb.net (movies, scenes, performers, studios).
- **StashDB** — stashdb.org (scenes, performers, studios), GraphQL.
- **Whisparr (Eros)** — the acquisition manager at the operator's host.
- **Transmission** — the optional direct download target for releases at the
  operator's host.
- **Jellyfin** — the media server; also the identity provider (sign-in
  validates each user against Jellyfin).

Artwork originals stay in memory, while resized variants persist under the
data directory. After URL validation, the source cache, in-flight requests,
and disk index share the canonical `origin + pathname` identity. The disk
budget counts allocated space, with a 4096-byte minimum per non-empty file,
including each URL index entry.

A fresh index entry with the same source hash causes no rewrite or sweep.
This leaves its expiry time unchanged. Each actual write runs a synchronous
full-tree sweep for expiry and budget eviction. The newest file stays
protected, so it can exceed the budget alone. Large cache trees can delay a
request during this sweep.

Cache reads use one open file descriptor for metadata and bytes.
Recency updates use file descriptors too.
A missing, empty, expired, or unreadable file is a cache miss.
Malformed index entries are also cache misses.
Reads never delete a file. Each actual write sweeps empty and expired entries.

## Metadata provider request rules

Velvarr sends its name, version, and project URL in `User-Agent` for TPDB and
StashDB API and artwork requests.

Each Velvarr process sends at most 60 requests to `stashdb.org` and at most
60 requests to `api.theporndb.net` in any 60-second window. For
`api.theporndb.net`, the process also sends at most 20 requests in any
10-second window. Each budget has its own window state, and the requests
to one budget share it across API keys. TPDB artwork comes from
`cdn.theporndb.net` and `thumb.theporndb.net`. The two artwork hosts share
one artwork budget with the same window sizes as the API budget. That
artwork budget is separate from the `api.theporndb.net` budget, so a
poster burst on a Browse page cannot spend the budget that metadata
requests need (VELV-365). Artwork requests honor the TPDB pause. Velvarr
checks the budgets immediately before each dispatch. Failed dispatch attempts also count. A FlareSolverr
solve for TPDB and the replay after it count as TPDB dispatches. When a
budget is full, Velvarr returns `503 upstream_rate_limited` before the
request leaves the server. A blocked request uses no budget. Velvarr does
not queue or retry blocked requests.

When TPDB answers HTTP 429, Velvarr returns `503 upstream_rate_limited`
with the upstream status 429. This also applies when FlareSolverr reports
a 429 from TPDB. Then Velvarr does not replay the request. A 429 is never
a Cloudflare challenge, so Velvarr never sends it to FlareSolverr. When the
429 has a valid `Retry-After` header, Velvarr sends no TPDB request until
that time, on any TPDB host and for any API key. A valid header has a number of seconds or an
HTTP date in one of the three forms of RFC 9110, in UTC. A missing,
malformed, impossible, or past `Retry-After` value starts no pause.

Private Stash-Box hosts and custom TPDB base URLs do not share these
budgets or the TPDB pause.

The budgets are local to one Velvarr process. Other apps and other
Velvarr processes that use the same TPDB account or IP address also use
the upstream quotas. TPDB can then answer 429 before Velvarr's own budget
is full.

The [StashDB API rules](https://discourse.stashapp.cc/t/rules-for-api-access/21336)
warn that violations cause immediate loss of access. TPDB announced on
6 December 2026 a limit of 120 requests per minute per user and a
Cloudflare limit of 20 requests per 10 seconds. The announcement does not
state the scope of the Cloudflare limit. Velvarr keeps its smaller budget
of 60 requests per minute.

### Rate limits dashboard

Settings → Rate limits shows the live state of these budgets to
administrators. It reads `GET /api/admin/rate-limits` every 5 seconds
while the tab is open. For each budget (TPDB API, TPDB artwork, StashDB),
it shows the requests in each window, the time until the next slot is
free, and the time left of a TPDB pause.

The dashboard also shows the last 20 calls for TPDB, StashDB, Whisparr,
Prowlarr, and Jellyfin that Velvarr throttled, that the provider answered
with 429, that failed, or that took 5 seconds or more. It also shows
counts for each service since the server started. The log keeps the
method, the path without the query string, the duration, the status, and
the error. It keeps no request bodies or keys. Transmission and Discord
calls do not use this layer, so the dashboard does not show them. The
data is local to one Velvarr process and starts empty after a restart.

## From request to playback

The main use case: a user requests a title, an approver lets it through, the
worker delivers it to Whisparr, and Jellyfin makes it watchable.

```mermaid
sequenceDiagram
  actor user as User
  participant shell as VelvarrApp
  participant api as API dispatch
  participant store as Store (SQLite)
  participant worker as Acquisition worker
  participant whisparr as Whisparr
  participant jellyfin as Jellyfin
  actor staff as Admin or moderator

  user->>shell: Request a title
  shell->>api: POST /api/requests
  api->>store: createRequest
  alt auto-approve grant or an admin self-request
    api->>store: decideRequest (approved) inside the POST
    api-->>shell: 201 request, autoApproved true
  else admin or moderator decides a pending request
    api-->>shell: 201 request (pending)
    staff->>api: PATCH /api/requests/:id
    api->>store: decideRequest (approved)
  end
  loop every 60 seconds
    worker->>store: claim due acquisition
    worker->>whisparr: Add + monitor title
    whisparr-->>worker: accepted (monitoring)
    worker->>store: record state + item facts
  end
  whisparr-->>worker: downloading, then imported
  worker->>store: record imported
  user->>shell: Open the title
  shell->>api: GET /api/catalog/:provider/:kind/:id
  api->>store: detail + acquisition + request facts
  api-->>shell: catalog detail
  shell->>api: GET /api/availability/:provider/:kind/:id
  api->>jellyfin: resolvePlaybackAccess (caller's Jellyfin token)
  jellyfin-->>api: available + watchUrl
  api-->>shell: availability
  shell-->>user: Watch link
```

- **User** — a household member; admin and moderator accounts approve,
  any account can hold an `autoApprove` grant
  (`src/lib/approvals.ts`).
- **VelvarrApp** — `src/components/VelvarrApp.tsx`; request cards in
  `src/components/requests.tsx`.
- **API dispatch** — `src/app/api/[...path]/route.ts`; the request
  handlers live in `src/app/api/[...path]/routes/requests.ts`
  (`POST /api/requests`, `PATCH /api/requests/:id`). The POST approves
  at once when the account holds the auto-approve grant or when an admin
  requests their own title (201, `autoApproved: true`). A pending
  request waits for the PATCH decision of an admin or moderator. An
  account can hold at most 500 pending requests (`OPEN_REQUEST_CAP`).
  A single-title POST then returns 429 `request_limit`. The bulk POST stops
  at its first `request_limit` and returns 200 with `error: { code, message }`.
  It omits `capped`, and the UI shows the cap message instead of the repeat
  hint. `GET /api/requests` returns
  one keyset page (50 rows by default) with the server-side filters,
  sort and the pending-approvals count.
- **Store (SQLite)** — `src/server/storage.ts` (`createRequest`,
  `decideRequest`, `listRequestPage`); an active-intent unique index makes
  a request idempotent per account and title.
- **Acquisition worker** — `src/server/acquisition.ts`
  (`startAcquisitionLoop`); claims rows with compare-and-set tokens,
  records each attempt before the network call
  (`src/server/storage.ts`).
- **Whisparr** — `src/server/whisparr.ts` (`deliverToWhisparr`,
  `findWhisparrItem`, `observeWhisparrItem`).
- **Jellyfin** — `src/server/jellyfin.ts` (`resolvePlaybackAccess`),
  called from `GET /api/availability/:provider/:kind/:id`
  (`src/app/api/[...path]/routes/browse.ts`), never from the catalog
  route; the verdict is per user: an exact match plus that user's
  authorization.

## Release requests

A release is one Prowlarr search result (`GET /api/v1/search`, torrent or
usenet). It has no TPDB or StashDB identity, so release requests have their
own table, `release_requests`, and never touch the catalog request flow or
the acquisition worker.

- **Search** — the server normalizes the non-uniform indexer metadata, drops
  duplicates by info hash or by indexer and guid, ranks by seeders, and
  returns at most 50. The browser gets an opaque key and never the download
  URL, which carries the Prowlarr key. The server keeps the full results in
  memory for 30 minutes and grabs only releases that it returned itself.
- **Request** — `POST /api/releases/requests` stores a snapshot (title,
  indexer, size, guid) as `pending`. An administrator or an auto-approve
  account is approved at once. Others wait for staff under the same
  permission rules as title requests. A unique index allows one active
  request per account and release.
- **Grab** — approval claims the row `approved` → `grabbing` in one atomic
  update, so two approvers send once. The claim also records the target:
  Transmission when it is configured, Whisparr otherwise.
  - **Whisparr target** — the server calls `POST /api/v3/release/push` with
    title, protocol, publish date, link, and size, but no indexer name:
    Whisparr resolves names against its own indexers. After a restart the
    server resolves the release again by key or recorded title. Whisparr
    answers 200 with a decision list and decides like an RSS item, so a
    release that matches no movie in its library is refused
    (`Unknown Movie`) with nothing downloaded. Velvarr stores that outcome
    as `rejected`, with Whisparr's reasons.
  - **Transmission target** — the server fetches the release's torrent file
    from its own configured Prowlarr origin (never another host, no
    redirects, at most 5 MB, bencode-validated) and computes the torrent's
    info hash before it calls Transmission, so a lost answer can be settled
    later by that hash. It then runs `torrent-add` with the file's bytes, or
    the release's magnet link when the file is unavailable, into the
    configured download directory. Transmission's answer names the outcome;
    a duplicate add counts as grabbed.

A release request holds one of these statuses:

| Status | Meaning |
| --- | --- |
| `pending` | Waiting for approval. |
| `approved` | Approved, and the send has not started or still waits. |
| `grabbing` | The send call is in flight. |
| `grabbed` | The target accepted the release: Whisparr's push, or the Transmission add. |
| `rejected` | Whisparr refused it, with its reasons. |
| `failed` | Proven not sent: the release is gone, a 4xx answer, or another request holds it. |
| `unknown` | The call may have been processed: timeout, 5xx, bad reply, or a restart mid-call. |
| `declined` / `cancelled` | A staff decision, or the requester withdrew it. |

An `unknown` or crash-orphaned `grabbing` row holds its release, so Velvarr
never sends it blindly twice. After two minutes, **Check status** settles it
against the row's target: a Transmission row is settled with one
`torrent-get` for the stored info hash — a torrent Transmission holds means
`grabbed`, and a clean read means `failed` and frees the release; a Whisparr
row reads Whisparr's grab history the same way. While a Transmission row is
`grabbed`, listing the requests records its live transfer state: queued,
downloading with a percentage, seeding, stopped, or Transmission's error. If
Transmission is unreachable, the last recorded state stays. Boot turns
crash-orphaned `grabbing` rows into `unknown`. Only one request per release
can hold `grabbing`, `grabbed`, or `unknown` across all accounts.

## The PornoLab rail

`GET /api/discover/shelf?id=pornolab` shows the newest releases of the one
enabled indexer whose name matches "PornoLab". The shelf is present only
when Prowlarr is configured; without a matching enabled indexer, or with no
releases, the shelf is absent. The list is the newest 50 from one empty
query, cached for 10 minutes with in-flight sharing, so two loads do not
call Prowlarr twice.

`GET /api/discover/pornolab?q=` is the rail's search: the same query rules
as the Releases search (2–200 characters, `400 invalid_query` otherwise),
Prowlarr scoped to that one indexer (`indexerIds=`), newest first, at most
50 rows. The answer carries the same tiles through the same poster chain,
with the account's hidden tags applied and the same grab readiness. A
missing or disabled PornoLab indexer answers an empty list, like the shelf.

Each release gets the best poster the catalogs can honestly offer
(`src/server/release-match.ts`), in this order:

1. **Match.** The parsed title equals a TPDB movie or StashDB scene title,
   and one independent fact agrees: the studio, a performer, or the exact
   date. Two equally good candidates from one provider are ambiguous and
   give none. The poster links the catalog detail page.
2. **Likely match.** A looser candidate (one title contains the other, or
   the studio with a date within three days, or the studio with a
   performer, with shared title words) shows the poster with a visible
   "Likely match" label. A sequel number must be equal, and a pack
   ("Scene 1-4", "Collection") never gets a single scene's poster.
3. **Studio art.** The recognised studio's own logo or poster, from a
   studio entity with the exact published name.
4. **Text tile.** The release title only.

`parseReleaseTitle` strips the bracketed site, tag and date blocks, a forum
id, the Russian half of a bilingual title, and resolution tags. A title the
account hides by tag shows as a text tile: no poster, no studio art, no
trace of it. The providers' own rate gates hold; matching runs three
releases at a time process-wide, a load waits at most four seconds for the
first 24, and the rest fill the cache in the background from a bounded
queue. Matching also keeps its own TPDB budget below the process-wide gate
(16 requests per 10 seconds), and one load stops asking TPDB once that
window is spent or the shared gate refused once. Releases whose TPDB
lookups were skipped stay pending, and the rail asks again a few times
while tiles are pending, so the fill continues across those asks. Results
are cached per release (6 hours for a match, 30 minutes for none, 2
minutes after a failed lookup). A tile carries only the wire release view:
no Prowlarr key, no download URL.

## Acquisition life cycle

Every approved request creates one shared acquisition row per Whisparr
instance and title identity. These are its states, from
`AcquisitionState` in `src/lib/contracts.ts`.

```mermaid
stateDiagram-v2
  [*] --> unsent: request approved, delivery on
  [*] --> blocked: request approved, delivery off
  unsent --> submitting: worker claims
  blocked --> unsent: delivery enabled
  submitting --> monitoring: Whisparr accepted
  submitting --> uncertain: answer lost
  submitting --> failed: add failed
  submitting --> failed_permanent: invalid reference
  uncertain --> monitoring: identity reconciled
  uncertain --> imported: reconciled, file already present
  uncertain --> submitting: absent, one fresh attempt
  monitoring --> downloading: grab observed
  monitoring --> imported: file observed
  monitoring --> failed_permanent: proven absence upstream
  downloading --> imported: import observed
  downloading --> failed_permanent: proven absence upstream
  failed --> failed_permanent: proven absence upstream
  failed --> imported: file observed
  failed_permanent --> unsent: approved again
  imported --> [*]: playable in Jellyfin
```

- **unsent** — approved but not yet delivered; the add POST starts from
  here, and from `uncertain` after a proven absence. One insert creates
  the row: `decideRequest` in `src/server/storage.ts` picks this state,
  or `blocked`.
- **blocked** — delivery was disabled or unconfigured when the row was
  created; not schedulable. The worker's disabled-delivery gate records
  a reason but leaves the state alone. `requeueBlocked` in
  `src/server/storage.ts` revives these rows when delivery is switched
  on.
- **submitting** — a worker holds the claim and the POST is in flight
  (`beginSubmission`).
- **uncertain** — the network answer was lost. Before any second POST the
  worker reconciles by exact identity (`reconcileUncertain` in
  `src/server/acquisition.ts`), so a retry can never duplicate an add.
  The item may already hold its file; reconciliation then records
  `imported` directly.
- **monitoring** — Whisparr has the title and watches for a release; the
  steady state, never a failure.
- **downloading** — a grab is in flight, with Whisparr's own progress
  facts.
- **imported** — terminal; the file is in the library and per-user
  playback resolves against Jellyfin.
- **failed** — the add POST failed with a non-permanent fault. The
  worker never posts the add again: `beginSubmission` in
  `src/server/storage.ts` takes `unsent` and `uncertain` only, so a due
  pass only observes a `failed` row. A later observation moves it to the
  state Whisparr reports (for example `imported` when the file is
  there), and a proven absence ends it `failed_permanent`.
- **failed_permanent** — terminal for the worker: an invalid reference, an
  identity mismatch, or a proven upstream absence (`recordAbsence`). No pass
  revisits it; approving the title again is the recovery and reschedules the
  row as `unsent`.

The diagram shows the main path. Re-observation moves any sent row
(`monitoring`, `downloading`, `failed`) to the state Whisparr reports,
and `recordAbsence` ends any of them as `failed_permanent`.

The user-facing badge folds these states through one precedence ladder in
`src/lib/status.ts` (`acquisitionPhase`, `statusOf`): available beats
processing beats paused beats the request decision.
