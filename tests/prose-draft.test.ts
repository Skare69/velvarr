import assert from "node:assert/strict";
import { test } from "node:test";
import * as fc from "fast-check";
import "./setup.ts";
import {
  parseProseDraft,
  PROSE_DRAFT_SCHEMA,
  PROSE_LIST_CAP,
  PROSE_REPLY_NOT_JSON,
  PROSE_TEXT_MAX,
  proseSystemMessage,
  type ProseDraft,
} from "../src/lib/prose-draft.ts";
import { SORT_KEYS } from "../src/lib/sorts.ts";

// A draft that uses every field, so a rule that drops or rewrites any field
// fails the round trip.
const full = (): ProseDraft => ({
  type: { value: "scene", source: "scenes" },
  titleWords: { value: "office party", source: "office party" },
  include: [
    {
      alternatives: [
        { value: "blonde", source: "blonde" },
        { value: "redhead", source: "redhead" },
      ],
    },
  ],
  exclude: [{ value: "anal", source: "no anal" }],
  performers: {
    mode: "any",
    names: [{ value: "Riley Reid", source: "Riley Reid" }],
  },
  studios: {
    names: [{ value: "Vixen", source: "Vixen" }],
    withChildren: { source: "its sub-studios" },
  },
  followedPerformers: { source: "performers I follow" },
  year: { from: 2015, to: 2019, source: "2015 to 2019" },
  date: { operation: ">=", date: "2020-01-01", source: "since 2020-01-01" },
  sort: { key: "recency", direction: "desc", source: "newest first" },
  skipped: [{ text: "in 4K", reason: "not_a_filter" }],
});

const empty = (): ProseDraft => ({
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
});

// JSON copy, so a mutation can never reach the fixture or the expectation.
const clone = (draft: ProseDraft): Record<string, any> =>
  JSON.parse(JSON.stringify(draft)) as Record<string, any>;

const cited = (value: string) => ({ value, source: value });

test("parseProseDraft accepts a full draft and returns the same values", () => {
  const result = parseProseDraft(clone(full()));
  assert.deepEqual(result, { ok: true, draft: full() });
});

test("parseProseDraft accepts a draft with every optional value null and every list empty", () => {
  const result = parseProseDraft(clone(empty()));
  assert.deepEqual(result, { ok: true, draft: empty() });
});

test("parseProseDraft accepts the boundaries: 10 items, 10 alternatives, 300-char strings, empty strings, any integer year", () => {
  const d = clone(empty());
  d.exclude = Array.from({ length: 10 }, (_, i) => cited(`word${i}`));
  d.include = [
    {
      alternatives: Array.from({ length: 10 }, (_, i) => cited(`alt${i}`)),
    },
  ];
  d.titleWords = { value: "x".repeat(300), source: "" };
  // Range is the map's job, not the parser's.
  d.year = { from: 1800, to: 2300, source: "" };
  // Format and calendar are the map's job too.
  d.date = { operation: "=", date: "not a date", source: "" };
  const result = parseProseDraft(d);
  assert.equal(result.ok, true);
  if (result.ok) assert.deepEqual(result.draft, d);
});

