// Property tests for the Prowlarr trust boundary: a raw search row is
// arbitrary upstream JSON, and the only shapes that may leave prowlarr.ts
// are the ReleaseView (never the API key, an apikey query, a download or
// magnet URL, a guid, a hash, or an indexer id) and a validated query
// string. Records enter only through the module's public functions.
import assert from "node:assert/strict";
import * as fc from "fast-check";
import { test } from "node:test";
import "./setup.ts";
import {
  dedupeReleases,
  normalizeRelease,
  releaseView,
  validQuery,
  type ProwlarrRelease,
} from "../src/server/prowlarr.ts";
import { REDACTED, secretSpans } from "../src/lib/redact.ts";

const API_KEY = "prowlarr-key-0123456789abcdef0123456789abcdef";

/** The key with every byte percent-encoded: no raw substring survives.
 * encodeURIComponent cannot build this shape — it leaves letters, digits
 * and hyphens alone, and the key is only those. */
const pct = (s: string): string =>
  [...s]
    .map((c) => `%${c.charCodeAt(0).toString(16).padStart(2, "0")}`)
    .join("");

const RELEASE_VIEW_KEYS = [
  "key",
  "title",
  "indexer",
  "size",
  "seeders",
  "leechers",
  "publishDate",
  "infoUrl",
].sort();

// Values a hostile row may carry in any field: benign junk, and strings
// that carry the API key or an apikey query in every shape an echoing
// indexer puts on the wire — raw, on a plain link, percent-encoded, doubly
// encoded, and hidden behind a malformed escape.
const LEAKY = [
  API_KEY,
  `https://prowlarr.example.test/api/v1/search?apikey=${API_KEY}`,
  `https://prowlarr.example.test/download/${API_KEY}`,
  `http://prowlarr.example.test/t?x=1&apikey=${API_KEY}`,
  `https://prowlarr.example.test/t?apikey%3D${pct(API_KEY)}`,
  `https://prowlarr.example.test/t?%61pikey%3D${pct(API_KEY)}`,
  `https://prowlarr.example.test/t?%2561pikey%3D${pct(pct(API_KEY))}`,
  `https://prowlarr.example.test/t?x=%FF&%61pikey%3D${pct(API_KEY)}`,
  `magnet:?xt=urn:btih:${"a1".repeat(20)}&dn=${API_KEY}`,
  "apikey=",
  "not-a-url",
  "",
  0,
  -3,
  null,
];
const leakyValue = fc.oneof(
  fc.string({ maxLength: 40 }),
  fc.integer(),
  fc.constant(null),
  fc.constantFrom(...LEAKY),
);
// Strings with no key material: they must still cross verbatim.
const benign = fc
  .string({ maxLength: 60 })
  .filter((s) => !s.toLowerCase().includes("apikey=") && !s.includes(API_KEY));
// The key percent-encoded in 6-char fragments: no contiguous run of it
// survives in the raw field, so only a decode-aware scrub can see it
// (send-back finding on VELV-406).
const encodedFragments = (API_KEY.match(/.{1,6}/g) ?? []).map(pct).join("");
// Raw run and encoded remainder at once: redacting the raw run alone
// leaves the encoded part, and one decode reassembles the key (send-back
// round 2 on VELV-406).
const mixedKey = `${API_KEY.slice(0, 10)}${pct(API_KEY.slice(10))}`;
// The key spliced into any string — raw, as an apikey query, or encoded in
// fragments — at an arbitrary offset: the shapes an echoing indexer would
// put in a display field (VELV-406: the old generator filtered these out,
// so the no-key assertions never bit).
const keyCarrying = fc
  .tuple(fc.string({ maxLength: 40 }), fc.nat(48), fc.nat(4))
  .map(([carrier, at, shape]) => {
    const needle = [
      API_KEY,
      `apikey=${API_KEY}`,
      `x?apikey=${API_KEY}`,
      encodedFragments,
      mixedKey,
    ][shape]!;
    const i = at % (carrier.length + 1);
    return carrier.slice(0, i) + needle + carrier.slice(i);
  });
// title and indexer accept benign and key-carrying strings alike.
const passthrough = fc.oneof(benign, keyCarrying);

/** Lenient percent-decode for the oracle's walk: runs of %XX escapes decode
 * on their own (invalid UTF-8 byte-by-byte), so one malformed escape cannot
 * stop the walk and hide a deeper layer. */
