// Related-titles behavior tests: loopback TPDB/StashDB fixtures plus a
// tightly scoped TypeSafe stub at the ranking boundary only. No real
// network, no real credentials. Covers self exclusion, duplicate and
// hidden-title removal, deterministic shared-tag ordering with the
// native-reference studio tie-break, no-tag and no-source visibility,
// partial provider failure evidence, counterpart exact-name pairing, and
// the Jev boundary: keyless makes no paid call, success reorders the exact
// same candidates with one metadata-only request, and outage/malformed
// answers preserve the deterministic tag order, the StashDB scene source
// fills its rail from the same-provider scene search and the TPDB
// counterpart movie search, and performer-tag count ties fall back to
// name order.

import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import type { CatalogTagSelection } from "../src/lib/contracts.ts";
import { resetMetaCache } from "../src/server/providers.ts";
import {
  performerTags,
  relatedPerformers,
  relatedTitles,
} from "../src/server/related.ts";
import {
  appError,
  assertNoHandlerErrors,
  pathOf,
  queryOf,
  sendJson,
  startFixture,
  wireJson,
  type Fixture,
  type FixtureHandler,
} from "./fixture.ts";

beforeEach(() => {
  resetMetaCache();
});

// --- constants ---

const TPDB_TOKEN = "tpdb-fixture-token-0001";
const STASH_TOKEN = "stashdb-fixture-key-0001";
const TS_KEY = "typesafe-fixture-key-0001";

const SOURCE_ID = "11111111-1111-4111-8111-111111111111";
const MOVIE_TWO = "22222222-2222-4222-8222-222222222222"; // shares both tags
const MOVIE_ONE = "33333333-3333-4333-8333-333333333333"; // shares Romance
const MOVIE_BOOST = "44444444-4444-4444-8444-444444444444"; // both + same studio
const MOVIE_HIDDEN = "55555555-5555-4555-8555-555555555555"; // shares Comedy
const MOVIE_ZERO = "66666666-6666-4666-8666-666666666666"; // shares nothing
const MISSING_ID = "00000000-0000-0000-0000-000000000000";
const DOWN_ID = "99999999-9999-4999-8999-999999999999";
const STUDIO_ID = "77777777-7777-4777-8777-777777777777";
const OTHER_STUDIO = "88888888-8888-4888-8888-888888888888";
const TAG_ROMANCE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"; // TPDB numeric 101
const TAG_COMEDY = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"; // TPDB numeric 102
const STASH_TAG_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const SCENE_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const SCENE_UNRELATED = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const TAG_DOC = "f0f0f0f0-f0f0-4f0f-8f0f-f0f0f0f0f0f0";
const STASH_SRC = "abababab-abab-4aba-8aba-abababababab"; // StashDB source scene
const STASH_SCENE_A = "cdcdcdcd-cdcd-4cdc-8cdc-cdcdcdcdcdcd"; // shares "Spacer"
const STASH_SCENE_B = "dededede-dede-4ded-8ede-dededededede"; // shares "Spacer"
const TAG_ALPHA = "12121212-1212-4121-8121-121212121212"; // TPDB numeric 201
const TAG_ZEBRA = "23232323-2323-4232-8232-232323232323"; // TPDB numeric 202
const TAG_MANGO = "34343434-3434-4343-8343-343434343434"; // TPDB numeric 203

// Deterministic uuid-shaped ids for generated fixtures: the 12-digit tail
// sorts lexicographically in numeric order, so ref-key order is predictable.
const seqUuid = (prefix: string, n: number) =>
  `${prefix}-${String(n).padStart(12, "0")}`;

// Extra identities for the triage pins below.
const SRC_PERF = "45454545-4545-4454-8454-454545454545"; // source credit (tie-break)
const HIGH_ZED = "ee660000-0000-4000-8000-000000000001"; // "Zed": key sorts after LOW_ZED
const LOW_ZED = "aa660000-0000-4000-8000-000000000002"; // "Zed": key sorts before HIGH_ZED
const DANA_MANY = "3c3c3c3c-3c3c-4c3c-8c3c-3c3c3c3c3c3c"; // "Dana": two films
const DANA_ONE = "4d4d4d4d-4d4d-4d4d-8d4d-4d4d4d4d4d4d"; // "Dana": one film
const PAGING_PERF = "7e7e7e7e-7e7e-4e7e-8e7e-7e7e7e7e7e7e"; // page-indexed filmography fixture

// Performer co-appearance fixtures.
const PERF_ID = "12341234-1234-4123-8123-123412341234";
const PA = "a0a0a0a0-a0a0-4a0a-8a0a-a0a0a0a0a0a0"; // Abra: 3 co-appearances
const PB = "b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1"; // Bravo: 2
const PC = "c2c2c2c2-c2c2-4c2c-8c2c-c2c2c2c2c2c2"; // Zack: 2 (name-asc tie)
const PD = "d3d3d3d3-d3d3-4d3d-8d3d-d3d3d3d3d3d3"; // Alpha: 1 visible
const STASH_PERF = "56565656-5656-4565-8565-565656565656";
const STASH_P2 = "67676767-6767-4676-8676-676767676767";

// The deterministic tag order: shared-tag count desc, native studio
// reference tie-break first, then stable reference order.
const TAG_ORDER = [MOVIE_BOOST, MOVIE_TWO, MOVIE_HIDDEN, SCENE_ID, MOVIE_ONE];

const movieRef = (id: string) =>
  ({ provider: "tpdb", kind: "movie", id }) as const;

const sceneRef = (id: string) =>
  ({ provider: "stashdb", kind: "scene", id }) as const;

const HIDE_COMEDY: CatalogTagSelection[] = [{ name: "Comedy" }];

// --- fixture payloads ---

interface FixtureTag {
  id: number;
  uuid?: string;
  name: string;
}

const tpdbTag = (id: number, uuid: string, name: string): FixtureTag => ({
  id,
  uuid,
  name,
});

/** A TPDB tag row whose uuid is missing: tpdbTags falls back to String(id). */
const numericTag = (id: number, name: string): FixtureTag => ({ id, name });

function movieRow(
  id: string,
  title: string,
  tags: FixtureTag[],
  siteUuid = OTHER_STUDIO,
  scenes: { id: string }[] = [],
  performers: { id: string; name: string }[] = [],
) {
  return {
    id,
    title,
    site: {
      name: siteUuid === STUDIO_ID ? "Studio One" : "Other Studio",
      uuid: siteUuid,
    },
    performers,
    tags,
    scenes,
    date: "2023-05-01",
    duration: 6000,
  };
}

const ROMANCE = tpdbTag(101, TAG_ROMANCE, "Romance");
const COMEDY = tpdbTag(102, TAG_COMEDY, "Comedy");

const sourceDetail = () =>
  movieRow(
    SOURCE_ID,
    "Source Title",
    [ROMANCE, COMEDY],
    STUDIO_ID,
    // Direct source `related` reference: unrelated tags, so it must stay out
    // of the ranked rail even though the provider suggests it.
    [{ id: SCENE_UNRELATED }],
  );

const defaultListing = () => [
  // The OR search plausibly returns the source itself.
  movieRow(SOURCE_ID, "Source Title", [ROMANCE, COMEDY], STUDIO_ID),
  movieRow(MOVIE_TWO, "Two Shared", [ROMANCE, COMEDY]),
  // Duplicate of MOVIE_TWO: exactly one may survive.
  movieRow(MOVIE_TWO, "Two Shared", [ROMANCE, COMEDY]),
  movieRow(MOVIE_ONE, "One Shared", [ROMANCE]),
  movieRow(MOVIE_BOOST, "Same Studio", [ROMANCE, COMEDY], STUDIO_ID),
  movieRow(MOVIE_HIDDEN, "Hidden One", [ROMANCE, COMEDY]),
  movieRow(MOVIE_ZERO, "Nothing Shared", [
    tpdbTag(999, TAG_DOC, "Documentary"),
  ]),
];

const stashSceneRow = () => ({
  id: SCENE_ID,
  title: "Scene One",
  date: "2024-02-02",
  duration: 300,
  details: null,
  code: null,
  urls: [],
  images: [],
  studio: { id: OTHER_STUDIO, name: "Stash Studio" },
  tags: [{ id: STASH_TAG_ID, name: "Romance" }],
  performers: [],
});

