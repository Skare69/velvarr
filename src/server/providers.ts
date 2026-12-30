// Metadata provider catalog reads: TPDB (movies, scenes, performers) and
// StashDB (scenes, performers). Strictly read-only; returns validated
// CatalogDetail records and paged search results. Provider payloads are
// never persisted, and providers publish no caching terms, so every fetch is
// pass-through for one authorized request. Artwork originals stay
// memory-only; resized derivative variants are stored on disk under the data
// dir per operator approval (VELV-169, 2026-11-15).
//
// Upstream shapes verified live 2026-09-10:
// - TPDB rows are flat objects (no JSON:API attributes wrapper). Release date
//   is `date` (YYYY-MM-DD); `created`/`last_updated` are record timestamps and
//   are never mapped to releaseDate.
// - TPDB listings report a FAKE total (capped at 10000) unless a countable
//   filter is applied (q, performer filmography); title-only filters still hit
//   the cap. `meta.links.next` is the only trustworthy continuation signal.
// - TPDB movie/scene credits embed the canonical parent performer
//   (performers[].parent, UUID id + numeric _id); filmography routes
//   /performers/{id}/{movies,scenes} accept both UUID and numeric _id.
// - TPDB 404 (including malformed ids) means not found; anything else that
//   fails is an outage with upstreamStatus set by the transport.
// - StashDB scene listing root is queryScenes(input: SceneQueryInput!) — NOT
//   findScenes. findScene/findPerformer return data null at HTTP 200 for
//   missing ids (authoritative absence); schema failures surface as 422.
// - searchPerformers(term) returns a real count but at most ~10 rows and has
//   no paging; its result set is complete-but-capped by the provider.
// - StashDB serves performer images from stashdb.org/images/<uuid>; TPDB
//   normalizes all artwork onto cdn.theporndb.net / thumb.theporndb.net.
//   Raw `image` fields on TPDB rows point at unbounded studio CDNs and are
//   deliberately never emitted or proxied.
// - Verified live 2026-09-11: TPDB /sites rows are {uuid, id (numeric),
//   name, url, description?, logo/poster/favicon on cdn.theporndb.net,
//   nested network/parent site rows}; /sites/{id} accepts uuid or numeric
//   id, but scene/movie `site_id` filters accept only the NUMERIC id (a
//   uuid 422s). /tags rows are {id (numeric), uuid, name}. Tag filters use
//   deep-object NUMERIC keys (`tags[70]=1`), not `tags[]=uuid`; the latter
//   silently returns zero movies (verified live 2026-09-21). Public identities
//   stay UUIDs; the adapter resolves their numeric filter keys.
//   Site-filtered listings report real totals; title-only q hits the 10000 cap.
// - StashDB searchStudio(term, limit) and searchTag(term, limit) return
//   flat [Studio]/[Tag] lists with no count (unpaged, provider-capped);
//   queryScenes accepts studios/tags criteria with INCLUDES/EXCLUDES plus
//   sort/direction (TRENDING and POPULARITY verified live). SceneQueryInput
//   also takes parentStudio (a plain ID string, verified live 2026-09-11 —
//   scenes under that studio's child rows; mutually exclusive with studios,
//   which is a MultiIDCriterionInput). StudioSortEnum
//   has no trending order, so studio search exposes no sort at all. StashDB
//   studio records carry explicit provider URLs, which drive cross-provider
//   linking; movies and scenes are never linked across providers.

import { credentialTag } from "./credential-tag.ts";
import {
  AppError,
  parseJson,
  requestBytes,
  requestJsonBytes,
  sourceError,
  waitForProviderDispatch,
} from "./http.ts";
import type { Service } from "./http.ts";
import type {
  CatalogDetail,
  CatalogProvider,
  CatalogReference,
  CrossProviderLink,
  MediaKind,
} from "../lib/contracts.ts";
import {
  CATALOG_YEAR_MAX,
  CATALOG_YEAR_MIN,
  normalizeFacetName,
} from "../lib/contracts.ts";
import { sortSpec, type SortKey } from "../lib/sorts.ts";
import { TAG_FILTER_ID_CAP } from "../lib/browse-includes.ts";

// Pure cross-provider identity policy (published links only, no name
// matching) lives in its own module; this adapter keeps the I/O around it.
import { crossProviderLink, identityLinkKey } from "./identity-links.ts";

// Row mapping (upstream row → CatalogDetail parts) is pure object-shaping in
// its own module; this adapter keeps transport, caches, query policy and the
// one stateful side channel: learning TPDB tags' numeric filter ids.
import {
  MAX,
  cleanString,
  cleanYear,
  dedupeBy,
  isIsoDate,
  isProviderImageUrl,
  isUuid,
  stashPerformerDetail,
  stashSceneDetail,
  stashStudioDetail,
  tpdbMediaDetail,
  tpdbPerformerDetail,
  tpdbStudioDetail,
  tpdbTags,
} from "./provider-rows.ts";

export { isProviderImageUrl } from "./provider-rows.ts";

// Resized artwork variants persist on disk, content-addressed by the sha256
// of the source bytes; the store stays SQLite-free by never importing
// storage.ts. (Operator approval: VELV-169, 2026-11-15.)
import {
  artworkVariantFor,
  isArtworkWidth,
  lookupArtworkVariant,
  rememberArtworkVariant,
} from "./artwork-store.ts";
import type { ArtworkWidth } from "./artwork-store.ts";

export { isArtworkWidth } from "./artwork-store.ts";
export type { ArtworkWidth } from "./artwork-store.ts";

// --- credentials and bases: stored admin UI credentials win, the environment
// is the fallback; read at call time so a save or clear takes effect without
// a restart. Values are never logged, echoed, or placed in URLs. ---
import { getConfig, mergedMovieIdSet } from "./storage.ts";

// Metadata-provider cache: TPDB/StashDB reads only. Short-TTL freshness with
// stale-on-error fallback, so an upstream blip serves the last good payload
// instead of erroring a whole shelf. In-memory only, resets on restart.
// Bounded by an entry count and a byte budget (FIFO eviction): one payload
// may reach http.ts's 2 MiB JSON limit, so 500 entries alone allowed ~1 GiB.
// ponytail: one global TTL and FIFO eviction; per-endpoint tuning, LRU or
// durability only if real evidence demands it.
const META_CACHE_TTL_MS = 10 * 60_000;
const META_CACHE_MAX = 500;
const META_CACHE_MAX_BYTES = 64 * 1024 * 1024;
const metaCache = new Map<string, { at: number; bytes: Uint8Array }>();
let metaCacheBytes = 0;
// Identical reads already in flight share one upstream request: a card's
// detail and availability lanes ask for the same record at the same moment.
const metaInFlight = new Map<string, Promise<Uint8Array>>();
const tpdbTagNumbers = new Map<string, number>();

// Artwork bytes are far larger than metadata payloads, so the cap is a byte
// budget with FIFO eviction instead of an entry count.
const ARTWORK_CACHE_TTL_MS = 24 * 60 * 60_000;
const ARTWORK_CACHE_MAX_BYTES = 64 * 1024 * 1024;
const artworkCache = new Map<
  string,
  { at: number; bytes: Uint8Array; contentType: string }
>();
let artworkCacheBytes = 0;
// Identical artwork reads in flight share one upstream request.
const artworkInFlight = new Map<
  string,
  Promise<{ bytes: Uint8Array; contentType: string }>
>();

// Artwork fetches also share one global concurrency cap (VELV-215, v0.44.0
// audit lead). The artwork lane bounds misses per account (ARTWORK_BURST =
// 800), but one member can spend the whole burst on 800 distinct URLs at
// once, and every in-flight fetch buffers up to IMAGE_BYTE_CAP twice (stream
// chunks plus the concat copy in readBounded). Measured on the lead's
// loopback load test: 798 concurrent 8 MiB bodies pushed the server 1.7 GiB
// past baseline before most bodies finished streaming; realistic 1 MiB
// bodies alone cost ~0.3 GiB. Sixteen slots cap the transient worst case at
// ~2 × 16 × IMAGE_BYTE_CAP while a cold household page still fills in a
// wave. Joins (same URL) coalesce before they would queue, and the upstream
// deadline of a queued fetch starts only when its slot opens, so a slow host
// delays its own request, not unrelated lanes. ponytail: honor upstream
// concurrency hints per host instead of one global number if a real
// deployment shows a host starving another.
export const ARTWORK_FETCH_CONCURRENCY = 16;
const artworkSlots = { active: 0, waiters: [] as (() => void)[] };
// Pending bound for the queue those slots back (VELV-389): while a slow CDN
// host holds the slots, every new distinct miss parks a live client request
// in artworkSlots.waiters (gated hosts first in the dispatch wait), and the
// per-account miss lane bounds arrivals, not stack depth — several accounts
// plus hovering can pile up hundreds of waiters during a provider slowdown.
// The bound counts pure queue: the seat is taken at gate entry and released
// at slot admission, so in-flight fetches never hold one.
export const ARTWORK_PENDING_MAX = 64;
let artworkPending = 0;
async function withArtworkSlot<T>(
  run: () => Promise<T>,
  onAdmitted?: () => void,
): Promise<T> {
  while (artworkSlots.active >= ARTWORK_FETCH_CONCURRENCY) {
    const { promise, resolve } = Promise.withResolvers<void>();
    artworkSlots.waiters.push(resolve);
    await promise;
  }
  onAdmitted?.();
  artworkSlots.active += 1;
  try {
    return await run();
  } finally {
    artworkSlots.active -= 1;
    artworkSlots.waiters.shift()?.();
  }
}

// Runs run() after the origin's bounded dispatch wait (gated hosts only;
// ungated hosts resolve at once), so the wait holds no artwork slot
// (VELV-369): a TPDB poster burst queues on its own provider gate while
// another provider's artwork keeps its slots. The pending seat covers both
// waits and is taken before the first await, so admission is exact under
// the single-threaded event loop.
async function withArtworkGate<T>(
  origin: string,
  run: () => Promise<T>,
): Promise<T> {
  if (artworkPending >= ARTWORK_PENDING_MAX) {
    throw new AppError(
      503,
      "artwork_overloaded",
      "Too many artwork fetches are pending; retry shortly.",
    );
  }
  artworkPending += 1;
  let seated = true;
  try {
    await waitForProviderDispatch(origin);
    return await withArtworkSlot(run, () => {
      seated = false;
      artworkPending -= 1;
    });
  } finally {
    if (seated) artworkPending -= 1;
  }
}

/** Test seam: the suite reuses one fixture upstream per file; tests reset
 * between phases so cached reads never mask a scripted outage. */
export function resetMetaCache(): void {
  metaCache.clear();
  metaCacheBytes = 0;
  metaInFlight.clear();
  artworkCache.clear();
  artworkCacheBytes = 0;
  artworkInFlight.clear();
  tpdbTagNumbers.clear();
  counterpartMemo.clear();
  tagListingMemo.clear();
  tagListingWalk.clear();
  tagListingFailedAt.clear();
}

/** Test seam: the failure cooldown and the walk in flight are module state
 * the suite must assert without racing loopback reads (a joined walk masks
 * read counts). */
export function tagWalkStateForTest(provider: CatalogProvider): {
  coolingDown: boolean;
  walkInFlight: boolean;
} {
  return {
    coolingDown: tagWalkCooldownActive(provider),
    walkInFlight: tagListingWalk.has(provider),
  };
}

/** Learns the numeric filter key behind a TPDB tag uuid while rows map.
 * FIFO-capped: tag rows arrive on every listing, so the cap only bounds the
 * rare long tail of stale uuids. */
function recordTagPair(id: string, numeric: number): void {
  if (tpdbTagNumbers.size >= 10_000)
    tpdbTagNumbers.delete(tpdbTagNumbers.keys().next().value!);
  tpdbTagNumbers.set(
    `${process.env.TPDB_BASE_URL ?? ""}:${id.toLowerCase()}`,
    numeric,
  );
}

function isCacheable(service: Service, method: string, body: unknown): boolean {
  if (service !== "tpdb" && service !== "stashdb") return false;
  if (method === "GET") return true;
  // StashDB GraphQL reads arrive as POSTs; never cache a mutation. The
  // substring check can only over-reject (a read whose variables mention
  // "mutation" skips the cache), never serve stale writes.
  return (
    service === "stashdb" && !JSON.stringify(body ?? "").includes("mutation")
  );
}

function cachePut(key: string, bytes: Uint8Array): void {
  const previous = metaCache.get(key);
  if (previous) {
    metaCacheBytes -= previous.bytes.length;
    metaCache.delete(key);
  }
  metaCache.set(key, { at: Date.now(), bytes });
  metaCacheBytes += bytes.length;
  // The new entry sits last in insertion order, so it is never the victim.
  while (
    (metaCache.size > META_CACHE_MAX ||
      metaCacheBytes > META_CACHE_MAX_BYTES) &&
    metaCache.size > 1
  ) {
    const oldest = metaCache.keys().next().value!;
    metaCacheBytes -= metaCache.get(oldest)!.bytes.length;
    metaCache.delete(oldest);
  }
}

/** Test seam: the real held payload bytes (summed from the entries, not the
 * running counter) against the budget. */
export function metaCacheStateForTest(): {
  entries: number;
  bytes: number;
  budget: number;
} {
  let bytes = 0;
  for (const entry of metaCache.values()) bytes += entry.bytes.length;
  return { entries: metaCache.size, bytes, budget: META_CACHE_MAX_BYTES };
}

// A credential save/clear must take effect without a restart: the 10-minute
// TTL must never serve key A's cached payload to key B. Process-local keyed
// tags keep credentials out of cache keys and separate credential payloads.

function metaCacheKey(
  service: Service,
  method: string,
  baseUrl: string,
  path: string,
  token: string,
  body: unknown,
): string {
  return `${service} ${method} ${baseUrl}${path} ${credentialTag(token, "metadata-cache")} ${JSON.stringify(body ?? null)}`;
}

