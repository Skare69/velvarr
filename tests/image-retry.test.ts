// image-retry: the tile-image retry budget and the cache-busted retry URL
// (VELV-432). Pure decision logic, so the threshold pins live here: a
// flipped comparison or a dropped buster fails a test, not a rail.

import assert from "node:assert/strict";
import { test } from "node:test";
import * as fc from "fast-check";
import "./setup.ts";
import {
  IMAGE_RETRY_LIMIT,
  IMAGE_RETRY_PAUSE_MS,
  imageRetriesExhausted,
  retryImageSrc,
} from "../src/lib/image-retry.ts";

const PROXY_SRC =
  "/api/catalog/image?url=https%3A%2F%2Fimage.provider.test%2Fneon.webp&w=200&v=c";
const ROOT_RELATIVE_SRC = "/api/images/byId/40";

test("the budget is three retries after the first failure", () => {
  // The card's contract: up to three retries, then the letter fallback.
  // Four loads in total.
  assert.equal(IMAGE_RETRY_LIMIT, 3);
  for (const attempt of [0, 1, 2, 3]) {
    assert.equal(
      imageRetriesExhausted(attempt),
      false,
      `attempt ${attempt} still renders an image`,
    );
  }
  assert.equal(imageRetriesExhausted(4), true);
  // Total, not a one-off: a larger attempt stays exhausted.
  assert.equal(imageRetriesExhausted(5), true);
});

test("the retry pause is a positive, deliberate constant", () => {
  // The pause is the card's "with a pause"; 2500 ms is the chosen value, so
  // tuning it is a conscious edit here.
  assert.equal(IMAGE_RETRY_PAUSE_MS, 2500);
});

test("attempt 0 keeps the pristine URL", () => {
  assert.equal(retryImageSrc(PROXY_SRC, 0), PROXY_SRC);
  assert.equal(retryImageSrc(ROOT_RELATIVE_SRC, 0), ROOT_RELATIVE_SRC);
});

test("a retry busts the proxy URL through a new query param", () => {
  // The proxy URL already carries a query: the buster joins with &.
  assert.equal(retryImageSrc(PROXY_SRC, 1), `${PROXY_SRC}&_r=1`);
  assert.equal(retryImageSrc(PROXY_SRC, 3), `${PROXY_SRC}&_r=3`);
});

test("a retry busts a queryless src through ? (root-relative shape)", () => {
  // Root-relative srcs pass imgSrc unwrapped and may carry no query; a
  // blind & here would fold the buster into the path.
  assert.equal(
    retryImageSrc(ROOT_RELATIVE_SRC, 2),
    `${ROOT_RELATIVE_SRC}?_r=2`,
  );
});

test("a retry's buster is the only change to the URL", () => {
  // Round trip against URL itself: the busted URL parses, carries _r once,
  // and equals the original plus that one param — for any well-formed URL
  // the app can hand over (imgSrc/artSrcSet never emit fragments).
  const srcArb = fc
    .oneof(
      fc.webUrl({ withQueryParameters: false, withFragments: false }),
      fc.webUrl({ withQueryParameters: true, withFragments: false }),
    )
    .filter(
      (src) =>
        // imgSrc/artSrcSet never emit a bare trailing "?" or an _r param
        // already (search hides the bare "?", so check the string).
        !src.endsWith("?") && new URL(src).searchParams.get("_r") === null,
    );
  fc.assert(
    fc.property(srcArb, fc.nat({ max: 8 }), (src, attempt) => {
      const n = attempt + 1;
      const busted = retryImageSrc(src, n);
      assert.ok(busted.startsWith(src));
      const before = new URL(src);
      const after = new URL(busted);
      // Same origin and path, and the same params plus exactly one _r.
      assert.equal(after.origin, before.origin);
      assert.equal(after.pathname, before.pathname);
      assert.equal(after.searchParams.get("_r"), String(n));
      after.searchParams.delete("_r");
      assert.deepEqual(
        [...after.searchParams.entries()].sort(),
        [...before.searchParams.entries()].sort(),
      );
    }),
    { numRuns: 200 },
  );
});