const rejected: [string, (d: Record<string, any>) => unknown][] = [
  ["an extra root key", (d) => ({ ...d, extra: true })],
  [
    "an extra key in a cited value",
    (d) => {
      d.include[0].alternatives[0].confidence = 1;
      return d;
    },
  ],
  [
    "an extra key in the year",
    (d) => {
      d.year.step = 1;
      return d;
    },
  ],
  [
    "a missing root key",
    (d) => {
      delete d.skipped;
      return d;
    },
  ],
  [
    "a missing nested key",
    (d) => {
      delete d.year.source;
      return d;
    },
  ],
  [
    "a missing withChildren key",
    (d) => {
      delete d.studios.withChildren;
      return d;
    },
  ],
  [
    "a number where a string belongs",
    (d) => {
      d.titleWords.value = 5;
      return d;
    },
  ],
  [
    "a bare string where a cited value belongs",
    (d) => {
      d.type = "scene";
      return d;
    },
  ],
  [
    "an object where a list belongs",
    (d) => {
      d.exclude = { value: "anal", source: "anal" };
      return d;
    },
  ],
  [
    "a type outside movie/scene/all",
    (d) => {
      d.type.value = "film";
      return d;
    },
  ],
  [
    "a performer mode outside all/any",
    (d) => {
      d.performers.mode = "both";
      return d;
    },
  ],
  [
    "a sort key outside SORT_KEYS",
    (d) => {
      d.sort.key = "rating";
      return d;
    },
  ],
  [
    "a sort direction outside asc/desc/null",
    (d) => {
      d.sort.direction = "up";
      return d;
    },
  ],
  [
    "a date operation outside the five",
    (d) => {
      d.date.operation = "!=";
      return d;
    },
  ],
  [
    "a skipped reason outside not_a_filter/unclear",
    (d) => {
      d.skipped[0].reason = "other";
      return d;
    },
  ],
  [
    "an exclude list of 11 items",
    (d) => {
      d.exclude = Array.from({ length: 11 }, (_, i) => cited(`w${i}`));
      return d;
    },
  ],
  [
    "an include list of 11 terms",
    (d) => {
      d.include = Array.from({ length: 11 }, (_, i) => ({
        alternatives: [cited(`w${i}`)],
      }));
      return d;
    },
  ],
  [
    "a performer list of 11 names",
    (d) => {
      d.performers.names = Array.from({ length: 11 }, (_, i) => cited(`p${i}`));
      return d;
    },
  ],
  [
    "a skipped list of 11 items",
    (d) => {
      d.skipped = Array.from({ length: 11 }, (_, i) => ({
        text: `s${i}`,
        reason: "unclear",
      }));
      return d;
    },
  ],
  [
    "an alternatives list of 0",
    (d) => {
      d.include = [{ alternatives: [] }];
      return d;
    },
  ],
  [
    "an alternatives list of 11",
    (d) => {
      d.include = [
        { alternatives: Array.from({ length: 11 }, (_, i) => cited(`a${i}`)) },
      ];
      return d;
    },
  ],
  [
    "a 301-char source",
    (d) => {
      d.titleWords.source = "x".repeat(301);
      return d;
    },
  ],
  [
    "a 301-char skipped text",
    (d) => {
      d.skipped[0].text = "x".repeat(301);
      return d;
    },
  ],
  [
    "a 301-char performer name",
    (d) => {
      d.performers.names[0].value = "x".repeat(301);
      return d;
    },
  ],
  [
    "a non-integer year",
    (d) => {
      d.year.from = 2019.5;
      return d;
    },
  ],
  [
    "a year as a string",
    (d) => {
      d.year.to = "2019";
      return d;
    },
  ],
  [
    "a date as a number",
    (d) => {
      d.date.date = 20200101;
      return d;
    },
  ],
];

for (const [name, mutate] of rejected) {
  test(`parseProseDraft rejects ${name}`, () => {
    const result = parseProseDraft(mutate(clone(full())));
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(typeof result.reason, "string");
      assert.ok(result.reason.length > 0);
    }
  });
}

test("parseProseDraft rejects values that are not a draft object", () => {
  for (const input of [null, undefined, [], "draft", 42, true]) {
    assert.equal(parseProseDraft(input).ok, false, String(input));
  }
});

// --- PROSE_DRAFT_SCHEMA: OpenAI strict-mode shape ---

type SchemaNode = Record<string, unknown>;

const isNode = (v: unknown): v is SchemaNode =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const types = (node: SchemaNode): unknown[] =>
  Array.isArray(node.type) ? node.type : [node.type];

/** The object branch of a nullable `anyOf: [{type: "null"}, {...}]` node. */
function objectBranch(node: unknown): SchemaNode {
  assert.ok(isNode(node));
  if (types(node).includes("object")) return node;
  assert.ok(Array.isArray(node.anyOf), "expected an anyOf node");
  const branch = (node.anyOf as unknown[]).find(
    (b) => isNode(b) && types(b).includes("object"),
  );
  assert.ok(isNode(branch));
  return branch;
}

/** Every schema node under (and including) `node`, with its path. Walks
 * `properties` maps by value, so a property named like a keyword is never
 * read as one. */
function schemaNodes(node: unknown, path = "$"): [string, SchemaNode][] {
  if (Array.isArray(node)) {
    return node.flatMap((item, i) => schemaNodes(item, `${path}[${i}]`));
  }
  if (!isNode(node)) return [];
  const out: [string, SchemaNode][] = [[path, node]];
  for (const [key, value] of Object.entries(node)) {
    if (key === "properties" && isNode(value)) {
      for (const [prop, schema] of Object.entries(value)) {
        out.push(...schemaNodes(schema, `${path}.properties.${prop}`));
      }
    } else if (key === "items" || key === "anyOf") {
      out.push(...schemaNodes(value, `${path}.${key}`));
    }
  }
  return out;
}

