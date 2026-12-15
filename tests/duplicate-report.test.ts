import { test } from "node:test";
import assert from "node:assert/strict";
import {
  duplicateReport,
  mergeNotes,
  mergeNotSubmitted,
} from "../src/lib/duplicate-report.ts";
import type {
  CatalogDetail,
  DuplicateMovieMatch,
} from "../src/lib/contracts.ts";

const movie: CatalogDetail = {
  reference: {
    provider: "tpdb",
    kind: "movie",
    id: "abcdefab-0000-4000-8000-000000000001",
  },
  title: "Originaltitel",
  releaseDate: "2024-01-01",
  durationSeconds: 1000,
  studio: { name: "Original studio" },
  credits: [],
  tags: [],
  related: [],
  links: [],
  aliases: [],
};
const match: DuplicateMovieMatch = {
  reference: {
    provider: "tpdb",
    kind: "movie",
    id: "abcdefab-0000-4000-8000-000000000002",
  },
  title: "English title",
  releaseDate: "2024-04-05",
  durationSeconds: 900,
  studio: "English distributor",
  tpdbUrl: "https://theporndb.net/movies/abcdefab-0000-4000-8000-000000000002",
  rules: ["hash", "metadata"],
  evidence: {
    sharedHashes: [{ type: "PHASH", hash: "abcdef0123456789" }],
    sharedPerformerIds: ["abcdefab-0000-4000-8000-000000000003"],
    tagOverlap: 0.5,
    posterDistance: 10,
  },
};

test("manual report contains both identities and the actual match evidence", () => {
  const selfUrl = `https://theporndb.net/movies/${movie.reference.id}`;
  const text = duplicateReport(movie, selfUrl, match);
  for (const value of [
    movie.title,
    match.title,
    movie.reference.id,
    match.reference.id,
    selfUrl,
    match.tpdbUrl,
    movie.releaseDate!,
    match.releaseDate!,
    movie.studio!.name,
    match.studio!,
    "PHASH",
    "abcdef0123456789",
    "50%",
    "10 of 64",
    "1000",
    "900",
    ...match.evidence.sharedPerformerIds!,
  ])
    assert.ok(text.includes(value), value);
  assert.match(text, /Possible duplicate/);
});

test("hash-only report does not invent missing metadata or poster evidence", () => {
  const hashOnly = {
    ...match,
    releaseDate: undefined,
    durationSeconds: undefined,
    studio: undefined,
    rules: ["hash"] as DuplicateMovieMatch["rules"],
    evidence: { sharedHashes: match.evidence.sharedHashes },
  };
  const text = duplicateReport(
    movie,
    `https://theporndb.net/movies/${movie.reference.id}`,
    hashOnly,
  );
  assert.ok(text.includes("not supplied"));
  assert.ok(!text.includes("undefined"));
  assert.ok(!text.includes("Poster dHash"));
  assert.ok(!text.includes("Tag overlap"));
});

test("only a proven refusal offers a merge resubmit; any other failure is unknown", () => {
  for (const code of [
    "tpdb_merge_rejected",
    "tpdb_merge_session",
    "catalog_not_found",
    "invalid_field",
    "upstream_unavailable",
    "provider_not_configured",
    "rate_limited",
  ]) {
    assert.equal(mergeNotSubmitted(code), true, code);
  }
  // A lost answer after TPDB got the form, a lost Velvarr response, or an
  // internal fault: the merge may exist, so a second press could file it twice.
  for (const code of ["tpdb_merge_unknown", "network", "internal", "error"]) {
    assert.equal(mergeNotSubmitted(code), false, code);
  }
});

test("the remaining proven refusals also forbid a merge resubmit", () => {
  for (const code of [
    "payload_too_large",
    "forbidden",
    "unauthenticated",
    "session_revoked",
  ]) {
    assert.equal(mergeNotSubmitted(code), true, code);
  }
});