function decodeLenient(text: string): string {
  let out = "";
  let copied = 0;
  for (const m of text.matchAll(/(?:%[0-9a-f]{2})+/gi)) {
    const start = m.index!;
    const run = m[0];
    out += text.slice(copied, start);
    try {
      out += decodeURIComponent(run);
    } catch {
      for (let i = 0; i < run.length; i += 3) {
        out += String.fromCharCode(parseInt(run.slice(i + 1, i + 3), 16));
      }
    }
    copied = start + run.length;
  }
  return out + text.slice(copied);
}

/** Every percent-decoding layer of a string, walked leniently: the string
 * itself, then each decode until one decodes to itself. */
function decodedForms(text: string): string[] {
  const forms = [text];
  for (;;) {
    const next = decodeLenient(forms.at(-1)!);
    if (next === forms.at(-1)) return forms;
    forms.push(next);
  }
}

test("property: normalizeRelease puts only the scrubbed view on the wire, whatever the row carries", () => {
  // Oracle: for any raw row the view either does not exist (the row is
  // unidentifiable or ungrabbable) or carries exactly the ReleaseView
  // fields, leaks neither the API key nor an apikey query, and keys the
  // release by a 32-hex digest derived from indexer id and guid.
  fc.assert(
    fc.property(
      // The row must mostly survive normalization, or no assertion here
      // ever runs (VELV-406: with a hostile protocol field every row came
      // back null and the whole property was vacuous). Identity, protocol
      // and one grab URL lean valid; hostile junk still lands in the rest.
      fc.record({
        guid: fc.oneof(fc.string({ minLength: 1, maxLength: 80 }), leakyValue),
        title: passthrough,
        indexer: passthrough,
        indexerId: fc.oneof(fc.integer({ min: 1, max: 1000 }), leakyValue),
        size: leakyValue,
        seeders: leakyValue,
        leechers: leakyValue,
        publishDate: leakyValue,
        infoUrl: leakyValue,
        downloadUrl: fc.oneof(
          fc.constant("https://prowlarr.example.test/dl/clean-download"),
          leakyValue,
        ),
        magnetUrl: leakyValue,
        infoHash: leakyValue,
        protocol: fc.constantFrom("torrent", "usenet", "bogus"),
        junkA: leakyValue,
        junkB: leakyValue,
      }),
      (row) => {
        const release = normalizeRelease(row, API_KEY);
        if (release === null) return;
        const view = releaseView(release);
        assert.deepEqual(Object.keys(view).sort(), RELEASE_VIEW_KEYS);
        // No decode layer of any view field carries the key whole or in a
        // piece of 8+ characters — raw, percent-encoded, or hidden behind a
        // malformed escape (VELV-406 and its send-backs). The oracle walks
        // the layers itself; it does not reuse the scrub helper.
        for (const [field, value] of Object.entries(view)) {
          if (typeof value !== "string") continue;
          for (const form of decodedForms(value)) {
            assert.equal(
              secretSpans(form, API_KEY).length,
              0,
              `view.${field} carries key material: ${form}`,
            );
          }
        }
        for (const [field, value] of Object.entries(view)) {
          if (field === "title" || field === "indexer") continue;
          if (typeof value !== "string") continue;
          assert.equal(
            value.toLowerCase().includes("apikey="),
            false,
            `view.${field} carries an apikey query`,
          );
        }
        // An info link may not carry an apikey query behind any
        // percent-encoding layer: the link is refused (null) rather than
        // rewritten.
        if (view.infoUrl !== null) {
          for (const form of decodedForms(view.infoUrl)) {
            assert.equal(
              form.toLowerCase().includes("apikey="),
              false,
              "view.infoUrl carries an apikey query behind percent-encoding",
            );
          }
        }
        assert.match(view.key, /^[0-9a-f]{32}$/);
      },
    ),
    { seed: 42, numRuns: 200 },
  );
});

