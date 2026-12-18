// Discovery cache unit tests: the documented cache-key shape, the
// read-through TTL over the SQLite-backed discover_cache, the in-flight join
// for concurrent misses, and the failure-propagation contract for a failed
// shelf build. Uses the zero-follow null shelf (no upstream contact) plus
// stubbed fetches for the releases and trending builds. No real network, no
// real credentials: every fetch is stubbed and the base URLs point at a
// discard port the stub never dials.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
// Pins the throwaway VELVARR_DATA_DIR so a single-file run (no --import
// preload) never falls back to the persistent repo ./data database.
import "./setup.ts";

import {
  MORE_PREVIEWS,
  SHELF_ITEMS,
} from "../src/app/api/[...path]/routes/discover.ts";
import {
  DISCOVER_CACHE_TTL_MS,
  cachedFacetShelves,
  cachedFollowed,
  cachedReleases,
  cachedTrending,
  facetsCacheKey,
  releasesCacheKey,
  trendingCacheKey,
} from "../src/server/discovery.ts";
import type * as DiscoveryModule from "../src/server/discovery.ts";
import { normalizeFacetName, type FacetItem } from "../src/lib/contracts.ts";
import { AppError } from "../src/server/http.ts";
import { resetMetaCache } from "../src/server/providers.ts";
import {
  followPerformer,
  getConfig,
  getDiscoverCache,
  importAccounts,
  listFollows,
  putDiscoverCache,
  updateAccount,
} from "../src/server/storage.ts";

const TPDB_TOKEN = "tpdb-fixture-token-0001";
const STASH_TOKEN = "stashdb-fixture-key-0001";
const DISCARD = "http://127.0.0.1:9";

/** Mirrors discovery.ts's documented fingerprint shape (api.test.ts keeps
 * the same mirror for the releases key); a mismatch fails the
 * key-addressed assertions, so a fingerprint mutation cannot hide. The
 * hiddenTags half is canonical — folded label + ids per selection, sorted
 * and deduped — mirroring fingerprint() exactly. */
function fingerprint(
  hiddenTags: unknown[],
  env: { tpdb?: string; stashdb?: string } = {},
): string {
  const stored = getConfig()?.providers;
  const tpdb =
    stored?.tpdbApiToken ??
    (env.tpdb !== undefined ? env.tpdb : process.env.TPDB_API_TOKEN);
  const stashdb =
    stored?.stashdbApiKey ??
    (env.stashdb !== undefined ? env.stashdb : process.env.STASHDB_API_KEY);
  const entries = hiddenTags.map((t) => {
    const sel = t as { name: string; tpdb?: string; stashdb?: string };
    return JSON.stringify([
      normalizeFacetName(sel.name),
      sel.tpdb ?? "",
      sel.stashdb ?? "",
    ]);
  });
  return JSON.stringify([
    [...new Set(entries)].sort(),
    typeof tpdb === "string" && tpdb.trim() !== "",
    typeof stashdb === "string" && stashdb.trim() !== "",
  ]);
}

/** The documented followed-cache key; discovery.ts computes the same key on
 * every cachedFollowed call for the account. The follows half is a sha256
 * of the sorted provider:id list. */
function followedKey(accountId: string, fp: string): string {
  const rows = listFollows(accountId).map(
    (f) => `${f.reference.provider}:${f.reference.id}`,
  );
  const follows = createHash("sha256")
    .update(rows.sort().join(","))
    .digest("hex");
  return `discover:followed:${accountId}:${follows}:${fp}`;
}

const TOKEN_KEYS = [
  "TPDB_API_TOKEN",
  "STASHDB_API_KEY",
  "TPDB_BASE_URL",
  "STASHDB_BASE_URL",
] as const;

