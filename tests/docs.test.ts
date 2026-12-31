// The configuration doc states the setup limiter budgets as numbers. The
// numbers are parsed from src/server/security.ts instead of read from new
// exports, because that module is review-gated and the card needs no
// export. Every check is anchored and self-tested against hostile
// lookalikes, so substring matches cannot accept 110 for 10, and negated
// or clipped requirement sentences cannot satisfy the boundary check.

import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { test } from "node:test";

const security = readFileSync(
  new URL("../src/server/security.ts", import.meta.url),
  "utf8",
);
const docs = readFileSync(
  new URL("../docs/configuration.md", import.meta.url),
  "utf8",
);

// Parses one `const NAME = <arithmetic>;` literal from the module source
// and evaluates it, so a budget or window change fails here until the docs
// row moves with it.
function constant(name: string): number {
  const match = security.match(new RegExp(`\\bconst ${name} = ([^;\\n]+);`));
  assert.ok(match, `src/server/security.ts has no const ${name}`);
  const expr = match[1];
  assert.ok(expr, `src/server/security.ts const ${name} has no value`);
  const value = expr
    .replaceAll("_", "")
    .split("*")
    .reduce((product, part) => product * Number(part.trim()), 1);
  assert.ok(Number.isFinite(value), `const ${name} is not numeric`);
  return value;
}

const ACCOUNT_LIMIT = constant("ACCOUNT_LIMIT");
const WINDOW_MS = constant("WINDOW_MS");

const row = docs
  .split("\n")
  .find((line) => line.includes("`VELVARR_TRUSTED_PROXY`"));

// Whole-word anchored match: "110" must not satisfy "10", "15" not "5".
function statesCount(text: string, count: number, phrase: string): boolean {
  return new RegExp(`\\b${count} ${phrase}\\b`).test(text);
}

// The row must require the proxy as the sole ingress and require the
// append-last behavior; a negated or clipped requirement must not satisfy
// it.
function boundaryRequired(text: string): boolean {
  const requires =
    /\bSet the flag only when\b[^.]*\bsole ingress\b/.test(text) &&
    text.includes("appends the client address as the last header entry");
  const negated = /\b(?:not|never)\b[^.]{0,80}\bsole ingress\b/.test(text);
  return requires && !negated;
}

test("the trusted-proxy row requires a sole-ingress appending proxy", () => {
  assert.ok(row, "docs/configuration.md has no VELVARR_TRUSTED_PROXY row");
  assert.ok(
    boundaryRequired(row),
    "row must require the proxy as the sole ingress and require the append-last behavior",
  );
});

test("the trusted-proxy row states the conditional per-key budgets", () => {
  assert.ok(row);
  // Ceiling, not a guaranteed quota: a fresh key has only the exempt
  // budget when the shared global cap is already full, and the budgets
  // count failed comparisons because a correct one refunds its slot.
  assert.ok(
    new RegExp(
      `\\bup to ${ACCOUNT_LIMIT * 2} failed setup-secret comparisons\\b`,
    ).test(row),
    `row must state up to ${ACCOUNT_LIMIT * 2} failed comparisons per key, not a guaranteed quota`,
  );
  assert.ok(
    row.includes("While the shared global cap has room") &&
      statesCount(row, ACCOUNT_LIMIT, "normal failed attempts"),
    `row must make the ${ACCOUNT_LIMIT} normal attempts conditional on the global cap`,
  );
  assert.ok(
    row.includes("When the key is refused") &&
      statesCount(row, ACCOUNT_LIMIT, "exempt failed attempts"),
    `row must tie the ${ACCOUNT_LIMIT} exempt attempts to a refusal`,
  );
  assert.ok(
    row.includes("refunds its slot"),
    "row must state that a correct comparison refunds its slot",
  );
});

test("the trusted-proxy row matches the configured window length", () => {
  assert.ok(row);
  const minutes = WINDOW_MS / 60_000;
  assert.ok(
    new RegExp(`\\b${minutes}-minute window\\b`).test(row),
    `row must say ${minutes}-minute window to match WINDOW_MS`,
  );
});

test("the budget checks reject substring lookalikes", () => {
  assert.ok(
    !statesCount(
      "gets 110 failed setup-secret comparisons",
      ACCOUNT_LIMIT * 2,
      "failed setup-secret comparisons",
    ),
    "an unanchored check would accept 110 for 10",
  );
  assert.ok(
    !statesCount(
      "makes 15 normal failed attempts",
      ACCOUNT_LIMIT,
      "normal failed attempts",
    ),
    "an unanchored check would accept 15 for 5",
  );
});

test("the boundary check rejects negations and clipped requirements", () => {
  const good =
    "Set the flag only when that proxy is the sole ingress to Velvarr's port and appends the client address as the last header entry.";
  assert.ok(boundaryRequired(good));
  assert.ok(
    !boundaryRequired(
      "The proxy need not be the sole ingress. It appends the client address as the last header entry.",
    ),
    "a negated requirement must not satisfy the boundary check",
  );
  assert.ok(
    !boundaryRequired(
      "Set the flag only when the proxy is not the sole ingress. It appends the client address as the last header entry.",
    ),
    "a negated requirement must not satisfy the boundary check",
  );
  assert.ok(
    !boundaryRequired(
      "Set the flag only when that proxy is the sole ingress to Velvarr's port.",
    ),
    "a clipped requirement without append-last must not satisfy the check",
  );
});