test("the report pins every line, separator, and join exactly", () => {
  const selfUrl = `https://theporndb.net/movies/${movie.reference.id}`;
  assert.equal(
    duplicateReport(movie, selfUrl, match),
    [
      "Possible duplicate TPDB movies — please review both records.",
      "",
      `Original record: ${movie.title}`,
      `TPDB id: ${movie.reference.id}`,
      `URL: ${selfUrl}`,
      "Release date: 2024-01-01",
      "Duration (seconds): 1000",
      "Studio: Original studio",
      "",
      `Other record: ${match.title}`,
      `TPDB id: ${match.reference.id}`,
      `URL: ${match.tpdbUrl}`,
      "Release date: 2024-04-05",
      "Duration (seconds): 900",
      "Studio: English distributor",
      "",
      "Matched rules: hash, metadata",
      "Shared PHASH: abcdef0123456789",
      "Shared TPDB performer ids: abcdefab-0000-4000-8000-000000000003",
      "Tag overlap against the smaller set: 50%",
      "Poster dHash distance: 10 of 64 bits",
    ].join("\n"),
  );
});

test("missing fields fall back to not supplied instead of empty strings", () => {
  const bareMovie: CatalogDetail = {
    ...movie,
    releaseDate: undefined,
    durationSeconds: undefined,
    studio: undefined,
  };
  const bareMatch: DuplicateMovieMatch = {
    reference: {
      provider: "tpdb",
      kind: "movie",
      id: "abcdefab-0000-4000-8000-000000000009",
    },
    title: "Bare title",
    tpdbUrl:
      "https://theporndb.net/movies/abcdefab-0000-4000-8000-000000000009",
    rules: ["hash"],
    evidence: {},
  };
  assert.equal(
    duplicateReport(
      bareMovie,
      "https://theporndb.net/movies/abcdefab-0000-4000-8000-000000000001",
      bareMatch,
    ),
    [
      "Possible duplicate TPDB movies — please review both records.",
      "",
      "Original record: Originaltitel",
      "TPDB id: abcdefab-0000-4000-8000-000000000001",
      "URL: https://theporndb.net/movies/abcdefab-0000-4000-8000-000000000001",
      "Release date: not supplied",
      "Duration (seconds): not supplied",
      "Studio: not supplied",
      "",
      "Other record: Bare title",
      "TPDB id: abcdefab-0000-4000-8000-000000000009",
      "URL: https://theporndb.net/movies/abcdefab-0000-4000-8000-000000000009",
      "Release date: not supplied",
      "Duration (seconds): not supplied",
      "Studio: not supplied",
      "",
      "Matched rules: hash",
    ].join("\n"),
  );
});

test("multiple shared performer ids join with a comma and a space", () => {
  const text = duplicateReport(
    movie,
    `https://theporndb.net/movies/${movie.reference.id}`,
    {
      ...match,
      evidence: {
        ...match.evidence,
        sharedPerformerIds: [
          "abcdefab-0000-4000-8000-000000000003",
          "abcdefab-0000-4000-8000-000000000004",
        ],
      },
    },
  );
  assert.ok(
    text.includes(
      "Shared TPDB performer ids: abcdefab-0000-4000-8000-000000000003, abcdefab-0000-4000-8000-000000000004",
    ),
  );
});

test("merge notes pin the exact default text", () => {
  assert.equal(
    mergeNotes(movie, match),
    [
      `Duplicate of ${match.title} (${match.tpdbUrl}).`,
      `This record: ${movie.title} (TPDB id ${movie.reference.id})`,
      "Source site: Original studio",
      "Matched rules: shared video file hash, metadata match (cast, year, tags and poster)",
      "Shared PHASH: abcdef0123456789",
      "Submitted via Velvarr's duplicate check (https://velvarr.dev).",
    ].join("\n"),
  );
});

test("merge notes fall back to not supplied and never invent hash rows", () => {
  const bareMovie: CatalogDetail = { ...movie, studio: undefined };
  const bareMatch: DuplicateMovieMatch = {
    reference: {
      provider: "tpdb",
      kind: "movie",
      id: "abcdefab-0000-4000-8000-000000000009",
    },
    title: "Bare title",
    tpdbUrl:
      "https://theporndb.net/movies/abcdefab-0000-4000-8000-000000000009",
    rules: ["metadata"],
    evidence: {},
  };
  assert.equal(
    mergeNotes(bareMovie, bareMatch),
    [
      "Duplicate of Bare title (https://theporndb.net/movies/abcdefab-0000-4000-8000-000000000009).",
      "This record: Originaltitel (TPDB id abcdefab-0000-4000-8000-000000000001)",
      "Source site: not supplied",
      "Matched rules: metadata match (cast, year, tags and poster)",
      "Submitted via Velvarr's duplicate check (https://velvarr.dev).",
    ].join("\n"),
  );
});
