// Exact-number pins for the prose-search scoring helpers: every case here
// fails if a computation drifts. Fixed inputs only, no fixtures and no
// generated values; the parse checks for the gold fixtures live in
// tests/prose-gold.test.ts.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  allSourcesInText,
  categoryValues,
  exactFields,
  f1Of,
  includeGroupingMatch,
  microF1,
  normalizeValue,
  percentile,
  repairReplySchemaOk,
  skippedMatch,
  sourceInText,
  titleWordsMatch,
  type ExactField,
} from "../src/lib/prose-score.ts";
import type { RepairItem } from "../src/lib/prose-repair.ts";

// The draft shape arrives through the scoring API itself, so the tests never
// import prose-draft.ts.
type Draft = Parameters<typeof exactFields>[0];

const EMPTY: Draft = {
  type: null,
  titleWords: null,
  include: [],
  exclude: [],
  performers: { mode: "all", names: [] },
  studios: { names: [], withChildren: null },
  followedPerformers: null,
  year: null,
  date: null,
  sort: null,
  skipped: [],
};

const draft = (over: Partial<Draft> = {}): Draft => ({ ...EMPTY, ...over });

const cited = (value: string, source = value) => ({ value, source });

const term = (...values: string[]) => ({
  alternatives: values.map((value) => cited(value, "x")),
});

const skip = (
  text: string,
  reason: Draft["skipped"][number]["reason"] = "unclear",
): Draft["skipped"][number] => ({ text, reason });

const sortBy = (
  key: NonNullable<Draft["sort"]>["key"],
  direction: NonNullable<Draft["sort"]>["direction"],
  source = "s",
): NonNullable<Draft["sort"]> => ({ key, direction, source });

const yearOf = (
  from: number,
  to: number,
  source = "s",
): NonNullable<Draft["year"]> => ({ from, to, source });

const dateOf = (
  operation: NonNullable<Draft["date"]>["operation"],
  date: string,
  source = "s",
): NonNullable<Draft["date"]> => ({ operation, date, source });

const grouping = (
  expected: Draft["include"],
  actual: Draft["include"] | null,
): boolean =>
  includeGroupingMatch(
    draft({ include: expected }),
    actual === null ? null : { ...EMPTY, include: actual },
  );

const skips = (
  expected: Draft["skipped"],
  actual: Draft["skipped"] | null,
): boolean =>
  skippedMatch(
    { ...EMPTY, skipped: expected },
    actual === null ? null : { ...EMPTY, skipped: actual },
  );

test("normalizeValue: NFC, then trim, then lowercase", () => {
  assert.equal(normalizeValue("  Am\u00e9lie "), "am\u00e9lie");
  assert.equal(normalizeValue("ame\u0301lie"), "am\u00e9lie");
  assert.equal(normalizeValue("ANAL"), "anal");
});

test("sourceInText: the source occurs exactly, character for character", () => {
  assert.equal(sourceInText("watch night scenes", "night"), true);
  // The card's "occurs exactly": case and whitespace are not tolerance.
  assert.equal(sourceInText("watch NIGHT scenes", "Night"), false);
  assert.equal(sourceInText("watch night scenes", "NIGHT   scenes"), false);
  // No Unicode normalization either: a decomposed é in the source is not
  // the composed é of the text. Exact means the same code points.
  assert.equal(sourceInText("watch Amélie", "Ame\u0301lie"), false);
  assert.equal(sourceInText("watch Ame\u0301lie", "Ame\u0301lie"), true);
  assert.equal(sourceInText("watch night scenes", ""), false);
  assert.equal(sourceInText("watch night scenes", "   "), false);
  assert.equal(sourceInText("short", "a much longer source phrase"), false);
});

test("categoryValues flattens and normalizes each category", () => {
  const mixed = draft({
    include: [term("Anal", "oral"), term("  Vintage ")],
    exclude: [cited("Old Men", "older man")],
    performers: {
      mode: "any",
      names: [cited("Kira Vane"), cited("lena fox")],
    },
    studios: {
      names: [cited("Velvet Line Studios")],
      withChildren: null,
    },
  });
  assert.deepEqual(categoryValues(mixed, "include"), [
    "anal",
    "oral",
    "vintage",
  ]);
  assert.deepEqual(categoryValues(mixed, "exclude"), ["old men"]);
  assert.deepEqual(categoryValues(mixed, "performers"), [
    "kira vane",
    "lena fox",
  ]);
  assert.deepEqual(categoryValues(mixed, "studios"), ["velvet line studios"]);
});

