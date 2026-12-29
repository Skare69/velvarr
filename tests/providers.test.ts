// Provider-layer regression tests: isolated 127.0.0.1 HTTP fixtures only.
// No real network, no real credentials. Covers TPDB/StashDB detail mapping,
// canonical credit parents, fake-total suppression, real pagination
// continuation, not-found vs outage, malformed/oversized payload rejection,
// artwork host/content-type/size enforcement, not-configured behavior, studio
// and tag discovery, provider-genuine studio/tag filters, sort mapping,
// cross-provider studio identity and tag counterpart pairing, and
// the metadata read cache (TTL, stale-on-error, mutation exclusion), plus the
// artwork width ladder and its on-disk content-hash variant store.

import assert from "node:assert/strict";
import { test, beforeEach, mock } from "node:test";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  closeSync,
  fstatSync,
  ftruncateSync,
  futimesSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import {
  artworkStoreStateForTest,
  artworkVariantFor,
  rememberArtworkVariant,
  setArtworkStoreBudgetForTest,
} from "../src/server/artwork-store.ts";

import {
  assertNoHandlerErrors,
  queryOf,
  sendBytes,
  sendJson,
  startFixture,
  type Fixture,
} from "./fixture.ts";

import { AppError, isLoopbackHost } from "../src/server/http.ts";
import {
  crossProviderLink,
  identityLinkKey,
} from "../src/server/identity-links.ts";
import { importAccounts, recordMovieMerge } from "../src/server/storage.ts";
import {
  ARTWORK_FETCH_CONCURRENCY,
  ARTWORK_PENDING_MAX,
  credentialFingerprint,
  expandCatalogTagTerm,
  fetchProviderArtwork,
  getCatalogDetail,
  getProviderStatus,
  isProviderImageUrl,
  linkedPerformerCounterpart,
  rememberCounterpart,
  COUNTERPART_MEMO_MAX,
  counterpartMemoSizeForTest,
  metaCacheStateForTest,
  rejectedKeyClearAllowed,
  resolveSort,
  requestJson,
  resetMetaCache,
  searchCatalog,
  searchCatalogTags,
  studioCounterpart,
  tagCounterpart,
  tagWalkStateForTest,
  warmCatalogTagListing,
} from "../src/server/providers.ts";
import type {
  CatalogSearchQuery,
  TagReference,
} from "../src/server/providers.ts";
import type { CatalogDetail } from "../src/lib/contracts.ts";
import { normalizeFacetName } from "../src/lib/contracts.ts";
import {
  isIsoDate,
  stashFuzzyDate,
  type ImageUrlCheck,
  stashSceneDetail as mapStashSceneDetail,
  stashPerformerDetail as mapStashPerformerDetail,
  stashStudioDetail as mapStashStudioDetail,
} from "../src/server/provider-rows.ts";
import * as fc from "fast-check";
import { mergePerformerDetails } from "../src/lib/performer-merge.ts";

// One shared fixture upstream per file; every test starts with a cold cache
// so cached reads never mask a scripted upstream change.
beforeEach(() => {
  resetMetaCache();
});

// --- constants and fixture helpers ---