test("PROSE_DRAFT_SCHEMA root is an object with exactly the draft's fields", () => {
  assert.equal(PROSE_DRAFT_SCHEMA.type, "object");
  const properties = PROSE_DRAFT_SCHEMA.properties;
  assert.ok(isNode(properties));
  assert.deepEqual(Object.keys(properties).sort(), Object.keys(full()).sort());
});

test("PROSE_DRAFT_SCHEMA: every object closes its keys and requires all of them", () => {
  const objects = schemaNodes(PROSE_DRAFT_SCHEMA).filter(
    ([, node]) => types(node).includes("object") || "properties" in node,
  );
  assert.ok(objects.length > 10, "expected the nested objects to be walked");
  for (const [path, node] of objects) {
    assert.ok(types(node).includes("object"), `${path} has properties`);
    assert.equal(node.additionalProperties, false, path);
    const properties = node.properties;
    assert.ok(isNode(properties), `${path}.properties`);
    assert.ok(Array.isArray(node.required), `${path}.required`);
    assert.deepEqual(
      [...(node.required as string[])].sort(),
      Object.keys(properties).sort(),
      path,
    );
  }
});

test("PROSE_DRAFT_SCHEMA holds no $ref or $defs anywhere", () => {
  const text = JSON.stringify(PROSE_DRAFT_SCHEMA);
  assert.ok(!text.includes('"$ref"'), "no $ref");
  assert.ok(!text.includes('"$defs"'), "no $defs");
  assert.ok(!text.includes('"definitions"'), "no definitions");
});

// Anthropic's structured outputs answer HTTP 400 for maxItems, minimum and
// maximum, so the schema leaves those limits to parseProseDraft (pinned above)
// and the mapper. minItems 1 on alternatives is accepted and stays.
test("PROSE_DRAFT_SCHEMA uses no keyword that Anthropic rejects", () => {
  const nodes = schemaNodes(PROSE_DRAFT_SCHEMA);
  for (const [path, node] of nodes) {
    for (const key of [
      "maxItems",
      "minimum",
      "maximum",
      "minLength",
      "maxLength",
    ])
      assert.ok(!(key in node), `${path}.${key}`);
    if ("minItems" in node) assert.ok(node.minItems === 1, path);
  }
  const root = PROSE_DRAFT_SCHEMA.properties as Record<string, SchemaNode>;
  const term = objectBranch(root.include?.items);
  const alternatives = (term.properties as Record<string, SchemaNode>)
    .alternatives;
  assert.ok(alternatives);
  assert.equal(alternatives.minItems, 1);
});

test("PROSE_DRAFT_SCHEMA enums match the draft vocabulary", () => {
  const root = PROSE_DRAFT_SCHEMA.properties as Record<string, SchemaNode>;
  const prop = (node: SchemaNode, key: string): SchemaNode => {
    const value = (node.properties as Record<string, unknown>)[key];
    assert.ok(isNode(value), key);
    return value;
  };
  const enumOf = (node: SchemaNode): unknown[] => {
    if (Array.isArray(node.enum)) return node.enum;
    const branch = (node.anyOf as unknown[] | undefined)?.find(
      (b) => isNode(b) && Array.isArray(b.enum),
    );
    assert.ok(isNode(branch), "expected an enum");
    return branch.enum as unknown[];
  };
  const sort = objectBranch(root.sort);
  assert.deepEqual(
    [...enumOf(prop(sort, "key"))].sort(),
    [...SORT_KEYS].sort(),
  );
  assert.deepEqual([...enumOf(prop(sort, "direction"))].sort(), [
    "asc",
    "desc",
  ]);
  assert.deepEqual([...enumOf(prop(objectBranch(root.type), "value"))].sort(), [
    "all",
    "movie",
    "scene",
  ]);
  assert.deepEqual(
    [...enumOf(prop(objectBranch(root.performers), "mode"))].sort(),
    ["all", "any"],
  );
  assert.deepEqual(
    [...enumOf(prop(objectBranch(root.date), "operation"))].sort(),
    ["<", "<=", "=", ">", ">="].sort(),
  );
  const skippedItem = objectBranch(root.skipped?.items);
  assert.deepEqual([...enumOf(prop(skippedItem, "reason"))].sort(), [
    "not_a_filter",
    "unclear",
  ]);
  const year = objectBranch(root.year);
  // The year range is the mapper's job (CATALOG_YEAR_MIN/MAX): Anthropic
  // rejects minimum/maximum in the schema.
  for (const bound of ["from", "to"])
    assert.equal(prop(year, bound).type, "integer", bound);
  assert.equal(
    prop(objectBranch(root.date), "date").pattern,
    "^\\d{4}-\\d{2}-\\d{2}$",
  );
});

