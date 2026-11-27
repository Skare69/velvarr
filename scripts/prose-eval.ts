// Offline eval harness for the prose-search gold set (VELV-308): it replays
// tests/fixtures/prose-gold.jsonl and prose-repair-gold.jsonl through the
// production request path (postDraft / postTagRepair — same prompts, schema
// and parsers as a member search) and grades the answers against the
// hand-written expectations. The live run is not part of `bun run test`.
// The API key is read from the PROSE_EVAL_API_KEY environment variable and
// is never printed or logged; a failing case is reported only as its suite
// and index, never with its query text.
//
//   node --experimental-strip-types scripts/prose-eval.ts \
//     --url http://localhost:11434/v1 --model <model> \
//     [--concurrency N] [--limit N]

import { readFileSync } from "node:fs";
import { AppError } from "../src/server/http.ts";
import { postDraft, postTagRepair } from "../src/server/prose-chat.ts";
import type { ProseDraft } from "../src/lib/prose-draft.ts";
import type { RepairItem, RepairPicks } from "../src/lib/prose-repair.ts";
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
  titleWordsMatch,
  type Category,
  type ExactField,
  type F1Counts,
} from "../src/lib/prose-score.ts";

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

type DraftCase = {
  no: number;
  text: string;
  today: string;
  expected: ProseDraft;
};
type RepairEntry = { phrase: string; tags: string[] };
type RepairCase = {
  no: number;
  request: string;
  items: RepairItem[];
  expected: RepairEntry[];
};
type Counts = { ok: number; refused: number; invalid: number; error: number };
type Bar = { name: string; value: string; threshold: string; pass: boolean };

/** One chat call and how it ended: ok with the parsed answer, or refused /
 * invalid (named AppErrors) / error (everything else). */
type Outcome<T> =
  | { kind: "ok"; ms: number; value: T }
  | { kind: "refused" | "invalid" | "error"; ms: number; note?: string };

function usage(): never {
  console.error(
    "usage: node --experimental-strip-types scripts/prose-eval.ts --url <chat-url> --model <model> [--concurrency N] [--limit N]",
  );
  process.exit(1);
}

/** Hand-rolled argv: --key value or --key=value, no dependencies. */
function parseArgs(argv: string[]): {
  url: string;
  model: string;
  concurrency: number;
  limit: number | undefined;
} {
  let url: string | undefined;
  let model: string | undefined;
  let concurrency = 1;
  let limit: number | undefined;
  const int = (flag: string, raw: string): number => {
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1) {
      console.error(`${flag} must be an integer >= 1`);
      usage();
    }
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;
    const read = (): string => {
      const v = argv[i + 1];
      if (v === undefined) {
        console.error(`${arg} needs a value`);
        usage();
      }
      i += 1;
      return v;
    };
    if (arg === "--url") url = read();
    else if (arg.startsWith("--url=")) url = arg.slice("--url=".length);
    else if (arg === "--model") model = read();
    else if (arg.startsWith("--model=")) model = arg.slice("--model=".length);
    else if (arg === "--concurrency") concurrency = int(arg, read());
    else if (arg.startsWith("--concurrency="))
      concurrency = int(arg, arg.slice(arg.indexOf("=") + 1));
    else if (arg === "--limit") limit = int(arg, read());
    else if (arg.startsWith("--limit="))
      limit = int(arg, arg.slice(arg.indexOf("=") + 1));
    else {
      console.error(`unknown argument ${arg}`);
      usage();
    }
  }
  if (url === undefined || model === undefined) {
    console.error("--url and --model are required");
    usage();
  }
  return { url, model, concurrency, limit };
}

/** Reads a JSONL fixture, attaching the 1-based line number as `no`. A line
 * that is not valid JSON fails at load, naming the file and line. */
function loadJsonl<T>(
  file: string,
  read: (value: unknown) => Omit<T, "no">,
): T[] {
  const url = new URL(`../tests/fixtures/${file}`, import.meta.url);
  const raw = readFileSync(url, "utf8");
  const cases: T[] = [];
  for (const [index, line] of raw.split("\n").entries()) {
    if (line.trim() === "") continue;
    const no = index + 1;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch (cause) {
      throw new Error(`${file} line ${no} is not valid JSON: ${String(cause)}`);
    }
    cases.push({ no, ...read(value) } as T);
  }
  return cases;
}

const readDraftCase = (value: unknown): Omit<DraftCase, "no"> => {
  const c = value as Record<string, unknown>;
  return {
    text: c.text as string,
    today: c.today as string,
    expected: c.expected as ProseDraft,
  };
};

const readRepairCase = (value: unknown): Omit<RepairCase, "no"> => {
  const c = value as Record<string, unknown>;
  return {
    request: c.request as string,
    items: c.items as RepairItem[],
    expected: c.expected as RepairEntry[],
  };
};

/** One awaited call, timed, with the outcome classified the way the route
 * classifies it: refused and invalid are named AppErrors, everything else
 * (transport, timeout, unknown code) is an error. */
