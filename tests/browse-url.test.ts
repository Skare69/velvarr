import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BROWSE_KEYS,
  browseFilterHref,
  browseFilterPatch,
  clearBrowseKeys,
  countActiveFilters,
  performerModePatch,
  performersPatch,
  starredPatch,
  studiosPatch,
  typePatch,
  yearRangePatch,
  dateRangePatch,
  isCompleteDateEntry,
  type BrowseEntryState,
} from "../src/lib/browse-url.ts";
import { browseSortsFor, SORT_KEYS } from "../src/lib/sorts.ts";
import {
  parseBrowseQuery,
  planBrowseSides,
  type BrowsePlan,
} from "../src/server/browse.ts";
import { AppError } from "../src/server/http.ts";
import {
  CATALOG_YEAR_MAX,
  CATALOG_YEAR_MIN,
  type BrowseEntity,
} from "../src/lib/contracts.ts";
import * as fc from "fast-check";

// The drawer's starting state for the patch builders: the URL's tab, sort
// and entity lists exactly as browse-url's BrowseEntryState carries them.
const state = (
  overrides: Partial<BrowseEntryState> = {},
): BrowseEntryState => ({
  type: "all",
  sortRaw: "duration",
  dirRaw: "asc",
  performerMode: "all",
  performers: [],
  studios: [],
  performerStarred: false,
  ...overrides,
});

test("BROWSE_KEYS is the 23 canonical browse keys; the four legacy scalars stay listed", () => {
  // Contract move (VELV-166): performers/studios became JSON-array keys
  // beside performerMode/yearTo. The four scalar keys stay listed so
  // clearBrowseKeys still deletes them — only the server's legacy parse
  // and legacyBrowsePatch read them. Contract move: the drawer's release
  // date range added the inclusive upper bound `dateTo`.
  // Contract move (VELV-300): the request-state filters added `requested`
  // and `received`.
  assert.deepEqual([...BROWSE_KEYS].sort(), [
    "date",
    "dateTo",
    "date_operation",
    "direction",
    "exclude",
    "include",
    "perPage",
    "performerMode",
    "performerStarred",
    "performerStashdb",
    "performerTpdb",
    "performers",
    "q",
    "received",
    "requested",
    "sort",
    "studioMode",
    "studioStashdb",
    "studioTpdb",
    "studios",
    "type",
    "year",
    "yearTo",
  ]);
  assert.ok(BROWSE_KEYS.includes("performerStarred"));
  assert.ok(BROWSE_KEYS.includes("performers"));
  assert.ok(BROWSE_KEYS.includes("studios"));
  assert.ok(BROWSE_KEYS.includes("performerMode"));
  assert.ok(BROWSE_KEYS.includes("yearTo"));
});

test("clearBrowseKeys nulls every key; keep spares exactly the named keys", () => {
  const all = clearBrowseKeys();
  for (const key of BROWSE_KEYS) assert.equal(all[key], null);
  const kept = clearBrowseKeys(["type", "perPage"]);
  assert.deepEqual(Object.keys(kept).sort(), [
    "date",
    "dateTo",
    "date_operation",
    "direction",
    "exclude",
    "include",
    "performerMode",
    "performerStarred",
    "performerStashdb",
    "performerTpdb",
    "performers",
    "q",
    "received",
    "requested",
    "sort",
    "studioMode",
    "studioStashdb",
    "studioTpdb",
    "studios",
    "year",
    "yearTo",
  ]);
  // Callers spread extras after: the extra wins.
  assert.equal({ ...clearBrowseKeys(), type: "scene" }.type, "scene");
});

test("browseSortsFor offers exactly the shared table's per-tab sets", () => {
  // The offers derive from SORT_CAPABILITIES (lib/sorts.ts): the old All
  // pin (date+duration, drift against the server's mixed set) is gone —
  // All offers the merged set recency+duration, which the server accepts.
  assert.deepEqual(browseSortsFor("all"), ["recency", "duration"]);
  assert.deepEqual(browseSortsFor("movie"), [
    "relevance",
    "recency",
    "duration",
  ]);
  assert.deepEqual(browseSortsFor("scene"), [
    "title",
    "date",
    "duration",
    "trending",
    "popularity",
    "created",
    "updated",
  ]);
});

test("typePatch keeps a supported sort and drops an unsupported one", () => {
  // No entities: the patch is the plain tab-switch shape.
  assert.deepEqual(typePatch("all", "duration", "asc", [], "all", []), {
    type: null,
    sort: "duration",
    direction: "asc",
  });
  // recency is a merged All sort: kept, with its direction.
  assert.deepEqual(typePatch("all", "recency", "desc", [], "all", []), {
    type: null,
    sort: "recency",
    direction: "desc",
  });
  assert.deepEqual(typePatch("movie", "recency", "desc", [], "all", []), {
    type: "movie",
    sort: "recency",
    direction: "desc",
  });
  // relevance takes no direction: a stale direction is dropped, not sent.
  assert.deepEqual(typePatch("movie", "relevance", "desc", [], "all", []), {
    type: "movie",
    sort: "relevance",
    direction: null,
  });
  // A malformed direction value is dropped rather than sent into a 400.
  assert.deepEqual(typePatch("movie", "recency", "sideways", [], "all", []), {
    type: "movie",
    sort: "recency",
    direction: null,
  });
});

