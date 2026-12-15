// Exact-number pins for the prose-search scoring helpers: every case here
// fails if a computation drifts. Fixed inputs only, no fixtures and no
// generated values; the parse checks for the gold fixtures live in
// tests/prose-gold.test.ts.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  allSourcesInText,
  categoryValues,
  DRAFT_BARS,
  exactFields,
  f1Of,
  gradeDraft,
  gradeRepair,
  includeGroupingMatch,
  microF1,
  normalizeValue,
  percentile,
  REPAIR_BARS,
  redactKey,
  repairReplySchemaOk,
  skippedMatch,
  sourceInText,
  titleWordsMatch,
  type DraftResult,
  type ExactField,
  type RepairResult,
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

// --- VELV-362 triage: exact pins for the mutants that survived the gate ---

test("exactFields: a null expectation fails when only the actual decides", () => {
  assert.equal(
    exactFields(draft(), draft({ type: { value: "movie", source: "movies" } }))
      .type,
    false,
  );
  assert.equal(
    exactFields(draft(), draft({ sort: sortBy("recency", null) })).sort,
    false,
  );
  assert.equal(
    exactFields(draft(), draft({ year: yearOf(1990, 1999) })).year,
    false,
  );
  assert.equal(
    exactFields(draft(), draft({ date: dateOf("<", "2020-03-01") })).date,
    false,
  );
  assert.equal(
    exactFields(
      draft(),
      draft({ studios: { names: [], withChildren: { source: "with kids" } } }),
    ).studiosWithChildren,
    false,
  );
  assert.equal(
    exactFields(draft(), draft({ followedPerformers: { source: "followed" } }))
      .followedPerformers,
    false,
  );
});

test("titleWordsMatch: a null expectation against real words fails", () => {
  assert.equal(
    titleWordsMatch(draft(), draft({ titleWords: cited("night") })),
    false,
  );
});

test("allSourcesInText: each field's citation must occur in the text", () => {
  // One field at a time: a citation the text does not hold fails the check,
  // so a dropped push cannot pass silently.
  assert.equal(
    allSourcesInText(
      CITED_TEXT,
      citedDraft({ titleWords: cited("night", "midnight") }),
    ),
    false,
  );
  assert.equal(
    allSourcesInText(
      CITED_TEXT,
      citedDraft({
        studios: {
          names: [cited("Velvet Line Studios", "Magenta Studios")],
          withChildren: { source: "with child studios" },
        },
      }),
    ),
    false,
  );
  assert.equal(
    allSourcesInText(
      CITED_TEXT,
      citedDraft({
        studios: {
          names: [cited("Velvet Line Studios")],
          withChildren: { source: "with kid studios" },
        },
      }),
    ),
    false,
  );
  assert.equal(
    allSourcesInText(
      CITED_TEXT,
      citedDraft({ followedPerformers: { source: "people they follow" } }),
    ),
    false,
  );
  assert.equal(
    allSourcesInText(
      CITED_TEXT,
      citedDraft({ year: yearOf(1990, 1999, "from 1990 to 2000") }),
    ),
    false,
  );
  assert.equal(
    allSourcesInText(
      CITED_TEXT,
      citedDraft({ date: dateOf("<", "2020-03-01", "after 2020-03-01") }),
    ),
    false,
  );
  assert.equal(
    allSourcesInText(
      CITED_TEXT,
      citedDraft({ sort: sortBy("duration", "desc", "shortest first") }),
    ),
    false,
  );
});

test("repairReplySchemaOk: fold, null guards, key order and exact reasons", () => {
  const reasonOf = (
    answer: unknown,
    items: RepairItem[] = repairItems,
  ): string => {
    const result = repairReplySchemaOk(answer, items);
    assert.equal(result.ok, false);
    return result.ok ? "" : result.reason;
  };
  // A null reply and a null picks entry name the guard, not a TypeError.
  assert.match(reasonOf(null), /not a JSON object/);
  assert.match(reasonOf({ picks: [null] }), /entry 0 is not an object/);
  // The key lists in the reasons are sorted, not insertion order.
  assert.equal(
    reasonOf({ picks: [], note: "also this" }),
    "the reply holds keys note,picks, want picks",
  );
  assert.equal(
    reasonOf({ picks: [{ phrase: "old men", tags: [], extra: 1 }] }),
    "picks entry 0 has keys extra,phrase,tags, want phrase and tags",
  );
  // Entry keys compare sorted: a reversed key order is still the schema.
  assert.deepEqual(
    repairReplySchemaOk(
      { picks: [{ tags: ["Older Man"], phrase: "old men" }] },
      repairItems,
    ),
    { ok: true },
  );
  // The fold lowercases: "ß" is not the request's "ss".
  const sharp: RepairItem[] = [
    { phrase: "ss", candidates: [{ name: "Ess", catalogs: ["tpdb"] }] },
  ];
  assert.match(
    reasonOf({ picks: [{ phrase: "\u00df", tags: [] }] }, sharp),
    /"\u00df" is not one of the request's phrases/,
  );
  // The fold collapses whitespace runs, it does not delete them.
  assert.match(
    reasonOf({ picks: [{ phrase: "oldmen", tags: [] }] }),
    /"oldmen" is not one of the request's phrases/,
  );
});

