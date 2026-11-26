import { readFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PROSE_LIST_CAP,
  PROSE_TEXT_MAX,
  parseProseDraft,
  type ProseDraft,
} from "../src/lib/prose-draft.ts";
import {
  REPAIR_CANDIDATES_MAX,
  REPAIR_PHRASES_MAX,
  REPAIR_PICKS_MAX,
  parseProseRepair,
  type RepairItem,
} from "../src/lib/prose-repair.ts";
import { sourceInText } from "../src/lib/prose-score.ts";

// The hand-written prose-search gold set (VELV-308): a fixed yardstick for
// the draft and repair chat calls, never used for training and holding no
// member data. These tests grade the gold itself, not the code: every line
// must be usable as an expected answer. A draft that parseProseDraft
// rejects, a source that does not quote the text, or repair picks that do
// not round-trip through parseProseRepair would grade the model against an
// impossible answer.

const GOLD_TODAY = "2026-06-01";

type GoldLine = { no: number; value: unknown };

/** Reads a JSONL fixture into {line number, parsed value} pairs. A line that
 * is not valid JSON fails the whole run at load, naming the file and line. */
function goldLines(file: string): GoldLine[] {
  const raw = readFileSync(join(import.meta.dirname, "fixtures", file), "utf8");
  const lines: GoldLine[] = [];
  for (const [index, line] of raw.split("\n").entries()) {
    if (line.trim() === "") continue;
    const no = index + 1;
    try {
      lines.push({ no, value: JSON.parse(line) });
    } catch (cause) {
      throw new Error(`${file} line ${no} is not valid JSON: ${String(cause)}`);
    }
  }
  return lines;
}

/** Every string of a draft that must quote the member's text: each source,
 * plus every skipped text. */
function citedStrings(draft: ProseDraft): string[] {
  const out: string[] = [];
  if (draft.type) out.push(draft.type.source);
  if (draft.titleWords) out.push(draft.titleWords.source);
  for (const term of draft.include)
    for (const alt of term.alternatives) out.push(alt.source);
  for (const word of draft.exclude) out.push(word.source);
  for (const name of draft.performers.names) out.push(name.source);
  for (const name of draft.studios.names) out.push(name.source);
  if (draft.studios.withChildren) out.push(draft.studios.withChildren.source);
  if (draft.followedPerformers) out.push(draft.followedPerformers.source);
  if (draft.year) out.push(draft.year.source);
  if (draft.date) out.push(draft.date.source);
  if (draft.sort) out.push(draft.sort.source);
  for (const skip of draft.skipped) out.push(skip.text);
  return out;
}

for (const { no, value } of goldLines("prose-gold.jsonl")) {
  test(`prose-gold.jsonl line ${no}`, () => {
    const { text, today, expected } = value as Record<string, unknown>;
    if (typeof text !== "string") assert.fail("text is not a string");
    if (today !== GOLD_TODAY)
      assert.fail(`today is ${JSON.stringify(today)}, want ${GOLD_TODAY}`);
    if (text.length > PROSE_TEXT_MAX)
      assert.fail(
        `text is ${text.length} characters, over PROSE_TEXT_MAX ${PROSE_TEXT_MAX}`,
      );
    const parsed = parseProseDraft(expected);
    if (!parsed.ok)
      assert.fail(`expected does not parse as a draft: ${parsed.reason}`);
    const draft = parsed.draft;
    const overCap =
      draft.include.length > PROSE_LIST_CAP ||
      draft.include.some((t) => t.alternatives.length > PROSE_LIST_CAP) ||
      draft.exclude.length > PROSE_LIST_CAP ||
      draft.performers.names.length > PROSE_LIST_CAP ||
      draft.studios.names.length > PROSE_LIST_CAP;
    if (overCap) assert.fail(`a list exceeds PROSE_LIST_CAP ${PROSE_LIST_CAP}`);
    for (const cited of citedStrings(draft))
      if (!sourceInText(text, cited))
        assert.fail(`not an exact substring of text: ${JSON.stringify(cited)}`);
  });
}

