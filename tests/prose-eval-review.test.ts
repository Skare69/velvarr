// Review regressions for the prose-search eval: each test pins one grading
// rule that a review found drifted from the card, plus class properties that
// every card bar is graded and no degraded case passes all bars. Fixed
// hand-built drafts only; no fixtures.

import assert from "node:assert/strict";
import { test } from "node:test";
import * as fc from "fast-check";
import {
  PROSE_REPLY_NOT_JSON,
  type ProseDraft,
} from "../src/lib/prose-draft.ts";
import type { RepairItem } from "../src/lib/prose-repair.ts";
import {
  classifyChatError,
  gradeDraft,
  gradeRepair,
  includeGroupingMatch,
  redactKey,
  skippedMatch,
  sourceInText,
  type Bar,
  type DraftResult,
  type OutcomeKind,
  type RepairResult,
} from "../src/lib/prose-score.ts";

const DRAFT_BAR_NAMES = [
  "schema_valid",
  "refusals",
  "transport_errors",
  "source_occurrence",
  "exact_type",
  "exact_sort",
  "exact_year",
  "exact_date",
  "exact_performersMode",
  "exact_studiosWithChildren",
  "exact_followedPerformers",
  "f1_include",
  "f1_exclude",
  "f1_performers",
  "f1_studios",
  "match_title_words",
  "match_include_grouping",
  "match_skipped",
];
const REPAIR_BAR_NAMES = [
  "schema_valid",
  "refusals",
  "transport_errors",
  "f1_picks",
];