test("redactKey: every occurrence, identity without a key", () => {
  assert.equal(redactKey("a blue sky", "blue"), "a [redacted] sky");
  assert.equal(redactKey("blue blue", "blue"), "[redacted] [redacted]");
  // No key at all: the identity, not a replacement of the word "undefined".
  assert.equal(
    redactKey("an undefined value", undefined),
    "an undefined value",
  );
  // An empty key is also the identity, not a replacement at every boundary.
  assert.equal(redactKey("abc", ""), "abc");
});

test("DRAFT_BARS and REPAIR_BARS are the card table", () => {
  assert.deepEqual(DRAFT_BARS, [
    { name: "schema_valid", rule: "zero", card: "schema-valid 100%" },
    { name: "refusals", rule: "zero", card: "no refusals" },
    { name: "transport_errors", rule: "zero", card: "every case answers" },
    {
      name: "source_occurrence",
      rule: "min",
      min: 1,
      card: "every source occurs in the text",
    },
    { name: "exact_type", rule: "min", min: 0.9, card: "exact fields >= 90%" },
    { name: "exact_sort", rule: "min", min: 0.9, card: "exact fields >= 90%" },
    { name: "exact_year", rule: "min", min: 0.9, card: "exact fields >= 90%" },
    { name: "exact_date", rule: "min", min: 0.9, card: "exact fields >= 90%" },
    {
      name: "exact_performersMode",
      rule: "min",
      min: 0.9,
      card: "exact fields >= 90%",
    },
    {
      name: "exact_studiosWithChildren",
      rule: "min",
      min: 0.9,
      card: "exact fields >= 90%",
    },
    {
      name: "exact_followedPerformers",
      rule: "min",
      min: 0.9,
      card: "exact fields >= 90%",
    },
    { name: "f1_include", rule: "min", min: 0.85, card: "category F1 >= 0.85" },
    { name: "f1_exclude", rule: "min", min: 0.85, card: "category F1 >= 0.85" },
    {
      name: "f1_performers",
      rule: "min",
      min: 0.85,
      card: "category F1 >= 0.85",
    },
    { name: "f1_studios", rule: "min", min: 0.85, card: "category F1 >= 0.85" },
    {
      name: "match_title_words",
      rule: "min",
      min: 0.9,
      card: "title words, grouping, skipped >= 90%",
    },
    {
      name: "match_include_grouping",
      rule: "min",
      min: 0.9,
      card: "title words, grouping, skipped >= 90%",
    },
    {
      name: "match_skipped",
      rule: "min",
      min: 0.9,
      card: "title words, grouping, skipped >= 90%",
    },
  ]);
  assert.deepEqual(REPAIR_BARS, [
    { name: "schema_valid", rule: "zero", card: "schema-valid 100%" },
    { name: "refusals", rule: "zero", card: "no refusals" },
    { name: "transport_errors", rule: "zero", card: "every case answers" },
    {
      name: "f1_picks",
      rule: "min",
      min: 0.85,
      card: "repair picks F1 >= 0.85",
    },
  ]);
});

