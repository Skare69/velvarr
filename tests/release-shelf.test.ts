// The PornoLab Discover rail (VELV-414): release-title parsing, the
// conservative strict match tier, the bounded lookup engine, the
// shelf on the wire (presence, order, suppression, no key or download link),
// and the rail search (query validation first, indexer-scoped wires, empty
// answers for misses).
// Prowlarr is a loopback fixture; the provider search is replaced through the
// matcher's declared test seam, so nothing leaves the machine. The property
// tier pins the parser's structural invariants and the matcher's honesty
// rule: an accepted match always carries the wanted title plus one agreeing
// fact.
//
// Real short sleeps only where the subject is a genuine wall-clock race (the
// 4 s budget gate): node:test here has no fake timers, and the code owns no
// injectable clock. Every other wait is condition-driven.

import assert from "node:assert/strict";
import * as fc from "fast-check";
import { after, before, test } from "node:test";
import type { AuthContext } from "../src/app/api/[...path]/admission.ts";
import type {
  Account,
  CatalogDetail,
  ExternalUser,
  IntegrationConfig,
  ReleaseTile,
} from "../src/lib/contracts.ts";
import type { CatalogSearchQuery } from "../src/server/providers.ts";
import { AppError } from "../src/server/http.ts";
import type { Fixture } from "./fixture.ts";
import { rmTempDir, testTempDir } from "./setup.ts";

// Isolated storage BEFORE any src module loads: the key and the data dir
// must exist when storage first opens its database, and the [...path] bracket
// directory is not addressable as a static ESM specifier.
process.env.VELVARR_SECRET_KEY = "4e".repeat(32);
process.env.VELVARR_DATA_DIR = testTempDir("velvarr-release-shelf-");
process.env.TPDB_API_TOKEN = "tpdb-fixture-token-0001";
process.env.STASHDB_API_KEY = "stashdb-fixture-key-0001";

const storage = await import("../src/server/storage.ts");
const prowlarr = await import("../src/server/prowlarr.ts");
const rm = await import("../src/server/release-match.ts");
const images = await import("../src/server/release-images.ts");
const discover = await import("../src/app/api/[...path]/routes/discover.ts");
const { appError, sendJson, startFixture } = await import("./fixture.ts");

const OWNER_ID = "b1".repeat(16);
const PKEY = "p".repeat(32);
const WHISPARR_KEY = "w".repeat(32);
const ADMIN_KEY = "a".repeat(32);

// --- loopback Prowlarr ------------------------------------------------------

const upstream = {
  indexers: [{ id: 41, name: "PornoLab", enable: true }] as Record<
    string,
    unknown
  >[],
  searchRows: [] as Record<string, unknown>[],
  searchUrls: [] as string[],
  searchStatus: 200,
};

let fx: Fixture | null = null;

before(async () => {
  fx = await startFixture((req, res) => {
    const url = req.url ?? "";
    if (url.startsWith("/api/v1/indexer")) {
      return sendJson(res, 200, upstream.indexers);
    }
    if (url.startsWith("/api/v1/search")) {
      upstream.searchUrls.push(url);
      return sendJson(res, upstream.searchStatus, upstream.searchRows);
    }
    sendJson(res, 404, {});
  });
  storage.bootstrap(baseConfig(), externalUser(OWNER_ID, "Owner"), "jf-owner");
});

after(() => {
  void fx?.close();
  rmTempDir(process.env.VELVARR_DATA_DIR);
  storage.closeStorage();
});

function externalUser(id: string, name: string): ExternalUser {
  return {
    id,
    name,
    isDisabled: false,
    enableRemoteAccess: true,
    enableMediaPlayback: true,
    isAdministrator: true,
  };
}

function baseConfig(): IntegrationConfig {
  return {
    jellyfin: {
      url: fx!.origin,
      externalUrl: fx!.origin,
      apiKey: ADMIN_KEY,
      serverId: "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d",
      libraryIds: [],
    },
    whisparr: {
      url: fx!.origin,
      apiKey: WHISPARR_KEY,
      delivery: {
        enabled: true,
        rootFolderPath: "/data/movies",
        qualityProfileId: 1,
        searchOnAdd: false,
      },
    },
    prowlarr: { url: fx!.origin, apiKey: PKEY },
  };
}

function config(
  opts: { prowlarr?: boolean; whisparr?: boolean } = {},
): IntegrationConfig {
  const c = baseConfig();
  if (opts.prowlarr === false) delete c.prowlarr;
  if (opts.whisparr === false) delete c.whisparr;
  return c;
}

function ctx(cfg: IntegrationConfig = config()): AuthContext {
  return {
    config: cfg,
    account: storage.getAccount(OWNER_ID) as Account,
    token: "jf-owner",
    rawSessionToken: "session-owner",
  };
}

function prefs() {
  return storage.getContentPreferences(OWNER_ID);
}

function resetUpstream(): void {
  upstream.indexers = [{ id: 41, name: "PornoLab", enable: true }];
  upstream.searchRows = [];
  upstream.searchUrls = [];
  upstream.searchStatus = 200;
  prowlarr.resetReleaseCache();
  rm.resetMatchCache();
}

const row = (n: number, extra: Record<string, unknown> = {}) => ({
  guid: `https://tracker.example/dl.php?t=${n}`,
  title: `Release ${n} (Naughty America) [2026., 1080p]`,
  indexerId: 41,
  indexer: "PornoLab",
  protocol: "torrent",
  size: 1_000_000 * n,
  seeders: n,
  leechers: 1,
  publishDate: new Date(Date.UTC(2026, 11, 1, 0, n)).toISOString(),
  downloadUrl: `http://prowlarr.example/41/download?apikey=${PKEY}&t=${n}`,
  infoUrl: `https://tracker.example/viewtopic.php?t=${n}`,
  ...extra,
});

// --- catalog detail builder for the matcher tests --------------------------

let candidateSeq = 0;
function detail(
  title: string,
  extra: Partial<CatalogDetail> = {},
): CatalogDetail {
  candidateSeq += 1;
  return {
    reference: {
      provider: "tpdb",
      kind: "movie",
      id: `c${candidateSeq}`,
    },
    title,
    credits: [],
    tags: [],
    related: [],
    links: [],
    aliases: [],
    ...extra,
  };
}

// --- title parsing ----------------------------------------------------------

const SAMPLE =
  "[La Casa / SexLikeReal.com] Luziboobs - Enjoy Watching These Massive Tits " +
  "Bouncing [Luziboobs] (98905) [2026-09-19, BBW / Fat, Big Tits, 3072p, VR] " +
  "[Oculus Rift / Vive]";

test("the sample release parses to studio, title, performer and date", () => {
  const p = rm.parseReleaseTitle(SAMPLE);
  assert.ok(p);
  assert.deepEqual(p.studios, ["La Casa", "SexLikeReal"]);
  assert.equal(
    p.title,
    "Luziboobs - Enjoy Watching These Massive Tits Bouncing",
  );
  assert.equal(p.tail, "Enjoy Watching These Massive Tits Bouncing");
  assert.deepEqual(p.performers, ["Luziboobs"]);
  assert.equal(p.date, "2026-09-19");
  assert.equal(p.year, 2026);
});

test("a parenthesized studio with a bare year parses", () => {
  const p = rm.parseReleaseTitle(
    "My Girlfriend's Busty Friend 43 (Naughty America) [2026., Big Tits, 1080p]",
  );
  assert.ok(p);
  assert.deepEqual(p.studios, ["Naughty America"]);
  assert.equal(p.title, "My Girlfriend's Busty Friend 43");
  assert.equal(p.tail, null);
  assert.equal(p.date, null);
  assert.equal(p.year, 2026);
});