// Mutable per-test slots; reset together with the metadata cache.
let sourceBody: unknown = sourceDetail();
let listing: unknown[] = defaultListing();
let queryTagsReply: unknown = {
  queryTags: { count: 1, tags: [{ id: STASH_TAG_ID, name: "romance" }] },
};
let scenesReply: unknown = {
  queryScenes: { count: 1, scenes: [stashSceneRow()] },
};
// The StashDB scene a stash-source test reads as its source detail
// (data.findScene); null until a test sets it.
let findSceneReply: unknown = { findScene: null };
// The native exact-term tag search (searchTag) the counterpart pairing
// falls back to when the listing walk cannot prove absence; the default
// empty answer pairs nothing and keeps the stash side out of the rail.
let searchTagReply: unknown = [];
let filmography: unknown[] = [];
let filmographyLinks: unknown = {};
let filmographyCalls = 0;
let filmographyFailAfter = 0;
// Page-indexed filmography for the paging-contract fixture (PAGING_PERF);
// a missing page serves no rows and no continuation link.
let pagedFilmography: Record<number, unknown[]> = {};
let pagedHasMore: Record<number, boolean> = {};
// When true, the TPDB tag listing answers 500 so the counterpart lookup
// rejects (the StashDB-source counterpart failure case).
let tagsDown = false;

beforeEach(() => {
  sourceBody = sourceDetail();
  listing = defaultListing();
  queryTagsReply = {
    queryTags: { count: 1, tags: [{ id: STASH_TAG_ID, name: "romance" }] },
  };
  scenesReply = { queryScenes: { count: 1, scenes: [stashSceneRow()] } };
  findSceneReply = { findScene: null };
  searchTagReply = [];
  filmography = [];
  filmographyLinks = {};
  filmographyCalls = 0;
  filmographyFailAfter = 0;
  pagedFilmography = {};
  pagedHasMore = {};
  tagsDown = false;
});

const handler: FixtureHandler = (req, res, body) => {
  const path = pathOf(req.url ?? "");
  if (req.method === "GET" && path === `/movies/${SOURCE_ID}`) {
    return sendJson(res, 200, { data: sourceBody });
  }
  if (req.method === "GET" && path === "/movies") {
    return sendJson(res, 200, { data: listing, links: {}, meta: {} });
  }
  if (req.method === "GET" && path === "/tags" && tagsDown) {
    return sendJson(res, 500, { error: "down" });
  }
  if (req.method === "GET" && path === "/tags") {
    return sendJson(res, 200, { data: [ROMANCE, COMEDY], links: {}, meta: {} });
  }
  if (req.method === "GET" && path === `/movies/${MISSING_ID}`) {
    return sendJson(res, 404, { error: "absent" });
  }
  if (req.method === "GET" && path === `/movies/${DOWN_ID}`) {
    return sendJson(res, 500, { error: "down" });
  }
  if (req.method === "GET" && path === `/performers/${PERF_ID}/movies`) {
    filmographyCalls += 1;
    if (filmographyFailAfter > 0 && filmographyCalls > filmographyFailAfter) {
      return sendJson(res, 500, { error: "down" });
    }
    return sendJson(res, 200, {
      data: filmography,
      links: filmographyLinks,
      meta: {},
    });
  }
  if (req.method === "GET" && path === `/performers/${DOWN_ID}/movies`) {
    return sendJson(res, 500, { error: "down" });
  }
  if (req.method === "GET" && path === `/performers/${PAGING_PERF}/movies`) {
    const page = Number(queryOf(req.url ?? "").get("page") ?? "1");
    return sendJson(res, 200, {
      data: pagedFilmography[page] ?? [],
      links:
        pagedHasMore[page] === true
          ? { next: `/performers/${PAGING_PERF}/movies?page=${page + 1}` }
          : {},
      meta: {},
    });
  }
  if (req.method === "POST" && path === "/graphql") {
    const parsed: { query?: string } = JSON.parse(body);
    // The counterpart lookup reads the complete listing (the vocabulary
    // the pairing filters to exact normalized equality).
    if ((parsed.query ?? "").includes("queryTags")) {
      return sendJson(res, 200, { data: queryTagsReply });
    }
    // The native exact-term tag search. Two concurrent counterpart lookups
    // share one aliased batch (s0: searchTag ... s1: searchTag), and the
    // module reads each alias's value directly; a lone lookup sends the
    // plain query and reads data.searchTag.
    if ((parsed.query ?? "").includes("searchTag")) {
      const aliases = [
        ...(parsed.query ?? "").matchAll(/\b(s\d+): searchTag/g),
      ].map((m) => m[1]!);
      if (aliases.length === 0) {
        return sendJson(res, 200, { data: { searchTag: searchTagReply } });
      }
      return sendJson(res, 200, {
        data: Object.fromEntries(
          aliases.map((alias) => [alias, searchTagReply]),
        ),
      });
    }
    if ((parsed.query ?? "").includes("findScene")) {
      return sendJson(res, 200, { data: findSceneReply });
    }
    return sendJson(res, 200, { data: scenesReply });
  }
  sendJson(res, 500, { error: "fixture miss" });
};

async function withFx(run: (fx: Fixture) => Promise<void>): Promise<void> {
  const fx = await startFixture(handler);
  const restore = setEnv({
    TPDB_API_TOKEN: TPDB_TOKEN,
    STASHDB_API_KEY: STASH_TOKEN,
    TPDB_BASE_URL: fx.origin,
    STASHDB_BASE_URL: fx.origin,
  });
  try {
    await run(fx);
    assertNoHandlerErrors(fx);
  } finally {
    restore();
    await fx.close();
  }
}

const ENV_KEYS = [
  "TPDB_API_TOKEN",
  "STASHDB_API_KEY",
  "TPDB_BASE_URL",
  "STASHDB_BASE_URL",
  "TYPESAFE_API_KEY",
] as const;