test("gradeDraft: an empty suite reads zero and every min bar fails", () => {
  assert.deepEqual(gradeDraft([]), {
    cases: 0,
    counts: { ok: 0, refused: 0, invalid: 0, error: 0 },
    latencyMs: { p50: 0, p95: 0 },
    sourceOccurrence: { withAllSources: 0, ok: 0, rate: 0 },
    f1: { include: 1, exclude: 1, performers: 1, studios: 1 },
    exactRate: {
      type: 0,
      sort: 0,
      year: 0,
      date: 0,
      performersMode: 0,
      studiosWithChildren: 0,
      followedPerformers: 0,
    },
    matchRate: { titleWords: 0, includeGrouping: 0, skipped: 0 },
    bars: [
      { name: "schema_valid", value: "0", threshold: "= 0", pass: true },
      { name: "refusals", value: "0", threshold: "= 0", pass: true },
      { name: "transport_errors", value: "0", threshold: "= 0", pass: true },
      {
        name: "source_occurrence",
        value: "0.0%",
        threshold: ">= 100.0%",
        pass: false,
      },
      { name: "exact_type", value: "0.0%", threshold: ">= 90.0%", pass: false },
      { name: "exact_sort", value: "0.0%", threshold: ">= 90.0%", pass: false },
      { name: "exact_year", value: "0.0%", threshold: ">= 90.0%", pass: false },
      { name: "exact_date", value: "0.0%", threshold: ">= 90.0%", pass: false },
      {
        name: "exact_performersMode",
        value: "0.0%",
        threshold: ">= 90.0%",
        pass: false,
      },
      {
        name: "exact_studiosWithChildren",
        value: "0.0%",
        threshold: ">= 90.0%",
        pass: false,
      },
      {
        name: "exact_followedPerformers",
        value: "0.0%",
        threshold: ">= 90.0%",
        pass: false,
      },
      {
        name: "f1_include",
        value: "100.0%",
        threshold: ">= 85.0%",
        pass: true,
      },
      {
        name: "f1_exclude",
        value: "100.0%",
        threshold: ">= 85.0%",
        pass: true,
      },
      {
        name: "f1_performers",
        value: "100.0%",
        threshold: ">= 85.0%",
        pass: true,
      },
      {
        name: "f1_studios",
        value: "100.0%",
        threshold: ">= 85.0%",
        pass: true,
      },
      {
        name: "match_title_words",
        value: "0.0%",
        threshold: ">= 90.0%",
        pass: false,
      },
      {
        name: "match_include_grouping",
        value: "0.0%",
        threshold: ">= 90.0%",
        pass: false,
      },
      {
        name: "match_skipped",
        value: "0.0%",
        threshold: ">= 90.0%",
        pass: false,
      },
    ],
  });
});

test("gradeDraft: two cases pin counts, rates, F1 and latencies", () => {
  const results: DraftResult[] = [
    {
      text: CITED_TEXT,
      expected: citedDraft(),
      outcome: {
        kind: "ok",
        ms: 12,
        draft: citedDraft({
          include: [
            { alternatives: [cited("anal"), cited("oral")] },
            { alternatives: [cited("finger", "hmm whatever")] },
          ],
        }),
      },
    },
    {
      text: CITED_TEXT,
      expected: draft({
        include: [term("vintage")],
        titleWords: cited("night"),
      }),
      outcome: { kind: "refused", ms: 12 },
    },
  ];
  const graded = gradeDraft(results);
  assert.equal(graded.cases, 2);
  assert.deepEqual(graded.counts, { ok: 1, refused: 1, invalid: 0, error: 0 });
  assert.deepEqual(graded.latencyMs, { p50: 12, p95: 12 });
  assert.deepEqual(graded.sourceOccurrence, {
    withAllSources: 1,
    ok: 1,
    rate: 1,
  });
  assert.equal(graded.f1.include, 2 / 3);
  assert.equal(graded.f1.exclude, 1);
  assert.equal(graded.f1.performers, 1);
  assert.equal(graded.f1.studios, 1);
  assert.equal(graded.exactRate.type, 0.5);
  assert.equal(graded.exactRate.year, 0.5);
  assert.deepEqual(graded.matchRate, {
    titleWords: 0.5,
    includeGrouping: 0,
    skipped: 0.5,
  });
  const barOf = (name: string) => {
    const found = graded.bars.find((b) => b.name === name);
    assert.ok(found, `bar ${name}`);
    return found;
  };
  assert.deepEqual(barOf("source_occurrence"), {
    name: "source_occurrence",
    value: "100.0%",
    threshold: ">= 100.0%",
    pass: true,
  });
  assert.deepEqual(barOf("f1_include"), {
    name: "f1_include",
    value: "66.7%",
    threshold: ">= 85.0%",
    pass: false,
  });
  assert.deepEqual(barOf("exact_type"), {
    name: "exact_type",
    value: "50.0%",
    threshold: ">= 90.0%",
    pass: false,
  });
  assert.deepEqual(barOf("refusals"), {
    name: "refusals",
    value: "1",
    threshold: "= 0",
    pass: false,
  });
  assert.deepEqual(barOf("schema_valid"), {
    name: "schema_valid",
    value: "0",
    threshold: "= 0",
    pass: true,
  });
});

test("gradeDraft: an ok outcome without a draft throws", () => {
  assert.throws(
    () =>
      gradeDraft([
        { text: "x", expected: draft(), outcome: { kind: "ok", ms: 1 } },
      ]),
    /an ok outcome has no draft/,
  );
});

