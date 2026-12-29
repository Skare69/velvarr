import assert from "node:assert/strict";
import { test } from "node:test";
import * as fc from "fast-check";
import { normalizeFacetName as nf } from "../src/lib/contracts.ts";
import type { Cited, ProseDraft } from "../src/lib/prose-draft.ts";
import { mapProseDraft, type ProseLookups } from "../src/lib/prose-map.ts";
import {
  applyTagRepair,
  candidateWords,
  parseProseRepair,
  PROSE_REPAIR_SCHEMA,
  proseRepairSystemMessage,
  proseRepairUserMessage,
  rankCandidates,
  REPAIR_PICKS_MAX,
  type MissedTag,
  type RepairItem,
} from "../src/lib/prose-repair.ts";
import { repairMissedTags } from "../src/server/prose-search.ts";

// The grounded tag repair (docs/specs/prose-tag-repair.md): a phrase that
// matched no tag gets real candidate tags, and only real candidates apply.

const T = (n: number) =>
  `a0000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const S = (n: number) =>
  `b0000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const TAGS = {
  tpdb: [
    { id: T(1), name: "Older Man" },
    { id: T(2), name: "Twink" },
    { id: T(3), name: "Old/Young" },
    { id: T(4), name: "Anal" },
  ],
  stashdb: [
    { id: S(1), name: "Older Man" },
    { id: S(2), name: "Twink" },
    { id: S(3), name: "Old/Young" },
    // StashDB names it differently: no plain "Anal" there.
    { id: S(4), name: "Anal Sex" },
  ],
} as const;

/** Substring tag search over both providers, like the real searches. */
const lookups: ProseLookups = {
  configured: () => true,
  async searchTags(p, word) {
    return TAGS[p].filter((r) => nf(r.name).includes(nf(word)));
  },
  async searchNames() {
    return [];
  },
  async counterpart() {
    return undefined;
  },
};

const c = (value: string, source = value): Cited<string> => ({
  value,
  source,
});

const draft = (over: Partial<ProseDraft> = {}): ProseDraft => ({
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
  ...over,
});

test("candidate words drop short words and stop words", () => {
  assert.deepEqual(candidateWords("lots of old men"), ["old", "men"]);
  assert.deepEqual(candidateWords("gets it by a guy"), ["guy"]);
});

test("candidates rank by matched phrase words, then shorter, merged per name with their catalogs", () => {
  assert.deepEqual(
    rankCandidates("old young", [
      { name: "Older Man", provider: "tpdb" },
      { name: "Old/Young", provider: "stashdb" },
      { name: "older man", provider: "stashdb" },
    ]),
    [
      { name: "Old/Young", catalogs: ["stashdb"] },
      { name: "Older Man", catalogs: ["tpdb", "stashdb"] },
    ],
  );
});

test("the repair reply applies only real candidates of offered phrases, at most 3", () => {
  const items: RepairItem[] = [
    {
      phrase: "old men",
      candidates: ["Older Man", "Old/Young", "Mature", "Old"].map((name) => ({
        name,
        catalogs: ["tpdb" as const],
      })),
    },
  ];
  const picks = parseProseRepair(
    {
      picks: [
        // Case folds to the candidate's own spelling; the 4th pick is over
        // the cap; an invented tag and an unknown phrase never apply.
        {
          phrase: "OLD MEN",
          tags: ["older man", "Invented", "Old/Young", "Mature", "Old"],
        },
        { phrase: "not offered", tags: ["Older Man"] },
      ],
    },
    items,
  );
  assert.deepEqual(
    [...picks],
    [["old men", ["Older Man", "Old/Young", "Mature"]]],
  );
  assert.equal(parseProseRepair("not json", items).size, 0);
});

