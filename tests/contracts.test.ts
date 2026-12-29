// Shared contracts helpers: tag label tokens, the performer-page count
// merge, tag-chip browse jumps, the UUID gate on browseable selections, the
// shared deliverability reason, and the two model-name allowlists. Both the
// client and the server call these, so exact outputs are pinned here — sort
// order, merge pairing, and every refusal.

import assert from "node:assert/strict";
import { test } from "node:test";
import * as fc from "fast-check";
import "./setup.ts";
import type { CatalogReference } from "../src/lib/contracts.ts";
import {
  ARTWORK_WIDTHS,
  UNDELIVERABLE_REASON,
  artSrcSet,
  catalogImageUrl,
  facetTokens,
  imgSrc,
  isBrowseableTagSelection,
  isOllamaModel,
  isProseChatModel,
  mergeTagCounts,
  performerTagJump,
  referrerIsSameOrigin,
  navigationBackEvidence,
  backControlVisible,
} from "../src/lib/contracts.ts";
import { api } from "../src/lib/api.ts";

const PAGE_TPDB: CatalogReference = {
  provider: "tpdb",
  kind: "performer",
  id: "11111111-1111-4111-8111-111111111111",
};
const PAGE_STASHDB: CatalogReference = {
  provider: "stashdb",
  kind: "performer",
  id: "22222222-2222-4222-8222-222222222222",
};
const TAG_TPDB_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TAG_TPDB_ID_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const TAG_STASHDB_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

// --- facetTokens: local-filtration word tokens ---

test("facetTokens splits on separator runs and drops empties", () => {
  assert.deepEqual(facetTokens("Romance  Tag"), ["romance", "tag"]);
  assert.deepEqual(facetTokens("--a...b!!"), ["a", "b"]);
  // NFKD turns the accent into a separator, so the token is the folded stem.
  assert.deepEqual(facetTokens("Café"), ["cafe"]);
  assert.deepEqual(facetTokens("!!!"), []);
});

// --- mergeTagCounts: first-seen spelling, summed counts, provider ids ---

test("mergeTagCounts keeps a tpdb id that only the later side carries", () => {
  const merged = mergeTagCounts([
    [{ name: "Romance", count: 2, stashdb: TAG_STASHDB_ID }],
    [{ name: "romance", count: 1, tpdb: TAG_TPDB_ID }],
  ]);
  assert.deepEqual(merged, [
    {
      name: "Romance",
      count: 3,
      stashdb: TAG_STASHDB_ID,
      tpdb: TAG_TPDB_ID,
    },
  ]);
});

test("mergeTagCounts keeps the first-seen tpdb id when both sides carry one", () => {
  const merged = mergeTagCounts([
    [{ name: "Romance", count: 1, tpdb: TAG_TPDB_ID }],
    [{ name: "Romance", count: 1, tpdb: TAG_TPDB_ID_B }],
  ]);
  assert.deepEqual(merged, [{ name: "Romance", count: 2, tpdb: TAG_TPDB_ID }]);
});

test("mergeTagCounts breaks count ties by name ascending against insertion order", () => {
  const merged = mergeTagCounts([
    [
      { name: "Alpha", count: 2 },
      { name: "Zebra", count: 2 },
    ],
  ]);
  assert.deepEqual(merged, [
    { name: "Alpha", count: 2 },
    { name: "Zebra", count: 2 },
  ]);
});

// --- performerTagJump: no linked counterpart — the four chip shapes ---

test("performerTagJump rides the own side only when the tag carries that side's id", () => {
  assert.deepEqual(
    performerTagJump(PAGE_TPDB, undefined, {
      name: "Romance",
      tpdb: TAG_TPDB_ID,
    }),
    { param: "performerTpdb", provider: "tpdb", id: PAGE_TPDB.id },
  );
  assert.deepEqual(
    performerTagJump(PAGE_STASHDB, undefined, {
      name: "Romance",
      stashdb: TAG_STASHDB_ID,
    }),
    { param: "performerStashdb", provider: "stashdb", id: PAGE_STASHDB.id },
  );
});

test("performerTagJump falls back to the bare include when the own side has no id", () => {
  assert.deepEqual(
    performerTagJump(PAGE_TPDB, undefined, {
      name: "Romance",
      stashdb: TAG_STASHDB_ID,
    }),
    { param: "include", provider: "stashdb" },
  );
  assert.deepEqual(
    performerTagJump(PAGE_STASHDB, undefined, {
      name: "Romance",
      tpdb: TAG_TPDB_ID,
    }),
    { param: "include", provider: "tpdb" },
  );
});

