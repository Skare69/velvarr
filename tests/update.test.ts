// The update chip's one decision: is the latest GitHub release newer than
// this build? Strictly numeric, missing segments are zero, and anything we
// cannot parse must never read as "update available".

import assert from "node:assert/strict";
import { test } from "node:test";
import * as fc from "fast-check";
import "./setup.ts";
import { isNewerVersion } from "../src/lib/update.ts";
import { availableUpdate, resetUpdateCache } from "../src/server/update.ts";

test("newer patch, minor and major compare true", () => {
  assert.equal(isNewerVersion("0.35.1", "0.35.0"), true);
  assert.equal(isNewerVersion("0.36.0", "0.35.9"), true);
  assert.equal(isNewerVersion("1.0.0", "0.99.99"), true);
});

test("equal or older compares false", () => {
  assert.equal(isNewerVersion("0.35.0", "0.35.0"), false);
  assert.equal(isNewerVersion("0.34.9", "0.35.0"), false);
});

test("missing segments count as zero", () => {
  assert.equal(isNewerVersion("0.36", "0.35.9"), true);
  assert.equal(isNewerVersion("0.35", "0.35.0"), false);
});

test("a gap of more than one version compares true", () => {
  // Several releases between build and latest must still read as an update:
  // v0.39.3 showed no chip while v0.41.0 was the latest release.
  assert.equal(isNewerVersion("0.41.0", "0.39.3"), true);
  assert.equal(isNewerVersion("0.40.0", "0.38.5"), true);
  assert.equal(isNewerVersion("1.0.0", "0.39.99"), true);
  assert.equal(isNewerVersion("0.100.0", "0.99.0"), true);
  // The mirror direction stays false.
  assert.equal(isNewerVersion("0.39.3", "0.41.0"), false);
});

test("prerelease, empty and garbage tags never claim an update", () => {
  assert.equal(isNewerVersion("0.36.0-beta.1", "0.35.0"), false);
  assert.equal(isNewerVersion("", "0.35.0"), false);
  assert.equal(isNewerVersion("next", "0.35.0"), false);
  // Number() would parse these as integers; only a strict numeric shape
  // keeps the "unparsable compares false" contract true.
  assert.equal(isNewerVersion("1.", "0.35.0"), false);
  assert.equal(isNewerVersion("0x1", "0.35.0"), false);
  assert.equal(isNewerVersion(" 1", "0.35.0"), false);
});

test("numeric versions compare strictly in exactly one direction", () => {
  // Distinct numeric versions agree in exactly one direction, numerically
  // equal spellings (0 vs 0.0) in neither. Variable segment counts keep the
  // walk reaching the longer side, so a trailing segment can decide.
  const segments = fc.array(fc.nat(999), { minLength: 1, maxLength: 4 });
  const version = segments.map((parts) => parts.join("."));
  fc.assert(
    fc.property(segments, segments, (a, b) => {
      const up = isNewerVersion(a.join("."), b.join("."));
      const down = isNewerVersion(b.join("."), a.join("."));
      let numericEqual = true;
      for (let i = 0; i < Math.max(a.length, b.length); i++) {
        if ((a[i] ?? 0) !== (b[i] ?? 0)) numericEqual = false;
      }
      if (numericEqual) return up === false && down === false;
      return up !== down;
    }),
  );
  // A tag that fails the strict numeric shape never claims an update.
  fc.assert(
    fc.property(version, version, (latest, current) => {
      assert.equal(isNewerVersion(`${latest}-beta.1`, current), false);
      assert.equal(isNewerVersion(latest, `${current}-beta.1`), false);
    }),
  );
});

test("a trailing segment missing on the current side still reads as an update", () => {
  // The segment walk must reach the longer side: 0.35.1 is newer than 0.35
  // because the third segment exists only on the latest side.
  assert.equal(isNewerVersion("0.35.1", "0.35"), true);
  assert.equal(isNewerVersion("0.35", "0.35.1"), false);
  assert.equal(isNewerVersion("0.35.0", "0.35"), false);
});

// --- src/server/update.ts against a stubbed github ---
// Each test resets the module state, stubs fetch and pins the exact warning
// line: the reason text, the window length and the header parsing are the
// only observable output of a failed check.