test("picks replace an include alternative as OR alternatives and an exclude word as separate words", () => {
  const d = draft({
    include: [{ alternatives: [c("old men"), c("anal")] }],
    exclude: [c("young guy")],
  });
  const missed: MissedTag[] = [
    {
      field: "include",
      term: 0,
      alt: 0,
      value: "old men",
      source: "old men",
      kind: "no_match",
    },
    {
      field: "exclude",
      term: 0,
      alt: 0,
      value: "young guy",
      source: "young guy",
      kind: "no_match",
    },
  ];
  const out = applyTagRepair(
    d,
    missed,
    new Map([
      ["old men", ["Older Man", "Old/Young"]],
      ["young guy", ["Twink"]],
    ]),
  );
  assert.deepEqual(out.include, [
    {
      alternatives: [
        c("Older Man", "old men"),
        c("Old/Young", "old men"),
        c("anal"),
      ],
    },
  ]);
  assert.deepEqual(out.exclude, [c("Twink", "young guy")]);
});

test("a missed phrase with real picks applies after the repair; one without picks keeps its note", async () => {
  const text = "young guy with old men";
  const d = draft({
    include: [
      { alternatives: [c("old men")] },
      { alternatives: [c("young guy")] },
    ],
  });
  const missed: MissedTag[] = [];
  const pass1 = await mapProseDraft(
    { prose: text, tab: "all", draft: d },
    lookups,
    missed,
  );
  assert.deepEqual(
    missed.map((m) => m.value),
    ["old men", "young guy"],
  );
  let offered: RepairItem[] = [];
  const result = await repairMissedTags({
    text,
    tab: "all",
    draft: d,
    missed,
    lookups,
    result: pass1,
    async repair(items) {
      offered = items;
      return new Map([["old men", ["Older Man"]]]);
    },
  });
  // Candidates are real tag names found by the phrase's own words.
  assert.ok(
    offered
      .find((i) => i.phrase === "old men")
      ?.candidates.some((c) => c.name === "Older Man"),
  );
  assert.ok(result.params?.include?.includes("Older Man"));
  const messages = result.notes.map((n) => n.message);
  assert.ok(messages.includes("Read 'old men' as Older Man"));
  assert.ok(messages.includes("Not applied: young guy (no matching tag)"));
});

test("a free-text term becomes an OR group of each provider's own tag", async () => {
  // "anal" is exact only on TPDB and only contained in StashDB's "Anal Sex",
  // so pass 1 applies it as free text that Browse must check page by page.
  const text = "anal";
  const d = draft({ include: [{ alternatives: [c("anal")] }] });
  const missed: MissedTag[] = [];
  const pass1 = await mapProseDraft(
    { prose: text, tab: "all", draft: d },
    lookups,
    missed,
  );
  assert.deepEqual(
    missed.map((m) => [m.value, m.kind]),
    [["anal", "free_text"]],
  );
  assert.deepEqual(JSON.parse(pass1.params!.include!), [{ name: "anal" }]);
  const result = await repairMissedTags({
    text,
    tab: "all",
    draft: d,
    missed,
    lookups,
    result: pass1,
    async repair() {
      return new Map([["anal", ["Anal", "Anal Sex"]]]);
    },
  });
  // Each pick anchors on the provider that publishes it, so both sides
  // filter natively instead of scanning for free text.
  assert.deepEqual(JSON.parse(result.params!.include!), [
    [
      { name: "Anal", tpdb: T(4) },
      { name: "Anal Sex", stashdb: S(4) },
    ],
  ]);
});

test("a failed repair keeps pass 1 and adds one note", async () => {
  const text = "old men";
  const d = draft({ include: [{ alternatives: [c("old men")] }] });
  const missed: MissedTag[] = [];
  const pass1 = await mapProseDraft(
    { prose: text, tab: "all", draft: d },
    lookups,
    missed,
  );
  const result = await repairMissedTags({
    text,
    tab: "all",
    draft: d,
    missed,
    lookups,
    result: pass1,
    async repair() {
      throw new Error("The chat server did not answer within 30 seconds.");
    },
  });
  assert.equal(result.params, pass1.params);
  assert.deepEqual(result.notes.slice(0, pass1.notes.length), pass1.notes);
  assert.deepEqual(result.notes.at(-1), {
    code: "lookup_failed",
    message:
      "Tag matching with the AI service failed: The chat server did not answer within 30 seconds.",
  });
});