test("performerTagJump ignores a linked record that is not an other-provider performer", () => {
  const tag = { name: "Romance", tpdb: TAG_TPDB_ID };
  // A movie link on the other provider is not a performer counterpart.
  assert.deepEqual(
    performerTagJump(
      PAGE_TPDB,
      { provider: "stashdb", kind: "movie", id: "m-1" },
      tag,
    ),
    { param: "performerTpdb", provider: "tpdb", id: PAGE_TPDB.id },
  );
  // A performer link on the same provider is not a counterpart either.
  assert.deepEqual(performerTagJump(PAGE_TPDB, PAGE_TPDB, tag), {
    param: "performerTpdb",
    provider: "tpdb",
    id: PAGE_TPDB.id,
  });
});

// --- isBrowseableTagSelection: every carried id must be a real UUID ---

test("isBrowseableTagSelection accepts UUID ids on either or both sides", () => {
  assert.equal(isBrowseableTagSelection({ name: "Romance" }), true);
  assert.equal(
    isBrowseableTagSelection({ name: "Romance", tpdb: TAG_TPDB_ID }),
    true,
  );
  assert.equal(
    isBrowseableTagSelection({ name: "Romance", stashdb: TAG_STASHDB_ID }),
    true,
  );
  assert.equal(
    isBrowseableTagSelection({
      name: "Romance",
      tpdb: TAG_TPDB_ID,
      stashdb: TAG_STASHDB_ID,
    }),
    true,
  );
});

test("isBrowseableTagSelection rejects numeric-string and non-UUID ids", () => {
  assert.equal(
    isBrowseableTagSelection({ name: "Romance", tpdb: "12345" }),
    false,
  );
  assert.equal(
    isBrowseableTagSelection({
      name: "Romance",
      tpdb: TAG_TPDB_ID,
      stashdb: "12345",
    }),
    false,
  );
});

test("isBrowseableTagSelection rejects ids with junk around a valid UUID", () => {
  assert.equal(
    isBrowseableTagSelection({ name: "Romance", tpdb: `q${TAG_TPDB_ID}` }),
    false,
  );
  assert.equal(
    isBrowseableTagSelection({ name: "Romance", tpdb: `${TAG_TPDB_ID}q` }),
    false,
  );
});

// --- UNDELIVERABLE_REASON: shared wire copy, named verbatim ---

test("UNDELIVERABLE_REASON names exactly the deliverable sources", () => {
  assert.equal(
    UNDELIVERABLE_REASON,
    "Whisparr can acquire TPDB movies and StashDB scenes only — it has no metadata source for this identity.",
  );
});

// --- isOllamaModel: request-URL-safe names, 1..128 chars ---

test("isOllamaModel allows request-safe names and rejects everything else", () => {
  assert.equal(isOllamaModel("llama3:8b"), true);
  assert.equal(isOllamaModel("a".repeat(128)), true);
  assert.equal(isOllamaModel("a".repeat(129)), false);
  assert.equal(isOllamaModel("bad name"), false);
  assert.equal(isOllamaModel(""), false);
  assert.equal(isOllamaModel(42), false);
  // A non-string with a length and a matching string form must not sneak
  // past the typeof gate: storage and the admin PATCH carry parsed JSON.
  assert.equal(isOllamaModel(["llama3:8b"]), false);
});

test("isOllamaModel agrees with its spec on any value", () => {
  const spec = (x: unknown): boolean =>
    typeof x === "string" &&
    x.length <= 128 &&
    /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(x);
  fc.assert(
    fc.property(fc.anything(), (x) => {
      assert.equal(isOllamaModel(x), spec(x));
    }),
  );
});

// --- isProseChatModel: JSON-body-safe names, 1..128 trimmed chars ---

test("isProseChatModel allows 1-128 trimmed printable names and rejects the rest", () => {
  assert.equal(isProseChatModel("a"), true);
  assert.equal(isProseChatModel("a".repeat(128)), true);
  assert.equal(isProseChatModel("a".repeat(129)), false);
  assert.equal(isProseChatModel(""), false);
  assert.equal(isProseChatModel(" x "), false);
  assert.equal(isProseChatModel("a\u0000b"), false);
  assert.equal(isProseChatModel(42), false);
});