const empty: ProseDraft = {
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

const TEMPLATES: { text: string; expected: ProseDraft }[] = [
  {
    text: "scenes with Am\u00e9lie tagged blonde or redhead, newest first",
    expected: {
      ...structuredClone(empty),
      type: { value: "scene", source: "scenes" },
      include: [
        {
          alternatives: [
            { value: "blonde", source: "blonde" },
            { value: "redhead", source: "redhead" },
          ],
        },
      ],
      performers: {
        mode: "all",
        names: [{ value: "Am\u00e9lie", source: "Am\u00e9lie" }],
      },
      sort: { key: "recency", direction: "desc", source: "newest first" },
    },
  },
  {
    text: "movies from 2020 without outdoor",
    expected: {
      ...structuredClone(empty),
      type: { value: "movie", source: "movies" },
      exclude: [{ value: "outdoor", source: "outdoor" }],
      year: { from: 2020, to: 2020, source: "2020" },
    },
  },
  {
    text: "all videos by Studio Nova and its sub-studios, something nice",
    expected: {
      ...structuredClone(empty),
      type: { value: "all", source: "all videos" },
      studios: {
        names: [{ value: "Studio Nova", source: "Studio Nova" }],
        withChildren: { source: "sub-studios" },
      },
      skipped: [{ text: "something nice", reason: "unclear" }],
    },
  },
];

const template = (i: number): { text: string; expected: ProseDraft } =>
  structuredClone(TEMPLATES[i % TEMPLATES.length] as (typeof TEMPLATES)[0]);

const perfectDraft = (i: number): DraftResult => {
  const t = template(i);
  return {
    ...t,
    outcome: { kind: "ok", ms: 10, draft: structuredClone(t.expected) },
  };
};

const bar = (bars: Bar[], name: string): Bar => {
  const found = bars.find((b) => b.name === name);
  assert.ok(found, `bar ${name} exists`);
  return found;
};

const ITEMS: RepairItem[] = [
  {
    phrase: "blond",
    candidates: [
      { name: "Blonde", catalogs: ["tpdb"] },
      { name: "Platinum Blonde", catalogs: ["stashdb"] },
    ],
  },
  { phrase: "outside", candidates: [{ name: "Outdoor", catalogs: ["tpdb"] }] },
];
const EXPECTED_PICKS = [
  { phrase: "blond", tags: ["Blonde"] },
  { phrase: "outside", tags: ["Outdoor"] },
];

const perfectRepair = (no: number): RepairResult => ({
  no,
  items: structuredClone(ITEMS),
  expected: structuredClone(EXPECTED_PICKS),
  outcome: {
    kind: "ok",
    ms: 10,
    answer: { picks: structuredClone(EXPECTED_PICKS) },
    picks: new Map(EXPECTED_PICKS.map((e) => [e.phrase, [...e.tags]])),
  },
});

test("S1-1 repair-validation-bypass: expected picks plus a non-candidate tag fail schema_valid", () => {
  const result = perfectRepair(1);
  result.outcome.answer = {
    picks: [
      { phrase: "blond", tags: ["Blonde", "Nonexistent"] },
      { phrase: "outside", tags: ["Outdoor"] },
    ],
  };
  const graded = gradeRepair([result]);
  assert.equal(bar(graded.bars, "schema_valid").pass, false);
  assert.equal(graded.counts.invalid, 1);
  assert.equal(bar(graded.bars, "f1_picks").pass, false);
});

test("S2-1 repair-root-schema: an extra root key fails schema_valid", () => {
  const result = perfectRepair(1);
  result.outcome.answer = { picks: structuredClone(EXPECTED_PICKS), note: "x" };
  const graded = gradeRepair([result]);
  assert.equal(bar(graded.bars, "schema_valid").pass, false);
  assert.equal(graded.counts.invalid, 1);
});

test("S2-2 credential-log-exposure: redactKey removes every key occurrence", () => {
  const key = "sk-abc123secret";
  const text = `first ${key} then ${key} end`;
  const out = redactKey(text, key);
  assert.equal(out.includes(key), false);
  assert.equal(out.split("[redacted]").length - 1, 2);
  assert.equal(redactKey(text, undefined), text);
});

test("S2-3 non-exact-source-check: case and whitespace differences are not occurrences", () => {
  assert.equal(sourceInText("night scenes", "NIGHT"), false);
  assert.equal(sourceInText("night  scenes", "night scenes"), false);
});

test("S2-4 duplicate alternatives compare as a set", () => {
  const expected = structuredClone(TEMPLATES[0]!.expected);
  const actual = structuredClone(expected);
  const first = actual.include[0]!;
  first.alternatives.push(structuredClone(first.alternatives[0]!));
  assert.equal(includeGroupingMatch(expected, actual), true);
});

test("S2-5 duplicate OR groups compare as a set", () => {
  const expected = structuredClone(TEMPLATES[0]!.expected);
  const actual = structuredClone(expected);
  actual.include.push(structuredClone(actual.include[0]!));
  assert.equal(includeGroupingMatch(expected, actual), true);
});

test("S2-6 duplicate skipped pairs compare as a set", () => {
  const expected = structuredClone(TEMPLATES[2]!.expected);
  const actual = structuredClone(expected);
  actual.skipped.push(structuredClone(actual.skipped[0]!));
  assert.equal(skippedMatch(expected, actual), true);
});

test("S2-7 a draft transport error fails transport_errors despite perfect answers", () => {
  const results = Array.from({ length: 20 }, (_, i) => perfectDraft(i));
  results[19] = { ...template(19), outcome: { kind: "error", ms: 10 } };
  const { bars } = gradeDraft(results);
  // The transport bar must exist and fail; every other bar passes, so the
  // transport bar alone catches the failed call.
  assert.equal(bar(bars, "transport_errors").pass, false);
  for (const b of bars) {
    assert.equal(b.pass, b.name !== "transport_errors", b.name);
  }
});

test("S2-8 a repair transport error on a case without expected picks fails transport_errors", () => {
  const error: RepairResult = {
    no: 2,
    items: structuredClone(ITEMS),
    expected: [],
    outcome: { kind: "error", ms: 10 },
  };
  const { bars } = gradeRepair([perfectRepair(1), error]);
  assert.equal(bar(bars, "f1_picks").pass, true);
  assert.equal(bar(bars, "transport_errors").pass, false);
});

test("S2-9 refusal-misclassification: a plain-text reply is a refusal", () => {
  assert.equal(
    classifyChatError("prose_search_bad_reply", PROSE_REPLY_NOT_JSON),
    "refused",
  );
  assert.equal(
    classifyChatError(
      "prose_search_bad_reply",
      "The chat model's reply does not match the filter format.",
    ),
    "invalid",
  );
  assert.equal(classifyChatError("prose_search_refused", "x"), "refused");
  assert.equal(classifyChatError("prose_search_failed", "x"), "error");
});

test("S3-1 non-exact-source-check: an NFC-equivalent source with other code points is not an occurrence", () => {
  assert.equal(sourceInText("Am\u00e9lie", "Ame\u0301lie"), false);
});

test("S3-2 unaddressed-send-back: a composed source in decomposed text is not an occurrence either", () => {
  assert.equal(sourceInText("Ame\u0301lie", "Am\u00e9lie"), false);
});

test("S4-1 unaddressed-send-back: draft grading uses the exact check end to end", () => {
  const result = perfectDraft(0);
  result.outcome.draft!.performers.names[0]!.source = "Ame\u0301lie";
  const { bars } = gradeDraft([result]);
  assert.equal(bar(bars, "source_occurrence").pass, false);
});

test("S5-1 set-key-collision: no OR groups differ from one group with an empty value", () => {
  const none = template(1).expected;
  const emptyGroup = structuredClone(none);
  emptyGroup.include = [{ alternatives: [{ value: "", source: "movies" }] }];
  assert.equal(includeGroupingMatch(none, emptyGroup), false);
  const sep = structuredClone(none);
  sep.include = [
    { alternatives: [{ value: "a", source: "movies" }] },
    { alternatives: [{ value: "b", source: "movies" }] },
  ];
  const joined = structuredClone(none);
  joined.include = [
    { alternatives: [{ value: "a\u0001b", source: "movies" }] },
  ];
  assert.equal(includeGroupingMatch(sep, joined), false);
  // End to end: 3 of 20 answers add the empty group; grouping is 85%.
  const results = Array.from({ length: 20 }, () => perfectDraft(1));
  for (const r of results.slice(0, 3))
    r.outcome.draft!.include = emptyGroup.include;
  const { bars } = gradeDraft(results);
  assert.equal(bar(bars, "match_include_grouping").pass, false);
});

test("S5-2 set-key-collision: skipped pairs holding separator characters do not collide", () => {
  const text = "a b a\u0000not_a_filter\u0001b";
  const two = structuredClone(empty);
  two.skipped = [
    { text: "a", reason: "not_a_filter" },
    { text: "b", reason: "unclear" },
  ];
  const one = structuredClone(empty);
  one.skipped = [{ text: "a\u0000not_a_filter\u0001b", reason: "unclear" }];
  assert.equal(skippedMatch(two, one), false);
  const results: DraftResult[] = Array.from({ length: 20 }, () => ({
    text,
    expected: structuredClone(two),
    outcome: { kind: "ok", ms: 10, draft: structuredClone(two) },
  }));
  for (const r of results.slice(0, 3)) r.outcome.draft = structuredClone(one);
  assert.equal(bar(gradeDraft(results).bars, "match_skipped").pass, false);
});

test("class: set comparators agree with a reference set equality on any strings", () => {
  // Reference: plain set-of-sets equality, no string keys at all.
  const norm = (s: string) => s.normalize("NFC").trim().toLowerCase();
  const sameSet = (a: string[], b: string[]) =>
    a.every((x) => b.includes(x)) && b.every((x) => a.includes(x));
  const groupsEqual = (a: string[][], b: string[][]) => {
    const na = a.map((g) => g.map(norm));
    const nb = b.map((g) => g.map(norm));
    return (
      na.every((g) => nb.some((h) => sameSet(g, h))) &&
      nb.every((g) => na.some((h) => sameSet(g, h)))
    );
  };
  const value = fc.oneof(
    fc.constantFrom(
      "",
      "a",
      "b",
      "\u0000",
      "\u0001",
      "a\u0000b",
      "a\u0001b",
      ",",
    ),
    fc.string({ maxLength: 4 }),
  );
  const groups = fc.array(fc.array(value, { minLength: 1, maxLength: 3 }), {
    maxLength: 3,
  });
  const asDraft = (g: string[][]): ProseDraft => ({
    ...structuredClone(empty),
    include: g.map((alts) => ({
      alternatives: alts.map((v) => ({ value: v, source: "x" })),
    })),
  });
  fc.assert(
    fc.property(groups, groups, (a, b) => {
      assert.equal(
        includeGroupingMatch(asDraft(a), asDraft(b)),
        groupsEqual(a, b),
      );
    }),
  );
  const reason = fc.constantFrom("not_a_filter" as const, "unclear" as const);
  const pairs = fc.array(fc.tuple(value, reason), { maxLength: 3 });
  const asSkipped = (
    p: [string, "not_a_filter" | "unclear"][],
  ): ProseDraft => ({
    ...structuredClone(empty),
    skipped: p.map(([text, r]) => ({ text, reason: r })),
  });
  const pairsEqual = (a: [string, string][], b: [string, string][]) => {
    const has = (xs: [string, string][], [t, r]: [string, string]) =>
      xs.some(([u, s]) => norm(u) === norm(t) && s === r);
    return a.every((x) => has(b, x)) && b.every((x) => has(a, x));
  };
  fc.assert(
    fc.property(pairs, pairs, (a, b) => {
      assert.equal(skippedMatch(asSkipped(a), asSkipped(b)), pairsEqual(a, b));
    }),
  );
});

test("class: every card bar is graded and no failure passes silently", () => {
  // (a) The bar set is the card table, in order.
  assert.deepEqual(
    gradeDraft([]).bars.map((b) => b.name),
    DRAFT_BAR_NAMES,
  );
  assert.deepEqual(
    gradeRepair([]).bars.map((b) => b.name),
    REPAIR_BAR_NAMES,
  );

  const failKinds: Exclude<OutcomeKind, "ok">[] = [
    "refused",
    "invalid",
    "error",
  ];

  // (b) One degraded draft case among perfect ones fails some bar.
  fc.assert(
    fc.property(
      fc.integer({ min: 10, max: 30 }),
      fc.nat(),
      fc.constantFrom("refused", "invalid", "error", "bad_source"),
      (n, at, mode) => {
        const results = Array.from({ length: n }, (_, i) => perfectDraft(i));
        const index = at % n;
        const target = results[index]!;
        if (mode === "bad_source") {
          target.outcome.draft!.type!.source = "zzz-not-in-text";
        } else {
          target.outcome = { kind: mode, ms: 10 };
        }
        return gradeDraft(results).bars.some((b) => !b.pass);
      },
    ),
    { seed: 308, numRuns: 150 },
  );

  // (c) The same for repair.
  const repairModes = [
    ...failKinds,
    "extra_root_key",
    "unknown_phrase",
    "non_candidate_tag",
    "non_string_tag",
  ] as const;
  fc.assert(
    fc.property(
      fc.integer({ min: 10, max: 30 }),
      fc.nat(),
      fc.constantFrom(...repairModes),
      (n, at, mode) => {
        const results = Array.from({ length: n }, (_, i) =>
          perfectRepair(i + 1),
        );
        const target = results[at % n]!;
        const picks: unknown[] = structuredClone(EXPECTED_PICKS);
        switch (mode) {
          case "extra_root_key":
            target.outcome.answer = { picks, note: "x" };
            break;
          case "unknown_phrase":
            picks.push({ phrase: "nowhere", tags: ["Blonde"] });
            target.outcome.answer = { picks };
            break;
          case "non_candidate_tag":
            picks[0] = { phrase: "blond", tags: ["Blonde", "Nonexistent"] };
            target.outcome.answer = { picks };
            break;
          case "non_string_tag":
            picks[0] = { phrase: "blond", tags: [1] };
            target.outcome.answer = { picks };
            break;
          default:
            target.outcome = { kind: mode, ms: 10 };
        }
        return gradeRepair(results).bars.some((b) => !b.pass);
      },
    ),
    { seed: 308, numRuns: 150 },
  );

  // (d) Redaction leaves no key behind.
  fc.assert(
    fc.property(
      fc.stringMatching(/^[A-Za-z0-9]{12,40}$/),
      fc.array(fc.string(), { minLength: 2, maxLength: 5 }),
      (key, parts) => !redactKey(parts.join(key), key).includes(key),
    ),
    { seed: 308, numRuns: 150 },
  );
});