test("microF1 counts multisets exactly", () => {
  assert.deepEqual(
    microF1(["anal", "anal", "oral"], ["anal", "oral", "oral", "anal"]),
    { tp: 3, fp: 1, fn: 0 },
  );
  assert.deepEqual(microF1(["anal"], ["oral"]), { tp: 0, fp: 1, fn: 1 });
  assert.deepEqual(microF1(["anal"], ["anal", "anal"]), {
    tp: 1,
    fp: 1,
    fn: 0,
  });
  assert.deepEqual(microF1(["Am\u00e9lie"], ["ame\u0301lie"]), {
    tp: 1,
    fp: 0,
    fn: 0,
  });
});

test("f1Of: nothing expected and produced is perfect, all surplus is zero", () => {
  assert.equal(f1Of(microF1([], [])), 1);
  assert.equal(f1Of(microF1([], ["x"])), 0);
  assert.equal(f1Of({ tp: 2, fp: 0, fn: 0 }), 1);
  assert.equal(f1Of({ tp: 1, fp: 1, fn: 1 }), 0.5);
  assert.equal(f1Of({ tp: 0, fp: 2, fn: 3 }), 0);
});

test("exactFields type: same decision or both null", () => {
  assert.equal(exactFields(draft(), draft()).type, true);
  assert.equal(
    exactFields(draft({ type: { value: "movie", source: "movies" } }), draft())
      .type,
    false,
  );
  assert.equal(
    exactFields(
      draft({ type: { value: "movie", source: "a" } }),
      draft({ type: { value: "movie", source: "b" } }),
    ).type,
    true,
  );
  assert.equal(
    exactFields(
      draft({ type: { value: "movie", source: "a" } }),
      draft({ type: { value: "scene", source: "a" } }),
    ).type,
    false,
  );
});

test("exactFields sort: key and direction, null-aware", () => {
  assert.equal(exactFields(draft(), draft()).sort, true);
  assert.equal(
    exactFields(draft({ sort: sortBy("recency", null) }), draft()).sort,
    false,
  );
  assert.equal(
    exactFields(
      draft({ sort: sortBy("recency", null, "a") }),
      draft({ sort: sortBy("recency", null, "b") }),
    ).sort,
    true,
  );
  assert.equal(
    exactFields(
      draft({ sort: sortBy("recency", null) }),
      draft({ sort: sortBy("duration", null) }),
    ).sort,
    false,
  );
  assert.equal(
    exactFields(
      draft({ sort: sortBy("recency", null) }),
      draft({ sort: sortBy("recency", "asc") }),
    ).sort,
    false,
  );
  assert.equal(
    exactFields(
      draft({ sort: sortBy("recency", "asc") }),
      draft({ sort: sortBy("recency", "desc") }),
    ).sort,
    false,
  );
});

test("exactFields year: same window or both null", () => {
  assert.equal(exactFields(draft(), draft()).year, true);
  assert.equal(
    exactFields(draft({ year: yearOf(1990, 1999) }), draft()).year,
    false,
  );
  assert.equal(
    exactFields(
      draft({ year: yearOf(1990, 1999, "a") }),
      draft({ year: yearOf(1990, 1999, "b") }),
    ).year,
    true,
  );
  assert.equal(
    exactFields(
      draft({ year: yearOf(1990, 1999) }),
      draft({ year: yearOf(1990, 2019) }),
    ).year,
    false,
  );
  assert.equal(
    exactFields(
      draft({ year: yearOf(1990, 1999) }),
      draft({ year: yearOf(1991, 1999) }),
    ).year,
    false,
  );
});

test("exactFields date: operation and day, day compared normalized", () => {
  assert.equal(exactFields(draft(), draft()).date, true);
  assert.equal(
    exactFields(draft({ date: dateOf("<", "2020-03-01") }), draft()).date,
    false,
  );
  assert.equal(
    exactFields(
      draft({ date: dateOf("<", "2020-03-01", "a") }),
      draft({ date: dateOf("<", "2020-03-01", "b") }),
    ).date,
    true,
  );
  assert.equal(
    exactFields(
      draft({ date: dateOf("<", "  2020-03-01") }),
      draft({ date: dateOf("<", "2020-03-01") }),
    ).date,
    true,
  );
  assert.equal(
    exactFields(
      draft({ date: dateOf("<", "2020-03-01") }),
      draft({ date: dateOf("<=", "2020-03-01") }),
    ).date,
    false,
  );
  assert.equal(
    exactFields(
      draft({ date: dateOf("<", "2020-03-01") }),
      draft({ date: dateOf("<", "2020-04-01") }),
    ).date,
    false,
  );
});