test("typePatch drops filmography-refused filters when TPDB entries leave the Scenes tab", () => {
  // The filmography route runs wherever TPDB qualifies (all/movie tabs);
  // moving there drops exactly what planBrowseSides refuses: query, year
  // range, date, sort — and the studios, unless a stashdb half survives
  // (that side still qualifies on All/Movies).
  const performer: BrowseEntity[] = [{ tpdb: "p1" }];
  assert.deepEqual(
    typePatch("movie", "duration", "desc", performer, "all", []),
    {
      type: "movie",
      q: null,
      year: null,
      yearTo: null,
      date: null,
      date_operation: null,
      dateTo: null,
      sort: null,
      direction: null,
      studios: null,
    },
  );
  assert.deepEqual(typePatch("all", "duration", "desc", performer, "all", []), {
    type: null,
    q: null,
    year: null,
    yearTo: null,
    date: null,
    date_operation: null,
    dateTo: null,
    sort: null,
    direction: null,
    studios: null,
  });
  // Studios rewrite to their stashdb halves (the URL carries JSON); a
  // tpdb-only studio drops out with the studio constraint it carried.
  const stashOnly: BrowseEntity[] = [{ stashdb: "s1" }];
  const unified: BrowseEntity[] = [
    { name: "Vixen", tpdb: "x1", stashdb: "s1" },
  ];
  assert.deepEqual(
    typePatch("movie", "duration", "desc", performer, "all", stashOnly).studios,
    JSON.stringify([{ stashdb: "s1" }]),
  );
  assert.deepEqual(
    typePatch("movie", "duration", "desc", performer, "all", unified).studios,
    JSON.stringify([{ name: "Vixen", stashdb: "s1" }]),
  );
  const tpdbOnlyStudio: BrowseEntity[] = [{ tpdb: "x1" }];
  assert.deepEqual(
    typePatch("movie", "duration", "desc", performer, "all", tpdbOnlyStudio)
      .studios,
    null,
  );
  // Any-mode performer pairs run the filmography route the same way.
  const pair: BrowseEntity[] = [{ tpdb: "p1" }, { tpdb: "p2" }];
  assert.deepEqual(
    typePatch("all", "title", "asc", pair, "any", []).sort,
    null,
  );
  // On the Scenes tab the pair composes: the stash side runs there, so the
  // normal per-type sort path applies — never the filmography reset.
  const unifiedPair: BrowseEntity[] = [{ tpdb: "p1", stashdb: "s1" }];
  assert.deepEqual(
    typePatch("scene", "duration", "desc", unifiedPair, "all", []),
    { type: "scene", sort: "duration", direction: "desc" },
  );
});

test("starredPatch off is a single null; on drops the performer entries and clamps movies to All", () => {
  assert.deepEqual(starredPatch(false, "all", "duration", "asc"), {
    performerStarred: null,
  });
  // Contract move (VELV-166): the picked performers ride the array keys —
  // the patch nulls the entries AND the legacy scalars.
  assert.deepEqual(starredPatch(true, "movie", "duration", "asc"), {
    performerStarred: "1",
    performers: null,
    performerMode: null,
    performerTpdb: null,
    performerStashdb: null,
    type: null,
    sort: "duration",
    direction: "asc",
  });
  // relevance is not an all-tab sort: the clamp drops it.
  assert.deepEqual(starredPatch(true, "movie", "relevance", "desc"), {
    performerStarred: "1",
    performers: null,
    performerMode: null,
    performerTpdb: null,
    performerStashdb: null,
    type: null,
    sort: null,
    direction: null,
  });
  const scene = starredPatch(true, "scene", "title", "asc");
  assert.equal(scene.type, undefined);
  assert.equal(scene.performers, null);
  assert.equal(scene.performerTpdb, null);
});

test("performersPatch replaces the list wholesale and drops starred", () => {
  // A stashdb-only pick on All keeps the scene side running with no other
  // clamp; a tpdb-known pick would start the filmography route (its reset
  // is pinned below).
  const next: BrowseEntity[] = [{ name: "Jane", stashdb: "s1" }];
  assert.deepEqual(performersPatch(next, state()), {
    performers: JSON.stringify(next),
    performerStarred: null,
  });
  // Emptying the list deletes the key; starred still drops (a change
  // always exits the starred filter, which refuses picked performers).
  assert.deepEqual(performersPatch([], state({ performerStarred: true })), {
    performers: null,
    performerStarred: null,
  });
  // An all-mode pair of one-sided entries qualifies NO side, even on All:
  // each source must know EVERY entry, so the patch clamps to the combined
  // browse (type already null on All; the sort re-clamps).
  const mixed: BrowseEntity[] = [{ tpdb: "p1" }, { stashdb: "s1" }];
  assert.deepEqual(performersPatch(mixed, state()), {
    performers: JSON.stringify(mixed),
    performerStarred: null,
    type: null,
    sort: "duration",
    direction: "asc",
  });
});

test("performersPatch clamps to All when no side qualifies on the tab", () => {
  // A tpdb-only pick on the Scenes tab: TPDB cannot run there and the
  // pick disqualifies stash — the grid would show an empty page naming
  // the wrong cause, so the patch drops to the combined browse.
  const next: BrowseEntity[] = [{ tpdb: "p1" }];
  assert.deepEqual(
    performersPatch(
      next,
      state({ type: "scene", sortRaw: "duration", dirRaw: "asc" }),
    ),
    {
      performers: JSON.stringify(next),
      performerStarred: null,
      type: null,
      sort: "duration",
      direction: "asc",
    },
  );
  // `title` is not an All sort: the clamp drops it, like starredPatch does.
  assert.deepEqual(
    performersPatch(
      next,
      state({ type: "scene", sortRaw: "title", dirRaw: "bad" }),
    ),
    {
      performers: JSON.stringify(next),
      performerStarred: null,
      type: null,
      sort: null,
      direction: null,
    },
  );
});

test("performersPatch applies the full filmography reset when the route runs after the change", () => {
  // Picking a tpdb-known performer on the Movies tab starts the filmography
  // route: it refuses query, includes, year range, date, studios and every
  // sort, so the same drop-set as before the array keys applies. The
  // current studios must keep a side alive (a stashdb-only studio would
  // disqualify the tpdb side in all mode and clamp instead).
  const next: BrowseEntity[] = [{ tpdb: "p1" }];
  const patch = performersPatch(
    next,
    state({
      type: "movie",
      performerMode: "any",
      studios: [{ tpdb: "x1" }],
    }),
  );
  assert.equal(patch.performers, JSON.stringify(next));
  assert.equal(patch.q, null);
  assert.equal(patch.include, null);
  assert.equal(patch.exclude, null);
  assert.equal(patch.year, null);
  assert.equal(patch.yearTo, null);
  assert.equal(patch.date, null);
  assert.equal(patch.date_operation, null);
  assert.equal(patch.studios, null);
  assert.equal(patch.studioMode, null);
  assert.equal(patch.sort, null);
  assert.equal(patch.direction, null);
  // `name` names the facet heading of the studio/tag constraints the reset
  // drops, so it dies with them.
  assert.equal(patch.name, null);
  // The tab stays out of the patch: Movies keeps running the route.
  assert.equal("type" in patch, false);
});

