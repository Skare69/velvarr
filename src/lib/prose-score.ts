// Scoring for the prose-search gold evaluation: pure comparisons between the
// expected and the actual draft. No IO and no chat: the eval script
// (scripts/prose-eval.ts) replays tests/fixtures and reports with these
// helpers, and tests/prose-score.test.ts pins the exact numbers. Values
// compare after NFC, trim and lowercase; sources must occur exactly in the
// text, with no normalization (stricter than cited() in src/lib/prose-map.ts).
// Every grading rule lives here (outcome classification, F1 and rate math,
// the repair schema gate, bars), so no untested rule can sit in the script,
// and the bar set is the card table below (DRAFT_BARS, REPAIR_BARS).

import { PROSE_REPLY_NOT_JSON, type ProseDraft } from "./prose-draft.ts";
import { REPAIR_PICKS_MAX, type RepairItem } from "./prose-repair.ts";

export type Category = "include" | "exclude" | "performers" | "studios";

/** The fields the eval compares as exact equal-or-both-null decisions. */
export type ExactField =
  | "type"
  | "sort"
  | "year"
  | "date"
  | "performersMode"
  | "studiosWithChildren"
  | "followedPerformers";

export type F1Counts = { tp: number; fp: number; fn: number };

/** One form for every value compare: NFC first, then trim, then lowercase. */
export function normalizeValue(s: string): string {
  return s.normalize("NFC").trim().toLowerCase();
}

/** Lowercase, collapsed whitespace, trimmed: the repair parser's own fold
 * for phrase and tag matching (parseProseRepair). */
const fold = (s: string): string => s.toLowerCase().replace(/\s+/g, " ").trim();

/** The member contract, verbatim: the source occurs exactly in the text —
 * the same code points, with no case, whitespace or Unicode normalization.
 * This is stricter than the map's cited() downstream, whose fold is
 * tolerance for display and matching, not part of the model's contract:
 * the yardstick is exact, so the gold cannot drift away from the text. */
export function sourceInText(text: string, source: string): boolean {
  return source !== "" && text.includes(source);
}

/** The category's values, normalized, in draft order; include flattens every
 * alternative of every term, so an OR group contributes all its options. */
export function categoryValues(
  draft: ProseDraft,
  category: Category,
): string[] {
  switch (category) {
    case "include":
      return draft.include.flatMap((term) =>
        term.alternatives.map((alternative) =>
          normalizeValue(alternative.value),
        ),
      );
    case "exclude":
      return draft.exclude.map((word) => normalizeValue(word.value));
    case "performers":
      return draft.performers.names.map((name) => normalizeValue(name.value));
    case "studios":
      return draft.studios.names.map((name) => normalizeValue(name.value));
  }
}

/** Multiset counts over normalized values: a value matches at most as many
 * times as it appears on each side, the rest is surplus. */
export function microF1(expected: string[], actual: string[]): F1Counts {
  const unmatched = new Map<string, number>();
  for (const value of expected) {
    const key = normalizeValue(value);
    unmatched.set(key, (unmatched.get(key) ?? 0) + 1);
  }
  const counts: F1Counts = { tp: 0, fp: 0, fn: 0 };
  for (const value of actual) {
    const key = normalizeValue(value);
    const left = unmatched.get(key) ?? 0;
    if (left > 0) {
      counts.tp += 1;
      unmatched.set(key, left - 1);
    } else {
      counts.fp += 1;
    }
  }
  for (const left of unmatched.values()) {
    counts.fn += left;
  }
  return counts;
}

/** 2tp / (2tp + fp + fn); nothing expected and nothing produced is perfect. */
export function f1Of(c: F1Counts): number {
  const denominator = 2 * c.tp + c.fp + c.fn;
  return denominator === 0 ? 1 : (2 * c.tp) / denominator;
}

/** Exact field decisions: true when both sides hold the same one, false when
 * only one side holds one. A null draft holds no decision at all. */