test("phrase words drop every stop word", () => {
  assert.deepEqual(
    candidateWords(
      "and are but for from get gets getting has her him his lot lots " +
        "many more not one some the their them they very who with without",
    ),
    [],
  );
});

test("candidates rank by matched phrase words above length and alphabet", () => {
  assert.deepEqual(
    rankCandidates("old young", [
      { name: "Alpha", provider: "tpdb" },
      { name: "Young Oldies", provider: "tpdb" },
      { name: "Young", provider: "stashdb" },
      { name: "Older Young Thing", provider: "stashdb" },
    ]),
    [
      { name: "Young Oldies", catalogs: ["tpdb"] },
      { name: "Older Young Thing", catalogs: ["stashdb"] },
      { name: "Young", catalogs: ["stashdb"] },
      { name: "Alpha", catalogs: ["tpdb"] },
    ],
  );
});

test("candidates merge per folded name, keep a catalog once and drop blank names", () => {
  assert.deepEqual(
    rankCandidates("old", [
      { name: "  Older Man  ", provider: "tpdb" },
      { name: "Older Man", provider: "stashdb" },
      { name: "Older Man", provider: "stashdb" },
      { name: "   ", provider: "tpdb" },
      { name: "", provider: "stashdb" },
    ]),
    [{ name: "Older Man", catalogs: ["tpdb", "stashdb"] }],
  );
});

test("the repair system message is the fixed instruction text", () => {
  assert.deepEqual(proseRepairSystemMessage().split("\n"), [
    "You match phrases from a search request to the tags of two adult video catalogs, TPDB and StashDB. Answer only with JSON that matches the given schema.",
    "",
    "You get the whole request and, for each phrase taken from it, a list of candidate tags, each with the catalogs that have it. Read each phrase in the context of the whole request, then pick the tags that mean the same as the phrase there, or the closest broader tag. The two catalogs often name the same thing differently: when the best tag exists in only one catalog, also pick the matching tag of the other catalog if the list has one.",
    'Never pick a tag that the rest of the request contradicts: when the request is about men together, skip tags about women or about a man with a woman ("Older Man / Younger Woman" does not fit "old men" there; "Older Man" alone does). Never pick a tag that adds an act, setting or number of people the phrase does not say.',
    "Pick at most 3 tags per phrase, and only tags from that phrase's own list, spelled exactly as listed. Pick none when no candidate fits; a missing tag is better than a wrong one.",
    'Return one entry per phrase: "phrase" copies the phrase exactly, "tags" holds the picks (an empty list for none).',
  ]);
});

test("the repair user message carries the request, phrases and labeled catalogs", () => {
  assert.equal(
    proseRepairUserMessage("old men", [
      {
        phrase: "old men",
        candidates: [{ name: "Older Man", catalogs: ["tpdb", "stashdb"] }],
      },
      { phrase: "young guy", candidates: [] },
    ]),
    '{"request":"old men","phrases":[{"phrase":"old men","candidates":[{"tag":"Older Man","catalogs":["TPDB","StashDB"]}]},{"phrase":"young guy","candidates":[]}]}',
  );
});

test("the repair reply schema stays strict for the chat provider", () => {
  assert.deepEqual(PROSE_REPAIR_SCHEMA, {
    type: "object",
    properties: {
      picks: {
        type: "array",
        items: {
          type: "object",
          properties: {
            phrase: { type: "string" },
            tags: { type: "array", items: { type: "string" } },
          },
          required: ["phrase", "tags"],
          additionalProperties: false,
        },
      },
    },
    required: ["picks"],
    additionalProperties: false,
  });
});

test("reply text folds case and whitespace runs before matching", () => {
  const items: RepairItem[] = [
    {
      phrase: "old men",
      candidates: [{ name: "Older Man", catalogs: ["tpdb"] }],
    },
  ];
  const picks = parseProseRepair(
    { picks: [{ phrase: "OLD  MEN", tags: ["OLDER MAN"] }] },
    items,
  );
  assert.deepEqual([...picks], [["old men", ["Older Man"]]]);
});