test("studiosPatch replaces the list; its only clamp is a tab neither source qualifies on", () => {
  const next: BrowseEntity[] = [{ stashdb: "s1" }];
  assert.deepEqual(studiosPatch(next, state()), {
    studios: JSON.stringify(next),
  });
  // Studios compose freely: no filmography reset, no starred interaction.
  const patch = studiosPatch(
    next,
    state({
      type: "scene",
      performers: [{ stashdb: "p1" }],
      performerMode: "any",
    }),
  );
  assert.deepEqual(patch, { studios: JSON.stringify(next) });
  // Clamps only when both sides die: a tpdb-only pick beside tpdb-only
  // performers on the Scenes tab.
  const tpdbOnly: BrowseEntity[] = [{ tpdb: "x1" }];
  const clamped = studiosPatch(
    tpdbOnly,
    state({
      type: "scene",
      performers: [{ tpdb: "p1" }],
      sortRaw: "duration",
      dirRaw: "asc",
    }),
  );
  assert.deepEqual(clamped, {
    studios: JSON.stringify(tpdbOnly),
    type: null,
    sort: "duration",
    direction: "asc",
  });
});

test("performerModePatch rides only the non-default mode when nothing else moves", () => {
  // `all` is the default: it never rides the URL.
  assert.deepEqual(performerModePatch("all", state()), {
    performerMode: null,
  });
  assert.deepEqual(performerModePatch("any", state()), {
    performerMode: "any",
  });
});

test("performerModePatch drops the filmography-refused set when the switch starts the route", () => {
  // In `all` mode the stashdb-only entry keeps TPDB off the page, so year,
  // q and sort are legal there. Switching to `any` starts the TPDB
  // filmography, and the route refuses them — the patch drops the same set
  // performersPatch drops when a pick starts the route.
  const tpdbId = "55b0c8d6-1111-4222-8333-444455556666";
  const stashId = "55b0c8d6-aaaa-4bbb-8ccc-ddddeeeeffff";
  const mixed = [{ tpdb: tpdbId }, { stashdb: stashId }];
  const started = performerModePatch(
    "any",
    state({ performers: mixed, performerMode: "all" }),
  );
  assert.equal(started.performerMode, "any");
  for (const key of [
    "q",
    "include",
    "exclude",
    "year",
    "yearTo",
    "date",
    "date_operation",
    "studios",
    "studioMode",
    "sort",
    "direction",
    "name",
  ] as const) {
    assert.equal(started[key], null, `${key} drops when the route starts`);
  }
  // The same switch without a TPDB-known entry starts no filmography, so
  // nothing else moves. A switch back to `all` over stashdb-only entries
  // keeps the StashDB side running — also no clamp.
  assert.deepEqual(
    performerModePatch(
      "any",
      state({ performers: [{ stashdb: stashId }], performerMode: "all" }),
    ),
    { performerMode: "any" },
  );
  assert.deepEqual(
    performerModePatch(
      "all",
      state({ performers: [{ stashdb: stashId }], performerMode: "any" }),
    ),
    { performerMode: null },
  );
  // A switch to `all` that leaves no side running (entries split across the
  // sources, no complete set anywhere) clamps to the combined browse.
  const stranded = performerModePatch(
    "all",
    state({ performers: mixed, performerMode: "any", type: "all" }),
  );
  assert.equal(stranded.performerMode, null);
  assert.equal(stranded.type, null);
  assert.equal(stranded.sort, "duration");
  assert.equal(stranded.direction, "asc");
  // A TPDB-only entry keeps the filmography (and the tab) on a switch to
  // `any` on the Movies tab: the clamp fires and drops the route's set.
  const onMovies = performerModePatch(
    "any",
    state({
      performers: [{ tpdb: tpdbId }],
      performerMode: "all",
      type: "movie",
    }),
  );
  assert.equal(onMovies.year, null);
  assert.equal(onMovies.type, undefined);
});

test("yearRangePatch writes the pair, deletes an absent or repeated upper bound, and refuses date windows", () => {
  // A real range keeps both bounds and drops any date window — including
  // the date range's `dateTo`, which the server refuses beside a year.
  const noDate = { date: null, date_operation: null, dateTo: null };
  assert.deepEqual(yearRangePatch("1990", "2000"), {
    year: "1990",
    yearTo: "2000",
    ...noDate,
  });
  // An empty upper bound deletes yearTo (the range ends at year).
  assert.deepEqual(yearRangePatch("1990", ""), {
    year: "1990",
    yearTo: null,
    ...noDate,
  });
  // A repeated year is a single-year window: yearTo stays off the URL.
  assert.deepEqual(yearRangePatch("1990", "1990"), {
    year: "1990",
    yearTo: null,
    ...noDate,
  });
  // An empty lower bound clears the whole range.
  assert.deepEqual(yearRangePatch("", ""), {
    year: null,
    yearTo: null,
    ...noDate,
  });
});

test("isCompleteDateEntry holds back the zero-padded years Chrome reports while a year is typed", () => {
  // Chrome's date input reports each digit typed into the year segment as
  // a full date: typing 1980 reads 0001, 0019, 0198, then 1980. Committing
  // the padded ones reset the segment, so they wait for the box's blur.
  assert.deepEqual(
    ["0001-12-31", "0019-12-31", "0198-12-31", "1980-12-31"].map(
      isCompleteDateEntry,
    ),
    [false, false, false, true],
  );
  // A cleared box is complete (it removes the bound).
  assert.equal(isCompleteDateEntry(""), true);
  // No catalog range: dates the server takes outside 1900-2100 commit too.
  for (const d of ["1896-01-01", "1899-12-31", "2101-01-01", "21980-03-11"])
    assert.equal(isCompleteDateEntry(d), true, d);
});

test("dateRangePatch writes the range on the existing date keys and drops a year window", () => {
  const noYear = { year: null, yearTo: null };
  // From and to: a `>=` start date plus the inclusive dateTo.
  assert.deepEqual(dateRangePatch("2019-01-01", "2021-12-31"), {
    ...noYear,
    date: "2019-01-01",
    date_operation: ">=",
    dateTo: "2021-12-31",
  });
  // Bounds in the wrong order swap instead of sending a refused range.
  assert.deepEqual(
    dateRangePatch("2021-12-31", "2019-01-01"),
    dateRangePatch("2019-01-01", "2021-12-31"),
  );
  // One bound alone is the plain `>=` or `<=` pair the server always took.
  assert.deepEqual(dateRangePatch("2019-01-01", ""), {
    ...noYear,
    date: "2019-01-01",
    date_operation: ">=",
    dateTo: null,
  });
  assert.deepEqual(dateRangePatch("", "2021-12-31"), {
    ...noYear,
    date: "2021-12-31",
    date_operation: "<=",
    dateTo: null,
  });
  // Both empty clears every date key.
  assert.deepEqual(dateRangePatch("", ""), {
    ...noYear,
    date: null,
    date_operation: null,
    dateTo: null,
  });
});