export function exactFields(
  expected: ProseDraft,
  actual: ProseDraft | null,
): Record<ExactField, boolean> {
  if (actual === null) {
    return {
      type: false,
      sort: false,
      year: false,
      date: false,
      performersMode: false,
      studiosWithChildren: false,
      followedPerformers: false,
    };
  }
  const sameDecision = <T>(
    a: T | null,
    b: T | null,
    equal: (x: T, y: T) => boolean,
  ): boolean =>
    (a === null && b === null) || (a !== null && b !== null && equal(a, b));
  return {
    type: sameDecision(expected.type, actual.type, (a, b) => {
      return a.value === b.value;
    }),
    sort: sameDecision(expected.sort, actual.sort, (a, b) => {
      return a.key === b.key && a.direction === b.direction;
    }),
    year: sameDecision(expected.year, actual.year, (a, b) => {
      return a.from === b.from && a.to === b.to;
    }),
    date: sameDecision(expected.date, actual.date, (a, b) => {
      return (
        a.operation === b.operation &&
        normalizeValue(a.date) === normalizeValue(b.date)
      );
    }),
    performersMode: expected.performers.mode === actual.performers.mode,
    studiosWithChildren: sameDecision(
      expected.studios.withChildren,
      actual.studios.withChildren,
      () => true,
    ),
    followedPerformers: sameDecision(
      expected.followedPerformers,
      actual.followedPerformers,
      () => true,
    ),
  };
}

/** Both sides without title words pass, one side with and one without fails;
 * otherwise the words compare normalized, the source ignored. A null actual
 * holds no words at all, so it fails even against a null expectation. */
export function titleWordsMatch(
  expected: ProseDraft,
  actual: ProseDraft | null,
): boolean {
  if (actual === null) return false;
  const a = expected.titleWords;
  const b = actual.titleWords;
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  return normalizeValue(a.value) === normalizeValue(b.value);
}

/** The set of OR groups, order-free inside and across groups, each group a
 * set of values, compared through collision-free JSON set keys.
 * Empty list equals empty list. */
export function includeGroupingMatch(
  expected: ProseDraft,
  actual: ProseDraft | null,
): boolean {
  if (actual === null) return false;
  // JSON keys, not separator joins: a joined key cannot tell no groups from
  // one empty-valued group, and values holding the separator collide.
  const canonical = (terms: ProseDraft["include"]): string =>
    setKey(
      terms.map((term) =>
        setKey(term.alternatives.map((a) => normalizeValue(a.value))),
      ),
    );
  return canonical(expected.include) === canonical(actual.include);
}

/** A collision-free key for a set of strings: deduplicated, sorted, and
 * JSON-encoded, so every distinct set gets a distinct key. */
function setKey(values: string[]): string {
  return JSON.stringify([...new Set(values)].sort());
}

/** The set of (text, reason) pairs, order-free and duplicate-free: each pair
 * (normalized text, reason) is JSON-encoded, so no pair collides. */
export function skippedMatch(
  expected: ProseDraft,
  actual: ProseDraft | null,
): boolean {
  if (actual === null) return false;
  const canonical = (draft: ProseDraft): string =>
    setKey(
      draft.skipped.map((skip) =>
        JSON.stringify([normalizeValue(skip.text), skip.reason]),
      ),
    );
  return canonical(expected) === canonical(actual);
}

/** Every cited source and every skipped text occurs in the member's text;
 * the empty source fails, so a dropped citation cannot pass. */
export function allSourcesInText(text: string, draft: ProseDraft): boolean {
  const sources: string[] = [];
  if (draft.type !== null) sources.push(draft.type.source);
  if (draft.titleWords !== null) sources.push(draft.titleWords.source);
  for (const term of draft.include) {
    for (const alternative of term.alternatives) {
      sources.push(alternative.source);
    }
  }
  for (const word of draft.exclude) sources.push(word.source);
  for (const name of draft.performers.names) sources.push(name.source);
  for (const name of draft.studios.names) sources.push(name.source);
  if (draft.studios.withChildren !== null) {
    sources.push(draft.studios.withChildren.source);
  }
  if (draft.followedPerformers !== null) {
    sources.push(draft.followedPerformers.source);
  }
  if (draft.year !== null) sources.push(draft.year.source);
  if (draft.date !== null) sources.push(draft.date.source);
  if (draft.sort !== null) sources.push(draft.sort.source);
  for (const skip of draft.skipped) sources.push(skip.text);
  return sources.every((source) => sourceInText(text, source));
}

/** Nearest-rank percentile of a sorted copy, so the caller's list keeps its
 * order; an empty list has no latency and reads 0. */
export function percentile(values: number[], p: number): number {
  // Stryker disable next-line ConditionalExpression -- empty list: rank 1 over an empty sort reads sorted[0] ?? 0, still 0
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[rank - 1] ?? 0;
}

/** Whether an entry holds exactly the two keys the reply schema names. */
const entryKeysOk = (
  entry: object,
): entry is { phrase: unknown; tags: unknown } =>
  Object.keys(entry).sort().join() === "phrase,tags";

/** Whether the reply envelope holds exactly the picks key. */
const replyKeysOk = (reply: object): reply is { picks: unknown } =>
  // Stryker disable next-line MethodExpression -- single-key envelope: join order cannot flip the picks check
  Object.keys(reply).sort().join() === "picks";