async function attempt<T>(run: () => Promise<T>): Promise<Outcome<T>> {
  const started = Date.now();
  try {
    const value = await run();
    return { kind: "ok", ms: Date.now() - started, value };
  } catch (err) {
    const ms = Date.now() - started;
    if (err instanceof AppError) {
      if (err.code === "prose_search_refused") return { kind: "refused", ms };
      // The card counts a reply of plain text where JSON is expected as a
      // refusal too — the model did not answer the structured call at all.
      // Production names exactly that case with this message in
      // answerFromReply (src/server/prose-chat.ts); keep the string in step
      // with it. Every other bad reply (wrong shape, cut off, no text)
      // stays invalid.
      if (
        err.code === "prose_search_bad_reply" &&
        err.message === "The chat model's reply is not JSON."
      )
        return { kind: "refused", ms };
      if (err.code === "prose_search_bad_reply") return { kind: "invalid", ms };
      return { kind: "error", ms, note: `${err.code}: ${err.message}` };
    }
    return {
      kind: "error",
      ms,
      note: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Runs `run` over `items` with at most `size` calls in flight; the results
 * keep the items' order. */
async function pooled<T, R>(
  items: readonly T[],
  size: number,
  run: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next;
      next += 1;
      out[index] = await run(items[index] as T, index);
    }
  };
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(size, items.length)) }, worker),
  );
  return out;
}

/** One suite through the live path. A call that does not answer ok is one
 * stderr line with the case number — never the query text, and for errors
 * only the already-redacted AppError message. */
async function runSuite<C extends { no: number }, T>(
  name: string,
  cases: readonly C[],
  concurrency: number,
  redact: (text: string) => string,
  call: (c: C) => Promise<T>,
): Promise<{ case: C; outcome: Outcome<T> }[]> {
  return pooled(cases, concurrency, async (c) => {
    const outcome = await attempt(() => call(c));
    if (outcome.kind !== "ok")
      console.error(
        `prose-eval: ${name} case ${c.no}: ${outcome.kind}${outcome.note ? `: ${redact(outcome.note)}` : ""}`,
      );
    return { case: c, outcome };
  });
}

const pct = (rate: number): string => `${(rate * 100).toFixed(1)}%`;

/** Replaces every occurrence of the API key with [redacted]: error notes
 * quote the chat server's own words, and a server that echoes the stored
 * key into a reply or an error must not leak it into this script's log.
 * Without a key this is the identity. */
const makeRedact = (
  apiKey: string | undefined,
): ((text: string) => string) =>
  apiKey === undefined
    ? (text) => text
    : (text) => text.replaceAll(apiKey, "[redacted]");

const rateBar = (name: string, rate: number, min: number): Bar => ({
  name,
  value: pct(rate),
  threshold: `>= ${pct(min)}`,
  pass: rate >= min,
});

const zeroBar = (name: string, count: number): Bar => ({
  name,
  value: String(count),
  threshold: "= 0",
  pass: count === 0,
});

/** Draft suite: F1 per category over summed tp/fp/fn of all cases (a case
 * without an ok answer contributes its expected values as fn), exact-match
 * and match rates over all cases, source occurrence over ok answers only. */
function scoreDraft(
  results: { case: DraftCase; outcome: Outcome<ProseDraft> }[],
) {
  const counts: Counts = { ok: 0, refused: 0, invalid: 0, error: 0 };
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
  for (const { case: c, outcome } of results) {
    latencies.push(outcome.ms);
    counts[outcome.kind] += 1;
    const actual = outcome.kind === "ok" ? outcome.value : null;
    for (const category of CATEGORIES) {
      const got = microF1(
        categoryValues(c.expected, category),
        actual === null ? [] : categoryValues(actual, category),
      );
      const sum = f1[category];
      sum.tp += got.tp;
      sum.fp += got.fp;
      sum.fn += got.fn;
    }
    const fields = exactFields(c.expected, actual);
    for (const field of EXACT_FIELDS) if (fields[field]) exact[field] += 1;
    if (titleWordsMatch(c.expected, actual)) match.titleWords += 1;
    if (includeGroupingMatch(c.expected, actual)) match.includeGrouping += 1;
    if (skippedMatch(c.expected, actual)) match.skipped += 1;
    if (actual !== null && allSourcesInText(c.text, actual)) withSources += 1;
  }
  const total = results.length;
  const rate = (hits: number): number => (total === 0 ? 0 : hits / total);
  const sourceRate = counts.ok === 0 ? 0 : withSources / counts.ok;
  const bars: Bar[] = [
    zeroBar("schema_valid", counts.invalid),
    zeroBar("refusals", counts.refused),
    zeroBar("transport_errors", counts.error),
    rateBar("source_occurrence", sourceRate, 1),
    ...EXACT_FIELDS.map((f) => rateBar(`exact_${f}`, rate(exact[f]), 0.9)),
    ...CATEGORIES.map((c) => rateBar(`f1_${c}`, f1Of(f1[c]), 0.85)),
    rateBar("match_title_words", rate(match.titleWords), 0.9),
    rateBar("match_include_grouping", rate(match.includeGrouping), 0.9),
    rateBar("match_skipped", rate(match.skipped), 0.9),
  ];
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
    f1: Object.fromEntries(CATEGORIES.map((c) => [c, f1Of(f1[c])])) as Record<
      Category,
      number
    >,
    exactRate: Object.fromEntries(
      EXACT_FIELDS.map((f) => [f, rate(exact[f])]),
    ) as Record<ExactField, number>,
    matchRate: {
      titleWords: rate(match.titleWords),
      includeGrouping: rate(match.includeGrouping),
      skipped: rate(match.skipped),
    },
    bars,
  };
}

