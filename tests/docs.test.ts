// The configuration doc states the setup limiter budgets as numbers. This
// suite derives the expected numbers from the code constants, so a budget
// change in src/server/security.ts fails here until the docs row moves too
// (send-back finding wrong-compare-limit: the row once said 5 total
// comparisons where the code grants 5 normal plus 5 exempt per key).

import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { ACCOUNT_LIMIT } from "../src/server/security.ts";

test("the trusted-proxy row states the real per-key setup compare budgets", () => {
  const docs = readFileSync(
    new URL("../docs/configuration.md", import.meta.url),
    "utf8",
  );
  const row = docs
    .split("\n")
    .find((line) => line.includes("`VELVARR_TRUSTED_PROXY`"));
  assert.ok(row, "docs/configuration.md has no VELVARR_TRUSTED_PROXY row");
  // Boundary requirement of the flag (acceptance of the disclosure card).
  assert.ok(
    row.includes("sole ingress"),
    "row must require the proxy as the sole ingress",
  );
  // A key gets ACCOUNT_LIMIT normal compares (account bucket + shared
  // global cap) plus ACCOUNT_LIMIT exempt compares (setup-compare bucket,
  // no global charge): 2 * ACCOUNT_LIMIT per window in total, and only the
  // exempt budget repeats per minted key with no total cap.
  assert.ok(
    row.includes(`${ACCOUNT_LIMIT * 2} setup-secret comparisons`),
    `row must state ${ACCOUNT_LIMIT * 2} total comparisons per key`,
  );
  assert.ok(
    row.includes(`${ACCOUNT_LIMIT} are normal attempts`),
    `row must name ${ACCOUNT_LIMIT} normal attempts`,
  );
  assert.ok(
    row.includes(`${ACCOUNT_LIMIT} are exempt ones`),
    `row must name the ${ACCOUNT_LIMIT}-compare exempt budget`,
  );
});