function setEnv(
  values: Partial<Record<(typeof ENV_KEYS)[number], string>>,
): () => void {
  const saved = new Map<string, string | undefined>(
    ENV_KEYS.map((k) => [k, process.env[k]]),
  );
  for (const k of ENV_KEYS) {
    const v = values[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return () => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

/** Intercepts every non-loopback fetch (the TypeSafe boundary only); loopback
 * provider traffic is forwarded to the fixture. Records each request body. */
function stubTypeSafe(respond: () => Response, calls: unknown[]): () => void {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (String(input).startsWith("http://127.0.0.1:")) {
      return realFetch(input, init);
    }
    calls.push(wireJson(init));
    return respond();
  };
  return () => {
    globalThis.fetch = realFetch;
  };
}

const scoreAnswer = (score: number) => ({ type: "score", score });

const ids = (items: { reference: { id: string } }[]) =>
  items.map((d) => d.reference.id);

test("a candidate without a studio still ranks by its shared tags", async () => {
  await withFx(async () => {
    // A row with no site maps to a detail with no studio: the sameCompany
    // tie-break must skip it, not throw the whole rail away.
    scenesReply = { queryScenes: { count: 0, scenes: [] } };
    listing = [
      movieRow(SOURCE_ID, "Source Title", [ROMANCE, COMEDY], STUDIO_ID),
      { ...movieRow(MOVIE_ONE, "Studioless", [ROMANCE]), site: null },
      movieRow(MOVIE_BOOST, "Same Studio", [ROMANCE, COMEDY], STUDIO_ID),
    ];
    const result = await relatedTitles(movieRef(SOURCE_ID), []);
    assert.deepEqual(result.errors, []);
    // Same studio ranks first via the tie-break; the studio-less row is
    // still present, ranked by its one shared tag.
    assert.deepEqual(ids(result.items), [MOVIE_BOOST, MOVIE_ONE]);
  });
});

// --- tags ranking ---

test("ranks by shared tags deterministically; self, duplicates, zero-shared, hidden, and direct related references stay out", async () => {
  await withFx(async (fx) => {
    const result = await relatedTitles(movieRef(SOURCE_ID), []);
    assert.deepEqual(ids(result.items), TAG_ORDER);
    assert.equal(result.ranking, "tags");
    assert.equal(result.canRank, false);
    assert.deepEqual(result.errors, []);

    // Native OR candidate discovery: both seed tags any-of, one bounded
    // page, never the user-facing AND filter.
    const listingReq = fx.log.find((r) => pathOf(r.url) === "/movies");
    assert.ok(listingReq);
    const q = queryOf(listingReq.url);
    assert.equal(q.get("tags[101]"), "1");
    assert.equal(q.get("tags[102]"), "1");
    assert.equal(q.get("tag_and"), null);
    assert.equal(q.get("per_page"), "24");

    // Counterpart tag search uses the exact-normalized pair.
    const stashReq = fx.log.find(
      (r) => pathOf(r.url) === "/graphql" && r.body.includes("queryScenes"),
    );
    assert.ok(stashReq);
    const payload: {
      variables: { f: { tags: { value: string[]; modifier: string } } };
    } = JSON.parse(stashReq.body);
    assert.deepEqual(payload.variables.f.tags, {
      value: [STASH_TAG_ID],
      modifier: "INCLUDES",
    });
  });
});

test("a numeric-id seed tag stays out of the native query but its name still ranks", async () => {
  await withFx(async (fx) => {
    // A TPDB tag row without a uuid surfaces as String(t.id); sending it
    // native used to 400 the whole same-source candidate search.
    const legacy = numericTag(305, "Legacy");
    sourceBody = movieRow(
      SOURCE_ID,
      "Source Title",
      [ROMANCE, legacy],
      STUDIO_ID,
    );
    listing = [
      movieRow(SOURCE_ID, "Source Title", [ROMANCE, legacy], STUDIO_ID),
      movieRow(MOVIE_TWO, "Two Shared", [ROMANCE, COMEDY]),
      movieRow(MOVIE_ONE, "One Shared", [ROMANCE]),
      movieRow(MOVIE_ZERO, "Named Share", [numericTag(306, "Legacy")]),
    ];
    const result = await relatedTitles(movieRef(SOURCE_ID), []);
    assert.deepEqual(result.errors, []);
    // The uuid seed drives the native query; the numeric id never travels.
    const listingReq = fx.log.find((r) => pathOf(r.url) === "/movies");
    assert.ok(listingReq);
    const q = queryOf(listingReq.url);
    assert.equal(q.get("tags[101]"), "1");
    assert.equal(q.get("tags[305]"), null);
    // Names still count: MOVIE_ZERO shares only the numeric tag's label.
    // All four share exactly one tag (the source has no Comedy seed), so
    // the stable refKey order applies: stashdb sorts before tpdb.
    assert.deepEqual(ids(result.items), [
      SCENE_ID,
      MOVIE_TWO,
      MOVIE_ONE,
      MOVIE_ZERO,
    ]);
  });
});

test("a hidden tag removes exactly the titles carrying it", async () => {
  await withFx(async () => {
    const result = await relatedTitles(movieRef(SOURCE_ID), HIDE_COMEDY);
    assert.deepEqual(ids(result.items), [SCENE_ID, MOVIE_ONE]);
    assert.deepEqual(result.errors, []);
  });
});

test("counterpart tags pair only on exact normalized equality; without a pair the stash search is skipped without an error", async () => {
  await withFx(async (fx) => {
    queryTagsReply = {
      queryTags: {
        count: 1,
        tags: [{ id: STASH_TAG_ID, name: "Unrelated Label" }],
      },
    };
    const result = await relatedTitles(movieRef(SOURCE_ID), []);
    assert.deepEqual(ids(result.items), [
      MOVIE_BOOST,
      MOVIE_TWO,
      MOVIE_HIDDEN,
      MOVIE_ONE,
    ]);
    assert.ok(
      !fx.log.some(
        (r) => pathOf(r.url) === "/graphql" && r.body.includes("queryScenes"),
      ),
    );
    assert.deepEqual(result.errors, []);
  });
});

// The StashDB scene source: the whole else-branch of the query builder.
// Every earlier relatedTitles case reads a TPDB movie source, so these two
// are the only guard over the same-provider scene search and the TPDB
// counterpart movie search.

test("a StashDB scene source searches StashDB scenes for its own uuid tags", async () => {
  await withFx(async (fx) => {
    findSceneReply = {
      findScene: {
        ...stashSceneRow(),
        id: STASH_SRC,
        title: "Source Scene",
        // No TPDB tag carries this label: the counterpart pairing stays
        // empty and only the same-provider search can fill the rail.
        tags: [{ id: STASH_TAG_ID, name: "Spacer" }],
      },
    };
    scenesReply = {
      queryScenes: {
        count: 2,
        scenes: [
          {
            ...stashSceneRow(),
            id: STASH_SCENE_A,
            title: "Spacer One",
            tags: [{ id: STASH_TAG_ID, name: "Spacer" }],
          },
          {
            ...stashSceneRow(),
            id: STASH_SCENE_B,
            title: "Spacer Two",
            tags: [{ id: STASH_TAG_ID, name: "Spacer" }],
          },
        ],
      },
    };
    const result = await relatedTitles(sceneRef(STASH_SRC), []);
    assert.deepEqual(result.errors, []);
    assert.deepEqual([...ids(result.items)].sort(), [
      STASH_SCENE_A,
      STASH_SCENE_B,
    ]);
    // No pairable label: the TPDB movie search never runs.
    assert.ok(fx.log.every((r) => pathOf(r.url) !== "/movies"));
  });
});

test("a StashDB scene source pairs a TPDB tag and searches TPDB movies", async () => {
  await withFx(async (fx) => {
    findSceneReply = {
      findScene: {
        ...stashSceneRow(),
        id: STASH_SRC,
        title: "Source Scene",
        tags: [{ id: STASH_TAG_ID, name: "Romance" }],
      },
    };
    // The same-provider search comes back empty: only the counterpart side
    // can fill the rail.
    scenesReply = { queryScenes: { count: 0, scenes: [] } };
    listing = [
      movieRow(MOVIE_TWO, "Two Shared", [ROMANCE, COMEDY]),
      movieRow(MOVIE_ONE, "One Shared", [ROMANCE]),
      movieRow(MOVIE_ZERO, "Nothing Shared", [
        tpdbTag(999, TAG_DOC, "Documentary"),
      ]),
    ];
    const result = await relatedTitles(sceneRef(STASH_SRC), []);
    assert.deepEqual(result.errors, []);
    // The zero-shared row stays out.
    assert.deepEqual([...ids(result.items)].sort(), [MOVIE_TWO, MOVIE_ONE]);
    // The counterpart search travels with the paired tag's numeric id.
    const listingReq = fx.log.find((r) => pathOf(r.url) === "/movies");
    assert.ok(listingReq);
    assert.equal(queryOf(listingReq.url).get("tags[101]"), "1");
  });
});

// --- visibility of failures and empties ---

test("a source without provider tags is an explicit empty with no candidate searches", async () => {
  await withFx(async (fx) => {
    sourceBody = movieRow(SOURCE_ID, "Untagged", [], STUDIO_ID);
    const result = await relatedTitles(movieRef(SOURCE_ID), []);
    assert.deepEqual(result.items, []);
    assert.deepEqual(result.errors, []);
    assert.equal(result.canRank, false);
    assert.ok(fx.log.every((r) => pathOf(r.url) !== "/movies"));
    assert.ok(fx.log.every((r) => pathOf(r.url) !== "/graphql"));
  });
});

test("a missing source is a visible not_found, never an empty success", async () => {
  await withFx(async () => {
    const result = await relatedTitles(
      { provider: "tpdb", kind: "movie", id: MISSING_ID },
      [],
    );
    assert.deepEqual(result.items, []);
    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0]!.provider, "tpdb");
    assert.equal(result.errors[0]!.code, "not_found");
  });
});

test("a source outage is visible as an upstream error", async () => {
  await withFx(async () => {
    const result = await relatedTitles(
      { provider: "tpdb", kind: "movie", id: DOWN_ID },
      [],
    );
    assert.deepEqual(result.items, []);
    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0]!.provider, "tpdb");
    assert.equal(result.errors[0]!.code, "upstream_unavailable");
  });
});

test("a source outage keeps the tags ranking and canRank false", async () => {
  await withFx(async () => {
    const result = await relatedTitles(
      { provider: "tpdb", kind: "movie", id: DOWN_ID },
      [],
    );
    assert.equal(result.ranking, "tags");
    assert.equal(result.canRank, false);
  });
});

test("a missing source keeps the tags ranking and canRank false", async () => {
  await withFx(async () => {
    const result = await relatedTitles(
      { provider: "tpdb", kind: "movie", id: MISSING_ID },
      [],
    );
    assert.equal(result.ranking, "tags");
    assert.equal(result.canRank, false);
    assert.equal(result.errors[0]!.code, "not_found");
  });
});

test("a failed counterpart source keeps its error next to the surviving candidates", async () => {
  await withFx(async () => {
    scenesReply = { data: null };
    const result = await relatedTitles(movieRef(SOURCE_ID), []);
    assert.deepEqual(ids(result.items), [
      MOVIE_BOOST,
      MOVIE_TWO,
      MOVIE_HIDDEN,
      MOVIE_ONE,
    ]);
    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0]!.provider, "stashdb");
    assert.equal(result.errors[0]!.code, "upstream_bad_response");
  });
});