test("countActiveFilters counts scalars and arrays, skips the carriers and the new keys", () => {
  assert.equal(countActiveFilters({}), 0);
  assert.equal(
    countActiveFilters({
      q: "x",
      year: "2020",
      yearTo: "2021",
      sort: "duration",
      performerStarred: true,
    }),
    // yearTo is a range bound of `year`, not a filter of its own.
    4,
  );
  assert.equal(
    countActiveFilters({
      performers: [{}, {}, {}],
      studios: [{}, {}],
      performerMode: "any",
    }),
    // Entry arrays count their entries; performerMode is a carrier.
    5,
  );
  assert.equal(
    countActiveFilters({
      include: [{ name: "a", href: "#" }],
      exclude: [
        { name: "b", href: "#" },
        { name: "c", href: "#" },
      ],
    }),
    3,
  );
  assert.equal(
    countActiveFilters({
      type: "movie",
      perPage: "60",
      direction: "asc",
      date_operation: "=",
      performerMode: "any",
      yearTo: "2020",
    }),
    0,
  );
  // The request-state filters count one each.
  assert.equal(countActiveFilters({ requested: "no", received: "yes" }), 2);
});

// Mirror test: every patch this module emits must parse into a query the
// server's planBrowseSides accepts — the client policy never forms a 400.
function patchToQuery(patch: Record<string, string | null>): URLSearchParams {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(patch)) {
    if (value !== null) params.set(key, value);
  }
  return params;
}

function applyPatch(
  params: URLSearchParams,
  patch: Record<string, string | null>,
): URLSearchParams {
  const out = new URLSearchParams(params);
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) out.delete(key);
    else out.set(key, value);
  }
  return out;
}

function assertPlanAccepts(params: URLSearchParams): BrowsePlan {
  const plan = planBrowseSides(parseBrowseQuery(params));
  assert.ok(Array.isArray(plan.sides));
  return plan;
}

test("mirror: patched queries always pass parseBrowseQuery + planBrowseSides", () => {
  // parseBrowseQuery validates provider ids as UUIDs, so the mirror uses
  // well-formed ones — the parser must accept what the patches emit.
  const tpdbId = "55b0c8d6-1111-4222-8333-444455556666";
  const stashId = "55b0c8d6-aaaa-4bbb-8ccc-ddddeeeeffff";
  // Exclusivity pair never forms: starring after picked performers drops
  // them.
  assertPlanAccepts(
    patchToQuery(starredPatch(true, "movie", "duration", "asc")),
  );
  // A performer pick on the Scenes tab: the patch clamps to All, and the
  // clamped URL plans with at least one side.
  const tpdbOnly: BrowseEntity[] = [{ tpdb: tpdbId }];
  const clamped = performersPatch(
    tpdbOnly,
    state({
      type: "scene",
      sortRaw: "title",
      dirRaw: "asc",
      performers: [],
    }),
  );
  const clampedPlan = assertPlanAccepts(patchToQuery(clamped));
  assert.ok(clampedPlan.sides.length > 0);
  // The filmography reset after a pick on Movies: the patched URL carries
  // the performer entries and nothing the route refuses. The current
  // studios stay tpdb-known so the route's side keeps qualifying (a
  // stashdb-only studio would disqualify it in all mode and clamp).
  const filmPatch = performersPatch(
    [{ tpdb: tpdbId, stashdb: stashId }],
    state({
      type: "movie",
      studios: [{ tpdb: tpdbId }],
      performers: [],
    }),
  );
  const filmParams = patchToQuery({
    ...filmPatch,
    performers: filmPatch.performers ?? "",
  });
  assert.equal(filmParams.get("studios"), null);
  assert.equal(filmParams.get("yearTo"), null);
  const filmPlan = assertPlanAccepts(filmParams);
  assert.equal(filmPlan.filmography, true);
  // Studios compose on a typed tab: the patch never clamps a qualified tab.
  const studioState = state({
    type: "scene",
    performers: [{ stashdb: stashId }],
    performerMode: "any",
  });
  const studioPatch = studiosPatch([{ stashdb: stashId }], studioState);
  const studioParams = new URLSearchParams({
    type: "scene",
    performers: JSON.stringify([{ stashdb: stashId }]),
    performerMode: "any",
  });
  // URLSearchParams never deep-equals a plain object (its entries are not
  // own properties) — compare the patch object itself.
  assert.deepEqual(studiosPatch([{ stashdb: stashId }], studioState), {
    studios: JSON.stringify([{ stashdb: stashId }]),
  });
  assertPlanAccepts(applyPatch(studioParams, studioPatch));
  // A year range on All survives the mirror: parse + plan accept the pair.
  assertPlanAccepts(patchToQuery(yearRangePatch("1990", "2000")));
  assertPlanAccepts(
    applyPatch(
      new URLSearchParams("year=1990"),
      yearRangePatch("1990", "2000"),
    ),
  );
  // The all/any toggle alone never forms a 400 — even beside entries that
  // start the filmography on the switch (the clamp drops the refused keys;
  // none are present here).
  const anyModeUrl = applyPatch(
    new URLSearchParams({
      performers: JSON.stringify([{ tpdb: tpdbId }, { stashdb: stashId }]),
    }),
    performerModePatch(
      "any",
      state({
        performers: [{ tpdb: tpdbId }, { stashdb: stashId }],
        performerMode: "all",
      }),
    ),
  );
  assertPlanAccepts(anyModeUrl);
  // And beside keys the route refuses: the clamp drops them, so the patched
  // URL parses and plans cleanly instead of 400ing.
  const anyModeClamped = applyPatch(
    new URLSearchParams({
      performers: JSON.stringify([{ tpdb: tpdbId }, { stashdb: stashId }]),
      year: "2020",
      q: "term",
      sort: "duration",
      direction: "asc",
    }),
    performerModePatch(
      "any",
      state({
        performers: [{ tpdb: tpdbId }, { stashdb: stashId }],
        performerMode: "all",
      }),
    ),
  );
  assert.equal(anyModeClamped.get("year"), null);
  assert.equal(anyModeClamped.get("q"), null);
  assert.equal(anyModeClamped.get("sort"), null);
  assertPlanAccepts(anyModeClamped);
});