// The chip tests below need the check enabled whatever the ambient env says.
delete process.env.VELVARR_UPDATE_CHECK;

const RELEASE_OK = () =>
  Response.json({
    tag_name: "v9.9.9",
    html_url: "https://github.com/Skare69/velvarr/releases/tag/v9.9.9",
  });

function captureWarnings(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const real = console.warn;
  console.warn = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  return { lines, restore: () => (console.warn = real) };
}

test("a github fetch failure degrades to null and logs the error message", async () => {
  const realFetch = globalThis.fetch;
  const warn = captureWarnings();
  try {
    globalThis.fetch = (async () => {
      throw new Error("boom");
    }) as typeof fetch;
    resetUpdateCache();
    assert.equal(await availableUpdate(), null);
    assert.deepEqual(warn.lines, [
      "[update] github check failed (boom); retrying in 60s",
    ]);
  } finally {
    warn.restore();
    globalThis.fetch = realFetch;
    resetUpdateCache();
  }
});

test("a 403 without retry-after arms the default 60 s window", async () => {
  const realFetch = globalThis.fetch;
  const warn = captureWarnings();
  try {
    globalThis.fetch = (async () =>
      new Response("rate limited", { status: 403 })) as typeof fetch;
    resetUpdateCache();
    assert.equal(await availableUpdate(), null);
    assert.deepEqual(warn.lines, [
      "[update] github check failed (github api 403); retrying in 60s",
    ]);
  } finally {
    warn.restore();
    globalThis.fetch = realFetch;
    resetUpdateCache();
  }
});

test("a malformed x-ratelimit-reset cannot poison the backoff", async () => {
  const realFetch = globalThis.fetch;
  const warn = captureWarnings();
  try {
    globalThis.fetch = (async () =>
      new Response("rate limited", {
        status: 403,
        headers: { "x-ratelimit-reset": "not-a-number" },
      })) as typeof fetch;
    resetUpdateCache();
    assert.equal(await availableUpdate(), null);
    assert.deepEqual(warn.lines, [
      "[update] github check failed (github api 403); retrying in 60s",
    ]);
  } finally {
    warn.restore();
    globalThis.fetch = realFetch;
    resetUpdateCache();
  }
});

test("an HTTP-date retry-after extends the failure window", async () => {
  const realFetch = globalThis.fetch;
  const realNow = Date.now;
  const now = 1_700_000_000_000;
  const warn = captureWarnings();
  try {
    Date.now = () => now;
    globalThis.fetch = (async () =>
      new Response("rate limited", {
        status: 403,
        headers: { "retry-after": new Date(now + 600_000).toUTCString() },
      })) as typeof fetch;
    resetUpdateCache();
    assert.equal(await availableUpdate(), null);
    assert.deepEqual(warn.lines, [
      "[update] github check failed (github api 403); retrying in 600s",
    ]);
  } finally {
    warn.restore();
    Date.now = realNow;
    globalThis.fetch = realFetch;
    resetUpdateCache();
  }
});

test("a non-403/429 failure ignores retry-after", async () => {
  const realFetch = globalThis.fetch;
  const warn = captureWarnings();
  try {
    globalThis.fetch = (async () =>
      new Response("nope", {
        status: 404,
        headers: { "retry-after": "1200" },
      })) as typeof fetch;
    resetUpdateCache();
    assert.equal(await availableUpdate(), null);
    assert.deepEqual(warn.lines, [
      "[update] github check failed (github api 404); retrying in 60s",
    ]);
  } finally {
    warn.restore();
    globalThis.fetch = realFetch;
    resetUpdateCache();
  }
});

test("a 200 with a body that is not JSON degrades, never throws", async () => {
  const realFetch = globalThis.fetch;
  const warn = captureWarnings();
  try {
    globalThis.fetch = (async () => new Response("not json")) as typeof fetch;
    resetUpdateCache();
    assert.equal(await availableUpdate(), null);
    assert.deepEqual(warn.lines, [
      "[update] github check failed (unexpected github payload); retrying in 60s",
    ]);
  } finally {
    warn.restore();
    globalThis.fetch = realFetch;
    resetUpdateCache();
  }
});