test("PROSE_DRAFT_SCHEMA optional values are nullable, lists and groups are not", () => {
  const root = PROSE_DRAFT_SCHEMA.properties as Record<string, SchemaNode>;
  const nullable = (node: SchemaNode | undefined) =>
    Array.isArray(node?.anyOf) &&
    (node.anyOf as unknown[]).some((b) => isNode(b) && b.type === "null");
  for (const key of [
    "type",
    "titleWords",
    "followedPerformers",
    "year",
    "date",
    "sort",
  ]) {
    assert.ok(nullable(root[key]), `${key} is nullable`);
  }
  for (const key of [
    "include",
    "exclude",
    "performers",
    "studios",
    "skipped",
  ]) {
    assert.ok(!nullable(root[key]), `${key} is required, never null`);
  }
});

// --- shared constants: the wire limits and the refusal message ---

test("PROSE_TEXT_MAX, PROSE_LIST_CAP and PROSE_REPLY_NOT_JSON hold their exact values", () => {
  assert.equal(PROSE_TEXT_MAX, 300);
  assert.equal(PROSE_LIST_CAP, 10);
  assert.equal(PROSE_REPLY_NOT_JSON, "The chat model's reply is not JSON.");
});

// --- proseSystemMessage: the fixed instruction text ---

test("proseSystemMessage is the fixed instruction text ending with today's date", () => {
  const lines = [
    "You turn a request for adult movies and scenes into browse filters. Answer only with JSON that matches the given schema.",
    "",
    "Rules:",
    "- Extract only what the request asks for. Never add a filter that the request does not ask for.",
    '- Every value has a "source": copy the exact words of the request that the value comes from, character for character. Do not translate, correct or reword the source.',
    '- When you normalize a value, the source still holds the words of the request. For example, a year range from "the 2010s" has the source "the 2010s".',
    "- Use null for a field that the request does not mention, and an empty list for a list that the request does not mention.",
    "",
    "Fields:",
    '- type: "movie" when the request asks only for movies, "scene" when it asks only for scenes, "all" when it asks for both movies and scenes. null when it names neither.',
    '- titleWords: words that the request wants to find in titles, for example the words after "titled" or "called".',
    '- include: short tag words that every result must have, such as looks, acts, settings or themes (for example "blonde", "lesbian", "outdoors"). Each item is one term, and every term must match. When the request joins words with "or", put them into one term as its alternatives.',
    '- Write each include and exclude value the way an adult catalog names its tags, not in the words of the request: a short, usual tag form (for example "old men" is "older man", "assfucked" is "anal", "young guy" is "twink"). When one concept has several usual tag names, give up to 3 of them as alternatives of one term. The source still copies the words of the request.',
    '- exclude: content words that no result may have, for example the words after "without", "no" or "not".',
    '- performers.names: performer names. performers.mode: "all" when the names are joined with "and" (every result has all of them), "any" when they are joined with "or" (a result has at least one).',
    "- studios.names: studio, site or network names. studios.withChildren: set when the request asks to include the child studios or sub-sites of the named studios.",
    '- followedPerformers: set when the request asks for performers that the member follows, for example "my performers" or "performers I follow".',
    '- year: one release year or a range of release years. One year has from equal to to. A decade is a range: "the 2010s" is 2010 to 2019, "the 90s" is 1990 to 1999.',
    '- date: a release date limit with an operation (<, <=, =, >=, >) and a date in YYYY-MM-DD form. Use it for a limit that is not a whole year or range of years, for example "before March 2020" is < 2020-03-01, "before 2015" is < 2015-01-01, "after 2018" is > 2018-12-31, "since 2020" is >= 2020-01-01.',
    "- A whole year or a range of whole years always goes into year, never into date.",
    "- sort: the order of the results. Set direction only when the request gives one, else null. The keys:",
    '  - recency: release date. Newest first is desc, oldest first is asc. "recent", "latest", "new" and "newest first" mean recency desc.',
    "  - date: the same release date order as recency. Use recency.",
    "  - duration: running time. Longest first is desc, shortest first is asc.",
    "  - title: alphabetical order of titles. A to Z is asc, Z to A is desc.",
    "  - trending: what is trending now.",
    "  - popularity: most popular first.",
    "  - created: recently added to the catalog.",
    "  - updated: recently updated in the catalog.",
    "  - relevance: best match. Its direction is always null.",
    '- skipped: each part of the request that you cannot put into a field. Copy its exact words into text. Use the reason "not_a_filter" for things that browse cannot filter, such as ratings, a length limit ("over 30 minutes"), video quality or price. Use "unclear" when you cannot tell what the words mean.',
    "",
    'Resolve relative dates and years ("this year", "last year", "last month", "the past 30 days") with today\'s date.',
    "Today's date is 2026-12-15.",
  ];
  assert.equal(proseSystemMessage("2026-12-15"), lines.join("\n"));
});