// --- property tests (fast-check, fixed seed 42 per property) ---

// DATE_OPS is not exported from src/server/browse.ts; inlined from its
// definition there (const DATE_OPS, ~line 88).
const DATE_OPS = ["<", "<=", "=", ">", ">="] as const;

test("property: parseBrowseQuery never throws non-AppError on arbitrary junk params", () => {
  // Oracle: total function — every input either returns or throws AppError.
  const junkKeys = ["x", "1", "type ", "sort", "year", "perPage", "date"];
  fc.assert(
    fc.property(
      fc.dictionary(
        fc.constantFrom(...BROWSE_KEYS, ...junkKeys),
        fc.string({ maxLength: 40 }),
        {
          maxKeys: 6,
        },
      ),
      (map) => {
        try {
          parseBrowseQuery(new URLSearchParams(map));
        } catch (err) {
          assert.ok(
            err instanceof AppError,
            `expected AppError, got ${String(err)}`,
          );
        }
      },
    ),
    { seed: 42, numRuns: 100 },
  );
});

test("property: canonical query round trips through parseBrowseQuery unchanged", () => {
  // Oracle: serialization is canonical — parse(serialize(parse(q))) === parse(q).
  const isoDate = fc
    .tuple(
      fc.integer({ min: 1600, max: 2800 }),
      fc.integer({ min: 1, max: 12 }),
      fc.integer({ min: 1, max: 28 }),
    )
    .map(
      ([y, m, d]) =>
        `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`,
    );
  // Per-kind ids must not repeat (the parser refuses duplicates with
  // invalid_search — that refusal is pinned separately in browse.test.ts).
  const entityList = (
    kind: "performer" | "studio",
  ): fc.Arbitrary<{ name?: string; tpdb?: string; stashdb?: string }[]> =>
    fc.nat(4).chain((extra) => {
      const n = 1 + extra;
      return fc
        .tuple(
          fc.uniqueArray(
            kind === "studio"
              ? fc.oneof(
                  fc.uuid(),
                  fc.stringMatching(/^[a-z0-9][a-z0-9-]{0,20}$/),
                )
              : fc.uuid(),
            { minLength: n, maxLength: n },
          ),
          fc.uniqueArray(fc.uuid(), { minLength: n, maxLength: n }),
          fc.array(fc.constantFrom("tpdb", "stashdb", "both"), {
            minLength: n,
            maxLength: n,
          }),
          fc.array(
            fc.option(fc.stringMatching(/^[a-z0-9]{1,20}$/), {
              nil: undefined,
            }),
            {
              minLength: n,
              maxLength: n,
            },
          ),
        )
        .map(([tpdbs, stashdbs, shapes, names]) => {
          let ti = 0;
          let si = 0;
          const out: {
            name?: string;
            tpdb?: string;
            stashdb?: string;
          }[] = [];
          for (let i = 0; i < n; i++) {
            const e: { name?: string; tpdb?: string; stashdb?: string } = {};
            if (names[i] !== undefined) e.name = names[i];
            if (shapes[i] !== "stashdb") e.tpdb = tpdbs[ti++];
            if (shapes[i] !== "tpdb") e.stashdb = stashdbs[si++];
            out.push(e);
          }
          return out;
        });
    });
  // Labels stay [a-z0-9]: punctuation-only labels normalize to nothing and
  // are rejected by parseTagSelections; spaces would break the trim round trip.
  const selection = fc.record({
    name: fc.stringMatching(/^[a-z0-9]{1,20}$/),
    tpdb: fc.option(fc.uuid(), { nil: undefined }),
    stashdb: fc.option(fc.uuid(), { nil: undefined }),
  });
  // parseTagSelections consolidates selections sharing a folded label
  // (normalizeFacetName), so the generator emits distinct labels. Generated
  // names are [a-z0-9], where the fold is the identity — distinct labels
  // can never merge, and the exact compare below measures parsing, not
  // consolidation.
  const selectionList = fc
    .array(selection, { maxLength: 3 })
    .map((list) => [
      ...new Map(list.map((s) => [s.name, s] as const)).values(),
    ]);
  // Stashdb-only entries: every entry carries a stashdb id, so the
  // withChildren server rule (needs a stashdb studio, refuses tpdb studios)
  // holds by construction instead of by post-hoc filtering.
  const stashOnlyStudios: fc.Arbitrary<
    { name?: string; tpdb?: string; stashdb?: string }[]
  > = fc.nat(4).chain((extra) => {
    const n = 1 + extra;
    return fc
      .tuple(
        fc.uniqueArray(fc.uuid(), { minLength: n, maxLength: n }),
        fc.array(
          fc.option(fc.stringMatching(/^[a-z0-9]{1,20}$/), { nil: undefined }),
          {
            minLength: n,
            maxLength: n,
          },
        ),
      )
      .map(([stashdbs, names]) =>
        stashdbs.map((stashdb, i) => ({
          ...(names[i] !== undefined ? { name: names[i] } : {}),
          stashdb,
        })),
      );
  });
  // The exclusivity rules are encoded in GENERATION, not fc.pre filters: a
  // filtered combination space rejects so many samples that shrinking
  // dominates the run time. One boolean decides each pairwise-exclusive
  // branch (date window vs year range, starred vs picks, withChildren vs
  // free studios); the sort's direction rides only an existing sort.
  const canonicalQueryArb = fc
    .record({
      type: fc.option(fc.constantFrom("all", "movie", "scene"), {
        nil: undefined,
      }),
      sort: fc.option(fc.constantFrom(...SORT_KEYS), { nil: undefined }),
      performerStarred: fc.boolean(),
      withChildren: fc.boolean(),
      useDate: fc.boolean(),
      performerMode: fc.option(fc.constantFrom("all", "any"), {
        nil: undefined,
      }),
      performers: entityList("performer"),
      studios: entityList("studio"),
      stashStudios: stashOnlyStudios,
      page: fc.integer({ min: 1, max: 1000 }),
      perPage: fc.integer({ min: 1, max: 100 }),
      // [a-z0-9] never trims to nothing.
      q: fc.option(fc.stringMatching(/^[a-z0-9]{1,40}$/), { nil: undefined }),
      include: fc.option(selectionList, { nil: undefined }),
      exclude: fc.option(selectionList, { nil: undefined }),
    })
    .chain((flags) =>
      fc.record({
        type: fc.constant(flags.type),
        sort: fc.constant(flags.sort),
        performerStarred: fc.constant(
          flags.performerStarred ? ("1" as const) : undefined,
        ),
        // Starred refuses picked performers of any shape.
        performers: flags.performerStarred
          ? fc.constant<{ name?: string; tpdb?: string; stashdb?: string }[]>(
              [],
            )
          : fc.constant(flags.performers),
        // withChildren needs a stashdb studio and refuses tpdb studios.
        studioMode: flags.withChildren
          ? fc.constant<"exact" | "withChildren" | undefined>("withChildren")
          : fc.option(fc.constantFrom("exact", "withChildren"), {
              nil: undefined,
            }),
        studios: fc.constant(
          flags.withChildren ? flags.stashStudios : flags.studios,
        ),
        performerMode: fc.constant(flags.performerMode),
        direction:
          flags.sort !== undefined
            ? fc.option(fc.constantFrom("asc", "desc"), { nil: undefined })
            : fc.constant<"asc" | "desc" | undefined>(undefined),
        // A date window and a year range are different release-time
        // vocabularies and never combine.
        date: flags.useDate
          ? fc.option(isoDate, { nil: undefined })
          : fc.constant<string | undefined>(undefined),
        dateOperation: flags.useDate
          ? fc.option(fc.constantFrom(...DATE_OPS), { nil: undefined })
          : fc.constant<string | undefined>(undefined),
        years: flags.useDate
          ? fc.constant<[number, number] | undefined>(undefined)
          : fc.option(
              fc.tuple(
                fc.integer({ min: CATALOG_YEAR_MIN, max: CATALOG_YEAR_MAX }),
                fc.integer({ min: CATALOG_YEAR_MIN, max: CATALOG_YEAR_MAX }),
              ),
              { nil: undefined },
            ),
        page: fc.constant(flags.page),
        perPage: fc.constant(flags.perPage),
        q: fc.constant(flags.q),
        include: fc.constant(flags.include),
        exclude: fc.constant(flags.exclude),
      }),
    )
    // date and date_operation always travel as a pair; the option nils
    // could still split them, so normalize instead of reject.
    .map((g) =>
      g.date === undefined || g.dateOperation === undefined
        ? { ...g, date: undefined, dateOperation: undefined }
        : g,
    );

  fc.assert(
    fc.property(canonicalQueryArb, (g) => {
      // The years tuple is a range: the parser refuses an inverted pair.
      const year = g.years !== undefined ? Math.min(...g.years) : undefined;
      const yearTo = g.years !== undefined ? Math.max(...g.years) : undefined;
      const params = new URLSearchParams();
      if (g.type !== undefined) params.set("type", g.type);
      if (g.studioMode !== undefined) params.set("studioMode", g.studioMode);
      if (g.sort !== undefined) params.set("sort", g.sort);
      if (g.direction !== undefined) params.set("direction", g.direction);
      if (g.date !== undefined) params.set("date", g.date);
      if (g.dateOperation !== undefined)
        params.set("date_operation", g.dateOperation);
      if (year !== undefined) params.set("year", String(year));
      if (yearTo !== undefined && yearTo !== year)
        params.set("yearTo", String(yearTo));
      params.set("page", String(g.page));
      params.set("perPage", String(g.perPage));
      if (g.q !== undefined) params.set("q", g.q);
      if (g.performerStarred !== undefined)
        params.set("performerStarred", g.performerStarred);
      if (g.performerMode === "any") params.set("performerMode", "any");
      params.set("performers", JSON.stringify(g.performers));
      params.set("studios", JSON.stringify(g.studios));
      if (g.include !== undefined)
        params.set("include", JSON.stringify(g.include));
      if (g.exclude !== undefined)
        params.set("exclude", JSON.stringify(g.exclude));

      const p1 = parseBrowseQuery(params);
      // Input oracle: p1 must hold the generated fields themselves. The
      // p2 === p1 compare below cannot see a parser that drops a field —
      // a lossy parse round trips against itself.
      assert.equal(p1.type, g.type ?? "all");
      assert.equal(p1.studioMode, g.studioMode ?? "exact");
      assert.equal(p1.sort, g.sort);
      assert.equal(p1.direction, g.direction);
      assert.equal(p1.date, g.date);
      assert.equal(p1.dateOperation, g.dateOperation);
      assert.equal(p1.year, year);
      assert.equal(p1.yearTo, yearTo === year ? undefined : yearTo);
      assert.equal(p1.page, g.page);
      assert.equal(p1.perPage, g.perPage);
      assert.equal(p1.q, g.q);
      assert.equal(
        p1.performerStarred,
        g.performerStarred === "1" ? true : undefined,
      );
      assert.equal(p1.performerMode, g.performerMode === "any" ? "any" : "all");
      assert.deepEqual(
        p1.performers,
        g.performers.map((e) => ({
          ...(e.name !== undefined ? { name: e.name } : {}),
          ...(e.tpdb !== undefined ? { tpdb: e.tpdb } : {}),
          ...(e.stashdb !== undefined ? { stashdb: e.stashdb } : {}),
        })),
      );
      assert.deepEqual(
        p1.studios,
        g.studios.map((e) => ({
          ...(e.name !== undefined ? { name: e.name } : {}),
          ...(e.tpdb !== undefined ? { tpdb: e.tpdb } : {}),
          ...(e.stashdb !== undefined ? { stashdb: e.stashdb } : {}),
        })),
      );
      // fast-check records are null-prototype and deepStrictEqual compares
      // prototypes, so rebuild plain copies in the parser's own key shape
      // (ids present-but-undefined, as parseTagSelections emits).
      assert.deepEqual(
        p1.include,
        (g.include ?? []).map((s) => ({
          name: s.name,
          tpdb: s.tpdb,
          stashdb: s.stashdb,
        })),
      );
      assert.deepEqual(
        p1.exclude,
        (g.exclude ?? []).map((s) => ({
          name: s.name,
          tpdb: s.tpdb,
          stashdb: s.stashdb,
        })),
      );
      const out = new URLSearchParams();
      out.set("type", p1.type);
      out.set("studioMode", p1.studioMode);
      out.set("page", String(p1.page));
      out.set("perPage", String(p1.perPage));
      if (p1.q !== undefined) out.set("q", p1.q);
      if (p1.include.length > 0) out.set("include", JSON.stringify(p1.include));
      if (p1.exclude.length > 0) out.set("exclude", JSON.stringify(p1.exclude));
      out.set("performers", JSON.stringify(p1.performers));
      out.set("studios", JSON.stringify(p1.studios));
      if (p1.performerMode === "any") out.set("performerMode", "any");
      if (p1.performerStarred) out.set("performerStarred", "1");
      if (p1.date !== undefined && p1.dateOperation !== undefined) {
        out.set("date", p1.date);
        out.set("date_operation", p1.dateOperation);
      }
      if (p1.sort !== undefined) out.set("sort", p1.sort);
      if (p1.direction !== undefined) out.set("direction", p1.direction);
      if (p1.year !== undefined) out.set("year", String(p1.year));
      if (p1.yearTo !== undefined) out.set("yearTo", String(p1.yearTo));
      const p2 = parseBrowseQuery(out);
      assert.deepStrictEqual(
        JSON.parse(JSON.stringify(p2)),
        JSON.parse(JSON.stringify(p1)),
      );
    }),
    { seed: 42, numRuns: 150 },
  );
});