test("a reply that is no object or has no picks list yields nothing", () => {
  const items: RepairItem[] = [{ phrase: "old men", candidates: [] }];
  assert.equal(parseProseRepair(null, items).size, 0);
  assert.equal(parseProseRepair(undefined, items).size, 0);
  assert.equal(parseProseRepair(42, items).size, 0);
  assert.equal(parseProseRepair({}, items).size, 0);
  assert.equal(parseProseRepair({ picks: "no list" }, items).size, 0);
});

test("junk entries and junk tags in a reply are skipped without throwing", () => {
  const items: RepairItem[] = [
    {
      phrase: "old men",
      candidates: [{ name: "Older Man", catalogs: ["tpdb"] }],
    },
  ];
  const picks = parseProseRepair(
    {
      picks: [
        null,
        undefined,
        42,
        { phrase: 42, tags: ["Older Man"] },
        { phrase: "old men", tags: 42 },
        { phrase: "old men", tags: ["Older Man", 42] },
      ],
    },
    items,
  );
  assert.deepEqual([...picks], [["old men", ["Older Man"]]]);
});

test("repair matches a missed entry only in its own field, term and slot", () => {
  const d = draft({
    include: [
      { alternatives: [c("old men"), c("anal")] },
      { alternatives: [c("twins")] },
    ],
    exclude: [c("young guy"), c("twins")],
  });
  const missed: MissedTag[] = [
    {
      field: "exclude",
      term: 1,
      alt: 0,
      value: "twins",
      source: "twins",
      kind: "no_match",
    },
    {
      field: "exclude",
      term: 0,
      alt: 0,
      value: "young guy",
      source: "young guy",
      kind: "no_match",
    },
    {
      field: "include",
      term: 0,
      alt: 0,
      value: "old men",
      source: "old men",
      kind: "no_match",
    },
    {
      field: "include",
      term: 0,
      alt: 1,
      value: "anal",
      source: "anal",
      kind: "free_text",
    },
    {
      field: "include",
      term: 1,
      alt: 0,
      value: "twins",
      source: "twins",
      kind: "no_match",
    },
  ];
  const picks = new Map([
    ["old men", ["Older Man"]],
    ["anal", ["Anal Sex"]],
    ["twins", ["Twins"]],
    ["young guy", ["Twink"]],
  ]);
  const out = applyTagRepair(d, missed, picks);
  assert.deepEqual(out.include, [
    { alternatives: [c("Older Man", "old men"), c("Anal Sex", "anal")] },
    { alternatives: [c("Twins", "twins")] },
  ]);
  assert.deepEqual(out.exclude, [c("Twink", "young guy"), c("Twins", "twins")]);
});

test("a word with no picks or no missed entry stays unchanged", () => {
  const d = draft({
    include: [{ alternatives: [c("old men"), c("anal")] }],
    exclude: [c("young guy"), c("twins")],
  });
  const missed: MissedTag[] = [
    {
      field: "include",
      term: 0,
      alt: 0,
      value: "old men",
      source: "old men",
      kind: "no_match",
    },
    {
      field: "exclude",
      term: 0,
      alt: 0,
      value: "young guy",
      source: "young guy",
      kind: "no_match",
    },
  ];
  const out = applyTagRepair(d, missed, new Map([["old men", ["Older Man"]]]));
  assert.deepEqual(out.include, [
    { alternatives: [c("Older Man", "old men"), c("anal")] },
  ]);
  assert.deepEqual(out.exclude, [c("young guy"), c("twins")]);
});

test("property: any reply shape yields only real candidates, without throwing", () => {
  const items: RepairItem[] = [
    {
      phrase: "old men",
      candidates: [
        { name: "Older Man", catalogs: ["tpdb"] },
        { name: "Old/Young", catalogs: ["stashdb"] },
      ],
    },
  ];
  fc.assert(
    fc.property(fc.jsonValue(), (reply) => {
      const picks = parseProseRepair(reply, items);
      for (const [phrase, tags] of picks) {
        assert.equal(phrase, "old men");
        assert.ok(tags.length > 0 && tags.length <= REPAIR_PICKS_MAX);
        for (const tag of tags)
          assert.ok(tag === "Older Man" || tag === "Old/Young");
      }
    }),
  );
});