// Cache-aware read for TPDB/StashDB. timeoutMs and cacheTtlMs are internal/
// test knobs; callers use the 15s default and the 10-minute metadata TTL.
export async function requestJson<T>(
  baseUrl: string,
  path: string,
  token: string,
  options: {
    method?: string;
    body?: unknown;
    service?: Service;
    timeoutMs?: number;
    cacheTtlMs?: number;
    /** Live checks (credential verification) must reach the upstream: no
     * cached hit, no stale-on-error fallback, no cache write. */
    bypassCache?: boolean;
    /** True keeps the TPDB challenge hook from serving the solver-fetched
     * body as a last resort: the merge target lookup takes none. */
    noSolverBody?: boolean;
    validate?: (parsed: unknown) => void;
  } = {},
): Promise<T> {
  const service = options.service ?? "jellyfin";
  const method = options.method ?? "GET";
  const ttl = options.cacheTtlMs ?? META_CACHE_TTL_MS;
  // ttl only governs fresh-hit refresh; 0 means "always revalidate", and the
  // stale-on-error fallback still applies.
  const cacheable =
    options.bypassCache !== true && isCacheable(service, method, options.body);
  const key = cacheable
    ? metaCacheKey(service, method, baseUrl, path, token, options.body)
    : "";
  const hit = cacheable ? metaCache.get(key) : undefined;
  if (hit && Date.now() - hit.at < ttl) return parseJson<T>(hit.bytes, service);
  try {
    let pending = cacheable ? metaInFlight.get(key) : undefined;
    if (pending === undefined) {
      pending = requestJsonBytes(baseUrl, path, token, {
        service,
        method,
        body: options.body,
        timeoutMs: options.timeoutMs,
        noSolverBody: options.noSolverBody,
      }).then((bytes) => {
        // A body that fails to parse — or a service's semantic check, e.g.
        // StashDB GraphQL errors — must never become the fresh shared cache
        // entry: the previous good payload stays the stale-on-error fallback.
        const parsed = parseJson<unknown>(bytes, service);
        options.validate?.(parsed);
        return bytes;
      });
      if (cacheable) {
        const own = pending;
        metaInFlight.set(key, own);
        own
          .then(
            (bytes) => cachePut(key, bytes),
            () => {},
          )
          .finally(() => {
            if (metaInFlight.get(key) === own) metaInFlight.delete(key);
          });
      }
    }
    const bytes = await pending;
    return parseJson<T>(bytes, service);
  } catch (error) {
    // Only flaky infrastructure justifies stale data: an outage or timeout
    // serves the last good payload instead of erroring a shelf. Authoritative
    // answers (404, 401, malformed) always surface.
    const staleWorthy =
      error instanceof AppError &&
      (error.code === "upstream_unavailable" ||
        error.code === "upstream_timeout");
    if (hit && staleWorthy) return parseJson<T>(hit.bytes, service);
    throw error;
  }
}

/** Only the Settings-stored credential — never the environment fallback.
 * The rejected-key auto-clear fingerprints exactly this value and the
 * guarded clear compares against it, so the guard reads the same source
 * the probe used instead of re-implementing credential()'s precedence
 * (and drifting from it, as providerConfigured's doc already warns). */