// --- detail-page entry points (VELV-362 triage): browseFilterHref and
// browseFilterPatch had no suite coverage; these pin the wire shape. ---

// The fresh-browse skeleton browseFilterPatch emits for every entry point:
// every browse key cleared, the jump's own view keys set.
const freshBrowse: Record<string, string | null> = {
  type: null,
  q: null,
  include: null,
  exclude: null,
  studios: null,
  studioTpdb: null,
  studioStashdb: null,
  performers: null,
  performerMode: null,
  performerTpdb: null,
  performerStashdb: null,
  performerStarred: null,
  requested: null,
  received: null,
  studioMode: null,
  year: null,
  yearTo: null,
  date: null,
  date_operation: null,
  dateTo: null,
  sort: null,
  direction: null,
  perPage: null,
  view: "titles",
  name: null,
  provider: null,
  moviePage: null,
  scenePage: null,
  kind: null,
  id: null,
};

// Callers carry count-style extras on their tag objects; only the
// selection fields may reach the wire.
const countedTag = {
  name: "Horror",
  tpdb: "t1",
  stashdb: "s1",
  count: 3,
  href: "#",
};

test("browseFilterPatch lands a detail entry point on the titles view with only the filter's own keys", () => {
  // A TPDB performer rides the movies tab; a StashDB performer rides the
  // scenes tab and keeps the display label it was picked with.
  assert.deepEqual(
    browseFilterPatch({ param: "performerTpdb", provider: "tpdb", id: "p1" }),
    { ...freshBrowse, type: "movie", performers: '[{"tpdb":"p1"}]' },
  );
  assert.deepEqual(
    browseFilterPatch({
      param: "performerStashdb",
      provider: "stashdb",
      id: "s1",
      name: "Bob",
    }),
    {
      ...freshBrowse,
      type: "scene",
      name: "Bob",
      performers: '[{"name":"Bob","stashdb":"s1"}]',
    },
  );
  // Studios ride the same tab rules; a StashDB studio with children
  // carries the studioMode carrier on top.
  assert.deepEqual(
    browseFilterPatch({
      param: "studioTpdb",
      provider: "tpdb",
      id: "st1",
      name: "ACME",
    }),
    {
      ...freshBrowse,
      type: "movie",
      name: "ACME",
      studios: '[{"name":"ACME","tpdb":"st1"}]',
    },
  );
  assert.deepEqual(
    browseFilterPatch({
      param: "studioStashdb",
      provider: "stashdb",
      id: "st2",
      studioMode: "withChildren",
    }),
    {
      ...freshBrowse,
      type: "scene",
      studios: '[{"stashdb":"st2"}]',
      studioMode: "withChildren",
    },
  );
  // A year entry point rides the movies tab on either provider and lands
  // on the year key itself.
  assert.deepEqual(
    browseFilterPatch({ param: "year", provider: "tpdb", id: "1990" }),
    { ...freshBrowse, type: "movie", year: "1990" },
  );
  assert.deepEqual(
    browseFilterPatch({ param: "year", provider: "stashdb", id: "1990" }),
    { ...freshBrowse, type: "movie", year: "1990" },
  );
});