test("normalizeRelease scrubs the key from title, indexer and a percent-encoded infoUrl", () => {
  // Regression (VELV-406, validated in VELV-452): an upstream row that
  // echoes the stored key in its display fields — raw in title and indexer,
  // percent-encoded ("%61pikey%3D…") in the info link — must reach neither
  // the cache nor the wire in any encoding of the key.
  const encodedKey = pct(API_KEY);
  const release = normalizeRelease(
    {
      guid: "guid-scrub-regression",
      title: `Example release x?apikey=${API_KEY}`,
      indexer: API_KEY,
      indexerId: 7,
      size: 1024,
      seeders: 3,
      leechers: 1,
      publishDate: "2026-12-01T10:00:00.000Z",
      infoUrl: `https://h.example.test/t?%61pikey%3D${encodedKey}`,
      downloadUrl: "https://h.example.test/dl/1",
      protocol: "torrent",
    },
    API_KEY,
  );
  assert.ok(release, "a grabbable row still normalizes");
  assert.equal(release.title, `Example release x?apikey=${REDACTED}`);
  assert.equal(release.indexer, REDACTED);
  assert.equal(
    release.infoUrl,
    null,
    "an info link that hides the key behind percent-encoding is refused",
  );
  const view = releaseView(release);
  for (const [field, value] of Object.entries(view)) {
    if (typeof value !== "string") continue;
    assert.equal(
      value.includes(API_KEY),
      false,
      `view.${field} carries the raw key`,
    );
    assert.equal(
      value.includes(encodedKey),
      false,
      `view.${field} carries the percent-encoded key`,
    );
    for (const form of decodedForms(value)) {
      assert.equal(
        form.includes(API_KEY),
        false,
        `view.${field} carries the key after decoding`,
      );
    }
  }
});

test("a malformed escape cannot stop the infoUrl key walk", () => {
  // Send-back regression on VELV-406: decodeURIComponent throws on one
  // malformed or non-UTF-8 escape, and a layer walk that stops there lets
  // "x=%FF&%61pikey%3D<encoded key>" through — its deeper layer decodes to
  // apikey=<key>. The scan must decode leniently and refuse the link; the
  // same junk without key material must still serve verbatim.
  const encodedKey = pct(API_KEY);
  const hostile = [
    `https://h.example.test/t?x=%FF&%61pikey%3D${encodedKey}`,
    `https://h.example.test/t?%zz&%61pikey%3D${encodedKey}`,
    `https://h.example.test/t?x=%FF&%2561pikey%253D${pct(encodedKey)}`,
  ];
  for (const infoUrl of hostile) {
    const release = normalizeRelease(
      {
        guid: "guid-walk-regression",
        title: "Walk regression",
        indexerId: 7,
        protocol: "torrent",
        downloadUrl: "https://h.example.test/dl/1",
        infoUrl,
      },
      API_KEY,
    );
    assert.ok(release, "the row itself still normalizes");
    assert.equal(
      release!.infoUrl,
      null,
      `the key behind a malformed escape must not cross: ${infoUrl}`,
    );
  }
  const benign = normalizeRelease(
    {
      guid: "guid-walk-benign",
      title: "Walk benign",
      indexerId: 7,
      protocol: "torrent",
      downloadUrl: "https://h.example.test/dl/2",
      infoUrl: "https://h.example.test/t?x=%FF&y=%zz&z=100%25",
    },
    API_KEY,
  );
  assert.equal(
    benign?.infoUrl,
    "https://h.example.test/t?x=%FF&y=%zz&z=100%25",
    "the guard scans for the key; it does not refuse every odd link",
  );
});

test("a display field carrying the key in encoded fragments is scrubbed", () => {
  // Send-back finding (diff-security-review on VELV-406, MEDIUM 0.85):
  // redactSecret matches contiguous runs only, so a title or indexer
  // carrying the key percent-encoded in short fragments kept the encoded
  // key in the cache, the view and the stored rows. The scrub now walks
  // the same decode layers the infoUrl guard walks. A benign field with
  // escapes but no key must still cross byte-for-byte.
  const encoded = (API_KEY.match(/.{1,6}/g) ?? []).map(pct).join("");
  const release = normalizeRelease(
    {
      guid: "guid-fragment-regression",
      title: `Great.Release.${encoded} [2026]`,
      indexer: `Indexer ${encoded}`,
      indexerId: 7,
      protocol: "torrent",
      downloadUrl: "https://h.example.test/dl/3",
    },
    API_KEY,
  );
  assert.ok(release, "the row itself still normalizes");
  const view = releaseView(release);
  assert.equal(view.title, "Great.Release.[redacted] [2026]");
  assert.equal(view.indexer, "Indexer [redacted]");
  for (const [field, value] of Object.entries(view)) {
    if (typeof value !== "string") continue;
    for (const form of decodedForms(value)) {
      assert.equal(
        secretSpans(form, API_KEY).length,
        0,
        `view.${field} carries key material: ${form}`,
      );
    }
  }
  // Both forms at once: a raw run of 10 characters plus the remainder
  // percent-encoded. Redacting the raw run alone must not serve the
  // encoded remainder — one decode of that output reassembles the key.
  const mixed = `${API_KEY.slice(0, 10)}${pct(API_KEY.slice(10))}`;
  const mixedRelease = normalizeRelease(
    {
      guid: "guid-mixed-regression",
      title: mixed,
      indexer: `X${mixed}`,
      indexerId: 7,
      protocol: "torrent",
      downloadUrl: "https://h.example.test/dl/5",
    },
    API_KEY,
  );
  assert.ok(mixedRelease, "the mixed row itself still normalizes");
  const mixedView = releaseView(mixedRelease);
  assert.equal(mixedView.title, REDACTED);
  assert.equal(mixedView.indexer, `X${REDACTED}`);
  for (const [field, value] of Object.entries(mixedView)) {
    if (typeof value !== "string") continue;
    for (const form of decodedForms(value)) {
      assert.equal(
        secretSpans(form, API_KEY).length,
        0,
        `view.${field} carries key material: ${form}`,
      );
    }
  }
  const benign = normalizeRelease(
    {
      guid: "guid-fragment-benign",
      title: "Odd %25 Title 100%25 off",
      indexer: "FixtureIndexer",
      indexerId: 7,
      protocol: "torrent",
      downloadUrl: "https://h.example.test/dl/4",
    },
    API_KEY,
  );
  assert.equal(
    benign?.title,
    "Odd %25 Title 100%25 off",
    "a field no decode layer of which carries the key crosses verbatim",
  );
});