/** The raw repair reply against its items' phrases and candidate tags, for
 * the offline eval harness: parseProseRepair silently drops anything
 * invalid, so shape, phrase membership and candidate membership are graded
 * from the raw reply instead. The fold is the repair parser's own, so a
 * reply that spells a candidate with different case or spacing stays ok.
 * Duplicate candidate tags stay ok (the parser dedupes), more than
 * REPAIR_PICKS_MAX distinct candidates for one phrase is not ok (the
 * parser would silently truncate them), an empty picks array is ok, and
 * every failure names what is wrong. */
export function repairReplySchemaOk(
  answer: unknown,
  items: RepairItem[],
): { ok: true } | { ok: false; reason: string } {
  if (typeof answer !== "object" || answer === null || Array.isArray(answer))
    return { ok: false, reason: "the reply is not a JSON object" };
  if (!replyKeysOk(answer))
    return {
      ok: false,
      reason: `the reply holds keys ${Object.keys(answer).sort().join()}, want picks`,
    };
  const picks = answer.picks;
  if (!Array.isArray(picks))
    return { ok: false, reason: "picks is not an array" };
  const candidatesOf = new Map(
    items.map((item) => [
      fold(item.phrase),
      new Set(item.candidates.map((c) => fold(c.name))),
    ]),
  );
  // parseProseRepair joins every entry for the same phrase into one pick
  // list, so the per-phrase cap counts across entries, not per entry.
  const distinctByPhrase = new Map<string, Set<string>>();
  for (const [index, entry] of picks.entries()) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry))
      return { ok: false, reason: `picks entry ${index} is not an object` };
    if (!entryKeysOk(entry))
      return {
        ok: false,
        reason: `picks entry ${index} has keys ${Object.keys(entry).sort().join()}, want phrase and tags`,
      };
    const { phrase, tags } = entry;
    if (typeof phrase !== "string")
      return {
        ok: false,
        reason: `picks entry ${index} has a phrase that is not a string`,
      };
    if (!Array.isArray(tags) || !tags.every((tag) => typeof tag === "string"))
      return {
        ok: false,
        reason: `picks entry ${index} has tags that are not a list of strings`,
      };
    const key = fold(phrase);
    const candidates = candidatesOf.get(key);
    if (candidates === undefined)
      return {
        ok: false,
        reason: `phrase ${JSON.stringify(phrase)} is not one of the request's phrases`,
      };
    let distinct = distinctByPhrase.get(key);
    if (distinct === undefined) {
      distinct = new Set<string>();
      distinctByPhrase.set(key, distinct);
    }
    for (const tag of tags as string[]) {
      const foldedTag = fold(tag);
      if (!candidates.has(foldedTag))
        return {
          ok: false,
          reason: `tag ${JSON.stringify(tag)} is not a candidate of phrase ${JSON.stringify(phrase)}`,
        };
      distinct.add(foldedTag);
    }
    // parseProseRepair applies at most REPAIR_PICKS_MAX distinct picks per
    // phrase and silently truncates the rest, so a reply naming more must
    // fail here instead of scoring F1 on the truncated parse.
    if (distinct.size > REPAIR_PICKS_MAX)
      return {
        ok: false,
        reason: `phrase ${JSON.stringify(phrase)} names ${distinct.size} distinct picks, at most ${REPAIR_PICKS_MAX} are allowed`,
      };
  }
  return { ok: true };
}

export type OutcomeKind = "ok" | "refused" | "invalid" | "error";

/** A named chat error as the card counts it: a refusal, or a plain-text
 * reply where JSON is expected, is a refusal; every other bad reply is
 * invalid; everything else (transport, timeout) is an error. */
export function classifyChatError(
  code: string | undefined,
  message: string,
): Exclude<OutcomeKind, "ok"> {
  if (code === "prose_search_refused") return "refused";
  if (code === "prose_search_bad_reply") {
    return message === PROSE_REPLY_NOT_JSON ? "refused" : "invalid";
  }
  return "error";
}

/** Replaces every occurrence of the API key with [redacted]; without a key
 * this is the identity. */
export function redactKey(text: string, apiKey: string | undefined): string {
  return apiKey === undefined || apiKey === ""
    ? text
    : text.replaceAll(apiKey, "[redacted]");
}

export type Counts = {
  ok: number;
  refused: number;
  invalid: number;
  error: number;
};
export type Bar = {
  name: string;
  value: string;
  threshold: string;
  pass: boolean;
};

/** One card quality bar: `zero` compares a count with 0, `min` a rate with
 * `min`. `card` quotes the card. */