test("a failed counterpart tag listing names the provider and keeps the source-side rail", async () => {
  await withFx(async (fx) => {
    // queryTags answers data:null: the counterpart lookup fails, which is
    // an outage, not absence.
    queryTagsReply = { data: null };
    const result = await relatedTitles(movieRef(SOURCE_ID), []);
    // The TPDB side still runs; the stash search is skipped because its ids
    // never resolved — but the outage stays visible.
    assert.deepEqual(ids(result.items), [
      MOVIE_BOOST,
      MOVIE_TWO,
      MOVIE_HIDDEN,
      MOVIE_ONE,
    ]);
    assert.ok(
      !fx.log.some(
        (r) => pathOf(r.url) === "/graphql" && r.body.includes("queryScenes"),
      ),
    );
    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0]!.provider, "stashdb");
    assert.equal(result.errors[0]!.code, "upstream_bad_response");
  });
});

test("a source without provider tags returns exactly the bare empty shape", async () => {
  await withFx(async (fx) => {
    sourceBody = movieRow(SOURCE_ID, "Untagged", [], STUDIO_ID);
    const result = await relatedTitles(movieRef(SOURCE_ID), []);
    // The early empty carries no canRefine key: the affordance appears only
    // when the function reaches its full return shape.
    assert.deepEqual(result, {
      items: [],
      ranking: "tags",
      canRank: false,
      errors: [],
    });
    assert.ok(fx.log.every((r) => pathOf(r.url) !== "/movies"));
    assert.ok(fx.log.every((r) => pathOf(r.url) !== "/graphql"));
  });
});

test("the seed tags cap at eight: a ninth tag adds no candidates", async () => {
  await withFx(async () => {
    const filler = (n: number) =>
      tpdbTag(400 + n, seqUuid("ff880000-0000-4000-8000", n), `Filler ${n}`);
    const ninth = tpdbTag(
      409,
      seqUuid("ff880000-0000-4000-8000", 9),
      "Ninth Tag",
    );
    // Eight uuid seed tags, then a ninth: only the first eight may seed the
    // rail, so a candidate carrying only the ninth tag stays out.
    sourceBody = movieRow(
      SOURCE_ID,
      "Source Title",
      [
        ROMANCE,
        filler(1),
        filler(2),
        filler(3),
        filler(4),
        filler(5),
        filler(6),
        filler(7),
        ninth,
      ],
      STUDIO_ID,
    );
    listing = [
      movieRow(SOURCE_ID, "Source Title", [ROMANCE, filler(1)], STUDIO_ID),
      movieRow(seqUuid("aa990000-0000-4000-8000", 1), "Ninth Only", [ninth]),
    ];
    const result = await relatedTitles(movieRef(SOURCE_ID), []);
    assert.deepEqual(result.errors, []);
    // Romance pairs with the stash tag, so the scene rides the rail; the
    // ninth tag is not a seed and its only candidate never ranks.
    assert.deepEqual(ids(result.items), [SCENE_ID]);
  });
});

test("a source whose seed tags carry no uuids runs no unfiltered candidate search", async () => {
  await withFx(async (fx) => {
    // TPDB's numeric tag ids map to String(t.id); none of them is a uuid, so
    // there is no honest same-source tag search — an explicit empty beats an
    // unfiltered popularity page.
    sourceBody = movieRow(
      SOURCE_ID,
      "Source Title",
      [numericTag(305, "Legacy")],
      STUDIO_ID,
    );
    const result = await relatedTitles(movieRef(SOURCE_ID), []);
    assert.deepEqual(result, {
      items: [],
      ranking: "tags",
      canRank: false,
      canRefine: false,
      errors: [],
    });
    assert.ok(fx.log.every((r) => pathOf(r.url) !== "/movies"));
    assert.ok(
      !fx.log.some(
        (r) => pathOf(r.url) === "/graphql" && r.body.includes("queryScenes"),
      ),
    );
  });
});

test("a StashDB source whose seed tags carry no uuids runs no unfiltered scene search", async () => {
  await withFx(async (fx) => {
    findSceneReply = {
      findScene: {
        ...stashSceneRow(),
        id: STASH_SRC,
        title: "Source Scene",
        // A numeric tag id maps to String(id): not a uuid, so the
        // same-source scene search never runs.
        tags: [{ id: 42, name: "Spacer" }],
      },
    };
    const result = await relatedTitles(sceneRef(STASH_SRC), []);
    assert.deepEqual(result, {
      items: [],
      ranking: "tags",
      canRank: false,
      canRefine: false,
      errors: [],
    });
    assert.ok(
      !fx.log.some(
        (r) => pathOf(r.url) === "/graphql" && r.body.includes("queryScenes"),
      ),
    );
    assert.ok(fx.log.every((r) => pathOf(r.url) !== "/movies"));
  });
});

test("a StashDB scene source sends its own uuid tags in the same-source scene search", async () => {
  await withFx(async (fx) => {
    findSceneReply = {
      findScene: {
        ...stashSceneRow(),
        id: STASH_SRC,
        title: "Source Scene",
        tags: [{ id: STASH_TAG_ID, name: "Spacer" }],
      },
    };
    scenesReply = {
      queryScenes: {
        count: 2,
        scenes: [
          {
            ...stashSceneRow(),
            id: STASH_SCENE_A,
            title: "Spacer One",
            tags: [{ id: STASH_TAG_ID, name: "Spacer" }],
          },
          {
            ...stashSceneRow(),
            id: STASH_SCENE_B,
            title: "Spacer Two",
            tags: [{ id: STASH_TAG_ID, name: "Spacer" }],
          },
        ],
      },
    };
    const result = await relatedTitles(sceneRef(STASH_SRC), []);
    assert.deepEqual([...ids(result.items)].sort(), [
      STASH_SCENE_A,
      STASH_SCENE_B,
    ]);
    const stashReq = fx.log.find(
      (r) => pathOf(r.url) === "/graphql" && r.body.includes("queryScenes"),
    );
    assert.ok(stashReq);
    const payload: {
      variables: { f: { tags: { value: string[]; modifier: string } } };
    } = JSON.parse(stashReq.body);
    assert.deepEqual(payload.variables.f.tags, {
      value: [STASH_TAG_ID],
      modifier: "INCLUDES",
    });
  });
});

test("a failed counterpart tag listing from a StashDB source names tpdb", async () => {
  await withFx(async () => {
    findSceneReply = {
      findScene: {
        ...stashSceneRow(),
        id: STASH_SRC,
        title: "Source Scene",
        tags: [{ id: STASH_TAG_ID, name: "Romance" }],
      },
    };
    tagsDown = true;
    const result = await relatedTitles(sceneRef(STASH_SRC), []);
    // The same-source rail still fills; the counterpart outage is named
    // against the provider it came from.
    assert.deepEqual(ids(result.items), [SCENE_ID]);
    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0]!.provider, "tpdb");
    assert.equal(result.errors[0]!.code, "upstream_unavailable");
  });
});

test("the rail keeps exactly one entry per reference id", async () => {
  await withFx(async () => {
    const result = await relatedTitles(movieRef(SOURCE_ID), []);
    const railIds = ids(result.items);
    assert.deepEqual(railIds, TAG_ORDER);
    assert.equal(new Set(railIds).size, railIds.length);
  });
});

test("a shared native performer credit wins the tie over reference order", async () => {
  await withFx(async () => {
    sourceBody = movieRow(
      SOURCE_ID,
      "Source Title",
      [ROMANCE, COMEDY],
      STUDIO_ID,
      [],
      [{ id: SRC_PERF, name: "Abra" }],
    );
    queryTagsReply = { queryTags: { count: 0, tags: [] } };
    listing = [
      movieRow(
        SOURCE_ID,
        "Source Title",
        [ROMANCE, COMEDY],
        STUDIO_ID,
        [],
        [{ id: SRC_PERF, name: "Abra" }],
      ),
      movieRow(MOVIE_TWO, "No Credit", [ROMANCE]),
      movieRow(
        MOVIE_BOOST,
        "Credit Shared",
        [ROMANCE],
        OTHER_STUDIO,
        [],
        [{ id: SRC_PERF, name: "Abra" }],
      ),
    ];
    const result = await relatedTitles(movieRef(SOURCE_ID), []);
    assert.deepEqual(result.errors, []);
    // Both candidates share one tag; the credit link lifts MOVIE_BOOST above
    // the lower reference key of MOVIE_TWO.
    assert.deepEqual(ids(result.items), [MOVIE_BOOST, MOVIE_TWO]);
  });
});