const TPDB_TOKEN = "tpdb-fixture-token-0001";
const STASH_TOKEN = "stashdb-fixture-key-0001";
const MOVIE_ID = "71287a36-7079-44b6-938c-8096e4a681a9";
const MOVIE_ID_2 = "bd32beec-1927-4e93-853c-6fa9508597d2";
const SCENE_ID = "91e9610b-77fc-4046-b6d7-fd060f6e46a6";
const RELATED_SCENE_ID = "9b1663f6-1cd9-449f-a1c9-44b8f33c4280";
const SITE_PERFORMER_ID = "6263c88d-4bb5-4b41-b4a1-6e31a90308bd";
const CANON_PERFORMER_ID = "42386b25-d0f1-41dc-a53f-a132b2425acf";
const TPDB_STUDIO_ID = "1dafafd3-da8f-47f3-aca2-e6bb9f354292";
const TPDB_NETWORK_ID = "b42c05ae-27e3-4ae2-8b79-eb40ad3b52fe";
const TPDB_STUDIO_NUMERIC = 3372;
const TPDB_TAG_A = "ffe45e51-8472-4a2d-a582-fe224da0c60f";
const TPDB_TAG_B = "9865d865-320d-4bce-b17a-edd2a05bce41";
const STASH_STUDIO_ID = "915dd307-a440-4578-b83f-699b9706faea";
const STASH_PARENT_STUDIO_ID = "b62bc449-c3d9-49ff-9a16-8f5b1bfa20b9";
const STASH_DELETED_STUDIO_ID = "e5a7c221-3ba2-4f4e-9d3a-7f01c2b45d66";
const STASH_TAG_ID = "beb2cfa5-834a-45b6-9b87-092e19d2b43a";
const STASH_SCENE_ID = "01a060a7-0644-7afd-8071-25752e1a45b7";
const STASH_PERFORMER_ID = "13ceabee-8eaa-4fb6-8ade-03ce133a6822";
const STASH_CROSS_ID = "d4f1a54f-ddc7-4f50-a356-d417802cab1c";
const MISSING_ID = "00000000-0000-0000-0000-000000000000";
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const ENV_KEYS = [
  "TPDB_API_TOKEN",
  "STASHDB_API_KEY",
  "TPDB_BASE_URL",
  "STASHDB_BASE_URL",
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

function queryParams(fixture: Fixture, index: number): URLSearchParams {
  return queryOf(fixture.log[index]?.url ?? "");
}

function stashBody(
  fixture: Fixture,
  index: number,
): { query: string; variables: Record<string, unknown> } {
  const record = fixture.log[index];
  assert.ok(record !== undefined, "expected a GraphQL request");
  assert.equal(record.method, "POST");
  assert.equal(record.url, "/graphql");
  return JSON.parse(record.body) as {
    query: string;
    variables: Record<string, unknown>;
  };
}

function assertProviderError(
  err: unknown,
  status: number,
  code: string,
  upstreamStatus?: number,
): void {
  assert.ok(err instanceof AppError, `expected AppError, got ${String(err)}`);
  assert.equal(err.status, status);
  assert.equal(err.code, code);
  if (upstreamStatus === undefined) assert.equal(err.upstreamStatus, undefined);
  else assert.equal(err.upstreamStatus, upstreamStatus);
}

// Shared TPDB movie payload mirroring the live shape (flat row, canonical
// credit parents, provider-CDN artwork, embedded scenes).
function tpdbMovieRow(): Record<string, unknown> {
  return {
    id: MOVIE_ID,
    _id: 11510526,
    title: "Fixture Movie",
    type: "Movie",
    description: "Fixture description.",
    date: "2026-09-10",
    created: "2026-09-10T06:50:31.000000Z",
    last_updated: "2026-09-10T06:50:31.000000Z",
    duration: 2682,
    url: "https://www.example-studio.com/en/movie/fixture",
    poster: "https://cdn.theporndb.net/scene/d1/0b/6b/poster.jpg",
    posters: {
      full: "https://cdn.theporndb.net/scene/d1/0b/6b/poster-full.jpg",
      large: "https://cdn.theporndb.net/scene/d1/0b/6b/poster-large.jpg",
    },
    background: { full: "https://cdn.theporndb.net/scene/d1/0b/6b/bg.jpg" },
    image: "https://images02-openlife.gammacdn.com/movies/raw.jpg", // studio CDN: never emitted
    site: {
      uuid: "3bf3a0ea-d416-4ab2-a5be-7af3709079f5",
      name: "Fixture Studio",
      url: "https://example-studio.com",
    },
    performers: [
      {
        id: SITE_PERFORMER_ID,
        _id: 2650484,
        name: "Credited Name",
        image: null,
        parent: {
          id: CANON_PERFORMER_ID,
          _id: 83959,
          name: "Canonical Name",
          image: "https://cdn.theporndb.net/performer/37/43/30/canon.webp",
        },
      },
    ],
    tags: [
      { id: 70, uuid: "ffe45e51-8472-4a2d-a582-fe224da0c60f", name: "Anal" },
      { id: 194, uuid: "9865d865-320d-4bce-b17a-edd2a05bce41", name: "Asian" },
    ],
    scenes: [{ id: RELATED_SCENE_ID, title: "Embedded Scene" }],
    movies: [],
  };
}

// --- TPDB movie detail mapping ---

test("tpdb movie detail maps validated fields and canonical credit parents", async () => {
  const restore = setEnv({
    TPDB_API_TOKEN: TPDB_TOKEN,
    TPDB_BASE_URL: "",
  });
  const fixture = await startFixture((req, res) => {
    assert.equal(req.method, "GET");
    assert.equal(req.url, `/movies/${MOVIE_ID}`);
    assert.equal(req.headers.authorization, `Bearer ${TPDB_TOKEN}`);
    sendJson(res, 200, { data: tpdbMovieRow() });
  });
  try {
    process.env.TPDB_BASE_URL = fixture.origin;
    const detail = await getCatalogDetail({
      provider: "tpdb",
      kind: "movie",
      id: MOVIE_ID,
    });
    assert.ok(detail !== null);
    assert.deepEqual(detail.reference, {
      provider: "tpdb",
      kind: "movie",
      id: MOVIE_ID,
    });
    assert.equal(detail.title, "Fixture Movie");
    assert.equal(detail.releaseDate, "2026-09-10"); // from `date`, never `created`
    assert.equal(detail.durationSeconds, 2682);
    assert.equal(
      detail.imageUrl,
      "https://cdn.theporndb.net/scene/d1/0b/6b/poster-full.jpg",
    );
    assert.equal(detail.studio?.name, "Fixture Studio");
    assert.equal(
      detail.sourceUrl,
      "https://www.example-studio.com/en/movie/fixture",
    );
    // Credit identity resolves through performers[].parent.id, credited name kept.
    assert.equal(detail.credits.length, 1);
    assert.deepEqual(detail.credits[0]?.reference, {
      provider: "tpdb",
      kind: "performer",
      id: CANON_PERFORMER_ID,
    });
    assert.equal(detail.credits[0]?.name, "Credited Name");
    assert.equal(
      detail.credits[0]?.imageUrl,
      "https://cdn.theporndb.net/performer/37/43/30/canon.webp",
    );
    // Studio-CDN raw image must not leak into any emitted field.
    assert.equal(JSON.stringify(detail).includes("gammacdn"), false);
    assert.deepEqual(detail.related, [
      { provider: "tpdb", kind: "scene", id: RELATED_SCENE_ID },
    ]);
    assert.deepEqual(detail.tags, [
      { id: "ffe45e51-8472-4a2d-a582-fe224da0c60f", name: "Anal" },
      { id: "9865d865-320d-4bce-b17a-edd2a05bce41", name: "Asian" },
    ]);
  } finally {
    await fixture.close();
    restore();
  }
});

// Canonical posters take precedence over alias posters, regardless of size.
// An unusable canonical list permits the alias poster fallback.
for (const parentPosters of [
  undefined,
  [
    {
      url: "https://images02-openlife.gammacdn.com/parent-huge.jpg",
      size: 9_999_999,
    },
    { url: "https://cdn.theporndb.net/parent-zero.jpg", size: 0 },
  ],
] as const) {
  test(`tpdb credits prefer the row's largest servable poster when parent posters are ${parentPosters === undefined ? "absent" : "unusable"}`, async () => {
    const restore = setEnv({
      TPDB_API_TOKEN: TPDB_TOKEN,
      TPDB_BASE_URL: "",
    });
    const fixture = await startFixture((req, res) => {
      assert.equal(req.method, "GET");
      assert.equal(req.url, `/movies/${MOVIE_ID}`);
      assert.equal(req.headers.authorization, `Bearer ${TPDB_TOKEN}`);
      const row = tpdbMovieRow();
      const performer = (row.performers as Record<string, unknown>[])[0];
      assert.ok(performer !== undefined);
      performer.image = "https://images02-openlife.gammacdn.com/credit-raw.jpg";
      performer.parent = {
        ...(performer.parent as Record<string, unknown>),
        posters: parentPosters,
      };
      performer.posters = [
        { url: "https://thumb.theporndb.net/credit-small.jpg", size: 1024 },
        // Largest claimed size on a gate-rejected host must not win.
        {
          url: "https://images02-openlife.gammacdn.com/credit-huge.jpg",
          size: 9_999_999,
        },
        { url: "https://thumb.theporndb.net/credit-big.jpg", size: 4_096_000 },
      ];
      row.performers = [
        performer,
        {
          ...performer,
          id: CANON_PERFORMER_ID,
          name: "Duplicate Credit",
          posters: [
            {
              url: "https://thumb.theporndb.net/duplicate.jpg",
              size: 8_000_000,
            },
          ],
        },
      ];
      sendJson(res, 200, { data: row });
    });
    try {
      process.env.TPDB_BASE_URL = fixture.origin;
      const detail = await getCatalogDetail({
        provider: "tpdb",
        kind: "movie",
        id: MOVIE_ID,
      });
      assert.ok(detail !== null);
      assert.equal(detail.credits.length, 1);
      assert.equal(detail.credits[0]?.name, "Credited Name");
      assert.deepEqual(detail.credits[0]?.reference, {
        provider: "tpdb",
        kind: "performer",
        id: CANON_PERFORMER_ID,
      });
      assert.equal(
        detail.credits[0]?.imageUrl,
        "https://thumb.theporndb.net/credit-big.jpg",
      );
      assert.equal(JSON.stringify(detail).includes("gammacdn"), false);
    } finally {
      await fixture.close();
      restore();
    }
  });
}

for (const aliasHasPosters of [true, false]) {
  test(`tpdb credits and canonical performer detail share the largest canonical poster ${aliasHasPosters ? "despite larger alias posters" : "without alias posters"}`, async () => {
    const restore = setEnv({ TPDB_API_TOKEN: TPDB_TOKEN });
    const canonical = {
      id: CANON_PERFORMER_ID,
      name: "Canonical Name",
      image: "https://cdn.theporndb.net/performer/canonical-fallback.jpg",
      posters: [
        { url: "https://thumb.theporndb.net/canonical-small.jpg", size: 1024 },
        {
          url: "https://cdn.theporndb.net/canonical-largest.jpg",
          size: 4_096_000,
          order: 99,
        },
        {
          url: "https://images02-openlife.gammacdn.com/canonical-huge.jpg",
          size: 99_999_999,
          order: 0,
        },
        {
          url: "https://cdn.theporndb.net/canonical-tied.jpg",
          size: 4_096_000,
          order: 0,
        },
        { url: "https://thumb.theporndb.net/canonical-last.jpg", size: 2048 },
      ],
    };
    const fixture = await startFixture((req, res) => {
      assert.equal(req.method, "GET");
      assert.equal(req.headers.authorization, `Bearer ${TPDB_TOKEN}`);
      if (req.url === `/performers/${CANON_PERFORMER_ID}`) {
        sendJson(res, 200, { data: canonical });
        return;
      }
      assert.equal(req.url, `/movies/${MOVIE_ID}`);
      const row = tpdbMovieRow();
      const performer = (row.performers as Record<string, unknown>[])[0];
      assert.ok(performer !== undefined);
      performer.parent = canonical;
      if (aliasHasPosters) {
        performer.posters = [
          {
            url: "https://thumb.theporndb.net/alias-larger.jpg",
            size: 8_000_000,
          },
        ];
      }
      row.performers = [
        performer,
        { ...performer, id: CANON_PERFORMER_ID, name: "Duplicate Credit" },
      ];
      sendJson(res, 200, { data: row });
    });
    try {
      process.env.TPDB_BASE_URL = fixture.origin;
      const detail = await getCatalogDetail({
        provider: "tpdb",
        kind: "movie",
        id: MOVIE_ID,
      });
      const performerDetail = await getCatalogDetail({
        provider: "tpdb",
        kind: "performer",
        id: CANON_PERFORMER_ID,
      });
      assert.ok(detail !== null);
      assert.ok(performerDetail !== null);
      assert.equal(
        performerDetail.imageUrl,
        "https://cdn.theporndb.net/canonical-largest.jpg",
      );
      assert.deepEqual(detail.credits, [
        {
          reference: {
            provider: "tpdb",
            kind: "performer",
            id: CANON_PERFORMER_ID,
          },
          name: "Credited Name",
          imageUrl: "https://cdn.theporndb.net/canonical-largest.jpg",
        },
      ]);
      assert.deepEqual(detail.credits[0]?.reference, performerDetail.reference);
      assert.equal(detail.credits[0]?.imageUrl, performerDetail.imageUrl);
      assert.equal(JSON.stringify(detail).includes("gammacdn"), false);
      assert.equal(JSON.stringify(performerDetail).includes("gammacdn"), false);
    } finally {
      await fixture.close();
      restore();
    }
  });
}

test("tpdb performer detail and search emit the largest eligible poster", async () => {
  const restore = setEnv({ TPDB_API_TOKEN: TPDB_TOKEN });
  const row = {
    id: CANON_PERFORMER_ID,
    name: "Fixture Performer",
    image: "https://cdn.theporndb.net/performer/fallback.jpg",
    posters: [
      { url: "https://thumb.theporndb.net/performer-small.jpg", size: 1024 },
      {
        url: "https://cdn.theporndb.net/performer-largest.jpg",
        size: 4_096_000,
        order: 99,
      },
      {
        url: "https://images02-openlife.gammacdn.com/performer-huge.jpg",
        size: 9_999_999,
        order: 0,
      },
      { url: "https://thumb.theporndb.net/performer-last.jpg", size: 2048 },
    ],
  };
  const fixture = await startFixture((req, res) => {
    assert.equal(req.method, "GET");
    assert.equal(req.headers.authorization, `Bearer ${TPDB_TOKEN}`);
    if (req.url === `/performers/${CANON_PERFORMER_ID}`) {
      sendJson(res, 200, { data: row });
      return;
    }
    assert.equal((req.url ?? "").split("?")[0], "/performers");
    assert.equal(queryOf(req.url ?? "").get("q"), "fixture");
    sendJson(res, 200, {
      data: [row],
      links: { next: null },
      meta: { current_page: 1, per_page: 5, total: 1, last_page: 1 },
    });
  });
  try {
    process.env.TPDB_BASE_URL = fixture.origin;
    const detail = await getCatalogDetail({
      provider: "tpdb",
      kind: "performer",
      id: CANON_PERFORMER_ID,
    });
    assert.ok(detail !== null);
    assert.equal(
      detail.imageUrl,
      "https://cdn.theporndb.net/performer-largest.jpg",
    );
    const page = await searchCatalog({
      provider: "tpdb",
      kind: "performer",
      query: "fixture",
      perPage: 5,
    });
    assert.equal(page.items.length, 1);
    assert.equal(page.items[0]?.reference.id, CANON_PERFORMER_ID);
    assert.equal(
      page.items[0]?.imageUrl,
      "https://cdn.theporndb.net/performer-largest.jpg",
    );
  } finally {
    await fixture.close();
    restore();
  }
});

// A usable parent poster is not a row-image fallback case.
for (const scenario of [
  {
    name: "use the parent poster when canonical image is rejected",
    parentPosters: [
      { url: "https://cdn.theporndb.net/parent-poster.jpg", size: 9_999_999 },
    ],
    expected: "https://cdn.theporndb.net/parent-poster.jpg",
  },
  {
    name: "fall back to the row image when neither poster list nor canonical image is usable",
    parentPosters: [
      {
        url: "https://images02-openlife.gammacdn.com/parent-rejected.jpg",
        size: 9_999_999,
      },
      { url: "https://cdn.theporndb.net/parent-zero.jpg", size: 0 },
    ],
    expected: "https://cdn.theporndb.net/performer/row.jpg",
  },
] as const) {
  test(`tpdb credits ${scenario.name}`, async () => {
    const restore = setEnv({ TPDB_API_TOKEN: TPDB_TOKEN });
    const fixture = await startFixture((req, res) => {
      assert.equal(req.method, "GET");
      assert.equal(req.url, `/movies/${MOVIE_ID}`);
      const row = tpdbMovieRow();
      const performer = (row.performers as Record<string, unknown>[])[0];
      assert.ok(performer !== undefined);
      performer.image = "https://cdn.theporndb.net/performer/row.jpg";
      performer.posters = [
        { url: "https://thumb.theporndb.net/credit-zero.jpg", size: 0 },
      ];
      performer.parent = {
        ...(performer.parent as Record<string, unknown>),
        image: "https://images02-openlife.gammacdn.com/canonical.jpg",
        posters: scenario.parentPosters,
      };
      sendJson(res, 200, { data: row });
    });
    try {
      process.env.TPDB_BASE_URL = fixture.origin;
      const detail = await getCatalogDetail({
        provider: "tpdb",
        kind: "movie",
        id: MOVIE_ID,
      });
      assert.ok(detail !== null);
      assert.deepEqual(detail.credits, [
        {
          reference: {
            provider: "tpdb",
            kind: "performer",
            id: CANON_PERFORMER_ID,
          },
          name: "Credited Name",
          imageUrl: scenario.expected,
        },
      ]);
      assert.equal(JSON.stringify(detail).includes("gammacdn"), false);
    } finally {
      await fixture.close();
      restore();
    }
  });
}

// --- StashDB scene detail mapping ---

test("stashdb scene detail maps performers, clamps duration, drops absurd values", async () => {
  const restore = setEnv({
    STASHDB_API_KEY: STASH_TOKEN,
    STASHDB_BASE_URL: "",
  });
  const fixture = await startFixture((req, res) => {
    assert.equal(req.headers.apikey, STASH_TOKEN);
    sendJson(res, 200, {
      data: {
        findScene: {
          id: STASH_SCENE_ID,
          title: "START-602",
          code: "START-602",
          details: "Fixture details.",
          date: "2026-10-08",
          duration: 99_999_999, // absurd -> dropped
          images: [
            {
              url: "https://stashdb.org/images/d695a097-3cf5-41c6-bf00-be5c7bc185b8",
            },
          ],
          urls: [
            {
              url: "https://r18.dev/videos/vod/movies/detail/-/id=1start602",
              type: "R18.DEV",
            },
          ],
          studio: {
            id: "8ac2ab16-e381-476a-95bc-0af807b80a93",
            name: "SOD Create",
          },
          tags: [
            { id: "1792db6e-514c-43d7-aed1-5ed92ec655ae", name: "Slutty" },
          ],
          performers: [
            {
              as: "Stage Alias",
              performer: {
                id: STASH_PERFORMER_ID,
                name: "MINAMO",
                deleted: false,
                images: [
                  {
                    url: "https://stashdb.org/images/1c73ec9e-0643-4564-aae6-441999853fac",
                  },
                ],
              },
            },
            {
              as: null,
              performer: { id: MISSING_ID, name: "Deleted One", deleted: true },
            },
            { as: null, performer: { id: "not-a-uuid", name: "Broken" } },
          ],
        },
      },
    });
  });
  try {
    process.env.STASHDB_BASE_URL = fixture.origin;
    const detail = await getCatalogDetail({
      provider: "stashdb",
      kind: "scene",
      id: STASH_SCENE_ID,
    });
    assert.ok(detail !== null);
    assert.deepEqual(detail.reference, {
      provider: "stashdb",
      kind: "scene",
      id: STASH_SCENE_ID,
    });
    assert.equal(detail.title, "START-602");
    assert.equal(detail.releaseDate, "2026-10-08");
    assert.equal(detail.durationSeconds, undefined); // absurd duration dropped
    assert.equal(
      detail.imageUrl,
      "https://stashdb.org/images/d695a097-3cf5-41c6-bf00-be5c7bc185b8",
    );
    assert.equal(detail.studio?.name, "SOD Create");
    assert.deepEqual(detail.tags, [
      { id: "1792db6e-514c-43d7-aed1-5ed92ec655ae", name: "Slutty" },
    ]);
    // Deleted and non-UUID performers dropped; credited alias (`as`) is the name.
    assert.equal(detail.credits.length, 1);
    assert.deepEqual(detail.credits[0]?.reference, {
      provider: "stashdb",
      kind: "performer",
      id: STASH_PERFORMER_ID,
    });
    assert.equal(detail.credits[0]?.name, "Stage Alias");
    assert.equal(
      detail.credits[0]?.imageUrl,
      "https://stashdb.org/images/1c73ec9e-0643-4564-aae6-441999853fac",
    );
    assert.equal(
      detail.links[0]?.url,
      "https://r18.dev/videos/vod/movies/detail/-/id=1start602",
    );
    assert.equal(detail.links[0]?.label, "R18.DEV");
  } finally {
    await fixture.close();
    restore();
  }
});

test("performer details link their own provider profile, and a linked page keeps both", async () => {
  const restore = setEnv({
    TPDB_API_TOKEN: TPDB_TOKEN,
    STASHDB_API_KEY: STASH_TOKEN,
  });
  const tpdbProfile = `https://theporndb.net/performers/${CANON_PERFORMER_ID}`;
  const fixture = await startFixture((req, res) => {
    if (req.method === "GET") {
      assert.equal(req.url, `/performers/${CANON_PERFORMER_ID}`);
      sendJson(res, 200, { data: { id: CANON_PERFORMER_ID, name: "Fixture" } });
      return;
    }
    // StashDB publishes its TPDB counterpart the way it links real records.
    sendJson(res, 200, {
      data: {
        findPerformer: {
          id: STASH_PERFORMER_ID,
          name: "Fixture",
          deleted: false,
          aliases: [],
          urls: [
            { url: "https://twitter.com/fixture", type: "TWITTER" },
            { url: tpdbProfile, type: "THEPORNDB" },
          ],
          images: [],
        },
      },
    });
  });
  try {
    process.env.TPDB_BASE_URL = fixture.origin;
    process.env.STASHDB_BASE_URL = fixture.origin;
    const stashProfile = `${fixture.origin}/performers/${STASH_PERFORMER_ID}`;
    const tpdb = await getCatalogDetail({
      provider: "tpdb",
      kind: "performer",
      id: CANON_PERFORMER_ID,
    });
    const stash = await getCatalogDetail({
      provider: "stashdb",
      kind: "performer",
      id: STASH_PERFORMER_ID,
    });
    assert.ok(tpdb !== null && stash !== null);
    // Neither row carries its own profile URL; each page still links it.
    assert.deepEqual(tpdb.links, [{ url: tpdbProfile, label: "TPDB" }]);
    assert.deepEqual(stash.links[0], { url: stashProfile, label: "StashDB" });
    // The self link is not a counterpart: StashDB still links TPDB only
    // through the URL it published.
    assert.deepEqual(crossProviderLink(stash).linked?.provider, "tpdb");
    assert.equal(crossProviderLink(tpdb).linked, undefined);
    // The linked page (TPDB first) links both profiles, TPDB once.
    assert.deepEqual(mergePerformerDetails(tpdb, stash).links, [
      { url: tpdbProfile, label: "TPDB" },
      { url: stashProfile, label: "StashDB" },
      { url: "https://twitter.com/fixture", label: "TWITTER" },
    ]);
  } finally {
    await fixture.close();
    restore();
  }
});

// --- StashDB artwork selection through public row mappers ---

function mappedStashArtwork(
  images: unknown,
): Record<string, string | undefined> {
  const scene = mapStashSceneDetail({
    id: STASH_SCENE_ID,
    title: "Artwork scene",
    images,
    performers: [
      {
        performer: {
          id: STASH_PERFORMER_ID,
          name: "Artwork credit",
          images,
        },
      },
    ],
  });
  const performer = mapStashPerformerDetail({
    id: STASH_PERFORMER_ID,
    name: "Artwork performer",
    images,
  });
  const studio = mapStashStudioDetail({
    id: STASH_STUDIO_ID,
    name: "Artwork studio",
    images,
  });
  assert.ok(scene !== undefined);
  assert.ok(performer !== undefined);
  assert.ok(studio !== undefined);
  assert.equal(scene.credits.length, 1);
  return {
    scene: scene.imageUrl,
    credit: scene.credits[0]?.imageUrl,
    performer: performer.imageUrl,
    studio: studio.imageUrl,
    studioLogo: studio.logoUrl,
  };
}

const STASH_SMALL_ART = "https://stashdb.org/images/artwork-small";
const STASH_LARGE_ART = "https://stashdb.org/images/artwork-large";
const STASH_TIE_ART = "https://stashdb.org/images/artwork-tie";

const stashArtworkCases: {
  name: string;
  images: unknown;
  expected: string | undefined;
}[] = [
  {
    name: "largest area wins rather than largest width",
    images: [
      { url: STASH_SMALL_ART, width: 2000, height: 100 },
      { url: STASH_LARGE_ART, width: 1000, height: 1000 },
    ],
    expected: STASH_LARGE_ART,
  },
  {
    name: "largest image after position five wins",
    images: [
      { url: STASH_SMALL_ART, width: 100, height: 100 },
      null,
      { url: "https://forbidden.example/image.jpg", width: 5000, height: 5000 },
      {},
      { url: STASH_TIE_ART, width: 200, height: 100 },
      { url: STASH_LARGE_ART, width: 1000, height: 1000 },
    ],
    expected: STASH_LARGE_ART,
  },
  {
    name: "equal areas keep the first image",
    images: [
      { url: STASH_LARGE_ART, width: 800, height: 600 },
      { url: STASH_TIE_ART, width: 1200, height: 400 },
    ],
    expected: STASH_LARGE_ART,
  },
  {
    name: "missing dimensions keep the first servable image",
    images: [{ url: STASH_SMALL_ART }, { url: STASH_LARGE_ART }],
    expected: STASH_SMALL_ART,
  },
  {
    name: "malformed dimensions keep the first servable image across the full list",
    images: [
      null,
      17,
      { url: "https://stashdb.org/graphql" },
      { url: "http://stashdb.org/images/insecure" },
      { url: `${STASH_LARGE_ART}?size=1280` },
      { url: STASH_SMALL_ART, width: "1000", height: 1000 },
      { url: STASH_LARGE_ART, width: 1000, height: null },
    ],
    expected: STASH_SMALL_ART,
  },
  {
    name: "valid dimensions beat earlier dimensionless artwork",
    images: [
      { url: STASH_SMALL_ART },
      { url: STASH_LARGE_ART, width: 1, height: 1 },
    ],
    expected: STASH_LARGE_ART,
  },
  {
    name: "an unusable image list emits no artwork",
    images: [null, {}, 17, { url: false }, { url: "not a URL" }],
    expected: undefined,
  },
  ...[undefined, null, {}, "not an image list", []].map((images) => ({
    name: `absent or malformed image list ${JSON.stringify(images)}`,
    images,
    expected: undefined,
  })),
];

for (const { name, images, expected } of stashArtworkCases) {
  test(`stashdb artwork: ${name}`, () => {
    for (const [consumer, actual] of Object.entries(
      mappedStashArtwork(images),
    )) {
      assert.equal(actual, expected, consumer);
    }
  });
}

for (const dimension of [
  undefined,
  null,
  "10000",
  true,
  0,
  -1,
  1.5,
  NaN,
  Infinity,
  Number.MAX_SAFE_INTEGER + 1,
]) {
  for (const axis of ["width", "height"] as const) {
    test(`stashdb artwork rejects ${axis} ${String(dimension)} as a dimension`, () => {
      const images = [
        {
          url: STASH_SMALL_ART,
          width: 10000,
          height: 10000,
          [axis]: dimension,
        },
        { url: STASH_LARGE_ART, width: 100, height: 100 },
      ];
      for (const [consumer, actual] of Object.entries(
        mappedStashArtwork(images),
      )) {
        assert.equal(actual, STASH_LARGE_ART, consumer);
      }
    });
  }
}

test("stashdb artwork rejects unsafe areas even when both dimensions are safe integers", () => {
  const images = [
    { url: STASH_SMALL_ART, width: Number.MAX_SAFE_INTEGER, height: 2 },
    { url: STASH_LARGE_ART, width: 100, height: 100 },
  ];
  for (const [consumer, actual] of Object.entries(mappedStashArtwork(images))) {
    assert.equal(actual, STASH_LARGE_ART, consumer);
  }
});

for (const url of [
  `${STASH_LARGE_ART}?size=1280`,
  "http://stashdb.org/images/insecure",
  "https://forbidden.example/image.jpg",
  "https://stashdb.org/graphql",
  "https://stashdb.org/not-images/image.jpg",
]) {
  test(`stashdb artwork rejects a larger unservable candidate: ${url}`, () => {
    const rejected = { url, width: 10000, height: 10000 };
    for (const images of [
      [rejected, { url: STASH_SMALL_ART, width: 10, height: 10 }],
      [rejected],
    ]) {
      const expected = images.length === 1 ? undefined : STASH_SMALL_ART;
      for (const [consumer, actual] of Object.entries(
        mappedStashArtwork(images),
      )) {
        assert.equal(actual, expected, consumer);
      }
    }
  });
}

test("property: stashdb artwork chooses the first servable image with maximal safe area", () => {
  const urlKinds = [
    { prefix: "https://stashdb.org/images/", suffix: "", servable: true },
    { prefix: "https://cdn.theporndb.net/", suffix: "", servable: true },
    {
      prefix: "https://stashdb.org/images/",
      suffix: "?size=1280",
      servable: false,
    },
    { prefix: "http://stashdb.org/images/", suffix: "", servable: false },
    { prefix: "https://forbidden.example/", suffix: "", servable: false },
    { prefix: "https://stashdb.org/scenes/", suffix: "", servable: false },
  ] as const;
  const dimension = fc.oneof(
    fc.integer({ min: 1, max: 20 }),
    fc.constantFrom<unknown>(
      undefined,
      null,
      "100",
      true,
      0,
      -1,
      1.5,
      NaN,
      Infinity,
      Number.MAX_SAFE_INTEGER,
      Number.MAX_SAFE_INTEGER + 1,
    ),
  );
  // BigInt products and a ranked list form an oracle independent of the mapper.
  const oracleArea = (width: unknown, height: unknown): bigint | undefined => {
    if (
      typeof width !== "number" ||
      typeof height !== "number" ||
      !Number.isSafeInteger(width) ||
      !Number.isSafeInteger(height) ||
      width <= 0 ||
      height <= 0
    )
      return undefined;
    const area = BigInt(width) * BigInt(height);
    return area <= BigInt(Number.MAX_SAFE_INTEGER) ? area : undefined;
  };
  fc.assert(
    fc.property(
      fc.array(
        fc.record({
          kind: fc.integer({ min: 0, max: urlKinds.length - 1 }),
          width: dimension,
          height: dimension,
        }),
        { maxLength: 20 },
      ),
      (entries) => {
        const candidates = entries.map(({ kind, width, height }, index) => {
          const choice = urlKinds[kind]!;
          return {
            url: `${choice.prefix}candidate-${index}${choice.suffix}`,
            width,
            height,
            servable: choice.servable,
            area: oracleArea(width, height),
            index,
          };
        });
        const servable = candidates.filter((candidate) => candidate.servable);
        const ranked = servable
          .filter((candidate) => candidate.area !== undefined)
          .sort((a, b) =>
            a.area === b.area ? a.index - b.index : a.area! > b.area! ? -1 : 1,
          );
        const expected = (ranked[0] ?? servable[0])?.url;
        const images = candidates.map(({ url, width, height }) => ({
          url,
          width,
          height,
        }));
        for (const [consumer, actual] of Object.entries(
          mappedStashArtwork(images),
        )) {
          assert.equal(actual, expected, consumer);
          if (actual !== undefined) {
            assert.ok(
              servable.some((candidate) => candidate.url === actual),
              consumer,
            );
          }
        }
      },
    ),
  );
});

for (const kind of ["scene", "performer", "studio"] as const) {
  for (const mode of ["search", "detail"] as const) {
    test(`stashdb ${kind} ${mode} requests image dimensions and returns the largest artwork`, async () => {
      const restore = setEnv({ STASHDB_API_KEY: STASH_TOKEN });
      const id =
        kind === "scene"
          ? STASH_SCENE_ID
          : kind === "performer"
            ? STASH_PERFORMER_ID
            : STASH_STUDIO_ID;
      const operation =
        mode === "search"
          ? {
              scene: "queryScenes",
              performer: "searchPerformers",
              studio: "searchStudio",
            }[kind]
          : {
              scene: "findScene",
              performer: "findPerformer",
              studio: "findStudio",
            }[kind];
      const images = [
        { url: STASH_SMALL_ART, width: 2000, height: 100 },
        { url: STASH_LARGE_ART, width: 1000, height: 1000 },
      ];
      const row = {
        id,
        title: "Artwork fixture",
        name: "Artwork fixture",
        deleted: false,
        images,
        performers: [
          {
            performer: {
              id: STASH_PERFORMER_ID,
              name: "Artwork credit",
              deleted: false,
              images: [
                { url: STASH_SMALL_ART, width: 20, height: 10 },
                { url: STASH_TIE_ART, width: 100, height: 100 },
              ],
            },
          },
        ],
      };
      const fixture = await startFixture((req, res, body) => {
        assert.equal(req.method, "POST");
        assert.equal(req.url, "/graphql");
        assert.equal(req.headers.apikey, STASH_TOKEN);
        const request = JSON.parse(body) as {
          query: string;
          variables: Record<string, unknown>;
        };
        assert.match(request.query, new RegExp(`\\b${operation}\\s*\\(`));
        assert.deepEqual(
          request.variables,
          mode === "detail"
            ? { id }
            : kind === "scene"
              ? { f: { page: 1, per_page: 1, text: "artwork" } }
              : { t: "artwork" },
        );
        const selections = [
          ...request.query.matchAll(/\bimages\s*\{([^{}]*)\}/g),
        ];
        assert.equal(selections.length, kind === "scene" ? 2 : 1);
        for (const selection of selections) {
          for (const field of ["url", "width", "height"]) {
            assert.match(selection[1]!, new RegExp(`\\b${field}\\b`));
          }
        }
        const result =
          mode === "detail"
            ? row
            : kind === "scene"
              ? { count: 1, scenes: [row] }
              : kind === "performer"
                ? { count: 1, performers: [row] }
                : [row];
        sendJson(res, 200, { data: { [operation]: result } });
      });
      try {
        process.env.STASHDB_BASE_URL = fixture.origin;
        const detail =
          mode === "detail"
            ? await getCatalogDetail({ provider: "stashdb", kind, id })
            : (
                await searchCatalog({
                  provider: "stashdb",
                  kind,
                  query: "artwork",
                  perPage: 1,
                })
              ).items[0];
        assert.ok(detail !== null && detail !== undefined);
        assert.equal(detail.imageUrl, STASH_LARGE_ART);
        if (kind === "scene") {
          assert.equal(detail.credits[0]?.imageUrl, STASH_TIE_ART);
        }
        if (kind === "studio") assert.equal(detail.logoUrl, STASH_LARGE_ART);
        assert.equal(fixture.log.length, 1);
      } finally {
        await fixture.close();
        restore();
      }
    });
  }
}

// --- StashDB aliased batching ---

test("concurrent stashdb studio reads share one aliased request and fail per item", async () => {
  const restore = setEnv({ STASHDB_API_KEY: STASH_TOKEN });
  const ids = [STASH_STUDIO_ID, STASH_PARENT_STUDIO_ID, STASH_CROSS_ID];
  const row = (id: string) => ({
    id,
    name: `Studio ${id.slice(0, 4)}`,
    deleted: false,
    urls: [],
    images: [],
    parent: null,
    child_studios: [],
  });
  const fixture = await startFixture((_req, res, body) => {
    const parsed = JSON.parse(body) as {
      query: string;
      variables: Record<string, string>;
    };
    if (!parsed.query.includes("s0: findStudio(id: $id0)")) {
      // A single query: only a cache miss would land here.
      sendJson(res, 200, { data: { findStudio: row(parsed.variables.id!) } });
      return;
    }
    sendJson(res, 200, {
      data: {
        s0: row(parsed.variables.id0!),
        s1: null,
        s2: row(parsed.variables.id2!),
      },
      errors: [{ message: "resolver failed", path: ["s1"] }],
    });
  });
  try {
    process.env.STASHDB_BASE_URL = fixture.origin;
    const settled = await Promise.allSettled(
      ids.map((id) =>
        getCatalogDetail({ provider: "stashdb", kind: "studio", id }),
      ),
    );
    assert.equal(fixture.log.length, 1, "one request for three studios");
    assert.deepEqual(JSON.parse(fixture.log[0]!.body).variables, {
      id0: ids[0],
      id1: ids[1],
      id2: ids[2],
    });
    const [first, second, third] = settled;
    assert.equal(first?.status, "fulfilled");
    assert.equal(third?.status, "fulfilled");
    if (first?.status === "fulfilled" && third?.status === "fulfilled") {
      assert.equal(first.value?.reference.id, ids[0]);
      assert.equal(third.value?.reference.id, ids[2]);
    }
    // Alias s1's GraphQL error fails only item 1, with the code a single
    // query's error gives.
    assert.equal(second?.status, "rejected");
    if (second?.status === "rejected") {
      assert.ok(second.reason instanceof AppError);
      assert.equal(second.reason.code, "upstream_bad_response");
      assert.match(second.reason.message, /resolver failed/);
    }
    // The alias answer filled the single query's cache entry.
    const again = await getCatalogDetail({
      provider: "stashdb",
      kind: "studio",
      id: ids[0]!,
    });
    assert.equal(again?.reference.id, ids[0]);
    assert.equal(fixture.log.length, 1, "a later single read is a cache hit");
  } finally {
    await fixture.close();
    restore();
  }
});

// --- StashDB performer detail biography mapping ---

test("stashdb performer detail maps the biography facts the provider published", async () => {
  const restore = setEnv({ STASHDB_API_KEY: STASH_TOKEN });
  const fixture = await startFixture((_req, res, body) => {
    const parsed = JSON.parse(body) as {
      query: string;
      variables: { id?: string };
    };
    assert.ok(parsed.query.includes("findPerformer"));
    if (parsed.variables.id === STASH_PERFORMER_ID) {
      sendJson(res, 200, {
        data: {
          findPerformer: {
            id: STASH_PERFORMER_ID,
            name: "Rossa",
            deleted: false,
            aliases: ["Rossa A"],
            urls: [],
            images: [],
            gender: "FEMALE",
            birthdate: { date: "1990-03-01", accuracy: "MONTH" },
            ethnicity: "ASIAN",
            country: "Japan",
            eye_color: "BROWN",
            hair_color: "BLACK",
            height: 158,
            cup_size: "DD",
            band_size: 34,
            waist_size: 24,
            hip_size: 36,
            breast_type: "FAKE",
            career_start_year: 2012,
            career_end_year: null,
            tattoos: [{ location: "Left wrist", description: "Script" }],
            piercings: [{ location: "Navel", description: null }],
          },
        },
      });
      return;
    }
    // Absurd numbers, inches outside stash-box's own bounds, wrong-typed
    // numbers, unknown date accuracy: all dropped; nothing else published
    // -> no person block at all.
    sendJson(res, 200, {
      data: {
        findPerformer: {
          id: CANON_PERFORMER_ID,
          name: "Bare",
          deleted: false,
          aliases: [],
          urls: [],
          images: [],
          gender: "NA",
          birthdate: { date: "1990-03-01" },
          height: 99_999,
          band_size: 100,
          waist_size: 61,
          hip_size: 120,
          cup_size: 7,
          career_start_year: 5,
          tattoos: [],
        },
      },
    });
  });
  try {
    process.env.STASHDB_BASE_URL = fixture.origin;
    const detail = await getCatalogDetail({
      provider: "stashdb",
      kind: "performer",
      id: STASH_PERFORMER_ID,
    });
    assert.ok(detail !== null);
    // Enums humanised, accuracy honoured, career end absent -> omitted.
    assert.deepEqual(detail.person, {
      gender: "Female",
      birthDate: "1990-03-01",
      birthDateAccuracy: "month",
      country: "Japan",
      ethnicity: "Asian",
      eyeColor: "Brown",
      hairColor: "Black",
      heightCm: 158,
      cupSize: "DD",
      bandSize: 34,
      waistIn: 24,
      hipIn: 36,
      breastType: "Fake",
      careerStartYear: 2012,
      tattoos: ["Left wrist: Script"],
      piercings: ["Navel"],
    });
    const bare = await getCatalogDetail({
      provider: "stashdb",
      kind: "performer",
      id: CANON_PERFORMER_ID,
    });
    assert.ok(bare !== null);
    assert.equal(bare.title, "Bare");
    assert.equal(bare.person, undefined);
  } finally {
    await fixture.close();
    restore();
  }
});

// --- fake total suppression + real pagination continuation ---

test("tpdb unfiltered totals are suppressed; filtered totals and continuation are real", async () => {
  const restore = setEnv({ TPDB_API_TOKEN: TPDB_TOKEN });
  const fixture = await startFixture((req, res) => {
    const params = queryOf(req.url ?? "");
    const page = Number(params.get("page") ?? "1");
    if ((req.url ?? "").startsWith("/movies")) {
      // Fake-cap listing: total 10000 with a next link.
      sendJson(res, 200, {
        data: [
          {
            id: MOVIE_ID,
            title: `Movie page ${page}`,
            posters: {},
            background: {},
            performers: [],
            tags: [],
            scenes: [],
            movies: [],
          },
        ],
        links: { next: `${fixture.origin}/movies?per_page=1&page=${page + 1}` },
        meta: {
          current_page: page,
          per_page: 1,
          total: 10000,
          last_page: 10000,
        },
      });
      return;
    }
    // Filtered performer search: genuinely real total.
    sendJson(res, 200, {
      data: [
        {
          id: CANON_PERFORMER_ID,
          name: "Anna",
          extras: { links: {} },
          aliases: [],
        },
      ],
      links: { next: null },
      meta: { current_page: 1, per_page: 5, total: 1040, last_page: 208 },
    });
  });
  try {
    process.env.TPDB_BASE_URL = fixture.origin;
    const unfiltered = await searchCatalog({
      provider: "tpdb",
      kind: "movie",
      perPage: 1,
    });
    assert.equal(unfiltered.totalCountKnown, false);
    assert.equal(unfiltered.total, undefined); // fake 10000 cap never surfaced
    assert.equal(unfiltered.hasMore, true);
    assert.equal(unfiltered.items.length, 1);

    const filtered = await searchCatalog({
      provider: "tpdb",
      kind: "performer",
      query: "anna",
      perPage: 5,
    });
    assert.equal(filtered.totalCountKnown, true);
    assert.equal(filtered.total, 1040);
    assert.equal(filtered.hasMore, false); // next link null
    assert.equal(filtered.items.length, 1);
    assert.deepEqual(filtered.items[0]?.reference, {
      provider: "tpdb",
      kind: "performer",
      id: CANON_PERFORMER_ID,
    });
  } finally {
    await fixture.close();
    restore();
  }
});

test("tpdb year: accepted band travels natively; out-of-band year is refused, never dropped", async () => {
  const restore = setEnv({ TPDB_API_TOKEN: TPDB_TOKEN });
  const fixture = await startFixture((req, res) => {
    sendJson(res, 200, {
      data: [
        {
          id: MOVIE_ID,
          title: `Movie for ${queryOf(req.url ?? "").get("year") ?? "no-year"}`,
          posters: {},
          background: {},
          performers: [],
          tags: [],
          scenes: [],
          movies: [],
        },
      ],
      links: { next: null },
      meta: { current_page: 1, per_page: 1, total: 1 },
    });
  });
  try {
    process.env.TPDB_BASE_URL = fixture.origin;
    const page = await searchCatalog({
      provider: "tpdb",
      kind: "movie",
      year: 1900,
    });
    // The accepted boundary year reached the provider as a native filter:
    // an accepted year can never silently return unfiltered results.
    assert.deepEqual(queryParams(fixture, 0).get("year"), "1900");
    assert.equal(page.items[0]?.title, "Movie for 1900");

    await assert.rejects(
      searchCatalog({ provider: "tpdb", kind: "movie", year: 1895 }),
      (err: unknown) => {
        assertProviderError(err, 400, "invalid_search");
        return true;
      },
    );
    // The refusal happened before any upstream call: no unfiltered page.
    assert.equal(fixture.log.length, 1);
  } finally {
    await fixture.close();
    restore();
  }
});

test("tpdb pagination continuation follows pages until the provider stops offering next", async () => {
  const restore = setEnv({ TPDB_API_TOKEN: TPDB_TOKEN });
  const fixture = await startFixture((req, res) => {
    const params = queryOf(req.url ?? "");
    const page = Number(params.get("page") ?? "1");
    const next =
      page < 2 ? `${fixture.origin}/movies?page=${page + 1}&per_page=1` : null;
    sendJson(res, 200, {
      data:
        page <= 2
          ? [
              {
                id: page === 1 ? SCENE_ID : MOVIE_ID,
                title: `Scene ${page}`,
                posters: {},
                background: {},
                performers: [],
                tags: [],
                scenes: [],
                movies: [],
              },
            ]
          : [],
      links: { next },
      meta: { current_page: page, per_page: 1, total: 10000 },
    });
  });
  try {
    process.env.TPDB_BASE_URL = fixture.origin;
    const page1 = await searchCatalog({
      provider: "tpdb",
      kind: "movie",
      perPage: 1,
    });
    assert.equal(page1.page, 1);
    assert.equal(page1.hasMore, true);
    assert.equal(page1.items[0]?.reference.id, SCENE_ID);

    const page2 = await searchCatalog({
      provider: "tpdb",
      kind: "movie",
      page: 2,
      perPage: 1,
    });
    assert.equal(page2.page, 2);
    assert.equal(page2.hasMore, false); // no next link on the last page
    assert.equal(page2.items[0]?.reference.id, MOVIE_ID);
    assert.equal(queryParams(fixture, 1).get("page"), "2");
  } finally {
    await fixture.close();
    restore();
  }
});

test("tpdb paging continues when a whole page fails the row mapper", async () => {
  const restore = setEnv({ TPDB_API_TOKEN: TPDB_TOKEN });
  const fixture = await startFixture((req, res) => {
    const params = queryOf(req.url ?? "");
    const page = Number(params.get("page") ?? "1");
    sendJson(res, 200, {
      data:
        page === 1
          ? [{ id: "not-a-uuid", title: "Unmappable row" }]
          : [
              {
                id: MOVIE_ID,
                title: "Movie on page 2",
                posters: {},
                background: {},
                performers: [],
                tags: [],
                scenes: [],
                movies: [],
              },
            ],
      links: {
        next: page === 1 ? `${fixture.origin}/movies?page=2&per_page=1` : null,
      },
      meta: { current_page: page, per_page: 1, total: 2, last_page: 2 },
    });
  });
  try {
    process.env.TPDB_BASE_URL = fixture.origin;
    const page1 = await searchCatalog({
      provider: "tpdb",
      kind: "movie",
      perPage: 1,
    });
    assert.equal(page1.items.length, 0);
    // Raw rows + a provider next link: an empty mapped list must not end
    // browse, later pages can hold valid rows.
    assert.equal(page1.hasMore, true);

    const page2 = await searchCatalog({
      provider: "tpdb",
      kind: "movie",
      page: 2,
      perPage: 1,
    });
    assert.equal(page2.items.length, 1);
    assert.equal(page2.items[0]?.reference.id, MOVIE_ID);
  } finally {
    await fixture.close();
    restore();
  }
});

test("tpdb merge walk caps at five extra pages and reports the truncation", async () => {
  // Six pages whose every row is merged away: the walk consumes windows
  // 2-6, breaks on its cap with upstream continuation still attested, and
  // must say so — the grid may not claim "Nothing here yet." while visible
  // titles sit past the cap (the library grid's truncation pattern).
  const owner = "9a8b7c6d-5e4f-4a3b-2c1d-0e9f8a7b6c5d";
  const merged = "2b6f4c8e-1a3d-4e5f-9a0b-7c8d9e0f1a2b";
  const primary = "1a2b3c4d-5e6f-4a1b-8c9d-0e1f2a3b4c5d";
  importAccounts([
    {
      id: owner,
      name: "walk-owner",
      isDisabled: false,
      enableRemoteAccess: false,
      enableMediaPlayback: false,
      isAdministrator: false,
    },
  ]);
  recordMovieMerge(merged, primary, owner);
  const restore = setEnv({ TPDB_API_TOKEN: TPDB_TOKEN });
  const mergedRow = (page: number) => ({
    id: merged,
    title: `Merged away page ${page}`,
    posters: {},
    background: {},
    performers: [],
    tags: [],
    scenes: [],
    movies: [],
  });
  const fixture = await startFixture((req, res) => {
    const params = queryOf(req.url ?? "");
    const page = Number(params.get("page") ?? "1");
    assert.equal((req.url ?? "").split("?")[0], "/movies");
    sendJson(res, 200, {
      data: [mergedRow(page)],
      links: { next: `${fixture.origin}/movies?page=${page + 1}&per_page=1` },
      meta: { current_page: page, per_page: 1, total: 12, last_page: 12 },
    });
  });
  try {
    process.env.TPDB_BASE_URL = fixture.origin;
    const page1 = await searchCatalog({
      provider: "tpdb",
      kind: "movie",
      perPage: 1,
    });
    assert.equal(page1.items.length, 0);
    assert.equal(page1.hasMore, true); // upstream attests more pages
    assert.equal(page1.page, 6); // the walk consumed windows 2-6
    assert.equal(page1.mergeWalkCapped, true);
    assert.equal(fixture.log.length, 6); // five walked fetches, no more
  } finally {
    await fixture.close();
    restore();
  }
});

test("tpdb merge walk finds the visible rows on pages five and six", async () => {
  // Pages 1-4 hold only merged-away rows; pages 5 and 6 hold visible ones.
  // The walk stops at the first visible row and the served cursor hands
  // page 6 to the next request, so the grid accumulates both rows.
  const owner = "8c7b6a5d-4e3f-4c2b-9a8f-7e6d5c4b3a2f";
  const merged = "5d4c3b2a-1f0e-4d9c-8b7a-6f5e4d3c2b1a";
  const primary = "0f1e2d3c-4b5a-49e8-8d7c-6b5a4f3e2d1c";
  importAccounts([
    {
      id: owner,
      name: "walk-owner-2",
      isDisabled: false,
      enableRemoteAccess: false,
      enableMediaPlayback: false,
      isAdministrator: false,
    },
  ]);
  recordMovieMerge(merged, primary, owner);
  const restore = setEnv({ TPDB_API_TOKEN: TPDB_TOKEN });
  const fixture = await startFixture((req, res) => {
    const params = queryOf(req.url ?? "");
    const page = Number(params.get("page") ?? "1");
    const row =
      page <= 4
        ? {
            id: merged,
            title: `Merged away page ${page}`,
            posters: {},
            background: {},
            performers: [],
            tags: [],
            scenes: [],
            movies: [],
          }
        : {
            id: page === 5 ? MOVIE_ID : MOVIE_ID_2,
            title: `Visible on page ${page}`,
            posters: {},
            background: {},
            performers: [],
            tags: [],
            scenes: [],
            movies: [],
          };
    sendJson(res, 200, {
      data: [row],
      links: {
        next:
          page < 6
            ? `${fixture.origin}/movies?page=${page + 1}&per_page=1`
            : null,
      },
      meta: { current_page: page, per_page: 1, total: 6, last_page: 6 },
    });
  });
  try {
    process.env.TPDB_BASE_URL = fixture.origin;
    const page1 = await searchCatalog({
      provider: "tpdb",
      kind: "movie",
      perPage: 1,
    });
    assert.deepEqual(
      page1.items.map((d) => d.reference.id),
      [MOVIE_ID],
    );
    assert.equal(page1.page, 5); // the walk's served cursor
    assert.equal(page1.hasMore, true); // page 6 exists
    assert.equal(page1.mergeWalkCapped, undefined); // the walk was not capped
    const page6 = await searchCatalog({
      provider: "tpdb",
      kind: "movie",
      page: 6,
      perPage: 1,
    });
    assert.deepEqual(
      page6.items.map((d) => d.reference.id),
      [MOVIE_ID_2],
    );
    assert.equal(page6.hasMore, false);
    assert.equal(page6.mergeWalkCapped, undefined);
  } finally {
    await fixture.close();
    restore();
  }
});

test("tpdb merge walk reports the cap only while upstream continues", async () => {
  // Six merged-away pages and then a true end (no next link on the last):
  // nothing is proven to exist past the cap, so the flag must stay unset —
  // the empty page is an attested end over removed rows, not a truncation.
  const owner = "7d6e5f4a-3b2c-4d1e-af09-8e7d6c5b4a3f";
  const merged = "4a3b2c1d-0e9f-4b8a-9c7d-6e5f4a3b2c1d";
  const primary = "3c2b1a0f-9e8d-4c7b-ab6e-5d4c3b2a1f0e";
  importAccounts([
    {
      id: owner,
      name: "walk-owner-3",
      isDisabled: false,
      enableRemoteAccess: false,
      enableMediaPlayback: false,
      isAdministrator: false,
    },
  ]);
  recordMovieMerge(merged, primary, owner);
  const restore = setEnv({ TPDB_API_TOKEN: TPDB_TOKEN });
  const fixture = await startFixture((req, res) => {
    const params = queryOf(req.url ?? "");
    const page = Number(params.get("page") ?? "1");
    sendJson(res, 200, {
      data: [
        {
          id: merged,
          title: `Merged away page ${page}`,
          posters: {},
          background: {},
          performers: [],
          tags: [],
          scenes: [],
          movies: [],
        },
      ],
      links: {
        next:
          page < 6
            ? `${fixture.origin}/movies?page=${page + 1}&per_page=1`
            : null,
      },
      meta: { current_page: page, per_page: 1, total: 6, last_page: 6 },
    });
  });
  try {
    process.env.TPDB_BASE_URL = fixture.origin;
    const page1 = await searchCatalog({
      provider: "tpdb",
      kind: "movie",
      perPage: 1,
    });
    assert.equal(page1.items.length, 0);
    assert.equal(page1.page, 6); // the walk still consumed windows 2-6
    assert.equal(page1.hasMore, false); // upstream attested its end
    assert.equal(page1.mergeWalkCapped, undefined);
    assert.equal(fixture.log.length, 6);
  } finally {
    await fixture.close();
    restore();
  }
});

test("stashdb paging continues when a whole page fails the row mapper", async () => {
  const restore = setEnv({ STASHDB_API_KEY: STASH_TOKEN });
  let calls = 0;
  const fixture = await startFixture((_req, res) => {
    calls += 1;
    sendJson(res, 200, {
      data: {
        queryScenes:
          calls === 1
            ? {
                count: 2,
                scenes: [{ id: "not-a-uuid", title: "Unmappable row" }],
              }
            : {
                count: 2,
                scenes: [
                  {
                    id: STASH_SCENE_ID,
                    title: "Scene on page 2",
                    tags: [],
                    performers: [],
                    urls: [],
                  },
                ],
              },
      },
    });
  });
  try {
    process.env.STASHDB_BASE_URL = fixture.origin;
    const page1 = await searchCatalog({
      provider: "stashdb",
      kind: "scene",
      perPage: 1,
    });
    assert.equal(page1.items.length, 0);
    // The count is real and attests a second page: an unmappable page must
    // not end browse.
    assert.equal(page1.hasMore, true);

    const page2 = await searchCatalog({
      provider: "stashdb",
      kind: "scene",
      page: 2,
      perPage: 1,
    });
    assert.equal(page2.items.length, 1);
    assert.equal(page2.items[0]?.reference.id, STASH_SCENE_ID);
  } finally {
    await fixture.close();
    restore();
  }
});

// --- search row hygiene: dedupe by id (never title), drop unusable rows ---

test("search deduplicates by provider id, keeps duplicate titles, drops malformed rows", async () => {
  const restore = setEnv({ TPDB_API_TOKEN: TPDB_TOKEN });
  const fixture = await startFixture((_req, res) => {
    sendJson(res, 200, {
      data: [
        { id: "not-a-uuid", title: "Broken Id" }, // dropped: non-UUID id
        { id: MOVIE_ID, title: "Same Title" }, // kept
        { id: MOVIE_ID, title: "Same Title" }, // dropped: duplicate id
        { id: MOVIE_ID_2, title: "Same Title" }, // kept: same title, different id
        { title: "No Id" }, // dropped
      ],
      links: { next: null },
      meta: { total: 10000 },
    });
  });
  try {
    process.env.TPDB_BASE_URL = fixture.origin;
    const page = await searchCatalog({ provider: "tpdb", kind: "movie" });
    assert.deepEqual(
      page.items.map((i) => i.reference.id),
      [MOVIE_ID, MOVIE_ID_2],
    );
    assert.equal(page.items[0]?.title, "Same Title");
    assert.equal(page.items[1]?.title, "Same Title");
  } finally {
    await fixture.close();
    restore();
  }
});

// --- metadata read cache ---

test("requestJson caches metadata reads and serves stale on upstream failure", async () => {
  let fail = false;
  let hits = 0;
  const TOKEN = "u".repeat(32);
  const fixture = await startFixture((req, res) => {
    const path = (req.url ?? "").split("?")[0];
    if (fail) return sendJson(res, 503, { down: true });
    if (path === "/d") {
      hits += 1;
      return sendJson(res, 200, { n: hits });
    }
    sendJson(res, 200, { ok: true });
  });
  try {
    const count = (p: string) =>
      fixture.log.filter((r) => r.url.split("?")[0] === p).length;
    // TTL 0 forces a refresh on every call; stale-on-error must still win.
    const refresh = {
      service: "tpdb" as const,
      cacheTtlMs: 0,
    };
    const first = await requestJson<{ n: number }>(
      fixture.origin,
      "/d",
      TOKEN,
      refresh,
    );
    assert.equal(first.n, 1);
    fail = true;
    const stale = await requestJson<{ n: number }>(
      fixture.origin,
      "/d",
      TOKEN,
      refresh,
    );
    assert.equal(stale.n, 1);
    assert.equal(count("/d"), 2);
    // Without a cached payload the same outage still surfaces honestly.
    await assert.rejects(
      requestJson(fixture.origin, "/fresh", TOKEN, refresh),
      (err: unknown) =>
        err instanceof AppError &&
        err.status === 502 &&
        err.code === "upstream_unavailable",
    );
    fail = false;
    // Fresh-TTL hits: both reads are served from the phase-1 entry, zero
    // new upstream calls.
    const cached = { service: "tpdb" as const, cacheTtlMs: 60_000 };
    await requestJson(fixture.origin, "/d", TOKEN, cached);
    const again = await requestJson<{ n: number }>(
      fixture.origin,
      "/d",
      TOKEN,
      cached,
    );
    assert.equal(again.n, 1);
    assert.equal(count("/d"), 2);
    // Jellyfin reads are never cached.
    await requestJson(fixture.origin, "/j", TOKEN);
    await requestJson(fixture.origin, "/j", TOKEN);
    assert.equal(count("/j"), 2);
    // Concurrent identical cold reads share one upstream request; uncached
    // Jellyfin reads never coalesce.
    const [c1, c2] = await Promise.all([
      requestJson<{ ok: boolean }>(fixture.origin, "/c", TOKEN, cached),
      requestJson<{ ok: boolean }>(fixture.origin, "/c", TOKEN, cached),
    ]);
    assert.deepEqual([c1.ok, c2.ok], [true, true]);
    assert.equal(count("/c"), 1);
    await Promise.all([
      requestJson(fixture.origin, "/jc", TOKEN),
      requestJson(fixture.origin, "/jc", TOKEN),
    ]);
    assert.equal(count("/jc"), 2);
    // StashDB GraphQL reads cache; mutations never do.
    await requestJson(fixture.origin, "/graphql", TOKEN, {
      service: "stashdb",
      method: "POST",
      body: { query: "query { version }" },
      cacheTtlMs: 60_000,
    });
    await requestJson(fixture.origin, "/graphql", TOKEN, {
      service: "stashdb",
      method: "POST",
      body: { query: "query { version }" },
      cacheTtlMs: 60_000,
    });
    assert.equal(count("/graphql"), 1);
    await requestJson(fixture.origin, "/graphql", TOKEN, {
      service: "stashdb",
      method: "POST",
      body: { query: "mutation { x }" },
      cacheTtlMs: 60_000,
    });
    await requestJson(fixture.origin, "/graphql", TOKEN, {
      service: "stashdb",
      method: "POST",
      body: { query: "mutation { x }" },
      cacheTtlMs: 60_000,
    });
    assert.equal(count("/graphql"), 3);
  } finally {
    await fixture.close();
  }
});

test("metadata cache holds at most its byte budget of payloads and evicts the oldest first", async () => {
  // Each payload sits just under http.ts's 2 MiB JSON limit; 500 of them
  // fit the entry cap, so only a byte budget keeps the total bounded.
  const pad = "x".repeat(1_900_000);
  const fixture = await startFixture((req, res) => {
    sendJson(res, 200, { path: req.url, pad });
  });
  const TOKEN = "m".repeat(32);
  const read = (n: number) =>
    requestJson<{ path: string }>(fixture.origin, `/big/${n}`, TOKEN, {
      service: "tpdb",
      cacheTtlMs: 60_000,
    });
  const upstream = (n: number) =>
    fixture.log.filter((r) => r.url === `/big/${n}`).length;
  try {
    const reads = 60;
    for (let n = 0; n < reads; n++) await read(n);
    const state = metaCacheStateForTest();
    assert.ok(
      state.bytes <= state.budget,
      `${state.bytes} cached bytes exceed the ${state.budget} budget`,
    );
    assert.ok(state.entries < reads, "the budget must evict, not the cap");
    // The newest read stays cached; the oldest was evicted and refetches.
    await read(reads - 1);
    assert.equal(upstream(reads - 1), 1);
    await read(0);
    assert.equal(upstream(0), 2);
    assert.ok(metaCacheStateForTest().bytes <= state.budget);
  } finally {
    await fixture.close();
  }
});

test("cache key is per credential: token B never receives token A's cached payload", async () => {
  let hits = 0;
  const TOKEN_A = "a".repeat(32);
  const TOKEN_B = "b".repeat(32);
  const fixture = await startFixture((_req, res) => {
    hits += 1;
    sendJson(res, 200, { n: hits });
  });
  try {
    const cached = { service: "tpdb" as const, cacheTtlMs: 60_000 };
    const first = await requestJson<{ n: number }>(
      fixture.origin,
      "/d",
      TOKEN_A,
      cached,
    );
    assert.equal(first.n, 1);
    // Same token again: a cache hit, zero new upstream calls.
    const replay = await requestJson<{ n: number }>(
      fixture.origin,
      "/d",
      TOKEN_A,
      cached,
    );
    assert.equal(replay.n, 1);
    assert.equal(hits, 1);
    // Rotated credential, same origin+path: the fresh upstream payload, never
    // the previous credential's cached one (no restart, TTL notwithstanding).
    const rotated = await requestJson<{ n: number }>(
      fixture.origin,
      "/d",
      TOKEN_B,
      cached,
    );
    assert.equal(rotated.n, 2);
    assert.notEqual(rotated.n, first.n);
    assert.equal(hits, 2);
  } finally {
    await fixture.close();
  }
});

for (const concurrent of [false, true]) {
  test(`former FNV collision isolates metadata ${concurrent ? "in flight" : "in the fresh cache"}`, async () => {
    // Inert fixture strings share the former FNV-1a value 0xe6c55f8f.
    const tokenA = "inert-fnv-26178762fb618e63";
    const tokenB = "inert-fnv-ddb77f0727a02816";
    let hits = 0;
    const fixture = await startFixture((req, res) => {
      hits += 1;
      sendJson(res, 200, {
        owner: req.headers.authorization === `Bearer ${tokenA}` ? "A" : "B",
      });
    });
    try {
      const read = (token: string) =>
        requestJson<{ owner: string }>(fixture.origin, "/collision", token, {
          service: "tpdb",
        });
      const first = read(tokenA);
      const results = concurrent
        ? await Promise.all([first, read(tokenB)])
        : [await first, await read(tokenB)];
      assert.deepEqual(results, [{ owner: "A" }, { owner: "B" }]);
      assert.equal(hits, 2);
      assert.deepEqual(await read(tokenA), { owner: "A" });
      assert.deepEqual(await read(tokenB), { owner: "B" });
      assert.equal(hits, 2);
    } finally {
      await fixture.close();
    }
  });
}

// --- not found vs outage ---

test("tpdb 404 is authoritative absence; 401/500/network failures are distinct outages", async () => {
  const restore = setEnv({ TPDB_API_TOKEN: TPDB_TOKEN });
  const fixture = await startFixture((req, res) => {
    if (req.url === `/movies/${MOVIE_ID}`) {
      sendJson(res, 200, { data: tpdbMovieRow() });
      return;
    }
    if (req.url === `/movies/${MISSING_ID}`) {
      sendJson(res, 404, { message: "scene not found" });
      return;
    }
    if (req.url === `/scenes/${SCENE_ID}`) {
      sendJson(res, 401, {});
      return;
    }
    sendJson(res, 500, {});
  });
  // Deterministically unreachable: the server keeps the port bound for the
  // whole test (no parallel fixture can steal it) and destroys every socket,
  // so the client always sees a connection failure. The old close-then-reuse
  // raced under load: another fixture bound the freed port and answered 500.
  const dead = await startFixture((_req, res) => {
    res.socket?.destroy();
  });
  try {
    process.env.TPDB_BASE_URL = fixture.origin;
    assert.equal(
      (await getCatalogDetail({
        provider: "tpdb",
        kind: "movie",
        id: MOVIE_ID,
      })) !== null,
      true,
    );
    assert.equal(
      await getCatalogDetail({
        provider: "tpdb",
        kind: "movie",
        id: MISSING_ID,
      }),
      null,
    );
    await assert.rejects(
      getCatalogDetail({ provider: "tpdb", kind: "scene", id: SCENE_ID }),
      (err: unknown) => {
        assertProviderError(err, 401, "upstream_auth", 401);
        return true;
      },
    );
    await assert.rejects(
      getCatalogDetail({ provider: "tpdb", kind: "scene", id: MOVIE_ID_2 }),
      (err: unknown) => {
        assertProviderError(err, 502, "upstream_unavailable", 500);
        return true;
      },
    );
    process.env.TPDB_BASE_URL = dead.origin;
    await assert.rejects(
      getCatalogDetail({ provider: "tpdb", kind: "movie", id: MOVIE_ID }),
      (err: unknown) => {
        assertProviderError(err, 502, "upstream_unavailable");
        return true;
      },
    );
    assertNoHandlerErrors(fixture);
  } finally {
    await fixture.close();
    await dead.close();
    restore();
  }
});

test("stashdb data-null is authoritative absence; schema failure is an outage", async () => {
  const restore = setEnv({ STASHDB_API_KEY: STASH_TOKEN });
  const fixture = await startFixture((_req, res, body) => {
    const parsed = JSON.parse(body) as { query: string };
    if (parsed.query.includes("findScene")) {
      sendJson(res, 200, { data: { findScene: null } });
      return;
    }
    if (parsed.query.includes("findPerformer")) {
      sendJson(res, 200, {
        data: {
          findPerformer: {
            id: CANON_PERFORMER_ID,
            name: "Anna",
            deleted: false,
            aliases: [],
            urls: [],
            images: [],
          },
        },
      });
      return;
    }
    sendJson(res, 422, {
      errors: [{ message: "Cannot query field." }],
      data: null,
    });
  });
  try {
    process.env.STASHDB_BASE_URL = fixture.origin;
    assert.equal(
      await getCatalogDetail({
        provider: "stashdb",
        kind: "scene",
        id: STASH_SCENE_ID,
      }),
      null,
    );
    const performer = await getCatalogDetail({
      provider: "stashdb",
      kind: "performer",
      id: CANON_PERFORMER_ID,
    });
    assert.equal(performer?.title, "Anna");
    // The row publishes no biography fields, so no person block is emitted.
    assert.equal(performer?.person, undefined);
    await assert.rejects(
      searchCatalog({ provider: "stashdb", kind: "scene" }),
      (err: unknown) => {
        assertProviderError(err, 502, "upstream_unavailable", 422);
        return true;
      },
    );
  } finally {
    await fixture.close();
    restore();
  }
});

// --- graphql failures are outages, and error bodies are never cached ---

test("stashdb graphql resolver failures read as outages, not absence", async () => {
  const restore = setEnv({ STASHDB_API_KEY: STASH_TOKEN });
  const fixture = await startFixture((_req, res, body) => {
    const parsed = JSON.parse(body) as { query: string };
    if (parsed.query.includes("findScene")) {
      // gqlgen answers a failed resolver with HTTP 200 and partial data.
      sendJson(res, 200, {
        data: { findScene: null },
        errors: [{ message: "boom" }],
      });
      return;
    }
    if (parsed.query.includes("findPerformer")) {
      // Errors beside a populated dataKey are failures elsewhere in the
      // document; the requested record resolved, so the payload is used.
      sendJson(res, 200, {
        data: {
          findPerformer: {
            id: CANON_PERFORMER_ID,
            name: "Anna",
            deleted: false,
            aliases: [],
            urls: [],
            images: [],
          },
        },
        errors: [{ message: "unrelated resolver failed" }],
      });
      return;
    }
    sendJson(res, 200, { data: null, errors: [{ message: "boom" }] });
  });
  try {
    process.env.STASHDB_BASE_URL = fixture.origin;
    await assert.rejects(
      getCatalogDetail({
        provider: "stashdb",
        kind: "scene",
        id: STASH_SCENE_ID,
      }),
      (err: unknown) => {
        assertProviderError(err, 502, "upstream_bad_response");
        assert.match((err as AppError).message, /boom/);
        return true;
      },
    );
    const performer = await getCatalogDetail({
      provider: "stashdb",
      kind: "performer",
      id: CANON_PERFORMER_ID,
    });
    assert.equal(performer?.title, "Anna");
    // A whole-body data:null with errors is a named outage, not a 404.
    await assert.rejects(
      getCatalogDetail({
        provider: "stashdb",
        kind: "studio",
        id: STASH_STUDIO_ID,
      }),
      (err: unknown) => {
        assertProviderError(err, 502, "upstream_bad_response");
        return true;
      },
    );
  } finally {
    await fixture.close();
    restore();
  }
});

// Provider error text is lower-trust upstream content: the client-facing
// message is flattened and capped at construction, never echoed verbatim.
test("stashdb graphql error text is bounded and control-character free on the wire", async () => {
  const restore = setEnv({ STASHDB_API_KEY: STASH_TOKEN });
  const hostile = "boom\n\t explained: " + "x".repeat(5000);
  const fixture = await startFixture((_req, res, body) => {
    const parsed = JSON.parse(body) as { query: string };
    if (parsed.query.includes("findScene")) {
      sendJson(res, 200, { data: null, errors: [{ message: hostile }] });
      return;
    }
    sendJson(res, 200, { data: {} });
  });
  try {
    process.env.STASHDB_BASE_URL = fixture.origin;
    await assert.rejects(
      getCatalogDetail({
        provider: "stashdb",
        kind: "scene",
        id: STASH_SCENE_ID,
      }),
      (err: unknown) => {
        assertProviderError(err, 502, "upstream_bad_response");
        const message = (err as AppError).message;
        assert.match(message, /boom/);
        assert.ok(
          !/[\u0000-\u001f\u007f]/.test(message),
          `control character reached the wire: ${JSON.stringify(message)}`,
        );
        assert.ok(
          message.length <= 250,
          `wire message unbounded, got ${message.length} chars`,
        );
        return true;
      },
    );
  } finally {
    await fixture.close();
    restore();
  }
});

test("graphql error bodies are never cached; stale fallback keeps the last good payload", async () => {
  const restore = setEnv({ STASHDB_API_KEY: STASH_TOKEN });
  let mode: "errors" | "data-null" | "no-data" | "good" | "outage" = "errors";
  const fixture = await startFixture((_req, res, body) => {
    const parsed = JSON.parse(body) as { query: string };
    if (!parsed.query.includes("findScene")) {
      sendJson(res, 200, { data: {} });
      return;
    }
    if (mode === "errors") {
      // gqlgen answers a failed resolver with HTTP 200 and partial data.
      sendJson(res, 200, {
        data: { findScene: null },
        errors: [{ message: "boom" }],
      });
    } else if (mode === "data-null") {
      // A failed non-null root field (queryScenes/queryTags are non-null
      // types) zeroes the whole data object instead of the one key.
      sendJson(res, 200, { data: null, errors: [{ message: "boom" }] });
    } else if (mode === "no-data") {
      // A request-level failure omits data entirely.
      sendJson(res, 200, { errors: [{ message: "boom" }] });
    } else if (mode === "good") {
      sendJson(res, 200, {
        data: {
          findScene: {
            id: STASH_SCENE_ID,
            title: "Good Scene",
            images: [],
            urls: [],
            tags: [],
            performers: [],
          },
        },
      });
    } else {
      sendJson(res, 503, { down: true });
    }
  });
  const detail = () =>
    getCatalogDetail({
      provider: "stashdb",
      kind: "scene",
      id: STASH_SCENE_ID,
    });
  try {
    process.env.STASHDB_BASE_URL = fixture.origin;
    // Every error shape is named as an outage, and a repeat read within the
    // TTL re-requests instead of replaying the cached error.
    await assert.rejects(detail(), (err: unknown) => {
      assertProviderError(err, 502, "upstream_bad_response");
      assert.match((err as AppError).message, /boom/);
      return true;
    });
    // Whole-body data:null carries the first GraphQL error message too.
    mode = "data-null";
    await assert.rejects(detail(), (err: unknown) => {
      assertProviderError(err, 502, "upstream_bad_response");
      assert.match((err as AppError).message, /boom/);
      return true;
    });
    // So does a body with no data object at all.
    mode = "no-data";
    await assert.rejects(detail(), (err: unknown) => {
      assertProviderError(err, 502, "upstream_bad_response");
      return true;
    });
    assert.equal(fixture.log.length, 3);
    // The mocked clock starts at epoch 0, so it must be running before the
    // good read stamps the cache entry's timestamp.
    mock.timers.enable({ apis: ["Date"] });
    mock.timers.tick(1_000_000_000);
    mode = "good";
    const good = await detail();
    assert.equal(good?.reference.id, STASH_SCENE_ID);
    assert.equal(fixture.log.length, 4);
    // Fresh within the TTL: no new upstream call.
    assert.equal((await detail())?.reference.id, STASH_SCENE_ID);
    assert.equal(fixture.log.length, 4);
    // Past the 10-minute TTL the outage serves the last good payload stale —
    // the error body never replaced it.
    mode = "outage";
    mock.timers.tick(10 * 60_000 + 1);
    const stale = await detail();
    assert.equal(stale?.reference.id, STASH_SCENE_ID);
    assert.equal(fixture.log.length, 5);
  } finally {
    mock.timers.reset();
    await fixture.close();
    restore();
  }
});

// --- malformed / oversized payload rejection ---

test("malformed and oversized upstream payloads are rejected, not normalized into fakes", async () => {
  const restore = setEnv({ TPDB_API_TOKEN: TPDB_TOKEN });
  const fixture = await startFixture((req, res) => {
    if (req.url === `/movies/${MOVIE_ID}`) {
      sendJson(res, 200, { data: { id: MOVIE_ID, title: null } }); // missing title
      return;
    }
    if (req.url === `/scenes/${SCENE_ID}`) {
      sendJson(res, 200, { data: { id: MOVIE_ID, title: "Wrong Id Row" } }); // id mismatch row -> unusable
      return;
    }
    if ((req.url ?? "").startsWith("/movies?")) {
      sendJson(res, 200, {
        data: [
          {
            id: MOVIE_ID,
            title: "x".repeat(400),
            description: "d".repeat(9000),
            duration: 5_000_000,
            date: "2026-13-40",
            posters: { full: "http://cdn.theporndb.net/insecure.jpg" },
            background: {},
            performers: [],
            tags: [],
            scenes: [],
            movies: [],
          },
          "not-an-object",
        ],
        links: { next: null },
        meta: { total: 10000 },
      });
      return;
    }
    sendJson(res, 200, { pad: "x".repeat(3 * 1024 * 1024) });
  });
  try {
    process.env.TPDB_BASE_URL = fixture.origin;
    await assert.rejects(
      getCatalogDetail({ provider: "tpdb", kind: "movie", id: MOVIE_ID }),
      (err: unknown) => {
        assertProviderError(err, 502, "upstream_bad_response");
        return true;
      },
    );
    await assert.rejects(
      getCatalogDetail({ provider: "tpdb", kind: "scene", id: SCENE_ID }),
      (err: unknown) => {
        assertProviderError(err, 502, "upstream_bad_response");
        return true;
      },
    );
    const page = await searchCatalog({ provider: "tpdb", kind: "movie" });
    // Oversized-but-valid row survives via clamping; garbage row is dropped.
    assert.equal(page.items.length, 1);
    assert.equal(page.items[0]?.description?.length, 6000); // clamped
    assert.equal(page.items[0]?.durationSeconds, undefined); // absurd -> dropped
    assert.equal(page.items[0]?.releaseDate, undefined); // invalid date -> dropped
    assert.equal(page.items[0]?.imageUrl, undefined); // insecure host -> dropped
    await assert.rejects(
      searchCatalog({ provider: "tpdb", kind: "performer", query: "oversize" }),
      (err: unknown) => {
        assertProviderError(err, 502, "upstream_bad_response"); // >2MiB JSON
        return true;
      },
    );
  } finally {
    await fixture.close();
    restore();
  }
});

test("upstream fields are normalized: bad dates, absurd durations, insecure images dropped", async () => {
  const restore = setEnv({ TPDB_API_TOKEN: TPDB_TOKEN });
  const fixture = await startFixture((_req, res) => {
    sendJson(res, 200, {
      data: {
        id: SCENE_ID,
        title: "  Padded Title  ",
        description: "d".repeat(9000),
        date: "2026-13-40", // invalid calendar date -> dropped
        duration: 0, // absurd -> dropped
        posters: { full: "http://cdn.theporndb.net/insecure.jpg" }, // not https -> not emitted
        background: { large: "https://cdn.theporndb.net/scene/bg.jpg" },
        performers: [],
        tags: [],
        scenes: [],
        movies: [],
        site: { name: "  " },
      },
      links: { next: null },
      meta: { total: 10000 },
    });
  });
  try {
    process.env.TPDB_BASE_URL = fixture.origin;
    const detail = await getCatalogDetail({
      provider: "tpdb",
      kind: "scene",
      id: SCENE_ID,
    });
    assert.ok(detail !== null);
    assert.equal(detail.title, "Padded Title");
    assert.equal(detail.releaseDate, undefined);
    assert.equal(detail.durationSeconds, undefined);
    assert.equal(detail.description?.length, 6000); // clamped
    assert.equal(detail.imageUrl, "https://cdn.theporndb.net/scene/bg.jpg");
    assert.equal(detail.studio, undefined);
  } finally {
    await fixture.close();
    restore();
  }
});

// --- artwork enforcement ---

test("artwork URL gate: https + provider hosts only, derived from live records", () => {
  assert.deepEqual(
    isProviderImageUrl("https://cdn.theporndb.net/scene/ab/cd/ef.jpg"),
    { ok: true, service: "tpdb" },
  );
  assert.deepEqual(
    isProviderImageUrl("https://thumb.theporndb.net/abc=/500x500/smart"),
    { ok: true, service: "tpdb" },
  );
  assert.deepEqual(
    isProviderImageUrl(
      "https://stashdb.org/images/d695a097-3cf5-41c6-bf00-be5c7bc185b8",
    ),
    { ok: true, service: "stashdb" },
  );
  for (const url of [
    "https://attackercdn.theporndb.net/x.jpg",
    "https://attacker.cdn.theporndb.net/x.jpg",
    "https://cdn.theporndb.net.attacker.example/x.jpg",
    "https://attackerthumb.theporndb.net/x.jpg",
    "https://thumb.theporndb.net.attacker.example/x.jpg",
    "https://attackerstashdb.org/images/x.jpg",
    "https://stashdb.org.attacker.example/images/x.jpg",
    "https://attacker.example/https://cdn.theporndb.net/x.jpg",
  ]) {
    assert.equal(isProviderImageUrl(url).ok, false, url);
  }
  // Real studio-CDN host observed on live records: correctly refused.
  assert.deepEqual(
    isProviderImageUrl("https://images02-openlife.gammacdn.com/movies/1.jpg"),
    {
      ok: false,
      reason:
        "host images02-openlife.gammacdn.com is not a provider artwork host",
    },
  );
  assert.equal(isProviderImageUrl("http://cdn.theporndb.net/x.jpg").ok, false);
  assert.equal(isProviderImageUrl("ftp://cdn.theporndb.net/x.jpg").ok, false);
  assert.equal(
    isProviderImageUrl("https://cdn.theporndb.net/x.jpg#frag").ok,
    false,
  );
  assert.equal(
    isProviderImageUrl("https://user:pass@cdn.theporndb.net/x.jpg").ok,
    false,
  );
  assert.equal(isProviderImageUrl("not a url").ok, false);
  // An explicit port turns an allowlisted host into a different origin, and
  // the artwork proxy would fetch whatever listens there (VELV-216). The
  // default port normalizes away, so https on 443 keeps passing.
  assert.deepEqual(isProviderImageUrl("https://cdn.theporndb.net:8443/x.jpg"), {
    ok: false,
    reason: "artwork URLs must not carry an explicit port",
  });
  assert.equal(
    isProviderImageUrl(
      "https://stashdb.org:8080/images/d695a097-3cf5-41c6-bf00-be5c7bc185b8",
    ).ok,
    false,
  );
  assert.equal(
    isProviderImageUrl("https://thumb.theporndb.net:9000/abc=/500x500/smart")
      .ok,
    false,
  );
  // stashdb.org is also the StashDB API host and /images/ its only artwork
  // path; a query string would multiply cache keys past the fetch (VELV-23).
  assert.deepEqual(isProviderImageUrl("https://stashdb.org/graphql"), {
    ok: false,
    reason: "stashdb.org artwork must be under /images/",
  });
  assert.equal(
    isProviderImageUrl("https://stashdb.org/not-images/x.jpg").ok,
    false,
  );
  // Encoded dot or slash segments survive WHATWG parsing and decode on the
  // upstream host: /images/%2e%2e/… walks out of /images/ server-side, so a
  // percent-encoded stashdb pathname is refused outright (alert 62).
  assert.deepEqual(
    isProviderImageUrl("https://stashdb.org/images/%2e%2e/graphql"),
    {
      ok: false,
      reason: "stashdb.org artwork must be under /images/",
    },
  );
  assert.equal(
    isProviderImageUrl("https://stashdb.org/images/a%2fb.webp").ok,
    false,
  );
  assert.deepEqual(isProviderImageUrl("https://cdn.theporndb.net/x.jpg?n=1"), {
    ok: false,
    reason: "artwork URLs must not carry a query string",
  });
  assert.equal(
    isProviderImageUrl(
      "https://stashdb.org/images/d695a097-3cf5-41c6-bf00-be5c7bc185b8?n=2",
    ).ok,
    false,
  );
  // A DNS name beginning "127." is an attacker-controlled hostname, not the
  // loopback literal (architecture review v0.34.0). isLoopbackHost matches
  // only literal 127.0.0.0/8 IPv4, "localhost" and "::1" — otherwise the
  // artwork proxy fetches whatever its DNS points at.
  assert.equal(isLoopbackHost("127.attacker.example"), false);
  assert.equal(isLoopbackHost("127.0.0.1"), true);
  assert.equal(isLoopbackHost("localhost"), true);
  assert.equal(isLoopbackHost("::1"), true);
  assert.equal(
    isProviderImageUrl("http://127.attacker.example/x.jpg").ok,
    false,
  );
});

test("artwork gate: loopback only with the named test-fixture origin", () => {
  const prev = process.env.VELVARR_TEST_ARTWORK_ORIGIN;
  try {
    // No opt-in: every loopback port is closed — the proxy must not become
    // a port scanner for a signed-in user (release v0.36.1 finding).
    delete process.env.VELVARR_TEST_ARTWORK_ORIGIN;
    assert.equal(isProviderImageUrl("http://127.0.0.1:22/x").ok, false);
    assert.equal(isProviderImageUrl("http://localhost:22/x").ok, false);
    assert.equal(isProviderImageUrl("http://[::1]:22/x").ok, false);
    assert.equal(
      isProviderImageUrl("https://cdn.theporndb.net/x.jpg").ok,
      true,
    );
    // The opt-in names one exact origin: that origin opens, its neighbours
    // stay shut.
    process.env.VELVARR_TEST_ARTWORK_ORIGIN = "http://127.0.0.1:22";
    assert.deepEqual(isProviderImageUrl("http://127.0.0.1:22/x"), {
      ok: true,
      service: "stashdb",
    });
    assert.equal(isProviderImageUrl("http://127.0.0.1:23/x").ok, false);
    assert.equal(isProviderImageUrl("http://localhost:22/x").ok, false);
  } finally {
    if (prev === undefined) delete process.env.VELVARR_TEST_ARTWORK_ORIGIN;
    else process.env.VELVARR_TEST_ARTWORK_ORIGIN = prev;
  }
});

test("property: isProviderImageUrl SSRF invariants over generated URL parts", () => {
  // Oracle: any accepted URL is https on the provider allowlist without
  // credentials, query or fragment, honors the stashdb /images/ path rule,
  // and reports the service that host maps to; verdicts are total, shaped,
  // and deterministic. Clean URL parts carry weight 3 so accepted URLs are
  // common: the pre-fix uniform pools accepted 0 of 200 at the gate seed,
  // which left the allowlist, query and path checks unreachable.
  const prev = process.env.VELVARR_TEST_ARTWORK_ORIGIN;
  try {
    delete process.env.VELVARR_TEST_ARTWORK_ORIGIN;

    // Mirror of the module-private PROVIDER_IMAGE_HOSTS
    // (src/server/provider-rows.ts); the accept branch asserts membership,
    // so a loosened allowlist fails this property.
    const ALLOWED_HOSTS = [
      "cdn.theporndb.net",
      "thumb.theporndb.net",
      "stashdb.org",
    ];
    const LOOPBACK_POOL = [
      "127.0.0.1",
      "127.8.8.8",
      "localhost",
      "[::1]",
      "[fe80::1]",
      "[fc00::1]",
      "10.1.2.3",
      "172.16.0.9",
      "192.168.5.5",
      "169.254.9.9",
      "0.0.0.0",
      "127.attacker.example",
      "attacker.example",
    ];

    // Local classifier: literal IPv4 private/loopback/link-local ranges,
    // IPv6 ::1 / fc00::/7 / fe80::/10, or the name "localhost".
    const ipv4 = (h: string): number[] | null => {
      const parts = h.split(".");
      if (parts.length !== 4) return null;
      const octets = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : -1));
      if (octets.some((o) => o < 0 || o > 255)) return null;
      return octets;
    };
    const isPrivateHost = (host: string): boolean => {
      const h =
        host
          .toLowerCase()
          .replace(/^\[|\]$/g, "")
          .split("%")[0] ?? "";
      if (h === "localhost") return true;
      const v4 = ipv4(h);
      if (v4 !== null) {
        const [a = -1, b = -1] = v4;
        return (
          a === 127 ||
          a === 10 ||
          a === 192 ||
          a === 169 ||
          a === 0 ||
          (a === 172 && b >= 16 && b <= 31)
        );
      }
      return (
        h === "::1" ||
        /^fc[0-9a-f]{2}:/.test(h) ||
        /^fd[0-9a-f]{2}:/.test(h) ||
        /^fe[89ab][0-9a-f]:/.test(h)
      );
    };

    // Weighted oneof instead of fc.option: the empty (clean) choice must be
    // the common case, or no generated URL reaches the accept branch.
    const urlArb = fc
      .record({
        scheme: fc.oneof(
          { weight: 3, arbitrary: fc.constant("https://") },
          { weight: 1, arbitrary: fc.constant("http://") },
          { weight: 1, arbitrary: fc.constant("ftp://") },
        ),
        userinfo: fc.oneof(
          { weight: 3, arbitrary: fc.constant("") },
          { weight: 1, arbitrary: fc.constant("user:pass@") },
        ),
        host: fc.oneof(
          { weight: 2, arbitrary: fc.constantFrom(...ALLOWED_HOSTS) },
          {
            weight: 3,
            arbitrary: fc.constantFrom(
              "www.stashdb.org",
              "stashdb.org.",
              "attackercdn.theporndb.net",
              "attacker.cdn.theporndb.net",
              "cdn.theporndb.net.attacker.example",
              "attackerthumb.theporndb.net",
              "thumb.theporndb.net.attacker.example",
              "attackerstashdb.org",
              "stashdb.org.attacker.example",
              "cdn.theporndb.net:443",
              ...LOOPBACK_POOL,
            ),
          },
        ),
        port: fc.oneof(
          { weight: 3, arbitrary: fc.constant("") },
          { weight: 1, arbitrary: fc.constant(":80") },
          { weight: 1, arbitrary: fc.constant(":8443") },
        ),
        path: fc.constantFrom(
          "",
          "/a.jpg",
          "/x/y.jpg",
          "/https://cdn.theporndb.net/x.jpg",
          "/images/d695a097-3cf5-41c6-bf00-be5c7bc185b8",
          "/images/0f47d850-8a93-4a55-9f8e-3ce30d3f1d21",
          "/images/not-a-uuid",
          "/graphql",
          "/not-images/x.jpg",
          "/..%2f..%2fetc",
        ),
        query: fc.oneof(
          { weight: 3, arbitrary: fc.constant("") },
          { weight: 1, arbitrary: fc.constant("?q=1") },
        ),
        hash: fc.oneof(
          { weight: 3, arbitrary: fc.constant("") },
          { weight: 1, arbitrary: fc.constant("#frag") },
        ),
      })
      .map((p) =>
        [p.scheme, p.userinfo, p.host, p.port, p.path, p.query, p.hash].join(
          "",
        ),
      );
    const garbageArb = fc.string({ maxLength: 80 });

    let runs = 0;
    let accepted = 0;
    // No explicit numRuns/seed: tests/setup.ts pins seed 42 and 200 runs for
    // the gate tier and scales both up for the FC_RUNS review tier; a hard
    // 200 here would cap the review tier too.
    fc.assert(
      fc.property(fc.oneof(urlArb, garbageArb), (u) => {
        runs += 1;
        const verdict: ImageUrlCheck = isProviderImageUrl(u); // must not throw
        if (verdict.ok) {
          accepted += 1;
          assert.ok("service" in verdict && !("reason" in verdict));
          assert.ok(u.startsWith("https://"), `accepted non-https: ${u}`);
          const parsed = new URL(u);
          assert.equal(parsed.username, "");
          assert.equal(parsed.password, "");
          assert.equal(parsed.hash, "");
          assert.equal(parsed.search, "", `accepted query string: ${u}`);
          assert.equal(parsed.port, "", `accepted explicit port: ${u}`);
          assert.ok(
            ALLOWED_HOSTS.includes(parsed.hostname),
            `accepted off-allowlist host: ${u}`,
          );
          if (parsed.hostname === "stashdb.org") {
            assert.ok(
              parsed.pathname.startsWith("/images/"),
              `accepted stashdb.org path outside /images/: ${u}`,
            );
          }
          assert.equal(
            verdict.service,
            parsed.hostname === "stashdb.org" ? "stashdb" : "tpdb",
            `wrong service for: ${u}`,
          );
          assert.equal(
            isPrivateHost(parsed.hostname),
            false,
            `accepted private host: ${u}`,
          );
        } else {
          assert.ok("reason" in verdict && !("service" in verdict));
        }
        // Determinism: a rejected URL stays rejected on a second call.
        assert.deepEqual(isProviderImageUrl(u), verdict);
      }),
    );
    // The accept branch is the only place the allowlist, query, path and
    // service pins bite; zero accepted inputs would make this property
    // vacuous (the pre-fix arbitraries managed exactly that at seed 42).
    assert.ok(
      accepted > 0,
      `isProviderImageUrl accepted 0 of ${runs} generated URLs; ` +
        `accept branch (allowlist/query/path/service pins) untested`,
    );
  } finally {
    if (prev === undefined) delete process.env.VELVARR_TEST_ARTWORK_ORIGIN;
    else process.env.VELVARR_TEST_ARTWORK_ORIGIN = prev;
  }
});