test("isProseChatModel agrees with its spec on any value", () => {
  const spec = (x: unknown): boolean =>
    typeof x === "string" &&
    x.length >= 1 &&
    x.length <= 128 &&
    x === x.trim() &&
    !/[\u0000-\u001f\u007f]/.test(x);
  fc.assert(
    fc.property(fc.anything(), (x) => {
      assert.equal(isProseChatModel(x), spec(x));
    }),
  );
});

// --- imgSrc / artSrcSet: the artwork proxy decision ---

test("imgSrc keeps only true root-relative paths unwrapped", () => {
  assert.equal(imgSrc(undefined), undefined);
  assert.equal(imgSrc("/api/images/x.jpg"), "/api/images/x.jpg");
  // Only the first two characters say scheme-relative: a "//" or "/\" later
  // in the path stays a plain same-origin path. An unanchored root-relative
  // regex would classify these by the mid-path match and send them to the
  // proxy, which rejects same-origin paths and breaks the image.
  assert.equal(imgSrc("/api/images/a//b.jpg"), "/api/images/a//b.jpg");
  assert.equal(imgSrc("/api/images/a/\\b.jpg"), "/api/images/a/\\b.jpg");
  assert.equal(
    imgSrc("https://images.example/x.jpg"),
    catalogImageUrl("https://images.example/x.jpg"),
  );
  // A leading "//" or "/\" is a scheme-relative URL to a foreign host, not
  // a path: "https://app.example" prefix-matches
  // "https://app.example.evil.example" (CodeQL's
  // incomplete-url-substring-sanitization class). Such URLs take the proxy,
  // whose host check rejects them there, instead of reaching the DOM raw.
  assert.equal(
    imgSrc("//evil.example/x.jpg"),
    catalogImageUrl("//evil.example/x.jpg"),
  );
  assert.equal(
    imgSrc("/\\evil.example/x.jpg"),
    catalogImageUrl("/\\evil.example/x.jpg"),
  );
});

test("artSrcSet classifies exactly like imgSrc", () => {
  assert.equal(artSrcSet(undefined), undefined);
  assert.equal(artSrcSet("/api/images/x.jpg"), undefined);
  assert.equal(artSrcSet("/api/images/a//b.jpg"), undefined);
  assert.equal(
    artSrcSet("https://images.example/x.jpg"),
    ARTWORK_WIDTHS.map(
      (w) => `${catalogImageUrl("https://images.example/x.jpg", w)} ${w}w`,
    ).join(", "),
  );
  // A scheme-relative URL is foreign, so its srcset entries ride the proxy
  // exactly like imgSrc's src does (the proxy's host check rejects them
  // there). The old separate "starts with /" bail made src and srcset
  // disagree: a proxied src with no srcset.
  assert.equal(
    artSrcSet("//evil.example/x.jpg"),
    ARTWORK_WIDTHS.map(
      (w) => `${catalogImageUrl("//evil.example/x.jpg", w)} ${w}w`,
    ).join(", "),
  );
  assert.equal(
    artSrcSet("/\\evil.example/x.jpg"),
    ARTWORK_WIDTHS.map(
      (w) => `${catalogImageUrl("/\\evil.example/x.jpg", w)} ${w}w`,
    ).join(", "),
  );
});

test("imgSrc never returns a raw foreign URL (property)", () => {
  fc.assert(
    fc.property(fc.string({ maxLength: 160 }), (url) => {
      const out = imgSrc(url);
      if (out === undefined) {
        assert.equal(
          url,
          "",
          `only empty input maps to undefined: ${JSON.stringify(url)}`,
        );
        return;
      }
      if (url.startsWith("/") && !/^\/[/\\]/.test(url)) {
        assert.equal(
          out,
          url,
          `root-relative path must pass through: ${JSON.stringify(url)}`,
        );
      } else {
        assert.ok(
          out.startsWith("/api/catalog/image?url="),
          `foreign URL must take the proxy: ${JSON.stringify(url)} -> ${JSON.stringify(out)}`,
        );
      }
    }),
  );
});

// --- referrerIsSameOrigin: parsed-origin comparison ---

