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
import type { RepairItem } from "../src/lib/prose-repair.ts";
import {
  classifyChatError,
  gradeDraft,
  gradeRepair,
  redactKey,
  type Bar,
  type Counts,
  type OutcomeKind,
} from "../src/lib/prose-score.ts";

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

/** One chat call and how it ended: ok with the parsed answer, or refused /
 * invalid / error with an optional note. */
type Outcome<T> =
  | { kind: "ok"; ms: number; value: T }
  | { kind: Exclude<OutcomeKind, "ok">; ms: number; note?: string };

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

/** One awaited call, timed, with the outcome classified by classifyChatError
 * for a named AppError; everything else is an error. */
async function attempt<T>(run: () => Promise<T>): Promise<Outcome<T>> {
  const started = Date.now();
  try {
    const value = await run();
    return { kind: "ok", ms: Date.now() - started, value };
  } catch (err) {
    const ms = Date.now() - started;
    if (err instanceof AppError) {
      const kind = classifyChatError(err.code, err.message);
      return kind === "error"
        ? { kind, ms, note: `${err.code}: ${err.message}` }
        : { kind, ms };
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
  apiKey: string | undefined,
  call: (c: C) => Promise<T>,
): Promise<{ case: C; outcome: Outcome<T> }[]> {
  return pooled(cases, concurrency, async (c) => {
    const outcome = await attempt(() => call(c));
    if (outcome.kind !== "ok")
      console.error(
        `prose-eval: ${name} case ${c.no}: ${outcome.kind}${outcome.note ? `: ${redactKey(outcome.note, apiKey)}` : ""}`,
      );
    return { case: c, outcome };
  });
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
        `${bar.threshold.padStart(10)} ${bar.pass ? "PASS" : "FAIL"}`,
    );
}

const args = parseArgs(process.argv.slice(2));
// The key travels only in the chat request headers: it never reaches a
// message, the report or an error note.
const apiKey = process.env.PROSE_EVAL_API_KEY;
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
  apiKey,
  (c) => postDraft(chat, apiKey, c.text, c.today),
);
const repairResults = await runSuite(
  "repair",
  repairSuite,
  args.concurrency,
  apiKey,
  (c) => postTagRepair(chat, apiKey, c.request, c.items),
);

const draft = gradeDraft(
  draftResults.map(({ case: c, outcome }) => ({
    text: c.text,
    expected: c.expected,
    outcome: {
      kind: outcome.kind,
      ms: outcome.ms,
      draft: outcome.kind === "ok" ? outcome.value : undefined,
    },
  })),
);
const graded = gradeRepair(
  repairResults.map(({ case: c, outcome }) => ({
    no: c.no,
    items: c.items,
    expected: c.expected,
    outcome: {
      kind: outcome.kind,
      ms: outcome.ms,
      answer: outcome.kind === "ok" ? outcome.value.answer : undefined,
      picks: outcome.kind === "ok" ? outcome.value.picks : undefined,
    },
  })),
);
const repair = {
  ...graded,
  schemaFailures: graded.schemaFailures.map(({ no, reason }) => ({
    no,
    reason: redactKey(reason, apiKey),
  })),
};
for (const { no, reason } of repair.schemaFailures)
  console.error(
    `prose-eval: repair case ${no}: the raw reply fails the schema check: ${reason}`,
  );

console.log(JSON.stringify({ draft, repair }, null, 2));
printBars("draft", draft);
printBars("repair", repair);
process.exit([...draft.bars, ...repair.bars].some((bar) => !bar.pass) ? 1 : 0);