test("exactFields performersMode: the mode always compares", () => {
  assert.equal(exactFields(draft(), draft()).performersMode, true);
  assert.equal(
    exactFields(
      draft({ performers: { mode: "all", names: [] } }),
      draft({ performers: { mode: "any", names: [] } }),
    ).performersMode,
    false,
  );
  assert.equal(
    exactFields(
      draft({
        performers: { mode: "any", names: [cited("Kira Vane")] },
      }),
      draft({ performers: { mode: "any", names: [] } }),
    ).performersMode,
    true,
  );
});

test("exactFields presence-only fields ignore the source", () => {
  assert.equal(exactFields(draft(), draft()).studiosWithChildren, true);
  assert.equal(
    exactFields(
      draft({ studios: { names: [], withChildren: { source: "with kids" } } }),
      draft(),
    ).studiosWithChildren,
    false,
  );
  assert.equal(
    exactFields(
      draft({ studios: { names: [], withChildren: { source: "a" } } }),
      draft({ studios: { names: [], withChildren: { source: "b" } } }),
    ).studiosWithChildren,
    true,
  );
  assert.equal(exactFields(draft(), draft()).followedPerformers, true);
  assert.equal(
    exactFields(draft({ followedPerformers: { source: "followed" } }), draft())
      .followedPerformers,
    false,
  );
  assert.equal(
    exactFields(
      draft({ followedPerformers: { source: "a" } }),
      draft({ followedPerformers: { source: "b" } }),
    ).followedPerformers,
    true,
  );
});

test("exactFields: a null draft fails every field, even the null ones", () => {
  const none: Record<ExactField, boolean> = {
    type: false,
    sort: false,
    year: false,
    date: false,
    performersMode: false,
    studiosWithChildren: false,
    followedPerformers: false,
  };
  assert.deepEqual(exactFields(EMPTY, null), none);
  assert.deepEqual(
    exactFields(
      draft({
        type: { value: "movie", source: "movies" },
        year: yearOf(1990, 1999),
      }),
      null,
    ),
    none,
  );
});

test("includeGroupingMatch: OR groups compare as a set", () => {
  assert.equal(grouping([term("a", "b")], [term("b", "a")]), true);
  assert.equal(grouping([term("a", "b")], [term("a"), term("b")]), false);
  assert.equal(grouping([term("a")], [term("a", "c")]), false);
  assert.equal(grouping([term("a"), term("b")], [term("b"), term("a")]), true);
  assert.equal(grouping([], []), true);
  assert.equal(grouping([term("Old Men")], [term("old men")]), true);
  // Sets, not multisets: duplicates collapse on both sides.
  assert.equal(
    grouping([term("anal", "oral")], [term("anal", "anal", "oral")]),
    true,
  );
  assert.equal(
    grouping(
      [term("anal", "oral")],
      [term("anal", "oral"), term("anal", "oral")],
    ),
    true,
  );
  assert.equal(grouping([term("a")], null), false);
});

test("skippedMatch: (text, reason) pairs compare as a set", () => {
  assert.equal(
    skips(
      [skip("hmm whatever"), skip("dunno", "not_a_filter")],
      [skip("dunno", "not_a_filter"), skip("hmm whatever")],
    ),
    true,
  );
  assert.equal(
    skips([skip("hmm whatever")], [skip("hmm whatever", "not_a_filter")]),
    false,
  );
  assert.equal(
    skips([skip("hmm whatever")], [skip("hmm whatever"), skip("extra")]),
    false,
  );
  assert.equal(skips([skip("Hmm Whatever")], [skip("hmm whatever")]), true);
  // Sets, not multisets: the same pair twice collapses.
  assert.equal(
    skips(
      [skip("hmm whatever", "unclear")],
      [skip("hmm whatever", "unclear"), skip("hmm whatever", "unclear")],
    ),
    true,
  );
  assert.equal(skips([skip("hmm whatever")], null), false);
});