export function storedProviderCredential(
  provider: "tpdb" | "stashdb",
): string | undefined {
  const stored = getConfig()?.providers;
  const value =
    provider === "tpdb" ? stored?.tpdbApiToken : stored?.stashdbApiKey;
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/** Opaque process-local echo token for the rejected-key auto-clear: 32 hex
 * characters from a keyed tag. A restart or another process invalidates it,
 * so an old probe cannot authorize a clear. The token never carries the key. */
export function credentialFingerprint(key: string): string {
  return credentialTag(key, "guarded-provider-clear").slice(0, 32);
}

/** Compare-and-set for the rejected-key auto-clear: a guarded clear may
 * delete only a stored credential that still matches the fingerprint its
 * failed check carried. Nothing stored allows the write (the clear is a
 * no-op either way), as does an unguarded manual clear. The fingerprint
 * function is injected so tests can use an identity oracle. */
export function rejectedKeyClearAllowed(input: {
  stored: string | undefined;
  expect: string;
  fingerprint: (key: string) => string;
}): boolean {
  if (input.stored === undefined) return true;
  return input.fingerprint(input.stored) === input.expect;
}

function credential(provider: "tpdb" | "stashdb"): string | undefined {
  const env =
    provider === "tpdb"
      ? process.env.TPDB_API_TOKEN
      : process.env.STASHDB_API_KEY;
  const value = storedProviderCredential(provider) ?? env;
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/** Whether the provider holds a usable credential: a Settings-saved value or
 * the environment fallback, non-empty. The discovery cache fingerprint folds
 * configured-ness into its keys; it calls this instead of re-implementing
 * the credential() precedence, so the two can never drift. */
export function providerConfigured(provider: "tpdb" | "stashdb"): boolean {
  return credential(provider) !== undefined;
}

// Provider API roots: an environment override applies only when it is a
// non-empty string; otherwise the provider default applies.
function envBaseUrl(
  name: "TPDB_BASE_URL" | "STASHDB_BASE_URL" | "TPDB_SITE_URL",
  fallback: string,
): string {
  const value = process.env[name];
  return typeof value === "string" && value.trim() !== "" ? value : fallback;
}

/** TPDB's website root: merges exist only as a website form, never in the
 * public API (VELV-288). */
export function tpdbSiteUrl(): string {
  return envBaseUrl("TPDB_SITE_URL", "https://theporndb.net");
}

export function tpdbCredential(): string {
  const token = credential("tpdb");
  if (token === undefined) throw notConfigured("tpdb");
  return token;
}

export function tpdbGet<T>(
  path: string,
  bypassCache = false,
  tokenOverride?: string,
  opts?: { noSolverBody?: boolean },
): Promise<T> {
  const token = tokenOverride ?? credential("tpdb");
  if (token === undefined) {
    throw notConfigured("tpdb");
  }
  const base = envBaseUrl("TPDB_BASE_URL", "https://api.theporndb.net");
  return requestJson<T>(base, path, token, {
    service: "tpdb",
    bypassCache,
    noSolverBody: opts?.noSolverBody,
  });
}

function notConfigured(provider: "tpdb" | "stashdb"): AppError {
  return new AppError(
    503,
    "provider_not_configured",
    `${provider === "tpdb" ? "TPDB" : "StashDB"} credentials are not configured.`,
  );
}

// gqlgen (stash-box) answers a failed resolver with HTTP 200, partial data
// and a non-empty errors array: { data: { findScene: null }, errors: [...] }.
// A null/missing data object — a failed non-null root field zeroes the whole
// object (queryScenes, queryTags are non-null types) and a request-level
// error omits it — and a null dataKey beside errors are outages, never
// authoritative absence: named here, before the body can be cached, so the
// next read re-requests instead of replaying the error for the whole TTL. A
// null dataKey WITHOUT errors stays the documented absence signal for find*
// queries. Errors beside a POPULATED dataKey are failures elsewhere in the
// document: the requested record resolved, so the partial payload is used.
function stashGraphQlFailureError(errors: unknown): AppError {
  const first = Array.isArray(errors)
    ? (errors[0] as { message?: unknown } | undefined)
    : undefined;
  // stash-box message text is lower-trust upstream content and this AppError
  // message is the client-facing wire text: flatten control characters and
  // cap the length before it leaves the server.
  const detail =
    typeof first?.message === "string" && first.message !== ""
      ? `: ${first.message.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 200)}`
      : "";
  return new AppError(
    502,
    "upstream_bad_response",
    `StashDB reported a GraphQL failure${detail}`,
  );
}

function rejectStashGraphQlFailure(parsed: unknown, dataKey: string): void {
  if (parsed === null || typeof parsed !== "object") return;
  const body = parsed as {
    data?: Record<string, unknown> | null;
    errors?: unknown;
  };
  if (body.data === null || body.data === undefined) {
    throw stashGraphQlFailureError(body.errors);
  }
  const value = body.data[dataKey];
  if (value !== null && value !== undefined) return;
  if (Array.isArray(body.errors) && body.errors.length > 0) {
    throw stashGraphQlFailureError(body.errors);
  }
}

async function stashQuery(
  query: string,
  variables: Record<string, unknown>,
  dataKey: string,
  bypassCache = false,
  tokenOverride?: string,
): Promise<unknown> {
  const token = tokenOverride ?? credential("stashdb");
  if (token === undefined) {
    throw notConfigured("stashdb");
  }
  const base = envBaseUrl("STASHDB_BASE_URL", "https://stashdb.org");
  const body = await requestJson<{
    data?: Record<string, unknown> | null;
    errors?: unknown;
  }>(base, "/graphql", token, {
    service: "stashdb",
    method: "POST",
    bypassCache,
    body: { query, variables },
    // The GraphQL verdict must land before the body is cached, or an error
    // body becomes the fresh shared entry for the whole TTL.
    validate: (parsed) => rejectStashGraphQlFailure(parsed, dataKey),
  });
  // HTTP-level failures (401 auth, 422 schema, 5xx outage) already surfaced
  // by the transport with upstreamStatus. A null/missing data object and a
  // null dataKey beside GraphQL errors already surfaced as
  // upstream_bad_response before caching; what reaches here is a clean body,
  // partial data whose errors sit beside a populated dataKey, or a null
  // dataKey with no errors — the documented authoritative-absence signal for
  // find* queries.
  return stashDataValue(body, dataKey);
}

function stashDataValue(body: unknown, dataKey: string): unknown {
  const data =
    body !== null && typeof body === "object"
      ? (body as { data?: Record<string, unknown> | null }).data
      : undefined;
  if (data === null || data === undefined) {
    throw new AppError(
      502,
      "upstream_bad_response",
      "StashDB returned an unusable response.",
    );
  }
  const value = data[dataKey];
  return value === undefined ? null : value;
}

// StashDB's API rules (https://discourse.stashapp.cc/t/rules-for-api-access/21336,
// read 2026-11-26) cap clients at 60 requests per minute and publish no
// field or complexity cap, so concurrent same-operation lookups share one
// POST of aliased fields (s0: findStudio(id: $id0) {…} s1: …). A discover
// board used to send one request per studio and per tag. Each alias answer
// lands in the per-item meta-cache entry the single query writes, so a later
// single read is a cache hit. ponytail: fixed chunk size; tune it only if
// stash-box ever publishes a query complexity limit.
export const STASH_BATCH_CHUNK = 25;

type StashBatchItem = {
  variables: Record<string, unknown>;
  resolve: (bytes: Uint8Array) => void;
  reject: (error: unknown) => void;
};
type StashBatch = {
  query: string;
  dataKey: string;
  base: string;
  token: string;
  items: StashBatchItem[];
};
// Keyed by query, endpoint and credential: one tick's lookups of one
// operation flush together on the next macrotask.
const stashBatches = new Map<string, StashBatch>();

/** stashQuery for one `query(<params>) { <one root field> }` read, batched
 * with the same operation's other lookups of this tick. Same answers, same
 * errors and the same cache entries as stashQuery. */
async function stashBatchedQuery(
  query: string,
  variables: Record<string, unknown>,
  dataKey: string,
): Promise<unknown> {
  const token = credential("stashdb");
  if (token === undefined) throw notConfigured("stashdb");
  const base = envBaseUrl("STASHDB_BASE_URL", "https://stashdb.org");
  const key = metaCacheKey("stashdb", "POST", base, "/graphql", token, {
    query,
    variables,
  });
  const hit = metaCache.get(key);
  // A fresh hit or an identical read in flight: the single path answers
  // from the cache or joins.
  if (
    (hit !== undefined && Date.now() - hit.at < META_CACHE_TTL_MS) ||
    metaInFlight.has(key)
  ) {
    return stashQuery(query, variables, dataKey);
  }
  const group = `${dataKey} ${base} ${credentialTag(token, "metadata-cache")} ${query}`;
  let batch = stashBatches.get(group);
  if (batch === undefined) {
    const created: StashBatch = { query, dataKey, base, token, items: [] };
    batch = created;
    stashBatches.set(group, created);
    setTimeout(() => {
      stashBatches.delete(group);
      void flushStashBatch(created);
    }, 0);
  }
  const { promise, resolve, reject } = Promise.withResolvers<Uint8Array>();
  batch.items.push({ variables, resolve, reject });
  metaInFlight.set(key, promise);
  promise
    .then(
      (bytes) => cachePut(key, bytes),
      () => {},
    )
    .finally(() => {
      if (metaInFlight.get(key) === promise) metaInFlight.delete(key);
    });
  let bytes: Uint8Array;
  try {
    bytes = await promise;
  } catch (error) {
    // The single path's stale-on-error rule: only an outage or a timeout
    // serves the last good payload.
    const staleWorthy =
      error instanceof AppError &&
      (error.code === "upstream_unavailable" ||
        error.code === "upstream_timeout");
    if (hit === undefined || !staleWorthy) throw error;
    bytes = hit.bytes;
  }
  return stashDataValue(parseJson<unknown>(bytes, "stashdb"), dataKey);
}

async function flushStashBatch(batch: StashBatch): Promise<void> {
  for (let at = 0; at < batch.items.length; at += STASH_BATCH_CHUNK) {
    const chunk = batch.items.slice(at, at + STASH_BATCH_CHUNK);
    try {
      await sendStashChunk(batch, chunk);
    } catch (error) {
      // An HTTP-level failure (or an unusable body) fails the whole chunk.
      for (const item of chunk) item.reject(error);
    }
  }
}

async function sendStashChunk(
  batch: StashBatch,
  chunk: StashBatchItem[],
): Promise<void> {
  const { query, dataKey, base, token } = batch;
  if (chunk.length === 1) {
    // A lone lookup sends the plain single query.
    const item = chunk[0]!;
    const bytes = await requestJsonBytes(base, "/graphql", token, {
      service: "stashdb",
      method: "POST",
      body: { query, variables: item.variables },
    });
    try {
      rejectStashGraphQlFailure(parseJson<unknown>(bytes, "stashdb"), dataKey);
      item.resolve(bytes);
    } catch (error) {
      item.reject(error);
    }
    return;
  }
  const shape = /^query\(([^)]*)\) \{ (.*) \}$/s.exec(query);
  if (shape === null) {
    throw new Error("stashBatchedQuery needs `query(<params>) { <field> }`.");
  }
  const indexed = (text: string, i: number) =>
    text.replace(/\$(\w+)/g, (_, name: string) => `$${name}${i}`);
  const document = `query(${chunk.map((_, i) => indexed(shape[1]!, i)).join(", ")}) { ${chunk.map((_, i) => `s${i}: ${indexed(shape[2]!, i)}`).join(" ")} }`;
  const variables = Object.fromEntries(
    chunk.flatMap((item, i) =>
      Object.entries(item.variables).map(([name, value]) => [
        `${name}${i}`,
        value,
      ]),
    ),
  );
  const parsed = parseJson<{
    data?: Record<string, unknown> | null;
    errors?: unknown;
  } | null>(
    await requestJsonBytes(base, "/graphql", token, {
      service: "stashdb",
      method: "POST",
      body: { query: document, variables },
    }),
    "stashdb",
  );
  if (
    parsed === null ||
    typeof parsed !== "object" ||
    parsed.data === null ||
    typeof parsed.data !== "object"
  ) {
    // No data object at all: a request-level failure for every alias.
    throw stashGraphQlFailureError(parsed?.errors);
  }
  const data = parsed.data;
  const errors: unknown[] = Array.isArray(parsed.errors) ? parsed.errors : [];
  chunk.forEach((item, i) => {
    const alias = `s${i}`;
    // An error belongs to an alias by its path; a path-less error is
    // request-level and counts for every alias.
    const own = errors.filter((error) => {
      const path = (error as { path?: unknown } | null)?.path;
      return !Array.isArray(path) || path[0] === alias;
    });
    const single = {
      data: { [dataKey]: data[alias] ?? null },
      ...(own.length > 0 ? { errors: own } : {}),
    };
    try {
      rejectStashGraphQlFailure(single, dataKey);
    } catch (error) {
      item.reject(error);
      return;
    }
    item.resolve(new TextEncoder().encode(JSON.stringify(single)));
  });
}

// --- artwork: provider-hosted images only; originals memory-cached for a
// day, resized variants stored on disk under the data dir per operator
// approval (VELV-169, 2026-11-15); never sends credentials, never follows
// redirects ---

const PROXYABLE_IMAGE_TYPES: Record<string, true> = {
  "image/jpeg": true,
  "image/png": true,
  "image/webp": true,
  "image/gif": true,
  "image/avif": true,
  // StashDB serves several studio logos as SVG (verified live 2026-09-21).
  // Vector markup is active content, so the proxy route serves every artwork
  // response script-less, sandboxed and as an attachment.
  "image/svg+xml": true,
};

const IMAGE_BYTE_CAP = 8 * 1024 * 1024;

/** Fetch artwork bytes for a URL previously seen on a validated provider
 * record. Never sends provider credentials, never follows redirects (the
 * transport errors on 3xx). Successful image responses are cached in process
 * memory for a day (Seerr's default for hosts without max-age); originals
 * are never written to disk — a `width` request instead returns a resized
 * WebP variant from the on-disk store (artwork-store.ts) plus `hash`, the
 * lowercase sha256 of the source bytes. `onMiss` runs synchronously when and
 * only when an upstream fetch is about to start — once per coalesced burst,
 * never on a cache hit or an in-flight join — so callers can bound their
 * upstream fetches. `isVariant` is true only when the bytes are that stored
 * WebP variant; a no-upscale passthrough or an unreadable source hands back
 * the source bytes unchanged. */
export async function fetchProviderArtwork(
  url: string,
  options: {
    timeoutMs?: number;
    sizeLimit?: number;
    width?: ArtworkWidth;
    onMiss?: () => void;
  } = {},
): Promise<{
  bytes: Uint8Array;
  contentType: string;
  hash?: string;
  isVariant?: boolean;
}> {
  // Validation always runs, even on a cache hit: the cache key is only as
  // trustworthy as the gate that fed it.
  const check = isProviderImageUrl(url);
  if (!check.ok) {
    throw new AppError(
      400,
      "invalid_artwork_url",
      `Rejected artwork URL: ${check.reason}.`,
    );
  }
  const u = new URL(url);
  const key = u.origin + u.pathname;
  // An off-ladder width is a caller bug, not an upstream condition: reject
  // before any fetch, exactly like the URL gate above.
  const width = options.width;
  if (width !== undefined && !isArtworkWidth(width)) {
    throw new AppError(
      400,
      "invalid_artwork_width",
      `Rejected artwork width: ${width}.`,
    );
  }
  // Disk shortcut for width requests: a fresh url → hash index entry plus a
  // fresh variant file serve a restart without an upstream fetch. sizeLimit
  // callers bypass the caches deliberately for exactness, so they skip it.
  if (width !== undefined && options.sizeLimit === undefined) {
    const stored = lookupArtworkVariant(key, width);
    if (stored) return stored;
  }
  // A custom sizeLimit narrows what this caller accepts; a cached entry
  // fetched at the default cap could exceed it, so such calls bypass the
  // cache (test callers and explicit limits stay exact).
  const fetchOnce = async (): Promise<{
    bytes: Uint8Array;
    contentType: string;
  }> => {
    const { bytes, contentType } = await requestBytes(
      u.origin,
      u.pathname,
      "",
      {
        service: check.service,
        timeoutMs: options.timeoutMs,
        sizeLimit: options.sizeLimit ?? IMAGE_BYTE_CAP,
      },
    );
    const mime = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
    if (PROXYABLE_IMAGE_TYPES[mime] !== true) {
      // Only verified images are ever cached; errors never enter the cache.
      throw new AppError(
        502,
        "upstream_bad_response",
        "Artwork content type is not an image.",
      );
    }
    // The cache budget counts body bytes, so an empty body would cache a row
    // that costs nothing; member-chosen keys could then grow the cache
    // without bound. An empty body is no image either way.
    if (bytes.length === 0) {
      throw new AppError(
        502,
        "upstream_bad_response",
        "Artwork response is empty.",
      );
    }
    return { bytes, contentType };
  };

  // Width requests derive a disk variant from the resolved source and, after
  // every derivation — stored variant, passthrough or degrade — remember the
  // url → hash index entry so a restart can skip the source fetch. The index
  // is only an optimization, so remembering is best-effort by contract.
  const derive = async (source: {
    bytes: Uint8Array;
    contentType: string;
  }): Promise<{
    bytes: Uint8Array;
    contentType: string;
    hash?: string;
    isVariant?: boolean;
  }> => {
    if (width === undefined) return source;
    const variant = await artworkVariantFor(source, width);
    rememberArtworkVariant(key, variant.hash);
    return variant;
  };

  if (options.sizeLimit !== undefined) return derive(await fetchOnce());

  const hit = artworkCache.get(key);
  if (hit && Date.now() - hit.at < ARTWORK_CACHE_TTL_MS) {
    return derive(hit);
  }
  if (hit) {
    artworkCacheBytes -= hit.bytes.length;
    artworkCache.delete(key);
  }
  const inFlight = artworkInFlight.get(key);
  if (inFlight) return derive(await inFlight);
  // Exactly one caller per coalesced burst reaches this synchronous window,
  // so onMiss charges once per upstream fetch; hits and joins never do.
  options.onMiss?.();
  // The fetch itself then queues on the global artwork slot cap; every
  // joiner of the same URL awaits the one pending promise below. The
  // bounded dispatch wait for gated hosts runs before the slot cap, so a
  // waiting poster burst holds no slot (VELV-369).
  const pending = withArtworkGate(u.origin, fetchOnce)
    .then((entry) => {
      artworkCache.set(key, { at: Date.now(), ...entry });
      artworkCacheBytes += entry.bytes.length;
      // ponytail: fixed TTL (Seerr's no-max-age default) and FIFO eviction of
      // oldest entries until the new one fits; honor upstream max-age if
      // images go stale. Originals stay memory-only and reset on restart.
      while (
        artworkCacheBytes > ARTWORK_CACHE_MAX_BYTES &&
        artworkCache.size > 1
      ) {
        const oldest = artworkCache.keys().next().value!;
        artworkCacheBytes -= artworkCache.get(oldest)!.bytes.length;
        artworkCache.delete(oldest);
      }
      return entry;
    })
    .finally(() => artworkInFlight.delete(key));
  artworkInFlight.set(key, pending);
  if (width !== undefined) {
    // One upstream fetch feeds every width: joins share the source promise
    // above, then each caller reads or generates its own disk variant.
    return derive(await pending);
  }
  return pending;
}

// --- public interface ---

export type ProviderVerification =
  | { provider: "tpdb" | "stashdb"; configured: false }
  | {
      provider: "tpdb" | "stashdb";
      configured: true;
      verified: true;
      account: string;
    };

/** One cheap authenticated read-only call: TPDB GET /user, StashDB `me`.
 * Not-configured is returned, never faked; outages and auth failures throw
 * AppError so callers never confuse them with an empty catalog. The call
 * bypasses the metadata cache: a cached or stale-on-error identity would
 * report a dead key or an outage as verified. Only the admin credential
 * routes call it; /api/me reads providerConfigured() instead, so the shell
 * never waits on this round trip. */
export async function getProviderStatus(
  provider: "tpdb" | "stashdb",
  keyOverride?: string,
): Promise<ProviderVerification> {
  try {
    if (provider === "tpdb") {
      const res = await tpdbGet<{ data?: { name?: unknown } }>(
        "/user",
        true,
        keyOverride,
      );
      const name = cleanString(res?.data?.name, 120);
      return {
        provider,
        configured: true,
        verified: true,
        account: name ?? "unknown",
      };
    }
    const res = (await stashQuery(
      "query { me { id name roles } }",
      {},
      "me",
      true,
      keyOverride,
    )) as { name?: unknown } | null;
    if (res === null || typeof res !== "object") {
      throw new AppError(
        502,
        "upstream_bad_response",
        "StashDB returned an unusable identity response.",
      );
    }
    const name = cleanString(res.name, 120);
    return {
      provider,
      configured: true,
      verified: true,
      account: name ?? "unknown",
    };
  } catch (err) {
    // Not-configured is returned, never thrown: callers distinguish it from
    // outages and auth failures, which still surface as AppError.
    if (err instanceof AppError && err.code === "provider_not_configured") {
      return { provider, configured: false };
    }
    throw err;
  }
}

/** Normalized sort vocabulary. Only orders the providers genuinely implement
 * appear here; the page surfaces the exact upstream order that was applied.
 * The vocabulary and per-provider+kind membership live in the shared
 * SORT_CAPABILITIES table (lib/sorts.ts) — this alias keeps the historical
 * export name. */
export type CatalogSortKey = SortKey;

export type CatalogSortDirection = "asc" | "desc";

interface AppliedSort {
  key: CatalogSortKey;
  /** Absent only for TPDB relevance, which has no direction upstream. */
  direction?: CatalogSortDirection;
  /** The exact upstream order token that was sent. */
  upstream: string;
}

/** Resolves a requested sort for a provider+kind to the exact upstream order.
 * Which orders exist per provider+kind comes from the shared SORT_CAPABILITIES
 * table (lib/sorts.ts); the upstream tokens are provider wire facts and stay
 * here. Throws the explicit invalid-query error for any order the provider
 * does not implement — trending and popularity are StashDB scene-only; TPDB
 * has neither. TPDB recency maps to release recency (recently_released /
 * former_released); its created/updated RECORD orders are deliberately not
 * aliased onto release recency. */
export function resolveSort(
  provider: CatalogProvider,
  kind: MediaKind,
  sort: CatalogSortKey,
  direction?: CatalogSortDirection,
): AppliedSort {
  if (kind !== "movie" && kind !== "scene") {
    throw new AppError(
      400,
      "invalid_search",
      "Sorts apply to movie and scene search only.",
    );
  }
  const spec = sortSpec(provider, kind, sort);
  if (provider === "tpdb") {
    if (spec === undefined) {
      throw new AppError(
        400,
        "invalid_search",
        `TPDB implements no ${sort} order; only relevance, recency, and duration exist.`,
      );
    }
    if (sort === "relevance") {
      if (direction !== undefined) {
        throw new AppError(
          400,
          "invalid_search",
          "TPDB relevance order takes no direction.",
        );
      }
      return { key: sort, upstream: "most_relevant" };
    }
    const dir = direction ?? "desc";
    if (sort === "recency") {
      return {
        key: sort,
        direction: dir,
        upstream: dir === "desc" ? "recently_released" : "former_released",
      };
    }
    return {
      key: sort,
      direction: dir,
      upstream: dir === "desc" ? "duration_desc" : "duration_asc",
    };
  }
  if (kind !== "scene") {
    throw new AppError(
      400,
      "invalid_search",
      "StashDB has no movie entity; sorts apply to scene search only.",
    );
  }
  if (spec === undefined) {
    throw new AppError(
      400,
      "invalid_search",
      `StashDB implements no ${sort} order for scenes; relevance and recency are TPDB-only.`,
    );
  }
  // The spec lookup above guarantees the key.
  const upstream = STASHDB_SCENE_ORDER[sort]!;
  return { key: sort, direction: direction ?? "desc", upstream };
}

/** StashDB scene query sort values, keyed by the shared SortKey vocabulary. */
const STASHDB_SCENE_ORDER: Partial<Record<CatalogSortKey, string>> = {
  title: "TITLE",
  date: "DATE",
  duration: "DURATION",
  trending: "TRENDING",
  popularity: "POPULARITY",
  created: "CREATED_AT",
  updated: "UPDATED_AT",
};

/** Paged search query. Filters are explicit per provider+kind; combinations
 * the upstream cannot express are rejected rather than silently ignored.
 * `performer` on tpdb movie/scene is the canonical TPDB performer UUID and
 * switches to the filmography route (paging only there); on a stashdb scene
 * it uses the performers INCLUDES criterion. `studio` filters by the
 * provider's own studio id (TPDB resolves a site UUID to its numeric
 * site_id; StashDB uses the studios INCLUDES criterion); `tags`/`tagsAll`/
 * `tagsExclude` stay provider-native tag ids. `sort`/`direction` map through
 * resolveSort to each provider's real orders — unsupported combinations
 * throw. Studio and performer searches take no filters. */
export type CatalogSearchQuery =
  | {
      provider: "tpdb";
      kind: "movie";
      query?: string;
      year?: number;
      performer?: string;
      studio?: string;
      tags?: string[];
      tagsAll?: string[];
      /** Bounded release-date filter, TPDB-native `date` + `date_operation`.
       * Only the operator strings TPDB actually accepts are exposed (<=, <, =,
       * >, >= verified live 2026-09-11; word forms are upstream 422). Rejected
       * explicitly for every other provider+kind; StashDB scenes carry their
       * own native date criterion (see the stashdb scene variant). */
      releaseDate?: {
        cutoff: string;
        operation: ReleaseDateOperation;
      };
      sort?: CatalogSortKey;
      direction?: CatalogSortDirection;
      page?: number;
      perPage?: number;
    }
  | {
      provider: "tpdb";
      kind: "scene";
      query?: string;
      year?: number;
      performer?: string;
      studio?: string;
      tags?: string[];
      tagsAll?: string[];
      releaseDate?: {
        cutoff: string;
        operation: ReleaseDateOperation;
      };
      sort?: CatalogSortKey;
      direction?: CatalogSortDirection;
      page?: number;
      perPage?: number;
    }
  | {
      provider: "tpdb";
      kind: "performer";
      query: string;
      page?: number;
      perPage?: number;
    }
  | {
      provider: "tpdb";
      kind: "studio";
      query: string;
      page?: number;
      perPage?: number;
    }
  | {
      provider: "stashdb";
      kind: "scene";
      query?: string;
      performer?: string;
      /** Any-of performer inclusion (INCLUDES) for the starred-performers
       * browse filter: multiple ids, never combined with `performer`. */
      performers?: string[];
      /** All-of performer inclusion (INCLUDES_ALL) flipping `performers` to
       * the browse "all of" mode. The field is schema-legal on
       * MultiIDCriterionInput but its INCLUDES_ALL modifier has never been
       * live-checked against StashDB — treat upstream rejection of the
       * combination as a provider outage, not a parsed 400. */
      performerAll?: boolean;
      studio?: string;
      /** Exact-mode multi-studio criterion (studios INCLUDES): every known
       * id in ONE query, so disjoint site lists keep exact summed totals.
       * Mutually exclusive with `studio` — one criterion per query. */
      studios?: string[];
      /** Only real on a StashDB scene search paired with `studio`. Omitted or
       * "exact" keeps the studios INCLUDES criterion (this studio only);
       * "withChildren" issues the parentStudio criterion instead so scenes
       * living under child studios are included. Rejected for TPDB (no
       * equivalent criterion), other kinds, or a missing studio. */
      studioMode?: "exact" | "withChildren";
      /** Any-of tag inclusion (INCLUDES): kept for internal related-title
       * candidate retrieval, not user-facing AND browsing. */
      tags?: string[];
      /** All-of tag inclusion (INCLUDES_ALL, verified live 2026-09-21): the
       * native AND criterion user-facing browsing uses. Mutually exclusive
       * with `tags` and `tagsExclude` — one criterion per query. */
      tagsAll?: string[];
      tagsExclude?: string[];
      /** Bounded release-date filter on the native `date`
       * DateCriterionInput. Same shape and operator strings as TPDB;
       * StashDB exposes only EQUALS/GREATER_THAN/LESS_THAN modifiers (no
       * inclusive forms), so the inclusive day operations shift the ISO
       * cutoff by one day — exact at the provider's date granularity.
       * Unsupported modifiers are never emitted. */
      releaseDate?: {
        cutoff: string;
        operation: ReleaseDateOperation;
      };
      sort?: CatalogSortKey;
      direction?: CatalogSortDirection;
      page?: number;
      perPage?: number;
    }
  | { provider: "stashdb"; kind: "performer"; query: string }
  | { provider: "stashdb"; kind: "studio"; query: string };
/** TPDB date_operation values verified live 2026-09-11 on /movies and
 * /scenes: only these operator strings; every word form (lte, before, ...)
 * is an upstream 422. `date` without an operation is an exact-match filter,
 * so the route and this provider always emit the pair together. */
export type ReleaseDateOperation = "<" | "<=" | "=" | ">" | ">=";

const RELEASE_DATE_OPS: readonly ReleaseDateOperation[] = [
  "<",
  "<=",
  "=",
  ">",
  ">=",
];

function isReleaseDateOperation(v: unknown): v is ReleaseDateOperation {
  return (
    typeof v === "string" &&
    RELEASE_DATE_OPS.some((operation) => operation === v)
  );
}

/** Validates the bounded release-date filter: a real calendar cutoff date
 * paired with an upstream-accepted operation. Anything else is an explicit
 * 400, never a silently dropped bound. */
function cleanReleaseDate(
  v: unknown,
): { cutoff: string; operation: ReleaseDateOperation } | undefined {
  if (v === undefined) return undefined;
  const raw =
    typeof v === "object" && v !== null
      ? (v as Record<string, unknown>)
      : undefined;
  const cutoff = raw?.cutoff;
  const operation = raw?.operation;
  if (!isIsoDate(cutoff) || !isReleaseDateOperation(operation)) {
    throw new AppError(
      400,
      "invalid_search",
      "releaseDate requires an ISO cutoff date (YYYY-MM-DD) and an operation of <, <=, =, >, or >=.",
    );
  }
  return { cutoff, operation };
}

/** StashDB DateCriterionInput exposes no inclusive modifiers (verified live
 * 2026-09-21: EQUALS/GREATER_THAN/LESS_THAN only). The inclusive ISO-day
 * operations shift the cutoff by one day — exact at the provider's date
 * granularity — so no unsupported modifier ever reaches the wire. */
const STASH_DATE_MODIFIERS: Record<
  ReleaseDateOperation,
  { modifier: "EQUALS" | "GREATER_THAN" | "LESS_THAN"; days: number }
> = {
  "=": { modifier: "EQUALS", days: 0 },
  ">": { modifier: "GREATER_THAN", days: 0 },
  ">=": { modifier: "GREATER_THAN", days: -1 },
  "<": { modifier: "LESS_THAN", days: 0 },
  "<=": { modifier: "LESS_THAN", days: 1 },
};

function shiftIsoDate(date: string, days: number): string {
  const t = new Date(`${date}T00:00:00.000Z`);
  t.setUTCDate(t.getUTCDate() + days);
  return t.toISOString().slice(0, 10);
}

export interface CatalogSearchPage {
  provider: "tpdb" | "stashdb";
  kind: "movie" | "scene" | "performer" | "studio";
  page: number;
  perPage: number;
  /** Present only when the query requested a sort: the exact order the
   * provider applied, so shelves can be labeled truthfully. */
  sort?: AppliedSort;
  /** True only when the provider offers a real next page. */
  hasMore: boolean;
  /** Present only when the provider's count is genuinely real — an attested
   * zero included. TPDB's fake 10000 cap surfaces as totalCountKnown: false
   * with no total. */
  total?: number;
  totalCountKnown: boolean;
  /** True only when the merge-filter walk broke on its MERGE_PAGE_WALKS cap
   * with no row kept while upstream continuation was still attested:
   * visible titles exist past the cap, so the empty page is a truncation,
   * never an attested end. */
  mergeWalkCapped?: boolean;
  items: CatalogDetail[];
}

const DEFAULT_PER_PAGE = 24;
const TPDB_FAKE_TOTAL = 10000;
// Merged rows must not strand later visible pages: the most extra upstream
// fetches one searchCatalog call may spend walking past an emptied page.
const MERGE_PAGE_WALKS = 5;
// ponytail: the walked page number is per searchCatalog call. A browse query
// that aggregates several streams replays a consumed window when the client's
// continuation lands on a stream whose merge walk already advanced past it;
// mergePageItems dedupes, so the grid stays honest but may stop early on that
// surface. A grouped cursor shared across streams is the upgrade path.

function cleanQueryTerm(v: unknown): string | undefined {
  return cleanString(v, 200);
}

function requireTpdbPerformerId(v: unknown): string {
  if (!isUuid(v)) {
    throw new AppError(
      400,
      "invalid_reference",
      "TPDB filmography requires a canonical TPDB performer UUID.",
    );
  }
  return v;
}

function requireStashPerformerId(v: unknown): string {
  if (!isUuid(v)) {
    throw new AppError(
      400,
      "invalid_reference",
      "StashDB scene filters require a StashDB performer UUID.",
    );
  }
  return v;
}

function requireStashStudioId(v: unknown): string {
  if (!isUuid(v)) {
    throw new AppError(
      400,
      "invalid_reference",
      "StashDB scene studio filters require a StashDB studio UUID.",
    );
  }
  return v;
}

/** Tag filter ids stay provider-native: UUIDs on both providers, deduplicated,
 * capped. An empty array is a no-op filter, not an unsupported one. */
function cleanTagIds(
  v: unknown,
  provider: "TPDB" | "StashDB",
): string[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v)) {
    throw new AppError(
      400,
      "invalid_search",
      `Tag filters must be arrays of ${provider} tag UUIDs.`,
    );
  }
  const ids: string[] = [];
  for (const entry of v.slice(0, TAG_FILTER_ID_CAP)) {
    const s = cleanString(entry, 64);
    if (s === undefined || !isUuid(s)) {
      throw new AppError(
        400,
        "invalid_search",
        `${provider} tag filters require ${provider} tag UUIDs.`,
      );
    }
    if (!ids.includes(s)) ids.push(s);
  }
  return ids.length > 0 ? ids : undefined;
}

