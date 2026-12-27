# Release screenshot tile: the release's own topic art (VELV-430)

## Decision

ThePornoLab Discover rail gains a screenshot tier fed by the release's own
public topic page (operator-approved full slice, 2026-12-27; serving model:
same-origin stored image). The art chain becomes:

1. **Poster** — a strict catalog match (`match`) whose `imageUrl` is a
   non-empty string. The tile links to the catalog detail. A match with an
   empty/absent `imageUrl` no longer renders the match frame (it used to
   render the letter-tile fallback).
2. **Screenshot** — the first image of the release's ownPornoLab topic
   first post, labeled "Screenshot", linking to the topic (`release.infoUrl`)
   when present. Never shown when tier 1 renders.
3. **Text** — today's plain text tile, unchanged.

Screenshots are fetched lazily in the background after the strict-match
verdicts settle, cached, and served same-origin. The browser never sees a
PornoLab or image-host URL.

This is display art of the release itself, not identity: nothing is stored,
merged, or linked. It does not reintroduce the tiers VELV-445 removed (no
`likely`, no studio art): a release's own screenshot is not another title's
art, so the honesty rule ("a wrong poster is worse than no poster") holds.

## Wire contract (additive)

- `ReleaseTile.screenshot?: string` — the root-relative path
  `/api/releases/image/<ref>` for the topic's first screenshot. Set only
  when the tile renders tier 2 (a settled verdict with no poster art and a
  cached topic image). Absent while unread, for topics without images, and
  whenever tier 1 renders. Never a third-party URL.
- `Shelf.imagePending?: number` (releases shelf only) and
  `PornolabSearchResponse.imagePending?: number` — tiles whose screenshot
  lookup has not finished (queued or in flight; failed lookups are NOT
  pending — they carry a short TTL and retry on a later load). The rail's
  bounded self-reload (3 tries, 6 s apart) keys on `pending + imagePending`,
  with its own note text while only screenshots are outstanding.

## Server design (src/server/release-images.ts, new module)

Topic pages are public; nothing logs in or sends a credential. The trust
boundary is narrow on purpose:

- `topicId(url)` accepts only the exact shape
  `https://pornolab.net/forum/viewtopic.php?t=<1-9 digits>` (https, that
  host, no port/userinfo/extra query, id ≤ 9 digits, URL ≤ 200 chars) and
  returns the digits, else null. The page fetch rebuilds the URL from the
  digits — the `infoUrl` itself is never fetched.