test("referrerIsSameOrigin accepts only same-origin referrers", () => {
  assert.equal(referrerIsSameOrigin("", "https://app.example"), false);
  assert.equal(
    referrerIsSameOrigin("https://app.example/browse", "https://app.example"),
    true,
  );
  // The lookalike host prefix-matches the origin string; the parsed-origin
  // comparison refuses it.
  assert.equal(
    referrerIsSameOrigin(
      "https://app.example.evil.example/",
      "https://app.example",
    ),
    false,
  );
  assert.equal(
    referrerIsSameOrigin("https://app.example:8443/", "https://app.example"),
    false,
  );
  assert.equal(
    referrerIsSameOrigin("http://app.example/", "https://app.example"),
    false,
  );
  assert.equal(referrerIsSameOrigin("not a url", "https://app.example"), false);
});

// --- api(): a body keeps the caller's headers beside the JSON default ---

// Stubbed global fetch: records the outgoing init, answers 200 with JSON so
// api() takes the success path (no 401 event, no window access).
function stubFetch(seen: RequestInit[]): typeof fetch {
  const original = globalThis.fetch;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    seen.push(init ?? {});
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return original;
}

test("api() sends caller headers beside content-type when a body is present", async () => {
  const seen: RequestInit[] = [];
  const original = stubFetch(seen);
  try {
    const out = await api("/echo", {
      method: "POST",
      body: JSON.stringify({ ok: true }),
      headers: { "if-match": "v7", authorization: "Bearer t" },
    });
    assert.deepEqual(out, { ok: true });
  } finally {
    globalThis.fetch = original;
  }
  const sent = new Request("https://velvarr.test/echo", seen[0]);
  assert.equal(sent.headers.get("if-match"), "v7");
  assert.equal(sent.headers.get("authorization"), "Bearer t");
  assert.equal(sent.headers.get("content-type"), "application/json");
});

test("api() leaves a bodyless init untouched", async () => {
  const seen: RequestInit[] = [];
  const original = stubFetch(seen);
  try {
    await api("/echo", { method: "GET", headers: { "x-probe": "1" } });
  } finally {
    globalThis.fetch = original;
  }
  const sent = new Request("https://velvarr.test/echo", seen[0]);
  assert.equal(sent.headers.get("x-probe"), "1");
  assert.equal(sent.headers.get("content-type"), null);
});

// --- backControlVisible: position evidence, fallback flag, load referrer ---

test("backControlVisible: Navigation API present decides by position, reload-safe", () => {
  // The fixed bug: deep link into the app, then open a performer in-app.
  // The entry before this one belongs to this document, so Back shows.
  assert.equal(
    backControlVisible(
      { available: true, previousSameDocument: true },
      false,
      "",
      "https://app.example",
    ),
    true,
  );
  // Position beats the flag: back() from the initial deep-linked entry
  // would leave the app, so no control — the flag says true but cannot
  // know the position, and the API answered.
  assert.equal(
    backControlVisible(
      { available: true, previousSameDocument: false },
      true,
      "",
      "https://app.example",
    ),
    false,
  );
});

test("backControlVisible: with the API present, the plain-load referrer branch still applies", () => {
  // First entry of the document, loaded through a full-page navigation
  // from the app itself (load-time referrer): back() returns to the app.
  assert.equal(
    backControlVisible(
      { available: true, previousSameDocument: false },
      false,
      "https://app.example/?view=titles",
      "https://app.example",
    ),
    true,
  );
  // Deep link: first entry, empty referrer — no control, flag or not.
  assert.equal(
    backControlVisible(
      { available: true, previousSameDocument: false },
      true,
      "",
      "https://app.example",
    ),
    false,
  );
  // A foreign load-time referrer cannot unsay an in-app push whose
  // previous entry is in this document (precedence, other direction).
  assert.equal(
    backControlVisible(
      { available: true, previousSameDocument: true },
      false,
      "https://other.example/",
      "https://app.example",
    ),
    true,
  );
});

test("backControlVisible: without the Navigation API, the flag is the fallback with its limits", () => {
  // An in-app push offers Back even with an empty referrer.
  assert.equal(
    backControlVisible({ available: false }, true, "", "https://app.example"),
    true,
  );
  // No in-app push and a foreign referrer: Back would leave the app.
  assert.equal(
    backControlVisible(
      { available: false },
      false,
      "https://other.example/",
      "https://app.example",
    ),
    false,
  );
  // No in-app push, plain load from this app: Back stays in it.
  assert.equal(
    backControlVisible(
      { available: false },
      false,
      "https://app.example/?view=titles",
      "https://app.example",
    ),
    true,
  );
});

test("navigationBackEvidence answers unavailable without a window (SSR guard)", () => {
  assert.equal(navigationBackEvidence().available, false);
});