test("property: a release with only a magnet URL still normalizes for a grab", () => {
  // Oracle: grab-ability needs one usable URL — a magnet alone must keep
  // the row, with the absent download URL stored as null and the private
  // fields still barred from the view.
  const magnets = [
    `magnet:?xt=urn:btih:${"3f".repeat(20)}&dn=Example`,
    `magnet:?xt=urn:btih:${"0b".repeat(20)}`,
    `magnet:?xt=urn:btih:${"AB12CD34".repeat(4)}&dn=Base32`,
  ];
  const guid = fc
    .string({ minLength: 1, maxLength: 80 })
    .filter((s) => s.trim().length > 0);
  const title = fc
    .string({ minLength: 1, maxLength: 120 })
    .filter(
      (s) =>
        s.trim().length > 0 &&
        decodedForms(s).every((f) => secretSpans(f, API_KEY).length === 0),
    );
  fc.assert(
    fc.property(
      guid,
      title,
      fc.integer({ min: 1, max: 1000 }),
      fc.constantFrom("torrent", "usenet"),
      fc.constantFrom(...magnets),
      (guid, title, indexerId, protocol, magnetUrl) => {
        const release = normalizeRelease(
          {
            guid,
            title,
            indexer: "example",
            indexerId,
            size: 1024,
            seeders: 3,
            leechers: 1,
            protocol,
            magnetUrl,
          },
          API_KEY,
        );
        assert.ok(release, "a magnet-only row is identifiable and grabbable");
        assert.equal(release.downloadUrl, null);
        assert.equal(release.magnetUrl, magnetUrl);
        assert.equal(release.guid, guid);
        assert.equal(release.indexerId, indexerId);
        assert.equal(release.title, title);
        assert.equal(release.protocol, protocol);
        assert.equal(release.publishDate, null, "an absent date reads as null");
        assert.match(release.key, /^[0-9a-f]{32}$/);
        const view = releaseView(release);
        assert.equal("downloadUrl" in view, false);
        assert.equal("magnetUrl" in view, false);
      },
    ),
    { seed: 42, numRuns: 100 },
  );
});