test("candidates stop at 25 names and rank equal-score names shorter first", async () => {
  // 30 real names for the word "old", none containing "men": every
  // candidate scores 1, so the order falls to the length tiebreak and the
  // alphabet, and 5 names must fall off the 25-candidate cap. "Old F"
  // (5 letters) beats "Old Eg" (6) although the alphabet says otherwise.
  const names = [
    "Old A",
    "Old B",
    "Old C",
    "Old D",
    "Old Eg",
    "Old F",
    "Old Fg",
    "Old G",
    "Old Hh",
    "Old I",
    "Old Ii",
    "Old J",
    "Old Jk",
    "Old K",
    "Old Kl",
    "Old L",
    "Old Lm",
    "Old M",
    "Old Mn",
    "Old N",
    "Old No",
    "Old O",
    "Old Op",
    "Old P",
    "Old Pq",
    "Old Q",
    "Old Qr",
    "Old R",
    "Old Rs",
    "Old S",
  ];
  const wide: ProseLookups = {
    configured: () => true,
    async searchTags(p, word) {
      return word === "old"
        ? names.map((name, i) => ({
            id: p === "tpdb" ? T(i + 101) : S(i + 201),
            name,
          }))
        : [];
    },
    async searchNames() {
      return [];
    },
    async counterpart() {
      return undefined;
    },
  };
  const text = "old men";
  const d = draft({ include: [{ alternatives: [c("old men")] }] });
  const missed: MissedTag[] = [];
  const pass1 = await mapProseDraft(
    { prose: text, tab: "all", draft: d },
    wide,
    missed,
  );
  assert.deepEqual(
    missed.map((m) => m.value),
    ["old men"],
  );
  let offered: RepairItem[] = [];
  await repairMissedTags({
    text,
    tab: "all",
    draft: d,
    missed,
    lookups: wide,
    result: pass1,
    async repair(items) {
      offered = items;
      return new Map();
    },
  });
  assert.deepEqual(offered, [
    {
      phrase: "old men",
      candidates: [
        { name: "Old A", catalogs: ["tpdb", "stashdb"] },
        { name: "Old B", catalogs: ["tpdb", "stashdb"] },
        { name: "Old C", catalogs: ["tpdb", "stashdb"] },
        { name: "Old D", catalogs: ["tpdb", "stashdb"] },
        { name: "Old F", catalogs: ["tpdb", "stashdb"] },
        { name: "Old G", catalogs: ["tpdb", "stashdb"] },
        { name: "Old I", catalogs: ["tpdb", "stashdb"] },
        { name: "Old J", catalogs: ["tpdb", "stashdb"] },
        { name: "Old K", catalogs: ["tpdb", "stashdb"] },
        { name: "Old L", catalogs: ["tpdb", "stashdb"] },
        { name: "Old M", catalogs: ["tpdb", "stashdb"] },
        { name: "Old N", catalogs: ["tpdb", "stashdb"] },
        { name: "Old O", catalogs: ["tpdb", "stashdb"] },
        { name: "Old P", catalogs: ["tpdb", "stashdb"] },
        { name: "Old Q", catalogs: ["tpdb", "stashdb"] },
        { name: "Old R", catalogs: ["tpdb", "stashdb"] },
        { name: "Old S", catalogs: ["tpdb", "stashdb"] },
        { name: "Old Eg", catalogs: ["tpdb", "stashdb"] },
        { name: "Old Fg", catalogs: ["tpdb", "stashdb"] },
        { name: "Old Hh", catalogs: ["tpdb", "stashdb"] },
        { name: "Old Ii", catalogs: ["tpdb", "stashdb"] },
        { name: "Old Jk", catalogs: ["tpdb", "stashdb"] },
        { name: "Old Kl", catalogs: ["tpdb", "stashdb"] },
        { name: "Old Lm", catalogs: ["tpdb", "stashdb"] },
        { name: "Old Mn", catalogs: ["tpdb", "stashdb"] },
      ],
    },
  ]);
});