// --- exact rejection reasons: every shape error names its path and problem ---

// The route logs these reasons and the eval reads them, so a reason that
// loses its path or its problem hides where a reply broke the contract.
const longKey = "k".repeat(41);

const reasonCases: [string, (d: Record<string, any>) => unknown, string][] = [
  ["a root that is not an object", () => 42, "draft: expected an object"],
  [
    "a missing root key",
    (d) => {
      delete d.skipped;
      return d;
    },
    `draft: missing key "skipped"`,
  ],
  [
    "an unexpected root key",
    (d) => ({ ...d, extra: true }),
    `draft: unexpected key "extra"`,
  ],
  [
    "an unexpected root key longer than 40 characters",
    (d) => ({ ...d, [longKey]: 1 }),
    `draft: unexpected key "${"k".repeat(40)}"`,
  ],
  [
    "a type that is not a cited value",
    (d) => {
      d.type = 5;
      return d;
    },
    "type: expected an object",
  ],
  [
    "a type value outside movie/scene/all",
    (d) => {
      d.type.value = "film";
      return d;
    },
    "type.value: expected one of movie, scene, all",
  ],
  [
    "a titleWords that is not a cited value",
    (d) => {
      d.titleWords = 5;
      return d;
    },
    "titleWords: expected an object",
  ],
  [
    "a cited value without a source",
    (d) => {
      d.titleWords = { value: "x" };
      return d;
    },
    `titleWords: missing key "source"`,
  ],
  [
    "a cited value that is not a string",
    (d) => {
      d.titleWords.value = 5;
      return d;
    },
    "titleWords.value: expected a string",
  ],
  [
    "a cited source that is not a string",
    (d) => {
      d.titleWords.source = 5;
      return d;
    },
    "titleWords.source: expected a string",
  ],
  [
    "a cited value over 300 characters",
    (d) => {
      d.titleWords.value = "x".repeat(301);
      return d;
    },
    "titleWords.value: longer than 300 characters",
  ],
  [
    "an include that is not a list",
    (d) => {
      d.include = 5;
      return d;
    },
    "include: expected a list",
  ],
  [
    "an include item that is not a term",
    (d) => {
      d.include = [5];
      return d;
    },
    "include[0]: expected an object",
  ],
  [
    "an include term without alternatives",
    (d) => {
      d.include = [{ alternatives: [] }];
      return d;
    },
    "include[0].alternatives: expected 1 to 10 items",
  ],
  [
    "an exclude that is not a list",
    (d) => {
      d.exclude = {};
      return d;
    },
    "exclude: expected a list",
  ],
  [
    "an exclude item that is not a cited value",
    (d) => {
      d.exclude = [5];
      return d;
    },
    "exclude[0]: expected an object",
  ],
  [
    "an exclude list over the cap",
    (d) => {
      d.exclude = Array.from({ length: 11 }, (_, i) => cited(`w${i}`));
      return d;
    },
    "exclude: expected 0 to 10 items",
  ],
  [
    "performers that is not an object",
    (d) => {
      d.performers = 5;
      return d;
    },
    "performers: expected an object",
  ],
  [
    "performers missing its names",
    (d) => {
      delete d.performers.names;
      return d;
    },
    `performers: missing key "names"`,
  ],
  [
    "a performer mode outside all/any",
    (d) => {
      d.performers.mode = "both";
      return d;
    },
    "performers.mode: expected one of all, any",
  ],
  [
    "a performer name that is not a cited value",
    (d) => {
      d.performers.names = [5];
      return d;
    },
    "performers.names[0]: expected an object",
  ],
  [
    "studios that is not an object",
    (d) => {
      d.studios = 5;
      return d;
    },
    "studios: expected an object",
  ],
  [
    "a studio name that is not a cited value",
    (d) => {
      d.studios.names = [5];
      return d;
    },
    "studios.names[0]: expected an object",
  ],
  [
    "a withChildren that is not an object",
    (d) => {
      d.studios.withChildren = 5;
      return d;
    },
    "studios.withChildren: expected an object",
  ],
  [
    "a withChildren source that is not a string",
    (d) => {
      d.studios.withChildren = { source: 5 };
      return d;
    },
    "studios.withChildren.source: expected a string",
  ],
  [
    "a followedPerformers that is not an object",
    (d) => {
      d.followedPerformers = 5;
      return d;
    },
    "followedPerformers: expected an object",
  ],
  [
    "a followedPerformers source that is not a string",
    (d) => {
      d.followedPerformers = { source: 5 };
      return d;
    },
    "followedPerformers.source: expected a string",
  ],
  [
    "a year that is not an object",
    (d) => {
      d.year = 5;
      return d;
    },
    "year: expected an object",
  ],
  [
    "a year bound that is not an integer",
    (d) => {
      d.year.from = 2019.5;
      return d;
    },
    "year.from: expected an integer",
  ],
  [
    "a year bound that is a string",
    (d) => {
      d.year.to = "2019";
      return d;
    },
    "year.to: expected an integer",
  ],
  [
    "a year source that is not a string",
    (d) => {
      d.year.source = 5;
      return d;
    },
    "year.source: expected a string",
  ],
  [
    "a date that is not an object",
    (d) => {
      d.date = 5;
      return d;
    },
    "date: expected an object",
  ],
  [
    "a date operation outside the five",
    (d) => {
      d.date.operation = "!=";
      return d;
    },
    "date.operation: expected one of <, <=, =, >=, >",
  ],
  [
    "a date that is not a string",
    (d) => {
      d.date.date = 20200101;
      return d;
    },
    "date.date: expected a string",
  ],
  [
    "a date source that is not a string",
    (d) => {
      d.date.source = 5;
      return d;
    },
    "date.source: expected a string",
  ],
  [
    "a sort that is not an object",
    (d) => {
      d.sort = 5;
      return d;
    },
    "sort: expected an object",
  ],
  [
    "a sort key outside SORT_KEYS",
    (d) => {
      d.sort.key = "rating";
      return d;
    },
    "sort.key: expected one of relevance, recency, duration, title, date, trending, popularity, created, updated",
  ],
  [
    "a sort direction outside asc/desc",
    (d) => {
      d.sort.direction = "up";
      return d;
    },
    "sort.direction: expected one of asc, desc",
  ],
  [
    "a sort source that is not a string",
    (d) => {
      d.sort.source = 5;
      return d;
    },
    "sort.source: expected a string",
  ],
  [
    "a skipped that is not a list",
    (d) => {
      d.skipped = 5;
      return d;
    },
    "skipped: expected a list",
  ],
  [
    "a skipped item that is not an object",
    (d) => {
      d.skipped = [5];
      return d;
    },
    "skipped[0]: expected an object",
  ],
  [
    "a skipped text that is not a string",
    (d) => {
      d.skipped[0].text = 5;
      return d;
    },
    "skipped[0].text: expected a string",
  ],
  [
    "a skipped text over 300 characters",
    (d) => {
      d.skipped[0].text = "x".repeat(301);
      return d;
    },
    "skipped[0].text: longer than 300 characters",
  ],
  [
    "a skipped reason outside not_a_filter/unclear",
    (d) => {
      d.skipped[0].reason = "other";
      return d;
    },
    "skipped[0].reason: expected one of not_a_filter, unclear",
  ],
];