test("a non-string tag_name is an unexpected payload", async () => {
  const realFetch = globalThis.fetch;
  const warn = captureWarnings();
  try {
    globalThis.fetch = (async () =>
      Response.json({
        tag_name: 9,
        html_url: "https://github.com/Skare69/velvarr/releases/tag/v9.9.9",
      })) as typeof fetch;
    resetUpdateCache();
    assert.equal(await availableUpdate(), null);
    assert.deepEqual(warn.lines, [
      "[update] github check failed (unexpected github payload); retrying in 60s",
    ]);
  } finally {
    warn.restore();
    globalThis.fetch = realFetch;
    resetUpdateCache();
  }
});

test("a non-string html_url is an unexpected payload", async () => {
  const realFetch = globalThis.fetch;
  const warn = captureWarnings();
  try {
    globalThis.fetch = (async () =>
      Response.json({ tag_name: "v9.9.9", html_url: 123 })) as typeof fetch;
    resetUpdateCache();
    assert.equal(await availableUpdate(), null);
    assert.deepEqual(warn.lines, [
      "[update] github check failed (unexpected github payload); retrying in 60s",
    ]);
  } finally {
    warn.restore();
    globalThis.fetch = realFetch;
    resetUpdateCache();
  }
});

test("a dot-segment html_url is an unexpected payload", async () => {
  const realFetch = globalThis.fetch;
  const warn = captureWarnings();
  try {
    globalThis.fetch = (async () =>
      Response.json({
        tag_name: "v9.9.9",
        html_url:
          "https://github.com/Skare69/velvarr/releases/x/../../../someorg/somerepo/releases/tag/v1",
      })) as typeof fetch;
    resetUpdateCache();
    // The raw string passes the old prefix test, but the browser normalizes
    // this navigation to someorg/somerepo — only a parsed compare rejects it.
    assert.equal(await availableUpdate(), null);
    assert.deepEqual(warn.lines, [
      "[update] github check failed (unexpected github payload); retrying in 60s",
    ]);
  } finally {
    warn.restore();
    globalThis.fetch = realFetch;
    resetUpdateCache();
  }
});

test("an html_url on another origin is an unexpected payload", async () => {
  const realFetch = globalThis.fetch;
  const warn = captureWarnings();
  try {
    globalThis.fetch = (async () =>
      Response.json({
        tag_name: "v9.9.9",
        html_url:
          "https://github.com.evil.example/Skare69/velvarr/releases/tag/v9.9.9",
      })) as typeof fetch;
    resetUpdateCache();
    // Pathname agrees with this repo's release pages, origin does not: the
    // parsed compare must still reject it.
    assert.equal(await availableUpdate(), null);
    assert.deepEqual(warn.lines, [
      "[update] github check failed (unexpected github payload); retrying in 60s",
    ]);
  } finally {
    warn.restore();
    globalThis.fetch = realFetch;
    resetUpdateCache();
  }
});

test("the failure window releases github again at exactly failUntil", async () => {
  const realFetch = globalThis.fetch;
  const realNow = Date.now;
  const warn = captureWarnings();
  let now = 1_700_000_000_000;
  let calls = 0;
  let reply: () => Response = () =>
    new Response("rate limited", { status: 403 });
  try {
    Date.now = () => now;
    globalThis.fetch = (async () => {
      calls++;
      return reply();
    }) as typeof fetch;
    resetUpdateCache();
    assert.equal(await availableUpdate(), null);
    assert.equal(calls, 1);
    assert.equal(warn.lines.length, 1);
    // Exactly at failUntil the window no longer holds: github is asked again
    // and a recovered release surfaces the chip.
    now += 60 * 1000;
    reply = RELEASE_OK;
    assert.deepEqual(await availableUpdate(), {
      version: "9.9.9",
      url: "https://github.com/Skare69/velvarr/releases/tag/v9.9.9",
    });
    assert.equal(calls, 2);
  } finally {
    warn.restore();
    Date.now = realNow;
    globalThis.fetch = realFetch;
    resetUpdateCache();
  }
});