/** Runtime guard for variants whose type already omits filter fields: JSON
 * callers can smuggle fields in, and an unsupported filter must never be
 * silently dropped. */
function rejectUnusedFilters(
  raw: Record<string, unknown>,
  message: string,
): void {
  for (const field of [
    "studio",
    "tags",
    "tagsAll",
    "tagsExclude",
    "sort",
    "direction",
  ]) {
    if (raw[field] !== undefined) {
      throw new AppError(400, "invalid_search", message);
    }
  }
}

/** TPDB filters scenes/movies by NUMERIC site_id (verified live 2026-09-11:
 * a uuid is rejected upstream), while site identity everywhere else is the
 * uuid beside its published /sites/<slug>. A uuid or slug resolves once
 * through /sites/{id}; a numeric string passes straight through. Exported
 * for the multi-studio browse planner, which resolves each TPDB studio
 * entry to its site_id before one stream per distinct site. */
export async function resolveTpdbStudioFilter(
  v: unknown,
): Promise<string | undefined> {
  const s = cleanString(v, 64);
  if (s === undefined) return undefined;
  if (/^\d+$/.test(s)) return s;
  if (isUuid(s) || /^[a-z0-9][a-z0-9-]{0,63}$/i.test(s)) {
    const body = await tpdbGet<{ data?: { id?: unknown } }>(`/sites/${s}`);
    const row = (body?.data ?? null) as { id?: unknown } | null;
    if (typeof row?.id === "number" && Number.isInteger(row.id)) {
      return String(row.id);
    }
    throw new AppError(
      502,
      "upstream_bad_response",
      "TPDB returned an unusable site record.",
    );
  }
  throw new AppError(
    400,
    "invalid_reference",
    "TPDB studio filters require a TPDB site UUID, numeric site id, or site slug.",
  );
}

interface TpdbListBody {
  data?: unknown;
  links?: { next?: unknown };
  meta?: { total?: unknown };
}

/** TPDB publishes UUID identities but filters by numeric tag keys only. */
async function tpdbTagFilters(
  ids: string[] | undefined,
): Promise<Record<string, number>> {
  if (!ids) return {};
  const keys = ids.map(
    (id) => `${process.env.TPDB_BASE_URL ?? ""}:${id.toLowerCase()}`,
  );
  // ponytail: no single-tag lookup upstream. Cold bookmarks scan at most 50
  // cached pages; use an ID lookup if TPDB adds one. Normal clicks learn ids
  // from the catalog/tag rows already read, so they need no extra request.
  for (let page = 1; keys.some((key) => !tpdbTagNumbers.has(key)); page++) {
    if (page > 50)
      throw new AppError(
        502,
        "upstream_bad_response",
        "TPDB tag lookup exceeded its page limit.",
      );
    const body = await tpdbGet<TpdbListBody>(
      `/tags${tpdbQuery({ page, per_page: 100 })}`,
    );
    if (!Array.isArray(body.data))
      throw new AppError(
        502,
        "upstream_bad_response",
        "TPDB returned an unusable tag listing.",
      );
    tpdbTags(body.data, recordTagPair);
    if (keys.every((key) => tpdbTagNumbers.has(key))) break;
    if (!body.data.length || typeof body.links?.next !== "string")
      throw new AppError(
        400,
        "invalid_search",
        "A selected TPDB tag no longer exists.",
      );
  }
  return Object.fromEntries(
    keys.map((key) => [`tags[${tpdbTagNumbers.get(key)!}]`, 1]),
  );
}

/** A list page keeps at most this many rows per requested perPage, so a
 * provider that ignores per_page cannot balloon one page. Browse derives
 * the deepest page its bounded scan can fill from this cap. */
export const MAX_ROWS_PER_PAGE_FACTOR = 2;