test("a source without a studio still fills the rail by shared tags", async () => {
  await withFx(async () => {
    sourceBody = {
      ...movieRow(SOURCE_ID, "Source Title", [ROMANCE, COMEDY]),
      site: null,
    };
    const result = await relatedTitles(movieRef(SOURCE_ID), []);
    assert.deepEqual(result.errors, []);
    // No studio or credit reference exists on the source side, so every
    // sameCompany flag reads false and the reference key orders the ties.
    assert.deepEqual(ids(result.items), [
      MOVIE_TWO,
      MOVIE_BOOST,
      MOVIE_HIDDEN,
      SCENE_ID,
      MOVIE_ONE,
    ]);
  });
});

test("the related rail caps at twenty-four candidates", async () => {
  await withFx(async () => {
    queryTagsReply = { queryTags: { count: 0, tags: [] } };
    listing = [
      movieRow(SOURCE_ID, "Source Title", [ROMANCE, COMEDY], STUDIO_ID),
      ...Array.from({ length: 26 }, (_, i) =>
        movieRow(
          seqUuid("aaaa0000-0000-4000-8000", i + 1),
          `Candidate ${i + 1}`,
          [ROMANCE],
        ),
      ),
    ];
    const result = await relatedTitles(movieRef(SOURCE_ID), []);
    assert.deepEqual(result.errors, []);
    const railIds = ids(result.items);
    assert.equal(railIds.length, 24);
    // All candidates tie on one shared tag, so the reference key keeps the
    // first twenty-four and drops the two highest keys.
    assert.deepEqual(
      railIds,
      Array.from({ length: 24 }, (_, i) =>
        seqUuid("aaaa0000-0000-4000-8000", i + 1),
      ),
    );
  });
});

test("equal-scoring candidates order by reference key, not insertion order", async () => {
  await withFx(async () => {
    queryTagsReply = { queryTags: { count: 0, tags: [] } };
    listing = [
      movieRow(SOURCE_ID, "Source Title", [ROMANCE, COMEDY], STUDIO_ID),
      movieRow(seqUuid("dd770000-0000-4000-8000", 1), "High Key", [ROMANCE]),
      movieRow(seqUuid("aa770000-0000-4000-8000", 2), "Low Key", [ROMANCE]),
    ];
    const result = await relatedTitles(movieRef(SOURCE_ID), []);
    assert.deepEqual(result.errors, []);
    // The high key enters the listing first; the key tie-break still reads
    // ascending.
    assert.deepEqual(ids(result.items), [
      seqUuid("aa770000-0000-4000-8000", 2),
      seqUuid("dd770000-0000-4000-8000", 1),
    ]);
  });
});

// --- Jev boundary ---

test("rank=jev without a key makes no paid call and keeps the tag order", async () => {
  await withFx(async () => {
    delete process.env.TYPESAFE_API_KEY;
    const calls: unknown[] = [];
    const restore = stubTypeSafe(() => {
      throw new Error("no call may happen without a key");
    }, calls);
    try {
      const result = await relatedTitles(movieRef(SOURCE_ID), [], {
        rank: "jev",
      });
      assert.deepEqual(ids(result.items), TAG_ORDER);
      assert.equal(result.ranking, "tags");
      assert.equal(result.canRank, false);
      assert.deepEqual(calls, []);
    } finally {
      restore();
    }
  });
});