test("property: validQuery round-trips trimmed queries and refuses junk with invalid_query", () => {
  // Oracle: a query of 2..200 trimmed printable characters comes back as
  // its own trim; anything with a control character, outside the length
  // bounds, or not a string throws the invalid_query AppError.
  const queryChars = (
    "abcdefghijklmnopqrstuvwxyz" +
    "ABCDEFGHIJKLMNOPQRSTUVWXYZ" +
    "0123456789" +
    " -_.,:&?!@#$%^*+=/()[]<>\"'~"
  ).split("");
  const printable = fc
    .array(fc.constantFrom(...queryChars), { minLength: 2, maxLength: 60 })
    .map((chars) => chars.join(""));
  const padding = fc.array(fc.constantFrom(" "), { maxLength: 8 });

  fc.assert(
    fc.property(
      printable.filter((s) => s.trim().length >= 2),
      padding,
      padding,
      (query, lead, tail) => {
        const padded = lead.join("") + query + tail.join("");
        assert.equal(validQuery(padded), query.trim());
      },
    ),
    { seed: 42, numRuns: 100 },
  );

  // Controls that trim() keeps, so the control itself is what the
  // validator must catch wherever it lands in the string.
  const controls = ["\0", "\x07", "\x1b", "\x7f"];
  fc.assert(
    fc.property(
      printable.filter((s) => s.trim().length >= 2),
      fc.constantFrom(...controls),
      padding,
      padding,
      fc.nat(100),
      (query, control, lead, tail, position) => {
        const padded = lead.join("") + query + tail.join("");
        const at = position % padded.length;
        const injected = padded.slice(0, at) + control + padded.slice(at + 1);
        assert.throws(
          () => validQuery(injected),
          (e: { code: string }) => e.code === "invalid_query",
        );
      },
    ),
    { seed: 42, numRuns: 100 },
  );

  // Outside the length bounds, or not a string at all.
  assert.throws(
    () => validQuery("a"),
    (e: { code: string }) => e.code === "invalid_query",
  );
  assert.throws(
    () => validQuery(" x "),
    (e: { code: string }) => e.code === "invalid_query",
  );
  assert.throws(
    () => validQuery("x".repeat(200) + " y"),
    (e: { code: string }) => e.code === "invalid_query",
  );
  assert.throws(
    () => validQuery("   "),
    (e: { code: string }) => e.code === "invalid_query",
  );
  assert.throws(
    () => validQuery(null),
    (e: { code: string }) => e.code === "invalid_query",
  );
});

test("property: dedupeReleases keeps one entry per release identity", () => {
  // Oracle: over arbitrary normalized lists no two survivors share an
  // infoHash, every survivor keys its release by 32 hex, and dedupe never
  // invents rows.
  const releaseRow = fc.record({
    guid: fc.constantFrom("guid-a", "guid-b", "guid-c", "guid-d"),
    title: fc.constantFrom("Release A", "Release B", "Release C"),
    indexer: fc.constantFrom("example", "other"),
    indexerId: fc.integer({ min: 1, max: 3 }),
    size: fc.oneof(fc.integer({ min: 0, max: 1_000_000 }), fc.constant(null)),
    seeders: fc.oneof(fc.integer({ min: 0, max: 500 }), fc.constant(null)),
    leechers: fc.oneof(fc.integer({ min: 0, max: 500 }), fc.constant(null)),
    publishDate: fc.oneof(
      fc.constant("2026-12-01T10:00:00.000Z"),
      fc.constant("2025-06-15T00:00:00.000Z"),
      fc.constant("not-a-date"),
      fc.constant(null),
    ),
    infoUrl: fc.oneof(
      fc.constant("https://example.test/t/1"),
      fc.constant(null),
      fc.constant(API_KEY),
      fc.constant(`https://example.test/t?apikey=${API_KEY}`),
    ),
    protocol: fc.constantFrom("torrent", "usenet"),
    infoHash: fc.oneof(
      fc.constant("ab".repeat(20)),
      fc.constant("AB".repeat(20)),
      fc.constant("A4TD2V7B".repeat(4)),
      fc.constant("nothash"),
      fc.constant(null),
    ),
    magnetUrl: fc.oneof(
      fc.constant(`magnet:?xt=urn:btih:${"cd".repeat(20)}`),
      fc.constant(null),
    ),
    downloadUrl: fc.oneof(
      fc.constant("https://example.test/dl/1"),
      fc.constant(null),
    ),
  });
  fc.assert(
    fc.property(fc.array(releaseRow, { maxLength: 40 }), (rows) => {
      const releases = rows
        .map((row) => normalizeRelease(row, API_KEY))
        .filter((release): release is ProwlarrRelease => release !== null);
      const survivors = dedupeReleases(releases);
      assert.ok(survivors.length <= releases.length);
      const hashes: string[] = [];
      const identities: string[] = [];
      for (const survivor of survivors) {
        assert.match(survivor.key, /^[0-9a-f]{32}$/);
        if (survivor.infoHash !== null) hashes.push(survivor.infoHash);
        identities.push(survivor.infoHash ?? survivor.key);
      }
      assert.equal(
        new Set(hashes).size,
        hashes.length,
        "no two survivors share an infoHash",
      );
      assert.equal(
        new Set(identities).size,
        identities.length,
        "one survivor per release identity (infoHash, else key)",
      );
    }),
    { seed: 42, numRuns: 100 },
  );
});