function parseTpdbPage(
  kind: "movie" | "scene" | "performer" | "studio",
  body: TpdbListBody,
  map: (row: unknown) => CatalogDetail | undefined,
  page: number,
  perPage: number,
): CatalogSearchPage {
  if (!Array.isArray(body.data)) {
    throw new AppError(
      502,
      "upstream_bad_response",
      "TPDB returned an unusable listing.",
    );
  }
  const items = dedupeBy(
    body.data
      .slice(0, perPage * MAX_ROWS_PER_PAGE_FACTOR)
      .map(map)
      .filter((d): d is CatalogDetail => d !== undefined),
    (d) => `${d.reference.kind}:${d.reference.id}`,
  );
  // Raw rows > 0 AND a provider-issued next link: TPDB clamps beyond-end
  // pages and emits no next link there, so this terminates even under fake
  // totals. Raw rows, not mapped survivors: a page whose rows all fail the
  // mapper must still continue, later pages can hold valid rows.
  const hasMore = body.data.length > 0 && typeof body.links?.next === "string";
  const rawTotal = body.meta?.total;
  // TPDB reports min(real, 10000): anything below the cap is the provider's
  // attestation, an attested zero included; exactly 10000 stays unproven.
  const totalReal =
    typeof rawTotal === "number" &&
    Number.isInteger(rawTotal) &&
    rawTotal >= 0 &&
    rawTotal < TPDB_FAKE_TOTAL &&
    // A zero total beside rows the provider actually sent contradicts
    // itself, whether or not those rows survive mapping.
    (rawTotal > 0 || body.data.length === 0);
  return {
    provider: "tpdb",
    kind,
    page,
    perPage,
    hasMore,
    ...(totalReal ? { total: rawTotal } : {}),
    totalCountKnown: totalReal,
    items,
  };
}

function tpdbQuery(base: Record<string, string | number | undefined>): string {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined || v === "") continue;
    params.set(k, String(v));
  }
  const qs = params.toString();
  return qs === "" ? "" : `?${qs}`;
}

/** Serve a TPDB movie listing with merged-away rows removed. A page the
 * filter empties must not strand later visible titles: walk the following
 * upstream pages, at most MERGE_PAGE_WALKS extra fetches per call, and stop
 * early when upstream runs out. Continuation contract: the served page
 * number is the last consumed upstream window. A walk that consumed extra
 * pages reports the last one, so the client's next request (served.page + 1)
 * continues from the first unread upstream page; a no-walk call echoes the
 * requested page unchanged. hasMore comes from the last fetch, and perPage
 * echoes the request. A walk that breaks on its cap with nothing kept and
 * upstream continuation attested sets mergeWalkCapped, so the page reads as
 * a truncation, never as an attested end. Any dropped row hides the
 * upstream total, which still counts the removed records. */
async function servedTpdbMoviePage(
  parsed: CatalogSearchPage,
  requestedPage: number,
  perPage: number,
  fetchPage: (page: number) => Promise<TpdbListBody>,
  map: (row: unknown) => CatalogDetail | undefined,
): Promise<CatalogSearchPage> {
  const mergedIds = mergedMovieIdSet();
  let current = parsed;
  let fetchedPage = requestedPage;
  const items: CatalogDetail[] = [];
  let dropped = 0;
  for (;;) {
    const kept = current.items.filter(
      (d) => !mergedIds.has(d.reference.id.toLowerCase()),
    );
    const droppedHere = current.items.length - kept.length;
    dropped += droppedHere;
    items.push(...kept);
    if (
      items.length > 0 ||
      // An empty pass the merge filter did not cause (unreadable rows, an
      // upstream page with no rows) must not walk: the bulk scan's stop
      // contract reads it as the end of readable titles.
      droppedHere === 0 ||
      !current.hasMore ||
      fetchedPage - requestedPage >= MERGE_PAGE_WALKS
    ) {
      break;
    }
    fetchedPage += 1;
    current = parseTpdbPage(
      "movie",
      await fetchPage(fetchedPage),
      map,
      fetchedPage,
      perPage,
    );
  }
  if (dropped === 0 && fetchedPage === requestedPage) return parsed;
  const total = dropped === 0 ? current.total : undefined;
  // The walk broke on its cap with nothing kept while upstream continues:
  // name the truncation so an empty page never reads as the end (the same
  // honesty the library grid's read-cap note carries).
  const walkCapped =
    items.length === 0 &&
    current.hasMore &&
    fetchedPage - requestedPage >= MERGE_PAGE_WALKS;
  return {
    provider: "tpdb",
    kind: "movie",
    page: fetchedPage,
    perPage,
    hasMore: current.hasMore,
    ...(total !== undefined ? { total } : {}),
    totalCountKnown: total !== undefined,
    ...(walkCapped ? { mergeWalkCapped: true } : {}),
    items,
  };
}

/** Paged catalog search. Never merges results across providers; every item is
 * source-labeled via its CatalogReference. */
export async function searchCatalog(
  query: CatalogSearchQuery,
): Promise<CatalogSearchPage> {
  // StashDB performer and studio searches are the genuinely unpaged shapes:
  // searchPerformers/searchStudio take no page arguments and cap rows. They
  // are dispatched before the paging defaults so every remaining query
  // variant genuinely accepts page/perPage.
  const raw = query as Record<string, unknown>;
  // studioMode is real only on a StashDB scene search paired with a studio
  // filter. Every other carrier — TPDB (no parentStudio criterion), other
  // kinds, or a missing studio — is rejected before any upstream request;
  // parent inclusion is never emulated by widening another provider's query.
  if (raw.studioMode !== undefined) {
    if (query.provider !== "stashdb" || query.kind !== "scene") {
      throw new AppError(
        400,
        "invalid_search",
        "studioMode is only supported on StashDB scene searches.",
      );
    }
    if (query.studio === undefined) {
      throw new AppError(
        400,
        "invalid_search",
        "studioMode requires a studio filter.",
      );
    }
  }
  // One metadata source per item type: Whisparr pairs movies with TPDB and
  // scenes with StashDB, so a surface that lists TPDB scenes can only lead
  // to a request that must fail. Refuse the listing here, before any
  // upstream request is issued.
  if (query.provider === "tpdb" && query.kind === "scene") {
    throw new AppError(
      400,
      "invalid_search",
      "Scenes are listed from StashDB only — TPDB scenes cannot be acquired.",
    );
  }
  // releaseDate is native on TPDB movie searches (`date` + `date_operation`)
  // and StashDB scene searches (`date` DateCriterionInput). Every other
  // carrier is rejected before any upstream request — a bound is never
  // silently dropped, and modifiers the upstream lacks are never emitted.
  if (raw.releaseDate !== undefined) {
    const supported =
      (query.provider === "tpdb" && query.kind === "movie") ||
      (query.provider === "stashdb" && query.kind === "scene");
    if (!supported) {
      throw new AppError(
        400,
        "invalid_search",
        "releaseDate is only supported on TPDB movie and StashDB scene searches.",
      );
    }
  }
  if (query.provider === "stashdb" && query.kind === "performer") {
    rejectUnusedFilters(
      raw,
      "StashDB performer search supports only a query term.",
    );
    const q = cleanQueryTerm(query.query);
    if (q === undefined) {
      throw new AppError(
        400,
        "invalid_search",
        "StashDB performer search requires a query term.",
      );
    }
    const res = (await stashQuery(
      "query($t: String!) { searchPerformers(term: $t) { count performers { id name deleted aliases images { url width height } } } }",
      { t: q },
      "searchPerformers",
    )) as { count?: unknown; performers?: unknown } | null;
    if (res === null || typeof res !== "object") {
      throw new AppError(
        502,
        "upstream_bad_response",
        "StashDB returned an unusable performer search.",
      );
    }
    const items = dedupeBy(
      (Array.isArray(res.performers) ? res.performers : [])
        .slice(0, 50)
        // Deleted performers are authoritatively gone (findPerformer's rule).
        .filter(
          (row: unknown) =>
            (row as { deleted?: unknown } | null)?.deleted !== true,
        )
        .map(stashPerformerDetail)
        .filter((d): d is CatalogDetail => d !== undefined),
      (d) => d.reference.id,
    );
    const rawCount: unknown = res.count;
    const totalReal =
      typeof rawCount === "number" &&
      Number.isInteger(rawCount) &&
      rawCount >= 0;
    return {
      provider: "stashdb",
      kind: "performer",
      page: 1,
      perPage: items.length,
      // ponytail: searchPerformers exposes no paging — the provider caps the
      // result at ~10 rows; when count exceeds items, the remainder is
      // genuinely unreachable through this API.
      hasMore: false,
      ...(totalReal ? { total: rawCount } : {}),
      totalCountKnown: totalReal,
      items,
    };
  }

  if (query.provider === "stashdb" && query.kind === "studio") {
    rejectUnusedFilters(
      raw,
      "StashDB studio search supports only a query term.",
    );
    const q = cleanQueryTerm(query.query);
    if (q === undefined) {
      throw new AppError(
        400,
        "invalid_search",
        "StashDB studio search requires a query term.",
      );
    }
    const res = await stashQuery(
      "query($t: String!) { searchStudio(term: $t, limit: 25) { id name deleted parent { id name } images { url width height } urls { url type } } }",
      { t: q },
      "searchStudio",
    );
    if (!Array.isArray(res)) {
      throw new AppError(
        502,
        "upstream_bad_response",
        "StashDB returned an unusable studio search.",
      );
    }
    const items = dedupeBy(
      res
        .slice(0, 50)
        .map(stashStudioDetail)
        .filter((d): d is CatalogDetail => d !== undefined),
      (d) => d.reference.id,
    );
    return {
      provider: "stashdb",
      kind: "studio",
      page: 1,
      perPage: items.length,
      // ponytail: searchStudio exposes neither paging nor a count — the
      // provider caps the result (limit above); anything beyond it is
      // genuinely unreachable through this API.
      hasMore: false,
      totalCountKnown: false,
      items,
    };
  }

  const page =
    typeof query.page === "number" &&
    Number.isInteger(query.page) &&
    query.page >= 1
      ? query.page
      : 1;
  const perPage =
    typeof query.perPage === "number" &&
    Number.isInteger(query.perPage) &&
    query.perPage >= 1 &&
    query.perPage <= 100
      ? query.perPage
      : DEFAULT_PER_PAGE;

  if (query.provider === "tpdb") {
    if (query.kind === "performer") {
      rejectUnusedFilters(
        raw,
        "TPDB performer search supports only query, page, and perPage.",
      );
      const q = cleanQueryTerm(query.query);
      if (q === undefined) {
        throw new AppError(
          400,
          "invalid_search",
          "TPDB performer search requires a query term.",
        );
      }
      const body = await tpdbGet<TpdbListBody>(
        `/performers${tpdbQuery({ q, page, per_page: perPage })}`,
      );
      return parseTpdbPage(
        "performer",
        body,
        tpdbPerformerDetail,
        page,
        perPage,
      );
    }
    if (query.kind === "studio") {
      rejectUnusedFilters(
        raw,
        "TPDB studio search supports only query, page, and perPage.",
      );
      const q = cleanQueryTerm(query.query);
      if (q === undefined) {
        throw new AppError(
          400,
          "invalid_search",
          "TPDB studio search requires a query term.",
        );
      }
      const body = await tpdbGet<TpdbListBody>(
        `/sites${tpdbQuery({ q, page, per_page: perPage })}`,
      );
      return parseTpdbPage("studio", body, tpdbStudioDetail, page, perPage);
    }
    if (query.performer !== undefined) {
      // Filmography traversal via the canonical performer. The route supports
      // paging only; query/year filters are rejected, not ignored.
      if (
        cleanQueryTerm(query.query) !== undefined ||
        query.year !== undefined ||
        query.releaseDate !== undefined
      ) {
        throw new AppError(
          400,
          "invalid_search",
          "TPDB filmography paging cannot be combined with query, year, release-date, studio, tag, or sort filters.",
        );
      }
      rejectUnusedFilters(
        raw,
        "TPDB filmography paging cannot be combined with studio, tag, or sort filters.",
      );
      const id = requireTpdbPerformerId(query.performer);
      const fetchPage = (n: number) =>
        tpdbGet<TpdbListBody>(
          `/performers/${id}/${query.kind}s${tpdbQuery({ page: n, per_page: perPage })}`,
        );
      const body = await fetchPage(page);
      const parsed = parseTpdbPage(
        query.kind,
        body,
        (row) => tpdbMediaDetail(query.kind, row, recordTagPair),
        page,
        perPage,
      );
      if (query.kind === "movie") {
        // Merged-away TPDB movies vanish from every listing, filmographies
        // included; the primary still appears because both records exist
        // upstream. Detail resolution happens in the route, never here.
        // A page they empty walks forward (bounded) so later visible titles
        // stay reachable, and any dropped row hides the upstream total. The
        // served page is the last consumed upstream window, so the client's
        // next request continues from the first unread upstream page.
        return servedTpdbMoviePage(parsed, page, perPage, fetchPage, (row) =>
          tpdbMediaDetail("movie", row, recordTagPair),
        );
      }
      return parsed;
    }
    if (query.direction !== undefined && query.sort === undefined) {
      throw new AppError(
        400,
        "invalid_search",
        "direction requires an explicit sort.",
      );
    }
    const sort =
      query.sort !== undefined
        ? resolveSort("tpdb", query.kind, query.sort, query.direction)
        : undefined;
    const includeTags = cleanTagIds(query.tags, "TPDB");
    const allTags = cleanTagIds(query.tagsAll, "TPDB");
    if (includeTags !== undefined && allTags !== undefined) {
      throw new AppError(
        400,
        "invalid_search",
        "Choose either tags (any-of) or tagsAll (all-of); TPDB exposes one tag criterion per query.",
      );
    }
    const studioFilter = await resolveTpdbStudioFilter(query.studio);
    const releaseDate = cleanReleaseDate(query.releaseDate);
    if (query.year !== undefined && cleanYear(query.year) === undefined) {
      // A year the provider cannot filter is refused here, never dropped:
      // dropping would send the query unfiltered and present whatever came
      // back as if the year filter had been applied.
      throw new AppError(
        400,
        "invalid_search",
        `year must be a calendar year between ${CATALOG_YEAR_MIN} and ${CATALOG_YEAR_MAX}.`,
      );
    }
    const tpdbParams = {
      q: cleanQueryTerm(query.query),
      year: query.year,
      date: releaseDate?.cutoff,
      date_operation: releaseDate?.operation,
      ...(await tpdbTagFilters(includeTags ?? allTags)),
      site_id: studioFilter,
      tag_and: allTags !== undefined ? 1 : undefined,
      orderBy: sort?.upstream,
      page,
      per_page: perPage,
    };
    const fetchPage = (n: number) =>
      tpdbGet<TpdbListBody>(
        query.kind === "movie"
          ? `/movies${tpdbQuery({ ...tpdbParams, page: n })}`
          : `/scenes${tpdbQuery({ ...tpdbParams, page: n })}`,
      );
    const body = await fetchPage(page);
    const result = parseTpdbPage(
      query.kind,
      body,
      (row) => tpdbMediaDetail(query.kind, row, recordTagPair),
      page,
      perPage,
    );
    if (query.kind === "movie") {
      // Same listing rule as the filmography branch above: one set read per
      // call, filtered after dedupe, with a bounded forward walk when the
      // filter empties the whole page; the scene path stays byte-identical.
      // The served page is the last consumed upstream window, so the
      // client's next request continues from the first unread upstream page.
      const served = await servedTpdbMoviePage(
        result,
        page,
        perPage,
        fetchPage,
        (row) => tpdbMediaDetail("movie", row, recordTagPair),
      );
      return sort !== undefined ? { ...served, sort } : served;
    }
    return sort !== undefined ? { ...result, sort } : result;
  }

  const input: Record<string, unknown> = { page, per_page: perPage };
  const q = cleanQueryTerm(query.query);
  if (q !== undefined) input.text = q;
  if (query.performer !== undefined) {
    input.performers = {
      value: [requireStashPerformerId(query.performer)],
      modifier: "INCLUDES",
    };
  } else if (query.performers !== undefined) {
    // INCLUDES (any-of) by default: the starred-performers browse filter.
    // performerAll flips the modifier to INCLUDES_ALL for the browse
    // "all of" performer mode.
    input.performers = {
      value: query.performers.map(requireStashPerformerId),
      modifier: query.performerAll === true ? "INCLUDES_ALL" : "INCLUDES",
    };
  }
  if (query.studio !== undefined && query.studios !== undefined) {
    throw new AppError(
      400,
      "invalid_search",
      "Choose either studio or studios; StashDB exposes one studio criterion per query.",
    );
  }
  if (query.studios !== undefined && query.studioMode === "withChildren") {
    // studios is the exact-mode criterion; parent inclusion is a
    // per-studio search via studio+studioMode, never a flag on the union.
    throw new AppError(
      400,
      "invalid_search",
      "studios is exact-mode only; use studio with studioMode for parent inclusion.",
    );
  }
  if (query.studios !== undefined) {
    // Exact-mode multi-studio criterion: scenes of ANY listed studio.
    input.studios = {
      value: query.studios.map(requireStashStudioId),
      modifier: "INCLUDES",
    };
  } else if (query.studio !== undefined) {
    // Verified live 2026-09-11: SceneQueryInput.studios is a MultiIDCriterionInput
    // (INCLUDES = this studio only), while parentStudio is a plain ID string —
    // scenes under that studio's child rows. The two are mutually exclusive.
    const studioId = requireStashStudioId(query.studio);
    if (query.studioMode === "withChildren") {
      input.parentStudio = studioId;
    } else {
      input.studios = { value: [studioId], modifier: "INCLUDES" };
    }
  }
  const includeTags = cleanTagIds(query.tags, "StashDB");
  const allTags = cleanTagIds(query.tagsAll, "StashDB");
  const excludeTags = cleanTagIds(query.tagsExclude, "StashDB");
  if (
    [includeTags, allTags, excludeTags].filter((t) => t !== undefined).length >
    1
  ) {
    throw new AppError(
      400,
      "invalid_search",
      "StashDB exposes one tag criterion per query; choose tags (any-of), tagsAll (all-of), or tagsExclude.",
    );
  }
  if (allTags !== undefined) {
    // Native AND inclusion — the user-facing browse criterion.
    input.tags = { value: allTags, modifier: "INCLUDES_ALL" };
  } else if (includeTags !== undefined) {
    // Any-of OR inclusion: internal related-title candidate retrieval only,
    // never presented to users as an AND match.
    input.tags = { value: includeTags, modifier: "INCLUDES" };
  }
  if (excludeTags !== undefined) {
    input.tags = { value: excludeTags, modifier: "EXCLUDES" };
  }
  const releaseDate = cleanReleaseDate(query.releaseDate);
  if (releaseDate !== undefined) {
    const mapped = STASH_DATE_MODIFIERS[releaseDate.operation];
    input.date = {
      value: shiftIsoDate(releaseDate.cutoff, mapped.days),
      modifier: mapped.modifier,
    };
  }
  let sort: AppliedSort | undefined;
  if (query.sort !== undefined) {
    sort = resolveSort("stashdb", "scene", query.sort, query.direction);
    input.sort = sort.upstream;
    input.direction = sort.direction === "asc" ? "ASC" : "DESC";
  } else if (query.direction !== undefined) {
    throw new AppError(
      400,
      "invalid_search",
      "direction requires an explicit sort.",
    );
  }
  const res = (await stashQuery(
    "query($f: SceneQueryInput!) { queryScenes(input: $f) { count scenes { id title code details date duration images { url width height } urls { url type } studio { id name } tags { id name } performers { as performer { id name deleted images { url width height } } } } } }",
    { f: input },
    "queryScenes",
  )) as { count?: unknown; scenes?: unknown } | null;
  if (res === null || typeof res !== "object" || !Array.isArray(res.scenes)) {
    throw new AppError(
      502,
      "upstream_bad_response",
      "StashDB returned an unusable scene listing.",
    );
  }
  const items = dedupeBy(
    res.scenes
      .slice(0, perPage * MAX_ROWS_PER_PAGE_FACTOR)
      .map((row) => stashSceneDetail(row, recordTagPair))
      .filter((d): d is CatalogDetail => d !== undefined),
    (d) => d.reference.id,
  );
  const rawCount: unknown = res.count;
  // StashDB counts are always real, zero included: an attested 0 is a known
  // empty result, never an unknown total.
  const totalReal =
    typeof rawCount === "number" && Number.isInteger(rawCount) && rawCount >= 0;
  const result: CatalogSearchPage = {
    provider: "stashdb",
    kind: "scene",
    page,
    perPage,
    // StashDB counts are always real, so page*perPage < count is a true
    // continuation signal. The raw count, not mapped survivors: a page whose
    // rows all fail the mapper must still continue.
    hasMore: totalReal && page * perPage < rawCount,
    ...(totalReal ? { total: rawCount } : {}),
    totalCountKnown: totalReal,
    items,
  };
  return sort !== undefined ? { ...result, sort } : result;
}

