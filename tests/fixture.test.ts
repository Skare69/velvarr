import assert from "node:assert/strict";
import { test } from "node:test";

import { sendJson, startFixture, withFixture } from "./fixture.ts";

// A handler throw must never read as the scripted upstream 500 a case is
// asserting on: the response carries the fixture's marker body and the
// enclosing withFixture fails after close, naming the original error.
for (const [label, failure] of [
  ["Error message", new Error("Synthetic fixture failure")],
  [
    "stack trace text",
    new Error(
      "Synthetic fixture failure\n    at syntheticHandler (/synthetic/fixture.ts:1:1)",
    ),
  ],
  ["non-Error value", "Synthetic thrown value"],
] as const) {
  test(`a handler throw (${label}) fails withFixture instead of reading as a scripted 500`, async () => {
    await assert.rejects(
      withFixture(
        () => {
          throw failure;
        },
        async ({ origin }) => {
          // The client still sees a well-formed JSON 500 — its body is the
          // fixture's marker, never exception details, so it cannot be
          // confused with a scripted upstream shape either.
          const response = await fetch(origin, {
            signal: AbortSignal.timeout(5_000),
          });
          assert.equal(response.status, 500);
          assert.equal(
            response.headers.get("content-type"),
            "application/json",
          );
          assert.deepEqual(await response.json(), {
            fixtureError: "Fixture handler failed",
          });
        },
      ),
      /fixture handler threw/,
    );
  });
}

test("withFixture surfaces the handler's own error as the cause", async () => {
  const boom = new Error("Synthetic fixture failure");
  await assert.rejects(
    withFixture(
      () => {
        throw boom;
      },
      async ({ origin }) => {
        // A throw only happens when a request arrives, so the case must
        // actually drive one for the recorded error to exist.
        await fetch(origin, { signal: AbortSignal.timeout(5_000) });
      },
    ),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /fixture handler threw 1 time/);
      assert.equal((err as Error & { cause?: unknown }).cause, boom);
      return true;
    },
  );
});

test("a handler that sends its own 500 on purpose passes cleanly", async () => {
  await withFixture(
    (_req, res) => {
      sendJson(res, 500, { error: "scripted outage" });
    },
    async ({ origin }) => {
      const response = await fetch(origin, {
        signal: AbortSignal.timeout(5_000),
      });
      assert.equal(response.status, 500);
      assert.deepEqual(await response.json(), { error: "scripted outage" });
    },
  );
});

test("a direct startFixture user records the throw on the fixture object", async () => {
  const boom = new Error("Synthetic fixture failure");
  const fixture = await startFixture(() => {
    throw boom;
  });
  try {
    const response = await fetch(fixture.origin, {
      signal: AbortSignal.timeout(5_000),
    });
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), {
      fixtureError: "Fixture handler failed",
    });
    assert.equal(fixture.handlerErrors.length, 1);
    assert.equal(fixture.handlerErrors[0], boom);
  } finally {
    await fixture.close();
  }
});