test("bilingual posts keep the Latin title; Cyrillic-only posts parse to nothing", () => {
  const a = rm.parseReleaseTitle(
    "Моя подруга / My Friend's Hot Mom 12 (Brazzers) [2025 г., 1080p]",
  );
  assert.ok(a);
  assert.equal(a.title, "My Friend's Hot Mom 12");
  assert.deepEqual(a.studios, ["Brazzers"]);
  assert.equal(a.date, null);
  assert.equal(a.year, 2025);

  const b = rm.parseReleaseTitle(
    "[Blacked] Горячая ночь / Hot Night - Jane Doe [2024-05-01, 2160p]",
  );
  assert.ok(b);
  assert.equal(b.title, "Hot Night - Jane Doe");
  assert.equal(b.tail, "Jane Doe");
  // The dash head reads as the name-like hint; the tail stays the scene
  // title half. Nothing is invented for identity.
  assert.deepEqual(b.performers, ["Hot Night"]);
  assert.equal(b.date, "2024-05-01");

  for (const bare of [
    "Только русское название (Студия) [2024, 1080p]",
    "[Studio] [2024, 1080p]",
    "",
  ]) {
    assert.equal(rm.parseReleaseTitle(bare), null, JSON.stringify(bare));
  }
});

test("a site-bracketed post with a dd.mm.yyyy date parses", () => {
  const p = rm.parseReleaseTitle(
    "[NewSensations.com] Alison Rey - My Hotwife Loves BBC (20.05.2025) [2025 г., Interracial, 1080p]",
  );
  assert.ok(p);
  assert.deepEqual(p.studios, ["NewSensations"]);
  assert.equal(p.tail, "My Hotwife Loves BBC");
  assert.deepEqual(p.performers, ["Alison Rey"]);
  assert.equal(p.date, "2025-05-20");
});

test("scene suffixes split off, ranges included (the pack flag is gone — VELV-445)", () => {
  const single = rm.parseReleaseTitle(
    "[GirlfriendsFilms.com] Nicole Luva & Imani Valor - Women Seeking Women 197 - Scene 1 [2024, 1080p]",
  );
  assert.ok(single);
  assert.deepEqual(single.studios, ["GirlfriendsFilms"]);
  assert.deepEqual(single.performers, ["Nicole Luva", "Imani Valor"]);
  assert.equal(single.tail, "Women Seeking Women 197");

  const ranged = rm.parseReleaseTitle(
    "[GirlfriendsFilms.com] Nicole Luva - Women Seeking Women 197 - Scene 1-4 [2024, 1080p]",
  );
  assert.ok(ranged);
  assert.equal(ranged.tail, "Women Seeking Women 197");
});

// --- property tier: parser structural invariants ---------------------------