test("titleWordsMatch: both sides must agree on title words", () => {
  assert.equal(titleWordsMatch(draft(), draft()), true);
  assert.equal(
    titleWordsMatch(draft({ titleWords: cited("night") }), draft()),
    false,
  );
  assert.equal(
    titleWordsMatch(
      draft({ titleWords: cited("  Nightawks ") }),
      draft({ titleWords: cited("nightawks") }),
    ),
    true,
  );
  assert.equal(
    titleWordsMatch(
      draft({ titleWords: cited("nightawks") }),
      draft({ titleWords: cited("blues") }),
    ),
    false,
  );
  // A null actual fails even against a null expectation, like every other
  // actual-null bar.
  assert.equal(titleWordsMatch(draft(), null), false);
  assert.equal(
    titleWordsMatch(draft({ titleWords: cited("night") }), null),
    false,
  );
});

// One source per draft field, each an exact substring of the text below.
const CITED_TEXT =
  "movies titled night, anal or oral but not older man, with Kira Vane " +
  "and Lena Fox from Velvet Line Studios with child studios, only people " +
  "I follow, from 1990 to 1999, before 2020-03-01, longest first, " +
  "hmm whatever";

const citedDraft = (over: Partial<Draft> = {}): Draft =>
  draft({
    type: { value: "movie", source: "movies" },
    titleWords: cited("night", "titled night"),
    include: [{ alternatives: [cited("anal"), cited("oral")] }],
    exclude: [cited("older man")],
    performers: {
      mode: "any",
      names: [cited("Kira Vane"), cited("Lena Fox")],
    },
    studios: {
      names: [cited("Velvet Line Studios")],
      withChildren: { source: "with child studios" },
    },
    followedPerformers: { source: "people I follow" },
    year: { from: 1990, to: 1999, source: "from 1990 to 1999" },
    date: {
      operation: "<",
      date: "2020-03-01",
      source: "before 2020-03-01",
    },
    sort: { key: "duration", direction: "desc", source: "longest first" },
    skipped: [skip("hmm whatever")],
    ...over,
  });

test("allSourcesInText: every citation and skipped text occurs", () => {
  assert.equal(allSourcesInText(CITED_TEXT, citedDraft()), true);
  // No sources at all: nothing to fail.
  assert.equal(allSourcesInText(CITED_TEXT, draft()), true);
  assert.equal(
    allSourcesInText(
      CITED_TEXT,
      citedDraft({
        type: { value: "movie", source: "MOVIES" },
        performers: {
          mode: "any",
          names: [cited("Kira Vane", "KIRA  VANE"), cited("Lena Fox")],
        },
      }),
    ),
    false,
  );
  assert.equal(
    allSourcesInText(
      CITED_TEXT,
      citedDraft({ exclude: [cited("older man", "vintage")] }),
    ),
    false,
  );
  assert.equal(
    allSourcesInText(
      CITED_TEXT,
      citedDraft({ include: [{ alternatives: [cited("anal", "")] }] }),
    ),
    false,
  );
  assert.equal(
    allSourcesInText(
      CITED_TEXT,
      citedDraft({ skipped: [skip("ghost words")] }),
    ),
    false,
  );
});

test("percentile: nearest rank over a sorted copy", () => {
  assert.equal(percentile([3, 1, 2], 50), 2);
  assert.equal(percentile([1, 2, 3, 4], 95), 4);
  assert.equal(percentile([10], 50), 10);
  assert.equal(percentile([], 50), 0);
  assert.equal(percentile([5, 1, 2, 1], 25), 1);
  const order = [3, 1, 2];
  percentile(order, 50);
  assert.deepEqual(order, [3, 1, 2]);
});

// The raw repair reply check: the parser silently drops invalid entries, so
// the eval grades the reply itself against the phrases and their candidates.
const repairItems: RepairItem[] = [
  {
    phrase: "old men",
    candidates: [
      { name: "Older Man", catalogs: ["tpdb"] },
      { name: "Old & Young", catalogs: ["stashdb"] },
    ],
  },
  {
    phrase: "poolside",
    candidates: [{ name: "Pool", catalogs: ["tpdb"] }],
  },
];