test("artwork fetch: enforces content type, byte cap, and never sends credentials", async () => {
  const fixture = await startFixture((req, res) => {
    assert.equal(req.headers.authorization, undefined);
    assert.equal(req.headers.apikey, undefined);
    if (req.url === "/ok.png") {
      sendBytes(res, 200, PNG_BYTES, "image/png");
      return;
    }
    if (req.url === "/page.html") {
      sendBytes(res, 200, "<html></html>", "text/html; charset=utf-8");
      return;
    }
    if (req.url === "/vector.svg") {
      sendBytes(res, 200, "<svg/>", "image/svg+xml");
      return;
    }
    sendBytes(res, 200, Buffer.alloc(512, 7), "image/jpeg");
  });
  try {
    const ok = await fetchProviderArtwork(`${fixture.origin}/ok.png`);
    assert.equal(ok.contentType, "image/png");
    assert.deepEqual([...ok.bytes], [...PNG_BYTES]);

    await assert.rejects(
      fetchProviderArtwork(`${fixture.origin}/page.html`),
      (err: unknown) => {
        assertProviderError(err, 502, "upstream_bad_response");
        return true;
      },
    );
    // StashDB publishes some studio logos as SVG; the proxy route serves
    // every artwork response sandboxed, script-less and as an attachment.
    const vector = await fetchProviderArtwork(`${fixture.origin}/vector.svg`);
    assert.equal(vector.contentType, "image/svg+xml");
    await assert.rejects(
      fetchProviderArtwork(`${fixture.origin}/big.jpg`, { sizeLimit: 16 }),
      (err: unknown) => {
        assertProviderError(err, 502, "upstream_bad_response"); // byte cap
        return true;
      },
    );
  } finally {
    await fixture.close();
  }
});

