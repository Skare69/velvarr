// Seerr-style shared upstream cache for the provider-derived discover
// shelves. Timers are scheduling only — all durable state lives in SQLite:
// the warm loop and every request-path read go through the same read-through
// helper over discover_cache, so a crash or restart loses at most freshness,
// never the answers. Per-user views (Jellyfin recent, requests, shelf order)
// stay live and never touch this module.
//
// The hiddenTags fingerprint is canonical (folded label + ids, sorted and
// deduped), so one tag set maps to one key however the account orders it.
// The warm job only covers the shared (empty hiddenTags) releases + trending
// entries; per-account followed entries are read-through only and go cold
// after the 1h prune or the 500-row cap. The follows half of their key is a
// sha256 of the sorted provider:id list, so a key stays fixed-size however
// many performers the account follows.

import { createHash } from "node:crypto";

import {
  browseTitles,
  parseBrowseQuery,
  searchVisibleCatalog,
  type BrowsePage,
} from "./browse.ts";
import { AppError } from "./http.ts";
import { providerConfigured } from "./providers.ts";
import {
  getDiscoverCache,
  listFollows,
  pruneDiscoverCache,
  putDiscoverCache,
} from "./storage.ts";
import {
  normalizeFacetName,
  type CatalogDetail,
  type CatalogTagSelection,
  type Shelf,
} from "../lib/contracts.ts";
// Exception to "no runtime imports from route modules": followedShelf lives
// in routes/discover.ts today; importing it mirrors how routes import server
// modules. If the shelf builders ever move to src/server, drop this comment.
import {
  facetShelves,
  followedShelf,
  MORE_PREVIEWS,
  SHELF_ITEMS,
} from "../app/api/[...path]/routes/discover.ts";

export const DISCOVER_CACHE_TTL_MS = 5 * 60_000;

// Stryker disable next-line ArithmeticOperator -- consumed only by the warm loop below.
const PRUNE_MAX_AGE_MS = 60 * 60_000;

// In-process join: concurrent misses for one key share a single build.
const inFlight = new Map<string, Promise<unknown>>();

function fingerprint(hiddenTags: CatalogTagSelection[]): string {
  // Covers hiddenTags plus provider configured-ness. Configured-ness comes
  // from providers.ts providerConfigured() — the credential() precedence by
  // construction, so this mirror can never drift. A mismatch could never
  // serve wrong data (a not-configured build throws and is never cached),
  // but identical keys keep the cache stable.
  const configuredTpdb = providerConfigured("tpdb");
  // Stryker disable next-line StringLiteral -- credential() folds every non-tpdb name onto the StashDB credential.
  const configuredStashdb = providerConfigured("stashdb");
  // Canonical: one tag set is one key. Each selection folds to its
  // normalized label plus provider ids — the same pairing tagMatches and
  // mergeTagCounts use — and the set is sorted and deduped, so reordering
  // or re-saving the same tags reuses the cached build instead of forcing
  // a new shared-quota provider run and a new discover_cache row.
  const entries = hiddenTags.map((t) =>
    JSON.stringify([normalizeFacetName(t.name), t.tpdb ?? "", t.stashdb ?? ""]),
  );
  return JSON.stringify([
    [...new Set(entries)].sort(),
    configuredTpdb,
    configuredStashdb,
  ]);
}

export function releasesCacheKey(today: string, fp: string): string {
  // v2: rows written before the throw-through fix cached the settled
  // {status, ...} wrapper this module no longer reads; the bump keeps a
  // deploy from misparsing them (they age out via the 1h prune).
  return `discover:releases2:${today}:${fp}`;
}

export function facetsCacheKey(today: string, fp: string): string {
  return `discover:facets:${today}:${fp}`;
}

export function trendingCacheKey(fp: string): string {
  return `discover:trending:${fp}`;
}

function followedCacheKey(
  accountId: string,
  followsFp: string,
  fp: string,
): string {
  return `discover:followed:${accountId}:${followsFp}:${fp}`;
}