- `parseTopicImages(html)` reads ONLY the first post body
  (`class="post_body"` up to the next post body or comment end) and extracts
  `<var class="postImg" title="URL">` images: https only, no IP literal,
  userinfo, port, `.local`/`.internal` host, ≤ 500 chars; `.gif` skipped;
  duplicates dropped. It prefers non-aligned images (`postImgAligned` marks
  a cover-style image) and falls back to the first image; returns the one
  chosen URL or null. v1 fetches only the first image
  (ponytail: extend to `TopicImages {cover, shots}` for a cover tier or
  VELV-431's refresh work).
- Transport: https only, no cookies or credentials, no redirects (any
  non-200 refuses), a deadline and a byte cap (page 2 MiB / 10 s, image
  5 MiB / 10 s), an `accept` header (`text/html` for pages, `image/*` for
  images), `USER_AGENT` from http.ts. `guardedLookup` runs at connect time
  and refuses when ANY DNS answer is a blocked address (private, loopback,
  link-local, CGNAT, benchmark, multicast, reserved; IPv4-mapped IPv6
  judged as IPv4). Chunks accumulate under the hard cap; the response is
  destroyed past it.
- Politeness: at most 2 page fetches at once, ≥ 500 ms apart; at most 4
  image fetches at once, ≥ 50 ms apart. Shared in-flight jobs.
- Caches (all in-process): topic id → first image URL (24 h on a hit, 30 min
  on a miss or failure, FIFO cap 1000); source bytes → served image
  (24 h, 32 MiB total, FIFO). The resized WebP variants persist on disk
  through the existing artwork store (`artworkVariantFor` /
  `lookupArtworkVariant` / `rememberArtworkVariant`), content-addressed by
  the source bytes' sha256 — that is the disk cache with a TTL.
- Test seams: `setTransportForTest`, `setPageSpacingForTest`,
  `resetImageCaches`, `loadTopicImages` (awaiting helper).

Export surface (pinned for parallel work):

```ts
export function topicId(url: string | null | undefined): string | null;
export function imageUrlOk(raw: string): string | null;
export function isBlockedAddress(address: string): boolean;
export function guardedLookup(
  hostname: string,
  options: dns.LookupOptions,
  cb: (err: Error | null, address: string | dns.LookupAddress[], family?: number) => void,
  resolve?: Resolve,
): void;
export function parseTopicImages(html: string): string | null;
export function scheduleTopicImages(infoUrls: (string | null | undefined)[]): void;
export function peekTopic(id: string): string | null | undefined;
export async function loadTopicImages(url: string): Promise<string | null>;
export function resetImageCaches(): void;
export const imageRef: (id: string, index?: number) => string;
export function setTransportForTest(fn: Transport | undefined): void;
export function setPageSpacingForTest(ms: number | undefined): void;
export async function releaseImage(
  ref: string,
  width: ArtworkWidth,
  onMiss?: () => void,
): Promise<{ bytes: Uint8Array; contentType: string; hash?: string; isVariant?: boolean }>;
export async function releaseImageSource(
  ref: string,
  onMiss?: () => void,
): Promise<{ bytes: Uint8Array; contentType: string }>;
```

A ref the server did not hand out (or whose topic left the cache) is a 404
`AppError`; an upstream image that is not a servable image type (jpeg, png,
webp, gif, avif) is a 502 `AppError`.

## Integration (release-match.ts, routes, client)

- `releaseTiles` schedules topic reads (never waits) for tiles whose
  settled verdict leaves them without poster art (no match, or a match
  whose `imageUrl` is empty) and which carry a `topicId`; hidden matches are
  filtered before scheduling, so a hidden match leaves no trace. It returns
  `imagePending` = those tiles whose topic read is not fresh-cached; a
  failed lookup is fresh (short TTL), so it is not pending. The tile gets
  `screenshot` when the topic cache holds an image.
- `pornolabShelf` carries `imagePending` onto the shelf;
  `pornolabSearch` onto its response.
- New route in `routes/releases.ts`: `GET releases/image/:ref`,
  `auth: "session"`, `exemptFromBudget: true` (the tile flood on a cached
  page stays free), `w` optional (200|400|600, else 400 `invalid_query`);
  without `w` the source passes through, with `w` a WebP variant answers.
  The handler charges the account's artwork lane on an upstream miss
  (`chargeRateBudget(ctx.account.id, "artwork")` via `onMiss`) and answers
  through `imageResponse` plus the sandbox CSP and `content-disposition:
  attachment` header, exactly like `catalogImage`.
- Client (`PornolabSection`): the self-reload effect keys on
  `pending + imagePending`; the pending note shows its own wording while
  only screenshots are outstanding. `ReleaseTileArt` renders the tier chain
  above; the screenshot frame is an `<a>` to `release.infoUrl` when present
  (`target="_blank"`, `rel="noopener noreferrer"`,
  `aria-label="<release title>; open the PornoLab topic"`), else a
  `role="img"` frame labelled `<release title>; screenshot`. The
  "Screenshot" label sits as a small overlay chip on the art frame; the
  title tooltip (`discovery-release-name` with `title={release.title}`)
  shows for screenshot tiles as it does for poster tiles.
- `releaseArtTier(tile)` in `src/lib/releases.ts` is the pure tier decision
  (`"poster" | "screenshot" | "text"`), directly unit-tested; the renderer
  consumes it.

## Bounds summary

Page 2 MiB / 10 s; image 5 MiB / 10 s; 2 page lanes ≥ 500 ms apart; 4 image
lanes ≥ 50 ms apart; topic cache 24 h / 30 min / FIFO 1000; source cache
24 h / 32 MiB FIFO; at most `RELEASE_CAP` (50) topics scheduled per rail
build; ref shape `^[1-9]\d{0,8}-\d$` (v1 emits and serves index 0 only).

## Alternatives considered

- Renderer-only change against a wire field nothing produces. Rejected:
  a tier that can never render is the dead wire field VELV-445's ADR
  rejects; the operator chose the full slice on 2026-12-27.
- Provider-published art only (TPDB background as the screenshot). Rejected
  by the operator: it cannot serve the matchless releases the goal names.
- Direct image-host URLs on the wire. Rejected by the operator: the browser
  would contact arbitrary third-party hosts (IP + referrer leak) and die
  with hotlink protection.
- Counting screenshot-pending tiles into `pending`. Rejected: the note
  says "poster lookup", which would lie; a separate honest counter costs
  one additive wire field.

## Risks

-PornoLab topic pages may be Cloudflare-gated for server-side fetchers; a
  failing fetch degrades tiles to text with a 30-minute retry TTL and no
  error chip (art degradation, not data loss). FlareSolverr fallback is a
  non-goal for v1.
- The first view rarely shows screenshots (background fill takes minutes
  for a cold rail; the rail self-reloads 3 times); tiles gain art on later
  loads. Accepted, matching the fork's behavior.
- Source bytes stay memory-only; variants on disk. A restart re-reads topic
  pages on the next rail load and re-derives variants from cache or upstream.
- The topic cache is the ref's lifetime: an expired topic 404s the image
  until the next rail load refreshes it.

## Acceptance

- `tests/release-images.test.ts`: topicId/imageUrlOk/isBlockedAddress
  tables; guardedLookup refusal; parseTopicImages fixtures (first post
  only, aligned preference, gif skip, dedupe) and fast-check properties
  (never throws; every extracted URL passes `imageUrlOk`); releaseImage 404
  and 502 paths; variant serving through the artwork store.
- `tests/release-shelf.test.ts`: tiles without poster art gain `screenshot`
  from the seam; matched-with-poster tiles never carry it (poster beats
  screenshot, both sides pinned); a match without `imageUrl` falls through
  to the screenshot; failed topics leave text tiles and no pending;
  `imagePending` counts only unfinished reads.
- `tests/api.test.ts`: the route answers 200 with variant bytes, 404 for
  unknown refs, 400 for malformed refs and bad `w`.
- `tests/release-tile.test.ts`: `releaseArtTier` precedence (poster beats
  screenshot; screenshot beats text; empty `imageUrl` falls through).
- Browser proof: a screenshot-backed tile renders an `<img>` and the
  "Screenshot" label (faked `/api/*`).
- `bun run format`, `check`, `test`, `build` green.