test("artwork fetch: same URL twice hits upstream once; resetMetaCache clears the cache", async () => {
  let upstreamCount = 0;
  const fixture = await startFixture((req, res) => {
    if (req.url === "/cached.png") {
      upstreamCount++;
      sendBytes(res, 200, PNG_BYTES, "image/png");
      return;
    }
    sendBytes(res, 404, "nope", "text/plain");
  });
  try {
    const url = `${fixture.origin}/cached.png`;
    const first = await fetchProviderArtwork(url);
    const second = await fetchProviderArtwork(url);
    assert.equal(upstreamCount, 1);
    assert.deepEqual([...second.bytes], [...first.bytes]);
    assert.equal(second.contentType, first.contentType);

    // beforeEach-style reset seam: the next fetch must go upstream again.
    resetMetaCache();
    const third = await fetchProviderArtwork(url);
    assert.equal(upstreamCount, 2);
    assert.deepEqual([...third.bytes], [...first.bytes]);
  } finally {
    await fixture.close();
  }
});

test("artwork fetch: a global slot cap bounds upstream fetches in flight", async () => {
  // VELV-215: one member can spend ARTWORK_BURST misses on distinct URLs at
  // once, and each in-flight fetch buffers up to IMAGE_BYTE_CAP twice in
  // readBounded. The semaphore keeps the resident worst case at
  // ARTWORK_FETCH_CONCURRENCY × 2 × cap instead of miss burst × 2 × cap.
  // Distinct held URLs prove both directions: batches run in parallel
  // (maxActive > 1) and the cap holds (maxActive ≤ cap) while every fetch
  // still answers with the right bytes and every distinct URL charges one
  // miss.
  let upstreamCount = 0;
  let active = 0;
  let maxActive = 0;
  const fixture = await startFixture((req, res) => {
    if (!req.url?.startsWith("/capped/")) {
      sendBytes(res, 404, "nope", "text/plain");
      return;
    }
    upstreamCount++;
    active++;
    maxActive = Math.max(maxActive, active);
    // Real hold: responses must stay open over HTTP so the fetches are
    // genuinely in flight, which no fake clock can drive over live sockets
    // (same exception as the in-flight flood test near the api suite).
    setTimeout(() => {
      active--;
      sendBytes(res, 200, PNG_BYTES, "image/png");
    }, 60);
  });
  try {
    const total = ARTWORK_FETCH_CONCURRENCY * 2 + 8;
    const misses: number[] = [];
    const contentTypes = await Promise.all(
      Array.from({ length: total }, (_, i) =>
        fetchProviderArtwork(`${fixture.origin}/capped/${i}`, {
          onMiss: () => misses.push(i),
        }).then(
          (entry) => entry.contentType,
          () => "error",
        ),
      ),
    );
    assert.equal(upstreamCount, total);
    assert.equal(misses.length, total);
    assert.equal(misses.length, new Set(misses).size, "one miss per URL");
    assert.ok(
      contentTypes.every((c) => c === "image/png"),
      "every capped fetch must answer with the image",
    );
    assert.ok(maxActive > 1, "the cap must not serialize fetches");
    assert.ok(
      maxActive <= ARTWORK_FETCH_CONCURRENCY,
      `fixture saw ${maxActive} concurrent artwork fetches, cap is ${ARTWORK_FETCH_CONCURRENCY}`,
    );
  } finally {
    await fixture.close();
  }
});

test("artwork fetch: pending gate+slot waiters are capped; overflow refuses with artwork_overloaded", async () => {
  // VELV-389: while a slow host holds every slot, each new distinct miss
  // parks a live client request in the waiters queue. The pending bound
  // sheds the overflow with a named 503 so the browser keeps its stale
  // image; the admitted misses still all complete once the host recovers.
  let release = false;
  let upstreamCount = 0;
  const fixture = await startFixture((_req, res) => {
    upstreamCount++;
    // Hold the first responses open: no slot turns over, so every later
    // distinct miss stays in the pending queue for the whole test.
    if (!release) return;
    sendBytes(res, 200, PNG_BYTES, "image/png");
  });
  try {
    // One synchronous launch round: every call takes its pending seat
    // before its first await and no microtask runs mid-loop, so the 16
    // holders still sit on their seats when the queued batch fires. The
    // bound admits 64 pending misses (holders + queue), the rest refuse.
    const holders = Array.from(
      { length: ARTWORK_FETCH_CONCURRENCY },
      (_, i) => {
        const p = fetchProviderArtwork(`${fixture.origin}/held/${i}`);
        p.catch(() => {}); // red-run cleanup: a discarded fetch must not crash the file
        return p;
      },
    );
    const queued = Array.from(
      { length: ARTWORK_PENDING_MAX - ARTWORK_FETCH_CONCURRENCY },
      (_, i) => {
        const p = fetchProviderArtwork(`${fixture.origin}/held/q/${i}`);
        p.catch(() => {});
        return p;
      },
    );
    const overflow = Array.from({ length: 8 }, (_, i) =>
      fetchProviderArtwork(`${fixture.origin}/held/x/${i}`).then(
        (entry) => ({ ok: true as const, entry }),
        (err: unknown) => ({ ok: false as const, err }),
      ),
    );
    // Red-run guard: unfixed code leaves the overflow queued forever with no
    // failure signal to await, so only wall clock can prove the refusal.
    // The green path settles first; unref keeps the idle timer from holding
    // the event loop open after the test ends.
    const { promise: guard, reject: failOverflow } =
      Promise.withResolvers<never>();
    const timer = setTimeout(
      () =>
        failOverflow(new Error("overflow calls neither completed nor refused")),
      4000,
    );
    timer.unref();
    const settled = await Promise.race([Promise.all(overflow), guard]);
    const refused = settled.filter((s) => !s.ok);
    assert.equal(
      refused.length,
      8,
      "every call beyond the pending bound must be refused",
    );
    for (const s of refused) {
      assertProviderError(s.err, 503, "artwork_overloaded");
    }
    assert.ok(
      upstreamCount <= ARTWORK_FETCH_CONCURRENCY,
      `refused calls must not dispatch upstream (saw ${upstreamCount})`,
    );

    // Drain: the held slots and the queued misses all complete in order.
    release = true;
    const drained = await Promise.all([...holders, ...queued]);
    assert.ok(
      drained.every((e) => e.contentType === "image/png"),
      "every admitted fetch must complete with the image",
    );
    assert.equal(
      upstreamCount,
      ARTWORK_PENDING_MAX,
      "the queue must drain through upstream, not shed admitted waiters",
    );
  } finally {
    await fixture.close();
  }
});

test("artwork fetch: an empty 200 image is refused and never cached", async () => {
  // The cache budget counts body bytes only, so a cached empty body would add
  // a row that costs nothing and member-chosen keys could grow the cache
  // without bound (audit run-10 artwork-cache-zero-byte-cardinality).
  let upstreamCount = 0;
  const fixture = await startFixture((_req, res) => {
    upstreamCount++;
    sendBytes(res, 200, Buffer.alloc(0), "image/png");
  });
  try {
    const url = `${fixture.origin}/empty.png`;
    for (const expected of [1, 2]) {
      await assert.rejects(fetchProviderArtwork(url), (err: unknown) => {
        assertProviderError(err, 502, "upstream_bad_response");
        return true;
      });
      // A cached entry would answer the second call without an upstream hit.
      assert.equal(upstreamCount, expected);
    }
  } finally {
    await fixture.close();
  }
});

// --- artwork width ladder and on-disk variant store ---

// Pinned store layout: <VELVARR_DATA_DIR>/artwork/<hash[0:2]>/<hash>-<w>c.webp
// ("c": the variant covers a w × 1.5w frame; the suffix retired the old
// width-only files). tests/setup.ts points VELVARR_DATA_DIR at a per-process
// throwaway dir, so these assertions never touch real data.
function artworkStorePath(hash: string, width: number): string {
  return join(
    process.env.VELVARR_DATA_DIR!,
    "artwork",
    hash.slice(0, 2),
    `${hash}-${width}c.webp`,
  );
}

function artworkIndexPath(url: string): string {
  return join(
    process.env.VELVARR_DATA_DIR!,
    "artwork",
    "index",
    createHash("sha256").update(url).digest("hex"),
  );
}

const POSTER_1000 = await sharp({
  create: {
    width: 1000,
    height: 1400,
    channels: 3,
    background: { r: 120, g: 30, b: 60 },
  },
})
  .png()
  .toBuffer();
const POSTER_185 = await sharp({
  create: {
    width: 185,
    height: 257,
    channels: 3,
    background: { r: 30, g: 120, b: 60 },
  },
})
  .png()
  .toBuffer();
const NOT_AN_IMAGE = Buffer.from("definitely not an image");

// A 1000×500 landscape JPEG carrying EXIF orientation 6: every orientation-
// aware viewer displays it as a 500×1000 portrait. withMetadata writes the
// tag without rotating the pixels, so the stored data stays landscape.
const ORIENTED_6_JPEG = await sharp({
  create: {
    width: 1000,
    height: 500,
    channels: 3,
    background: { r: 200, g: 90, b: 20 },
  },
})
  .jpeg()
  .toBuffer()
  .then((landscape) =>
    sharp(landscape).withMetadata({ orientation: 6 }).jpeg().toBuffer(),
  );

test("artwork width ladder: w=400 returns a webp variant covering 400x600, stored under the content-hash name", async () => {
  const sourceHash = createHash("sha256").update(POSTER_1000).digest("hex");
  let upstreamCount = 0;
  const fixture = await startFixture((req, res) => {
    if (req.url === "/ladder.png") {
      upstreamCount++;
      sendBytes(res, 200, POSTER_1000, "image/png");
      return;
    }
    sendBytes(res, 404, "nope", "text/plain");
  });
  try {
    const url = `${fixture.origin}/ladder.png`;
    const at400 = await fetchProviderArtwork(url, { width: 400 });
    assert.equal(at400.contentType, "image/webp");
    assert.equal(at400.hash, sourceHash);
    // The 1000x1400 poster is a bit wider than 2:3, so the 600 px height
    // binds: 429x600 covers a 400x600 frame.
    const meta = await sharp(Buffer.from(at400.bytes)).metadata();
    assert.deepEqual([meta.width, meta.height], [429, 600]);
    assert.equal(meta.format, "webp");

    // The stored file is the variant: same bytes, real content, pinned name.
    const file = artworkStorePath(sourceHash, 400);
    assert.ok(existsSync(file), "variant file missing from the store");
    assert.deepEqual([...readFileSync(file)], [...at400.bytes]);
    assert.ok(statSync(file).size > 0);

    // One upstream fetch feeds every width: the 200px call resolves the
    // source from the memory cache and stores its own variant.
    const at200 = await fetchProviderArtwork(url, { width: 200 });
    const meta200 = await sharp(Buffer.from(at200.bytes)).metadata();
    assert.deepEqual([meta200.width, meta200.height], [214, 300]);
    assert.equal(meta200.format, "webp");
    assert.equal(upstreamCount, 1);
  } finally {
    await fixture.close();
  }
});

test("artwork variant: a landscape scene still covers a 2:3 card frame, not only its width", async () => {
  // Cards crop with object-fit: cover into 2:3 frames. A width-only resize
  // turned a 16:9 still at w=200 into 200x113, stretched to 300 px tall.
  const still = await sharp({
    create: {
      width: 1600,
      height: 900,
      channels: 3,
      background: { r: 90, g: 40, b: 120 },
    },
  })
    .png()
    .toBuffer();
  const variant = await artworkVariantFor(
    { bytes: new Uint8Array(still), contentType: "image/png" },
    200,
  );
  assert.equal(variant.isVariant, true);
  const meta = await sharp(Buffer.from(variant.bytes)).metadata();
  assert.deepEqual([meta.width, meta.height], [533, 300]);
});

test("artwork no-upscale: a 185px source at w=400 returns the exact source bytes", async () => {
  const sourceHash = createHash("sha256").update(POSTER_185).digest("hex");
  let upstreamCount = 0;
  const fixture = await startFixture((req, res) => {
    if (req.url === "/small.png") {
      upstreamCount++;
      sendBytes(res, 200, POSTER_185, "image/png");
      return;
    }
    sendBytes(res, 404, "nope", "text/plain");
  });
  try {
    const result = await fetchProviderArtwork(`${fixture.origin}/small.png`, {
      width: 400,
    });
    assert.deepEqual([...result.bytes], [...POSTER_185]);
    assert.equal(result.contentType, "image/png");
    assert.equal(result.hash, sourceHash);
    // Never upscale, never store: the source passes through untouched and
    // no variant file may exist for it.
    assert.equal(existsSync(artworkStorePath(sourceHash, 400)), false);
    assert.equal(upstreamCount, 1);
  } finally {
    await fixture.close();
  }
});

test("artwork variant: a small-byte, huge-pixel PNG passes through without a render", async () => {
  // Decompression bomb: well under 1 MB of PNG declares 6400×6400 (41 MP),
  // over the 40 MP decode limit. The source must come back untouched and no
  // variant may be rendered or stored.
  const bomb = await sharp({
    create: { width: 6400, height: 6400, channels: 3, background: "#808080" },
  })
    .png({ compressionLevel: 9 })
    .toBuffer();
  assert.ok(bomb.length < 1_000_000, `fixture is ${bomb.length} bytes`);
  const hash = createHash("sha256").update(bomb).digest("hex");
  const variant = await artworkVariantFor(
    { bytes: new Uint8Array(bomb), contentType: "image/png" },
    400,
  );
  assert.equal(variant.isVariant, false);
  assert.equal(variant.contentType, "image/png");
  assert.ok(Buffer.from(variant.bytes).equals(bomb));
  assert.equal(existsSync(artworkStorePath(hash, 400)), false);
});

test("artwork variant: an SVG source passes through instead of being rasterized", async () => {
  // librsvg ignores sharp's render timeout, so a filter-heavy SVG could pin
  // a core for minutes. The browser scales the vector itself.
  const svg = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="2000" height="3000"><rect width="100%" height="100%" fill="red"/></svg>',
  );
  const hash = createHash("sha256").update(svg).digest("hex");
  const variant = await artworkVariantFor(
    { bytes: new Uint8Array(svg), contentType: "image/svg+xml" },
    400,
  );
  assert.equal(variant.isVariant, false);
  assert.equal(variant.contentType, "image/svg+xml");
  assert.ok(Buffer.from(variant.bytes).equals(svg));
  assert.equal(existsSync(artworkStorePath(hash, 400)), false);
});

test("artwork variant: an EXIF-rotated source comes out upright, not sideways", async () => {
  // WebP output drops the EXIF orientation tag, so the variant pixels must
  // be pre-rotated: orientation 6 shows the 1000×500 landscape as a
  // 500×1000 portrait, and the w=400 variant must be portrait too.
  const variant = await artworkVariantFor(
    { bytes: new Uint8Array(ORIENTED_6_JPEG), contentType: "image/jpeg" },
    400,
  );
  assert.equal(variant.contentType, "image/webp");
  assert.equal(variant.isVariant, true);
  const meta = await sharp(Buffer.from(variant.bytes)).metadata();
  assert.equal(meta.format, "webp");
  assert.ok(
    (meta.height ?? 0) > (meta.width ?? 0),
    `expected an upright portrait variant, got ${meta.width}x${meta.height}`,
  );
  assert.equal(meta.orientation, undefined);
});

test("artwork no-upscale: a rotated source is compared on its oriented width", async () => {
  // Stored 1000×500 with orientation 6 is 500 wide upright, so a w=600 rung
  // must pass the source through instead of "upscaling" the upright image
  // from the stored landscape axis.
  const variant = await artworkVariantFor(
    { bytes: new Uint8Array(ORIENTED_6_JPEG), contentType: "image/jpeg" },
    600,
  );
  assert.equal(variant.isVariant, false);
  assert.equal(variant.contentType, "image/jpeg");
  assert.deepEqual([...variant.bytes], [...ORIENTED_6_JPEG]);
  assert.equal(
    existsSync(
      artworkStorePath(
        createHash("sha256").update(ORIENTED_6_JPEG).digest("hex"),
        600,
      ),
    ),
    false,
    "a no-upscale pass-through must not write a variant file",
  );
});

function readArtworkIndexSnapshot(path: string) {
  const fd = openSync(path, "r");
  try {
    return {
      mtimeMs: fstatSync(fd).mtimeMs,
      content: readFileSync(fd, "utf8"),
    };
  } finally {
    closeSync(fd);
  }
}

for (const [label, source] of [
  ["small image", POSTER_185],
  ["unreadable image", NOT_AN_IMAGE],
] as const) {
  test(`artwork store: cached ${label} passthrough preserves the fresh index without an expiry sweep`, async (t) => {
    const savedDataDir = process.env.VELVARR_DATA_DIR!;
    const savedOrigin = process.env.VELVARR_TEST_ARTWORK_ORIGIN;
    const dataDir = mkdtempSync(join(savedDataDir, "artwork-cached-index-"));
    const sourceHash = createHash("sha256").update(source).digest("hex");
    let upstreamCount = 0;
    let missCount = 0;
    const fixture = await startFixture((_req, res) => {
      upstreamCount++;
      sendBytes(res, 200, source, "image/png");
    });
    const quiet =
      source === NOT_AN_IMAGE
        ? mock.method(console, "error", () => {})
        : undefined;
    try {
      process.env.VELVARR_DATA_DIR = dataDir;
      const url = `${fixture.origin}/scene/d1/0b/6b/poster.png`;
      const options = {
        width: 600 as const,
        onMiss: () => {
          missCount++;
        },
      };
      const first = await fetchProviderArtwork(url, options);
      assert.deepEqual([...first.bytes], [...source]);
      assert.equal(first.contentType, "image/png");
      assert.equal(first.hash, sourceHash);
      assert.equal(first.isVariant, false);
      const index = artworkIndexPath(url);
      assert.equal(readArtworkIndexSnapshot(index).content, sourceHash);

      const expiredUrl = `${fixture.origin}/scene/d1/0b/6b/expired.png`;
      rememberArtworkVariant(expiredUrl, sourceHash);
      const expiredIndex = artworkIndexPath(expiredUrl);
      const expired = new Date(Date.now() - 25 * 60 * 60_000);
      utimesSync(expiredIndex, expired, expired);
      const aged = new Date(Date.now() - 60_000);
      utimesSync(index, aged, aged);
      const before = readArtworkIndexSnapshot(index);

      // No derivative exists, so each memory hit must derive the passthrough again.
      for (let i = 0; i < 3; i++) {
        const repeated = await fetchProviderArtwork(url, options);
        assert.deepEqual([...repeated.bytes], [...source]);
        assert.equal(repeated.contentType, "image/png");
        assert.equal(repeated.hash, sourceHash);
        assert.equal(repeated.isVariant, false);
        assert.equal(existsSync(artworkStorePath(sourceHash, 600)), false);
        assert.equal(readArtworkIndexSnapshot(index).content, before.content);
        assert.equal(upstreamCount, 1);
        assert.equal(missCount, 1);
      }
      await t.test("preserves the fresh index mtime", () => {
        assert.equal(
          readArtworkIndexSnapshot(index).mtimeMs,
          before.mtimeMs,
          "a cached passthrough must not rewrite or extend the index TTL",
        );
      });
      await t.test("does not sweep unrelated expired entries", () => {
        assert.equal(
          existsSync(expiredIndex),
          true,
          "a cached passthrough must not sweep unrelated expired entries",
        );
      });
    } finally {
      quiet?.mock.restore();
      process.env.VELVARR_DATA_DIR = savedDataDir;
      if (savedOrigin === undefined)
        delete process.env.VELVARR_TEST_ARTWORK_ORIGIN;
      else process.env.VELVARR_TEST_ARTWORK_ORIGIN = savedOrigin;
      await fixture.close();
    }
  });
}