function followsFingerprint(accountId: string): string {
  const rows = listFollows(accountId).map(
    (f) => `${f.reference.provider}:${f.reference.id}`,
  );
  // Hashed, not concatenated: the raw list made one account's follow count
  // set the byte size of its discover_cache key (and its primary-key index
  // entry). The prune caps rows, not bytes.
  return createHash("sha256").update(rows.sort().join(",")).digest("hex");
}

// Source codes that describe a fixed or bounded state rather than an
// outage, per browse.ts: an absent token (provider_not_configured) and a
// soft scan ceiling ("a bounded (if matchless) answer, not an outage").
// Allowlist polarity: any code not listed — upstream_unavailable and
// upstream_timeout today, any new transient code tomorrow — keeps the
// build out of discover_cache, so recovery lands on the next request.
const NON_OUTAGE_SOURCE_CODES: Record<string, true> = {
  provider_not_configured: true,
  // Stryker disable next-line BooleanLiteral -- soft-ceiling streams are unreachable from discovery's fixed builds.
  scan_ceiling: true,
};

function sourceOutage(errors: ReadonlyArray<{ code: string }>): boolean {
  return errors.some((e) => NON_OUTAGE_SOURCE_CODES[e.code] !== true);
}

async function readThrough<T>(
  key: string,
  build: () => Promise<T>,
  cacheable: (value: T) => boolean = () => true,
): Promise<T> {
  const existing = inFlight.get(key);
  if (existing !== undefined) return existing as Promise<T>;
  const pass = (async () => {
    const hit = getDiscoverCache(key);
    if (
      hit !== undefined &&
      // Stryker disable next-line EqualityOperator -- exact-TTL equality needs a same-millisecond Date.now() tie.
      Date.now() - hit.fetchedAt < DISCOVER_CACHE_TTL_MS
    ) {
      return JSON.parse(hit.payload) as T;
    }
    // A failed build propagates: never written, never served stale. A
    // build carrying a source outage returns but is not written: the
    // next miss rebuilds, so recovery lands on the next request instead
    // of after a full TTL.
    const value = await build();
    if (cacheable(value)) {
      putDiscoverCache(key, JSON.stringify(value), Date.now());
    }
    return value;
  })();
  inFlight.set(key, pass);
  try {
    return await pass;
  } finally {
    inFlight.delete(key);
  }
}

export async function cachedReleases(
  hiddenTags: CatalogTagSelection[],
  today: string,
): Promise<PromiseSettledResult<BrowsePage>> {
  // The build may throw: a failure propagates out of readThrough, so an
  // outage is never written to discover_cache and never served stale —
  // same contract as cachedTrending/cachedFollowed. Only the caller sees
  // the settled shape.
  try {
    return {
      status: "fulfilled",
      value: await readThrough<BrowsePage>(
        releasesCacheKey(today, fingerprint(hiddenTags)),
        () =>
          browseTitles(
            parseBrowseQuery(
              new URLSearchParams({
                // Stryker disable next-line StringLiteral -- type steers only entity notices and mixed-sort refusals this fixed build never carries.
                type: "all",
                sort: "recency",
                // Stryker disable next-line StringLiteral -- the merge and both providers fold the dropped direction onto desc.
                direction: "desc",
                date: today,
                date_operation: "<=",
                // Stryker disable next-line StringLiteral -- parseBrowseQuery maps an empty page to 1.
                page: "1",
                perPage: String(SHELF_ITEMS + MORE_PREVIEWS),
              }),
            ),
            hiddenTags,
          ),
        // A page whose sources are in outage degrades live instead of
        // pinning the outage for a TTL. Config-state and scan-ceiling
        // errors are fixed facts: a one-token deployment still caches.
        (page) => !sourceOutage(page.errors),
      ),
    };
  } catch (e) {
    return { status: "rejected", reason: e };
  }
}

export async function cachedTrending(
  hiddenTags: CatalogTagSelection[],
): Promise<CatalogDetail[]> {
  return readThrough<CatalogDetail[]>(
    trendingCacheKey(fingerprint(hiddenTags)),
    () =>
      searchVisibleCatalog(
        {
          // Stryker disable next-line StringLiteral -- searchCatalog folds every non-tpdb provider onto the StashDB scene path.
          provider: "stashdb",
          kind: "scene",
          sort: "trending",
          // Stryker disable next-line StringLiteral -- the scene query folds every non-asc direction onto DESC.
          direction: "desc",
          page: 1,
          perPage: SHELF_ITEMS + MORE_PREVIEWS,
        },
        hiddenTags,
      ).then((page) => page.items),
  );
}