test("a successful jev rerank reorders the exact same candidates in one metadata-only request", async () => {
  await withFx(async () => {
    process.env.TYPESAFE_API_KEY = TS_KEY;
    // Tags order is [BOOST, TWO, HIDDEN, SCENE, ONE] = c0..c4; the model's
    // scores lift TWO and ONE above the rest, HIDDEN stays mid, BOOST sinks.
    const answers = {
      c0: scoreAnswer(0),
      c1: scoreAnswer(1.9),
      c2: scoreAnswer(0.2),
      c3: scoreAnswer(0.9),
      c4: scoreAnswer(1.9),
    };
    const calls: unknown[] = [];
    const restore = stubTypeSafe(
      () =>
        new Response(JSON.stringify({ answers }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      calls,
    );
    try {
      const result = await relatedTitles(movieRef(SOURCE_ID), [], {
        rank: "jev",
        providers: { typesafeApiKey: TS_KEY },
      });
      assert.equal(result.ranking, "jev");
      assert.equal(result.canRank, true);
      assert.deepEqual(ids(result.items), [
        MOVIE_TWO,
        MOVIE_ONE,
        SCENE_ID,
        MOVIE_HIDDEN,
        MOVIE_BOOST,
      ]);
      // No IDs added or dropped by the rerank.
      assert.deepEqual([...ids(result.items)].sort(), [...TAG_ORDER].sort());

      // Exactly one request; one narrow Score question per candidate; the
      // state carries catalog metadata only — never references, urls, or
      // account data.
      assert.equal(calls.length, 1);
      const payload = calls[0] as {
        state: {
          source: Record<string, unknown>;
          candidates: Record<string, unknown>[];
        };
        questions: Record<string, { type: string }>;
      };
      assert.deepEqual(Object.keys(payload.questions).sort(), [
        "c0",
        "c1",
        "c2",
        "c3",
        "c4",
      ]);
      assert.ok(
        Object.values(payload.questions).every((q) => q.type === "score"),
      );
      const shape = (o: Record<string, unknown>) =>
        Object.keys(o).sort().join(",");
      assert.equal(shape(payload.state.source), "studio,tags,title,year");
      for (const c of payload.state.candidates) {
        assert.equal(shape(c), "studio,tags,title,year");
      }
      assert.deepEqual(
        payload.state.candidates.map((c) => c["title"]),
        ["Same Studio", "Two Shared", "Hidden One", "Scene One", "One Shared"],
      );
    } finally {
      restore();
      delete process.env.TYPESAFE_API_KEY;
    }
  });
});

test("outage, incomplete, and out-of-range jev answers all preserve the deterministic candidates", async () => {
  await withFx(async () => {
    process.env.TYPESAFE_API_KEY = TS_KEY;
    const attempts: (() => Response)[] = [
      () => {
        throw new Error("typesafe down");
      },
      // Incomplete: c2 never answered.
      () =>
        new Response(
          JSON.stringify({
            answers: { c0: scoreAnswer(2), c1: scoreAnswer(1) },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      // Out of range, and a malformed (non-numeric) answer.
      () =>
        new Response(
          JSON.stringify({
            answers: {
              c0: scoreAnswer(7),
              c1: scoreAnswer(1),
              c2: scoreAnswer(1),
              c3: scoreAnswer(1),
              c4: scoreAnswer(1),
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      () =>
        new Response(
          JSON.stringify({
            answers: {
              c0: scoreAnswer(1),
              c1: scoreAnswer(1),
              c2: scoreAnswer(1),
              c3: scoreAnswer(1),
              c4: { type: "score", score: "high" },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    ];
    for (const respond of attempts) {
      const calls: unknown[] = [];
      const restore = stubTypeSafe(respond, calls);
      try {
        const result = await relatedTitles(movieRef(SOURCE_ID), [], {
          rank: "jev",
          providers: { typesafeApiKey: TS_KEY },
        });
        assert.deepEqual(ids(result.items), TAG_ORDER);
        assert.equal(result.ranking, "tags");
        assert.equal(result.canRank, false);
      } finally {
        restore();
      }
    }
    delete process.env.TYPESAFE_API_KEY;
  });
});

test("a jev rerank sends exact descriptor values: tag names, studio only when present, year only past 1900", async () => {
  await withFx(async () => {
    process.env.TYPESAFE_API_KEY = TS_KEY;
    queryTagsReply = { queryTags: { count: 0, tags: [] } };
    listing = [
      movieRow(SOURCE_ID, "Source Title", [ROMANCE, COMEDY], STUDIO_ID),
      movieRow(MOVIE_TWO, "Dated Two", [ROMANCE], OTHER_STUDIO),
      { ...movieRow(MOVIE_ONE, "Studioless", [ROMANCE]), site: null },
      {
        ...movieRow(MOVIE_BOOST, "Old Film", [ROMANCE], OTHER_STUDIO),
        date: "1900-06-01",
      },
      {
        ...movieRow(MOVIE_HIDDEN, "No Date", [ROMANCE], OTHER_STUDIO),
        date: null,
      },
    ];
    const answers = {
      c0: scoreAnswer(1),
      c1: scoreAnswer(1),
      c2: scoreAnswer(1),
      c3: scoreAnswer(1),
    };
    const calls: unknown[] = [];
    const restore = stubTypeSafe(
      () =>
        new Response(JSON.stringify({ answers }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      calls,
    );
    try {
      const result = await relatedTitles(movieRef(SOURCE_ID), [], {
        rank: "jev",
        providers: { typesafeApiKey: TS_KEY },
      });
      assert.equal(result.ranking, "jev");
      assert.equal(result.canRank, true);
      assert.equal(calls.length, 1);
      const payload = calls[0] as {
        state: {
          source: Record<string, unknown>;
          candidates: Record<string, unknown>[];
        };
      };
      assert.deepEqual(payload.state.source, {
        title: "Source Title",
        tags: ["Romance", "Comedy"],
        studio: "Studio One",
        year: 2023,
      });
      // Equal one-tag candidates tie, so the reference key orders them.
      // The studio-less candidate carries no studio key; a 1900 release and
      // a missing date carry no year key (never null, never 1900).
      assert.deepEqual(payload.state.candidates, [
        {
          title: "Dated Two",
          tags: ["Romance"],
          studio: "Other Studio",
          year: 2023,
        },
        { title: "Studioless", tags: ["Romance"], year: 2023 },
        { title: "Old Film", tags: ["Romance"], studio: "Other Studio" },
        { title: "No Date", tags: ["Romance"], studio: "Other Studio" },
      ]);
    } finally {
      restore();
      delete process.env.TYPESAFE_API_KEY;
    }
  });
});

// --- related performers (co-appearance evidence) ---

test("canRefine mirrors backend configuredness and shortlist size without a paid call", async () => {
  await withFx(async () => {
    // A configured backend advertises the refine affordance even without
    // rank=jev, and advertising it spends no judgment call.
    const calls: unknown[] = [];
    const restore = stubTypeSafe(() => {
      throw new Error("no judgment call without rank=jev");
    }, calls);
    try {
      const unranked = await relatedTitles(movieRef(SOURCE_ID), [], {
        providers: { typesafeApiKey: TS_KEY },
      });
      assert.equal(unranked.canRefine, true);
      assert.equal(unranked.ranking, "tags");
      assert.deepEqual(ids(unranked.items), TAG_ORDER);
      assert.deepEqual(calls, []);

      // A one-item shortlist offers nothing to refine.
      listing = [
        movieRow(SOURCE_ID, "Source Title", [ROMANCE, COMEDY], STUDIO_ID),
        movieRow(MOVIE_ONE, "One Shared", [ROMANCE]),
      ];
      queryTagsReply = { queryTags: { count: 0, tags: [] } };
      resetMetaCache();
      const single = await relatedTitles(movieRef(SOURCE_ID), [], {
        providers: { typesafeApiKey: TS_KEY },
      });
      assert.deepEqual(ids(single.items), [MOVIE_ONE]);
      assert.equal(single.canRefine, false);

      // Without a configured backend there is no refiner to advertise.
      const plain = await relatedTitles(movieRef(SOURCE_ID), [], {});
      assert.equal(plain.canRefine, false);
    } finally {
      restore();
    }
  });
});

const performerRef = (provider: "tpdb" | "stashdb", id: string) =>
  ({ provider, kind: "performer", id }) as const;

test("related performers rank by co-appearance count, name asc on ties, self dropped", async () => {
  await withFx(async (fx) => {
    const self = { id: PERF_ID, name: "Source Self" };
    filmography = [
      movieRow(
        SOURCE_ID,
        "Film One",
        [],
        OTHER_STUDIO,
        [],
        [self, { id: PA, name: "Abra" }],
      ),
      movieRow(
        MOVIE_TWO,
        "Film Two",
        [],
        OTHER_STUDIO,
        [],
        [self, { id: PA, name: "Abra" }, { id: PB, name: "Bravo" }],
      ),
      movieRow(
        MOVIE_ONE,
        "Film Three",
        [],
        OTHER_STUDIO,
        [],
        [{ id: PA, name: "Abra" }, { id: PC, name: "Zack" }, self],
      ),
      movieRow(
        MOVIE_BOOST,
        "Film Four",
        [],
        OTHER_STUDIO,
        [],
        [
          { id: PB, name: "Bravo" },
          { id: PC, name: "Zack" },
          { id: PD, name: "Alpha" },
        ],
      ),
      // Hidden film below is excluded from counting in the second call.
      movieRow(
        MOVIE_HIDDEN,
        "Hidden Film",
        [ROMANCE],
        OTHER_STUDIO,
        [],
        [{ id: PD, name: "Alpha" }, self],
      ),
    ];
    const result = await relatedPerformers(performerRef("tpdb", PERF_ID), []);
    assert.deepEqual(result.errors, []);
    // Abra rides three films; Alpha, Bravo and Zack ride two each (Alpha's
    // second is the film hidden only in the filtered call below), so the
    // tie falls to name order.
    assert.deepEqual(
      result.items.map((d) => [d.reference.id, d.title]),
      [
        [PA, "Abra"],
        [PD, "Alpha"],
        [PB, "Bravo"],
        [PC, "Zack"],
      ],
    );
    assert.ok(
      result.items.every(
        (d) =>
          d.reference.provider === "tpdb" && d.reference.kind === "performer",
      ),
    );

    // Titles hidden from the account never feed the count.
    const filtered = await relatedPerformers(performerRef("tpdb", PERF_ID), [
      { name: "Romance" },
    ]);
    // Alpha keeps one visible film and drops to last: the hidden title's
    // co-appearance never counted.
    assert.deepEqual(
      filtered.items.map((d) => d.reference.id),
      [PA, PB, PC, PD],
    );

    // Own-provider evidence only: no cross-provider requests.
    assert.ok(fx.log.every((r) => pathOf(r.url) !== "/graphql"));
  });
});

test("related performers use the provider-native filmography path with its performer filter", async () => {
  await withFx(async (fx) => {
    scenesReply = {
      queryScenes: {
        count: 1,
        scenes: [
          {
            ...stashSceneRow(),
            performers: [
              {
                as: null,
                performer: { id: STASH_PERF, name: "Stash Self", images: [] },
              },
              {
                as: null,
                performer: { id: STASH_P2, name: "Stash Partner", images: [] },
              },
            ],
          },
        ],
      },
    };
    const result = await relatedPerformers(
      performerRef("stashdb", STASH_PERF),
      [],
    );
    assert.deepEqual(result.errors, []);
    assert.deepEqual(
      result.items.map((d) => d.reference),
      [{ provider: "stashdb", kind: "performer", id: STASH_P2 }],
    );
    assert.equal(result.items[0]!.title, "Stash Partner");
    const stashReq = fx.log.find(
      (r) => pathOf(r.url) === "/graphql" && r.body.includes("queryScenes"),
    );
    assert.ok(stashReq);
    const payload: {
      variables: { f: { performers: { value: string[]; modifier: string } } };
    } = JSON.parse(stashReq.body);
    assert.deepEqual(payload.variables.f.performers, {
      value: [STASH_PERF],
      modifier: "INCLUDES",
    });
  });
});

test("a filmography outage is a visible error, never an empty success", async () => {
  await withFx(async () => {
    const result = await relatedPerformers(performerRef("tpdb", DOWN_ID), []);
    assert.deepEqual(result.items, []);
    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0]!.provider, "tpdb");
    assert.equal(result.errors[0]!.code, "upstream_unavailable");
  });
});

test("related performers refuse non-performer references", async () => {
  await withFx(async () => {
    await assert.rejects(
      relatedPerformers({ provider: "tpdb", kind: "movie", id: SOURCE_ID }, []),
      appError(400, "invalid_reference"),
    );
  });
});

test("co-appearance counts rank descending regardless of scan order", async () => {
  await withFx(async () => {
    const partner = (n: number) => ({
      id: seqUuid("bb220000-0000-4000-8000", n),
      name: `Partner ${n}`,
    });
    filmography = [
      movieRow(
        SOURCE_ID,
        "Film One",
        [],
        OTHER_STUDIO,
        [],
        [{ id: PERF_ID, name: "Self" }, partner(1)],
      ),
      movieRow(
        MOVIE_TWO,
        "Film Two",
        [],
        OTHER_STUDIO,
        [],
        [{ id: PERF_ID, name: "Self" }, partner(1), partner(2)],
      ),
      movieRow(
        MOVIE_ONE,
        "Film Three",
        [],
        OTHER_STUDIO,
        [],
        [{ id: PERF_ID, name: "Self" }, partner(1), partner(2), partner(3)],
      ),
    ];
    const result = await relatedPerformers(performerRef("tpdb", PERF_ID), []);
    assert.deepEqual(result.errors, []);
    // Three, two, one co-appearances: the count decides, never the scan.
    assert.deepEqual(
      result.items.map((d) => [d.reference.id, d.title]),
      [
        [seqUuid("bb220000-0000-4000-8000", 1), "Partner 1"],
        [seqUuid("bb220000-0000-4000-8000", 2), "Partner 2"],
        [seqUuid("bb220000-0000-4000-8000", 3), "Partner 3"],
      ],
    );
  });
});

test("co-appearance counts decide before names, even for identical names", async () => {
  await withFx(async () => {
    filmography = [
      movieRow(
        SOURCE_ID,
        "Film One",
        [],
        OTHER_STUDIO,
        [],
        [
          { id: PERF_ID, name: "Self" },
          { id: DANA_MANY, name: "Dana" },
          { id: DANA_ONE, name: "Dana" },
        ],
      ),
      movieRow(
        MOVIE_TWO,
        "Film Two",
        [],
        OTHER_STUDIO,
        [],
        [
          { id: PERF_ID, name: "Self" },
          { id: DANA_MANY, name: "Dana" },
        ],
      ),
    ];
    const result = await relatedPerformers(performerRef("tpdb", PERF_ID), []);
    assert.deepEqual(result.errors, []);
    // Two Danas: the two-film Dana ranks first even though the names are
    // equal, so the name branch must stay behind the count branch.
    assert.deepEqual(
      result.items.map((d) => d.reference.id),
      [DANA_MANY, DANA_ONE],
    );
  });
});

test("the performers rail caps at twenty-four partners", async () => {
  await withFx(async () => {
    filmography = Array.from({ length: 25 }, (_, i) =>
      movieRow(
        seqUuid("cc330000-0000-4000-8000", i + 1),
        `Film ${i + 1}`,
        [],
        OTHER_STUDIO,
        [],
        [
          { id: PERF_ID, name: "Self" },
          {
            id: seqUuid("dd440000-0000-4000-8000", i + 1),
            name: `P${String(i + 1).padStart(2, "0")}`,
          },
        ],
      ),
    );
    const result = await relatedPerformers(performerRef("tpdb", PERF_ID), []);
    assert.deepEqual(result.errors, []);
    const railIds = result.items.map((d) => d.reference.id);
    assert.equal(railIds.length, 24);
    // All partners tie at one co-appearance, so the name order keeps
    // P01..P24 and drops P25.
    assert.ok(!railIds.includes(seqUuid("dd440000-0000-4000-8000", 25)));
    assert.deepEqual(
      railIds,
      Array.from({ length: 24 }, (_, i) =>
        seqUuid("dd440000-0000-4000-8000", i + 1),
      ),
    );
  });
});

test("performers with the same count and name order by reference key", async () => {
  await withFx(async () => {
    filmography = [
      movieRow(
        SOURCE_ID,
        "Film One",
        [],
        OTHER_STUDIO,
        [],
        [
          { id: PERF_ID, name: "Self" },
          { id: HIGH_ZED, name: "Zed" },
        ],
      ),
      movieRow(
        MOVIE_TWO,
        "Film Two",
        [],
        OTHER_STUDIO,
        [],
        [
          { id: PERF_ID, name: "Self" },
          { id: LOW_ZED, name: "Zed" },
        ],
      ),
    ];
    const result = await relatedPerformers(performerRef("tpdb", PERF_ID), []);
    assert.deepEqual(result.errors, []);
    // Equal count and equal name leave the reference key: the higher key
    // was inserted first, and the key order still reads ascending.
    assert.deepEqual(
      result.items.map((d) => d.reference.id),
      [LOW_ZED, HIGH_ZED],
    );
  });
});

test("performer rail items carry the bare detail shape without an image", async () => {
  await withFx(async () => {
    scenesReply = {
      queryScenes: {
        count: 1,
        scenes: [
          {
            ...stashSceneRow(),
            performers: [
              {
                as: null,
                performer: { id: STASH_PERF, name: "Stash Self", images: [] },
              },
              {
                as: null,
                performer: { id: STASH_P2, name: "Stash Partner", images: [] },
              },
            ],
          },
        ],
      },
    };
    const result = await relatedPerformers(
      performerRef("stashdb", STASH_PERF),
      [],
    );
    assert.deepEqual(result.errors, []);
    // No imageUrl key appears when the credit has no image, and the five
    // always-empty arrays stay empty.
    assert.deepEqual(result.items, [
      {
        reference: { provider: "stashdb", kind: "performer", id: STASH_P2 },
        title: "Stash Partner",
        credits: [],
        tags: [],
        related: [],
        links: [],
        aliases: [],
      },
    ]);
  });
});

test("a credited performer image surfaces as the rail item's imageUrl", async () => {
  await withFx(async () => {
    scenesReply = {
      queryScenes: {
        count: 1,
        scenes: [
          {
            ...stashSceneRow(),
            performers: [
              {
                as: null,
                performer: { id: STASH_PERF, name: "Stash Self", images: [] },
              },
              {
                as: null,
                performer: {
                  id: STASH_P2,
                  name: "Stash Partner",
                  images: [
                    {
                      url: "https://stashdb.org/images/dd550000-0000-4000-8000-000000000001.jpg",
                      width: 640,
                      height: 360,
                    },
                  ],
                },
              },
            ],
          },
        ],
      },
    };
    const result = await relatedPerformers(
      performerRef("stashdb", STASH_PERF),
      [],
    );
    assert.deepEqual(result.errors, []);
    assert.equal(
      result.items[0]!.imageUrl,
      "https://stashdb.org/images/dd550000-0000-4000-8000-000000000001.jpg",
    );
    assert.deepEqual(result.items[0]!.credits, []);
  });
});

// --- performer tags overview ---

test("performer tags count tags across visible filmography only", async () => {
  await withFx(async () => {
    filmography = [
      // Documentary scans before Romance: the sort, not the insertion
      // order, must put the two-count tag first.
      movieRow(SOURCE_ID, "Film One", [
        tpdbTag(999, TAG_DOC, "Documentary"),
        ROMANCE,
      ]),
      movieRow(MOVIE_TWO, "Film Two", [ROMANCE]),
      movieRow(MOVIE_HIDDEN, "Hidden Film", [COMEDY]),
    ];
    const result = await performerTags(
      performerRef("tpdb", PERF_ID),
      HIDE_COMEDY,
    );
    assert.deepEqual(result.errors, []);
    assert.equal(result.capped, false);
    // The hidden film's Comedy never counts; order is count desc, name asc.
    // Each row now carries the side's native tag id so the page's chips can
    // open browse filtered by tag + performer.
    assert.deepEqual(result.tags, [
      { name: "Romance", count: 2, id: TAG_ROMANCE },
      { name: "Documentary", count: 1, id: TAG_DOC },
    ]);
    assert.equal(result.scanned, 2);
  });
});

test("performer tags break equal counts by name, not scan order", async () => {
  await withFx(async () => {
    // One film, three one-count tags in scan order Mango, Zebra, Alpha:
    // the rail must read name-asc, neither scan order nor its reverse.
    filmography = [
      movieRow(SOURCE_ID, "Film One", [
        tpdbTag(203, TAG_MANGO, "Mango"),
        tpdbTag(202, TAG_ZEBRA, "Zebra"),
        tpdbTag(201, TAG_ALPHA, "Alpha"),
      ]),
    ];
    const result = await performerTags(performerRef("tpdb", PERF_ID), []);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.tags, [
      { name: "Alpha", count: 1, id: TAG_ALPHA },
      { name: "Mango", count: 1, id: TAG_MANGO },
      { name: "Zebra", count: 1, id: TAG_ZEBRA },
    ]);
  });
});

test("the tag overview caps at two hundred tags", async () => {
  await withFx(async () => {
    // One page of 24 films with nine distinct tags each: 216 distinct tags
    // clear the 200-tag display cap in a single scan.
    filmography = Array.from({ length: 24 }, (_, i) =>
      movieRow(
        seqUuid("cc550000-0000-4000-8000", i + 1),
        `Cap Film ${i + 1}`,
        Array.from({ length: 9 }, (_, j) =>
          tpdbTag(
            i * 9 + j + 1,
            seqUuid("ff660000-0000-4000-8000", i * 9 + j + 1),
            `Tag ${i * 9 + j + 1}`,
          ),
        ),
      ),
    );
    const result = await performerTags(performerRef("tpdb", PERF_ID), []);
    assert.deepEqual(result.errors, []);
    assert.equal(result.scanned, 24);
    assert.equal(result.capped, false);
    assert.equal(result.tags.length, 200);
  });
});

test("performer tags walk forward page by page and never refetch an earlier page", async () => {
  await withFx(async () => {
    const row = movieRow(SOURCE_ID, "Film One", [ROMANCE]);
    pagedFilmography = { 0: [row], 1: [row], 2: [] };
    pagedHasMore = { 1: true };
    const result = await performerTags(performerRef("tpdb", PAGING_PERF), []);
    assert.deepEqual(result.errors, []);
    // Page one continues to page two, which is empty and ends the scan.
    // Page zero is never requested, so the row counts once.
    assert.deepEqual(result.tags, [
      { name: "Romance", count: 1, id: TAG_ROMANCE },
    ]);
    assert.equal(result.scanned, 1);
    assert.equal(result.capped, false);
  });
});

test("performer tags stop at the page ceiling and say so", async () => {
  await withFx(async (fx) => {
    filmography = [movieRow(SOURCE_ID, "Film One", [ROMANCE])];
    filmographyLinks = { next: "/performers/x/movies?page=2" };
    const result = await performerTags(performerRef("tpdb", PERF_ID), []);
    // Thirteen ceiling pages of the same single row: counted thirteen times,
    // and capped reports the scan stopped at the ceiling, not at exhaustion.
    // 13 × 24 keeps the ~300-row ceiling the former 3 × 100 scan gave.
    assert.deepEqual(result.tags, [
      { name: "Romance", count: 13, id: TAG_ROMANCE },
    ]);
    assert.equal(result.scanned, 13);
    assert.equal(result.capped, true);
    // TPDB filmography pages stay at the byte-safe 24 rows: a 100-row page
    // overflows the provider client's 2 MiB response bound for prolific
    // performers, so the ceiling is kept with more pages instead.
    const first = fx.log.find(
      (r) => pathOf(r.url) === `/performers/${PERF_ID}/movies`,
    );
    assert.ok(first);
    assert.equal(queryOf(first.url).get("per_page"), "24");
  });
});

test("performer tags count stashdb scenes and pair equal normalized labels", async () => {
  await withFx(async (fx) => {
    scenesReply = {
      queryScenes: {
        count: 2,
        scenes: [
          stashSceneRow(),
          {
            ...stashSceneRow(),
            id: SCENE_UNRELATED,
            tags: [
              { id: TAG_DOC, name: "romance" },
              { id: TAG_COMEDY, name: "Documentary" },
            ],
          },
        ],
      },
    };
    const result = await performerTags(performerRef("stashdb", STASH_PERF), []);
    assert.deepEqual(result.errors, []);
    // "Romance" and "romance" are one label; the first-seen spelling and
    // its id win.
    assert.deepEqual(result.tags, [
      { name: "Romance", count: 2, id: STASH_TAG_ID },
      { name: "Documentary", count: 1, id: TAG_COMEDY },
    ]);
    assert.equal(result.scanned, 2);
    // The stashdb scene search carries the native performer filter.
    const stashReq = fx.log.find(
      (r) => pathOf(r.url) === "/graphql" && r.body.includes("queryScenes"),
    );
    assert.ok(stashReq);
    const payload: {
      variables: { f: { performers: { value: string[]; modifier: string } } };
    } = JSON.parse(stashReq.body);
    assert.deepEqual(payload.variables.f.performers, {
      value: [STASH_PERF],
      modifier: "INCLUDES",
    });
  });
});

test("performer tags keep partial pages next to the named error", async () => {
  await withFx(async () => {
    filmography = [movieRow(SOURCE_ID, "Film One", [ROMANCE])];
    filmographyLinks = { next: "/performers/x/movies?page=2" };
    filmographyFailAfter = 1; // page 2 fails
    const result = await performerTags(performerRef("tpdb", PERF_ID), []);
    // Page one's evidence survives next to the error; a half-scanned
    // overview never reads as complete or as a clean empty.
    assert.deepEqual(result.tags, [
      { name: "Romance", count: 1, id: TAG_ROMANCE },
    ]);
    assert.equal(result.scanned, 1);
    assert.equal(result.capped, false);
    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0]!.provider, "tpdb");
    assert.equal(result.errors[0]!.code, "upstream_unavailable");
  });
});

test("a full performer-tags outage is a visible error, never an empty success", async () => {
  await withFx(async () => {
    const result = await performerTags(performerRef("tpdb", DOWN_ID), []);
    assert.deepEqual(result.tags, []);
    assert.equal(result.scanned, 0);
    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0]!.code, "upstream_unavailable");
  });
});

test("performer tags refuse non-performer references", async () => {
  await withFx(async () => {
    await assert.rejects(
      performerTags({ provider: "tpdb", kind: "movie", id: SOURCE_ID }, []),
      appError(400, "invalid_reference"),
    );
  });
});

// --- duplicate rows and long ties ---

// A tag-sharing movie whose listing rows repeat with the uuid's letters
// flipped to upper case: the provider dedupe keys on the raw row id, so
// both rows map to details and only the rail's case-folded seen set can
// collapse them.
const CASE_DUP_A = "ab222222-2222-4222-8222-222222222222";
const CASE_DUP_B = "AB222222-2222-4222-8222-222222222222";

test("a listing row repeated in another uuid case still fills the rail once", async () => {
  await withFx(async () => {
    queryTagsReply = { queryTags: { count: 0, tags: [] } };
    listing = [
      movieRow(SOURCE_ID, "Source Title", [ROMANCE, COMEDY], STUDIO_ID),
      movieRow(CASE_DUP_A, "Case Dup", [ROMANCE, COMEDY]),
      movieRow(CASE_DUP_B, "Case Dup", [ROMANCE, COMEDY]),
    ];
    const result = await relatedTitles(movieRef(SOURCE_ID), []);
    assert.deepEqual(result.errors, []);
    // One reference is one entry: the first listing row wins, the
    // case-folded twin never joins the rail.
    assert.deepEqual(ids(result.items), [CASE_DUP_A]);
  });
});

// Partners whose filmography rows scan in ascending count order, so the
// first-seen partner ends with the fewest co-appearances. The uuid tail
// follows first-seen order, not film count.
const ONE_FILM = seqUuid("ff660000-0000-4000-8000", 1); // "Lou": one film
const THREE_FILM = seqUuid("ff660000-0000-4000-8000", 2); // "Mia": three films
const TWO_FILM = seqUuid("ff660000-0000-4000-8000", 3); // "Hal": two films

test("a first-seen partner with the fewest co-appearances still ranks last", async () => {
  await withFx(async () => {
    const self = { id: PERF_ID, name: "Self" };
    filmography = [
      movieRow(
        SOURCE_ID,
        "Film One",
        [],
        OTHER_STUDIO,
        [],
        [self, { id: ONE_FILM, name: "Lou" }],
      ),
      movieRow(
        MOVIE_TWO,
        "Film Two",
        [],
        OTHER_STUDIO,
        [],
        [self, { id: THREE_FILM, name: "Mia" }],
      ),
      movieRow(
        MOVIE_ONE,
        "Film Three",
        [],
        OTHER_STUDIO,
        [],
        [self, { id: THREE_FILM, name: "Mia" }, { id: TWO_FILM, name: "Hal" }],
      ),
      movieRow(
        MOVIE_BOOST,
        "Film Four",
        [],
        OTHER_STUDIO,
        [],
        [self, { id: THREE_FILM, name: "Mia" }, { id: TWO_FILM, name: "Hal" }],
      ),
    ];
    const result = await relatedPerformers(performerRef("tpdb", PERF_ID), []);
    assert.deepEqual(result.errors, []);
    // The count map fills in first-seen order, and that order runs one,
    // three, two co-appearances: the rail reads descending by count, so
    // the earliest-seen one-film partner ranks last.
    assert.deepEqual(
      result.items.map((d) => d.reference.id),
      [THREE_FILM, TWO_FILM, ONE_FILM],
    );
  });
});

test("a rail of thirteen equal count-and-name partners reads ascending by reference key", async () => {
  await withFx(async () => {
    const self = { id: PERF_ID, name: "Self" };
    // Every partner ties on one co-appearance and the name Zed, so the
    // reference key decides every pair. The rows list the partners in a
    // fixed shuffle that is neither ascending nor descending by key; the
    // rail must read ascending by reference key exactly.
    filmography = Array.from({ length: 13 }, (_, i) =>
      movieRow(
        seqUuid("bb990000-0000-4000-8000", i + 1),
        `Film ${i + 1}`,
        [],
        OTHER_STUDIO,
        [],
        [
          self,
          {
            id: seqUuid("ee550000-0000-4000-8000", ((i * 5) % 13) + 1),
            name: "Zed",
          },
        ],
      ),
    );
    const result = await relatedPerformers(performerRef("tpdb", PERF_ID), []);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(
      result.items.map((d) => d.reference.id),
      Array.from({ length: 13 }, (_, i) =>
        seqUuid("ee550000-0000-4000-8000", i + 1),
      ),
    );
  });
});