/** Puts the provider's own profile page first in a performer's links. Neither
 * row publishes it, but both sites serve every performer at
 * /performers/<uuid> (StashDB publishes TPDB profiles in exactly that form),
 * and the uuid is the id this detail was read by. A link, not `sourceUrl`, so
 * a TPDB+StashDB page keeps both: the merge unions links. A self link never
 * reads as a counterpart: crossProviderLink matches only the other site. */
function withProfileLink(
  detail: CatalogDetail,
  site: string,
  label: string,
): CatalogDetail {
  const url = new URL(`/performers/${detail.reference.id}`, site).href;
  detail.links.unshift({ url, label });
  return detail;
}

/** Full provider detail for one catalog entity. Returns null only for an
 * authoritative provider-side absence (TPDB 404, StashDB data null); outages
 * and auth failures throw AppError with upstreamStatus set. */
export async function getCatalogDetail(
  reference: CatalogReference,
): Promise<CatalogDetail | null> {
  const provider = reference?.provider;
  const kind = reference?.kind;
  const id = reference?.id;
  if (provider !== "tpdb" && provider !== "stashdb") {
    throw new AppError(400, "invalid_reference", "Unknown catalog provider.");
  }
  if (!isUuid(id)) {
    throw new AppError(
      400,
      "invalid_reference",
      "Provider catalog ids must be UUIDs.",
    );
  }
  if (provider === "stashdb" && kind === "movie") {
    throw new AppError(
      400,
      "invalid_reference",
      "StashDB has no movie entity; movies are TPDB-only.",
    );
  }

  if (provider === "tpdb") {
    const path =
      kind === "movie"
        ? `/movies/${id}`
        : kind === "scene"
          ? `/scenes/${id}`
          : kind === "studio"
            ? `/sites/${id}`
            : `/performers/${id}`;
    let body: { data?: unknown };
    try {
      body = await tpdbGet<{ data?: unknown }>(path);
    } catch (err) {
      if (err instanceof AppError && err.upstreamStatus === 404) return null;
      throw err;
    }
    const detail =
      kind === "performer"
        ? tpdbPerformerDetail(body?.data)
        : kind === "movie"
          ? tpdbMediaDetail("movie", body?.data, recordTagPair)
          : kind === "scene"
            ? tpdbMediaDetail("scene", body?.data, recordTagPair)
            : tpdbStudioDetail(body?.data);
    // A record whose id differs from the requested one is unusable for this
    // reference even when individually well-formed.
    if (detail === undefined || detail.reference.id !== id) {
      throw new AppError(
        502,
        "upstream_bad_response",
        "TPDB returned an unusable record.",
      );
    }
    return kind === "performer"
      ? withProfileLink(detail, tpdbSiteUrl(), "TPDB")
      : detail;
  }

  if (kind === "scene") {
    const row = await stashQuery(
      "query($id: ID!) { findScene(id: $id) { id title code details date duration images { url width height } urls { url type } studio { id name } tags { id name } performers { as performer { id name deleted aliases images { url width height } urls { url type } } } } }",
      { id },
      "findScene",
    );
    if (row === null) return null;
    const detail = stashSceneDetail(row, recordTagPair);
    if (detail === undefined) {
      throw new AppError(
        502,
        "upstream_bad_response",
        "StashDB returned an unusable scene record.",
      );
    }
    return detail;
  }
  if (kind === "performer") {
    // death_date (a plain "YYYY[-MM[-DD]]" string) exists on stashdb.org;
    // verified with a read-only query on 2026-11-13.
    const row = await stashQuery(
      "query($id: ID!) { findPerformer(id: $id) { id name deleted aliases urls { url type } images { url width height } gender birthdate { date accuracy } death_date ethnicity country eye_color hair_color height cup_size band_size waist_size hip_size breast_type career_start_year career_end_year tattoos { location description } piercings { location description } } }",
      { id },
      "findPerformer",
    );
    if (row === null) return null;
    if ((row as { deleted?: unknown }).deleted === true) {
      return null; // deleted performers are authoritatively gone
    }
    const detail = stashPerformerDetail(row);
    if (detail === undefined) {
      throw new AppError(
        502,
        "upstream_bad_response",
        "StashDB returned an unusable performer record.",
      );
    }
    // ponytail: the API base doubles as the site root (one host on
    // stashdb.org); add a STASHDB_SITE_URL only if a proxy ever splits them.
    return withProfileLink(
      detail,
      envBaseUrl("STASHDB_BASE_URL", "https://stashdb.org"),
      "StashDB",
    );
  }
  if (kind === "studio") {
    const row = await stashBatchedQuery(
      "query($id: ID!) { findStudio(id: $id) { id name deleted urls { url type } images { url width height } parent { id name } child_studios { id } } }",
      { id },
      "findStudio",
    );
    if (
      typeof row === "object" &&
      row !== null &&
      "deleted" in row &&
      row.deleted === true
    ) {
      return null; // deleted studios are authoritatively gone
    }
    if (row === null) return null;
    const detail = stashStudioDetail(row);
    if (detail === undefined) {
      throw new AppError(
        502,
        "upstream_bad_response",
        "StashDB returned an unusable studio record.",
      );
    }
    return detail;
  }
  throw new AppError(400, "invalid_reference", "Unknown catalog kind.");
}

/** Row cap for the tag-listing walk behind free-text include expansion: a
 * published vocabulary past this many rows degrades the expansion to the
 * local substring check (approximate totals) instead of an incomplete
 * native union. ponytail: raise the cap (and pay the longer paged burst)
 * if a real provider ever exceeds it — the incompleteness is reported, not
 * hidden. */
const TAG_EXPANSION_MAX_ROWS = 5000;

/** The same bound in provider pages of 100: the documented ceiling on the
 * listing walk's awaited page reads. A degraded provider serving fewer
 * valid rows per page than requested must not hold the walk (and every
 * free-text browse joining it) open past this many pages. */
const TAG_EXPANSION_MAX_PAGES = TAG_EXPANSION_MAX_ROWS / 100;

interface TagListing {
  /** Unique by id (the walk dedupes). */
  rows: { id: string; name: string }[];
  /** normalizeFacetName of rows[i].name, folded once per walk: every
   * expansion term, picker keystroke and counterpart lookup reads the same
   * listing, and refolding thousands of names per read blocks the server. */
  folded: string[];
  complete: boolean;
}