// A grammar of PornoLab-style posts: an optional bracket group whose body
// mixes Cyrillic, Latin, tech tags, dates and forum ids; a Latin or bilingual
// core; a trailing date/tech block. The oracles are structural: nothing
// Cyrillic, bracketed or tech-tagged may leak into a searched field, and a
// parsed date must be a real calendar day.
const latinWord = fc
  .string({ minLength: 3, maxLength: 12 })
  .filter((s) => /^[A-Za-z][A-Za-z'&\- ]*$/u.test(s));
const cyrillicBody = fc
  .string({ minLength: 3, maxLength: 12 })
  .filter((s) => /^[\u0400-\u04FF ]+$/u.test(s));
const bracketBody = fc.oneof(
  latinWord,
  cyrillicBody,
  fc.constantFrom(
    "1080p",
    "3072p",
    "VR",
    "SiteRip",
    "WEB-DL",
    "Oculus",
    "98905",
    "2026-09-19",
    "20.05.2025",
    "2025 г.",
    "Big Tits",
    "BBW",
  ),
);
const releaseTitleArb = fc
  .tuple(
    fc.option(bracketBody, { nil: null }),
    latinWord,
    fc.option(latinWord, { nil: null }),
    fc.option(
      fc.constantFrom("2026-09-19", "20.05.2025", "2025 г.", "2026.,"),
      { nil: null },
    ),
  )
  .map(([lead, core, pair, date]) => {
    const head = lead === null ? "" : `[${lead}] `;
    const mid = pair === null ? core : `Русское название / ${core} (${pair})`;
    const tail = date === null ? "" : ` [${date}, 1080p]`;
    return `${head}${mid}${tail}`;
  });

test("property: a parsed title is Latin, bracket-free and at least three characters", () => {
  fc.assert(
    fc.property(releaseTitleArb, (raw) => {
      const p = rm.parseReleaseTitle(raw);
      if (p === null) return;
      const fields = [p.title, ...(p.tail ? [p.tail] : []), ...p.alts];
      for (const field of fields) {
        assert.doesNotMatch(field, /[\u0400-\u04FF]/u, raw);
        assert.doesNotMatch(
          field,
          /[\[\]()]|\b(?:1080p|3072p|SiteRip|WEB-DL)\b/i,
          field,
        );
        assert.ok(field.length >= 3, `${field} from ${raw}`);
      }
      for (const s of p.studios) {
        assert.doesNotMatch(s, /\.(?:com|net|org|xxx)$/i, raw);
        assert.doesNotMatch(s, /[\u0400-\u04FF]/u, raw);
      }
    }),
  );
});

test("property: a parsed date is a valid ISO calendar date", () => {
  fc.assert(
    fc.property(releaseTitleArb, (raw) => {
      const p = rm.parseReleaseTitle(raw);
      if (p === null || p.date === null) return;
      assert.match(p.date, /^\d{4}-\d{2}-\d{2}$/);
      const parsed = new Date(`${p.date}T00:00:00Z`);
      assert.equal(parsed.toISOString().slice(0, 10), p.date, raw);
    }),
  );
});

// --- the strict match threshold ---------------------------------------------

const NA = { name: "Naughty America" };
const busty = "My Girlfriend's Busty Friend 43";
const bustyPost = rm.parseReleaseTitle(
  "My Girlfriend's Busty Friend 43 (Naughty America) [2026., 1080p]",
)!;

test("a match needs the same title plus one independent agreement", () => {
  // Same title, no corroboration: a coincidence, not a match.
  assert.equal(rm.pickMatch(bustyPost, [detail(busty)]), null);
  // Same title, wrong studio: rejected.
  assert.equal(
    rm.pickMatch(bustyPost, [detail(busty, { studio: { name: "Brazzers" } })]),
    null,
  );
  // Same title + studio: accepted.
  assert.ok(rm.pickMatch(bustyPost, [detail(busty, { studio: NA })]));
  // A performer also corroborates — on a post that names one.
  const performerPost = rm.parseReleaseTitle(
    "Busty Friend 43 (Naughty America) [Alison Rey] [2026., 1080p]",
  )!;
  assert.ok(
    rm.pickMatch(performerPost, [
      detail("Busty Friend 43", {
        credits: [
          {
            reference: { provider: "tpdb", kind: "performer", id: "p" },
            name: "Alison Rey",
          },
        ],
      }),
    ]),
  );
});

test("an exact date corroborates; a day off does not", () => {
  const dated = rm.parseReleaseTitle(
    "My Girlfriend's Busty Friend 43 (Naughty America) [2026-05-20, 1080p]",
  )!;
  assert.ok(
    rm.pickMatch(dated, [detail(busty, { releaseDate: "2026-05-20" })]),
  );
  assert.equal(
    rm.pickMatch(dated, [detail(busty, { releaseDate: "2026-05-21" })]),
    null,
  );
});

test("sequel numbers and near-miss titles are different titles", () => {
  for (const t of [
    "My Girlfriend's Busty Friend 42",
    "My Girlfriend's Busty Friend",
    "My Girlfriend's Busty Friend 43 Part 2",
  ]) {
    assert.equal(rm.pickMatch(bustyPost, [detail(t, { studio: NA })]), null, t);
  }
});

test("two equally good candidates from one provider are ambiguous; the cross-provider tie goes to TPDB", () => {
  assert.equal(
    rm.pickMatch(bustyPost, [
      detail(busty, {
        studio: NA,
        reference: { provider: "tpdb", kind: "movie", id: "a" },
      }),
      detail(busty, {
        studio: NA,
        reference: { provider: "tpdb", kind: "movie", id: "b" },
      }),
    ]),
    null,
  );
  const both = rm.pickMatch(bustyPost, [
    detail(busty, {
      studio: NA,
      reference: { provider: "stashdb", kind: "scene", id: "s" },
    }),
    detail(busty, {
      studio: NA,
      reference: { provider: "tpdb", kind: "movie", id: "a" },
    }),
  ]);
  assert.equal(both?.reference.provider, "tpdb");
});

// --- property tier: the matcher's honesty rule ------------------------------

const numberedTitle = fc
  .tuple(latinWord, fc.option(fc.constantFrom(42, 43, 44), { nil: null }))
  .map(([w, n]) => (n === null ? w : `${w} ${n}`));
const wantedArb = fc.record({
  postTitle: numberedTitle,
  studio: fc.option(fc.constantFrom("Naughty America", "Brazzers", "Blacked"), {
    nil: null,
  }),
  performer: fc.option(latinWord, { nil: null }),
  releaseDate: fc.option(fc.constantFrom("2026-05-20", "2026-05-22"), {
    nil: null,
  }),
  candidateTitle: numberedTitle,
});

test("property: an accepted match always names a wanted title and one agreement", () => {
  fc.assert(
    fc.property(wantedArb, (g) => {
      const post = rm.parseReleaseTitle(
        `${g.postTitle} (${g.studio ?? "Nowhere Studios"}) [${
          g.releaseDate ?? "2026"
        }., 1080p]` + (g.performer === null ? "" : ` [${g.performer}]`),
      );
      if (post === null) return;
      const credits =
        g.performer === null
          ? []
          : [
              {
                reference: {
                  provider: "tpdb",
                  kind: "performer",
                  id: "p",
                } as const,
                name: g.performer,
              },
            ];
      const cand = detail(g.candidateTitle, {
        studio: g.studio === null ? undefined : { name: g.studio },
        credits,
        ...(g.releaseDate === null ? {} : { releaseDate: g.releaseDate }),
      });
      const picked = rm.pickMatch(post, [cand]);
      if (picked === null) return;
      // The honesty rule, restated as an oracle: the picked title folds to a
      // wanted title, and at least one independent fact agrees.
      const wanted = [
        post.title,
        ...(post.tail ? [post.tail] : []),
        ...post.alts,
      ].map((t) => t.toLowerCase());
      assert.ok(
        wanted.includes(picked.title.toLowerCase()),
        `${JSON.stringify(post)} vs ${picked.title}`,
      );
      const agrees =
        (picked.studio !== undefined && g.studio !== null) ||
        credits.length > 0 ||
        (picked.releaseDate !== undefined &&
          post.date !== null &&
          picked.releaseDate === post.date);
      assert.ok(agrees, `${JSON.stringify(post)} vs ${picked.title}`);
    }),
  );
});

// --- strict-tier fixtures (the loose tiers are gone — VELV-445) -------------

const NS = { name: "New Sensations" };

// --- the bounded lookup engine ----------------------------------------------

const searchPage = (items: CatalogDetail[], q: CatalogSearchQuery) => ({
  provider: q.provider,
  kind: q.kind,
  page: 1,
  perPage: 10,
  hasMore: false,
  totalCountKnown: false,
  items,
});

const titleOf = (n: number) => `Busty Friend ${n}`;
const post = (n: number) => `${titleOf(n)} (Naughty America) [2026., 1080p]`;
/** Unique per release: padEnd alone collides two release numbers whose
 * digits one zero apart ("1" and "10" both become '1' + 31 zeros), which
 * once made a deferred release read as settled under its neighbour's
 * cached verdict. The raw number rides after a separator, so no two keys
 * of this fixture can ever be equal. */
const keyOf = (s: string) => `${s.padEnd(30, "0")}|${s}`;

/** A full wire view for releaseTiles: the matcher reads key and title. */
const view = (n: number, title: string) => ({
  key: keyOf(String(n)),
  title,
  indexer: "PornoLab",
  indexerId: 41,
  protocol: "torrent" as const,
  size: 1_000_000,
  seeders: n,
  leechers: 0,
  publishDate: null,
  infoUrl: null,
});

test("matching runs at most three searches at a time and caches answers", async () => {
  resetUpstream();
  let live = 0;
  let peak = 0;
  const calls: CatalogSearchQuery[] = [];
  rm.setCatalogSearchForTest(async (q) => {
    calls.push(q);
    live += 1;
    peak = Math.max(peak, live);
    await new Promise((r) => setTimeout(r, 15));
    live -= 1;
    // Only the TPDB movie ask answers: a duplicate row under the other
    // provider's ask would be two candidates, not one.
    if (q.kind !== "movie" || q.provider !== "tpdb") return searchPage([], q);
    const n = Number(/(\d+)$/.exec(q.query ?? "")?.[1]);
    return searchPage(
      !Number.isNaN(n) && n % 2 === 0
        ? [detail(titleOf(n), { studio: NA })]
        : [],
      q,
    );
  });
  try {
    const items = Array.from({ length: 10 }, (_, i) => view(i, post(i)));
    const first = await rm.releaseTiles(items, []);
    assert.ok(peak <= 3, `peak ${peak}`);
    assert.deepEqual(
      first.items
        .filter((t) => t.match !== undefined)
        .map((t) => t.release.key),
      [0, 2, 4, 6, 8].map((n) => keyOf(String(n))),
    );
    const searched = calls.length;
    const again = await rm.releaseTiles(items, []);
    assert.equal(calls.length, searched, "the second pass reads the cache");
    assert.equal(again.pending, 0);
  } finally {
    rm.setCatalogSearchForTest(undefined);
  }
});

test("a failing provider costs only its own matches and never throws", async () => {
  resetUpstream();
  rm.setCatalogSearchForTest(async (q) => {
    if (q.provider === "tpdb") throw new Error("TPDB down");
    if (q.provider !== "stashdb" || q.kind !== "scene")
      return searchPage([], q);
    return searchPage(
      [
        detail(titleOf(2), {
          studio: NA,
          reference: { provider: "stashdb", kind: "scene", id: "s2" },
        }),
      ],
      q,
    );
  });
  try {
    const got = await rm.releaseTiles([view(1, post(2))], []);
    assert.equal(got.items[0]?.match?.title, titleOf(2));
    assert.equal(got.pending, 0);
  } finally {
    rm.setCatalogSearchForTest(undefined);
  }
});

test("a failed lookup caches artless, the refresh drops exactly the posterless entries, and they look up again", async () => {
  resetUpstream();
  const calls: CatalogSearchQuery[] = [];
  let tpdbStashdbDown = false;
  // The title the healthy TPDB movie ask resolves; "" resolves nothing.
  let answers = "";
  rm.setCatalogSearchForTest(async (q) => {
    calls.push(q);
    if (tpdbStashdbDown) throw new Error("TPDB down");
    // Only the TPDB movie ask answers: a duplicate row under the other
    // provider's ask would be two candidates, not one.
    if (q.kind !== "movie" || q.provider !== "tpdb") return searchPage([], q);
    return q.query === answers
      ? searchPage([detail(answers, { studio: NA })], q)
      : searchPage([], q);
  });
  try {
    // A healthy provider matches release 1 outright.
    answers = titleOf(2);
    const first = await rm.releaseTiles([view(1, post(2))], []);
    assert.equal(first.items[0]?.match?.title, titleOf(2));
    // Both providers throw: the failed verdict caches artless for the
    // short retry TTL, and the rail names the outage.
    tpdbStashdbDown = true;
    const failed = await rm.releaseTiles([view(2, post(4))], []);
    assert.equal(failed.items[0]?.match, undefined);
    assert.ok(failed.posterErrors.includes("tpdb"), "the outage is named");
    // A healthy provider that finds nothing is a clean miss — cached too.
    tpdbStashdbDown = false;
    answers = "";
    const missed = await rm.releaseTiles([view(3, post(6))], []);
    assert.equal(missed.items[0]?.match, undefined);
    assert.deepEqual(missed.posterErrors, []);
    const again = calls.length;
    await rm.releaseTiles([view(3, post(6))], []);
    assert.equal(calls.length, again, "cached answers serve the repeat load");
    // The refresh drops exactly the two posterless verdicts.
    assert.equal(
      rm.clearPosterlessVerdicts(),
      2,
      "drops the failed and the empty verdict, keeps the match",
    );
    // The next load re-asks only the cleared releases: a recovered provider
    // gives the failed one its poster, the kept match is never re-asked.
    answers = titleOf(4);
    const before = calls.length;
    const third = await rm.releaseTiles(
      [view(1, post(2)), view(2, post(4)), view(3, post(6))],
      [],
    );
    assert.equal(third.items[0]?.match?.title, titleOf(2));
    assert.ok(
      !calls.slice(before).some((q) => q.query === titleOf(2)),
      "the kept match is not re-asked",
    );
    assert.equal(third.items[1]?.match?.title, titleOf(4));
    assert.equal(third.items[2]?.match, undefined);
    for (const asked of [titleOf(4), titleOf(6)]) {
      assert.ok(
        calls.slice(before).some((q) => q.query === asked),
        `the refresh re-asks ${asked}`,
      );
    }
  } finally {
    rm.setCatalogSearchForTest(undefined);
  }
});

test("a shelf load never waits past its budget; the background fill lands for the next load", async () => {
  resetUpstream();
  rm.setMatchBudgetForTest(30);
  // The gate holds the provider search past the budget: the caller must be
  // released with pending=1, and the background verdict must land once the
  // search unwedges — the loop below awaits the real condition, not a guess.
  const gate = Promise.withResolvers<void>();
  rm.setCatalogSearchForTest(async (q) => {
    await gate.promise;
    return searchPage([detail(titleOf(2), { studio: NA })], q);
  });
  try {
    const first = await rm.releaseTiles([view(1, post(2))], []);
    assert.equal(first.pending, 1, "nothing yet, but the caller was not held");
    gate.resolve();
    for (let i = 0; i < 100; i += 1) {
      const again = await rm.releaseTiles([view(1, post(2))], []);
      if (again.pending === 0) {
        assert.equal(again.items[0]?.match?.title, titleOf(2));
        return;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.fail("the background verdict never landed");
  } finally {
    rm.setMatchBudgetForTest(undefined);
    rm.setCatalogSearchForTest(undefined);
  }
});

test("one rail load keeps its TPDB searches inside the shared 20-per-10 s window", async () => {
  resetUpstream();
  const calls: CatalogSearchQuery[] = [];
  rm.setCatalogSearchForTest(async (q) => {
    calls.push(q);
    // Nothing ever matches: every release runs its full ask ladder, the
    // shape that spent the whole shared budget before the matcher had
    // its own budget.
    return searchPage([], q);
  });
  try {
    const items = Array.from({ length: 50 }, (_, i) => view(i, post(i)));
    const got = await rm.releaseTiles(items, []);
    const tpdb = calls.filter((q) => q.provider === "tpdb").length;
    assert.ok(tpdb > 0, "the load did search");
    assert.ok(tpdb <= 20, `tpdb ${tpdb} over the shared 20-per-10 s window`);
    assert.ok(
      got.pending > 0,
      "budget-stopped releases stay pending, not failed",
    );
  } finally {
    rm.setCatalogSearchForTest(undefined);
  }
});

test("a rate-limited TPDB answer stops further TPDB lookups in the batch", async () => {
  resetUpstream();
  const calls: CatalogSearchQuery[] = [];
  rm.setCatalogSearchForTest(async (q) => {
    calls.push(q);
    if (q.provider === "tpdb") {
      throw new AppError(
        503,
        "upstream_rate_limited",
        "TPDB allows 20 requests per 10 seconds. Velvarr paused new requests.",
      );
    }
    return searchPage([], q);
  });
  try {
    const items = Array.from({ length: 10 }, (_, i) => view(i, post(i)));
    const got = await rm.releaseTiles(items, []);
    const tpdb = calls.filter((q) => q.provider === "tpdb").length;
    const stashdb = calls.filter((q) => q.provider === "stashdb").length;
    assert.equal(tpdb, 1, "only the first TPDB ask ran");
    assert.ok(stashdb > 0, "the stop is TPDB-scoped, stashdb keeps searching");
    assert.equal(
      got.pending,
      items.length,
      "every deferred release stays pending, not cached as failed",
    );
  } finally {
    rm.setCatalogSearchForTest(undefined);
  }
});

test("a load the window stopped settles over the rail's later asks", async () => {
  resetUpstream();
  rm.setCatalogSearchForTest(async (q) => {
    if (q.kind !== "movie" || q.provider !== "tpdb") return searchPage([], q);
    const n = Number(/(\d+)$/.exec(q.query ?? "")?.[1]);
    return searchPage(
      !Number.isNaN(n) && n % 2 === 0
        ? [detail(`Release ${n}`, { studio: NA })]
        : [],
      q,
    );
  });
  try {
    // Seventeen releases need one TPDB ask more than the matcher's own
    // window allows (VELV-445 removed the studio-art ask, so each release
    // spends one): the last tile stays pending in the first answer and
    // completes on a later ask once the window has freed. The 10 s window
    // boundary is real wall clock, like the 4 s budget gate.
    const items = Array.from({ length: 17 }, (_, i) =>
      view(i, `Release ${i} (Naughty America) [2026., 1080p]`),
    );
    const first = await rm.releaseTiles(items, []);
    assert.ok(first.pending > 0, "the window stopped the last tiles");
    for (let i = 0; i < 60; i += 1) {
      const again = await rm.releaseTiles(items, []);
      if (again.pending === 0) {
        const last = again.items.find((t) => t.release.key === keyOf("16"));
        assert.equal(
          last?.match?.title,
          "Release 16",
          "the stopped tile completed",
        );
        return;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.fail("the budget-stopped tiles never settled");
  } finally {
    rm.setCatalogSearchForTest(undefined);
  }
});

// --- option B pins (VELV-445): the loose tiers are gone ---------------------

test("a looser title candidate earns a plain text tile", async () => {
  resetUpstream();
  rm.setCatalogSearchForTest(async (q) =>
    q.kind === "movie" && q.provider === "tpdb"
      ? searchPage([detail("My Hotwife Loves BBC Uncut", { studio: NS })], q)
      : searchPage([], q),
  );
  try {
    const { items } = await rm.releaseTiles(
      [
        view(
          1,
          "[NewSensations.com] Alison Rey - My Hotwife Loves BBC (20.05.2025) [2025 г., 1080p]",
        ),
      ],
      [],
    );
    const tile = items[0]!;
    assert.equal(tile.match, undefined, "a looser candidate earns no poster");
    assert.equal("likely" in tile, false, "the likely tier is gone");
    assert.equal("studio" in tile, false, "studio art is gone");
  } finally {
    rm.setCatalogSearchForTest(undefined);
  }
});

test("a known studio earns no studio art and no studio search", async () => {
  resetUpstream();
  const calls: CatalogSearchQuery[] = [];
  rm.setCatalogSearchForTest(async (q) => {
    calls.push(q);
    if (q.kind === "studio") {
      return searchPage(
        [
          detail("New Sensations", {
            reference: { provider: "tpdb", kind: "studio", id: "s1" },
            logoUrl: "/api/art/ns-logo.png",
          }),
        ],
        q,
      );
    }
    return searchPage([], q);
  });
  try {
    const { items } = await rm.releaseTiles(
      [
        view(
          1,
          "[NewSensations.com] Nobody - Unknown Title (01.01.2025) [2025, 1080p]",
        ),
      ],
      [],
    );
    const tile = items[0]!;
    assert.equal(tile.match, undefined);
    assert.equal("studio" in tile, false, "studio art is gone");
    assert.ok(
      calls.every((q) => q.kind !== "studio"),
      "no studio asks",
    );
  } finally {
    rm.setCatalogSearchForTest(undefined);
  }
});

// (The former "packs never take a single scene's poster; studio art stands
// in for a known studio" test is superseded by the two VELV-445 pins above:
// the likely tier and the studio-art fallback are gone, and strict matching
// never gated on packs.)

// --- the shelf on the wire ---------------------------------------------------

test("the shelf stub exists only with Prowlarr and honours the saved order", async () => {
  resetUpstream();
  const ids = async (cfg: IntegrationConfig) =>
    (await discover.shelfStubs(ctx(cfg))).map((s) => s.id);
  assert.ok((await ids(config())).includes("pornolab"));
  assert.ok(!(await ids(config({ prowlarr: false }))).includes("pornolab"));
  const stub = (await discover.shelfStubs(ctx())).find(
    (s) => s.id === "pornolab",
  )!;
  assert.deepEqual(
    { title: stub.title, source: stub.source, kind: stub.kind },
    { title: "PornoLab", source: "prowlarr", kind: "releases" },
  );
  // Default position: last. Pinned first, it leads.
  const all = await ids(config());
  assert.equal(all[all.length - 1], "pornolab");
  storage.saveContentPreferences(OWNER_ID, { discoverOrder: ["pornolab"] });
  assert.equal((await ids(config()))[0], "pornolab");
  storage.saveContentPreferences(OWNER_ID, { discoverOrder: [] });

  // Without Prowlarr the shelf id is unknown, like any absent stub.
  await assert.rejects(
    discover.discoverShelf(
      new Request("http://x/api/discover/shelf?id=pornolab"),
      ctx(config({ prowlarr: false })),
    ),
    appError(404, "unknown_shelf"),
  );
});

test("the shelf: newest first, matched tiles carry the catalog title, no key or link anywhere", async () => {
  resetUpstream();
  // Eight rows: every ask ladder of the whole load fits inside the
  // matcher's own TPDB window (VELV-441), so the settled pattern is read
  // from one answer. The budget-paced fill across loads has its own test.
  upstream.searchRows = Array.from({ length: 8 }, (_, i) => row(i + 1));
  rm.setCatalogSearchForTest(async (q) => {
    if (q.kind !== "movie" || q.provider !== "tpdb") return searchPage([], q);
    const n = Number(/(\d+)$/.exec(q.query ?? "")?.[1]);
    return searchPage(
      !Number.isNaN(n) && n % 2 === 0
        ? [
            detail(`Release ${n}`, {
              studio: NA,
              imageUrl: "/api/art/x.jpg",
            }),
          ]
        : [],
      q,
    );
  });
  try {
    const ask = () =>
      discover
        .discoverShelf(
          new Request("http://x/api/discover/shelf?id=pornolab"),
          ctx(config({ whisparr: false })),
        )
        .then((r) => r.text());
    const text = await ask();
    const { shelf } = JSON.parse(text) as {
      shelf: {
        items: ReleaseTile[];
        grabEnabled: boolean;
        kind: string;
        pending?: number;
      };
    };
    assert.equal(shelf.kind, "releases");
    assert.equal(shelf.grabEnabled, false, "Whisparr delivery off");
    assert.equal(shelf.items.length, 8);
    assert.equal(shelf.items[0]!.release.seeders, 8, "newest first");
    // Eight eager releases match in the first answer; the background fill
    // of a bigger load is budget-paced and settles over later asks, which
    // the window test below pins.
    let settled = shelf;
    for (let i = 0; i < 100 && (settled.pending ?? 0) > 0; i += 1) {
      settled = (JSON.parse(await ask()) as { shelf: typeof settled }).shelf;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(settled.pending ?? 0, 0, "background fill settled");
    for (const t of settled.items) {
      const n = t.release.seeders!;
      assert.equal(t.match !== undefined, n % 2 === 0, `tile ${n}`);
      // The wire view carries no download URL, guid or host of its own.
      assert.equal("downloadUrl" in t.release, false);
      assert.equal("guid" in t.release, false);
    }
    for (const secret of [PKEY, "apikey", "downloadUrl", "prowlarr.example"]) {
      assert.ok(!text.includes(secret), secret);
    }
    // Every Prowlarr search was scoped to the PornoLab indexer.
    assert.ok(
      upstream.searchUrls.length > 0 &&
        upstream.searchUrls.every((u) => u.includes("indexerIds=41")),
    );
  } finally {
    rm.setCatalogSearchForTest(undefined);
  }
});

test("hidden titles show as text tiles with no art of any kind", async () => {
  resetUpstream();
  upstream.searchRows = [row(1), row(2)];
  rm.setCatalogSearchForTest(async (q) => {
    if (q.kind !== "movie" || q.provider !== "tpdb") return searchPage([], q);
    const n = Number(/(\d+)$/.exec(q.query ?? "")?.[1]);
    return searchPage(
      n === 2
        ? [
            detail(`Release ${n}`, {
              studio: NA,
              imageUrl: "/api/art/x.jpg",
              logoUrl: "/api/art/x-logo.png",
              tags: [{ id: "t1", name: "Hidden Thing" }],
            }),
          ]
        : [],
      q,
    );
  });
  try {
    storage.saveContentPreferences(OWNER_ID, {
      hiddenTags: [{ name: "Hidden Thing" }],
    });
    const shelf = await discover.buildShelf(
      "pornolab",
      ctx(),
      prefs(),
      "2026-12-19",
    );
    assert.ok(shelf);
    const tiles = shelf.items as ReleaseTile[];
    assert.equal(tiles.length, 2);
    const hiddenTile = tiles.find((t) => t.release.seeders === 2)!;
    assert.equal(hiddenTile.match, undefined);
    const other = tiles.find((t) => t.release.seeders === 1)!;
    assert.equal(other.match, undefined);
    // No studio assertion: the tile's studio-art field is gone (VELV-445),
    // so a hidden tile has no art to leak by construction.
    storage.saveContentPreferences(OWNER_ID, { hiddenTags: [] });
  } finally {
    rm.setCatalogSearchForTest(undefined);
  }
});

test("failed poster lookups name the provider on the shelf and search answers", async () => {
  resetUpstream();
  upstream.searchRows = [row(1), row(2)];
  rm.setCatalogSearchForTest(async (q) => {
    if (q.provider === "tpdb") throw new Error("TPDB down");
    return searchPage([], q);
  });
  try {
    const askShelf = async () => {
      const res = await discover.discoverShelf(
        new Request("http://x/api/discover/shelf?id=pornolab"),
        ctx(config({ whisparr: false })),
      );
      const parsed = JSON.parse(await res.text()) as {
        shelf: { posterErrors?: string[]; pending?: number };
      };
      return parsed.shelf;
    };
    const shelf = await askShelf();
    assert.deepEqual(shelf.posterErrors, ["tpdb"], "the shelf names tpdb");
    assert.equal(shelf.pending, 0, "both releases settled");

    const searchRes = await discover.pornolabSearch(
      new Request("http://x/api/discover/pornolab?q=Release"),
      ctx(config({ whisparr: false })),
    );
    const search = JSON.parse(await searchRes.text()) as {
      posterErrors?: string[];
    };
    assert.deepEqual(search.posterErrors, ["tpdb"], "the search names tpdb");

    // A settled rail without a failure carries no posterErrors key at all,
    // not an empty one.
    rm.setCatalogSearchForTest(async (q) => searchPage([], q));
    rm.resetMatchCache();
    const clean = await askShelf();
    assert.equal("posterErrors" in clean, false);
  } finally {
    rm.setCatalogSearchForTest(undefined);
  }
});

test("a provider failure under tiles that all got art names nobody", async () => {
  resetUpstream();
  upstream.searchRows = [row(1), row(2)];
  rm.setCatalogSearchForTest(async (q) => {
    if (q.provider === "tpdb") throw new Error("TPDB down");
    if (q.provider !== "stashdb" || q.kind !== "scene")
      return searchPage([], q);
    const wanted = q.query ?? "";
    if (wanted === "Busty Friend 1" || wanted === "Release 1") {
      return searchPage(
        [
          detail(wanted, {
            studio: NA,
            reference: { provider: "stashdb", kind: "scene", id: "s1" },
          }),
        ],
        q,
      );
    }
    // VELV-445 removed the loose tiers, so the second tile's poster also
    // comes from a strict match: the intent under test survives as "a tile
    // that got its poster never names a provider that threw before the
    // match", and a tile without a candidate keeps naming the failure.
    if (wanted === "Busty Friend 2" || wanted === "Release 2") {
      return searchPage(
        [
          detail(wanted, {
            studio: NA,
            reference: { provider: "stashdb", kind: "scene", id: "s2" },
          }),
        ],
        q,
      );
    }
    return searchPage([], q);
  });
  try {
    const got = await rm.releaseTiles([view(1, post(1)), view(2, post(2))], []);
    assert.equal(got.pending, 0);
    assert.deepEqual(
      got.posterErrors,
      [],
      "tiles with art never name a failed provider",
    );
    assert.equal(got.items[0]?.match?.title, titleOf(1), "strict match stands");
    assert.equal(
      got.items[1]?.match?.title,
      titleOf(2),
      "the second tile matched strictly too",
    );

    const res = await discover.discoverShelf(
      new Request("http://x/api/discover/shelf?id=pornolab"),
      ctx(config({ whisparr: false })),
    );
    const parsed = JSON.parse(await res.text()) as {
      shelf: { posterErrors?: string[] };
    };
    assert.equal(
      "posterErrors" in parsed.shelf,
      false,
      "the shelf omits the field when every tile has art",
    );
  } finally {
    rm.setCatalogSearchForTest(undefined);
  }
});

test("absent, disabled or empty PornoLab yields no shelf; an outage names itself", async () => {
  resetUpstream();
  rm.setCatalogSearchForTest(async (q) => searchPage([], q));
  try {
    for (const list of [
      [],
      [{ id: 41, name: "PornoLab", enable: false }],
      [{ id: 7, name: "Other", enable: true }],
    ]) {
      upstream.indexers = list;
      upstream.searchRows = [row(1)];
      assert.equal(await rm.pornolabShelf(config(), []), null);
    }
    upstream.indexers = [{ id: 41, name: "PornoLab", enable: true }];
    upstream.searchRows = [];
    assert.equal(await rm.pornolabShelf(config(), []), null, "no releases");

    upstream.searchRows = [row(1)];
    const down: IntegrationConfig = {
      ...config(),
      prowlarr: { url: "http://127.0.0.1:1", apiKey: PKEY },
    };
    const shelf = await discover.buildShelf(
      "pornolab",
      ctx(down),
      prefs(),
      "2026-12-19",
    );
    assert.equal(shelf?.error?.code, "upstream_unavailable");
    assert.equal(shelf?.items, undefined);
    assert.ok(!JSON.stringify(shelf).includes(PKEY));
  } finally {
    rm.setCatalogSearchForTest(undefined);
  }
});

// --- the rail search on the wire ---------------------------------------------

test("the rail search validates the query before anything else", async () => {
  resetUpstream();
  rm.setCatalogSearchForTest(async (q) => searchPage([], q));
  try {
    // No Prowlarr at all: validation must fire before any upstream contact.
    await assert.rejects(
      discover.pornolabSearch(
        new Request("http://x/api/discover/pornolab?q="),
        ctx(config({ prowlarr: false })),
      ),
      appError(400, "invalid_query"),
    );
    assert.equal(upstream.searchUrls.length, 0);
    await assert.rejects(
      discover.pornolabSearch(
        new Request("http://x/api/discover/pornolab?q=a"),
        ctx(),
      ),
      appError(400, "invalid_query"),
    );
    await assert.rejects(
      discover.pornolabSearch(
        new Request("http://x/api/discover/pornolab?q=x%00y"),
        ctx(),
      ),
      appError(400, "invalid_query"),
    );
    assert.equal(upstream.searchUrls.length, 0, "a bad query never searches");
  } finally {
    rm.setCatalogSearchForTest(undefined);
  }
});

test("the rail search is scoped to the PornoLab indexer on the wire", async () => {
  resetUpstream();
  // row(1) holds the most seeders but the oldest date: a seeders-first sort
  // or the untouched wire order would lead with something else than row(3).
  upstream.searchRows = [row(3), row(1, { seeders: 99 }), row(2)];
  rm.setCatalogSearchForTest(async (q) => searchPage([], q));
  try {
    const read = async (cfg: IntegrationConfig) => {
      const res = await discover.pornolabSearch(
        new Request("http://x/api/discover/pornolab?q=Release"),
        ctx(cfg),
      );
      return JSON.parse(await res.text()) as {
        query: string;
        items: ReleaseTile[];
        grabEnabled: boolean;
        pending: number;
      };
    };
    const body = await read(config({ whisparr: false }));
    assert.equal(body.query, "Release");
    assert.ok(Array.isArray(body.items));
    assert.ok(
      upstream.searchUrls.length > 0 &&
        upstream.searchUrls.every(
          (u) => u.includes("indexerIds=41") && u.includes("query=Release"),
        ),
      JSON.stringify(upstream.searchUrls),
    );
    assert.equal(body.items[0]!.release.seeders, 3, "newest first");
    assert.deepEqual(
      body.items.map((t) => t.release.seeders),
      [3, 2, 99],
      "publishDate order, not seeders or fixture order",
    );
    for (const t of body.items) {
      assert.equal("downloadUrl" in t.release, false);
      assert.equal("guid" in t.release, false);
      assert.equal("infoHash" in t.release, false);
    }
    assert.equal(typeof body.pending, "number");
    assert.ok(body.pending >= 0);
    assert.equal(body.grabEnabled, false, "Whisparr delivery off");

    assert.equal((await read(config())).grabEnabled, true);

    const text = JSON.stringify(body);
    for (const secret of [PKEY, "apikey", "downloadUrl", "prowlarr.example"]) {
      assert.ok(!text.includes(secret), secret);
    }
  } finally {
    rm.setCatalogSearchForTest(undefined);
  }
});

test("the rail search repeats one query once inside the TTL", async () => {
  resetUpstream();
  upstream.searchRows = [row(1), row(2)];
  rm.setCatalogSearchForTest(async (q) => searchPage([], q));
  try {
    const ask = () =>
      discover
        .pornolabSearch(
          new Request("http://x/api/discover/pornolab?q=Release"),
          ctx(),
        )
        .then((res) => res.json() as Promise<{ items: ReleaseTile[] }>);
    // Two concurrent first asks share the in-flight load: one search.
    const [first] = await Promise.all([ask(), ask()]);
    assert.equal(
      upstream.searchUrls.length,
      1,
      "concurrent same-query asks share one load",
    );
    assert.equal(first.items.length, 2);
    // A settled repeat answers from the cache: still one search, same tiles.
    const again = await ask();
    assert.equal(upstream.searchUrls.length, 1);
    assert.deepEqual(
      again.items,
      first.items,
      "the cached answer is the same tiles",
    );
    // A different query is its own upstream question again.
    upstream.searchUrls = [];
    const res = await discover.pornolabSearch(
      new Request("http://x/api/discover/pornolab?q=Naughty%20America"),
      ctx(),
    );
    await res.text();
    assert.equal(upstream.searchUrls.length, 1, "a new query searches again");
  } finally {
    rm.setCatalogSearchForTest(undefined);
  }
});

test("the rail search: no results and a missing indexer answer empty, not an error", async () => {
  resetUpstream();
  rm.setCatalogSearchForTest(async (q) => searchPage([], q));
  try {
    const ask = async () => {
      const res = await discover.pornolabSearch(
        new Request("http://x/api/discover/pornolab?q=Release"),
        ctx(),
      );
      return JSON.parse(await res.text()) as {
        items: ReleaseTile[];
        pending: number;
      };
    };
    upstream.searchRows = [];
    const empty = await ask();
    assert.deepEqual(empty.items, []);
    assert.equal(empty.pending, 0);

    upstream.indexers = [{ id: 7, name: "Other", enable: true }];
    // The indexer id rides the landed 10-minute cache, on purpose: a cache
    // hit answers with zero upstream requests, indexer list included. The
    // first ask cached id 41, so drop the caches to exercise the
    // missing-indexer path instead of the TTL.
    prowlarr.resetReleaseCache();
    upstream.searchUrls = []; // only the missing-indexer ask counts below
    const missing = await ask();
    assert.deepEqual(missing.items, []);
    assert.equal(upstream.searchUrls.length, 0, "no search fired at all");
  } finally {
    rm.setCatalogSearchForTest(undefined);
  }
});

test("the rail and its scoped search keep the newest 50 rows when seeders and dates disagree", async () => {
  resetUpstream();
  // 60 rows: dates rise with n while seeders fall, so the newest row holds
  // the fewest seeders. A seeders-first sort before the 50-row cap would
  // drop the newest ten rows and lead the rail with the oldest row.
  upstream.searchRows = Array.from({ length: 60 }, (_, i) =>
    row(i + 1, { seeders: 60 - i }),
  );
  rm.setCatalogSearchForTest(async (q) => searchPage([], q));
  try {
    const shelfRes = await discover.discoverShelf(
      new Request("http://x/api/discover/shelf?id=pornolab"),
      ctx(config({ whisparr: false })),
    );
    const { shelf } = JSON.parse(await shelfRes.text()) as {
      shelf: { items: ReleaseTile[] };
    };
    assert.equal(shelf.items.length, 50, "the cap still bounds the rail");
    assert.equal(
      shelf.items[0]!.release.seeders,
      1,
      "the newest row leads the rail though it holds the fewest seeders",
    );
    assert.deepEqual(
      shelf.items.map((t) => t.release.seeders),
      Array.from({ length: 50 }, (_, i) => i + 1),
      "newest first; only the ten oldest rows fell to the cap",
    );

    const searchRes = await discover.pornolabSearch(
      new Request("http://x/api/discover/pornolab?q=Release"),
      ctx(config({ whisparr: false })),
    );
    const body = JSON.parse(await searchRes.text()) as {
      items: ReleaseTile[];
    };
    assert.equal(body.items.length, 50, "the cap still bounds the search");
    assert.equal(
      body.items[0]!.release.seeders,
      1,
      "the scoped search leads with the newest row too",
    );
    assert.deepEqual(
      body.items.map((t) => t.release.seeders),
      Array.from({ length: 50 }, (_, i) => i + 1),
      "newest first, not the best-seeded 50 re-sorted",
    );
  } finally {
    rm.setCatalogSearchForTest(undefined);
  }
});

// --- property tier: the rail search's indexer pick ---------------------------

test("property: the PornoLab matcher picks only an enabled /pornolab/i name", () => {
  const indexerArb = fc.record({
    id: fc.oneof(
      fc.integer({ min: 1, max: 99999 }),
      fc.constant("junk"),
      fc.constant(null),
    ),
    name: fc.oneof(
      fc.constantFrom(
        "PornoLab",
        "pornolab",
        "PORNOlab",
        "Other",
        "Another Indexer",
      ),
      fc.string({ maxLength: 30 }),
    ),
    enable: fc.oneof(
      fc.constant(true),
      fc.constant(false),
      fc.constant("yes"),
      fc.constant(undefined),
    ),
  });
  fc.assert(
    fc.property(fc.array(indexerArb, { maxLength: 12 }), (list) => {
      const picked = prowlarr.pornolabIndexerOf(list);
      const eligible = list.filter(
        (e) =>
          e.enable === true &&
          typeof e.id === "number" &&
          Number.isInteger(e.id) &&
          /pornolab/i.test(String(e.name)),
      );
      if (eligible.length === 0) {
        assert.equal(picked, null);
        return;
      }
      // The oracle: the pick is the id of a record that is enabled,
      // integer-id and Pornolab-named, and the contract names the first
      // such record, not any of them.
      assert.ok(picked !== null);
      assert.ok(
        eligible.some((e) => e.id === picked),
        `picked ${String(picked)} matches no eligible record`,
      );
      assert.equal(picked, eligible[0]!.id);
    }),
  );
});

// --- the screenshot tier (VELV-430): the release's own topic art ------------

const ptopic = (id: number) =>
  `https://pornolab.net/forum/viewtopic.php?t=${id}`;
/** A view() whose infoUrl is a real PornoLab topic: the shape the screenshot
 * schedule reads. The id is chosen per test, so no two cases share a cache
 * entry even if resetImageCaches were missed. */
const pview = (n: number, id: number) => ({
  ...view(n, post(n)),
  infoUrl: ptopic(id),
});
const shotPage = (imgUrl: string): Uint8Array =>
  new TextEncoder().encode(
    `<html><body>` +
      `<div class="post_body"><var class="postImg" title="${imgUrl}"></var></div>` +
      `<div class="post_body">a reply keeps <var class="postImg" title="https://img.example/reply.jpg"></var></div>` +
      `</body></html>`,
  );
const noArtSearch = async (q: CatalogSearchQuery) => searchPage([], q);

test("a poster-less tile gains its topic screenshot once the background read lands", async () => {
  resetUpstream();
  images.setPageSpacingForTest(0);
  images.resetImageCaches();
  images.setTransportForTest(async (url) => {
    if (url === ptopic(401)) {
      return {
        bytes: shotPage("https://img.example/scene-401.jpg"),
        contentType: "text/html",
      };
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  rm.setCatalogSearchForTest(noArtSearch);
  try {
    const first = await rm.releaseTiles([pview(1, 401)], []);
    assert.equal(first.items[0]?.match, undefined);
    assert.equal(
      first.items[0]?.screenshot,
      undefined,
      "absent while the read is outstanding",
    );
    assert.equal(first.imagePending, 1);
    // Joins the read the rail build scheduled — condition-driven, no timer.
    await images.loadTopicImages(ptopic(401));
    const second = await rm.releaseTiles([pview(1, 401)], []);
    assert.equal(second.items[0]?.screenshot, "/api/releases/image/401-0");
    assert.equal(second.imagePending, 0);
  } finally {
    rm.setCatalogSearchForTest(undefined);
    images.setTransportForTest(undefined);
    images.resetImageCaches();
  }
});

test("an unfinished topic read counts as imagePending and stamps nothing", async () => {
  resetUpstream();
  images.setPageSpacingForTest(0);
  images.resetImageCaches();
  const gate = Promise.withResolvers<void>();
  let pageFetches = 0;
  images.setTransportForTest(async (url) => {
    if (url === ptopic(402)) {
      pageFetches += 1;
      await gate.promise;
      return {
        bytes: shotPage("https://img.example/scene-402.jpg"),
        contentType: "text/html",
      };
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  rm.setCatalogSearchForTest(noArtSearch);
  try {
    const whileUnread = await rm.releaseTiles([pview(1, 402)], []);
    assert.equal(whileUnread.items[0]?.screenshot, undefined);
    assert.equal(whileUnread.imagePending, 1);
    // Still in flight on the next load: queued or in flight both count as
    // pending, and the load shares the read instead of restarting it.
    const stillUnread = await rm.releaseTiles([pview(1, 402)], []);
    assert.equal(stillUnread.imagePending, 1);
    assert.equal(pageFetches, 1, "the in-flight read is shared, not restarted");
    gate.resolve();
    await images.loadTopicImages(ptopic(402));
    const landed = await rm.releaseTiles([pview(1, 402)], []);
    assert.equal(landed.items[0]?.screenshot, "/api/releases/image/402-0");
    assert.equal(landed.imagePending, 0);
  } finally {
    rm.setCatalogSearchForTest(undefined);
    images.setTransportForTest(undefined);
    images.resetImageCaches();
  }
});

test("a cached screenshot loses to a poster and wins over an empty imageUrl", async () => {
  resetUpstream();
  images.setPageSpacingForTest(0);
  images.resetImageCaches();
  images.setTransportForTest(async (url) => {
    if (url === ptopic(403) || url === ptopic(404)) {
      return {
        bytes: shotPage(`https://img.example/scene-${url.slice(-3)}.jpg`),
        contentType: "text/html",
      };
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  rm.setCatalogSearchForTest(async (q) => {
    if (q.kind !== "movie" || q.provider !== "tpdb") return searchPage([], q);
    const n = Number(/(\d+)$/.exec(q.query ?? "")?.[1]);
    // Release 1's match carries a real poster; release 2's match carries none.
    return searchPage(
      [
        detail(titleOf(n), {
          studio: NA,
          imageUrl: n === 1 ? "/api/art/poster.jpg" : "",
        }),
      ],
      q,
    );
  });
  try {
    // Prime both topic reads so the tile decision sees settled caches.
    assert.equal(
      await images.loadTopicImages(ptopic(403)),
      "https://img.example/scene-403.jpg",
    );
    assert.equal(
      await images.loadTopicImages(ptopic(404)),
      "https://img.example/scene-404.jpg",
    );
    const { items, imagePending } = await rm.releaseTiles(
      [pview(1, 403), pview(2, 404)],
      [],
    );
    assert.equal(imagePending, 0);
    const posterTile = items.find((t) => t.release.seeders === 1)!;
    assert.ok(posterTile.match);
    assert.equal(
      posterTile.screenshot,
      undefined,
      "the poster tier renders, so the screenshot stays absent",
    );
    const emptyTile = items.find((t) => t.release.seeders === 2)!;
    assert.ok(
      emptyTile.match,
      "the match frame stays; its empty imageUrl falls through",
    );
    assert.equal(emptyTile.screenshot, "/api/releases/image/404-0");
  } finally {
    rm.setCatalogSearchForTest(undefined);
    images.setTransportForTest(undefined);
    images.resetImageCaches();
  }
});

test("a failed topic read degrades to text, pending nothing, within the miss TTL", async () => {
  resetUpstream();
  images.setPageSpacingForTest(0);
  images.resetImageCaches();
  let pageFetches = 0;
  images.setTransportForTest(async () => {
    pageFetches += 1;
    throw new Error("topic page down");
  });
  rm.setCatalogSearchForTest(noArtSearch);
  try {
    const first = await rm.releaseTiles([pview(1, 405)], []);
    assert.equal(
      first.imagePending,
      1,
      "the read is outstanding until it fails",
    );
    await images.loadTopicImages(ptopic(405)); // joins the read, caches the failure
    const second = await rm.releaseTiles([pview(1, 405)], []);
    const tile = second.items[0]!;
    assert.equal(tile.match, undefined);
    assert.equal(
      tile.screenshot,
      undefined,
      "a failed read leaves the plain text tile",
    );
    assert.equal(
      second.imagePending,
      0,
      "a failed read is fresh under the short TTL, not pending",
    );
    assert.equal(
      pageFetches,
      1,
      "the fresh failure is not re-scheduled within the TTL",
    );
  } finally {
    rm.setCatalogSearchForTest(undefined);
    images.setTransportForTest(undefined);
    images.resetImageCaches();
  }
});

test("a hidden match leaves no catalog trace while the release's own screenshot stands", async () => {
  resetUpstream();
  images.setPageSpacingForTest(0);
  images.resetImageCaches();
  images.setTransportForTest(async (url) => {
    if (url === ptopic(406)) {
      return {
        bytes: shotPage("https://img.example/scene-406.jpg"),
        contentType: "text/html",
      };
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  rm.setCatalogSearchForTest(async (q) => {
    if (q.kind !== "movie" || q.provider !== "tpdb") return searchPage([], q);
    const n = Number(/(\d+)$/.exec(q.query ?? "")?.[1]);
    return searchPage(
      n === 2
        ? [
            detail(titleOf(2), {
              studio: NA,
              imageUrl: "/api/art/poster.jpg",
              tags: [{ id: "t1", name: "Hidden Thing" }],
            }),
          ]
        : [],
      q,
    );
  });
  try {
    // Release 1's topic has no servable page (the transport refuses it), so
    // its tile stays text; release 2's topic carries the screenshot.
    assert.equal(
      await images.loadTopicImages(ptopic(406)),
      "https://img.example/scene-406.jpg",
    );
    assert.equal(await images.loadTopicImages(ptopic(407)), null);
    storage.saveContentPreferences(OWNER_ID, {
      hiddenTags: [{ name: "Hidden Thing" }],
    });
    const { items, imagePending } = await rm.releaseTiles(
      [pview(1, 407), pview(2, 406)],
      prefs().hiddenTags,
    );
    assert.equal(imagePending, 0);
    const textTile = items.find((t) => t.release.seeders === 1)!;
    assert.equal(textTile.screenshot, undefined);
    const hidden = items.find((t) => t.release.seeders === 2)!;
    assert.equal(hidden.match, undefined, "no catalog match on the wire");
    assert.deepEqual(
      JSON.parse(JSON.stringify(hidden)),
      { release: hidden.release, screenshot: "/api/releases/image/406-0" },
      "the hidden match's art and title leave no trace; the release's own screenshot stands",
    );
  } finally {
    storage.saveContentPreferences(OWNER_ID, { hiddenTags: [] });
    rm.setCatalogSearchForTest(undefined);
    images.setTransportForTest(undefined);
    images.resetImageCaches();
  }
});