export type BarRow = {
  name: string;
  rule: "zero" | "min";
  min?: number;
  card: string;
};

const ZERO_ROWS: BarRow[] = [
  { name: "schema_valid", rule: "zero", card: "schema-valid 100%" },
  { name: "refusals", rule: "zero", card: "no refusals" },
  { name: "transport_errors", rule: "zero", card: "every case answers" },
];

export const DRAFT_BARS: readonly BarRow[] = [
  ...ZERO_ROWS,
  {
    name: "source_occurrence",
    rule: "min",
    min: 1,
    card: "every source occurs in the text",
  },
  ...(
    [
      "type",
      "sort",
      "year",
      "date",
      "performersMode",
      "studiosWithChildren",
      "followedPerformers",
    ] as const
  ).map((f): BarRow => ({
    name: `exact_${f}`,
    rule: "min",
    min: 0.9,
    card: "exact fields >= 90%",
  })),
  ...(["include", "exclude", "performers", "studios"] as const).map(
    (c): BarRow => ({
      name: `f1_${c}`,
      rule: "min",
      min: 0.85,
      card: "category F1 >= 0.85",
    }),
  ),
  ...(["title_words", "include_grouping", "skipped"] as const).map(
    (m): BarRow => ({
      name: `match_${m}`,
      rule: "min",
      min: 0.9,
      card: "title words, grouping, skipped >= 90%",
    }),
  ),
];

export const REPAIR_BARS: readonly BarRow[] = [
  ...ZERO_ROWS,
  { name: "f1_picks", rule: "min", min: 0.85, card: "repair picks F1 >= 0.85" },
];

const pct = (rate: number): string => `${(rate * 100).toFixed(1)}%`;

/** The bars of a card table, each from its metric; a row without a metric
 * throws, so a card bar cannot go ungraded. */
function buildBars(
  rows: readonly BarRow[],
  counts: Record<string, number>,
  rates: Record<string, number>,
): Bar[] {
  return rows.map((row) => {
    if (row.rule === "zero") {
      const count = counts[row.name];
      // Stryker disable next-line ConditionalExpression,StringLiteral,CallExpression -- unreachable: zeroBarCounts always supplies every zero bar metric
      if (count === undefined) throw new Error(`no metric for bar ${row.name}`);
      return {
        name: row.name,
        value: String(count),
        threshold: "= 0",
        pass: count === 0,
      };
    }
    const rate = rates[row.name];
    const min = row.min;
    // Stryker disable next-line ConditionalExpression,LogicalOperator,BlockStatement,CallExpression -- unreachable: rates and min are defined for every bar row
    if (rate === undefined || min === undefined) {
      // Stryker disable next-line StringLiteral,CallExpression -- unreachable: the guard above cannot fire
      throw new Error(`no metric for bar ${row.name}`);
    }
    return {
      name: row.name,
      value: pct(rate),
      threshold: `>= ${pct(min)}`,
      pass: rate >= min,
    };
  });
}

const CATEGORIES: readonly Category[] = [
  "include",
  "exclude",
  "performers",
  "studios",
];
const EXACT_FIELDS: readonly ExactField[] = [
  "type",
  "sort",
  "year",
  "date",
  "performersMode",
  "studiosWithChildren",
  "followedPerformers",
];

const zeroCounts = (): Counts => ({ ok: 0, refused: 0, invalid: 0, error: 0 });
const zeroBarCounts = (counts: Counts): Record<string, number> => ({
  schema_valid: counts.invalid,
  refusals: counts.refused,
  transport_errors: counts.error,
});

export type DraftResult = {
  text: string;
  expected: ProseDraft;
  outcome: { kind: OutcomeKind; ms: number; draft?: ProseDraft };
};

/** Draft suite: F1 per category over summed tp/fp/fn of all cases (a case
 * without an ok answer contributes its expected values as fn), exact-match
 * and match rates over all cases, source occurrence over ok answers only. */