// Process-lifetime listing memo, keyed by provider: the walk is one bounded
// burst of paged reads whose answer feeds every free-text expansion and the
// tag picker's search, and published vocabularies change slowly. Entries
// carry their read time and are re-walked once older than the window: a tag
// the provider publishes, renames or deletes after the first walk must
// reach reads that still claim complete, and a Velvarr container runs for
// weeks. Incomplete walks memoize too, under the same window — retrying per
// request would re-pay the burst for the same capped answer. The 10-minute
// page cache and metaInFlight keep a re-walk cheap. Two windows share one
// entry: TAG_LISTING_TTL_MS bounds reads that claim completeness (expansion
// exact totals and exact absence, counterpart side disqualification), while
// TAG_SUGGESTION_TTL_MS bounds the tag picker's suggestion search, where a
// month-old listing only misses tags created in that window and no absence
// is claimed. ponytail: fixed windows on the wall clock (worst-case
// staleness ~70min for the one-hour window with the page cache);
// per-provider windows or conditional GETs only if a real vocabulary
// churns faster.
const TAG_LISTING_TTL_MS = 60 * 60_000;
const TAG_SUGGESTION_TTL_MS = 30 * 24 * 60 * 60_000;
// Past half the completeness window, a read still answers from the memo
// but re-walks in the background, so steady browsing never waits on a walk:
// only the first read after a restart or an idle hour pays one.
const TAG_REFRESH_AHEAD_MS = TAG_LISTING_TTL_MS / 2;
// After a walk fails, background re-walks (the picker's warm, the
// refresh-ahead read) pause for this window: one fresh burst per keystroke
// against a down or rate-limiting provider extends the outage without
// improving any answer. Foreground cold reads still try — the named error
// surfaces — and their failure re-arms the window.
const TAG_WALK_COOLDOWN_MS = 45 * 1000;
// The tag picker's empty answer must not claim absence over a memo older
// than the completeness window: searchCatalogTags re-checks the provider
// natively in that case, so a tag published after the walk still answers.
const tagListingMemo = new Map<
  CatalogProvider,
  { at: number; listing: TagListing }
>();
// The walk in flight per provider: every caller (a browse expansion, a
// counterpart lookup, the picker's background warm) joins it instead of
// stacking a second sequential burst behind it.
const tagListingWalk = new Map<
  CatalogProvider,
  Promise<TagListing & { at: number }>
>();
// When each provider's last walk failed: background re-walks wait out
// TAG_WALK_COOLDOWN_MS from this time before they try again.
const tagListingFailedAt = new Map<CatalogProvider, number>();

function tagWalkCooldownActive(provider: CatalogProvider): boolean {
  const failedAt = tagListingFailedAt.get(provider);
  return failedAt !== undefined && Date.now() - failedAt < TAG_WALK_COOLDOWN_MS;
}
// Listing pages read at once once page 1 has told the walk where the
// listing ends. ponytail: fixed fan-out; lower it if a provider starts
// rate-limiting the burst.
const TAG_WALK_PARALLEL = 5;

/** In-order page reader for the listing walks. Once `last` is known, each
 * read starts the next pages up to TAG_WALK_PARALLEL in flight, so a cold
 * walk costs about 1/TAG_WALK_PARALLEL of the sequential round trips. The
 * walk's own end rules still decide which rows count; a read never goes
 * past `last`, and with `last` unknown (1) the walk stays sequential. */
function tagPageReader<T>(read: (page: number) => Promise<T>): {
  last: number;
  at: (page: number) => Promise<T>;
} {
  const started = new Map<number, Promise<T>>();
  const start = (page: number): Promise<T> => {
    let pending = started.get(page);
    if (pending === undefined) {
      pending = read(page);
      // A read-ahead the walk stops before awaiting must not surface as an
      // unhandled rejection; an awaited page still throws to the walk.
      pending.catch(() => {});
      started.set(page, pending);
    }
    return pending;
  };
  const reader = {
    last: 1,
    at(page: number): Promise<T> {
      const end = Math.min(page + TAG_WALK_PARALLEL - 1, reader.last);
      for (let p = page + 1; p <= end; p++) start(p);
      const pending = start(page);
      started.delete(page);
      return pending;
    },
  };
  return reader;
}

/** The last listing page a walk may read: the provider's row count in
 * pages of 100, clamped to the row cap. An unusable count keeps 1. */
function lastTagPage(count: unknown): number {
  if (typeof count !== "number" || !Number.isInteger(count) || count < 1) {
    return 1;
  }
  return Math.min(Math.ceil(count / 100), TAG_EXPANSION_MAX_ROWS / 100);
}

/** Shared StashDB tag-row parsing for the flat [Tag] {id, name} shapes
 * (searchTag, queryTags): validated, deduplicated by id. */
function stashTagRows(rows: unknown[]): { id: string; name: string }[] {
  const out: { id: string; name: string }[] = [];
  for (const row of rows) {
    if (row === null || typeof row !== "object") continue;
    const name = "name" in row ? cleanString(row.name, 120) : undefined;
    if ("id" in row && isUuid(row.id) && name !== undefined) {
      out.push({ id: row.id, name });
    }
  }
  return dedupeBy(out, (t) => t.id);
}

/** The provider's complete published tag listing: TPDB /tags with no term
 * (the same listing tpdbTagFilters walks; `links.next` is the end signal),
 * StashDB queryTags with no name filter (stash-box orders it by name
 * ascending by default and silently caps per_page at 100, so the page walk
 * is stable and `count` tells the end). Deliberately NOT searchCatalogTags:
 * that endpoint is the providers' relevance search — StashDB runs a BM25
 * match with prefix and fuzzy distance on name/aliases, TPDB's `q` is
 * documented only as a "search query" — which guarantees neither mid-word
 * substrings nor every row below its cap. `complete` is false when the walk
 * hit its row cap or page ceiling (50 pages of 100) or ended on a
 * rows-less page the provider's own end signal contradicts; callers must
 * then treat the rows as possibly missing matches. */
async function catalogTagListing(
  provider: CatalogProvider,
): Promise<TagListing & { at: number }> {
  const memo = tagListingMemo.get(provider);
  const age = memo === undefined ? Infinity : Date.now() - memo.at;
  if (memo === undefined || age >= TAG_LISTING_TTL_MS) {
    return joinTagListingWalk(provider);
  }
  // Refresh ahead: the memo still answers inside the completeness window,
  // while the background walk keeps it fresh for the reads after this one.
  // A failed refresh leaves the memo as it is; a failed walk pauses the
  // background refreshes for TAG_WALK_COOLDOWN_MS.
  if (age >= TAG_REFRESH_AHEAD_MS && !tagWalkCooldownActive(provider)) {
    joinTagListingWalk(provider).catch(() => {});
  }
  return { ...memo.listing, at: memo.at };
}

/** Starts the provider's listing walk, or joins the one in flight. */
function joinTagListingWalk(
  provider: CatalogProvider,
): Promise<TagListing & { at: number }> {
  const pending = tagListingWalk.get(provider);
  if (pending !== undefined) return pending;
  const walk = walkTagListing(provider);
  tagListingWalk.set(provider, walk);
  const done = () => {
    if (tagListingWalk.get(provider) === walk) tagListingWalk.delete(provider);
  };
  // A rejection arms the cooldown (background re-walks pause) without
  // touching what awaiting callers observe.
  walk.then(done, () => {
    tagListingFailedAt.set(provider, Date.now());
    done();
  });
  return walk;
}

async function walkTagListing(
  provider: CatalogProvider,
): Promise<TagListing & { at: number }> {
  const rows: { id: string; name: string }[] = [];
  let complete = true;
  if (provider === "tpdb") {
    const pages = tagPageReader((page) =>
      tpdbGet<TpdbListBody>(`/tags${tpdbQuery({ page, per_page: 100 })}`),
    );
    for (let page = 1; ; page++) {
      const body = await pages.at(page);
      if (!Array.isArray(body?.data)) {
        throw new AppError(
          502,
          "upstream_bad_response",
          "TPDB returned an unusable tag listing.",
        );
      }
      // TPDB's total (capped at 10000) bounds the read-ahead; a body
      // without one keeps the walk sequential.
      if (page === 1) pages.last = lastTagPage(body.meta?.total);
      const batch = tpdbTags(body.data, recordTagPair);
      rows.push(...batch);
      // A rows-less page beside a next link is a walk the provider did not
      // finish: stop and report the rows as possibly incomplete.
      if (batch.length === 0) {
        complete = typeof body.links?.next !== "string";
        break;
      }
      if (typeof body.links?.next !== "string") break;
      if (
        rows.length >= TAG_EXPANSION_MAX_ROWS ||
        page >= TAG_EXPANSION_MAX_PAGES
      ) {
        complete = false;
        break;
      }
    }
  } else {
    const pages = tagPageReader((page) =>
      stashQuery(
        "query($p: Int!) { queryTags(input: { page: $p, per_page: 100 }) { count tags { id name } } }",
        { p: page },
        "queryTags",
      ),
    );
    for (let page = 1; ; page++) {
      const res = await pages.at(page);
      if (
        res === null ||
        typeof res !== "object" ||
        !("tags" in res) ||
        !Array.isArray(res.tags) ||
        !("count" in res)
      ) {
        throw new AppError(
          502,
          "upstream_bad_response",
          "StashDB returned an unusable tag listing.",
        );
      }
      const count = res.count;
      if (typeof count !== "number" || !Number.isInteger(count) || count < 0) {
        throw new AppError(
          502,
          "upstream_bad_response",
          "StashDB returned an unusable tag count.",
        );
      }
      if (page === 1) pages.last = lastTagPage(count);
      const batch = stashTagRows(res.tags);
      rows.push(...batch);
      // A rows-less page while `count` still claims more is a walk the
      // provider did not finish: stop and report the rows as possibly
      // incomplete (the TPDB loop's rule for a rows-less page beside a
      // next link). A misreported count must never read as a complete
      // expansion.
      if (batch.length === 0) {
        complete = false;
        break;
      }
      if (rows.length >= count) break;
      if (
        rows.length >= TAG_EXPANSION_MAX_ROWS ||
        page >= TAG_EXPANSION_MAX_PAGES
      ) {
        complete = false;
        break;
      }
    }
  }
  const unique = dedupeBy(rows, (t) => t.id);
  const listing: TagListing = {
    rows: unique,
    folded: unique.map((t) => normalizeFacetName(t.name)),
    complete,
  };
  const at = Date.now();
  tagListingMemo.set(provider, { at, listing });
  return { ...listing, at };
}

/** Warms the provider's tag listing without blocking the caller: it joins
 * the walk in flight (or the fresh memo) and never rejects — a failed warm
 * leaves the memo as it was, and background re-walks pause for
 * TAG_WALK_COOLDOWN_MS. The picker fires this so a keystroke answers at
 * once while the listing reads run in the background. */
export function warmCatalogTagListing(
  provider: CatalogProvider,
): Promise<void> {
  return (tagListingWalk.get(provider) ?? catalogTagListing(provider)).then(
    () => undefined,
    () => undefined,
  );
}

/** Free-text include expansion on one provider: every published tag whose
 * FOLDED name contains the folded term, read from the provider's complete
 * tag listing. `complete: false` marks a walk that hit its row cap — the
 * caller must then filter the term locally instead of trusting the id
 * list. `dropped` reports uuid-less matches (TPDB's numeric-string tag
 * ids): they can never ride a native tag criterion, so the term falls back
 * to local filtering or titles tagged only with those rows would silently
 * vanish. */
export async function expandCatalogTagTerm(
  provider: CatalogProvider,
  term: string,
): Promise<{ ids: string[]; dropped: boolean; complete: boolean }> {
  const needle = normalizeFacetName(term);
  if (needle === "") return { ids: [], dropped: false, complete: false };
  const { rows, folded, complete } = await catalogTagListing(provider);
  const ids: string[] = [];
  let dropped = false;
  // Rows are unique by id, so each match pushes without a duplicate scan.
  for (const [i, row] of rows.entries()) {
    if (!folded[i]!.includes(needle)) continue;
    if (!isUuid(row.id)) {
      dropped = true;
      continue;
    }
    ids.push(row.id);
  }
  return { ids, dropped, complete };
}

/** Tag lookup for filter pickers. A warm listing serves the folded
 * substring rule over the provider's cached complete tag listing — the
 * same rule free-text include filtering applies, so what the picker offers
 * is exactly what the filter would match — under the month-long suggestion
 * window: typing queries nothing upstream once the listing is warm. An
 * empty answer against a memo older than the completeness window falls to
 * the native search — a miss there claims an absence the month-old copy
 * cannot prove, while the native search sees the provider's current
 * vocabulary; a fresh walk's miss is an honest absence and answers empty.
 * On a cold memo (a restart, or a listing past the window) the keystroke
 * is answered from the native relevance search immediately. A cold memo,
 * or one past half the completeness window, also re-walks the listing in
 * the background: the browse a pick leads to expands on that listing, so
 * it joins the walk the typing started instead of paying its own. The
 * native search stays as the fallback for a listing past the
 * walk cap and for terms whose fold is empty (non-Latin text, symbols),
 * where folding cannot match. Ids are never mapped across providers; the
 * cap bounds the returned list. */
export async function searchCatalogTags(
  provider: CatalogProvider,
  term: string,
): Promise<{ id: string; name: string }[]> {
  const q = cleanQueryTerm(term);
  if (q === undefined) {
    throw new AppError(
      400,
      "invalid_search",
      "Tag lookup requires a search term.",
    );
  }
  const needle = normalizeFacetName(q);
  if (needle !== "") {
    const memo = tagListingMemo.get(provider);
    const age = memo === undefined ? Infinity : Date.now() - memo.at;
    // One walk per provider — a burst of keystrokes joins it. A walk that
    // just failed pauses the warm for TAG_WALK_COOLDOWN_MS.
    if (age >= TAG_REFRESH_AHEAD_MS && !tagWalkCooldownActive(provider))
      void warmCatalogTagListing(provider);
    if (memo !== undefined && age < TAG_SUGGESTION_TTL_MS) {
      if (memo.listing.complete) {
        const exact: { id: string; name: string }[] = [];
        const prefixed: typeof exact = [];
        const contained: typeof exact = [];
        for (const [i, row] of memo.listing.rows.entries()) {
          const folded = memo.listing.folded[i]!;
          if (!folded.includes(needle)) continue;
          if (folded === needle) exact.push(row);
          else if (folded.startsWith(needle)) prefixed.push(row);
          else contained.push(row);
        }
        const hits = [...exact, ...prefixed, ...contained].slice(0, MAX.tags);
        if (hits.length > 0 || age < TAG_LISTING_TTL_MS) {
          return hits;
        }
      }
    }
  }
  if (provider === "tpdb") {
    const body = await tpdbGet<TpdbListBody>(
      `/tags${tpdbQuery({ q, per_page: MAX.tags })}`,
    );
    if (!Array.isArray(body?.data)) {
      throw new AppError(
        502,
        "upstream_bad_response",
        "TPDB returned an unusable tag listing.",
      );
    }
    return tpdbTags(body.data, recordTagPair);
  }
  const res = await stashBatchedQuery(
    "query($t: String!) { searchTag(term: $t, limit: 50) { id name } }",
    { t: q },
    "searchTag",
  );
  if (!Array.isArray(res)) {
    throw new AppError(
      502,
      "upstream_bad_response",
      "StashDB returned an unusable tag search.",
    );
  }
  return stashTagRows(res).slice(0, MAX.tags);
}

