// Scoring for the prose-search gold evaluation: pure comparisons between the
// expected and the actual draft. No IO and no chat: the eval script
// (scripts/prose-eval.ts) replays tests/fixtures and reports with these
// helpers, and tests/prose-score.test.ts pins the exact numbers. Values
// compare after NFC, trim and lowercase; the source check mirrors cited()
// in src/lib/prose-map.ts, so the eval accepts what production accepts.

import type { ProseDraft } from "./prose-draft.ts";
import type { RepairItem } from "./prose-repair.ts";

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
 * the same characters, compared after Unicode NFC on both sides, nothing
 * else. This is stricter than the map's cited() downstream, whose fold is
 * tolerance for display and matching, not part of the model's contract:
 * the yardstick is exact, so the gold cannot drift away from the text. */
export function sourceInText(text: string, source: string): boolean {
  const needle = source.normalize("NFC");
  const haystack = text.normalize("NFC");
  return needle !== "" && haystack.includes(needle);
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
 * set of values: one sorted deduplicated join per group, then the sorted
 * deduplicated groups joined, must be equal. Empty list equals empty list. */
export function includeGroupingMatch(
  expected: ProseDraft,
  actual: ProseDraft | null,
): boolean {
  if (actual === null) return false;
  const canonical = (terms: ProseDraft["include"]): string =>
    [
      ...new Set(
        terms.map((term) =>
          [
            ...new Set(
              term.alternatives.map((alternative) =>
                normalizeValue(alternative.value),
              ),
            ),
          ]
            .sort()
            .join("\u0000"),
        ),
      ),
    ]
      .sort()
      .join("\u0001");
  return canonical(expected.include) === canonical(actual.include);
}

/** The set of (text, reason) pairs, order-free and duplicate-free: each
 * normalized text with its reason, deduplicated, sorted and joined, must be
 * equal. */
export function skippedMatch(
  expected: ProseDraft,
  actual: ProseDraft | null,
): boolean {
  if (actual === null) return false;
  const canonical = (draft: ProseDraft): string =>
    [
      ...new Set(
        draft.skipped.map(
          (skip) => `${normalizeValue(skip.text)}\u0000${skip.reason}`,
        ),
      ),
    ]
      .sort()
      .join("\u0001");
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
  Object.keys(reply).sort().join() === "picks";

/** The raw repair reply against its items' phrases and candidate tags, for
 * the offline eval harness: parseProseRepair silently drops anything
 * invalid, so shape, phrase membership and candidate membership are graded
 * from the raw reply instead. The fold is the repair parser's own, so a
 * reply that spells a candidate with different case or spacing stays ok.
 * Duplicate candidate tags stay ok (the parser dedupes), an empty picks
 * array is ok, and every failure names what is wrong. */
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
    const candidates = candidatesOf.get(fold(phrase));
    if (candidates === undefined)
      return {
        ok: false,
        reason: `phrase ${JSON.stringify(phrase)} is not one of the request's phrases`,
      };
    for (const tag of tags as string[])
      if (!candidates.has(fold(tag)))
        return {
          ok: false,
          reason: `tag ${JSON.stringify(tag)} is not a candidate of phrase ${JSON.stringify(phrase)}`,
        };
  }
  return { ok: true };
}