export function gradeDraft(results: DraftResult[]) {
  const counts = zeroCounts();
  const f1 = Object.fromEntries(
    CATEGORIES.map((c) => [c, { tp: 0, fp: 0, fn: 0 }]),
  ) as Record<Category, F1Counts>;
  const exact = Object.fromEntries(EXACT_FIELDS.map((f) => [f, 0])) as Record<
    ExactField,
    number
  >;
  const match = { titleWords: 0, includeGrouping: 0, skipped: 0 };
  let withSources = 0;
  const latencies: number[] = [];
  for (const { text, expected, outcome } of results) {
    latencies.push(outcome.ms);
    counts[outcome.kind] += 1;
    let actual: ProseDraft | null = null;
    if (outcome.kind === "ok") {
      if (outcome.draft === undefined)
        throw new Error("an ok outcome has no draft");
      actual = outcome.draft;
    }
    for (const category of CATEGORIES) {
      const got = microF1(
        categoryValues(expected, category),
        actual === null ? [] : categoryValues(actual, category),
      );
      const sum = f1[category];
      sum.tp += got.tp;
      sum.fp += got.fp;
      sum.fn += got.fn;
    }
    const fields = exactFields(expected, actual);
    for (const field of EXACT_FIELDS) if (fields[field]) exact[field] += 1;
    if (titleWordsMatch(expected, actual)) match.titleWords += 1;
    if (includeGroupingMatch(expected, actual)) match.includeGrouping += 1;
    if (skippedMatch(expected, actual)) match.skipped += 1;
    if (actual !== null && allSourcesInText(text, actual)) withSources += 1;
  }
  const total = results.length;
  const rate = (hits: number): number => (total === 0 ? 0 : hits / total);
  const sourceRate = counts.ok === 0 ? 0 : withSources / counts.ok;
  const f1Rates = Object.fromEntries(
    CATEGORIES.map((c) => [c, f1Of(f1[c])]),
  ) as Record<Category, number>;
  const exactRate = Object.fromEntries(
    EXACT_FIELDS.map((f) => [f, rate(exact[f])]),
  ) as Record<ExactField, number>;
  const matchRate = {
    titleWords: rate(match.titleWords),
    includeGrouping: rate(match.includeGrouping),
    skipped: rate(match.skipped),
  };
  const rates: Record<string, number> = {
    source_occurrence: sourceRate,
    match_title_words: matchRate.titleWords,
    match_include_grouping: matchRate.includeGrouping,
    match_skipped: matchRate.skipped,
  };
  for (const f of EXACT_FIELDS) rates[`exact_${f}`] = exactRate[f];
  for (const c of CATEGORIES) rates[`f1_${c}`] = f1Rates[c];
  return {
    cases: total,
    counts,
    latencyMs: {
      p50: percentile(latencies, 50),
      p95: percentile(latencies, 95),
    },
    sourceOccurrence: {
      withAllSources: withSources,
      ok: counts.ok,
      rate: sourceRate,
    },
    f1: f1Rates,
    exactRate,
    matchRate,
    bars: buildBars(DRAFT_BARS, zeroBarCounts(counts), rates),
  };
}

export type RepairResult = {
  no: number;
  items: RepairItem[];
  expected: { phrase: string; tags: string[] }[];
  outcome: {
    kind: OutcomeKind;
    ms: number;
    answer?: unknown;
    picks?: Map<string, string[]>;
  };
};

/** Repair suite: the raw reply itself must satisfy the schema and the
 * candidate membership (parseProseRepair silently drops invalid entries), a
 * failure there counts as invalid and reads as an empty answer; the F1 then
 * sums the picks, phrases the answer invents count as fp. */
export function gradeRepair(results: RepairResult[]) {
  const counts = zeroCounts();
  const pick: F1Counts = { tp: 0, fp: 0, fn: 0 };
  const latencies: number[] = [];
  const schemaFailures: { no: number; reason: string }[] = [];
  const norm = (tags: string[]): string[] => tags.map(normalizeValue);
  for (const { no, items, expected, outcome } of results) {
    latencies.push(outcome.ms);
    counts[outcome.kind] += 1;
    let actual = new Map<string, string[]>();
    if (outcome.kind === "ok") {
      const schema = repairReplySchemaOk(outcome.answer, items);
      if (schema.ok) {
        actual = outcome.picks ?? actual;
      } else {
        counts.ok -= 1;
        counts.invalid += 1;
        schemaFailures.push({ no, reason: schema.reason });
      }
    }
    const expectedPhrases = new Set(expected.map((e) => e.phrase));
    for (const entry of expected) {
      const got = microF1(
        norm(entry.tags),
        norm(actual.get(entry.phrase) ?? []),
      );
      pick.tp += got.tp;
      pick.fp += got.fp;
      pick.fn += got.fn;
    }
    for (const [phrase, tags] of actual) {
      if (expectedPhrases.has(phrase)) continue;
      pick.fp += microF1([], norm(tags)).fp;
    }
  }
  const f1Picks = f1Of(pick);
  return {
    cases: results.length,
    counts,
    latencyMs: {
      p50: percentile(latencies, 50),
      p95: percentile(latencies, 95),
    },
    f1Picks,
    schemaFailures,
    bars: buildBars(REPAIR_BARS, zeroBarCounts(counts), { f1_picks: f1Picks }),
  };
}