for (const state of [
  "missing",
  "expired same-hash",
  "fresh different-hash",
  "malformed",
  "empty",
] as const) {
  test(`artwork store: a cached passthrough repairs a ${state} index and sweeps expired entries`, async () => {
    const savedDataDir = process.env.VELVARR_DATA_DIR!;
    const savedOrigin = process.env.VELVARR_TEST_ARTWORK_ORIGIN;
    const dataDir = mkdtempSync(join(savedDataDir, "artwork-index-repair-"));
    const sourceHash = createHash("sha256").update(POSTER_185).digest("hex");
    const otherHash = createHash("sha256").update(POSTER_1000).digest("hex");
    let upstreamCount = 0;
    let missCount = 0;
    const fixture = await startFixture((_req, res) => {
      upstreamCount++;
      sendBytes(res, 200, POSTER_185, "image/png");
    });
    try {
      process.env.VELVARR_DATA_DIR = dataDir;
      const url = `${fixture.origin}/scene/d1/0b/6b/poster.png`;
      const onMiss = () => {
        missCount++;
      };
      // A source-only warm leaves the missing case without an index.
      await fetchProviderArtwork(url, {
        ...(state === "missing" ? {} : { width: 600 as const }),
        onMiss,
      });
      const index = artworkIndexPath(url);
      // The open replaces the old existsSync pin: a missing index lands in the
      // ENOENT branch, and the same descriptor drives the repair fixture, so
      // no stat-then-use window stays on the path (js/file-system-race).
      let indexFd: number | undefined;
      try {
        indexFd = openSync(index, "r+");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      assert.equal(indexFd !== undefined, state !== "missing");

      const expiredUrl = `${fixture.origin}/scene/d1/0b/6b/expired.png`;
      rememberArtworkVariant(expiredUrl, otherHash);
      const expiredIndex = artworkIndexPath(expiredUrl);
      const expired = new Date(Date.now() - 25 * 60 * 60_000);
      utimesSync(expiredIndex, expired, expired);
      let previousMtime: number | undefined;
      if (indexFd !== undefined) {
        try {
          if (state !== "expired same-hash") {
            ftruncateSync(indexFd, 0);
            if (state === "fresh different-hash")
              writeFileSync(indexFd, otherHash);
            if (state === "malformed") writeFileSync(indexFd, "not-a-sha256");
          }
          const aged =
            state === "expired same-hash"
              ? expired
              : new Date(Date.now() - 60_000);
          futimesSync(indexFd, aged, aged);
          previousMtime = fstatSync(indexFd).mtimeMs;
        } finally {
          closeSync(indexFd);
        }
      }

      const result = await fetchProviderArtwork(url, { width: 600, onMiss });
      assert.deepEqual([...result.bytes], [...POSTER_185]);
      assert.equal(result.contentType, "image/png");
      assert.equal(result.hash, sourceHash);
      assert.equal(result.isVariant, false);
      assert.equal(existsSync(artworkStorePath(sourceHash, 600)), false);
      const repaired = readArtworkIndexSnapshot(index);
      assert.equal(repaired.content, sourceHash);
      if (previousMtime !== undefined) {
        assert.ok(
          repaired.mtimeMs > previousMtime,
          "an invalid or changed index must receive a fresh write",
        );
      }
      assert.equal(
        existsSync(expiredIndex),
        false,
        "an actual index write must still sweep expired entries",
      );
      assert.equal(upstreamCount, 1);
      assert.equal(missCount, 1);
    } finally {
      process.env.VELVARR_DATA_DIR = savedDataDir;
      if (savedOrigin === undefined)
        delete process.env.VELVARR_TEST_ARTWORK_ORIGIN;
      else process.env.VELVARR_TEST_ARTWORK_ORIGIN = savedOrigin;
      await fixture.close();
    }
  });
}

for (const [label, source, isVariant] of [
  ["passthrough", POSTER_185, false],
  ["stored variant", POSTER_1000, true],
] as const) {
  test(`artwork store: index-only ${label} writes stay within the allocation budget`, async () => {
    const savedDataDir = process.env.VELVARR_DATA_DIR!;
    const dataDir = mkdtempSync(join(savedDataDir, "artwork-index-budget-"));
    let upstreamCount = 0;
    const fixture = await startFixture((_req, res) => {
      upstreamCount++;
      sendBytes(res, 200, source, "image/png");
    });
    try {
      process.env.VELVARR_DATA_DIR = dataDir;
      const firstUrl = `${fixture.origin}/index-0.png`;
      const first = await fetchProviderArtwork(firstUrl, { width: 400 });
      assert.equal(first.isVariant, isVariant);
      const initial = artworkStoreStateForTest();
      assert.equal(initial.files, isVariant ? 2 : 1);
      const budget = initial.bytes * 3;
      setArtworkStoreBudgetForTest(budget);
      const hash = createHash("sha256").update(source).digest("hex");
      for (let i = 0; i < 40; i++) {
        const url = `${fixture.origin}/index-${i}.png`;
        if (i > 0) {
          const result = await fetchProviderArtwork(url, { width: 400 });
          assert.equal(result.isVariant, isVariant);
          assert.deepEqual(result.bytes, first.bytes);
        }
        const index = join(
          dataDir,
          "artwork",
          "index",
          createHash("sha256").update(url).digest("hex"),
        );
        assert.equal(statSync(index).size, 64);
        // Keep indexes older than the shared variant, without clock ties.
        const aged = new Date(Date.now() - 60_000 + i);
        utimesSync(index, aged, aged);
        const state = artworkStoreStateForTest();
        assert.ok(state.bytes <= budget, `${label} write ${i} exceeds budget`);
        assert.ok(state.files <= initial.files * 3);
        assert.equal(existsSync(artworkStorePath(hash, 400)), isVariant);
      }
      assert.equal(upstreamCount, 40);
      assert.ok(initial.bytes >= initial.files * 4096);
    } finally {
      setArtworkStoreBudgetForTest(null);
      process.env.VELVARR_DATA_DIR = savedDataDir;
      await fixture.close();
    }
  });

  test(`artwork store: an index-only ${label} write removes expired index entries`, async () => {
    const savedDataDir = process.env.VELVARR_DATA_DIR!;
    const dataDir = mkdtempSync(join(savedDataDir, "artwork-index-expiry-"));
    let upstreamCount = 0;
    const fixture = await startFixture((_req, res) => {
      upstreamCount++;
      sendBytes(res, 200, source, "image/png");
    });
    try {
      process.env.VELVARR_DATA_DIR = dataDir;
      const oldUrl = `${fixture.origin}/expired.png`;
      const first = await fetchProviderArtwork(oldUrl, { width: 400 });
      assert.equal(first.isVariant, isVariant);
      const oldIndex = join(
        dataDir,
        "artwork",
        "index",
        createHash("sha256").update(oldUrl).digest("hex"),
      );
      const expired = new Date(Date.now() - 25 * 60 * 60_000);
      utimesSync(oldIndex, expired, expired);
      const next = await fetchProviderArtwork(`${fixture.origin}/fresh.png`, {
        width: 400,
      });
      assert.equal(next.isVariant, isVariant);
      assert.deepEqual(next.bytes, first.bytes);
      assert.equal(existsSync(oldIndex), false);
      assert.equal(artworkStoreStateForTest().files, isVariant ? 2 : 1);
      assert.equal(upstreamCount, 2);
    } finally {
      setArtworkStoreBudgetForTest(null);
      process.env.VELVARR_DATA_DIR = savedDataDir;
      await fixture.close();
    }
  });
}

test("artwork store: eviction removes the least recently used file when the budget is exceeded", async () => {
  const savedDataDir = process.env.VELVARR_DATA_DIR!;
  const dataDir = mkdtempSync(join(savedDataDir, "artwork-lru-"));
  const encodeSource = (background: { r: number; g: number; b: number }) =>
    sharp({
      create: { width: 500, height: 700, channels: 3, background },
    })
      .png()
      .toBuffer();
  const sourceA = await encodeSource({ r: 120, g: 30, b: 60 });
  const sourceB = await encodeSource({ r: 30, g: 120, b: 60 });
  const sourceC = await encodeSource({ r: 10, g: 10, b: 200 });
  const sourceD = await encodeSource({ r: 200, g: 200, b: 10 });
  const byPath: Record<string, Buffer> = {
    "/e1.png": sourceA,
    "/e2.png": sourceB,
    "/e3.png": sourceC,
    "/e4.png": sourceD,
  };
  const counts = new Map<string, number>();
  const fixture = await startFixture((req, res) => {
    const path = req.url ?? "";
    const bytes = byPath[path];
    if (bytes) {
      counts.set(path, (counts.get(path) ?? 0) + 1);
      sendBytes(res, 200, bytes, "image/png");
      return;
    }
    sendBytes(res, 404, "nope", "text/plain");
  });
  try {
    // Measure actual fixture allocation in a separate store.
    process.env.VELVARR_DATA_DIR = join(dataDir, "measurements");
    const measureVariant = async (bytes: Buffer) => {
      const before = artworkStoreStateForTest().bytes;
      await artworkVariantFor({ bytes, contentType: "image/png" }, 400);
      return artworkStoreStateForTest().bytes - before;
    };
    const sizeA = await measureVariant(sourceA);
    const sizeC = await measureVariant(sourceC);
    const sizeD = await measureVariant(sourceD);
    assert.ok(sizeA > 0 && sizeC > 0 && sizeD > 0);
    process.env.VELVARR_DATA_DIR = join(dataDir, "store");

    const origin = fixture.origin;
    const hashOf = (bytes: Buffer) =>
      createHash("sha256").update(bytes).digest("hex");
    const fileA = artworkStorePath(hashOf(sourceA), 400);
    const fileB = artworkStorePath(hashOf(sourceB), 400);
    const fileC = artworkStorePath(hashOf(sourceC), 400);
    const fileD = artworkStorePath(hashOf(sourceD), 400);
    await fetchProviderArtwork(`${origin}/e1.png`, { width: 400 });
    const firstB = await fetchProviderArtwork(`${origin}/e2.png`, {
      width: 400,
    });

    // Include only this round's index before the variant write.
    rememberArtworkVariant(`${origin}/e3.png`, hashOf(sourceC));
    const budgetForBC = artworkStoreStateForTest().bytes + sizeC - sizeA;
    const t = Date.now();
    utimesSync(fileA, new Date(t - 10_000), new Date(t - 10_000));
    utimesSync(fileB, new Date(t - 5_000), new Date(t - 5_000));
    setArtworkStoreBudgetForTest(budgetForBC);
    await fetchProviderArtwork(`${origin}/e3.png`, { width: 400 });
    assert.equal(
      existsSync(fileA),
      false,
      "eviction must remove the oldest-used file first",
    );
    assert.equal(existsSync(fileB), true);
    assert.equal(existsSync(fileC), true);
    assert.ok(
      artworkStoreStateForTest().bytes <= budgetForBC,
      "store must fit the budget after eviction",
    );

    // A disk hit must preserve B's bytes and promote its last-use time.
    resetMetaCache();
    const bAgain = await fetchProviderArtwork(`${origin}/e2.png`, {
      width: 400,
    });
    assert.equal(counts.get("/e2.png"), 1);
    assert.deepEqual([...bAgain.bytes], [...firstB.bytes]);
    assert.ok(
      statSync(fileB).mtimeMs > t - 1_000,
      "disk hit must touch the LRU clock",
    );

    setArtworkStoreBudgetForTest(null);
    rememberArtworkVariant(`${origin}/e4.png`, hashOf(sourceD));
    const budgetForBD = artworkStoreStateForTest().bytes + sizeD - sizeC;
    // C is newer than B by creation, but older by last use.
    utimesSync(fileC, new Date(t - 5_000), new Date(t - 5_000));
    setArtworkStoreBudgetForTest(budgetForBD);
    await fetchProviderArtwork(`${origin}/e4.png`, { width: 400 });
    assert.equal(
      existsSync(fileC),
      false,
      "eviction must follow last use, not write order",
    );
    assert.equal(existsSync(fileB), true);
    assert.equal(existsSync(fileD), true);
    assert.ok(artworkStoreStateForTest().bytes <= budgetForBD);
    assert.equal(counts.get("/e1.png"), 1);
    assert.equal(counts.get("/e2.png"), 1);
    assert.equal(counts.get("/e3.png"), 1);
    assert.equal(counts.get("/e4.png"), 1);
  } finally {
    setArtworkStoreBudgetForTest(null);
    process.env.VELVARR_DATA_DIR = savedDataDir;
    await fixture.close();
  }
});

test("artwork store: a restart serves the variant from disk without an upstream fetch", async () => {
  const sourceHash = createHash("sha256").update(POSTER_1000).digest("hex");
  let upstreamCount = 0;
  const fixture = await startFixture((req, res) => {
    if (req.url === "/restart.png") {
      upstreamCount++;
      sendBytes(res, 200, POSTER_1000, "image/png");
      return;
    }
    sendBytes(res, 404, "nope", "text/plain");
  });
  try {
    const url = `${fixture.origin}/restart.png`;
    const first = await fetchProviderArtwork(url, { width: 400 });
    assert.equal(upstreamCount, 1);
    const file = artworkStorePath(sourceHash, 400);
    assert.ok(existsSync(file));
    // Age the stored file so the next touch can only move mtime forward.
    const aged = statSync(file).mtimeMs - 60_000;
    utimesSync(file, new Date(aged), new Date(aged));

    // resetMetaCache clears the memory source cache; the URL index and the
    // variant file survive it, so the restart read never reaches upstream.
    resetMetaCache();
    const second = await fetchProviderArtwork(url, { width: 400 });
    assert.equal(upstreamCount, 1);
    assert.equal(second.contentType, "image/webp");
    assert.deepEqual([...second.bytes], [...first.bytes]);
    assert.ok(statSync(file).size > 0);
    assert.ok(statSync(file).mtimeMs > aged, "disk hit must touch the file");
  } finally {
    await fixture.close();
  }
});

test("artwork store: a sharp failure degrades to the source bytes and writes nothing", async () => {
  const sourceHash = createHash("sha256").update(NOT_AN_IMAGE).digest("hex");
  let upstreamCount = 0;
  const fixture = await startFixture((req, res) => {
    if (req.url === "/corrupt.png") {
      upstreamCount++;
      sendBytes(res, 200, NOT_AN_IMAGE, "image/png");
      return;
    }
    sendBytes(res, 404, "nope", "text/plain");
  });
  try {
    // The corrupt bytes pass the content-type and byte-cap layers and then
    // fail sharp; the named console.error line is expected, so quiet it.
    const quiet = mock.method(console, "error", () => {});
    try {
      const result = await fetchProviderArtwork(
        `${fixture.origin}/corrupt.png`,
        { width: 400 },
      );
      assert.deepEqual([...result.bytes], [...NOT_AN_IMAGE]);
      assert.equal(result.contentType, "image/png");
      assert.equal(result.hash, sourceHash);
      // Degrade serves the source untouched and must never fabricate image
      // bytes or leave a zero-byte file behind.
      assert.equal(existsSync(artworkStorePath(sourceHash, 400)), false);
      assert.equal(upstreamCount, 1);
    } finally {
      quiet.mock.restore();
    }
  } finally {
    await fixture.close();
  }
});

test("artwork width guard: only ladder widths are accepted", async () => {
  let upstreamCount = 0;
  const fixture = await startFixture((_req, res) => {
    upstreamCount++;
    sendBytes(res, 200, PNG_BYTES, "image/png");
  });
  try {
    const badWidth: number = 333;
    await assert.rejects(
      fetchProviderArtwork(`${fixture.origin}/any.png`, {
        width: badWidth as 200,
      }),
      (err: unknown) => {
        assertProviderError(err, 400, "invalid_artwork_width");
        return true;
      },
    );
    // The guard fires before any network traffic.
    assert.equal(upstreamCount, 0);
  } finally {
    await fixture.close();
  }
});

test("tpdb filmography pages the canonical performer route and rejects mixed filters", async () => {
  const restore = setEnv({ TPDB_API_TOKEN: TPDB_TOKEN });
  const fixture = await startFixture((req, res) => {
    const params = queryOf(req.url ?? "");
    assert.equal(params.get("per_page"), "2");
    if (
      (req.url ?? "").startsWith(`/performers/${CANON_PERFORMER_ID}/movies`)
    ) {
      sendJson(res, 200, {
        data: [
          {
            id: SCENE_ID,
            title: "Filmography Scene",
            posters: {},
            background: {},
            performers: [],
            tags: [],
            scenes: [],
            movies: [],
          },
        ],
        links: { next: null },
        meta: { total: 1 },
      });
      return;
    }
    sendJson(res, 404, {});
  });
  try {
    process.env.TPDB_BASE_URL = fixture.origin;
    const page = await searchCatalog({
      provider: "tpdb",
      kind: "movie",
      performer: CANON_PERFORMER_ID,
      perPage: 2,
    });
    assert.equal(page.total, 1);
    assert.equal(page.items[0]?.reference.id, SCENE_ID);
    await assert.rejects(
      searchCatalog({
        provider: "tpdb",
        kind: "movie",
        performer: CANON_PERFORMER_ID,
        query: "nope",
      }),
      (err: unknown) => {
        assertProviderError(err, 400, "invalid_search");
        return true;
      },
    );
    await assert.rejects(
      searchCatalog({
        provider: "tpdb",
        kind: "movie",
        performer: "not-a-uuid",
      }),
      (err: unknown) => {
        assertProviderError(err, 400, "invalid_reference");
        return true;
      },
    );
  } finally {
    await fixture.close();
    restore();
  }
});

test("stashdb scene search keeps artwork, performer filters, and real counts", async () => {
  const restore = setEnv({ STASHDB_API_KEY: STASH_TOKEN });
  const fixture = await startFixture((_req, res) => {
    sendJson(res, 200, {
      data: {
        queryScenes: {
          count: 5,
          scenes: [
            {
              id: STASH_SCENE_ID,
              title: "S1",
              tags: [],
              performers: [],
              urls: [],
              images: [
                { url: "https://untrusted.example/scene.jpg" },
                {
                  url: "https://stashdb.org/images/1c73ec9e-0643-4564-aae6-441999853fac",
                },
              ],
            },
            { id: MISSING_ID, title: "S2", tags: [], performers: [], urls: [] },
          ],
        },
      },
    });
  });
  try {
    process.env.STASHDB_BASE_URL = fixture.origin;
    const page = await searchCatalog({
      provider: "stashdb",
      kind: "scene",
      performer: STASH_PERFORMER_ID,
      sort: "trending",
      perPage: 2,
    });
    const body = stashBody(fixture, 0);
    const filter = body.variables.f as {
      performers: { value: string[]; modifier: string };
      per_page: number;
    };
    assert.deepEqual(filter.performers, {
      value: [STASH_PERFORMER_ID],
      modifier: "INCLUDES",
    });
    assert.equal(filter.per_page, 2);
    assert.equal(page.total, 5);
    assert.equal(page.totalCountKnown, true);
    assert.equal(page.hasMore, true); // 1*2 < 5
    assert.equal(page.items.length, 2);
    assert.equal(
      page.items[0]?.imageUrl,
      "https://stashdb.org/images/1c73ec9e-0643-4564-aae6-441999853fac",
    );
    assert.equal(page.items[1]?.imageUrl, undefined);
  } finally {
    await fixture.close();
    restore();
  }
});

test("stashdb performer search reports its real count but no continuation (provider cap)", async () => {
  const restore = setEnv({ STASHDB_API_KEY: STASH_TOKEN });
  const fixture = await startFixture((_req, res) => {
    const performers = Array.from({ length: 10 }, (_, i) => {
      const hex = (i + 1).toString(16).padStart(32, "0");
      const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
      return { id, name: `Anna ${i}`, deleted: false, images: [] };
    });
    sendJson(res, 200, {
      data: { searchPerformers: { count: 872, performers } },
    });
  });
  try {
    process.env.STASHDB_BASE_URL = fixture.origin;
    const page = await searchCatalog({
      provider: "stashdb",
      kind: "performer",
      query: "anna",
    });
    const body = stashBody(fixture, 0);
    assert.deepEqual(body.variables.t, "anna");
    assert.equal(page.items.length, 10);
    assert.equal(page.total, 872);
    assert.equal(page.totalCountKnown, true);
    assert.equal(page.hasMore, false); // provider cannot page this endpoint
  } finally {
    await fixture.close();
    restore();
  }
});

test("stashdb performer search drops deleted rows and keeps aliases", async () => {
  const restore = setEnv({ STASHDB_API_KEY: STASH_TOKEN });
  const liveId = "00000000-0000-4000-8000-000000000001";
  const deletedId = "00000000-0000-4000-8000-000000000002";
  const fixture = await startFixture((_req, res) => {
    sendJson(res, 200, {
      data: {
        searchPerformers: {
          count: 2,
          performers: [
            {
              id: liveId,
              name: "Riley Reid",
              deleted: false,
              aliases: ["Paige Riley"],
              images: [],
            },
            {
              id: deletedId,
              name: "Riley Reid",
              deleted: true,
              aliases: [],
              images: [],
            },
          ],
        },
      },
    });
  });
  try {
    process.env.STASHDB_BASE_URL = fixture.origin;
    const page = await searchCatalog({
      provider: "stashdb",
      kind: "performer",
      query: "riley reid",
    });
    assert.match(stashBody(fixture, 0).query, /performers \{[^}]*\baliases\b/);
    assert.deepEqual(
      page.items.map((d) => d.reference.id),
      [liveId],
    );
    assert.deepEqual(page.items[0]?.aliases, ["Paige Riley"]);
  } finally {
    await fixture.close();
    restore();
  }
});

// --- status / verification / not-configured ---

test("provider status verifies one cheap authenticated call; missing keys are not-configured", async () => {
  const restore = setEnv({
    TPDB_API_TOKEN: TPDB_TOKEN,
    STASHDB_API_KEY: STASH_TOKEN,
  });
  const fixture = await startFixture((req, res) => {
    if (req.url === "/user") {
      sendJson(res, 200, { data: { id: 136293, name: "Skare", roles: [] } });
      return;
    }
    sendJson(res, 200, {
      data: {
        me: {
          id: "01a08c89-631e-77fb-b770-ebd7dd304b14",
          name: "skare",
          roles: ["READ"],
        },
      },
    });
  });
  try {
    process.env.TPDB_BASE_URL = fixture.origin;
    process.env.STASHDB_BASE_URL = fixture.origin;
    const tpdb = await getProviderStatus("tpdb");
    assert.deepEqual(tpdb, {
      provider: "tpdb",
      configured: true,
      verified: true,
      account: "Skare",
    });
    assert.equal(fixture.log[0]?.headers.authorization, `Bearer ${TPDB_TOKEN}`);

    const stash = await getProviderStatus("stashdb");
    assert.deepEqual(stash, {
      provider: "stashdb",
      configured: true,
      verified: true,
      account: "skare",
    });
    assert.equal(fixture.log[1]?.headers.apikey, STASH_TOKEN);
  } finally {
    await fixture.close();
    restore();
  }

  const noKeys = setEnv({});
  try {
    assert.deepEqual(await getProviderStatus("tpdb"), {
      provider: "tpdb",
      configured: false,
    });
    assert.deepEqual(await getProviderStatus("stashdb"), {
      provider: "stashdb",
      configured: false,
    });
    await assert.rejects(
      searchCatalog({ provider: "tpdb", kind: "movie", query: "x" }),
      (err: unknown) => {
        assertProviderError(err, 503, "provider_not_configured");
        return true;
      },
    );
    await assert.rejects(
      getCatalogDetail({
        provider: "stashdb",
        kind: "scene",
        id: STASH_SCENE_ID,
      }),
      (err: unknown) => {
        assertProviderError(err, 503, "provider_not_configured");
        return true;
      },
    );
    // Empty-string credential is the same honest not-configured condition.
    assert.deepEqual(await getProviderStatus("tpdb"), {
      provider: "tpdb",
      configured: false,
    });
  } finally {
    noKeys();
  }
});

// --- cross-provider performer identity ---

function tpdbPerformerDetailFixture(
  links: { url: string; label?: string }[],
): CatalogDetail {
  return {
    reference: { provider: "tpdb", kind: "performer", id: CANON_PERFORMER_ID },
    title: "Marica Hase",
    credits: [],
    tags: [],
    related: [],
    links,
    aliases: [],
  };
}

test("cross-provider identity uses only explicit provider URLs; scenes stay unlinked", () => {
  const linked = crossProviderLink(
    tpdbPerformerDetailFixture([
      { url: "https://www.indexxx.com/m/marica-hase", label: "Indexxx" },
      {
        url: `https://stashdb.org/performers/${STASH_CROSS_ID}`,
        label: "StashDB",
      },
    ]),
  );
  assert.deepEqual(linked.linked, {
    provider: "stashdb",
    kind: "performer",
    id: STASH_CROSS_ID,
  });
  assert.equal(linked.unlinkedReason, undefined);

  const unlinked = crossProviderLink(
    tpdbPerformerDetailFixture([
      { url: "https://www.indexxx.com/m/marica-hase", label: "Indexxx" },
    ]),
  );
  assert.equal(unlinked.linked, undefined);
  assert.match(unlinked.unlinkedReason ?? "", /StashDB/);

  // A TPDB-lookalike URL must not satisfy a stashdb lookup.
  const wrongProvider = crossProviderLink(
    tpdbPerformerDetailFixture([
      { url: `https://www.theporndb.net/performers/${CANON_PERFORMER_ID}` },
    ]),
  );
  assert.equal(wrongProvider.linked, undefined);

  // Movies and scenes never link across providers, whatever links the
  // record publishes; the reason must say that truthfully for both kinds.
  const expectedMediaReason =
    "performers and studios link only through provider-published URLs; movies and scenes are never linked across providers";
  const mediaDetail = (kind: "movie" | "scene"): CatalogDetail => ({
    reference: { provider: "tpdb", kind, id: MOVIE_ID },
    title: "Media",
    credits: [],
    tags: [],
    related: [],
    links: [{ url: `https://stashdb.org/performers/${STASH_CROSS_ID}` }],
    aliases: [],
  });
  assert.equal(
    crossProviderLink(mediaDetail("movie")).unlinkedReason,
    expectedMediaReason,
  );
  assert.equal(
    crossProviderLink(mediaDetail("scene")).unlinkedReason,
    expectedMediaReason,
  );
});

// Property: cross-provider link output is total, xor-shaped, and honors the
// provider-opposite/lowercase-uuid contract; movies and scenes never link.
test("property: crossProviderLink emits exactly one of linked/unlinkedReason with the opposite provider", () => {
  // Uppercase exactly the hex letters a-f: digits have no case, and a
  // "sometimes uppercase" generator that changed nothing would let a
  // lowercasing regression in identity-links ship green.
  // Independent mirror of the published counterpart URL shapes (the host +
  // bucket + uuid, or TPDB /sites/<slug> studio form) so the oracle can
  // demand a link when the generator builds one — the one-way check
  // ("when linked, it is well-formed") passed a function that never linked.
  const counterpartShapeRe =
    /^https:\/\/(?:www\.)?(theporndb\.net|stashdb\.org)\/(performers|studios)\/([0-9a-f-]{36})\/?$/i;
  const uuidShapeRe =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const slugShapeRe =
    /^https:\/\/(?:www\.)?theporndb\.net\/sites\/([a-z0-9][a-z0-9-]{0,63})\/?$/i;
  const isCounterpartUrl = (
    provider: string,
    kind: string,
    url: string,
  ): boolean => {
    const m = counterpartShapeRe.exec(url);
    if (m !== null) {
      const urlProvider = m[1] === "theporndb.net" ? "tpdb" : "stashdb";
      const urlKind = m[2] === "performers" ? "performer" : "studio";
      return (
        urlProvider !== provider &&
        urlKind === kind &&
        uuidShapeRe.test(m[3] ?? "")
      );
    }
    if (slugShapeRe.test(url))
      return provider === "stashdb" && kind === "studio";
    return false;
  };
  const linkArb = fc.oneof(
    // Valid counterpart performer/studio uuid URLs, sometimes uppercase hex.
    fc
      .record({
        host: fc.constantFrom(
          "theporndb.net",
          "www.theporndb.net",
          "stashdb.org",
          "www.stashdb.org",
        ),
        bucket: fc.constantFrom("performers", "studios"),
        id: fc.uuid(),
        upper: fc.boolean(),
        slash: fc.option(fc.constant("/"), { nil: "" }),
      })
      .map(
        (p) =>
          `https://${p.host}/${p.bucket}/${
            p.upper ? p.id.replace(/[a-f]/g, (c) => c.toUpperCase()) : p.id
          }${p.slash}`,
      ),
    fc
      .string({ minLength: 1, maxLength: 40 })
      .map(
        (s) =>
          `https://theporndb.net/sites/${s.replace(/[^a-z0-9-]/g, "a") || "site"}`,
      ),
    // Junk arms that must never satisfy the link regexes.
    fc.uuid().map((id) => `http://x.example/p/${id}`),
    fc.uuid().map((id) => `/performers/${id}`),
    fc.uuid().map((id) => `https://stashdb.org/performers/not-a-uuid-${id}`),
    fc.string({ maxLength: 60 }),
  );

  fc.assert(
    fc.property(
      fc.record({
        provider: fc.constantFrom("tpdb", "stashdb"),
        kind: fc.constantFrom("performer", "studio", "movie", "scene"),
        id: fc.uuid(),
      }),
      fc.array(linkArb, { maxLength: 6 }),
      ({ provider, kind, id }, urls) => {
        const detail: CatalogDetail = {
          reference: { provider, kind, id },
          title: "Generated",
          credits: [],
          tags: [],
          related: [],
          links: urls.map((url) => ({ url })),
          aliases: [],
        };
        const out = crossProviderLink(detail); // pure, must not throw
        const hasLinked = out.linked !== undefined;
        const hasReason = out.unlinkedReason !== undefined;
        assert.notEqual(hasLinked, hasReason); // exactly one of the two
        // Two-way oracle: a generated counterpart URL must produce a link;
        // a record with none must stay unlinked with a reason.
        const expectsLink = urls.some((url) =>
          isCounterpartUrl(provider, kind, url),
        );
        assert.equal(hasLinked, expectsLink);
        if (kind === "movie" || kind === "scene") {
          assert.equal(hasLinked, false);
          return;
        }
        if (out.linked !== undefined) {
          assert.equal(
            out.linked.provider,
            provider === "tpdb" ? "stashdb" : "tpdb",
          );
          assert.equal(out.linked.kind, kind);
          // A /sites/<slug> link keeps its slug as the id (identity-links.ts
          // studio branch); a uuid link yields a lowercased uuid. Both forms
          // are lowercase path-safe tokens; performer links are uuid-only.
          assert.match(
            out.linked.id,
            out.linked.kind === "studio"
              ? /^[a-z0-9][a-z0-9-]{0,63}$/
              : /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
          );
        }
      },
    ),
    { numRuns: 200 },
  );
});

// Property: stashFuzzyDate accepts only {date: ISO, accuracy: DAY|MONTH|YEAR}
// and returns the same date with a lowercased accuracy; everything else is
// undefined and it never throws.
test("property: stashFuzzyDate canonicalizes valid records, rejects everything else", () => {
  const isoDate = fc
    .record({
      year: fc.integer({ min: 1600, max: 2800 }),
      month: fc.integer({ min: 1, max: 12 }),
      day: fc.integer({ min: 1, max: 28 }),
    })
    .map(
      ({ year, month, day }) =>
        `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
    );
  const validArb = fc.record({
    date: isoDate,
    accuracy: fc.constantFrom("DAY", "MONTH", "YEAR"),
  });
  // Type guard, keeps narrowing: the oracle reads date/accuracy only after
  // the shape is checked, mirroring the source's null/object rule.
  const isFuzzyDateShaped = (
    x: unknown,
  ): x is { date?: unknown; accuracy?: unknown } =>
    x !== null && typeof x === "object" && "date" in x && "accuracy" in x;
  const junkArb = fc.oneof(
    fc.constantFrom(null, undefined, 42, "x", true),
    fc.array(fc.integer(), { maxLength: 3 }),
    fc.record({ date: fc.string({ maxLength: 20 }) }),
    fc.record({
      date: isoDate,
      accuracy: fc
        .string({ maxLength: 10 })
        .filter((s) => !["DAY", "MONTH", "YEAR"].includes(s)),
    }),
    // A wrong date beside a valid accuracy: the accuracy check alone would
    // wrongly accept these, so the oracle (and the source) must require
    // isIsoDate. Constant shapes pin the calendar-vs-shape distinction
    // every run; the filtered arm adds breadth.
    fc.record({
      date: fc.constantFrom(
        "2020-99-99",
        "2020-02-30",
        "2020-13-01",
        "2020-1-1",
        "0000-00-00",
        "",
      ),
      accuracy: fc.constantFrom("DAY", "MONTH", "YEAR"),
    }),
    fc.record({
      date: fc.string({ maxLength: 20 }).filter((s) => !isIsoDate(s)),
      accuracy: fc.constantFrom("DAY", "MONTH", "YEAR"),
    }),
  );

  fc.assert(
    fc.property(fc.oneof(validArb, junkArb), (v) => {
      const out = stashFuzzyDate(v); // must not throw
      if (
        isFuzzyDateShaped(v) &&
        isIsoDate(v.date) &&
        (v.accuracy === "DAY" ||
          v.accuracy === "MONTH" ||
          v.accuracy === "YEAR")
      ) {
        assert.deepEqual(out, {
          date: v.date,
          accuracy: v.accuracy.toLowerCase(),
        });
      } else {
        assert.equal(out, undefined);
      }
    }),
    { numRuns: 200 },
  );
});

// --- cross-provider studio identity (unified facet rails) ---

// A StashDB studio detail carries its TPDB counterpart only as a
// provider-published theporndb.net URL in links — never a name guess.
function stashStudioDetail(urls: string[]): CatalogDetail {
  return {
    reference: { provider: "stashdb", kind: "studio", id: STASH_CROSS_ID },
    title: "Tushy",
    credits: [],
    tags: [],
    related: [],
    links: urls.map((url) => ({ url })),
    aliases: [],
  };
}

test("studio links resolve both published TPDB URL forms; uuid form wins; absence names the side", () => {
  // Published form one: theporndb.net/studios/<uuid>.
  const byUuid = crossProviderLink(
    stashStudioDetail([`https://theporndb.net/studios/${TPDB_STUDIO_ID}`]),
  );
  assert.deepEqual(byUuid.linked, {
    provider: "tpdb",
    kind: "studio",
    id: TPDB_STUDIO_ID,
  });
  assert.equal(byUuid.unlinkedReason, undefined);

  // Published form two: theporndb.net/sites/<slug>. The slug rides verbatim
  // out of crossProviderLink; studioCounterpart canonicalizes it to the
  // site uuid through the cached TPDB /sites/<slug> read.
  const bySlug = crossProviderLink(
    stashStudioDetail(["https://theporndb.net/sites/tushy"]),
  );
  assert.deepEqual(bySlug.linked, {
    provider: "tpdb",
    kind: "studio",
    id: "tushy",
  });

  // Both published: the durable uuid form wins over the slug alias.
  const both = crossProviderLink(
    stashStudioDetail([
      "https://theporndb.net/sites/tushy",
      `https://theporndb.net/studios/${TPDB_STUDIO_ID}`,
    ]),
  );
  assert.equal(both.linked?.id, TPDB_STUDIO_ID);
  assert.equal(both.linked?.kind, "studio");

  // Only a studio homepage: nothing provider-published to pair with, and
  // the reason names the missing side.
  const unlinked = crossProviderLink(
    stashStudioDetail(["https://www.tushy.com/"]),
  );
  assert.equal(unlinked.linked, undefined);
  assert.match(unlinked.unlinkedReason ?? "", /TPDB/);
});

test("studioCounterpart resolves one stashdb studio per exact url and rejects on upstream failure", async () => {
  const restore = setEnv({
    TPDB_API_TOKEN: TPDB_TOKEN,
    STASHDB_API_KEY: STASH_TOKEN,
  });
  const TPDB_STUDIO_DOWN = "0e1f2a3b-4c5d-4e6f-8a9b-0c1d2e3f4a5b";
  const TPDB_STUDIO_MALFORMED = "1f2a3b4c-5d6e-4f70-9b8c-1d2e3f4a5b6c";
  // Fresh reference id for the slug-fallback phase; fresh ids per phase so
  // the metadata cache cannot serve an earlier phase's answer.
  const TPDB_SITESLUG_ID = "2b3c4d5e-6f70-4a81-9c2d-3e4f5a6b7c8d";
  const STASH_SLUG_STUDIO_ID = "3c4d5e6f-7081-4b92-ad3e-4f5a6b7c8d9e";
  // Publishes a slug no /sites/ row answers: canonicalization must degrade
  // to absent, never publish the slug as an id.
  const STASH_SLUG_MISSING_STUDIO_ID = "4d5e6f70-8192-4a03-be4f-5a6b7c8d9e0f";
  // TPDB side: the reference first reads /sites/<id>; that row's uuid and
  // short_name are what build the two candidate URLs.
  const siteRows: Record<string, Record<string, unknown>> = {
    [TPDB_STUDIO_ID]: {
      uuid: TPDB_STUDIO_ID,
      name: "Tushy",
      short_name: "tushy",
    },
    [TPDB_SITESLUG_ID]: {
      uuid: TPDB_SITESLUG_ID,
      name: "Tushy Raw",
      short_name: "TushyRaw",
    },
    // The slug-form alias of the same site row, answered for the stashdb
    // direction's canonicalization read.
    tushyraw: {
      uuid: TPDB_SITESLUG_ID,
      name: "Tushy Raw",
      short_name: "TushyRaw",
    },
    [TPDB_NETWORK_ID]: {
      uuid: TPDB_NETWORK_ID,
      name: "Blacked",
      short_name: "blacked",
    },
    [MISSING_ID]: { uuid: MISSING_ID, name: "Missing", short_name: "missing" },
    [TPDB_STUDIO_DOWN]: { uuid: TPDB_STUDIO_DOWN, name: "Down" },
    [TPDB_STUDIO_MALFORMED]: {
      uuid: TPDB_STUDIO_MALFORMED,
      name: "Malformed",
    },
  };
  const stashStudios: Record<string, Record<string, unknown>[]> = {
    [`https://theporndb.net/studios/${TPDB_STUDIO_ID}`]: [
      {
        id: STASH_CROSS_ID,
        name: "Tushy",
        deleted: false,
        // The winner publishes the queried candidate itself; stored case and
        // trailing slash still match — the documented normalization.
        urls: [
          {
            url: `HTTPS://ThePornDB.NET/Studios/${TPDB_STUDIO_ID.toUpperCase()}/`,
          },
        ],
      },
    ],
    [`https://theporndb.net/studios/${TPDB_SITESLUG_ID}`]: [],
    [`https://theporndb.net/sites/tushyraw`]: [
      {
        id: STASH_SLUG_STUDIO_ID,
        name: "Tushy Raw",
        deleted: false,
        urls: [{ url: "https://theporndb.net/sites/tushyraw" }],
      },
    ],
    // The live sites/blacked case: one stored URL claimed by TWO studios —
    // ambiguity is refused, never guessed, and the slug candidate is still
    // tried before giving up.
    [`https://theporndb.net/studios/${TPDB_NETWORK_ID}`]: [
      {
        id: STASH_CROSS_ID,
        name: "Blacked",
        deleted: false,
        urls: [{ url: `https://theporndb.net/studios/${TPDB_NETWORK_ID}` }],
      },
      {
        id: STASH_DELETED_STUDIO_ID,
        name: "Adult Time x Blacked",
        deleted: false,
        urls: [{ url: `https://theporndb.net/studios/${TPDB_NETWORK_ID}` }],
      },
    ],
  };
  const queried: string[] = [];
  let fail = false;
  let malformed = false;
  const tpdbFixture = await startFixture((req, res) => {
    const row = siteRows[(req.url ?? "").replace(/^\/sites\//, "")];
    if (row === undefined) return sendJson(res, 404, {});
    sendJson(res, 200, { data: row });
  });
  const fixture = await startFixture((_req, res, body) => {
    const parsed = JSON.parse(body) as {
      query: string;
      variables?: { url?: string; input?: { url?: string } };
    };
    // The stashdb direction reads studio details (findStudio) and must never
    // run queryStudios candidates; the exact-shape asserts below hold only
    // for queryStudios.
    if (parsed.query.includes("findStudio")) {
      const wanted = (parsed.variables as { id?: string } | undefined)?.id;
      const record =
        wanted === STASH_SLUG_STUDIO_ID
          ? {
              id: STASH_SLUG_STUDIO_ID,
              name: "Tushy Raw",
              deleted: false,
              urls: [{ url: "https://theporndb.net/sites/tushyraw" }],
              images: [],
              parent: null,
              child_studios: [],
            }
          : wanted === STASH_SLUG_MISSING_STUDIO_ID
            ? {
                id: STASH_SLUG_MISSING_STUDIO_ID,
                name: "Missing Slug Studio",
                deleted: false,
                urls: [{ url: "https://theporndb.net/sites/no-such-slug" }],
                images: [],
                parent: null,
                child_studios: [],
              }
            : null;
      return sendJson(res, 200, { data: { findStudio: record } });
    }
    assert.ok(parsed.query.includes("queryStudios"));
    assert.ok(parsed.query.includes("per_page: 5"));
    const url = parsed.variables?.url ?? parsed.variables?.input?.url ?? "";
    queried.push(url);
    if (fail) return sendJson(res, 500, {});
    if (malformed) {
      return sendJson(res, 200, { data: { queryStudios: { rows: 1 } } });
    }
    sendJson(res, 200, {
      data: { queryStudios: { studios: stashStudios[url] ?? [] } },
    });
  });
  try {
    process.env.TPDB_BASE_URL = tpdbFixture.origin;
    process.env.STASHDB_BASE_URL = fixture.origin;
    // Hit: the site row's uuid form matches exactly one studio — the one
    // whose own urls carry the candidate (any stored case or slash form).
    const hit = await studioCounterpart({
      provider: "tpdb",
      kind: "studio",
      id: TPDB_STUDIO_ID,
    });
    assert.deepEqual(hit, {
      provider: "stashdb",
      kind: "studio",
      id: STASH_CROSS_ID,
    });
    // Slug fallback: the uuid form misses, the short_name form built from
    // the same site row resolves — both candidates queried, in that order.
    const bySlug = await studioCounterpart({
      provider: "tpdb",
      kind: "studio",
      id: TPDB_SITESLUG_ID,
    });
    assert.deepEqual(bySlug, {
      provider: "stashdb",
      kind: "studio",
      id: STASH_SLUG_STUDIO_ID,
    });
    // Ambiguity on the uuid form still walks to the slug form before
    // refusing: undefined, never a guess.
    const ambiguous = await studioCounterpart({
      provider: "tpdb",
      kind: "studio",
      id: TPDB_NETWORK_ID,
    });
    assert.equal(ambiguous, undefined);

    // Zero matches stays authoritative absence.
    assert.equal(
      await studioCounterpart({
        provider: "tpdb",
        kind: "studio",
        id: MISSING_ID,
      }),
      undefined,
    );

    // Deliberate contract flip (fix(discover)): a stashdb outage during the
    // lookup is a failed read, not absence — the AppError propagates so
    // resolveLinked records the dead side beside the tiles instead of
    // silently dropping the tile's cross-provider link. Absence stays "the
    // lookup finished and nothing published". Fresh ids per phase so the
    // metadata cache cannot serve a stale hit over the scripted failure.
    fail = true;
    await assert.rejects(
      studioCounterpart({
        provider: "tpdb",
        kind: "studio",
        id: TPDB_STUDIO_DOWN,
      }),
      (err: unknown) => {
        assertProviderError(err, 502, "upstream_unavailable", 500);
        return true;
      },
    );
    fail = false;
    // A populated-but-malformed queryStudios document is still a completed
    // lookup: the structural guard reads the non-array studio list as zero
    // hits, so every candidate is walked and the answer stays undefined.
    malformed = true;
    assert.equal(
      await studioCounterpart({
        provider: "tpdb",
        kind: "studio",
        id: TPDB_STUDIO_MALFORMED,
      }),
      undefined,
    );

    // StashDB → TPDB: a record publishing only the /sites/<slug> form has
    // its slug id canonicalized to the site uuid through the cached site
    // row — the shape every tile id and comparison speaks. No queryStudios
    // candidate runs for this direction (the queried pin below proves it),
    // and a slug no site row answers degrades to absent, never to the slug.
    assert.deepEqual(
      await studioCounterpart({
        provider: "stashdb",
        kind: "studio",
        id: STASH_SLUG_STUDIO_ID,
      }),
      { provider: "tpdb", kind: "studio", id: TPDB_SITESLUG_ID },
    );
    assert.equal(
      await studioCounterpart({
        provider: "stashdb",
        kind: "studio",
        id: STASH_SLUG_MISSING_STUDIO_ID,
      }),
      undefined,
    );

    // Candidate order across every phase: uuid form first, slug form
    // second, one query per candidate, stop at the first hit.
    assert.deepEqual(queried, [
      `https://theporndb.net/studios/${TPDB_STUDIO_ID}`,
      `https://theporndb.net/studios/${TPDB_SITESLUG_ID}`,
      `https://theporndb.net/sites/tushyraw`,
      `https://theporndb.net/studios/${TPDB_NETWORK_ID}`,
      `https://theporndb.net/sites/blacked`,
      `https://theporndb.net/studios/${MISSING_ID}`,
      `https://theporndb.net/sites/missing`,
      `https://theporndb.net/studios/${TPDB_STUDIO_DOWN}`,
      `https://theporndb.net/studios/${TPDB_STUDIO_MALFORMED}`,
    ]);
    assertNoHandlerErrors(fixture);
  } finally {
    await tpdbFixture.close();
    await fixture.close();
    restore();
  }
});

// --- cross-provider tag pairing (label equality, not identity) ---

test("tagCounterpart pairs only exact normalized names and rejects on upstream failure", async () => {
  // A tag is a label, not an entity: the one documented pairing exception is
  // exact normalized-name equality — case, spacing, and separators fold.
  assert.equal(normalizeFacetName("All Sex"), "allsex");
  assert.equal(normalizeFacetName("all-sex"), "allsex");

  const restore = setEnv({ STASHDB_API_KEY: STASH_TOKEN });
  let fail = false;
  const stashFixture = await startFixture((_req, res, body) => {
    const parsed = JSON.parse(body) as { query?: string };
    assert.ok(parsed.query?.includes("queryTags"));
    if (fail) return sendJson(res, 500, {});
    // The complete listing answers every read; pairing filters to exact
    // normalized equality, so "All Sex" matches "all-sex" while "Anal"
    // matches neither "Anal Creampie" nor anything else here.
    sendJson(res, 200, {
      data: {
        queryTags: {
          count: 2,
          tags: [
            { id: STASH_TAG_ID, name: "Anal Creampie" },
            { id: STASH_CROSS_ID, name: "all-sex" },
          ],
        },
      },
    });
  });
  let paired: TagReference | undefined;
  try {
    process.env.STASHDB_BASE_URL = stashFixture.origin;
    paired = await tagCounterpart("tpdb", "All Sex");
    // native:true now rides every reference (fix(browse): uuid-less
    // exact-label matches report native:false instead of vanishing).
    assert.deepEqual(paired, {
      provider: "stashdb",
      id: STASH_CROSS_ID,
      native: true,
    });

    // Near-misses only: normalization never bends "Anal" into a longer name.
    assert.equal(await tagCounterpart("tpdb", "Anal"), undefined);

    fail = true;
    // Cold cache: the memo would otherwise answer the next read and the
    // scripted outage would never be reached.
    resetMetaCache();
    // Deliberate contract flip (fix(browse)): a failed lookup now throws so
    // callers record the outage instead of reading it as absence; absence
    // stays "a successful search with no exact normalized match".
    await assert.rejects(tagCounterpart("tpdb", "Asian"), (err: unknown) => {
      assertProviderError(err, 502, "upstream_unavailable", 500);
      return true;
    });
    assertNoHandlerErrors(stashFixture);
  } finally {
    await stashFixture.close();
    restore();
  }

  // Reverse direction: the same equality rule, the other provider's rows.
  const restore2 = setEnv({ TPDB_API_TOKEN: TPDB_TOKEN });
  const tpdbFixture = await startFixture((req, res) => {
    const params = queryOf(req.url ?? "");
    assert.equal(params.get("page"), "1");
    // The term-less listing holds every row: "all-sex" carries a uuid-less
    // row beside the UUID row (the UUID stays the preferred native
    // counterpart); "legacy" holds a uuid-less row only — deliberate
    // contract flip (fix(browse)): the label exists, so the reference
    // reports native:false with no id; undefined would claim an absence
    // the provider never showed.
    sendJson(res, 200, {
      data: [
        { id: 70, uuid: TPDB_TAG_A, name: "All Sex" },
        { id: 306, name: "All Sex" },
        { id: 305, name: "Legacy" },
      ],
      links: { next: null },
    });
  });
  try {
    process.env.TPDB_BASE_URL = tpdbFixture.origin;
    assert.deepEqual(await tagCounterpart("stashdb", "all-sex"), {
      provider: "tpdb",
      id: TPDB_TAG_A,
      native: true,
    });
    assert.deepEqual(await tagCounterpart("stashdb", "legacy"), {
      provider: "tpdb",
      native: false,
    });
  } finally {
    await tpdbFixture.close();
    restore2();
  }
});

test("tagCounterpart falls back to the native search when the listing walk was capped", async () => {
  // A capped or contradicted walk reports complete:false: its rows cannot
  // prove absence, because the label may sit below the walk cap. The
  // provider's native exact-term search does not depend on the walk, so it
  // must decide pairing in that case (regression: d0c1a42 read the capped
  // listing as an honest absence and dropped the whole browse side).
  const restore = setEnv({ TPDB_API_TOKEN: TPDB_TOKEN });
  const seenQs: string[] = [];
  const tpdbFixture = await startFixture((req, res) => {
    const params = queryOf(req.url ?? "");
    const q = params.get("q");
    if (q !== null) {
      // The native relevance search reaches below the walk cap: the exact
      // label lives only here, never in the listing's rows.
      seenQs.push(q);
      sendJson(res, 200, {
        data:
          q === "Deep Anal"
            ? [{ id: 71, uuid: TPDB_TAG_A, name: "Deep Anal" }]
            : [],
        links: { next: null },
      });
      return;
    }
    // Term-less listing: page 1 holds only an unrelated row and keeps a
    // next link; the next page is rows-less beside a next link — the walk's
    // own end signal contradicts the empty page, so complete comes back
    // false (catalogTagListing's rows-less-page rule).
    if (params.get("page") === "1") {
      sendJson(res, 200, {
        data: [{ id: 80, uuid: STASH_TAG_ID, name: "Unrelated" }],
        links: { next: "https://tpdb.example/tags?page=2" },
      });
      return;
    }
    sendJson(res, 200, {
      data: [],
      links: { next: "https://tpdb.example/tags?page=3" },
    });
  });
  try {
    process.env.TPDB_BASE_URL = tpdbFixture.origin;
    // The capped listing lacks the label; the native search still pairs it.
    assert.deepEqual(await tagCounterpart("stashdb", "Deep Anal"), {
      provider: "tpdb",
      id: TPDB_TAG_A,
      native: true,
    });
    // The fallback is the native search, not a re-read of the capped rows:
    // exactly one q read, with the caller's term.
    assert.deepEqual(seenQs, ["Deep Anal"]);
    // Absence after the fallback is honest: the native search ran and came
    // back without the label.
    assert.equal(await tagCounterpart("stashdb", "Missing Label"), undefined);
    assert.deepEqual(seenQs, ["Deep Anal", "Missing Label"]);
  } finally {
    await tpdbFixture.close();
    restore();
  }
});

// --- reference validation ---

test("catalog references are validated before any upstream call", async () => {
  await assert.rejects(
    getCatalogDetail({ provider: "tpdb", kind: "movie", id: "not-a-uuid" }),
    (err: unknown) => {
      assertProviderError(err, 400, "invalid_reference");
      return true;
    },
  );
  await assert.rejects(
    getCatalogDetail({ provider: "stashdb", kind: "movie", id: MOVIE_ID }),
    (err: unknown) => {
      assertProviderError(err, 400, "invalid_reference");
      return true;
    },
  );
});

// --- TPDB studio (sites) search and detail ---

function tpdbSiteRow(): Record<string, unknown> {
  return {
    uuid: TPDB_STUDIO_ID,
    id: TPDB_STUDIO_NUMERIC,
    parent_id: TPDB_STUDIO_NUMERIC,
    network_id: TPDB_STUDIO_NUMERIC,
    name: "Vixen",
    short_name: "vixen",
    url: "https://vixen.com",
    description: "Part of a network.",
    logo: "https://cdn.theporndb.net/sites/aa/logo.png",
    favicon: null,
    poster: "https://cdn.theporndb.net/sites/aa/poster.png",
    network: { uuid: TPDB_NETWORK_ID, id: 36826, name: "Vixen Media Group" },
    parent: null,
  };
}

test("tpdb studio search and detail map sites rows with provider-supplied parents", async () => {
  const restore = setEnv({ TPDB_API_TOKEN: TPDB_TOKEN });
  const fixture = await startFixture((req, res) => {
    if ((req.url ?? "").startsWith("/sites?")) {
      sendJson(res, 200, {
        data: [
          tpdbSiteRow(),
          {
            // Studio-CDN logo only, no parent rows: artwork dropped, no
            // parent relationship invented.
            uuid: TPDB_NETWORK_ID,
            id: 36826,
            name: "Gamma Studio",
            logo: "https://images02-openlife.gammacdn.com/logo.png",
            poster: null,
            network: null,
            parent: null,
          },
        ],
        links: { next: null },
        meta: { total: 10000 }, // cap value must stay suppressed
      });
      return;
    }
    if (req.url === `/sites/${TPDB_STUDIO_ID}`) {
      sendJson(res, 200, { data: tpdbSiteRow() });
      return;
    }
    sendJson(res, 404, {});
  });
  try {
    process.env.TPDB_BASE_URL = fixture.origin;
    const page = await searchCatalog({
      provider: "tpdb",
      kind: "studio",
      query: "vixen",
      perPage: 12,
    });
    const params = queryParams(fixture, 0);
    assert.equal(params.get("q"), "vixen");
    assert.equal(params.get("per_page"), "12");
    assert.equal(page.kind, "studio");
    assert.equal(page.total, undefined); // 10000 cap never surfaces as real
    assert.equal(page.totalCountKnown, false);
    const item = page.items[0];
    assert.deepEqual(item?.reference, {
      provider: "tpdb",
      kind: "studio",
      id: TPDB_STUDIO_ID,
    });
    assert.equal(item?.title, "Vixen");
    assert.equal(
      item?.imageUrl,
      "https://cdn.theporndb.net/sites/aa/poster.png",
    );
    // Posters are the hero artwork; the logo is the studio's own brand mark,
    // and the provider publishes both separately.
    assert.equal(item?.logoUrl, "https://cdn.theporndb.net/sites/aa/logo.png");
    assert.deepEqual(item?.studio, {
      name: "Vixen Media Group",
      reference: { provider: "tpdb", kind: "studio", id: TPDB_NETWORK_ID },
    });
    assert.equal(item?.sourceUrl, "https://vixen.com");
    const gamma = page.items[1];
    assert.equal(gamma?.imageUrl, undefined);
    assert.equal(gamma?.logoUrl, undefined);
    assert.equal(gamma?.studio, undefined);
    assert.equal(JSON.stringify(page).includes("gammacdn"), false);

    const detail = await getCatalogDetail({
      provider: "tpdb",
      kind: "studio",
      id: TPDB_STUDIO_ID,
    });
    assert.ok(detail !== null);
    assert.deepEqual(detail.reference, {
      provider: "tpdb",
      kind: "studio",
      id: TPDB_STUDIO_ID,
    });
    assert.equal(detail.description, "Part of a network.");
    assert.equal(detail.studio?.name, "Vixen Media Group");
    const missing = await getCatalogDetail({
      provider: "tpdb",
      kind: "studio",
      id: MISSING_ID,
    });
    assert.equal(missing, null); // 404 stays authoritative absence
  } finally {
    await fixture.close();
    restore();
  }
});

// --- TPDB studio filter: uuid -> numeric site_id resolution, capped totals ---

test("tpdb studio-filtered movie queries resolve uuid to numeric site_id and keep capped totals suppressed", async () => {
  const restore = setEnv({ TPDB_API_TOKEN: TPDB_TOKEN });
  const fixture = await startFixture((req, res) => {
    if ((req.url ?? "").startsWith(`/sites/${TPDB_STUDIO_ID}`)) {
      sendJson(res, 200, {
        data: { uuid: TPDB_STUDIO_ID, id: TPDB_STUDIO_NUMERIC, name: "Vixen" },
      });
      return;
    }
    if ((req.url ?? "").startsWith("/movies?")) {
      sendJson(res, 200, {
        data: [
          {
            id: SCENE_ID,
            title: "Vixen Movie",
            site: { uuid: TPDB_STUDIO_ID, name: "Vixen" },
            posters: {},
            background: {},
            performers: [],
            tags: [],
            scenes: [],
            movies: [],
          },
        ],
        links: { next: null },
        meta: { total: 10000 }, // even a studio-filtered query can be capped
      });
      return;
    }
    sendJson(res, 404, {});
  });
  try {
    process.env.TPDB_BASE_URL = fixture.origin;
    const page = await searchCatalog({
      provider: "tpdb",
      kind: "movie",
      studio: TPDB_STUDIO_ID,
    });
    const params = queryParams(fixture, 1);
    assert.equal(params.get("site_id"), String(TPDB_STUDIO_NUMERIC));
    assert.equal(page.total, undefined);
    assert.equal(page.totalCountKnown, false);
    assert.equal(page.items[0]?.reference.id, SCENE_ID);
    assert.deepEqual(page.items[0]?.studio, {
      name: "Vixen",
      reference: { provider: "tpdb", kind: "studio", id: TPDB_STUDIO_ID },
    });
  } finally {
    await fixture.close();
    restore();
  }
});

// --- StashDB studio search and findStudio detail ---

test("stashdb studio search and findStudio map studios; absence stays authoritative", async () => {
  const restore = setEnv({ STASHDB_API_KEY: STASH_TOKEN });
  const stashStudioRow = {
    id: STASH_STUDIO_ID,
    name: "Vixen",
    deleted: false,
    urls: [{ url: "https://www.vixen.com/", type: "HOME" }],
    images: [
      {
        url: "https://stashdb.org/images/23b009b5-d781-4940-9877-02a72e4b4c68",
      },
    ],
    parent: { id: STASH_PARENT_STUDIO_ID, name: "Vixen Media Group" },
  };
  const fixture = await startFixture((_req, res, body) => {
    const parsed = JSON.parse(body) as {
      query: string;
      variables: { t?: string; id?: string };
    };
    const vars = parsed.variables ?? {};
    if (parsed.query.includes("searchStudio")) {
      assert.equal(vars.t, "vixen");
      sendJson(res, 200, {
        data: {
          searchStudio: [
            stashStudioRow,
            // deleted studios never surface
            {
              id: MISSING_ID,
              name: "Ghost Studio",
              deleted: true,
              urls: [],
              images: [],
              parent: null,
            },
          ],
        },
      });
      return;
    }
    if (vars.id === MISSING_ID) {
      sendJson(res, 200, { data: { findStudio: null } });
      return;
    }
    if (vars.id === STASH_DELETED_STUDIO_ID) {
      sendJson(res, 200, {
        data: {
          findStudio: {
            ...stashStudioRow,
            id: STASH_DELETED_STUDIO_ID,
            deleted: true,
          },
        },
      });
      return;
    }
    sendJson(res, 200, { data: { findStudio: stashStudioRow } });
  });
  try {
    process.env.STASHDB_BASE_URL = fixture.origin;
    const page = await searchCatalog({
      provider: "stashdb",
      kind: "studio",
      query: "vixen",
    });
    assert.equal(page.kind, "studio");
    assert.equal(page.items.length, 1); // deleted search row skipped
    assert.deepEqual(page.items[0]?.reference, {
      provider: "stashdb",
      kind: "studio",
      id: STASH_STUDIO_ID,
    });
    assert.equal(
      page.items[0]?.imageUrl,
      "https://stashdb.org/images/23b009b5-d781-4940-9877-02a72e4b4c68",
    );
    assert.deepEqual(page.items[0]?.studio, {
      name: "Vixen Media Group",
      reference: {
        provider: "stashdb",
        kind: "studio",
        id: STASH_PARENT_STUDIO_ID,
      },
    });
    // searchStudio exposes no count: unknown, never faked
    assert.equal(page.total, undefined);
    assert.equal(page.totalCountKnown, false);
    assert.equal(page.hasMore, false);

    const detail = await getCatalogDetail({
      provider: "stashdb",
      kind: "studio",
      id: STASH_STUDIO_ID,
    });
    assert.ok(detail !== null);
    assert.equal(detail.links[0]?.label, "HOME");
    assert.equal(
      await getCatalogDetail({
        provider: "stashdb",
        kind: "studio",
        id: MISSING_ID,
      }),
      null,
    );
    assert.equal(
      await getCatalogDetail({
        provider: "stashdb",
        kind: "studio",
        id: STASH_DELETED_STUDIO_ID,
      }),
      null,
    );
  } finally {
    await fixture.close();
    restore();
  }
});

// --- tag lookup: provider-native ids only ---

test("tag lookup serves the cached listing, keeps provider-native ids, and falls back to the native search for empty folds", async () => {
  const restore = setEnv({ TPDB_API_TOKEN: TPDB_TOKEN });
  let nativeReads = 0;
  const tpdbFixture = await startFixture((req, res) => {
    const params = queryOf(req.url ?? "");
    // Only a term whose fold is empty (no Latin letters or digits) still
    // reaches the native search; every other term reads the term-less
    // listing the picker's search is served from.
    if (params.has("q")) {
      nativeReads += 1;
      assert.equal(params.get("q"), "日本");
      sendJson(res, 200, {
        data: [{ id: 73, uuid: TPDB_TAG_B, name: "日本語タグ" }],
      });
      return;
    }
    assert.equal(params.get("per_page"), "100");
    sendJson(res, 200, {
      data: [
        { id: 70, uuid: TPDB_TAG_A, name: "Anal" },
        {
          id: 74,
          uuid: "0a4b7c1e-5f2d-4e8a-9b3c-6d1e2f4a5b6c",
          name: "Unanalyzed",
        },
      ],
      links: { next: null },
    });
  });
  let tpdbTags: { id: string; name: string }[];
  try {
    process.env.TPDB_BASE_URL = tpdbFixture.origin;
    // Warm the listing first: the folded-substring answer is served from
    // it, while a cold memo goes straight to the native search.
    await warmCatalogTagListing("tpdb");
    tpdbTags = await searchCatalogTags("tpdb", "anal");
    assert.deepEqual(tpdbTags, [
      { id: TPDB_TAG_A, name: "Anal" },
      { id: "0a4b7c1e-5f2d-4e8a-9b3c-6d1e2f4a5b6c", name: "Unanalyzed" },
    ]);
    await assert.rejects(searchCatalogTags("tpdb", "   "), (err: unknown) => {
      assertProviderError(err, 400, "invalid_search");
      return true;
    });
    const jp = await searchCatalogTags("tpdb", "日本");
    assert.deepEqual(jp, [{ id: TPDB_TAG_B, name: "日本語タグ" }]);
    assert.equal(nativeReads, 1);
  } finally {
    await tpdbFixture.close();
    restore();
  }

  const restore2 = setEnv({ STASHDB_API_KEY: STASH_TOKEN });
  const stashFixture = await startFixture((_req, res, body) => {
    const parsed = JSON.parse(body) as { query?: string };
    assert.ok(parsed.query?.includes("queryTags"));
    sendJson(res, 200, {
      data: {
        queryTags: {
          count: 2,
          tags: [
            { id: STASH_TAG_ID, name: "Anal Creampie" },
            { id: "not-a-uuid", name: "Broken" }, // non-UUID dropped
          ],
        },
      },
    });
  });
  try {
    process.env.STASHDB_BASE_URL = stashFixture.origin;
    // The fixture answers only the queryTags listing; warm it so the
    // search below is served from the memo, never from a native read the
    // fixture would refuse.
    await warmCatalogTagListing("stashdb");
    const stashTags = await searchCatalogTags("stashdb", "anal");
    assert.deepEqual(stashTags, [{ id: STASH_TAG_ID, name: "Anal Creampie" }]);
    // provider-native ids are kept verbatim, never mapped across providers
    assert.notEqual(tpdbTags[0]?.id, stashTags[0]?.id);
  } finally {
    await stashFixture.close();
    restore2();
  }
});

// The listing is provider-ordered (StashDB name ascending), so a common
// term can fill the whole cap with substring hits ("Anal Sex", "Group Sex")
// before the exact name ("Sex") ever appears. Ranking must run before the
// cap: exact folded match, then prefix, then the remaining substrings.
test("tag lookup ranks the exact name first even when substring hits fill the cap", async () => {
  const restore = setEnv({ STASHDB_API_KEY: STASH_TOKEN });
  const SEX_ID = "c0c00000-0000-4000-8000-000000000001";
  const WORK_ID = "c0c00000-0000-4000-8000-000000000002";
  const tags = [
    ...Array.from({ length: 60 }, (_, i) => ({
      id: `c0c00000-0000-4000-8000-${String(i + 10).padStart(12, "0")}`,
      name: `Row ${String(i).padStart(2, "0")} sex`,
    })),
    { id: SEX_ID, name: "Sex" },
    { id: WORK_ID, name: "Sex Work" },
  ];
  const fixture = await startFixture((_req, res, body) => {
    const parsed = JSON.parse(body) as { query?: string };
    assert.ok(parsed.query?.includes("queryTags"));
    sendJson(res, 200, { data: { queryTags: { count: tags.length, tags } } });
  });
  try {
    process.env.STASHDB_BASE_URL = fixture.origin;
    // The cold keystroke answers natively; the ranked listing rule runs
    // once the background warm has landed, so join it first.
    await warmCatalogTagListing("stashdb");
    const found = await searchCatalogTags("stashdb", "sex");
    assert.deepEqual(found[0], { id: SEX_ID, name: "Sex" });
    assert.deepEqual(found[1], { id: WORK_ID, name: "Sex Work" });
    assert.equal(found[2]?.name, "Row 00 sex");
    assert.equal(found.length, 50);
  } finally {
    await fixture.close();
    restore();
  }
});

// --- the two listing windows: suggestions month-long, expansion one hour ---

test("the picker serves a month-old listing while expansion re-walks past its one-hour window", async () => {
  const restore = setEnv({ TPDB_API_TOKEN: TPDB_TOKEN });
  const TAG_A = "1b7c3e9a-2d4f-4c6b-8a0e-5f1d2c3b4a5c";
  const TAG_B = "2c8d4f0b-3e5a-4d7c-9b1f-6a2e3d4c5b6d";
  let walks = 0;
  let rows: { id: number; uuid?: string; name: string }[] = [
    { id: 11, uuid: TAG_A, name: "Alpha" },
  ];
  const fixture = await startFixture((req, res) => {
    const url = new URL(req.url ?? "/", "http://fixture.test");
    if (url.pathname === "/tags") {
      if (url.searchParams.has("page")) walks += 1;
      return sendJson(res, 200, { data: rows, links: { next: null } });
    }
    sendJson(res, 404, {});
  });
  const realNow = Date.now;
  try {
    process.env.TPDB_BASE_URL = fixture.origin;
    // Cold memo: the keystroke answers from the native relevance search
    // without waiting for the walk; the walk runs in the background and
    // serves the folded-substring listing from the next keystroke on.
    assert.deepEqual(await searchCatalogTags("tpdb", "alpha"), [
      { id: TAG_A, name: "Alpha" },
    ]);
    // The background warm may finish before the native read does (fast
    // fixture), so the walk count is pinned only once the warm is joined.
    await warmCatalogTagListing("tpdb");
    assert.equal(walks, 1); // the background warm was the one listing walk
    // Two hours in: the expansion-grade window has expired, so the
    // expansion re-walks the listing — while the picker keeps serving the
    // memo without a read.
    Date.now = () => realNow() + 2 * 60 * 60_000;
    const expanded = await expandCatalogTagTerm("tpdb", "alpha");
    assert.deepEqual(expanded.ids, [TAG_A]);
    assert.equal(walks, 2);
    assert.deepEqual(await searchCatalogTags("tpdb", "alpha"), [
      { id: TAG_A, name: "Alpha" },
    ]);
    assert.equal(walks, 2);
    // Thirty-one days in: even the suggestion window has expired, so the
    // keystroke answers natively again and the background re-warm brings
    // the renamed vocabulary to the searches after it — never a stale
    // union.
    rows = [{ id: 12, uuid: TAG_B, name: "Beta" }];
    Date.now = () => realNow() + 31 * 24 * 60 * 60_000;
    assert.deepEqual(await searchCatalogTags("tpdb", "beta"), [
      { id: TAG_B, name: "Beta" },
    ]);
    await warmCatalogTagListing("tpdb");
    assert.equal(walks, 3); // the re-warm is the only new listing walk
    assert.deepEqual(await searchCatalogTags("tpdb", "alpha"), []);
  } finally {
    Date.now = realNow;
    await fixture.close();
    restore();
  }
});

test("a picker miss on a listing past the completeness window falls back to the native search", async () => {
  const restore = setEnv({ TPDB_API_TOKEN: TPDB_TOKEN });
  const TAG_A = "5e0b7c3e-9a2d-4f16-b8a4-1d5f2e3c4b5a";
  const TAG_B = "6f1c8d4f-0b3e-4a27-c9b5-2e6a3f4d5c6b";
  let walks = 0;
  let nativeReads = 0;
  const fixture = await startFixture((req, res) => {
    const url = new URL(req.url ?? "/", "http://fixture.test");
    if (url.pathname === "/tags") {
      if (url.searchParams.has("page")) {
        walks += 1;
        return sendJson(res, 200, {
          data: [{ id: 11, uuid: TAG_A, name: "Alpha" }],
          links: { next: null },
        });
      }
      // The native relevance search sees the tag the provider published
      // after the memoized walk was taken.
      nativeReads += 1;
      return sendJson(res, 200, {
        data: [{ id: 12, uuid: TAG_B, name: "Nova" }],
        links: { next: null },
      });
    }
    sendJson(res, 404, {});
  });
  const realNow = Date.now;
  try {
    process.env.TPDB_BASE_URL = fixture.origin;
    // The cold keystroke answers natively while the walk warms the memo
    // in the background; the walk count is pinned once the warm is joined.
    assert.deepEqual(await searchCatalogTags("tpdb", "alpha"), [
      { id: TAG_B, name: "Nova" },
    ]);
    await warmCatalogTagListing("tpdb");
    assert.equal(walks, 1);
    assert.equal(nativeReads, 1);
    // Two hours in: the memo is past the completeness window but well
    // inside the suggestion window. A miss must not claim absence over the
    // month-old copy — the native search answers. The keystroke also
    // re-walks the aged listing in the background (moved pin: it used to
    // pay no walk), so the browse a pick leads to finds a fresh listing.
    Date.now = () => realNow() + 2 * 60 * 60_000;
    assert.deepEqual(await searchCatalogTags("tpdb", "nova"), [
      { id: TAG_B, name: "Nova" },
    ]);
    await warmCatalogTagListing("tpdb");
    assert.equal(walks, 2);
    assert.equal(nativeReads, 2);
    // Thirty-one days in: even the suggestion window has expired, so the
    // keystroke answers natively again and the background re-warm brings
    // the fresh listing in. The warmed walk's miss then stays honest — no
    // native read pays for an absence the fresh walk proves.
    Date.now = () => realNow() + 31 * 24 * 60 * 60_000;
    assert.deepEqual(await searchCatalogTags("tpdb", "nova"), [
      { id: TAG_B, name: "Nova" },
    ]);
    assert.equal(nativeReads, 3);
    await warmCatalogTagListing("tpdb");
    assert.equal(walks, 3);
    assert.deepEqual(await searchCatalogTags("tpdb", "nova"), []);
    assert.equal(nativeReads, 3);
  } finally {
    Date.now = realNow;
    await fixture.close();
    restore();
  }
});

test("a cold tag search answers from the native search while the listing walk warms in the background", async () => {
  const restore = setEnv({ TPDB_API_TOKEN: TPDB_TOKEN });
  const NATIVE_ID = "3d9e501c-4f6a-4e8b-9c2d-7a3b5c6d8e9f";
  const LISTING_ID = "4e0f612d-5a7b-4f9c-8d3e-8b4c2d3a5b6c";
  const fixture = await startFixture((req, res) => {
    const url = new URL(req.url ?? "/", "http://fixture.test");
    if (url.pathname !== "/tags") return sendJson(res, 404, {});
    // Distinct rows per endpoint: an answer built from the listing walk
    // would name the listing row, so the native answer proves the search
    // never waited on the walk.
    const rows = url.searchParams.has("page")
      ? [{ id: 21, uuid: LISTING_ID, name: "Alpha Listing" }]
      : [{ id: 22, uuid: NATIVE_ID, name: "Alpha Native" }];
    return sendJson(res, 200, { data: rows, links: { next: null } });
  });
  try {
    process.env.TPDB_BASE_URL = fixture.origin;
    const cold = await searchCatalogTags("tpdb", "alpha");
    assert.deepEqual(cold, [{ id: NATIVE_ID, name: "Alpha Native" }]);
    // The background warm landed: the same term now reads the folded
    // substring rule off the complete listing.
    await warmCatalogTagListing("tpdb");
    assert.deepEqual(await searchCatalogTags("tpdb", "alpha"), [
      { id: LISTING_ID, name: "Alpha Listing" },
    ]);
  } finally {
    await fixture.close();
    restore();
  }
});

test("the expansion listing walk is shared, reads pages ahead, and refreshes before its window expires", async () => {
  const restore = setEnv({ STASHDB_API_KEY: STASH_TOKEN });
  const tags = Array.from({ length: 1200 }, (_, i) => ({
    id: `d0d00000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    name: `Tag ${i}`,
  }));
  let reads = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  const fixture = await startFixture((_req, res, body) => {
    const parsed = JSON.parse(body) as { variables?: { p?: number } };
    const p = parsed.variables?.p ?? 1;
    reads += 1;
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    // A real 20 ms hold per page: concurrency is only observable while
    // responses are still open, which no fake clock can drive over HTTP.
    setTimeout(() => {
      inFlight -= 1;
      sendJson(res, 200, {
        data: {
          queryTags: {
            count: tags.length,
            tags: tags.slice((p - 1) * 100, p * 100),
          },
        },
      });
    }, 20);
  });
  const realNow = Date.now;
  const expected = tags
    .filter((t) => t.name.toLowerCase().includes("tag 1"))
    .map((t) => t.id);
  try {
    process.env.STASHDB_BASE_URL = fixture.origin;
    // Two expansions at once (two terms, or a browse beside a counterpart
    // lookup) join one walk: 12 pages, never 24.
    const [a, b] = await Promise.all([
      expandCatalogTagTerm("stashdb", "tag 1"),
      expandCatalogTagTerm("stashdb", "Tag 1"),
    ]);
    assert.deepEqual(a, { ids: expected, dropped: false, complete: true });
    assert.deepEqual(b, a);
    assert.equal(reads, 12);
    // Page 1's count lets the walk read ahead, within the fan-out bound.
    assert.ok(maxInFlight > 1 && maxInFlight <= 5, `in flight ${maxInFlight}`);
    // Forty-five minutes in: still inside the completeness window, so the
    // expansion answers from the memo without waiting on upstream, while a
    // background walk refreshes it ahead of expiry.
    Date.now = () => realNow() + 45 * 60_000;
    assert.deepEqual(await expandCatalogTagTerm("stashdb", "tag 1"), a);
    assert.ok(reads < 24, "the memo answered before the refresh finished");
    await warmCatalogTagListing("stashdb"); // joins the refresh in flight
    assert.equal(reads, 24);
    // The refreshed memo is fresh: the next read pays nothing.
    assert.deepEqual(await expandCatalogTagTerm("stashdb", "tag 1"), a);
    assert.equal(reads, 24);
  } finally {
    Date.now = realNow;
    await fixture.close();
    restore();
  }
});

test("the listing walk stops at the 50-page ceiling and reports the rows incomplete", async () => {
  // A degraded provider serving fewer valid rows per page than requested
  // must not hold the walk open past the documented 50-page bound: the
  // row cap counts validated rows, so one surviving row per page would
  // otherwise keep the walk going for thousands of awaited pages.
  const restoreStash = setEnv({ STASHDB_API_KEY: STASH_TOKEN });
  let stashReads = 0;
  const stash = await startFixture((_req, res, body) => {
    const parsed = JSON.parse(body) as { variables?: { p?: number } };
    const p = parsed.variables?.p ?? 1;
    stashReads += 1;
    // count still claims far more than the row cap, so only a page cap
    // can end this walk.
    sendJson(res, 200, {
      data: {
        queryTags: {
          count: 100_000,
          tags: [
            {
              id: `d0d00000-0000-4000-8000-${String(p).padStart(12, "0")}`,
              name: `Tag ${p}`,
            },
          ],
        },
      },
    });
  });
  try {
    process.env.STASHDB_BASE_URL = stash.origin;
    const stashExpansion = await expandCatalogTagTerm("stashdb", "tag");
    assert.equal(stashReads, 50, `stashdb walk read ${stashReads} pages`);
    assert.equal(stashExpansion.complete, false);
  } finally {
    await stash.close();
    restoreStash();
  }

  // The TPDB walk has no count at all (no meta total here, so the read
  // stays sequential): links.next must not chain past the page cap.
  const restoreTpdb = setEnv({ TPDB_API_TOKEN: TPDB_TOKEN });
  let tpdbReads = 0;
  const tpdb = await startFixture((req, res) => {
    const url = new URL(req.url ?? "/", "http://fixture.test");
    if (url.pathname !== "/tags") return sendJson(res, 404, {});
    const p = Number(url.searchParams.get("page") ?? "1");
    tpdbReads += 1;
    sendJson(res, 200, {
      data: [
        {
          id: 1000 + p,
          uuid: `d0d10000-0000-4000-8000-${String(p).padStart(12, "0")}`,
          name: `Tag ${p}`,
        },
      ],
      links: { next: `https://fixture.test/tags?page=${p + 1}` },
    });
  });
  try {
    process.env.TPDB_BASE_URL = tpdb.origin;
    const tpdbExpansion = await expandCatalogTagTerm("tpdb", "tag");
    assert.equal(tpdbReads, 50, `tpdb walk read ${tpdbReads} pages`);
    assert.equal(tpdbExpansion.complete, false);
  } finally {
    await tpdb.close();
    restoreTpdb();
  }
});

test("25 free-text terms expand over a 10 000-tag listing inside a time budget", async () => {
  // The audit's worst case: every term matches every walked row. Folding
  // each name per term and a linear duplicate scan per match took ~1.1 s
  // of blocked event loop here (one side, Node 24); with one fold per walk
  // and a plain push the whole test, walk included, runs in ~100 ms.
  const restore = setEnv({ STASHDB_API_KEY: STASH_TOKEN });
  const tags = Array.from({ length: 10_000 }, (_, i) => ({
    id: `d0d20000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    name: `Tag ${i}`,
  }));
  const fixture = await startFixture((_req, res, body) => {
    const parsed = JSON.parse(body) as { variables?: { p?: number } };
    const p = parsed.variables?.p ?? 1;
    sendJson(res, 200, {
      data: {
        queryTags: {
          count: tags.length,
          tags: tags.slice((p - 1) * 100, p * 100),
        },
      },
    });
  });
  try {
    process.env.STASHDB_BASE_URL = fixture.origin;
    await warmCatalogTagListing("stashdb"); // the walk is not under test
    const terms = Array.from(
      { length: 25 },
      (_, i) => ["t", "a", "g", "ta", "ag", "tag"][i % 6]!,
    );
    const started = performance.now();
    for (const term of terms) {
      const expansion = await expandCatalogTagTerm("stashdb", term);
      // The walk stops at its 5000-row cap, so every term matches 5000 ids.
      assert.equal(expansion.ids.length, 5000);
      assert.equal(new Set(expansion.ids).size, 5000);
      assert.equal(expansion.complete, false);
    }
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 250, `25 expansions took ${elapsed.toFixed(0)} ms`);
  } finally {
    await fixture.close();
    restore();
  }
});

// A failed walk arms a per-provider cooldown: the picker's keystrokes and
// the refresh-ahead read re-walk nothing until the window passes, so an
// outage is not prolonged by one fresh burst per keystroke. Foreground cold
// reads still try — the named error surfaces — and re-arm the window.
test("a failed listing walk cools the background re-walks down before the next keystroke", async () => {
  const restore = setEnv({ TPDB_API_TOKEN: TPDB_TOKEN });
  const healthyRows = [
    { id: 70, uuid: TPDB_TAG_A, name: "Anna" },
    { id: 194, uuid: TPDB_TAG_B, name: "Annabella" },
  ];
  const expected = {
    ids: [TPDB_TAG_A, TPDB_TAG_B],
    dropped: false,
    complete: true,
  };
  let walkReads = 0;
  // Walk reads start in a held 503; the test releases the first one so the
  // keystroke's background walk can be joined deterministically. The
  // refresh-ahead phase fails with 404: an authoritative status bypasses
  // the stale-on-error fallback, so the walk really fails although the
  // healthy read before it is still in the metadata cache.
  let mode: "held503" | "open503" | "ok" | "open404" = "held503";
  let releaseWalk: () => void = () => {};
  const walkGate = new Promise<void>((resolve) => {
    releaseWalk = resolve;
  });
  const fixture = await startFixture((req, res) => {
    const url = new URL(req.url ?? "/", "http://fixture.test");
    if (url.pathname !== "/tags") return sendJson(res, 404, {});
    // The walk reads the bare listing; the picker's native fallback carries q.
    if (url.searchParams.has("q")) {
      return sendJson(res, 200, {
        data: [],
        links: { next: null },
        meta: { total: 0 },
      });
    }
    walkReads += 1;
    if (mode === "ok") {
      return sendJson(res, 200, {
        data: healthyRows,
        links: { next: null },
        meta: { total: healthyRows.length },
      });
    }
    if (mode === "held503") {
      void walkGate.then(() => sendJson(res, 503, {}));
      return;
    }
    sendJson(res, mode === "open404" ? 404 : 503, {});
  });
  const realNow = Date.now;
  let offsetMs = 0;
  try {
    process.env.TPDB_BASE_URL = fixture.origin;
    Date.now = () => realNow() + offsetMs;
    // Cold memo: the keystroke fires the background walk (held on the gate)
    // and answers from the native search.
    assert.deepEqual(await searchCatalogTags("tpdb", "anna"), []);
    const warm = warmCatalogTagListing("tpdb"); // joins the held walk
    releaseWalk(); // the walk fails with 503 and arms the cooldown
    await warm;
    assert.deepEqual(tagWalkStateForTest("tpdb"), {
      coolingDown: true,
      walkInFlight: false,
    });
    assert.equal(walkReads, 1);
    // The next keystroke inside the cooldown window re-walks nothing.
    assert.deepEqual(await searchCatalogTags("tpdb", "anna"), []);
    assert.deepEqual(tagWalkStateForTest("tpdb"), {
      coolingDown: true,
      walkInFlight: false,
    });
    assert.equal(walkReads, 1);
    // A foreground cold read may still try: the named error surfaces.
    await assert.rejects(
      expandCatalogTagTerm("tpdb", "anna"),
      (err: unknown) => {
        assertProviderError(err, 502, "upstream_unavailable", 503);
        return true;
      },
    );
    assert.equal(walkReads, 2);
    // Past the window the background warm tries again.
    offsetMs = 46_000;
    await warmCatalogTagListing("tpdb");
    assert.equal(walkReads, 3);
    // The provider recovers: a foreground cold read walks and memoizes.
    mode = "ok";
    assert.deepEqual(await expandCatalogTagTerm("tpdb", "anna"), expected);
    assert.equal(walkReads, 4);
    // Thirty-one minutes in, a failure during the refresh-ahead read
    // re-arms the cooldown: the next expansion answers from the memo and
    // starts no background walk.
    offsetMs = 31 * 60_000;
    mode = "open404";
    assert.deepEqual(await expandCatalogTagTerm("tpdb", "anna"), expected);
    await warmCatalogTagListing("tpdb"); // joins the failed refresh-ahead
    assert.equal(walkReads, 5);
    assert.deepEqual(await expandCatalogTagTerm("tpdb", "anna"), expected);
    assert.deepEqual(tagWalkStateForTest("tpdb"), {
      coolingDown: true,
      walkInFlight: false,
    });
    assert.equal(walkReads, 5);
  } finally {
    Date.now = realNow;
    await fixture.close();
    restore();
  }
});

// --- studio and tag filters produce the right upstream query ---

test("studio and tag filters select provider matches, including TPDB cold UUID bookmarks", async () => {
  const restore = setEnv({ TPDB_API_TOKEN: TPDB_TOKEN });
  const tags = [
    { id: 70, uuid: TPDB_TAG_A, name: "Tag A" },
    { id: 194, uuid: TPDB_TAG_B, name: "Tag B" },
  ];
  const movies = [
    { ...tpdbMovieRow(), tags },
    { ...tpdbMovieRow(), id: MOVIE_ID_2, tags: tags.slice(0, 1) },
  ];
  let tagsUnavailable = false;
  const fixture = await startFixture((req, res) => {
    const url = new URL(req.url ?? "/", "http://fixture.test");
    if (url.pathname === `/sites/${TPDB_STUDIO_ID}`) {
      return sendJson(res, 200, {
        data: { uuid: TPDB_STUDIO_ID, id: TPDB_STUDIO_NUMERIC, name: "Vixen" },
      });
    }
    if (url.pathname === "/tags") {
      if (tagsUnavailable) return sendJson(res, 503, {});
      const first = url.searchParams.get("page") === "1";
      return sendJson(res, 200, {
        data: [tags[first ? 0 : 1]],
        links: { next: first ? "https://fixture.test/tags?page=2" : null },
      });
    }
    if (url.pathname === "/movies") {
      const params = url.searchParams;
      if (params.get("site_id") !== String(TPDB_STUDIO_NUMERIC))
        return sendJson(res, 422, {});
      // Mirrors TPDB's deep-object filter: array UUIDs silently match nothing.
      const selected = tags.filter((tag) => params.has(`tags[${tag.id}]`));
      const data =
        selected.length === 0
          ? []
          : movies.filter((movie) => {
              const matches = (tag: (typeof tags)[number]) =>
                movie.tags.some((t) => t.id === tag.id);
              return params.get("tag_and") === "1"
                ? selected.every(matches)
                : selected.some(matches);
            });
      return sendJson(res, 200, {
        data,
        links: { next: null },
        meta: { total: data.length },
      });
    }
    sendJson(res, 404, {});
  });
  try {
    process.env.TPDB_BASE_URL = fixture.origin;
    const any = await searchCatalog({
      provider: "tpdb",
      kind: "movie",
      studio: TPDB_STUDIO_ID,
      tags: [TPDB_TAG_A, TPDB_TAG_B],
    });
    assert.deepEqual(
      any.items.map((item) => item.reference.id),
      [MOVIE_ID, MOVIE_ID_2],
    );
    tagsUnavailable = true; // Normal clicks already know the numeric identity.
    const all = await searchCatalog({
      provider: "tpdb",
      kind: "movie",
      studio: String(TPDB_STUDIO_NUMERIC),
      tagsAll: [TPDB_TAG_A, TPDB_TAG_B],
      sort: "recency",
    });
    assert.deepEqual(
      all.items.map((item) => item.reference.id),
      [MOVIE_ID],
    );
    resetMetaCache();
    await assert.rejects(
      searchCatalog({ provider: "tpdb", kind: "movie", tags: [TPDB_TAG_A] }),
      (err: unknown) => {
        assertProviderError(err, 502, "upstream_unavailable", 503);
        return true;
      },
    );
    tagsUnavailable = false;
    await assert.rejects(
      searchCatalog({ provider: "tpdb", kind: "movie", tags: [MISSING_ID] }),
      (err: unknown) => {
        assertProviderError(err, 400, "invalid_search");
        return true;
      },
    );
  } finally {
    await fixture.close();
    restore();
  }

  const restore2 = setEnv({ STASHDB_API_KEY: STASH_TOKEN });
  const stashFixture = await startFixture((_req, res) => {
    sendJson(res, 200, { data: { queryScenes: { count: 483, scenes: [] } } });
  });
  try {
    process.env.STASHDB_BASE_URL = stashFixture.origin;
    const page = await searchCatalog({
      provider: "stashdb",
      kind: "scene",
      studio: STASH_STUDIO_ID,
      tags: [STASH_TAG_ID],
      sort: "trending",
    });
    const body = stashBody(stashFixture, 0);
    const filter = body.variables.f as {
      studios?: { value: string[]; modifier: string };
      tags?: { value: string[]; modifier: string };
      sort?: string;
      direction?: string;
    };
    assert.deepEqual(filter.studios, {
      value: [STASH_STUDIO_ID],
      modifier: "INCLUDES",
    });
    assert.deepEqual(filter.tags, {
      value: [STASH_TAG_ID],
      modifier: "INCLUDES",
    });
    assert.equal(filter.sort, "TRENDING");
    assert.equal(filter.direction, "DESC");
    assert.deepEqual(page.sort, {
      key: "trending",
      direction: "desc",
      upstream: "TRENDING",
    });

    await searchCatalog({
      provider: "stashdb",
      kind: "scene",
      tagsExclude: [STASH_TAG_ID],
      sort: "popularity",
      direction: "asc",
    });
    const body2 = stashBody(stashFixture, 1);
    const filter2 = body2.variables.f as {
      tags?: { value: string[]; modifier: string };
      sort?: string;
      direction?: string;
    };
    assert.deepEqual(filter2.tags, {
      value: [STASH_TAG_ID],
      modifier: "EXCLUDES",
    });
    assert.equal(filter2.sort, "POPULARITY");
    assert.equal(filter2.direction, "ASC");
  } finally {
    await stashFixture.close();
    restore2();
  }
});

test("a tag picked from the cached listing browses without another /tags scan", async () => {
  const restore = setEnv({ TPDB_API_TOKEN: TPDB_TOKEN });
  let tagScans = 0;
  const fixture = await startFixture((req, res) => {
    const url = new URL(req.url ?? "/", "http://fixture.test");
    if (url.pathname === "/tags") {
      if (url.searchParams.has("page")) tagScans++;
      return sendJson(res, 200, {
        data: [{ id: 194, uuid: TPDB_TAG_B, name: "Rare Tag" }],
        links: { next: null },
      });
    }
    if (url.pathname === "/movies") {
      const data = url.searchParams.has("tags[194]") ? [tpdbMovieRow()] : [];
      return sendJson(res, 200, {
        data,
        links: { next: null },
        meta: { total: data.length },
      });
    }
    sendJson(res, 404, {});
  });
  try {
    process.env.TPDB_BASE_URL = fixture.origin;
    const found = await searchCatalogTags("tpdb", "rare");
    // A cold search answers natively — the fixture serves the same row for
    // the q read — and costs no listing walk.
    assert.deepEqual(found, [{ id: TPDB_TAG_B, name: "Rare Tag" }]);
    await warmCatalogTagListing("tpdb");
    // The background warm was the one listing walk (tagScans is paged
    // reads only); both reads teach the numeric filter key: browsing with
    // the picked tag pages no further /tags reads.
    assert.equal(tagScans, 1);
    const page = await searchCatalog({
      provider: "tpdb",
      kind: "movie",
      tags: [TPDB_TAG_B],
    });
    assert.deepEqual(
      page.items.map((item) => item.reference.id),
      [MOVIE_ID],
    );
    assert.equal(tagScans, 1);
  } finally {
    await fixture.close();
    restore();
  }
});

// --- unsupported combinations are rejected explicitly ---

test("unsupported filter and sort combinations are rejected explicitly", async () => {
  const restore = setEnv({ TPDB_API_TOKEN: TPDB_TOKEN });
  const fixture = await startFixture((_req, res) => {
    sendJson(res, 200, { data: [], links: { next: null }, meta: {} });
  });
  try {
    process.env.TPDB_BASE_URL = fixture.origin;
    // filmography + studio: rejected before any upstream call
    await assert.rejects(
      searchCatalog({
        provider: "tpdb",
        kind: "movie",
        performer: CANON_PERFORMER_ID,
        studio: TPDB_STUDIO_ID,
      }),
      (err: unknown) => {
        assertProviderError(err, 400, "invalid_search");
        return true;
      },
    );
    // TRENDING is refused for TPDB: no popularity or trending order exists
    await assert.rejects(
      searchCatalog({ provider: "tpdb", kind: "movie", sort: "trending" }),
      (err: unknown) => {
        assert.ok(err instanceof AppError);
        assert.equal(err.status, 400);
        assert.equal(err.code, "invalid_search");
        assert.match(err.message, /trending/);
        return true;
      },
    );
    await assert.rejects(
      searchCatalog({ provider: "tpdb", kind: "movie", sort: "popularity" }),
      (err: unknown) => {
        assert.ok(err instanceof AppError);
        assert.match(err.message, /popularity/);
        return true;
      },
    );
    // relevance takes no direction
    await assert.rejects(
      searchCatalog({
        provider: "tpdb",
        kind: "movie",
        sort: "relevance",
        direction: "asc",
      }),
      (err: unknown) => {
        assert.ok(err instanceof AppError);
        assert.match(err.message, /relevance/);
        return true;
      },
    );
    // direction without sort is meaningless
    await assert.rejects(
      searchCatalog({ provider: "tpdb", kind: "movie", direction: "asc" }),
      (err: unknown) => {
        assertProviderError(err, 400, "invalid_search");
        return true;
      },
    );
    // TPDB exposes one tag criterion
    await assert.rejects(
      searchCatalog({
        provider: "tpdb",
        kind: "movie",
        tags: [TPDB_TAG_A],
        tagsAll: [TPDB_TAG_B],
      }),
      (err: unknown) => {
        assertProviderError(err, 400, "invalid_search");
        return true;
      },
    );
    // smuggled field on a variant that has no filters: never silently dropped
    const smuggled: Record<string, unknown> = {
      provider: "tpdb",
      kind: "performer",
      query: "anna",
      tags: [TPDB_TAG_A],
    };
    await assert.rejects(
      searchCatalog(smuggled as CatalogSearchQuery),
      (err: unknown) => {
        assertProviderError(err, 400, "invalid_search");
        return true;
      },
    );
    // malformed tag filter ids are rejected, not passed upstream
    await assert.rejects(
      searchCatalog({ provider: "tpdb", kind: "movie", tags: ["70"] }),
      (err: unknown) => {
        assertProviderError(err, 400, "invalid_search");
        return true;
      },
    );
    // tpdb scenes are not listed at all: the pairing guard fires outright,
    // before any upstream request (proven by the zero-request count below)
    await assert.rejects(
      searchCatalog({ provider: "tpdb", kind: "scene" }),
      (err: unknown) => {
        assertProviderError(err, 400, "invalid_search");
        return true;
      },
    );
    assert.equal(fixture.log.length, 0); // nothing reached upstream
  } finally {
    await fixture.close();
    restore();
  }

  const restore2 = setEnv({ STASHDB_API_KEY: STASH_TOKEN });
  const stashFixture = await startFixture((_req, res) => {
    sendJson(res, 200, { data: { queryScenes: { count: 1, scenes: [] } } });
  });
  try {
    process.env.STASHDB_BASE_URL = stashFixture.origin;
    // one tag criterion per query
    await assert.rejects(
      searchCatalog({
        provider: "stashdb",
        kind: "scene",
        tags: [STASH_TAG_ID],
        tagsExclude: [STASH_TAG_ID],
      }),
      (err: unknown) => {
        assertProviderError(err, 400, "invalid_search");
        return true;
      },
    );
    await assert.rejects(
      searchCatalog({
        provider: "stashdb",
        kind: "scene",
        direction: "asc",
      }),
      (err: unknown) => {
        assertProviderError(err, 400, "invalid_search");
        return true;
      },
    );
    const smuggled: Record<string, unknown> = {
      provider: "stashdb",
      kind: "performer",
      query: "anna",
      studio: STASH_STUDIO_ID,
    };
    await assert.rejects(
      searchCatalog(smuggled as CatalogSearchQuery),
      (err: unknown) => {
        assertProviderError(err, 400, "invalid_search");
        return true;
      },
    );
    const smuggled2: Record<string, unknown> = {
      provider: "stashdb",
      kind: "studio",
      query: "vixen",
      sort: "trending",
    };
    await assert.rejects(
      searchCatalog(smuggled2 as CatalogSearchQuery),
      (err: unknown) => {
        assertProviderError(err, 400, "invalid_search");
        return true;
      },
    );
    assert.equal(stashFixture.log.length, 0);
  } finally {
    await stashFixture.close();
    restore2();
  }
});

// --- sort resolution: only provider-genuine orders ---

test("sort resolution maps exactly to upstream orders and refuses fake ones", () => {
  assert.deepEqual(resolveSort("tpdb", "scene", "recency"), {
    key: "recency",
    direction: "desc",
    upstream: "recently_released",
  });
  assert.deepEqual(resolveSort("tpdb", "movie", "recency", "asc"), {
    key: "recency",
    direction: "asc",
    upstream: "former_released",
  });
  assert.equal(
    resolveSort("tpdb", "scene", "duration", "asc").upstream,
    "duration_asc",
  );
  const relevance = resolveSort("tpdb", "movie", "relevance");
  assert.equal(relevance.upstream, "most_relevant");
  assert.equal(relevance.direction, undefined);
  assert.throws(() => resolveSort("tpdb", "scene", "trending"), AppError);
  assert.throws(() => resolveSort("tpdb", "scene", "popularity"), AppError);
  assert.throws(() => resolveSort("stashdb", "scene", "recency"), AppError);
  assert.throws(() => resolveSort("stashdb", "scene", "relevance"), AppError);
  assert.deepEqual(resolveSort("stashdb", "scene", "updated", "asc"), {
    key: "updated",
    direction: "asc",
    upstream: "UPDATED_AT",
  });
  assert.equal(
    resolveSort("stashdb", "scene", "trending").upstream,
    "TRENDING",
  );
});

// --- studioMode: parent-studio inclusion on StashDB scenes only ---

test("stashdb studioMode withChildren emits parentStudio; default keeps studios INCLUDES; never both", async () => {
  const restore = setEnv({ STASHDB_API_KEY: STASH_TOKEN });
  const fixture = await startFixture((_req, res) => {
    sendJson(res, 200, { data: { queryScenes: { count: 3, scenes: [] } } });
  });
  try {
    process.env.STASHDB_BASE_URL = fixture.origin;
    await searchCatalog({
      provider: "stashdb",
      kind: "scene",
      studio: STASH_STUDIO_ID,
      studioMode: "withChildren",
    });
    const withChildren = stashBody(fixture, 0).variables.f as Record<
      string,
      unknown
    >;
    assert.equal(withChildren.parentStudio, STASH_STUDIO_ID);
    assert.equal("studios" in withChildren, false); // never both criteria

    await searchCatalog({
      provider: "stashdb",
      kind: "scene",
      studio: STASH_STUDIO_ID,
      studioMode: "exact",
    });
    const exact = stashBody(fixture, 1).variables.f as {
      studios?: { value: string[]; modifier: string };
      parentStudio?: unknown;
    };
    assert.deepEqual(exact.studios, {
      value: [STASH_STUDIO_ID],
      modifier: "INCLUDES",
    });
    assert.equal("parentStudio" in exact, false);

    // omitted studioMode is byte-for-byte today's behavior (a distinct
    // studio id keeps it a distinct upstream request rather than a cache hit
    // on the exact variant above).
    await searchCatalog({
      provider: "stashdb",
      kind: "scene",
      studio: STASH_PARENT_STUDIO_ID,
    });
    const omitted = stashBody(fixture, 2).variables.f as {
      studios?: { value: string[]; modifier: string };
      parentStudio?: unknown;
    };
    assert.deepEqual(omitted.studios, {
      value: [STASH_PARENT_STUDIO_ID],
      modifier: "INCLUDES",
    });
    assert.equal("parentStudio" in omitted, false);
  } finally {
    await fixture.close();
    restore();
  }
});

test("studioMode is rejected before any upstream call outside stashdb scene + studio", async () => {
  const restore = setEnv({
    TPDB_API_TOKEN: TPDB_TOKEN,
    STASHDB_API_KEY: STASH_TOKEN,
  });
  const fixture = await startFixture(() => {
    assert.fail("no request may reach upstream for a rejected studioMode");
  });
  try {
    process.env.TPDB_BASE_URL = fixture.origin;
    process.env.STASHDB_BASE_URL = fixture.origin;
    // TPDB has no parentStudio criterion and must never emulate one by
    // widening. The typed union already forbids studioMode here, so this
    // proves the runtime guard an untyped caller would hit.
    const tpdbSceneSmuggled: Record<string, unknown> = {
      provider: "tpdb",
      kind: "scene",
      studio: TPDB_STUDIO_ID,
      studioMode: "withChildren",
    };
    await assert.rejects(
      searchCatalog(tpdbSceneSmuggled as CatalogSearchQuery),
      (err: unknown) => {
        assertProviderError(err, 400, "invalid_search");
        return true;
      },
    );
    // smuggled onto a TPDB variant that has no studio filters at all
    const tpdbSmuggled: Record<string, unknown> = {
      provider: "tpdb",
      kind: "studio",
      query: "vixen",
      studioMode: "withChildren",
    };
    await assert.rejects(
      searchCatalog(tpdbSmuggled as CatalogSearchQuery),
      (err: unknown) => {
        assertProviderError(err, 400, "invalid_search");
        return true;
      },
    );
    // stashdb scene: studioMode without a studio filter
    await assert.rejects(
      searchCatalog({
        provider: "stashdb",
        kind: "scene",
        studioMode: "withChildren",
      }),
      (err: unknown) => {
        assertProviderError(err, 400, "invalid_search");
        return true;
      },
    );
    // smuggled onto stashdb performer and studio searches
    const stashSmuggles: Record<string, unknown>[] = [
      {
        provider: "stashdb",
        kind: "performer",
        query: "anna",
        studioMode: "exact",
      },
      {
        provider: "stashdb",
        kind: "studio",
        query: "vixen",
        studioMode: "exact",
      },
    ];
    for (const smuggled of stashSmuggles) {
      await assert.rejects(
        searchCatalog(smuggled as CatalogSearchQuery),
        (err: unknown) => {
          assertProviderError(err, 400, "invalid_search");
          return true;
        },
      );
    }
    assert.equal(fixture.log.length, 0); // nothing reached upstream
  } finally {
    await fixture.close();
    restore();
  }
});

test("stashdb studio detail carries provider-supplied child count; absent stays absent", async () => {
  const restore = setEnv({ STASHDB_API_KEY: STASH_TOKEN });
  const fixture = await startFixture((_req, res, body) => {
    const parsed = JSON.parse(body) as { variables: { id?: string } };
    const childIds =
      parsed.variables.id === STASH_STUDIO_ID
        ? [STASH_TAG_ID, MISSING_ID, "not-a-uuid"] // 2 valid, one malformed
        : parsed.variables.id === STASH_PARENT_STUDIO_ID
          ? [] // supplied empty list: a real zero, not an absence
          : undefined; // field absent entirely
    sendJson(res, 200, {
      data: {
        findStudio: {
          id: parsed.variables.id,
          name: "Studio",
          deleted: false,
          ...(childIds === undefined
            ? {}
            : { child_studios: childIds.map((id) => ({ id })) }),
        },
      },
    });
  });
  try {
    process.env.STASHDB_BASE_URL = fixture.origin;
    const withChildren = (await getCatalogDetail({
      provider: "stashdb",
      kind: "studio",
      id: STASH_STUDIO_ID,
    })) as CatalogDetail & { childStudioCount?: number };
    assert.equal(withChildren.childStudioCount, 2); // malformed ids never counted
    const realZero = (await getCatalogDetail({
      provider: "stashdb",
      kind: "studio",
      id: STASH_PARENT_STUDIO_ID,
    })) as CatalogDetail & { childStudioCount?: number };
    assert.equal(realZero.childStudioCount, 0); // real zero, distinguishable
    const absent = await getCatalogDetail({
      provider: "stashdb",
      kind: "studio",
      id: STASH_DELETED_STUDIO_ID,
    });
    assert.equal(absent !== null && "childStudioCount" in absent, false); // omitted, never defaulted
  } finally {
    await fixture.close();
    restore();
  }
});

// --- bounded release-date filter: emitted, rejected, and never leaked into
// ordinary browse ---

test("tpdb releaseDate emits the upstream date + date_operation pair; ordinary browse stays unbounded", async () => {
  const restore = setEnv({ TPDB_API_TOKEN: TPDB_TOKEN });
  const fixture = await startFixture((req, res) => {
    if ((req.url ?? "").startsWith("/movies?")) {
      sendJson(res, 200, {
        data: [{ ...tpdbMovieRow() }],
        links: { next: null },
        meta: { total: 1 },
      });
      return;
    }
    sendJson(res, 404, {});
  });
  try {
    process.env.TPDB_BASE_URL = fixture.origin;
    const bound = { cutoff: "2026-09-11", operation: "<=" } as const;
    await searchCatalog({
      provider: "tpdb",
      kind: "movie",
      releaseDate: { ...bound },
      sort: "recency",
      direction: "desc",
    });
    const movieParams = queryParams(fixture, 0);
    assert.equal(movieParams.get("date"), "2026-09-11");
    assert.equal(movieParams.get("date_operation"), "<=");
    assert.equal(movieParams.get("orderBy"), "recently_released");
    await searchCatalog({
      provider: "tpdb",
      kind: "movie",
      releaseDate: { cutoff: "2026-01-01", operation: ">" },
    });
    const unsortedParams = queryParams(fixture, 1);
    assert.equal(unsortedParams.get("date"), "2026-01-01");
    assert.equal(unsortedParams.get("date_operation"), ">");
    assert.equal(unsortedParams.get("orderBy"), null);

    // Ordinary browse without the bound is byte-for-byte today's request:
    // neither param appears at all.
    await searchCatalog({ provider: "tpdb", kind: "movie" });
    const browseParams = queryParams(fixture, 2);
    assert.equal(browseParams.get("date"), null);
    assert.equal(browseParams.get("date_operation"), null);
    assert.equal(fixture.log[2]?.url, "/movies?page=1&per_page=24");
  } finally {
    await fixture.close();
    restore();
  }
});

test("releaseDate is rejected explicitly where unsupported or malformed, before any upstream call", async () => {
  const bound = { cutoff: "2026-09-11", operation: "<=" } as const;
  const cases: {
    query: CatalogSearchQuery;
    match: RegExp;
  }[] = [
    {
      query: {
        provider: "stashdb",
        kind: "performer",
        query: "anna",
        releaseDate: bound,
      } as CatalogSearchQuery,
      match: /only supported on TPDB movie and StashDB scene searches/,
    },
    {
      query: {
        provider: "stashdb",
        kind: "studio",
        query: "vixen",
        releaseDate: bound,
      } as CatalogSearchQuery,
      match: /only supported on TPDB movie and StashDB scene searches/,
    },
    {
      query: {
        provider: "tpdb",
        kind: "performer",
        query: "anna",
        releaseDate: bound,
      } as CatalogSearchQuery,
      match: /only supported on TPDB movie and StashDB scene searches/,
    },
    {
      query: {
        provider: "tpdb",
        kind: "studio",
        query: "vixen",
        releaseDate: bound,
      } as CatalogSearchQuery,
      match: /only supported on TPDB movie and StashDB scene searches/,
    },
    {
      // filmography paging cannot carry the bound either
      query: {
        provider: "tpdb",
        kind: "movie",
        performer: CANON_PERFORMER_ID,
        releaseDate: bound,
      },
      match: /release-date/,
    },
    {
      // Invalid values a typed caller cannot express; these prove the
      // runtime guard an untyped caller would hit.
      query: {
        provider: "tpdb",
        kind: "movie",
        releaseDate: { cutoff: "2026-09-11", operation: "lte" },
      } as Record<string, unknown> as CatalogSearchQuery,
      match: /operation of </,
    },
    {
      query: {
        provider: "tpdb",
        kind: "movie",
        releaseDate: { cutoff: "2026-02-30", operation: "<=" },
      } as CatalogSearchQuery,
      match: /ISO cutoff date/,
    },
    {
      query: {
        provider: "tpdb",
        kind: "movie",
        releaseDate: "2026-09-11",
      } as Record<string, unknown> as CatalogSearchQuery,
      match: /ISO cutoff date/,
    },
    {
      // TPDB scenes never reach the date guard: the one-source-per-kind rule
      // refuses the search itself, which is the stronger, earlier refusal.
      query: {
        provider: "tpdb",
        kind: "scene",
        releaseDate: bound,
      } as CatalogSearchQuery,
      match: /Scenes are listed from StashDB only/,
    },
    {
      // The stashdb scene carrier shares the same runtime validator.
      query: {
        provider: "stashdb",
        kind: "scene",
        releaseDate: { cutoff: "2026-09-11", operation: "lte" },
      } as Record<string, unknown> as CatalogSearchQuery,
      match: /operation of </,
    },
    {
      query: {
        provider: "stashdb",
        kind: "scene",
        releaseDate: { cutoff: "2026-02-30", operation: ">=" },
      } as Record<string, unknown> as CatalogSearchQuery,
      match: /ISO cutoff date/,
    },
  ];
  for (const { query, match } of cases) {
    await assert.rejects(searchCatalog(query), (err: unknown) => {
      assertProviderError(err, 400, "invalid_search");
      assert.match(err instanceof AppError ? err.message : "", match);
      return true;
    });
  }
});

// --- stashdb native AND tags, native date criterion, attested zero totals ---

// SceneQueryInput readback: the JSON was produced by this file's own fixture,
// so the shape is fixed here; one named-cast boundary, no inline lies.
function stashSceneInput(
  fixture: Fixture,
  index: number,
): Record<string, unknown> {
  const input: unknown = stashBody(fixture, index).variables.f;
  assert.ok(
    input !== null && typeof input === "object",
    "expected a SceneQueryInput",
  );
  return input as Record<string, unknown>;
}

test("stashdb tagsAll emits native INCLUDES_ALL; combining criteria is rejected explicitly", async () => {
  const restore = setEnv({ STASHDB_API_KEY: STASH_TOKEN });
  const fixture = await startFixture((_req, res) => {
    sendJson(res, 200, { data: { queryScenes: { count: 0, scenes: [] } } });
  });
  try {
    process.env.STASHDB_BASE_URL = fixture.origin;

    // Native AND inclusion for user-facing browse.
    await searchCatalog({
      provider: "stashdb",
      kind: "scene",
      tagsAll: [STASH_TAG_ID, STASH_CROSS_ID],
    });
    assert.deepEqual(stashSceneInput(fixture, 0).tags, {
      value: [STASH_TAG_ID, STASH_CROSS_ID],
      modifier: "INCLUDES_ALL",
    });

    // Any-of INCLUDES stays available for internal candidate retrieval.
    await searchCatalog({
      provider: "stashdb",
      kind: "scene",
      tags: [STASH_TAG_ID],
    });
    assert.deepEqual(stashSceneInput(fixture, 1).tags, {
      value: [STASH_TAG_ID],
      modifier: "INCLUDES",
    });

    // One MultiIDCriterionInput per query: any two criteria are an explicit
    // 400 before any upstream call, never a silently widened filter.
    const conflicts: {
      tags?: string[];
      tagsAll?: string[];
      tagsExclude?: string[];
    }[] = [
      { tags: [STASH_TAG_ID], tagsAll: [STASH_TAG_ID] },
      { tagsAll: [STASH_TAG_ID], tagsExclude: [STASH_TAG_ID] },
      {
        tags: [STASH_TAG_ID],
        tagsAll: [STASH_TAG_ID],
        tagsExclude: [STASH_TAG_ID],
      },
    ];
    for (const criteria of conflicts) {
      await assert.rejects(
        searchCatalog({ provider: "stashdb", kind: "scene", ...criteria }),
        (err: unknown) => {
          assertProviderError(err, 400, "invalid_search");
          assert.match(
            err instanceof AppError ? err.message : "",
            /one tag criterion per query/,
          );
          return true;
        },
      );
    }
    assert.equal(fixture.log.length, 2); // only the two successful searches
  } finally {
    await fixture.close();
    restore();
  }
});

test("stashdb releaseDate maps operators to native date modifiers, shifting inclusive day bounds", async () => {
  const restore = setEnv({ STASHDB_API_KEY: STASH_TOKEN });
  const fixture = await startFixture((_req, res) => {
    sendJson(res, 200, { data: { queryScenes: { count: 3, scenes: [] } } });
  });
  try {
    process.env.STASHDB_BASE_URL = fixture.origin;

    // EQUALS/GREATER_THAN/LESS_THAN are the only modifiers upstream accepts;
    // inclusive day bounds shift by one ISO day (month/year rollover proven).
    const ops: {
      operation: "<" | "<=" | "=" | ">" | ">=";
      cutoff: string;
      expected: { value: string; modifier: string };
    }[] = [
      {
        operation: "=",
        cutoff: "2026-09-11",
        expected: { value: "2026-09-11", modifier: "EQUALS" },
      },
      {
        operation: ">",
        cutoff: "2026-09-11",
        expected: { value: "2026-09-11", modifier: "GREATER_THAN" },
      },
      {
        operation: ">=",
        cutoff: "2027-01-01",
        expected: { value: "2026-12-31", modifier: "GREATER_THAN" },
      },
      {
        operation: "<",
        cutoff: "2026-09-11",
        expected: { value: "2026-09-11", modifier: "LESS_THAN" },
      },
      {
        operation: "<=",
        cutoff: "2026-02-28",
        expected: { value: "2026-03-01", modifier: "LESS_THAN" },
      },
    ];
    for (const [i, { operation, cutoff, expected }] of ops.entries()) {
      await searchCatalog({
        provider: "stashdb",
        kind: "scene",
        releaseDate: { cutoff, operation },
      });
      assert.deepEqual(stashSceneInput(fixture, i).date, expected);
    }

    // The bound composes natively with the other scene criteria.
    await searchCatalog({
      provider: "stashdb",
      kind: "scene",
      studio: STASH_STUDIO_ID,
      tagsAll: [STASH_TAG_ID],
      releaseDate: { cutoff: "2026-01-01", operation: ">" },
    });
    const combined = stashSceneInput(fixture, 5);
    assert.deepEqual(combined.studios, {
      value: [STASH_STUDIO_ID],
      modifier: "INCLUDES",
    });
    assert.deepEqual(combined.tags, {
      value: [STASH_TAG_ID],
      modifier: "INCLUDES_ALL",
    });
    assert.deepEqual(combined.date, {
      value: "2026-01-01",
      modifier: "GREATER_THAN",
    });
  } finally {
    await fixture.close();
    restore();
  }
});

test("attested zero totals are known-zero on both providers; contradictions stay unknown", async () => {
  const restore = setEnv({ TPDB_API_TOKEN: TPDB_TOKEN });
  const replies: Array<{ data: unknown[]; meta: { total: number } }> = [
    { data: [], meta: { total: 0 } },
    {
      data: [{ ...tpdbMovieRow(), title: "Zero Total With Rows" }],
      meta: { total: 0 },
    },
  ];
  const fixture = await startFixture((_req, res) => {
    const next = replies.shift();
    assert.ok(next !== undefined, "unexpected upstream call");
    sendJson(res, 200, { ...next, links: { next: null } });
  });
  try {
    process.env.TPDB_BASE_URL = fixture.origin;
    const empty = await searchCatalog({ provider: "tpdb", kind: "movie" });
    assert.equal(empty.items.length, 0);
    assert.equal(empty.total, 0);
    assert.equal(empty.totalCountKnown, true);
    assert.equal(empty.hasMore, false);

    // Same query: without a cache reset the first (empty) page would answer.
    resetMetaCache();
    // A zero total next to rows contradicts itself: never surfaced as known.
    const contradicted = await searchCatalog({
      provider: "tpdb",
      kind: "movie",
    });
    assert.equal(contradicted.items.length, 1);
    assert.equal(contradicted.total, undefined);
    assert.equal(contradicted.totalCountKnown, false);
  } finally {
    await fixture.close();
    restore();
  }

  const restore2 = setEnv({ STASHDB_API_KEY: STASH_TOKEN });
  const stashFixture = await startFixture((_req, res) => {
    sendJson(res, 200, { data: { queryScenes: { count: 0, scenes: [] } } });
  });
  const performerFixture = await startFixture((_req, res) => {
    sendJson(res, 200, {
      data: { searchPerformers: { count: 0, performers: [] } },
    });
  });
  try {
    process.env.STASHDB_BASE_URL = stashFixture.origin;
    const scenes = await searchCatalog({ provider: "stashdb", kind: "scene" });
    assert.equal(scenes.total, 0);
    assert.equal(scenes.totalCountKnown, true);
    assert.equal(scenes.hasMore, false);

    process.env.STASHDB_BASE_URL = performerFixture.origin;
    const performers = await searchCatalog({
      provider: "stashdb",
      kind: "performer",
      query: "anna",
    });
    assert.equal(performers.total, 0);
    assert.equal(performers.totalCountKnown, true);
  } finally {
    await stashFixture.close();
    await performerFixture.close();
    restore2();
  }
});

// --- cross-provider performer auto-link via shared identity URLs ---

const TPDB_AUTO_ID = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const STASH_NOLINK_ID = "2f6c4b8a-9d1e-4f3a-b7c5-8e0a2d4f6b8c";
const STASH_MATCH_ID = "5d3a7c9e-1b2f-4a6d-8e9c-0f1b2a3c4d5e";

// The source record: TPDB performer publishing IAFD + OnlyFans, no StashDB
// URL — the shape crossProviderLink can never pair on its own.
function tpdbAutoLinkDetail(): CatalogDetail {
  return {
    reference: { provider: "tpdb", kind: "performer", id: TPDB_AUTO_ID },
    title: "Rossa Vax",
    credits: [],
    tags: [],
    related: [],
    links: [
      {
        url: "https://www.iafd.com/person.rme/perfid=RossVax/gender=f/",
        label: "IAFD",
      },
      { url: "https://onlyfans.com/Rossavax", label: "OnlyFans" },
    ],
    aliases: [],
  };
}

// StashDB fixture serving searchPerformers with two nominees and per-id
// findPerformer details whose third-party urls decide the merge.
async function startStashPerformerFixture(
  performerUrls: Record<string, { url: string; type: string }[]>,
): Promise<Fixture> {
  return startFixture((req, res, body) => {
    assert.equal(req.method, "POST");
    assert.equal(req.url, "/graphql");
    const parsed = JSON.parse(body) as {
      query: string;
      variables: Record<string, unknown>;
    };
    if (parsed.query.includes("searchPerformers")) {
      sendJson(res, 200, {
        data: {
          searchPerformers: {
            count: 2,
            performers: [
              { id: STASH_NOLINK_ID, name: "Rossa Vaxx", deleted: false },
              { id: STASH_MATCH_ID, name: "Rossa Vax", deleted: false },
            ],
          },
        },
      });
      return;
    }
    if (parsed.query.includes("findPerformer")) {
      const id = String(parsed.variables.id);
      sendJson(res, 200, {
        data: {
          findPerformer: {
            id,
            name: "Rossa",
            deleted: false,
            aliases: [],
            urls: performerUrls[id] ?? [],
          },
        },
      });
      return;
    }
    sendJson(res, 500, { error: "unexpected query" });
  });
}

test("identityLinkKey normalizes allowlisted identity URLs; everything else is undefined", () => {
  // IAFD: identity lives in the perfid= segment; case/www/trailing-slash and
  // segment-order variants collapse to one key.
  assert.equal(
    identityLinkKey("https://www.IAFD.com/person.rme/perfid=RossVax/gender=f/"),
    "iafd.com/perfid=rossvax",
  );
  assert.equal(
    identityLinkKey("https://iafd.com/PERSON.RME/gender=f/PERFID=RossVax"),
    "iafd.com/perfid=rossvax",
  );
  assert.equal(identityLinkKey("https://www.iafd.com/person.rme/"), undefined);

  // Plain handle hosts: kind buckets and @ stripped, case flattened.
  assert.equal(
    identityLinkKey("https://www.instagram.com/Some.One/"),
    "instagram.com/some.one",
  );
  assert.equal(
    identityLinkKey("https://twitter.com/Handle"),
    "twitter.com/handle",
  );
  assert.equal(identityLinkKey("https://x.com/@handle"), "x.com/handle");
  assert.equal(
    identityLinkKey("https://onlyfans.com/handle"),
    "onlyfans.com/handle",
  );
  assert.equal(identityLinkKey("https://linktr.ee/handle"), "linktr.ee/handle");
  assert.equal(
    identityLinkKey("https://www.chaturbate.com/handle/"),
    "chaturbate.com/handle",
  );
  assert.equal(
    identityLinkKey("https://www.tiktok.com/@handle?lang=en"),
    "tiktok.com/handle",
  );

  // Bucketed hosts: only the identity bucket produces a key.
  assert.equal(
    identityLinkKey("https://www.xvideos.com/profiles/handle"),
    "xvideos.com/handle",
  );
  assert.equal(
    identityLinkKey("https://www.xvideos.com/video123/handle"),
    undefined,
  );
  assert.equal(
    identityLinkKey("https://www.pornhub.com/model/handle"),
    "pornhub.com/handle",
  );
  assert.equal(
    identityLinkKey("https://www.pornhub.com/pornstar/handle"),
    "pornhub.com/handle",
  );
  assert.equal(
    identityLinkKey("https://www.pornhub.com/users/handle"),
    "pornhub.com/handle",
  );
  assert.equal(
    identityLinkKey("https://www.pornhub.com/view_video.php?x=1"),
    undefined,
  );
  assert.equal(
    identityLinkKey("https://www.reddit.com/user/someone/"),
    "reddit.com/someone",
  );
  assert.equal(
    identityLinkKey("https://www.reddit.com/r/subreddit"),
    undefined,
  );

  // Reserved app-route segments: content pages, never an identity page —
  // no key at all, so two performers publishing such URLs cannot merge.
  for (const url of [
    "https://twitter.com/i/user/111",
    "https://x.com/i/user/222",
    "https://twitter.com/intent/user?screen_name=handle",
    "https://x.com/home",
    "https://twitter.com/search?q=handle",
    "https://twitter.com/hashtag/tag",
    "https://twitter.com/share?url=x",
    "https://www.instagram.com/p/Cpost123/",
    "https://www.instagram.com/reel/Cpost123/",
    "https://www.instagram.com/reels/Cpost123/",
    "https://www.instagram.com/stories/handle/123",
    "https://www.instagram.com/explore/tags/tag/",
    "https://onlyfans.com/action/trial/xyz",
    "https://chaturbate.com/in/?tour=X&room=jane",
    "https://chaturbate.com/in/?tour=Y&room=mary",
    "https://chaturbate.com/affiliates/oid/123",
    "https://www.tiktok.com/video/123",
    "https://www.tiktok.com/discover/tag",
  ]) {
    assert.equal(identityLinkKey(url), undefined, url);
  }
  // tiktok keys only on @handles; real profiles on every host still key.
  assert.equal(identityLinkKey("https://www.tiktok.com/handle"), undefined);
  assert.equal(
    identityLinkKey("https://www.tiktok.com/@handle/video/123"),
    "tiktok.com/handle",
  );

  // Provider URLs, content hosts, non-URLs: never an identity key.
  assert.equal(
    identityLinkKey(`https://stashdb.org/studios/${TPDB_STUDIO_ID}`),
    undefined,
  );
  assert.equal(identityLinkKey("https://www.private.com/x"), undefined);
  assert.equal(identityLinkKey("https://instagram.com/"), undefined);
  assert.equal(identityLinkKey("not a url"), undefined);
});

test("linkedPerformerCounterpart auto-links on exactly one shared identity URL and memoizes the search", async () => {
  const restore = setEnv({ STASHDB_API_KEY: STASH_TOKEN });
  // The matching candidate publishes the same IAFD profile with different
  // case, www, and trailing-slash formatting.
  const fixture = await startStashPerformerFixture({
    [STASH_NOLINK_ID]: [
      { url: "https://twitter.com/someone_else", type: "Twitter" },
    ],
    [STASH_MATCH_ID]: [
      {
        url: "https://iafd.com/PERSON.RME/gender=f/PERFID=RossVax",
        type: "IAFD",
      },
    ],
  });
  try {
    process.env.STASHDB_BASE_URL = fixture.origin;
    const expected = {
      provider: "stashdb",
      kind: "performer",
      id: STASH_MATCH_ID,
    };
    const first = await linkedPerformerCounterpart(tpdbAutoLinkDetail());
    assert.deepEqual(first.linked, expected);
    assert.equal(first.unlinkedReason, undefined);

    // Memo: the second call re-answers without issuing another search.
    const second = await linkedPerformerCounterpart(tpdbAutoLinkDetail());
    assert.deepEqual(second.linked, expected);
    assert.equal(
      fixture.log.filter((r) => r.body.includes("searchPerformers")).length,
      1,
    );

    // resetMetaCache clears the memo (and cache): the next call searches
    // again — this is what makes beforeEach(resetMetaCache) isolate tests.
    resetMetaCache();
    const third = await linkedPerformerCounterpart(tpdbAutoLinkDetail());
    assert.deepEqual(third.linked, expected);
    assert.equal(
      fixture.log.filter((r) => r.body.includes("searchPerformers")).length,
      2,
    );
  } finally {
    await fixture.close();
    restore();
  }
});

test("the performer counterpart memo stays at its cap and evicts the oldest verdict first", async () => {
  const restore = setEnv({ STASHDB_API_KEY: STASH_TOKEN });
  const fixture = await startStashPerformerFixture({
    [STASH_MATCH_ID]: [
      {
        url: "https://iafd.com/PERSON.RME/gender=f/PERFID=RossVax",
        type: "IAFD",
      },
    ],
  });
  try {
    process.env.STASHDB_BASE_URL = fixture.origin;
    // The oldest entry is a stale verdict for the auto-link fixture.
    rememberCounterpart(`tpdb:performer:${TPDB_AUTO_ID}`, {
      unlinkedReason: "stale memoized verdict",
    });
    for (let i = 0; i < COUNTERPART_MEMO_MAX; i++) {
      rememberCounterpart(`stashdb:performer:filler-${i}`, {
        unlinkedReason: "filler",
      });
    }
    assert.equal(counterpartMemoSizeForTest(), COUNTERPART_MEMO_MAX);

    // The stale verdict was evicted, so the lookup searches afresh.
    const result = await linkedPerformerCounterpart(tpdbAutoLinkDetail());
    assert.deepEqual(result.linked, {
      provider: "stashdb",
      kind: "performer",
      id: STASH_MATCH_ID,
    });
    assert.equal(
      fixture.log.filter((r) => r.body.includes("searchPerformers")).length,
      1,
    );
    assert.equal(counterpartMemoSizeForTest(), COUNTERPART_MEMO_MAX);
  } finally {
    await fixture.close();
    restore();
  }
});

test("linkedPerformerCounterpart with zero shared links extends the unlinked reason honestly", async () => {
  const restore = setEnv({ STASHDB_API_KEY: STASH_TOKEN });
  const fixture = await startStashPerformerFixture({
    [STASH_NOLINK_ID]: [
      { url: "https://twitter.com/someone_else", type: "Twitter" },
    ],
    [STASH_MATCH_ID]: [
      { url: "https://twitter.com/another_one", type: "Twitter" },
    ],
  });
  try {
    process.env.STASHDB_BASE_URL = fixture.origin;
    const result = await linkedPerformerCounterpart(tpdbAutoLinkDetail());
    assert.equal(result.linked, undefined);
    assert.match(
      result.unlinkedReason ?? "",
      /no explicit StashDB performer URL on the TPDB performer record/,
    );
    assert.match(
      result.unlinkedReason ?? "",
      /no shared profile link with any searched StashDB performer either/,
    );
  } finally {
    await fixture.close();
    restore();
  }
});

test("linkedPerformerCounterpart refuses to guess when two searched performers share links", async () => {
  const restore = setEnv({ STASHDB_API_KEY: STASH_TOKEN });
  // Different handles on the same platforms both collide with the record —
  // name-search ambiguity is refused, never merged.
  const fixture = await startStashPerformerFixture({
    [STASH_NOLINK_ID]: [
      { url: "https://onlyfans.com/rossavax", type: "OnlyFans" },
    ],
    [STASH_MATCH_ID]: [
      {
        url: "https://www.iafd.com/person.rme/perfid=RossVax/gender=f/",
        type: "IAFD",
      },
    ],
  });
  try {
    process.env.STASHDB_BASE_URL = fixture.origin;
    const result = await linkedPerformerCounterpart(tpdbAutoLinkDetail());
    assert.equal(result.linked, undefined);
    assert.match(
      result.unlinkedReason ?? "",
      /2 searched StashDB performers share profile links/,
    );
    assert.match(result.unlinkedReason ?? "", /refusing to guess/);
  } finally {
    await fixture.close();
    restore();
  }
});

test("linkedPerformerCounterpart does not merge on shared non-profile redirect URLs", async () => {
  const restore = setEnv({ STASHDB_API_KEY: STASH_TOKEN });
  // The TPDB record publishes a chaturbate /in affiliate redirect; one
  // searched StashDB candidate publishes a different /in redirect with
  // another room. Both redirects are content pages, not identity pages: no
  // key, no merge — even though the raw paths share the chaturbate host.
  const fixture = await startStashPerformerFixture({
    [STASH_NOLINK_ID]: [
      {
        url: "https://chaturbate.com/in/?tour=X&room=jane",
        type: "Chaturbate",
      },
    ],
    [STASH_MATCH_ID]: [
      { url: "https://twitter.com/other_person", type: "Twitter" },
    ],
  });
  try {
    process.env.STASHDB_BASE_URL = fixture.origin;
    // The record also publishes real profile links (IAFD, OnlyFans), so the
    // name search runs; the /in redirect must contribute no key to it.
    const detail = tpdbAutoLinkDetail();
    detail.links.push({
      url: "https://chaturbate.com/in/?tour=Z&room=rossa",
      label: "Chaturbate",
    });
    const result = await linkedPerformerCounterpart(detail);
    assert.equal(result.linked, undefined);
    assert.match(
      result.unlinkedReason ?? "",
      /no shared profile link with any searched StashDB performer either/,
    );
  } finally {
    await fixture.close();
    restore();
  }
});

test("an explicit cross-provider performer URL links without issuing any search request", async () => {
  const restore = setEnv({ STASHDB_API_KEY: STASH_TOKEN });
  // Everything upstream would 500; the explicit pointer must short-circuit
  // before the network entirely.
  const fixture = await startFixture((_req, res) => {
    sendJson(res, 500, { error: "no request expected" });
  });
  try {
    process.env.STASHDB_BASE_URL = fixture.origin;
    const detail = tpdbAutoLinkDetail();
    detail.links.push({
      url: `https://stashdb.org/performers/${STASH_MATCH_ID}`,
      label: "StashDB",
    });
    const result = await linkedPerformerCounterpart(detail);
    assert.deepEqual(result.linked, {
      provider: "stashdb",
      kind: "performer",
      id: STASH_MATCH_ID,
    });
    assert.equal(result.unlinkedReason, undefined);
    assert.equal(fixture.log.length, 0);
  } finally {
    await fixture.close();
    restore();
  }
});

test("an upstream outage returns the explicit unlinked reason unchanged, never throwing", async () => {
  const restore = setEnv({ STASHDB_API_KEY: STASH_TOKEN });
  const outage = await startFixture((_req, res) => {
    sendJson(res, 500, { error: "outage" });
  });
  try {
    process.env.STASHDB_BASE_URL = outage.origin;
    const result = await linkedPerformerCounterpart(tpdbAutoLinkDetail());
    assert.equal(result.linked, undefined);
    // The explicit reason, unchanged — not extended, since no comparison ran.
    assert.match(
      result.unlinkedReason ?? "",
      /no explicit StashDB performer URL on the TPDB performer record/,
    );
    assert.doesNotMatch(result.unlinkedReason ?? "", /shared profile link/);
    assertNoHandlerErrors(outage);
  } finally {
    await outage.close();
    restore();
  }
});

test("credential fingerprints remain stable within a process and use exactly 32 hex characters", () => {
  const key = "inert-guard-fixture";
  const fingerprint = credentialFingerprint(key);
  assert.match(fingerprint, /^[0-9a-f]{32}$/);
  assert.equal(credentialFingerprint(key), fingerprint);
});

for (const [first, second] of [
  ["x", "x\0"],
  ["\ud800", "\ud801"],
] as const) {
  test(`credential fingerprints preserve exact identity for ${JSON.stringify([first, second])}`, () => {
    assert.notEqual(
      credentialFingerprint(first),
      credentialFingerprint(second),
    );
    assert.equal(
      rejectedKeyClearAllowed({
        stored: second,
        expect: credentialFingerprint(first),
        fingerprint: credentialFingerprint,
      }),
      false,
    );
  });
}

test("credential fingerprints differ between two Node process instances", () => {
  const providerUrl = new URL("../src/server/providers.ts", import.meta.url)
    .href;
  const script = `
    import { credentialFingerprint } from ${JSON.stringify(providerUrl)};
    process.stdout.write(credentialFingerprint("inert-process-fixture"));
  `;
  const fingerprintFromProcess = () =>
    execFileSync(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "--eval", script],
      {
        encoding: "utf8",
        env: { NODE_ENV: "test" },
        timeout: 15_000,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  const first = fingerprintFromProcess();
  const second = fingerprintFromProcess();
  assert.match(first, /^[0-9a-f]{32}$/);
  assert.match(second, /^[0-9a-f]{32}$/);
  assert.notEqual(first, second);
});

test("a legacy unsalted SHA256 fingerprint cannot authorize a guarded clear", () => {
  const stored = "inert-legacy-guard-fixture";
  const legacyFingerprint = createHash("sha256")
    .update(stored)
    .digest("hex")
    .slice(0, 32);
  assert.equal(
    rejectedKeyClearAllowed({
      stored,
      expect: legacyFingerprint,
      fingerprint: credentialFingerprint,
    }),
    false,
  );
});

test("the guarded clear refuses exactly a stored key the fingerprint does not match", () => {
  // The compare-and-set invariant behind the rejected-key auto-clear
  // (VELV-130): a guarded clear may delete only a stored credential that
  // still matches the fingerprint its failed check carried. The identity
  // oracle pins the decision itself; the second half round-trips the real
  // process-local keyed tag the route passes.
  fc.assert(
    fc.property(
      fc.string({ minLength: 0, maxLength: 64 }),
      fc.option(fc.string({ minLength: 0, maxLength: 64 }), {
        nil: undefined,
      }),
      (probed, stored) => {
        const identity = (value: string) => value;
        assert.equal(
          rejectedKeyClearAllowed({
            stored,
            expect: probed,
            fingerprint: identity,
          }),
          stored === undefined || stored === probed,
        );
        if (stored !== undefined) {
          assert.equal(
            rejectedKeyClearAllowed({
              stored,
              expect: credentialFingerprint(stored),
              fingerprint: credentialFingerprint,
            }),
            true,
          );
          assert.equal(
            rejectedKeyClearAllowed({
              stored,
              expect: credentialFingerprint(probed),
              fingerprint: credentialFingerprint,
            }),
            probed === stored,
          );
        }
      },
    ),
    {
      examples: [
        ["x", "x\0"],
        ["\ud800", "\ud801"],
      ],
    },
  );
});