for (const [name, mutate, reason] of reasonCases) {
  test(`parseProseDraft rejects ${name} with its exact reason`, () => {
    const result = parseProseDraft(mutate(clone(full())));
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.reason, reason);
  });
}

test("parseProseDraft rethrows an error that is not a shape error", () => {
  const d = clone(full());
  Object.defineProperty(d, "performers", {
    enumerable: true,
    get() {
      throw new TypeError("boom");
    },
  });
  assert.throws(() => parseProseDraft(d), TypeError);
});

// parseProseDraft is the untrusted-reply boundary: for any JSON value it
// answers with a draft that holds exactly the draft keys, or with a
// non-empty reason, and it never throws.
test("parseProseDraft answers any JSON value without throwing", () => {
  fc.assert(
    fc.property(fc.jsonValue(), (value) => {
      const result = parseProseDraft(value);
      if (result.ok)
        assert.deepEqual(
          Object.keys(result.draft).sort(),
          Object.keys(full()).sort(),
        );
      else {
        assert.equal(typeof result.reason, "string");
        assert.ok(result.reason.length > 0);
      }
    }),
  );
});

// --- PROSE_DRAFT_SCHEMA: the exact wire shape ---

const nullableOf = (schema: SchemaNode): SchemaNode => ({
  anyOf: [{ type: "null" }, schema],
});