for (const { no, value } of goldLines("prose-repair-gold.jsonl")) {
  test(`prose-repair-gold.jsonl line ${no}`, () => {
    const { request, items, expected } = value as Record<string, unknown>;
    if (typeof request !== "string") assert.fail("request is not a string");
    if (request.length > PROSE_TEXT_MAX)
      assert.fail(
        `request is ${request.length} characters, over PROSE_TEXT_MAX ${PROSE_TEXT_MAX}`,
      );
    if (!Array.isArray(items)) assert.fail("items is not an array");
    if (items.length > REPAIR_PHRASES_MAX)
      assert.fail(
        `items holds ${items.length} phrases, over REPAIR_PHRASES_MAX ${REPAIR_PHRASES_MAX}`,
      );
    // The candidate names of each item phrase, for the expected-tag check.
    const candidatesOf = new Map<string, Set<string>>();
    for (const raw of items as unknown[]) {
      if (typeof raw !== "object" || raw === null)
        assert.fail("an item is not an object");
      const item = raw as { phrase?: unknown; candidates?: unknown };
      if (typeof item.phrase !== "string")
        assert.fail("an item phrase is not a string");
      if (!Array.isArray(item.candidates))
        assert.fail(
          `phrase ${JSON.stringify(item.phrase)} has no candidates array`,
        );
      if (item.candidates.length > REPAIR_CANDIDATES_MAX)
        assert.fail(
          `phrase ${JSON.stringify(item.phrase)} has ${item.candidates.length} candidates, over REPAIR_CANDIDATES_MAX ${REPAIR_CANDIDATES_MAX}`,
        );
      const names = new Set<string>();
      for (const candidate of item.candidates as unknown[]) {
        if (typeof candidate !== "object" || candidate === null)
          assert.fail(
            `a candidate of ${JSON.stringify(item.phrase)} is not an object`,
          );
        const { name } = candidate as { name?: unknown };
        if (typeof name !== "string")
          assert.fail(
            `a candidate of ${JSON.stringify(item.phrase)} has no name`,
          );
        names.add(name);
      }
      candidatesOf.set(item.phrase, names);
    }
    if (!Array.isArray(expected)) assert.fail("expected is not an array");
    const entries: { phrase: string; tags: string[] }[] = [];
    for (const raw of expected as unknown[]) {
      if (typeof raw !== "object" || raw === null)
        assert.fail("an expected entry is not an object");
      const { phrase, tags } = raw as { phrase?: unknown; tags?: unknown };
      if (typeof phrase !== "string")
        assert.fail("an expected phrase is not a string");
      if (!Array.isArray(tags) || !tags.every((t) => typeof t === "string"))
        assert.fail(
          `expected tags of ${JSON.stringify(phrase)} are not a list of strings`,
        );
      if (tags.length > REPAIR_PICKS_MAX)
        assert.fail(
          `phrase ${JSON.stringify(phrase)} expects ${tags.length} tags, over REPAIR_PICKS_MAX ${REPAIR_PICKS_MAX}`,
        );
      const names = candidatesOf.get(phrase);
      if (names === undefined)
        assert.fail(
          `expected phrase ${JSON.stringify(phrase)} is not one of the items' phrases`,
        );
      for (const tag of tags as string[])
        if (!names.has(tag))
          assert.fail(
            `expected tag ${JSON.stringify(tag)} is not a candidate of ${JSON.stringify(phrase)}`,
          );
      entries.push({ phrase, tags: tags as string[] });
    }
    // The gold's expectations must survive the production parser unchanged:
    // same phrases, same tags, same order. An entry with no tags documents
    // "no candidate fits"; parseProseRepair never emits such a phrase, so
    // only the entries with picks round-trip.
    const picks = parseProseRepair({ picks: entries }, items as RepairItem[]);
    const expectedPicks = new Map(
      entries
        .filter((e) => e.tags.length > 0)
        .map((e): [string, string[]] => [e.phrase, e.tags]),
    );
    assert.deepEqual(
      picks,
      expectedPicks,
      "expected picks do not round-trip through parseProseRepair",
    );
  });
}