test("gradeRepair: schema failures, invented phrases and picks F1 are pinned", () => {
  const results: RepairResult[] = [
    {
      no: 1,
      items: repairItems,
      expected: [{ phrase: "old men", tags: ["Older Man"] }],
      outcome: {
        kind: "ok",
        ms: 7,
        answer: {
          picks: [
            { phrase: "old men", tags: ["Older Man"] },
            { phrase: "poolside", tags: ["Pool"] },
          ],
        },
        picks: new Map<string, string[]>([
          ["old men", ["Older Man"]],
          ["poolside", ["Pool"]],
        ]),
      },
    },
    {
      no: 2,
      items: repairItems,
      expected: [{ phrase: "old men", tags: ["Older Man"] }],
      outcome: {
        kind: "ok",
        ms: 9,
        answer: {
          picks: [
            { phrase: "old men", tags: ["Older Man"] },
            { phrase: "poolside", tags: [] },
          ],
        },
        picks: new Map<string, string[]>([
          ["old men", ["Older Man"]],
          ["poolside", []],
        ]),
      },
    },
    {
      no: 3,
      items: repairItems,
      expected: [],
      outcome: { kind: "refused", ms: 11 },
    },
    {
      no: 4,
      items: repairItems,
      expected: [{ phrase: "old men", tags: ["Older Man"] }],
      outcome: { kind: "ok", ms: 13, answer: "nope" },
    },
  ];
  const graded = gradeRepair(results);
  assert.equal(graded.cases, 4);
  assert.deepEqual(graded.counts, { ok: 2, refused: 1, invalid: 1, error: 0 });
  assert.deepEqual(graded.schemaFailures, [
    { no: 4, reason: "the reply is not a JSON object" },
  ]);
  assert.deepEqual(graded.latencyMs, { p50: 9, p95: 13 });
  assert.equal(graded.f1Picks, 2 / 3);
  const barOf = (name: string) => {
    const found = graded.bars.find((b) => b.name === name);
    assert.ok(found, `bar ${name}`);
    return found;
  };
  assert.deepEqual(barOf("schema_valid"), {
    name: "schema_valid",
    value: "1",
    threshold: "= 0",
    pass: false,
  });
  assert.deepEqual(barOf("f1_picks"), {
    name: "f1_picks",
    value: "66.7%",
    threshold: ">= 85.0%",
    pass: false,
  });
});

test("gradeRepair: one case pins latencies and a clean schemaFailure list", () => {
  const graded = gradeRepair([
    {
      no: 1,
      items: repairItems,
      expected: [{ phrase: "old men", tags: ["Older Man"] }],
      outcome: {
        kind: "ok",
        ms: 12,
        answer: { picks: [{ phrase: "old men", tags: ["Older Man"] }] },
        picks: new Map<string, string[]>([["old men", ["Older Man"]]]),
      },
    },
  ]);
  assert.deepEqual(graded.latencyMs, { p50: 12, p95: 12 });
  assert.deepEqual(graded.schemaFailures, []);
  assert.equal(graded.f1Picks, 1);
  assert.deepEqual(graded.counts, { ok: 1, refused: 0, invalid: 0, error: 0 });
});

// The pick accounting itself: surplus tags on an expected phrase and tags on
// an invented phrase both feed pick.fp, and f1Picks pins the exact sums.
test("gradeRepair: a surplus tag on an expected phrase lands in pick.fp", () => {
  const graded = gradeRepair([
    {
      no: 1,
      items: repairItems,
      expected: [{ phrase: "old men", tags: ["Older Man"] }],
      outcome: {
        kind: "ok",
        ms: 7,
        answer: {
          picks: [{ phrase: "old men", tags: ["Older Man", "Old & Young"] }],
        },
        picks: new Map<string, string[]>([
          ["old men", ["Older Man", "Old & Young"]],
        ]),
      },
    },
  ]);
  assert.deepEqual(graded.counts, { ok: 1, refused: 0, invalid: 0, error: 0 });
  assert.deepEqual(graded.schemaFailures, []);
  // tp 1 (Older Man), fp 1 (the Old & Young surplus), fn 0: 2 / (2 + 1 + 0).
  assert.equal(graded.f1Picks, 2 / 3);
});

test("gradeRepair: tags on an invented phrase land in pick.fp", () => {
  const items: RepairItem[] = [
    {
      phrase: "new face",
      candidates: [{ name: "Stryker was here", catalogs: ["tpdb"] }],
    },
  ];
  const graded = gradeRepair([
    {
      no: 1,
      items,
      expected: [],
      outcome: {
        kind: "ok",
        ms: 9,
        answer: { picks: [{ phrase: "new face", tags: ["Stryker was here"] }] },
        picks: new Map<string, string[]>([["new face", ["Stryker was here"]]]),
      },
    },
  ]);
  assert.deepEqual(graded.counts, { ok: 1, refused: 0, invalid: 0, error: 0 });
  assert.deepEqual(graded.schemaFailures, []);
  // tp 0, fp 1 (the invented phrase's tag), fn 0: 0 / 1.
  assert.equal(graded.f1Picks, 0);
});