test("browseFilterPatch merges the counterpart id into one performers entry and drops the type", () => {
  // One entry carries every known id so browse runs both sides at once;
  // no single tab can host the pair, so the type drops to All.
  assert.deepEqual(
    browseFilterPatch({
      param: "performerTpdb",
      provider: "tpdb",
      id: "p1",
      name: "Alice",
      counterpart: { param: "performerStashdb", id: "s9" },
    }),
    {
      ...freshBrowse,
      name: "Alice",
      performers: '[{"name":"Alice","tpdb":"p1","stashdb":"s9"}]',
    },
  );
  assert.deepEqual(
    browseFilterPatch({
      param: "performerStashdb",
      provider: "stashdb",
      id: "s1",
      counterpart: { param: "performerTpdb", id: "p2" },
    }),
    { ...freshBrowse, performers: '[{"stashdb":"s1","tpdb":"p2"}]' },
  );
});

test("browseFilterPatch rides the tag selection fields and drops count-style extras", () => {
  // An include entry point lands on the scenes tab on StashDB and carries
  // the tag's selection fields only — count and href never reach the wire.
  assert.deepEqual(
    browseFilterPatch({
      param: "include",
      provider: "stashdb",
      id: "horror",
      tag: countedTag,
    }),
    {
      ...freshBrowse,
      type: "scene",
      include: '[{"name":"Horror","tpdb":"t1","stashdb":"s1"}]',
    },
  );
  // A performer entry point carries its tag beside the constraint so the
  // grid filters both at once.
  assert.deepEqual(
    browseFilterPatch({
      param: "performerStashdb",
      provider: "stashdb",
      id: "s1",
      tag: { name: "Drama", stashdb: "t2" },
    }),
    {
      ...freshBrowse,
      type: "scene",
      include: '[{"name":"Drama","stashdb":"t2"}]',
      performers: '[{"stashdb":"s1"}]',
    },
  );
  // An include entry point without a tag falls back to its provider id.
  assert.deepEqual(
    browseFilterPatch({ param: "include", provider: "stashdb", id: "horror" }),
    { ...freshBrowse, type: "scene", include: "horror" },
  );
});