test("repairReplySchemaOk: only real phrases, only candidate tags, exact shape", () => {
  const ok = (picks: unknown) =>
    assert.deepEqual(repairReplySchemaOk({ picks }, repairItems), { ok: true });
  const reasonOf = (answer: unknown): string => {
    const result = repairReplySchemaOk(answer, repairItems);
    // The not-ok pins assert the discriminated shape, not just falsiness.
    assert.equal(result.ok, false);
    return result.ok ? "" : result.reason;
  };
  // Valid: phrases and tags of the request, folded (case and whitespace);
  // duplicate candidate tags stay ok, empty tags and empty picks too.
  ok([{ phrase: "old men", tags: ["Older Man"] }]);
  ok([
    { phrase: "  OLD   MEN ", tags: ["older    man"] },
    { phrase: "poolside", tags: [] },
  ]);
  ok([]);
  ok([{ phrase: "old men", tags: ["Older Man", "Older Man"] }]);
  // The reply envelope and every entry shape.
  assert.match(reasonOf(42), /not a JSON object/);
  assert.match(reasonOf({}), /holds keys .* want picks/);
  assert.match(
    reasonOf({ picks: [], note: "also this" }),
    /holds keys .* want picks/,
  );
  assert.match(reasonOf({ picks: "picks" }), /picks is not an array/);
  assert.match(reasonOf({ picks: [42] }), /entry 0 is not an object/);
  assert.match(
    reasonOf({ picks: [{ phrase: "old men", tags: [], extra: 1 }] }),
    /entry 0 has keys .*extra/,
  );
  assert.match(
    reasonOf({ picks: [{ phrase: "old men" }] }),
    /entry 0 has keys .*phrase and tags/,
  );
  assert.match(
    reasonOf({ picks: [{ phrase: 7, tags: [] }] }),
    /entry 0 has a phrase that is not a string/,
  );
  assert.match(
    reasonOf({ picks: [{ phrase: "old men", tags: "Older Man" }] }),
    /entry 0 has tags that are not a list of strings/,
  );
  assert.match(
    reasonOf({ picks: [{ phrase: "old men", tags: [7] }] }),
    /entry 0 has tags that are not a list of strings/,
  );
  // Phrases must be the request's, tags the phrase's own candidates.
  assert.match(
    reasonOf({ picks: [{ phrase: "young women", tags: [] }] }),
    /"young women" is not one of the request's phrases/,
  );
  assert.match(
    reasonOf({ picks: [{ phrase: "old men", tags: ["Twins"] }] }),
    /"Twins" is not a candidate of phrase "old men"/,
  );
});

test("repairReplySchemaOk: more than the pick cap per phrase is not ok", () => {
  // Gold case "outdoor hot tub" (tests/fixtures/prose-repair-gold.jsonl,
  // the crossover wishlist request): five real candidates. A raw reply that
  // names all five parses to three picks (parseProseRepair truncates), so
  // the raw-reply gate must reject it before the truncation can score F1.
  const items: RepairItem[] = [
    {
      phrase: "outdoor hot tub",
      candidates: [
        { name: "Outdoor", catalogs: ["tpdb"] },
        { name: "Outdoors", catalogs: ["stashdb"] },
        { name: "Hot Tub", catalogs: ["tpdb"] },
        { name: "Pool", catalogs: ["tpdb", "stashdb"] },
        { name: "Beach", catalogs: ["tpdb", "stashdb"] },
      ],
    },
  ];
  const result = repairReplySchemaOk(
    {
      picks: [
        {
          phrase: "outdoor hot tub",
          tags: ["Outdoor", "Outdoors", "Hot Tub", "Pool", "Beach"],
        },
      ],
    },
    items,
  );
  assert.equal(result.ok, false);
  assert.match(
    result.ok ? "" : result.reason,
    /names 5 distinct picks, at most 3/,
  );
  // The cap counts distinct folded tags: three distinct stay ok, and
  // repeats or case-and-spacing variants do not raise the count.
  assert.deepEqual(
    repairReplySchemaOk(
      {
        picks: [
          {
            phrase: "outdoor hot tub",
            tags: ["Outdoor", "Outdoors", "Hot Tub"],
          },
        ],
      },
      items,
    ),
    { ok: true },
  );
  assert.deepEqual(
    repairReplySchemaOk(
      {
        picks: [
          {
            phrase: "outdoor hot tub",
            tags: ["Outdoor", "Outdoor", "Outdoors", "outdoor   "],
          },
        ],
      },
      items,
    ),
    { ok: true },
  );
  // The parser accumulates across entries for one phrase, so the cap
  // counts across entries too: 3 + 2 tags in two entries is a truncated
  // reply, not an ok one.
  const split = repairReplySchemaOk(
    {
      picks: [
        { phrase: "outdoor hot tub", tags: ["Outdoor", "Outdoors", "Hot Tub"] },
        { phrase: "OUTDOOR HOT TUB", tags: ["Pool", "Beach"] },
      ],
    },
    items,
  );
  assert.equal(split.ok, false);
  assert.match(
    split.ok ? "" : split.reason,
    /names 5 distinct picks, at most 3/,
  );
});