/** Repair suite: the raw reply itself must satisfy the schema and the
 * candidate membership (parseProseRepair silently drops invalid entries), a
 * failure there counts as invalid and reads as an empty answer; the F1 then
 * sums the picks, phrases the answer invents count as fp. */
function scoreRepair(
  results: {
    case: RepairCase;
    outcome: Outcome<{ answer: unknown; picks: RepairPicks }>;
  }[],
  redact: (text: string) => string,
) {
  const counts: Counts = { ok: 0, refused: 0, invalid: 0, error: 0 };
  const pick: F1Counts = { tp: 0, fp: 0, fn: 0 };
  const latencies: number[] = [];
  for (const { case: c, outcome } of results) {
    latencies.push(outcome.ms);
    counts[outcome.kind] += 1;
    let answered: RepairPicks | null = null;
    let answer: unknown;
    if (outcome.kind === "ok") {
      answer = outcome.value.answer;
      answered = outcome.value.picks;
    }
    if (answered !== null) {
      const schema = repairReplySchemaOk(answer, c.items);
      if (!schema.ok) {
        counts.ok -= 1;
        counts.invalid += 1;
        console.error(
          `prose-eval: repair case ${c.no}: the raw reply fails the schema check: ${redact(schema.reason)}`,
        );
        answered = null;
      }
    }
    const actual: RepairPicks = answered ?? new Map();
    const norm = (tags: string[]): string[] => tags.map(normalizeValue);
    const expectedPhrases = new Set(c.expected.map((e) => e.phrase));
    for (const entry of c.expected) {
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
  const bars: Bar[] = [
    zeroBar("schema_valid", counts.invalid),
    zeroBar("refusals", counts.refused),
    zeroBar("transport_errors", counts.error),
    rateBar("f1_picks", f1Picks, 0.85),
  ];
  return {
    cases: results.length,
    counts,
    latencyMs: {
      p50: percentile(latencies, 50),
      p95: percentile(latencies, 95),
    },
    f1Picks,
    bars,
  };
}

function printBars(
  title: string,
  suite: {
    counts: Counts;
    latencyMs: { p50: number; p95: number };
    bars: Bar[];
  },
): void {
  console.log(
    `${title}: ${suite.counts.ok} ok, ${suite.counts.refused} refused, ` +
      `${suite.counts.invalid} invalid, ${suite.counts.error} error, ` +
      `p50 ${suite.latencyMs.p50} ms, p95 ${suite.latencyMs.p95} ms`,
  );
  for (const bar of suite.bars)
    console.log(
      `${bar.name.padEnd(26)} ${bar.value.padStart(8)} ` +
        `${bar.threshold.padStart(10)}  ${bar.pass ? "PASS" : "FAIL"}`,
    );
}

const args = parseArgs(process.argv.slice(2));
// The key travels only in the chat request headers; it never reaches a
// message, the report or an error note.
const apiKey = process.env.PROSE_EVAL_API_KEY;
const redact = makeRedact(apiKey);
const chat = { url: args.url, model: args.model };

const draftCases = loadJsonl<DraftCase>("prose-gold.jsonl", readDraftCase);
const repairCases = loadJsonl<RepairCase>(
  "prose-repair-gold.jsonl",
  readRepairCase,
);
const draftSuite =
  args.limit === undefined ? draftCases : draftCases.slice(0, args.limit);
const repairSuite =
  args.limit === undefined ? repairCases : repairCases.slice(0, args.limit);

const draftResults = await runSuite(
  "draft",
  draftSuite,
  args.concurrency,
  redact,
  (c) => postDraft(chat, apiKey, c.text, c.today),
);
const repairResults = await runSuite(
  "repair",
  repairSuite,
  args.concurrency,
  redact,
  (c) => postTagRepair(chat, apiKey, c.request, c.items),
);

const draft = scoreDraft(draftResults);
const repair = scoreRepair(repairResults, redact);

console.log(JSON.stringify({ draft, repair }, null, 2));
printBars("draft", draft);
printBars("repair", repair);

process.exit([...draft.bars, ...repair.bars].some((bar) => !bar.pass) ? 1 : 0);