export async function cachedFollowed(
  accountId: string,
  hiddenTags: CatalogTagSelection[],
): Promise<Shelf | null> {
  return readThrough<Shelf | null>(
    followedCacheKey(
      accountId,
      followsFingerprint(accountId),
      fingerprint(hiddenTags),
    ),
    () => followedShelf(accountId, hiddenTags),
    // A shelf whose sources are in outage degrades live instead of
    // pinning the outage for a TTL. null is an empty filmography.
    (shelf) => shelf === null || shelfCacheable(shelf),
  );
}

// Config-state or scan-ceiling errors are fixed facts that cache like any
// clean build; any outage keeps the shelf out of discover_cache. The
// error-only shape repeats the first error's code.
function shelfCacheable(shelf: Shelf): boolean {
  return (
    (shelf.error === undefined ||
      NON_OUTAGE_SOURCE_CODES[shelf.error.code] === true) &&
    !sourceOutage(shelf.errors ?? [])
  );
}

/** The Studios and Genres shelves, built once from one cachedReleases
 * result and shared: both shelf loads read one build instead of each
 * repeating the studio enrichment and the counterpart lookups. Same
 * throw-through rule as cachedReleases: an outage on either shelf or a
 * failed studio detail read (a degraded name-only tile) is never cached. */
export async function cachedFacetShelves(
  hiddenTags: CatalogTagSelection[],
  today: string,
): Promise<Shelf[]> {
  let degraded = false;
  return readThrough<Shelf[]>(
    facetsCacheKey(today, fingerprint(hiddenTags)),
    async () =>
      facetShelves(await cachedReleases(hiddenTags, today), () => {
        degraded = true;
      }),
    (shelves) => !degraded && shelves.every(shelfCacheable),
  );
}

// Stryker disable all -- scheduling and logging glue whose building blocks
// (cachedReleases/cachedTrending/prune) are tested directly.
export function startDiscoveryLoop(): void {
  const g = globalThis as typeof globalThis & {
    __velvarrDiscoveryLoopStarted?: boolean;
  };
  if (g.__velvarrDiscoveryLoopStarted) return;
  g.__velvarrDiscoveryLoopStarted = true;
  let passInFlight = false;
  const pass = async (): Promise<string> => {
    if (passInFlight) return "skipped (pass in flight)";
    passInFlight = true;
    try {
      const today = new Date().toISOString().slice(0, 10);
      let releases = "ok";
      let trending = "ok";
      try {
        const settledReleases = await cachedReleases([], today);
        if (settledReleases.status === "rejected") {
          releases =
            settledReleases.reason instanceof AppError
              ? settledReleases.reason.code
              : String(settledReleases.reason);
        }
      } catch (e) {
        releases = e instanceof Error ? e.message : String(e);
      }
      try {
        await cachedTrending([]);
      } catch (e) {
        trending = e instanceof Error ? e.message : String(e);
      }
      const pruned = pruneDiscoverCache(PRUNE_MAX_AGE_MS);
      return `releases ${releases}/trending ${trending}/pruned ${pruned}`;
    } finally {
      passInFlight = false;
    }
  };
  // ponytail: fixed 5min cadence, no shutdown wiring — a killed mid-pass
  // leaves at most a missing refresh; the interval dies with process.exit.
  const run = () => {
    void pass()
      .then((line) => console.log(`[velvarr] discovery warm: ${line}`))
      .catch((e) => {
        // pass() never rejects by construction; this guards the interval.
        console.error(
          `[velvarr] discovery warm failed: ${e instanceof Error ? e.message : String(e)}`,
        );
      });
  };
  run();
  // unref mirrors the acquisition loop: scheduling must never hold the
  // process open (a test that starts the loop would otherwise never exit;
  // in production the HTTP listener holds the process regardless).
  const timer = setInterval(run, DISCOVER_CACHE_TTL_MS);
  timer.unref?.();
}
// Stryker restore all