const citedObject = (): SchemaNode => ({
  type: "object",
  properties: { value: { type: "string" }, source: { type: "string" } },
  required: ["value", "source"],
  additionalProperties: false,
});

const sourceObject = (): SchemaNode => ({
  type: "object",
  properties: { source: { type: "string" } },
  required: ["source"],
  additionalProperties: false,
});

test("PROSE_DRAFT_SCHEMA is exactly the strict draft shape sent to providers", () => {
  assert.deepEqual(PROSE_DRAFT_SCHEMA, {
    type: "object",
    properties: {
      type: nullableOf({
        type: "object",
        properties: {
          value: { type: "string", enum: ["movie", "scene", "all"] },
          source: { type: "string" },
        },
        required: ["value", "source"],
        additionalProperties: false,
      }),
      titleWords: nullableOf(citedObject()),
      include: {
        type: "array",
        items: {
          type: "object",
          properties: {
            alternatives: {
              type: "array",
              items: citedObject(),
              minItems: 1,
            },
          },
          required: ["alternatives"],
          additionalProperties: false,
        },
      },
      exclude: { type: "array", items: citedObject() },
      performers: {
        type: "object",
        properties: {
          mode: { type: "string", enum: ["all", "any"] },
          names: { type: "array", items: citedObject() },
        },
        required: ["mode", "names"],
        additionalProperties: false,
      },
      studios: {
        type: "object",
        properties: {
          names: { type: "array", items: citedObject() },
          withChildren: nullableOf(sourceObject()),
        },
        required: ["names", "withChildren"],
        additionalProperties: false,
      },
      followedPerformers: nullableOf(sourceObject()),
      year: nullableOf({
        type: "object",
        properties: {
          from: { type: "integer" },
          to: { type: "integer" },
          source: { type: "string" },
        },
        required: ["from", "to", "source"],
        additionalProperties: false,
      }),
      date: nullableOf({
        type: "object",
        properties: {
          operation: {
            type: "string",
            enum: ["<", "<=", "=", ">=", ">"],
          },
          date: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
          source: { type: "string" },
        },
        required: ["operation", "date", "source"],
        additionalProperties: false,
      }),
      sort: nullableOf({
        type: "object",
        properties: {
          key: { type: "string", enum: [...SORT_KEYS] },
          direction: nullableOf({
            type: "string",
            enum: ["asc", "desc"],
          }),
          source: { type: "string" },
        },
        required: ["key", "direction", "source"],
        additionalProperties: false,
      }),
      skipped: {
        type: "array",
        items: {
          type: "object",
          properties: {
            text: { type: "string" },
            reason: {
              type: "string",
              enum: ["not_a_filter", "unclear"],
            },
          },
          required: ["text", "reason"],
          additionalProperties: false,
        },
      },
    },
    required: [
      "type",
      "titleWords",
      "include",
      "exclude",
      "performers",
      "studios",
      "followedPerformers",
      "year",
      "date",
      "sort",
      "skipped",
    ],
    additionalProperties: false,
  });
});
