// The Discover tile's art ladder, pinned directly: poster beats screenshot,
// screenshot beats text, and a match without a poster URL falls through
// instead of rendering the match frame (the letter-tile bug this closes).

import assert from "node:assert/strict";
import { test } from "node:test";
import type { CatalogDetail, ReleaseTile } from "../src/lib/contracts.ts";
import { releaseArtTier, releaseReloadDue } from "../src/lib/releases.ts";

const release = {
  key: "k1",
  title: "Some Release",
  indexer: "pornolab",
  size: null,
  seeders: null,
  leechers: null,
  publishDate: null,
  infoUrl: null,
};

const match = (imageUrl?: string): CatalogDetail => ({
  reference: { provider: "tpdb", kind: "movie", id: "id-1" },
  title: "Matched Title",
  imageUrl,
  credits: [],
  tags: [],
  related: [],
  links: [],
  aliases: [],
});

const tile = (m?: CatalogDetail, screenshot?: string): ReleaseTile => ({
  release,
  ...(m !== undefined ? { match: m } : {}),
  ...(screenshot !== undefined ? { screenshot } : {}),
});

test("a match with a poster URL is poster, even when a screenshot exists", () => {
  const both = tile(match("https://img/p.jpg"), "/api/releases/image/1-0");
  assert.equal(releaseArtTier(both), "poster");
});

test("a match with an empty imageUrl falls through to the screenshot", () => {
  assert.equal(
    releaseArtTier(tile(match(""), "/api/releases/image/1-0")),
    "screenshot",
  );
});

test("a poster-less match with no screenshot stays plain text", () => {
  assert.equal(releaseArtTier(tile(match(""))), "text");
});

test("no match, a screenshot: the release's own art shows", () => {
  assert.equal(
    releaseArtTier(tile(undefined, "/api/releases/image/1-0")),
    "screenshot",
  );
});

test("no match, no screenshot: plain text", () => {
  assert.equal(releaseArtTier(tile()), "text");
});

test("a screenshot-only tile with match absent is screenshot", () => {
  const only = { release, screenshot: "/api/releases/image/1-0" };
  assert.equal(releaseArtTier(only), "screenshot");
});
// The rail's bounded self-reload must chase unfinished screenshot reads,
// not only poster lookups: an answer with settled poster verdicts and
// outstanding topic reads (pending 0, imagePending above 0) reloads, and
// a fully settled answer never does (the VELV-430 send-back 1 blocker).
test("reload due while only screenshot reads are outstanding", () => {
  assert.equal(releaseReloadDue(0, 2), true);
});
test("reload due while poster reads are outstanding", () => {
  assert.equal(releaseReloadDue(2, 0), true);
});
test("reload due while both reads are outstanding", () => {
  assert.equal(releaseReloadDue(2, 3), true);
});
test("no reload on a fully settled answer", () => {
  assert.equal(releaseReloadDue(0, 0), false);
});
