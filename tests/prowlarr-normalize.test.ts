// Property tests for the Prowlarr trust boundary: a raw search row is
// arbitrary upstream JSON, and the only shapes that may leave prowlarr.ts
// are the ReleaseView (never the API key, an apikey query, a download or
// magnet URL, a guid, a hash, or an indexer id) and a validated query
// string. Records enter only through the module's public functions.
import assert from "node:assert/strict";
import fc from "fast-check";
import { test } from "node:test";
import "./setup.ts";
import {
  dedupeReleases,
  normalizeRelease,
  releaseView,
  validQuery,
  type ProwlarrRelease,
} from "../src/server/prowlarr.ts";

const API_KEY = "prowlarr-key-0123456789abcdef0123456789abcdef";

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

// Values a hostile row may carry anywhere except the two verbatim
// passthrough fields: benign junk, and strings that carry the API key or
// an apikey query in every shape Prowlarr puts one on the wire.
const LEAKY = [
  API_KEY,
  `https://prowlarr.example.test/api/v1/search?apikey=${API_KEY}`,
  `https://prowlarr.example.test/download/${API_KEY}`,
  `http://prowlarr.example.test/t?x=1&apikey=${API_KEY}`,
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
// title and indexer pass through raw by contract, so the leak injection
// excludes them and the property pins them to the raw strings instead.
const passthrough = fc
  .string({ maxLength: 60 })
  .filter((s) => !s.toLowerCase().includes("apikey=") && !s.includes(API_KEY));

test("property: normalizeRelease puts only the scrubbed view on the wire, whatever the row carries", () => {
  // Oracle: for any raw row the view either does not exist (the row is
  // unidentifiable or ungrabbable) or carries exactly the ReleaseView
  // fields, leaks neither the API key nor an apikey query, and keys the
  // release by a 32-hex digest derived from indexer id and guid.
  fc.assert(
    fc.property(
      fc.record({
        guid: leakyValue,
        title: passthrough,
        indexer: passthrough,
        indexerId: leakyValue,
        size: leakyValue,
        seeders: leakyValue,
        leechers: leakyValue,
        publishDate: leakyValue,
        infoUrl: leakyValue,
        downloadUrl: leakyValue,
        magnetUrl: leakyValue,
        infoHash: leakyValue,
        protocol: leakyValue,
        junkA: leakyValue,
        junkB: leakyValue,
      }),
      (row) => {
        const release = normalizeRelease(row, API_KEY);
        if (release === null) return;
        const view = releaseView(release);
        assert.deepEqual(Object.keys(view).sort(), RELEASE_VIEW_KEYS);
        assert.equal(view.title, row.title);
        assert.equal(view.indexer, row.indexer);
        for (const [field, value] of Object.entries(view)) {
          if (typeof value !== "string") continue;
          assert.equal(
            value.toLowerCase().includes("apikey="),
            false,
            `view.${field} carries an apikey query`,
          );
          assert.equal(
            value.includes(API_KEY),
            false,
            `view.${field} carries the API key`,
          );
        }
        assert.match(view.key, /^[0-9a-f]{32}$/);
      },
    ),
    { seed: 42, numRuns: 100 },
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
    .filter((s) => s.trim().length > 0);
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