test("browseFilterHref builds the real /? href from the patch's set keys only", () => {
  // Middle-click opens the same browse a plain click opens in place: null
  // keys never appear on the wire, and the query is percent-encoded
  // exactly as a browser address bar carries it.
  assert.equal(
    browseFilterHref({ param: "performerTpdb", provider: "tpdb", id: "p1" }),
    "/?type=movie&performers=%5B%7B%22tpdb%22%3A%22p1%22%7D%5D&view=titles",
  );
  assert.equal(
    browseFilterHref({
      param: "performerTpdb",
      provider: "tpdb",
      id: "p1",
      name: "Alice",
      counterpart: { param: "performerStashdb", id: "s9" },
      tag: { name: "Horror", tpdb: "t1" },
    }),
    "/?include=%5B%7B%22name%22%3A%22Horror%22%2C%22tpdb%22%3A%22t1%22%7D%5D&performers=%5B%7B%22name%22%3A%22Alice%22%2C%22tpdb%22%3A%22p1%22%2C%22stashdb%22%3A%22s9%22%7D%5D&view=titles&name=Alice",
  );
  assert.equal(
    browseFilterHref({
      param: "studioStashdb",
      provider: "stashdb",
      id: "st2",
      studioMode: "withChildren",
    }),
    "/?type=scene&studios=%5B%7B%22stashdb%22%3A%22st2%22%7D%5D&studioMode=withChildren&view=titles",
  );
  assert.equal(
    browseFilterHref({ param: "year", provider: "tpdb", id: "1990" }),
    "/?type=movie&year=1990&view=titles",
  );
});

test("studiosPatch writes the JSON list and deletes the key for an empty list", () => {
  // An empty list clears the constraint; a list rides as its JSON.
  assert.deepEqual(studiosPatch([], state()), { studios: null });
  assert.deepEqual(studiosPatch([{ name: "ACME", tpdb: "st1" }], state()), {
    studios: '[{"name":"ACME","tpdb":"st1"}]',
  });
});

test("dateRangePatch swaps out-of-order bounds and keeps a repeated bound as a point", () => {
  // Wrong order swaps: the wire always carries the earlier date as the
  // `>=` bound and the later one as the inclusive dateTo.
  assert.deepEqual(dateRangePatch("2021-12-31", "2019-01-01"), {
    year: null,
    yearTo: null,
    date: "2019-01-01",
    date_operation: ">=",
    dateTo: "2021-12-31",
  });
  // In order, the range stays as given (the swap never fires).
  assert.deepEqual(dateRangePatch("2019-01-01", "2021-12-31"), {
    year: null,
    yearTo: null,
    date: "2019-01-01",
    date_operation: ">=",
    dateTo: "2021-12-31",
  });
  // A repeated bound is a single-day window in the `>=` form.
  assert.deepEqual(dateRangePatch("2019-01-01", "2019-01-01"), {
    year: null,
    yearTo: null,
    date: "2019-01-01",
    date_operation: ">=",
    dateTo: "2019-01-01",
  });
});

test("isCompleteDateEntry rejects strings that are not a complete date value", () => {
  // The regex anchors both ends: junk before or after a valid date body
  // is not a value a date input can commit, and one-digit segments are
  // not complete either.
  assert.deepEqual(
    [
      "",
      "2020-01-01",
      "0001-01-01",
      "2020-1-01",
      "2020-01-1",
      "x2020-01-01",
      "2020-01-01x",
      "2020-01-011",
    ].map(isCompleteDateEntry),
    [true, true, false, false, false, false, false, false],
  );
});

test("countActiveFilters never counts the dateTo range bound", () => {
  assert.equal(countActiveFilters({ dateTo: "2020-12-31" }), 0);
  // It still counts the constraints beside it.
  assert.equal(
    countActiveFilters({ date: "2020-01-01", dateTo: "2020-12-31" }),
    1,
  );
});

test("property: dateRangePatch always reports the ordered bounds on the date keys", () => {
  // Oracle: the bounds sort themselves — the earlier date is the `>=`
  // bound, the later one the inclusive dateTo; a missing lower bound
  // degrades to the plain `<=` form.
  const oracle = (from: string, to: string): Record<string, string | null> => {
    const none = { year: null, yearTo: null };
    if (from !== "" && to !== "") {
      const [lo, hi] = to < from ? [to, from] : [from, to];
      return { ...none, date: lo, date_operation: ">=", dateTo: hi };
    }
    if (to !== "") {
      return { ...none, date: to, date_operation: "<=", dateTo: null };
    }
    if (from !== "") {
      return { ...none, date: from, date_operation: ">=", dateTo: null };
    }
    return { ...none, date: null, date_operation: null, dateTo: null };
  };
  fc.assert(
    fc.property(
      fc.string({ maxLength: 20 }),
      fc.string({ maxLength: 20 }),
      (from, to) => {
        assert.deepEqual(dateRangePatch(from, to), oracle(from, to));
      },
    ),
    { seed: 42, numRuns: 200 },
  );
});

test("property: isCompleteDateEntry judges a date-shaped value by its unpadded year", () => {
  // A native date input only reports "" or YYYY-MM-DD; within that shape
  // the zero-padded years Chrome types hold the entry back, every other
  // complete date commits.
  const digit = fc.nat(9).map(String);
  const dateShape = fc
    .tuple(digit, digit, digit, digit, digit, digit, digit, digit)
    .map(
      ([a, b, c, d, m1, m2, d1, d2]) =>
        `${a}${b}${c}${d}-${m1}${m2}-${d1}${d2}`,
    );
  fc.assert(
    fc.property(dateShape, (v) => {
      assert.equal(isCompleteDateEntry(v), v[0] !== "0");
    }),
    { seed: 42, numRuns: 100 },
  );
});