/** The provider's first tag page, no term — the candidate list the tag
 * suggestion judgment selects from. TPDB lists tags without a term;
 * StashDB's searchTag refuses an empty term on some key tiers, and that
 * upstream refusal propagates: suggestions degrade to absent, never to
 * fabricated ones. */
export async function listCatalogTags(
  provider: CatalogProvider,
): Promise<{ id: string; name: string }[]> {
  if (provider === "tpdb") {
    const body = await tpdbGet<TpdbListBody>(
      `/tags${tpdbQuery({ per_page: MAX.tags })}`,
    );
    if (!Array.isArray(body?.data)) {
      throw new AppError(
        502,
        "upstream_bad_response",
        "TPDB returned an unusable tag listing.",
      );
    }
    return tpdbTags(body.data, recordTagPair);
  }
  const res = await stashQuery(
    'query { searchTag(term: "", limit: 50) { id name } }',
    {},
    "searchTag",
  );
  if (!Array.isArray(res)) {
    throw new AppError(
      502,
      "upstream_bad_response",
      "StashDB returned an unusable tag listing.",
    );
  }
  return stashTagRows(res).slice(0, MAX.tags);
}

/** Process-lifetime memo of computed performer auto-links, keyed by
 * provider:kind:id. Each miss costs a name search plus per-candidate detail
 * reads for a verdict that only changes when a provider republishes links,
 * so a reference is computed once while its entry stays. FIFO-capped like
 * tpdbTagNumbers: each detail view or follow of a new performer adds an
 * entry, so the cap bounds heap growth over a long uptime. Cleared by
 * resetMetaCache so tests start cold. */
export const COUNTERPART_MEMO_MAX = 10_000;
const counterpartMemo = new Map<string, CrossProviderLink | null>();

/** The memo's only writer: evicts the oldest entry at the cap. */
export function rememberCounterpart(
  memoKey: string,
  result: CrossProviderLink,
): void {
  if (
    !counterpartMemo.has(memoKey) &&
    counterpartMemo.size >= COUNTERPART_MEMO_MAX
  )
    counterpartMemo.delete(counterpartMemo.keys().next().value!);
  counterpartMemo.set(memoKey, result);
}

/** Test seam: the memo size the cap bounds. */
export function counterpartMemoSizeForTest(): number {
  return counterpartMemo.size;
}

/** The other provider's performer record for one performer detail. The
 * explicit cross-provider URL on the record wins outright; otherwise a name
 * search on the other provider only *nominates* candidates — a candidate
 * merges only when its own record shares an identity-scoped third-party
 * profile link (identityLinkKey) with this one. Names never merge anything;
 * exactly one sharing candidate links, zero extends the explicit reason
 * honestly, and two or more is ambiguous and refused, never guessed.
 * Outage, not-configured, or bad payload returns the explicit reason beside
 * a named `failure` attributed to the other provider (an honest "no link"
 * stays failure-free); this never throws. */
export async function linkedPerformerCounterpart(
  detail: CatalogDetail,
): Promise<CrossProviderLink> {
  if (detail.reference.kind !== "performer") return crossProviderLink(detail);
  const explicit = crossProviderLink(detail);
  if (explicit.linked !== undefined) return explicit; // a direct pointer outranks link equality
  const memoKey = `${detail.reference.provider}:${detail.reference.kind}:${detail.reference.id}`;
  const memoed = counterpartMemo.get(memoKey);
  // null memo = no auto link: fall back to the explicit verdict.
  if (memoed !== undefined) return memoed ?? explicit;
  const other: CatalogProvider =
    detail.reference.provider === "tpdb" ? "stashdb" : "tpdb";
  try {
    const mine = new Set(
      detail.links
        .map((l) => identityLinkKey(l.url))
        .filter((k): k is string => k !== undefined),
    );
    // With no identity-scoped link of our own, no candidate can ever share
    // one — skip the search and let the explicit reason stand.
    if (mine.size === 0) return explicit;
    const otherName = other === "stashdb" ? "StashDB" : "TPDB";
    const search = await searchCatalog(
      other === "tpdb"
        ? {
            provider: "tpdb",
            kind: "performer",
            query: detail.title,
            perPage: 10,
          }
        : { provider: "stashdb", kind: "performer", query: detail.title },
    );
    // ponytail: 10-candidate cap — the first name-search page only nominates;
    // a wider net wants the provider's own paging plumbed through, not a
    // bigger slice here.
    const matches: CatalogDetail[] = [];
    for (const item of search.items.slice(0, 10)) {
      if (
        item.reference.provider === detail.reference.provider &&
        item.reference.id === detail.reference.id
      ) {
        continue; // the searched record itself, echoed back
      }
      // null covers deleted rows and missing ids: authoritatively gone.
      const candidate = await getCatalogDetail(item.reference);
      if (candidate === null) continue;
      if (
        candidate.links.some((l) => {
          const key = identityLinkKey(l.url);
          return key !== undefined && mine.has(key);
        })
      ) {
        matches.push(candidate);
      }
    }
    const result: CrossProviderLink =
      matches.length === 1
        ? { linked: matches[0]!.reference }
        : matches.length === 0
          ? {
              unlinkedReason: `${explicit.unlinkedReason}; no shared profile link with any searched ${otherName} performer either`,
            }
          : {
              unlinkedReason: `${explicit.unlinkedReason}; ${matches.length} searched ${otherName} performers share profile links with this record — ambiguous, refusing to guess`,
            };
    rememberCounterpart(memoKey, result);
    return result;
  } catch (err) {
    // Outage/not-configured/bad payload: the explicit reason stands beside
    // the named failure, so a caller can tell an honest "no published link"
    // from a lookup that never finished. The failure is not memoized so a
    // later call can retry.
    return { ...explicit, failure: sourceError(other, err) };
  }
}

/** The other provider's studio row for one studio reference, resolved only
 * through provider-published cross-provider URLs — never name similarity.
 * StashDB → TPDB is a pure URL read off the cached studio detail, with a
 * /sites/<slug> id canonicalized to the site uuid through the cached site
 * row. TPDB →
 * StashDB has no published reverse pointer (TPDB site rows carry no external
 * ids), so the raw site row's own uuid/short_name build candidate
 * `theporndb.net` URLs and StashDB's exact-URL studio search arbitrates: a
 * candidate wins only when exactly one studio's own `urls` contain it. The
 * live `sites/blacked` case matches two studios, so ambiguity is refused,
 * never guessed. Absence and ambiguity are undefined — and so is a dangling
 * published pointer, where the upstream answers 404 for a site row that no
 * longer exists. An outage, missing credentials, or an unusable payload is
 * an AppError that propagates, so the caller records the failed lookup
 * beside the tiles instead of reading it as absence; a populated document
 * with an unusable shape is still a completed lookup and reads as zero
 * hits. */
export async function studioCounterpart(
  reference: CatalogReference,
): Promise<CatalogReference | undefined> {
  if (reference?.kind !== "studio") return undefined;
  try {
    if (reference.provider === "stashdb") {
      const detail = await getCatalogDetail(reference);
      if (detail === null) return undefined;
      const linked = crossProviderLink(detail).linked;
      if (
        linked?.provider === "tpdb" &&
        linked.kind === "studio" &&
        !isUuid(linked.id)
      ) {
        // The /sites/<slug> URL form publishes the site slug as the id;
        // every comparison, read, and wire reference speaks site uuids, so
        // canonicalize once through the cached site row. An unusable row
        // degrades to absent, never to the slug.
        const body = await tpdbGet<{ data?: { uuid?: unknown } | null }>(
          `/sites/${linked.id}`,
        );
        const uuid = (body?.data ?? null)?.uuid;
        if (!isUuid(uuid)) return undefined;
        return { provider: "tpdb", kind: "studio", id: uuid.toLowerCase() };
      }
      return linked;
    }
    // uuid and slug are the only id shapes the TPDB /sites/ path accepts;
    // anything else is a forged reference, not a lookup failure.
    if (!/^[0-9a-z][0-9a-z-]{0,63}$/i.test(reference.id)) return undefined;
    const body = await tpdbGet<{ data?: unknown }>(`/sites/${reference.id}`);
    const row = body?.data;
    if (row === null || typeof row !== "object") return undefined;
    const r = row as Record<string, unknown>;
    // tpdbStudioDetail keeps neither uuid-in-isolation nor short_name, and
    // one cached transport read serves both candidate URLs.
    const uuid = isUuid(r.uuid) ? r.uuid.toLowerCase() : undefined;
    const shortName = cleanString(r.short_name, 64);
    const candidates: string[] = [];
    if (uuid !== undefined) {
      candidates.push(`https://theporndb.net/studios/${uuid}`);
    }
    if (shortName !== undefined) {
      candidates.push(`https://theporndb.net/sites/${shortName.toLowerCase()}`);
    }
    for (const url of candidates) {
      const want = url.replace(/\/+$/, "").toLowerCase();
      const res = (await stashBatchedQuery(
        "query($url: String!) { queryStudios(input: { url: $url, page: 1, per_page: 5 }) { studios { id name urls { url } } } }",
        { url },
        "queryStudios",
      )) as { studios?: unknown } | null;
      const studios = Array.isArray(res?.studios) ? res.studios : [];
      const hits = studios.filter((s) => {
        if (s === null || typeof s !== "object") return false;
        if (!isUuid(s.id) || !Array.isArray(s.urls)) return false;
        return s.urls.some((u: unknown) => {
          if (u === null || typeof u !== "object" || !("url" in u)) {
            return false;
          }
          const link = u.url;
          return (
            typeof link === "string" &&
            link.replace(/\/+$/, "").toLowerCase() === want
          );
        });
      });
      const id = hits.length === 1 ? hits[0]?.id : undefined;
      if (isUuid(id)) {
        return { provider: "stashdb", kind: "studio", id: id.toLowerCase() };
      }
      // Zero hits or ambiguous hits: try the next candidate URL, never guess.
    }
    return undefined;
  } catch (err) {
    // A 404 is a completed lookup: the published pointer dangles and the
    // counterpart is honestly absent. Any other failure — outage, missing
    // credentials, unusable payload — is an AppError from the transport and
    // propagates so resolveLinked names the failed side instead of reading
    // it as absence.
    if (err instanceof AppError && err.upstreamStatus === 404) {
      return undefined;
    }
    throw err;
  }
}

/** A tag reference: provider, no `kind`. Tags are labels, not entities —
 * CatalogKind is for entities, and widening it would claim a cross-provider
 * identity a label does not have. `native: true` carries the UUID id that
 * can ride a native tag filter; `native: false` marks a uuid-less
 * exact-label match (TPDB sometimes emits numeric-string tag ids): the tag
 * exists there and matches titles by label, but its id can never ride a
 * native criterion — cleanTagIds would 400 the query — so no id is
 * reported. */
export type TagReference =
  | { provider: CatalogProvider; id: string; native: true }
  | { provider: CatalogProvider; native: false };

/** The other provider's tag with an exactly-equal normalized name. Exact
 * name equality (after normalizeFacetName) is honest for tags because a tag
 * IS its name — a label with no deeper entity to be wrong about; it is the
 * one documented deterministic pairing that needs no published URL. It is
 * deliberately NOT used for studios or performers: those are entities whose
 * identity comes only from provider-published URLs, and equal names there
 * would be a guess. A UUID row is preferred as the native counterpart; when
 * only a uuid-less row matches (TPDB numeric-string ids), the reference
 * reports `native: false` — the label exists on the other provider, but its
 * id can never ride a native tag filter. No exact-label match at all →
 * undefined: the one honest absence. A capped or contradicted walk
 * (`complete: false`) cannot prove absence — the label may sit below the
 * walk cap — so the provider's native exact-term search decides pairing in
 * that case. The read is the one-hour listing
 * window, not the month-long suggestion window: an absence here
 * disqualifies a whole browse side, so it must not rest on a month-old
 * vocabulary. An upstream failure throws so callers
 * record the outage instead of reading it as absence. */
export async function tagCounterpart(
  from: CatalogProvider,
  name: string,
): Promise<TagReference | undefined> {
  const target = normalizeFacetName(name);
  if (target === "") return undefined; // an empty label identifies nothing
  const other: CatalogProvider = from === "tpdb" ? "stashdb" : "tpdb";
  const listing = await catalogTagListing(other);
  const exact = (r: { name: string }) => normalizeFacetName(r.name) === target;
  const labelRows = listing.rows.filter((_, i) => listing.folded[i] === target);
  const nativeRow = labelRows.find((r) => isUuid(r.id));
  if (nativeRow !== undefined) {
    return { provider: other, id: nativeRow.id, native: true };
  }
  if (labelRows.length > 0) return { provider: other, native: false };
  // An incomplete listing hides rows below the walk cap: its absence is not
  // evidence. The native exact-term search does not depend on the walk, so
  // it decides; its upstream failures throw like the listing's do.
  if (!listing.complete) {
    const rows = await searchCatalogTags(other, name);
    const nativeHit = rows.find((r) => exact(r) && isUuid(r.id));
    if (nativeHit !== undefined) {
      return { provider: other, id: nativeHit.id, native: true };
    }
    if (rows.some(exact)) return { provider: other, native: false };
  }
  return undefined;
}

/** Tag-label normalization lives in lib/contracts.ts (shared with storage
 * and UI); exact normalized-name equality pairs tags deterministically (a
 * tag is a label; its identity is the name) and is never applied to studios
 * or performers, which are entities paired only through provider-published
 * URLs. */