/** Sets provider tokens and base URLs for one run; absent values delete. */
function withEnv(
  values: Partial<Record<(typeof TOKEN_KEYS)[number], string | undefined>>,
  run: () => unknown,
): Promise<unknown> | unknown {
  const saved = TOKEN_KEYS.map((k) => [k, process.env[k]] as const);
  for (const k of TOKEN_KEYS) {
    const v = values[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const done = () => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  try {
    const result = run();
    if (result instanceof Promise) return result.finally(done);
    done();
    return result;
  } catch (error) {
    done();
    throw error;
  }
}

const NO_PROVIDERS = {
  TPDB_API_TOKEN: undefined,
  STASHDB_API_KEY: undefined,
} as const;

test("cache keys follow the documented discover: prefix shape", () => {
  // releases2: the suffix versioned the key when the outage-caching fix
  // changed the cached payload shape, busting every pre-existing entry.
  assert.equal(
    releasesCacheKey("2026-10-15", "fp1"),
    "discover:releases2:2026-10-15:fp1",
  );
  assert.equal(trendingCacheKey("fp2"), "discover:trending:fp2");
});

test("the fingerprint covers provider configured-ness, trimming empty tokens", async () => {
  await withEnv({ ...NO_PROVIDERS }, async () => {
    assert.equal(await cachedFollowed("acct-unconfigured", []), null);
    assert.ok(
      getDiscoverCache(followedKey("acct-unconfigured", fingerprint([], {}))),
      "unconfigured tokens give the [false,false] key",
    );
  });
  await withEnv({ TPDB_API_TOKEN: TPDB_TOKEN }, async () => {
    assert.equal(await cachedFollowed("acct-tpdb", []), null);
    assert.ok(
      getDiscoverCache(
        followedKey("acct-tpdb", fingerprint([], { tpdb: TPDB_TOKEN })),
      ),
      "a set TPDB token flips the first flag",
    );
  });
  await withEnv({ TPDB_API_TOKEN: "   " }, async () => {
    assert.equal(await cachedFollowed("acct-blank", []), null);
    assert.ok(
      getDiscoverCache(followedKey("acct-blank", fingerprint([], {}))),
      "a whitespace-only token counts as unconfigured",
    );
  });
  await withEnv({ TPDB_API_TOKEN: "" }, async () => {
    assert.equal(await cachedFollowed("acct-empty", []), null);
    assert.ok(
      getDiscoverCache(followedKey("acct-empty", fingerprint([], {}))),
      "an empty-string token counts as unconfigured",
    );
  });
  await withEnv({ STASHDB_API_KEY: STASH_TOKEN }, async () => {
    assert.equal(await cachedFollowed("acct-stash", []), null);
    assert.ok(
      getDiscoverCache(
        followedKey("acct-stash", fingerprint([], { stashdb: STASH_TOKEN })),
      ),
      "a set StashDB token flips the second flag",
    );
  });
  await withEnv({ STASHDB_API_KEY: "   " }, async () => {
    assert.equal(await cachedFollowed("acct-stash-blank", []), null);
    assert.ok(
      getDiscoverCache(followedKey("acct-stash-blank", fingerprint([], {}))),
      "a whitespace-only StashDB token counts as unconfigured",
    );
  });
});

test("the read-through cache serves fresh entries and rebuilds stale ones", async () => {
  await withEnv({ ...NO_PROVIDERS }, async () =>
    assert.equal(await cachedFollowed("acct-ttl", []), null),
  );
  // The mirror key is computed under the same provider env as the build:
  // an ambient TPDB or StashDB token otherwise fingerprints the mirror
  // differently from the real cachedFollowed call inside withEnv.
  const key = (await withEnv({ ...NO_PROVIDERS }, async () => {
    assert.equal(await cachedFollowed("acct-ttl", []), null);
    return followedKey("acct-ttl", fingerprint([], {}));
  })) as string;
  assert.ok(getDiscoverCache(key), "the cold build wrote the documented key");

  // A fresh entry is served without a rebuild: poison the payload and the
  // poisoned value must come back.
  putDiscoverCache(key, JSON.stringify({ served: "hit" }), Date.now());
  await withEnv({ ...NO_PROVIDERS }, async () =>
    assert.deepEqual(await cachedFollowed("acct-ttl", []), { served: "hit" }),
  );

  // An entry aged past the TTL is rebuilt from the source (a null shelf).
  putDiscoverCache(
    key,
    JSON.stringify({ served: "stale" }),
    Date.now() - DISCOVER_CACHE_TTL_MS - 1,
  );
  await withEnv({ ...NO_PROVIDERS }, async () =>
    assert.equal(await cachedFollowed("acct-ttl", []), null),
  );
});

function jsonReply(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

const EMPTY_STASH_PAGE = {
  data: { queryScenes: { count: 0, scenes: [] } },
};

test("concurrent misses share one build; a failed build rejects with the provider-named reason", async () => {
  const realFetch = globalThis.fetch;
  // Fulfilling fake: GraphQL scene queries and TPDB listings answer empty.
  let listingUrl = "";
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/graphql")) return jsonReply(EMPTY_STASH_PAGE);
    listingUrl = url;
    return jsonReply({ data: [], links: {}, meta: {} });
  }) as typeof fetch;
  try {
    await withEnv(
      {
        TPDB_API_TOKEN: TPDB_TOKEN,
        STASHDB_API_KEY: STASH_TOKEN,
        TPDB_BASE_URL: DISCARD,
        STASHDB_BASE_URL: DISCARD,
      },
      async () => {
        const today = "2026-10-15";
        const [a, b] = await Promise.all([
          cachedReleases([], today),
          cachedReleases([], today),
        ]);
        assert.equal(a.status, "fulfilled");
        assert.equal(b.status, "fulfilled");
        assert.ok(a.status === "fulfilled" && b.status === "fulfilled");
        assert.ok(
          Object.is(a.value, b.value),
          "the in-flight join serves both callers from one build",
        );
        assert.deepEqual(a.value.items, []);
        // The listing request carries the wire shape discovery.ts builds:
        // the route-constant page size and the release-date bound. The
        // movie type rides the /movies path, so no type= param appears.
        assert.ok(
          listingUrl.includes(
            `per_page=${String(SHELF_ITEMS + MORE_PREVIEWS)}`,
          ),
          `page size pins the route constants: ${listingUrl}`,
        );
        assert.ok(listingUrl.includes("date=2026-10-15"), listingUrl);
        assert.ok(
          listingUrl.includes(`date_operation=${encodeURIComponent("<=")}`),
          listingUrl,
        );
        assert.match(listingUrl, /\/movies\?/, listingUrl);
      },
    );

    // Throwing fake: every upstream contact fails. Phase A warmed the
    // in-process metaCache under the releases builds; drop it so the
    // failing build genuinely reaches the (throwing) stub.
    resetMetaCache();
    globalThis.fetch = (async () => {
      throw new Error("tpdb down");
    }) as typeof fetch;
    await withEnv(
      {
        TPDB_API_TOKEN: TPDB_TOKEN,
        STASHDB_API_KEY: STASH_TOKEN,
        TPDB_BASE_URL: DISCARD,
        STASHDB_BASE_URL: DISCARD,
      },
      async () => {
        const today = "2026-10-15";
        const hidden = [{ name: "Force Rebuild" }];
        const [x, y] = await Promise.all([
          cachedReleases(hidden, today),
          cachedReleases(hidden, today),
        ]);
        assert.equal(x.status, "rejected");
        assert.equal(y.status, "rejected");
        assert.ok(x.status === "rejected");
        const reason = x.reason as AppError;
        assert.ok(reason instanceof AppError);
        assert.equal(reason.status, 502);
        assert.equal(reason.code, "provider_unavailable");
        assert.match(reason.message, /^tpdb: .+; stashdb: .+$/);
        // The failed build propagates out of readThrough: an outage is
        // never written to discover_cache and never served stale.
      },
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

// VELV-387: the join must be process-wide, not per module copy. Next bundles
// discovery.ts separately into the API routes and the instrumentation warm
// loop, so a plain module map gives each bundle copy its own join and a cold
// start builds one discover_cache key twice (the same bundling VELV-355
// solved for the TPDB challenge state). Importing the module twice through
// different specifiers reproduces exactly that: two module records, one
// process, one shared registry.
test("two module copies of discovery join one key into one build", async () => {
  const realFetch = globalThis.fetch;
  // Graphql answers empty and stays out of the count; the gate holds the
  // first listing open so both copies are inside readThrough together
  // before either can finish. Once the gate opens, requestJson's 10-minute
  // provider meta cache serves the second copy's duplicate build from the
  // first copy's response bytes — one wire call in either state — so the
  // wire count pins provider quota while value identity proves the join:
  // each independent build constructs a fresh result object, and only a
  // shared join serves both copies one object.
  let builds = 0;
  const gate = Promise.withResolvers<void>();
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/graphql")) return jsonReply(EMPTY_STASH_PAGE);
    builds += 1;
    await gate.promise;
    return jsonReply({ data: [], links: {}, meta: {} });
  }) as typeof fetch;
  try {
    await withEnv(
      {
        TPDB_API_TOKEN: TPDB_TOKEN,
        STASHDB_API_KEY: STASH_TOKEN,
        TPDB_BASE_URL: DISCARD,
        STASHDB_BASE_URL: DISCARD,
      },
      async () => {
        const copyA = import("../src/server/discovery.ts");
        const secondCopySpecifier =
          "../src/server/discovery.ts?velv-387-second-copy";
        const copyB = import(secondCopySpecifier) as Promise<
          typeof DiscoveryModule
        >;
        // A fresh day key: the join test above caches the empty releases
        // build for 2026-10-15, and a cache hit would never build at all.
        // resetMetaCache keeps requestJson's 10-minute provider meta cache
        // from absorbing the second copy's duplicate listing without a wire
        // call — the count must see both builds, not one build's request.
        const today = "2026-11-20";
        resetMetaCache();
        const pa = (await copyA).cachedReleases([], today);
        const pb = (await copyB).cachedReleases([], today);
        gate.resolve();
        const [a, b] = await Promise.all([pa, pb]);
        assert.equal(a.status, "fulfilled");
        assert.equal(b.status, "fulfilled");
        assert.equal(
          builds,
          1,
          "two copies cost one listing wire call: a duplicate build must not reach the provider twice",
        );
        assert.ok(
          a.status === "fulfilled" &&
            b.status === "fulfilled" &&
            Object.is(a.value, b.value),
          "both copies serve the one build's value object",
        );
      },
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("one hidden-tag set maps to one build across orderings and duplicates", async () => {
  const realFetch = globalThis.fetch;
  let builds = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (String(input).includes("/graphql")) return jsonReply(EMPTY_STASH_PAGE);
    builds += 1;
    return jsonReply({ data: [], links: {}, meta: {} });
  }) as typeof fetch;
  try {
    await withEnv(
      {
        TPDB_API_TOKEN: TPDB_TOKEN,
        STASHDB_API_KEY: STASH_TOKEN,
        TPDB_BASE_URL: DISCARD,
        STASHDB_BASE_URL: DISCARD,
      },
      async () => {
        // Each layer must start cold per call: requestJson's 10-minute
        // metaCache would otherwise serve a reordered set's rebuild without
        // a wire call and hide the very miss this test hunts.
        resetMetaCache();
        const today = "2026-10-16";
        const horror = {
          name: "Cardinality Probe Horror",
          stashdb: "00000000-0000-4000-8000-00000000000a",
        };
        const scifi = {
          name: "Cardinality Probe Sci Fi",
          tpdb: "00000000-0000-4000-8000-00000000000b",
        };
        const first = await cachedReleases([scifi, horror], today);
        assert.equal(first.status, "fulfilled");
        const afterFirst = builds;
        assert.ok(afterFirst >= 1, "a cold build reaches the provider");
        // The same set in another order is the same key: served from the
        // cache, no second provider build, no second cache row.
        resetMetaCache();
        const reordered = await cachedReleases([horror, scifi], today);
        assert.equal(reordered.status, "fulfilled");
        assert.equal(builds, afterFirst, "a reordered set must not rebuild");
        // A duplicated selection is the same set too.
        resetMetaCache();
        const duped = await cachedReleases([horror, scifi, scifi], today);
        assert.equal(duped.status, "fulfilled");
        assert.equal(
          builds,
          afterFirst,
          "a duplicated selection is the same set",
        );
        // The shared build sits at the documented key of either ordering.
        assert.ok(
          getDiscoverCache(
            releasesCacheKey(today, fingerprint([scifi, horror])),
          ),
          "the documented key holds the shared build",
        );
      },
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a partial provider outage answers with errors but writes no cache row", async () => {
  const realFetch = globalThis.fetch;
  // StashDB fails, TPDB answers empty: the build fulfills with the dead
  // side named in errors — the degraded shape the old code cached for a
  // full TTL. resetMetaCache makes the build genuinely reach this stub.
  resetMetaCache();
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (String(input).includes("/graphql")) throw new Error("stashdb down");
    return jsonReply({ data: [], links: {}, meta: {} });
  }) as typeof fetch;
  try {
    await withEnv(
      {
        TPDB_API_TOKEN: TPDB_TOKEN,
        STASHDB_API_KEY: STASH_TOKEN,
        TPDB_BASE_URL: DISCARD,
        STASHDB_BASE_URL: DISCARD,
      },
      async () => {
        const today = "2026-10-16";
        const settled = await cachedReleases([], today);
        assert.ok(settled.status === "fulfilled");
        assert.deepEqual(
          settled.value.errors.map((e) => e.provider),
          ["stashdb"],
        );
        assert.deepEqual(settled.value.items, []);
        assert.equal(
          getDiscoverCache(
            releasesCacheKey(
              today,
              fingerprint([], { tpdb: TPDB_TOKEN, stashdb: STASH_TOKEN }),
            ),
          ),
          undefined,
          "a degraded page is returned but never written to discover_cache",
        );

        // Same contract on the followed rail: the stashdb follow's side
        // fails, the shelf degrades with the named error, nothing caches.
        resetMetaCache();
        importAccounts([
          {
            id: "acct-partial",
            name: "Partial",
            isDisabled: false,
            enableRemoteAccess: false,
            enableMediaPlayback: false,
            isAdministrator: false,
          },
        ]);
        updateAccount("acct-partial", {
          enabled: true,
          role: "requester",
          libraryIds: [],
        });
        followPerformer(
          "acct-partial",
          {
            provider: "stashdb",
            kind: "performer",
            id: "22345678-1234-4123-8123-123412341234",
          },
          "Performer Two",
          null,
        );
        const shelf = await cachedFollowed("acct-partial", []);
        assert.ok(shelf !== null && shelf.error !== undefined);
        assert.equal(shelf.error.code, "upstream_unavailable");
        assert.equal(
          getDiscoverCache(
            followedKey(
              "acct-partial",
              fingerprint([], { tpdb: TPDB_TOKEN, stashdb: STASH_TOKEN }),
            ),
          ),
          undefined,
          "a degraded shelf is returned but never written to discover_cache",
        );

        // Config-state errors are fixed facts, not outages: a one-token
        // deployment still caches. StashDB unconfigured (the key deleted),
        // TPDB healthy: the fulfilled page names provider_not_configured
        // and MUST land in discover_cache.
        await withEnv(
          {
            TPDB_API_TOKEN: TPDB_TOKEN,
            STASHDB_API_KEY: undefined,
            TPDB_BASE_URL: DISCARD,
            STASHDB_BASE_URL: DISCARD,
          },
          async () => {
            const today = "2026-10-17";
            const unconfigured = await cachedReleases([], today);
            assert.ok(unconfigured.status === "fulfilled");
            assert.deepEqual(
              unconfigured.value.errors.map((e) => [e.provider, e.code]),
              [["stashdb", "provider_not_configured"]],
            );
            assert.ok(
              getDiscoverCache(
                releasesCacheKey(today, fingerprint([], { tpdb: TPDB_TOKEN })),
              ),
              "absence by config is not an outage: the page caches",
            );
            // The followed rail's error-only shape repeats the first
            // error's code, so the same rule caches it.
            const shelf = await cachedFollowed("acct-partial", []);
            assert.ok(shelf !== null && shelf.error !== undefined);
            assert.equal(shelf.error.code, "provider_not_configured");
            assert.ok(
              getDiscoverCache(
                followedKey(
                  "acct-partial",
                  fingerprint([], { tpdb: TPDB_TOKEN }),
                ),
              ),
              "the provider_not_configured error-only shelf caches",
            );
          },
        );
      },
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("the trending build returns the provider page items through the cache", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    assert.match(String(input), /\/graphql$/);
    return jsonReply(EMPTY_STASH_PAGE);
  }) as typeof fetch;
  try {
    await withEnv(
      {
        TPDB_API_TOKEN: TPDB_TOKEN,
        STASHDB_API_KEY: STASH_TOKEN,
        TPDB_BASE_URL: DISCARD,
        STASHDB_BASE_URL: DISCARD,
      },
      async () => {
        assert.deepEqual(await cachedTrending([]), []);
        assert.ok(
          getDiscoverCache(
            trendingCacheKey(
              fingerprint([], {
                tpdb: TPDB_TOKEN,
                stashdb: STASH_TOKEN,
              }),
            ),
          ),
          "the trending build wrote the documented key",
        );
      },
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("the trending build asks the provider for the trending scene page", async () => {
  const realFetch = globalThis.fetch;
  // The earlier trending test warmed the in-process metaCache; drop it so
  // this build genuinely reaches the stub.
  resetMetaCache();
  // The earlier trending test also wrote a fresh discover_cache row; age it
  // past the TTL so this build genuinely reaches the stub.
  putDiscoverCache(
    trendingCacheKey(
      fingerprint([], { tpdb: TPDB_TOKEN, stashdb: STASH_TOKEN }),
    ),
    "stale",
    Date.now() - DISCOVER_CACHE_TTL_MS - 1,
  );
  let body = "";
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.match(String(input), /\/graphql$/);
    body = String(init?.body);
    return jsonReply(EMPTY_STASH_PAGE);
  }) as typeof fetch;
  try {
    await withEnv(
      {
        TPDB_API_TOKEN: TPDB_TOKEN,
        STASHDB_API_KEY: STASH_TOKEN,
        TPDB_BASE_URL: DISCARD,
        STASHDB_BASE_URL: DISCARD,
      },
      async () => {
        assert.deepEqual(await cachedTrending([]), []);
      },
    );
  } finally {
    globalThis.fetch = realFetch;
  }
  // The GraphQL variables carry the search: the route-constant page size
  // and the trending sort. Pin the literal as serialized (no spaces).
  assert.ok(body.includes(`"per_page":${SHELF_ITEMS + MORE_PREVIEWS}`), body);
  assert.ok(body.includes("TRENDING"), body);
  assert.ok(body.includes('"DESC"'), body);
});

test("the followed cache key folds the account's follows into the key", async () => {
  // An admitted account with two follow rows: the key must carry the rows'
  // provider:id pairs, not collapse to the zero-follow shape.
  importAccounts([
    {
      id: "acct-follow",
      name: "Follower",
      isDisabled: false,
      enableRemoteAccess: false,
      enableMediaPlayback: false,
      isAdministrator: false,
    },
  ]);
  updateAccount("acct-follow", {
    enabled: true,
    role: "requester",
    libraryIds: [],
  });
  followPerformer(
    "acct-follow",
    {
      provider: "tpdb",
      kind: "performer",
      id: "00000000-0000-4000-8000-000000000000",
    },
    "Performer Zero",
    null,
  );
  // A second row whose id sorts after the first: storage returns
  // newest-first, so inserting the larger id last leaves the SQL order
  // reversed against lexicographic order — exactly the disorder the key's
  // defensive sort exists to normalize. (Small id last yields rows that are
  // already sorted, and a dropped sort then survives.)
  followPerformer(
    "acct-follow",
    {
      provider: "tpdb",
      kind: "performer",
      id: "12341234-1234-4123-8123-123412341234",
    },
    "Performer One",
    null,
  );
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (String(input).includes("/graphql")) return jsonReply(EMPTY_STASH_PAGE);
    return jsonReply({ data: [], links: {}, meta: {} });
  }) as typeof fetch;
  try {
    await withEnv(
      {
        TPDB_API_TOKEN: TPDB_TOKEN,
        STASHDB_API_KEY: STASH_TOKEN,
        TPDB_BASE_URL: DISCARD,
        STASHDB_BASE_URL: DISCARD,
      },
      async () => {
        // An empty filmography answers a null shelf and still writes the
        // key this account's follow row hashes into.
        assert.equal(await cachedFollowed("acct-follow", []), null);
        assert.ok(
          getDiscoverCache(
            followedKey(
              "acct-follow",
              fingerprint([], {
                tpdb: TPDB_TOKEN,
                stashdb: STASH_TOKEN,
              }),
            ),
          ),
          "the follow row's provider:id pair is part of the key",
        );
      },
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("the followed cache key stays fixed-size with 10 000 follows", async () => {
  // The key once concatenated every follow id: one account's follow count
  // set the byte size of a shared discover_cache row and its index entry.
  importAccounts([
    {
      id: "acct-many",
      name: "Many",
      isDisabled: false,
      enableRemoteAccess: false,
      enableMediaPlayback: false,
      isAdministrator: false,
    },
  ]);
  updateAccount("acct-many", {
    enabled: true,
    role: "requester",
    libraryIds: [],
  });
  const follow = (i: number) =>
    followPerformer(
      "acct-many",
      {
        provider: "tpdb",
        kind: "performer",
        id: `${i.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`,
      },
      `Performer ${i}`,
      null,
    );
  const storedKeys = (): string[] => {
    const raw = new DatabaseSync(
      join(process.env.VELVARR_DATA_DIR!, "velvarr.sqlite"),
    );
    try {
      return (
        raw
          .prepare(
            "SELECT key FROM discover_cache WHERE key LIKE 'discover:followed:acct-many:%'",
          )
          .all() as { key: string }[]
      ).map((row) => row.key);
    } finally {
      raw.close();
    }
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    jsonReply({ data: [], links: {}, meta: {} })) as typeof fetch;
  try {
    await withEnv(
      { ...NO_PROVIDERS, TPDB_API_TOKEN: TPDB_TOKEN, TPDB_BASE_URL: DISCARD },
      async () => {
        follow(0);
        assert.equal(await cachedFollowed("acct-many", []), null);
        const [one] = storedKeys();
        // The per-account follow cap (VELV-246) refuses the remaining
        // 9 999 through the storage API, so they are seeded raw: the pin
        // here is the key's fixed size over follow count, a property of
        // the fingerprint that must hold even if an account somehow
        // holds more rows than the cap allows.
        const raw = new DatabaseSync(
          join(process.env.VELVARR_DATA_DIR!, "velvarr.sqlite"),
        );
        try {
          // One durable commit covers the fixture, not one per inserted row.
          raw.exec("BEGIN");
          const insertMany = raw.prepare(
            "INSERT INTO performer_follows (id, account_id, provider, external_id, name, image_url, created_at, linked_provider, linked_external_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
          );
          for (let i = 1; i < 10_000; i++) {
            insertMany.run(
              `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
              "acct-many",
              "tpdb",
              `${i.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`,
              `Performer ${i}`,
              null,
              Date.now(),
              null,
              null,
            );
          }
          raw.exec("COMMIT");
        } catch (error) {
          if (raw.isTransaction) raw.exec("ROLLBACK");
          throw error;
        } finally {
          raw.close();
        }
        assert.equal(listFollows("acct-many").length, 10_000);
        assert.equal(await cachedFollowed("acct-many", []), null);
        const many = storedKeys().find((key) => key !== one);
        assert.ok(one !== undefined && many !== undefined, "two stored keys");
        // New follows still change the key, but never its size.
        assert.equal(many.length, one.length);
        assert.equal(
          many,
          followedKey("acct-many", fingerprint([], { tpdb: TPDB_TOKEN })),
        );
      },
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

// --- VELV-362 triage additions ---

test("a poisoned entry aged one millisecond is still served within the TTL", async () => {
  // The fresh-entry pin once rode a same-millisecond tie: a 0ms-old row
  // satisfies even a mutated TTL (5 / 60_000 ≈ 0). Aging the row 1ms makes
  // the fresh read deterministic: 1 < 300000 serves the poisoned payload;
  // the mutant's ~0 TTL misses it and rebuilds the null shelf.
  const key = (await withEnv({ ...NO_PROVIDERS }, () =>
    followedKey("acct-fresh-hit", fingerprint([], {})),
  )) as string;
  putDiscoverCache(
    key,
    JSON.stringify({ served: "fresh-hit" }),
    Date.now() - 1,
  );
  await withEnv({ ...NO_PROVIDERS }, async () =>
    assert.deepEqual(await cachedFollowed("acct-fresh-hit", []), {
      served: "fresh-hit",
    }),
  );
});

test("the read-through returns the built value through the request path", async () => {
  // readThrough's try block hands the awaited build back to the caller.
  // Emptying it makes every cached read answer undefined, so all three
  // rails must carry their built value in the fulfilled shape.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (String(input).includes("/graphql")) return jsonReply(EMPTY_STASH_PAGE);
    return jsonReply({ data: [], links: {}, meta: {} });
  }) as typeof fetch;
  try {
    await withEnv(
      {
        TPDB_API_TOKEN: TPDB_TOKEN,
        STASHDB_API_KEY: STASH_TOKEN,
        TPDB_BASE_URL: DISCARD,
        STASHDB_BASE_URL: DISCARD,
      },
      async () => {
        resetMetaCache();
        const today = "2027-02-01";
        const settled = await cachedReleases([], today);
        assert.ok(settled.status === "fulfilled");
        assert.deepEqual(settled.value.items, []);
        assert.equal(settled.value.page, 1);
        assert.equal(settled.value.perPage, SHELF_ITEMS + MORE_PREVIEWS);
        assert.deepEqual(settled.value.errors, []);
        assert.deepEqual(settled.value.notices, []);
        assert.deepEqual(await cachedTrending([]), []);
        assert.deepEqual(await cachedFollowed("acct-passthrough", []), null);
      },
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("the trending build filters hidden tags before serving", async () => {
  // searchVisibleCatalog takes the hidden-filtering stream path only for a
  // scene-kind query with hidden tags; a dropped kind literal skips the
  // filter and the hidden scene leaks into the trending rail.
  const realFetch = globalThis.fetch;
  resetMetaCache();
  const scene = {
    id: "00000000-0000-4000-8000-00000000e001",
    title: "Probe Scene Hidden",
    tags: [{ id: "00000000-0000-4000-8000-00000000e002", name: "Probe Genre" }],
  };
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = String((init?.body as string) ?? "");
    assert.ok(body.includes("queryScenes"), body);
    return jsonReply({ data: { queryScenes: { count: 1, scenes: [scene] } } });
  }) as typeof fetch;
  try {
    await withEnv(
      { STASHDB_API_KEY: STASH_TOKEN, STASHDB_BASE_URL: DISCARD },
      async () => {
        assert.deepEqual(
          (await cachedTrending([])).map((d) => d.title),
          ["Probe Scene Hidden"],
        );
        resetMetaCache();
        assert.deepEqual(await cachedTrending([{ name: "Probe Genre" }]), []);
      },
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

/** One facet-scenario fetch stub: the TPDB movie listing, the StashDB scene
 * listing and findStudio detail, the TPDB site detail read and the TPDB tag
 * walk. The scenario owns its rows, ids and failure knobs, so every test
 * uses its own data and no stub answer crosses a test boundary. */
function facetFetchStub(scenario: {
  movies: unknown[];
  studioId: string;
  studioName: string;
  sceneId: string;
  sceneTitle: string;
  tag: { id: string; name: string };
  stashStudioLinks: { url: string; type: string }[];
  siteReadsFail: boolean;
  tagWalkFails: boolean;
}): typeof fetch {
  const scene = {
    id: scenario.sceneId,
    title: scenario.sceneTitle,
    date: "2026-12-02",
    studio: { id: scenario.studioId, name: scenario.studioName },
    tags: [scenario.tag],
  };
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = String((init?.body as string) ?? "");
    if (url.includes("/graphql")) {
      if (body.includes("queryScenes")) {
        return jsonReply({
          data: { queryScenes: { count: 1, scenes: [scene] } },
        });
      }
      if (body.includes("findStudio")) {
        return jsonReply({
          data: {
            findStudio: {
              id: scenario.studioId,
              name: scenario.studioName,
              deleted: false,
              urls: scenario.stashStudioLinks,
              images: [],
            },
          },
        });
      }
      return jsonReply({ data: {} });
    }
    if (url.includes("/sites/")) {
      if (scenario.siteReadsFail) throw new Error("tpdb site read failed");
      return jsonReply({ data: null });
    }
    if (url.includes("/tags")) {
      if (scenario.tagWalkFails) throw new Error("tpdb tag walk failed");
      return jsonReply({ data: [], links: {}, meta: {} });
    }
    return jsonReply({ data: scenario.movies, links: {}, meta: {} });
  }) as typeof fetch;
}

test("a clean facet build writes the documented facets key", async () => {
  // The cacheable gate must return a true verdict for a clean build: a
  // dropped arrow body, a false conjunct or a truthy degraded literal
  // leaves the row unwritten, and an empty template key writes it
  // somewhere else than the documented facets key.
  const realFetch = globalThis.fetch;
  resetMetaCache();
  globalThis.fetch = facetFetchStub({
    movies: [],
    studioId: "00000000-0000-4000-8000-00000000c002",
    studioName: "Clean Probe Studios",
    sceneId: "00000000-0000-4000-8000-00000000c001",
    sceneTitle: "Probe Scene Clean",
    tag: { id: "00000000-0000-4000-8000-00000000c003", name: "Probe Genre" },
    stashStudioLinks: [],
    siteReadsFail: false,
    tagWalkFails: false,
  });
  try {
    await withEnv(
      {
        TPDB_API_TOKEN: TPDB_TOKEN,
        STASHDB_API_KEY: STASH_TOKEN,
        TPDB_BASE_URL: DISCARD,
        STASHDB_BASE_URL: DISCARD,
      },
      async () => {
        const today = "2027-01-01";
        const shelves = await cachedFacetShelves([], today);
        assert.deepEqual(
          shelves.map((s) => s.id),
          ["studios", "genres"],
        );
        assert.deepEqual(
          shelves.map((s) => s.items!.map((t) => (t as FacetItem).name)),
          [["Clean Probe Studios"], ["Probe Genre"]],
        );
        // Both sides of the shared page were searched: an empty facet rail
        // names both providers, never "Velvarr".
        for (const shelf of shelves)
          assert.deepEqual(shelf.providers, ["tpdb", "stashdb"], shelf.id);
        assert.ok(
          getDiscoverCache(
            facetsCacheKey(
              today,
              fingerprint([], { tpdb: TPDB_TOKEN, stashdb: STASH_TOKEN }),
            ),
          ),
          "the clean facet build wrote the documented key",
        );
      },
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a degraded facet build still answers but writes no facets row", async () => {
  // The TPDB site read fails, so the shared build is degraded and must
  // never reach discover_cache even though both shelves carry no error:
  // the stash tile survives with its published counterpart and the pairing
  // drops the unread TPDB tile, so shelfCacheable alone cannot refuse it.
  const realFetch = globalThis.fetch;
  resetMetaCache();
  const tpdbStudio = "00000000-0000-4000-8000-00000000d010";
  globalThis.fetch = facetFetchStub({
    movies: [
      {
        id: "00000000-0000-4000-8000-00000000d012",
        title: "Probe Movie Degraded",
        date: "2026-12-01",
        site: { uuid: tpdbStudio, name: "Tpdb Probe Site" },
      },
    ],
    studioId: "00000000-0000-4000-8000-00000000d011",
    studioName: "Stash Probe Studios",
    sceneId: "00000000-0000-4000-8000-00000000d013",
    sceneTitle: "Probe Scene Degraded",
    tag: { id: "00000000-0000-4000-8000-00000000d014", name: "Probe Genre" },
    stashStudioLinks: [
      { url: `https://theporndb.net/studios/${tpdbStudio}`, type: "TPDB" },
    ],
    siteReadsFail: true,
    tagWalkFails: false,
  });
  try {
    await withEnv(
      {
        TPDB_API_TOKEN: TPDB_TOKEN,
        STASHDB_API_KEY: STASH_TOKEN,
        TPDB_BASE_URL: DISCARD,
        STASHDB_BASE_URL: DISCARD,
      },
      async () => {
        const today = "2027-01-02";
        const shelves = await cachedFacetShelves([], today);
        const studios = shelves.find((s) => s.id === "studios")!;
        const genres = shelves.find((s) => s.id === "genres")!;
        assert.deepEqual(
          studios.items!.map((t) => (t as FacetItem).name),
          ["Stash Probe Studios"],
        );
        assert.equal(studios.errors, undefined);
        assert.equal(genres.errors, undefined);
        assert.equal(
          getDiscoverCache(
            facetsCacheKey(
              today,
              fingerprint([], { tpdb: TPDB_TOKEN, stashdb: STASH_TOKEN }),
            ),
          ),
          undefined,
          "a degraded facet build is returned but never written",
        );
      },
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("one cacheable facet shelf beside an errored one writes no facets row", async () => {
  // The stash studio enriches cleanly while the genre tag walk fails: the
  // studios shelf stays cacheable and the genres shelf names the outage.
  // every(shelfCacheable) refuses the row; a some() or a dropped degraded
  // conjunct would cache the half-answered rail.
  const realFetch = globalThis.fetch;
  resetMetaCache();
  globalThis.fetch = facetFetchStub({
    movies: [],
    studioId: "00000000-0000-4000-8000-00000000e011",
    studioName: "Mixed Probe Studios",
    sceneId: "00000000-0000-4000-8000-00000000e013",
    sceneTitle: "Probe Scene Mixed",
    tag: { id: "00000000-0000-4000-8000-00000000e014", name: "Probe Genre" },
    stashStudioLinks: [],
    siteReadsFail: false,
    tagWalkFails: true,
  });
  try {
    await withEnv(
      {
        TPDB_API_TOKEN: TPDB_TOKEN,
        STASHDB_API_KEY: STASH_TOKEN,
        TPDB_BASE_URL: DISCARD,
        STASHDB_BASE_URL: DISCARD,
      },
      async () => {
        const today = "2027-01-03";
        const shelves = await cachedFacetShelves([], today);
        const studios = shelves.find((s) => s.id === "studios")!;
        const genres = shelves.find((s) => s.id === "genres")!;
        assert.deepEqual(
          studios.items!.map((t) => (t as FacetItem).name),
          ["Mixed Probe Studios"],
        );
        assert.equal(studios.errors, undefined);
        assert.deepEqual(
          genres.errors?.map((e) => e.provider),
          ["tpdb"],
        );
        assert.equal(
          getDiscoverCache(
            facetsCacheKey(
              today,
              fingerprint([], { tpdb: TPDB_TOKEN, stashdb: STASH_TOKEN }),
            ),
          ),
          undefined,
          "a half-cacheable facet build is never written",
        );
      },
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});
