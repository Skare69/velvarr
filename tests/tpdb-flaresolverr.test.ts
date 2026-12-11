// TPDB FlareSolverr hook: unit tests for the classifier and the
// challenge/solve/replay flow against fake loopback servers, plus the
// http.ts wiring (service gating, header injection, env opt-in).

import assert from "node:assert/strict";
import type { ServerResponse } from "node:http";
import { test, type TestContext } from "node:test";
import fc from "fast-check";

import {
  isChallengeResponse,
  resetTpdbChallengeState,
  tpdbChallengeFetch,
  type ChallengeFetch,
} from "../src/server/tpdb-flaresolverr.ts";
import type * as ChallengeModule from "../src/server/tpdb-flaresolverr.ts";
import { requestJsonBytes } from "../src/server/http.ts";
import { appError, sendBytes, sendJson, startFixture } from "./fixture.ts";

const TARGET = "https://api.theporndb.net/movies";
const WIRED_UA = "ChromeUA";
// A Cloudflare-shaped interstitial: doctype/html markup, never JSON.
const BLOCK_PAGE =
  '<!DOCTYPE html><html lang="en"><head><title>Just a moment...</title></head>' +
  '<body><div id="challenge-running">Checking if the site connection is secure' +
  "</div><script>window._cf_chl_opt={cRay:'fixture'};</script></body></html>";

const HOOK_ENV_KEYS = [
  "VELVARR_TPDB_FLARESOLVER_URL",
  "VELVARR_TPDB_FLARESOLVERR_URL",
  "TPDB_BASE_URL",
] as const;

// Save/restore the ambient env around each test, like api.test.ts does for
// the provider keys: a suite never leaks its fixture origins or its
// FlareSolverr opt-in to another test file or worker.
function setEnv(
  values: Partial<Record<(typeof HOOK_ENV_KEYS)[number], string>>,
): () => void {
  const saved = new Map<string, string | undefined>(
    HOOK_ENV_KEYS.map((k) => [k, process.env[k]]),
  );
  for (const k of HOOK_ENV_KEYS) {
    const v = values[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return () => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

// Captures console.warn/console.log while a decision path runs: several
// mutants only differ in the exact lines the hook logs, so the assertions
// pin the full captured lists. t.mock restores both methods at test end.
function captureConsole(t: TestContext): { warns: string[]; logs: string[] } {
  const warns: string[] = [];
  const logs: string[] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => {
    warns.push(args.map((a) => String(a)).join(" "));
  });
  t.mock.method(console, "log", (...args: unknown[]) => {
    logs.push(args.map((a) => String(a)).join(" "));
  });
  return { warns, logs };
}

// The challenge-engagement warn carries the fixture's random port, so pins
// for the lines that follow it check the count, the engagement prefix, and
// the exact second line.
function assertSolveWarns(warns: string[], reason: string): void {
  assert.equal(warns.length, 2);
  assert.match(
    warns[0] ?? "",
    /^\[tpdb\] cloudflare challenge \(HTTP 403 html\) on https:\/\/api\.theporndb\.net; engaging flaresolverr \(/,
  );
  assert.equal(
    warns[1] ?? "",
    `[tpdb] flaresolverr fallback failed (${reason}); mode=direct`,
  );
}

function challengeResponse(): Response {
  return new Response(BLOCK_PAGE, {
    status: 403,
    headers: { "content-type": "text/html" },
  });
}

function jsonReplay(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

// A ChallengeFetch whose direct/replay calls record the extra headers the
// hook chose to send, so tests can pin the disabled, cached and replay paths.
function hookHarness(
  direct: () => Response | Promise<Response>,
  replay: () => Response | Promise<Response>,
  url: string = TARGET,
): {
  f: ChallengeFetch;
  directExtras: (Record<string, string> | undefined)[];
  replayExtras: Record<string, string>[];
} {
  const directExtras: (Record<string, string> | undefined)[] = [];
  const replayExtras: Record<string, string>[] = [];
  return {
    directExtras,
    replayExtras,
    f: {
      url,
      direct: async (extra) => {
        directExtras.push(extra);
        return direct();
      },
      replay: async (extra) => {
        replayExtras.push(extra);
        return replay();
      },
      replayTimeoutMs: 15_000,
    },
  };
}

function noReplay(): never {
  throw new Error("replay must not run on this path");
}

// A fetchImpl spy: the hook may only reach FlareSolverr through it, so an
// empty call list proves no solver contact.
function recordingFetch(): { fetchImpl: typeof fetch; calls: string[] } {
  const calls: string[] = [];
  const fetchImpl: typeof fetch = async (input) => {
    calls.push(String(input));
    throw new Error(`unexpected fetch in this test: ${String(input)}`);
  };
  return { fetchImpl, calls };
}

function solvedSolution(): Record<string, unknown> {
  return {
    status: 200,
    response: "<html>ignored</html>",
    cookies: [
      { name: "__cf_bm", value: "x" },
      { name: "cf_clearance", value: "tok123" },
    ],
    userAgent: WIRED_UA,
  };
}

function flareOk(solution: Record<string, unknown>): Record<string, unknown> {
  return { status: "ok", message: "Challenge solved!", solution };
}

// Asserts the one solve request the hook must put on the wire.
function assertSolveRequest(
  fixtureLog: { method: string; url: string; body: string }[],
  expectedUrl: string,
): void {
  assert.equal(fixtureLog.length, 1, "expected exactly one flaresolverr call");
  const call = fixtureLog[0];
  assert.ok(call !== undefined);
  assert.equal(call.method, "POST");
  assert.equal(call.url, "/v1");
  assert.deepEqual(JSON.parse(call.body), {
    cmd: "request.get",
    url: expectedUrl,
    maxTimeout: 60_000,
  });
}

// --- 1. classifier pins ---

test("isChallengeResponse pins Cloudflare challenge classification", () => {
  assert.equal(isChallengeResponse(403, "text/html", BLOCK_PAGE), true);
  assert.equal(
    isChallengeResponse(403, "application/json", '{"error":"denied"}'),
    false,
  );
  assert.equal(isChallengeResponse(200, "text/html", BLOCK_PAGE), false);
  assert.equal(isChallengeResponse(503, "", "<!DOCTYPE html><html>"), true);
  assert.equal(isChallengeResponse(403, "", '  <html lang="en">'), true);
  assert.equal(isChallengeResponse(401, "text/html", BLOCK_PAGE), false);
  assert.equal(
    isChallengeResponse(403, "application/json", BLOCK_PAGE),
    false,
    "a JSON content type is never a challenge, whatever the body",
  );
});

// --- 2/3. classifier properties (trust boundary) ---

test("property: JSON bodies with JSON content types are never challenges", () => {
  fc.assert(
    fc.property(fc.json(), (value) => {
      const body = JSON.stringify(value);
      for (const contentType of [
        "application/json",
        "application/vnd.api+json",
      ]) {
        for (const status of [200, 401, 403, 429, 500, 503]) {
          assert.equal(
            isChallengeResponse(status, contentType, body),
            false,
            `status=${status} ct=${contentType} classified a JSON body`,
          );
        }
      }
    }),
  );
});

test("property: challenge classification implies the status and html invariants", () => {
  fc.assert(
    fc.property(
      fc.string(),
      fc.constantFrom("", "text/html", "application/json"),
      fc.constantFrom(200, 403, 503),
      (body, contentType, status) => {
        const challenge = isChallengeResponse(status, contentType, body);
        if (challenge) {
          assert.ok(
            status === 403 || status === 503,
            `challenged at status ${status}`,
          );
          const trimmed = body.trim();
          assert.ok(
            contentType === "text/html" ||
              /^<!doctype\s+html/i.test(trimmed) ||
              /^<html[\s>]/i.test(trimmed),
            `challenged without html signals: ct=${contentType}`,
          );
        }
        if (contentType === "application/json") {
          try {
            JSON.parse(body);
            assert.equal(
              challenge,
              false,
              "a JSON-parsable body with a JSON content type is never a challenge",
            );
          } catch {
            // not JSON-parsable: the implication above does not apply
          }
        }
        if (status === 403 && contentType === "text/html") {
          assert.equal(
            challenge,
            true,
            "403 + text/html is always a challenge",
          );
        }
      },
    ),
  );
});

// --- 4/5. env opt-in passthrough ---

test("env unset keeps the direct passthrough byte-identical", async () => {
  resetTpdbChallengeState();
  const restore = setEnv({ VELVARR_TPDB_FLARESOLVER_URL: undefined });
  try {
    const { fetchImpl, calls } = recordingFetch();
    const direct = jsonReplay({ passthrough: true });
    const { f, directExtras } = hookHarness(() => direct, noReplay);
    const result = await tpdbChallengeFetch(f, { fetchImpl });
    assert.equal(result, direct, "the direct response object comes back as-is");
    assert.deepEqual(directExtras, [undefined], "no extra headers injected");
    assert.deepEqual(calls, [], "no flaresolverr contact");
  } finally {
    restore();
  }
});

test("env set with a direct 200 never contacts flaresolverr", async () => {
  resetTpdbChallengeState();
  const restore = setEnv({
    VELVARR_TPDB_FLARESOLVER_URL: "http://127.0.0.1:59999",
  });
  try {
    const { fetchImpl, calls } = recordingFetch();
    const direct = jsonReplay({ ok: true });
    const { f, directExtras } = hookHarness(() => direct, noReplay);
    const result = await tpdbChallengeFetch(f, { fetchImpl });
    assert.equal(result, direct);
    assert.deepEqual(directExtras, [undefined]);
    assert.deepEqual(calls, []);
  } finally {
    restore();
  }
});

// The FlareSolverr product name spells FLARESOLVERR (VELV-358): a plausible
// typo of the variable name must not silently disable the hook, so the
// product spelling is an alias that applies only when the primary is unset.
test("the product spelling VELVARR_TPDB_FLARESOLVERR_URL opts in alone", async () => {
  resetTpdbChallengeState();
  const flare = await startFixture((_req, res) => {
    sendJson(res, 200, flareOk(solvedSolution()));
  });
  const restore = setEnv({ VELVARR_TPDB_FLARESOLVERR_URL: flare.origin });
  try {
    const replayResponse = jsonReplay({ data: [1] });
    const { f, directExtras, replayExtras } = hookHarness(
      () => challengeResponse(),
      () => replayResponse,
    );
    const result = await tpdbChallengeFetch(f);
    assert.equal(result, replayResponse, "the replay response is served");
    assert.deepEqual(directExtras, [undefined], "first call has no cache yet");
    assert.deepEqual(replayExtras, [
      { cookie: "cf_clearance=tok123", "user-agent": WIRED_UA },
    ]);
    assertSolveRequest(flare.log, TARGET);
  } finally {
    restore();
    await flare.close();
  }
});

test("the primary URL wins over the alias when both are set", async () => {
  resetTpdbChallengeState();
  const flare = await startFixture((_req, res) => {
    sendJson(res, 200, flareOk(solvedSolution()));
  });
  const restore = setEnv({
    VELVARR_TPDB_FLARESOLVER_URL: flare.origin,
    // A closed port: an alias-wins bug would fail the solve and serve the
    // original challenge instead of the replay.
    VELVARR_TPDB_FLARESOLVERR_URL: "http://127.0.0.1:59999",
  });
  try {
    const replayResponse = jsonReplay({ data: [1] });
    const { f } = hookHarness(
      () => challengeResponse(),
      () => replayResponse,
    );
    const result = await tpdbChallengeFetch(f);
    assert.equal(result, replayResponse, "the primary served the replay");
    assertSolveRequest(flare.log, TARGET);
  } finally {
    restore();
    await flare.close();
  }
});

// --- 6. the happy solve/replay path ---

test("challenge solves through flaresolverr and the replay serves", async () => {
  resetTpdbChallengeState();
  const flare = await startFixture((_req, res) => {
    sendJson(res, 200, flareOk(solvedSolution()));
  });
  const restore = setEnv({ VELVARR_TPDB_FLARESOLVER_URL: flare.origin });
  try {
    const replayResponse = jsonReplay({ data: [1] });
    const { f, directExtras, replayExtras } = hookHarness(
      () => challengeResponse(),
      () => replayResponse,
    );
    const result = await tpdbChallengeFetch(f);
    assert.equal(result, replayResponse, "the replay response is served");
    assert.deepEqual(directExtras, [undefined], "first call has no cache yet");
    assert.deepEqual(replayExtras, [
      { cookie: "cf_clearance=tok123", "user-agent": WIRED_UA },
    ]);
    assertSolveRequest(flare.log, TARGET);
  } finally {
    restore();
    await flare.close();
  }
});

// --- 7/8. single-flight ---

test("concurrent challenges share one flaresolverr solve", async () => {
  resetTpdbChallengeState();
  const flare = await startFixture((_req, res) => {
    // Real-delay exception: the 30 ms hold opens the join window on a live
    // socket so the second concurrent caller is proven to await the
    // in-flight solve; the test never sleeps on it, it awaits Promise.all.
    setTimeout(() => sendJson(res, 200, flareOk(solvedSolution())), 30);
  });
  const restore = setEnv({ VELVARR_TPDB_FLARESOLVER_URL: flare.origin });
  try {
    const { f, replayExtras } = hookHarness(
      () => challengeResponse(),
      () => jsonReplay({ ok: true }),
    );
    const [r1, r2] = await Promise.all([
      tpdbChallengeFetch(f),
      tpdbChallengeFetch(f),
    ]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.deepEqual(await r1.json(), { ok: true });
    assert.deepEqual(await r2.json(), { ok: true });
    assert.notEqual(r1, r2, "each caller gets its own replay response");
    assert.equal(replayExtras.length, 2);
    assert.equal(flare.log.length, 1, "both callers await one solve");
  } finally {
    restore();
    await flare.close();
  }
});

test("expired clearance refreshes with one shared solve for concurrent callers", async () => {
  resetTpdbChallengeState();
  let clock = 1_000;
  const flare = await startFixture((_req, res) => {
    sendJson(res, 200, flareOk(solvedSolution()));
  });
  const restore = setEnv({ VELVARR_TPDB_FLARESOLVER_URL: flare.origin });
  try {
    const { f, directExtras, replayExtras } = hookHarness(
      () => challengeResponse(),
      () => jsonReplay({ ok: true }),
    );
    const first = await tpdbChallengeFetch(f, { now: () => clock });
    assert.equal(first.status, 200);
    assert.equal(flare.log.length, 1);
    clock = 1_000 + 900_001; // past the default 15 min TTL
    const [r1, r2] = await Promise.all([
      tpdbChallengeFetch(f, { now: () => clock }),
      tpdbChallengeFetch(f, { now: () => clock }),
    ]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.deepEqual(
      directExtras,
      [undefined, undefined, undefined],
      "expired clearance is never sent as if live",
    );
    assert.equal(replayExtras.length, 3);
    assert.equal(
      flare.log.length,
      2,
      "one refreshed solve shared by both expired callers",
    );
  } finally {
    restore();
    await flare.close();
  }
});

test("a challenge landing after a cached clearance retries before another solve", async () => {
  resetTpdbChallengeState();
  const flare = await startFixture((_req, res) => {
    sendJson(res, 200, flareOk(solvedSolution()));
  });
  const restore = setEnv({ VELVARR_TPDB_FLARESOLVER_URL: flare.origin });
  try {
    const f1 = hookHarness(
      () => challengeResponse(),
      () => jsonReplay({ caller: 1 }),
    );
    let p1!: Promise<Response>;
    const f2 = hookHarness(
      async () => {
        // Await the real signal: caller 2's direct challenge lands only
        // after caller 1 is fully served, so the clearance is already
        // cached when caller 2 confirms its challenge.
        await p1;
        return challengeResponse();
      },
      () => jsonReplay({ caller: 2 }),
    );
    p1 = tpdbChallengeFetch(f1.f);
    const p2 = tpdbChallengeFetch(f2.f);
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.status, 200);
    assert.deepEqual(await r1.json(), { caller: 1 });
    assert.equal(r2.status, 200);
    assert.deepEqual(await r2.json(), { caller: 2 });
    assert.equal(
      flare.log.length,
      1,
      "the overlapping caller retries with the fresh cache instead of solving again",
    );
    assert.deepEqual(f1.replayExtras, [
      { cookie: "cf_clearance=tok123", "user-agent": WIRED_UA },
    ]);
    assert.deepEqual(f2.directExtras, [undefined]);
    assert.deepEqual(f2.replayExtras, [
      { cookie: "cf_clearance=tok123", "user-agent": WIRED_UA },
    ]);
  } finally {
    restore();
    await flare.close();
  }
});

test("a reused clearance that fails its replay is replaced by one fresh solve", async () => {
  resetTpdbChallengeState();
  let solveCount = 0;
  const flare = await startFixture((_req, res) => {
    solveCount++;
    // Non-JSON solve body: the last-resort path can never mask the outcome.
    const solution = solvedSolution();
    solution.response = `<html>solve ${solveCount}</html>`;
    sendJson(res, 200, flareOk(solution));
  });
  const restore = setEnv({ VELVARR_TPDB_FLARESOLVER_URL: flare.origin });
  try {
    // Caller 1 solves and serves, caching C1.
    const f1 = hookHarness(
      () => challengeResponse(),
      () => jsonReplay({ caller: 1 }),
    );
    let p1!: Promise<Response>;
    const f2 = hookHarness(
      async () => {
        // Caller 2's direct lands after C1 is cached but carries nothing,
        // so solveOnce must hand it the cached clearance (reuse) first.
        await p1;
        return challengeResponse();
      },
      () => challengeResponse(), // the reused clearance's replay fails
    );
    p1 = tpdbChallengeFetch(f1.f);
    const p2 = tpdbChallengeFetch(f2.f);
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.status, 200);
    assert.deepEqual(await r1.json(), { caller: 1 });
    assert.equal(r2.status, 403);
    assert.equal(await r2.text(), BLOCK_PAGE);
    assert.equal(
      solveCount,
      2,
      "the failed reuse is replaced by exactly one fresh solve",
    );
    assert.equal(
      f2.replayExtras.length,
      2,
      "caller 2 tried the reused clearance before the fresh solve",
    );
  } finally {
    restore();
    await flare.close();
  }
});

// --- 9. solver failure falls back to the original challenge ---

async function assertSolverFailure(
  flareHandler: (res: ServerResponse) => void,
): Promise<void> {
  resetTpdbChallengeState();
  const flare = await startFixture((_req, res) => {
    flareHandler(res);
  });
  const restore = setEnv({ VELVARR_TPDB_FLARESOLVER_URL: flare.origin });
  try {
    const { f, replayExtras } = hookHarness(
      () => challengeResponse(),
      noReplay,
    );
    for (let call = 1; call <= 2; call++) {
      const result = await tpdbChallengeFetch(f);
      assert.equal(result.status, 403);
      assert.equal(await result.text(), BLOCK_PAGE);
      assert.equal(result.headers.get("content-type"), "text/html");
      assert.deepEqual(replayExtras, []);
      assert.equal(
        flare.log.length,
        call,
        "a failed solve is never negatively cached",
      );
    }
  } finally {
    restore();
    await flare.close();
  }
}

test("flaresolverr HTTP 500 returns the original challenge and retries next call", async () => {
  await assertSolverFailure((res) => {
    sendJson(res, 500, { error: "solve worker died" });
  });
});

test("flaresolverr error envelope returns the original challenge and retries next call", async () => {
  await assertSolverFailure((res) => {
    sendJson(res, 200, {
      status: "error",
      message:
        "Error solving the challenge. Cloudflare has blocked this request.",
    });
  });
});

// --- 10/11. last-resort solved body ---

test("replay still challenged serves the solved JSON body as a last resort", async () => {
  resetTpdbChallengeState();
  const solution = solvedSolution();
  solution.response = '{"a":1}';
  const flare = await startFixture((_req, res) => {
    sendJson(res, 200, flareOk(solution));
  });
  const restore = setEnv({ VELVARR_TPDB_FLARESOLVER_URL: flare.origin });
  try {
    const { f, replayExtras } = hookHarness(
      () => challengeResponse(),
      () => challengeResponse(), // replay is challenged again
    );
    const result = await tpdbChallengeFetch(f);
    assert.equal(result.status, 200);
    assert.equal(result.headers.get("content-type"), "application/json");
    assert.deepEqual(await result.json(), { a: 1 });
    assert.equal(replayExtras.length, 1);
    assert.equal(flare.log.length, 1);
  } finally {
    restore();
    await flare.close();
  }
});

test("replay still challenged with an HTML solve body returns the replay challenge", async () => {
  resetTpdbChallengeState();
  const flare = await startFixture((_req, res) => {
    sendJson(res, 200, flareOk(solvedSolution())); // response is "<html>ignored</html>"
  });
  const restore = setEnv({ VELVARR_TPDB_FLARESOLVER_URL: flare.origin });
  try {
    const { f, replayExtras } = hookHarness(
      () => challengeResponse(),
      () => challengeResponse(),
    );
    const result = await tpdbChallengeFetch(f);
    assert.equal(result.status, 403);
    assert.equal(await result.text(), BLOCK_PAGE);
    assert.equal(replayExtras.length, 1);
    assert.equal(flare.log.length, 1);
  } finally {
    restore();
    await flare.close();
  }
});

// --- 12. malformed solutions are failed solves ---

async function assertBrokenSolution(
  solution: Record<string, unknown>,
): Promise<void> {
  resetTpdbChallengeState();
  const flare = await startFixture((_req, res) => {
    sendJson(res, 200, flareOk(solution));
  });
  const restore = setEnv({ VELVARR_TPDB_FLARESOLVER_URL: flare.origin });
  try {
    const { f, replayExtras } = hookHarness(
      () => challengeResponse(),
      noReplay,
    );
    const result = await tpdbChallengeFetch(f);
    assert.equal(result.status, 403);
    assert.equal(await result.text(), BLOCK_PAGE);
    assert.deepEqual(replayExtras, []);
    assert.equal(flare.log.length, 1);
  } finally {
    restore();
    await flare.close();
  }
}

test("solve without a cf_clearance cookie fails back to the original challenge", async () => {
  await assertBrokenSolution({
    status: 200,
    response: "<html>ignored</html>",
    cookies: [{ name: "__cf_bm", value: "x" }],
    userAgent: WIRED_UA,
  });
});

test("solve without a userAgent fails back to the original challenge", async () => {
  await assertBrokenSolution({
    status: 200,
    response: "<html>ignored</html>",
    cookies: [{ name: "cf_clearance", value: "tok123" }],
    userAgent: "",
  });
});

test("a shared solve body is never served for another URL of the origin", async () => {
  resetTpdbChallengeState();
  const flare = await startFixture((_req, res, body) => {
    // Echo the solved URL: the body belongs to exactly one URL, so serving
    // it for a different URL would answer page A's JSON for page B.
    const solution = solvedSolution();
    solution.response = JSON.stringify({ page: String(JSON.parse(body).url) });
    sendJson(res, 200, flareOk(solution));
  });
  const restore = setEnv({ VELVARR_TPDB_FLARESOLVER_URL: flare.origin });
  try {
    const a = hookHarness(
      () => challengeResponse(),
      () => challengeResponse(), // replays stay challenged: last-resort path
      `${TARGET}/a`,
    );
    const b = hookHarness(
      () => challengeResponse(),
      () => challengeResponse(),
      `${TARGET}/b`,
    );
    const [resultA, resultB] = await Promise.all([
      tpdbChallengeFetch(a.f),
      tpdbChallengeFetch(b.f),
    ]);
    assert.equal(flare.log.length, 1, "one shared solve for the origin");
    const solveLog = flare.log[0];
    assert.ok(solveLog !== undefined);
    const solveUrl = String(JSON.parse(solveLog.body).url);
    const winner = solveUrl === `${TARGET}/a` ? resultA : resultB;
    const loser = winner === resultA ? resultB : resultA;
    assert.equal(winner.status, 200);
    assert.deepEqual(await winner.json(), { page: solveUrl });
    assert.equal(winner.headers.get("content-type"), "application/json");
    assert.equal(loser.status, 403, "the other URL keeps its own challenge");
    assert.equal(await loser.text(), BLOCK_PAGE);
    assert.equal(loser.headers.get("content-type"), "text/html");
  } finally {
    restore();
    await flare.close();
  }
});

// --- 12b. garbage-URL warning is once-only (VELV-357 killer) ---
// Must run before the section-13 garbage test: the module's warning flag is
// once-only state with no reset, so this test spends it deliberately.
test("a garbage flaresolverr URL warns exactly once", async (t) => {
  resetTpdbChallengeState();
  const { warns } = captureConsole(t);
  const restore = setEnv({});
  try {
    const { f } = hookHarness(() => jsonReplay({ ok: true }), noReplay);
    process.env.VELVARR_TPDB_FLARESOLVER_URL = "not-a-url";
    assert.equal((await tpdbChallengeFetch(f)).status, 200);
    process.env.VELVARR_TPDB_FLARESOLVER_URL = "also-not-a-url";
    assert.equal((await tpdbChallengeFetch(f)).status, 200);
    delete process.env.VELVARR_TPDB_FLARESOLVER_URL;
    assert.equal((await tpdbChallengeFetch(f)).status, 200);
    assert.deepEqual(warns, [
      "[tpdb] VELVARR_TPDB_FLARESOLVER_URL is not a valid URL; FlareSolverr handling is disabled",
    ]);
  } finally {
    restore();
  }
});

// --- 13. garbage env ---

test("a garbage flaresolverr URL disables the hook", async () => {
  resetTpdbChallengeState();
  const restore = setEnv({ VELVARR_TPDB_FLARESOLVER_URL: "not-a-url" });
  try {
    const { fetchImpl, calls } = recordingFetch();
    const direct = jsonReplay({ passthrough: true });
    const { f, directExtras } = hookHarness(() => direct, noReplay);
    const result = await tpdbChallengeFetch(f, { fetchImpl });
    assert.equal(result, direct);
    assert.deepEqual(directExtras, [undefined]);
    assert.deepEqual(calls, []);
  } finally {
    restore();
  }
});

// --- 14. http.ts wiring ---

test("http.ts wiring solves TPDB challenges and gates by service", async () => {
  resetTpdbChallengeState();
  let tpdbHits = 0;
  const tpdb = await startFixture((_req, res) => {
    tpdbHits += 1;
    if (tpdbHits === 1) {
      sendBytes(res, 403, BLOCK_PAGE, "text/html");
      return;
    }
    sendJson(res, 200, { data: [1, 2] });
  });
  const flare = await startFixture((_req, res) => {
    sendJson(
      res,
      200,
      flareOk({
        status: 200,
        response: "<html>ignored</html>",
        cookies: [{ name: "cf_clearance", value: "wired123" }],
        userAgent: WIRED_UA,
      }),
    );
  });
  const jelly = await startFixture((_req, res) => {
    sendBytes(res, 403, BLOCK_PAGE, "text/html");
  });
  const restore = setEnv({
    VELVARR_TPDB_FLARESOLVER_URL: flare.origin,
    TPDB_BASE_URL: tpdb.origin,
  });
  try {
    const bytes = await requestJsonBytes(tpdb.origin, "/x", "fixture-key-1", {
      service: "tpdb",
    });
    assert.deepEqual(JSON.parse(new TextDecoder().decode(bytes)), {
      data: [1, 2],
    });
    assert.equal(tpdb.log.length, 2, "direct challenge, then the replay");
    assertSolveRequest(flare.log, `${tpdb.origin}/x`);

    const first = tpdb.log[0];
    assert.ok(first !== undefined);
    assert.equal(first.headers.cookie, undefined, "no cache on the first call");

    const replayReq = tpdb.log[1];
    assert.ok(replayReq !== undefined);
    assert.equal(replayReq.headers.cookie, "cf_clearance=wired123");
    assert.equal(replayReq.headers["user-agent"], WIRED_UA);
    assert.equal(replayReq.headers.authorization, "Bearer fixture-key-1");

    await assert.rejects(
      requestJsonBytes(jelly.origin, "/x", "jelly-token", {
        service: "jellyfin",
      }),
      appError(403, "upstream_forbidden"),
    );
    assert.equal(flare.log.length, 1, "flaresolverr stays TPDB-only");
    const jellyReq = jelly.log[0];
    assert.ok(jellyReq !== undefined);
    assert.equal(
      jellyReq.headers.cookie,
      undefined,
      "no cache headers for jellyfin",
    );
  } finally {
    restore();
    await tpdb.close();
    await flare.close();
    await jelly.close();
  }
});

// --- 15. cached clearance rides direct calls ---

test("a cached clearance rides direct calls without contacting flaresolverr", async () => {
  resetTpdbChallengeState();
  const flare = await startFixture((_req, res) => {
    sendJson(res, 200, flareOk(solvedSolution()));
  });
  const restore = setEnv({ VELVARR_TPDB_FLARESOLVER_URL: flare.origin });
  try {
    const cached = jsonReplay({ cached: true });
    let directCall = 0;
    const { f, directExtras, replayExtras } = hookHarness(
      () => (directCall++ === 0 ? challengeResponse() : cached),
      () => jsonReplay({ data: [1] }),
    );
    const first = await tpdbChallengeFetch(f);
    assert.equal(first.status, 200);
    assert.equal(flare.log.length, 1);

    const second = await tpdbChallengeFetch(f);
    assert.equal(second, cached, "the cached direct response is served as-is");
    assert.deepEqual(directExtras[1], {
      cookie: "cf_clearance=tok123",
      "user-agent": WIRED_UA,
    });
    assert.equal(replayExtras.length, 1, "no second replay");
    assert.equal(flare.log.length, 1, "no second solve");
  } finally {
    restore();
    await flare.close();
  }
});

// --- 16. beforeSolve: the rate-limit seam for new solves ---

test("beforeSolve runs once per new solve, never on a join or a reuse", async () => {
  resetTpdbChallengeState();
  const flare = await startFixture((_req, res) => {
    // Real-delay exception, as in the single-flight test: the 30 ms hold
    // opens the join window; the test awaits the callers, never the timer.
    setTimeout(() => sendJson(res, 200, flareOk(solvedSolution())), 30);
  });
  const restore = setEnv({ VELVARR_TPDB_FLARESOLVER_URL: flare.origin });
  try {
    // Each entry is the FlareSolverr call count when the hook ran, so a
    // hook that runs before its own solve records the solves so far.
    const hookRuns: number[] = [];
    const beforeSolve = () => {
      hookRuns.push(flare.log.length);
    };

    // Two concurrent challenges: one new solve, one join.
    const { f } = hookHarness(
      () => challengeResponse(),
      () => jsonReplay({ ok: true }),
    );
    const joined = await Promise.all([
      tpdbChallengeFetch({ ...f, beforeSolve }),
      tpdbChallengeFetch({ ...f, beforeSolve }),
    ]);
    assert.deepEqual(
      joined.map((res) => res.status),
      [200, 200],
    );
    assert.equal(flare.log.length, 1);
    assert.deepEqual(hookRuns, [0], "the joining caller runs no hook");

    // A challenge confirmed after a fresh clearance landed reuses it.
    resetTpdbChallengeState();
    let p1!: Promise<Response>;
    const f1 = hookHarness(
      () => challengeResponse(),
      () => jsonReplay({ caller: 1 }),
    );
    const f2 = hookHarness(
      async () => {
        await p1;
        return challengeResponse();
      },
      () => jsonReplay({ caller: 2 }),
    );
    p1 = tpdbChallengeFetch({ ...f1.f, beforeSolve });
    const p2 = tpdbChallengeFetch({ ...f2.f, beforeSolve });
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(flare.log.length, 2);
    assert.deepEqual(hookRuns, [0, 1], "the reusing caller runs no hook");

    // A cached clearance on the direct call needs no solve at all.
    const cached = hookHarness(() => jsonReplay({ cached: true }), noReplay);
    const served = await tpdbChallengeFetch({ ...cached.f, beforeSolve });
    assert.equal(served.status, 200);
    assert.deepEqual(hookRuns, [0, 1]);
  } finally {
    restore();
    await flare.close();
  }
});

test("a throwing beforeSolve rejects before flaresolverr is contacted", async () => {
  resetTpdbChallengeState();
  const flare = await startFixture((_req, res) => {
    sendJson(res, 200, flareOk(solvedSolution()));
  });
  const restore = setEnv({ VELVARR_TPDB_FLARESOLVER_URL: flare.origin });
  try {
    const { fetchImpl, calls } = recordingFetch();
    const refused = new Error("TPDB budget spent");
    const { f, replayExtras } = hookHarness(
      () => challengeResponse(),
      () => jsonReplay({ ok: true }),
    );
    await assert.rejects(
      tpdbChallengeFetch(
        {
          ...f,
          beforeSolve: () => {
            throw refused;
          },
        },
        { fetchImpl },
      ),
      (error) => error === refused,
    );
    assert.deepEqual(calls, [], "no flaresolverr contact");
    assert.deepEqual(replayExtras, [], "no replay");

    // The refusal leaves no in-flight solve behind: the next challenge
    // solves normally.
    const next = await tpdbChallengeFetch(f);
    assert.equal(next.status, 200);
    assert.equal(flare.log.length, 1);
  } finally {
    restore();
    await flare.close();
  }
});

// --- 17. a 429 that the solver reports is a rate limit, never a clearance ---

async function assertSolverRateLimited(
  headers: Record<string, string> | undefined,
  retryAfter: string | null,
): Promise<void> {
  resetTpdbChallengeState();
  // The envelope still carries a clearance; the hook must not use it.
  const solution: Record<string, unknown> = {
    ...solvedSolution(),
    status: 429,
    response: "",
  };
  if (headers !== undefined) solution.headers = headers;
  const flare = await startFixture((_req, res) => {
    sendJson(res, 200, flareOk(solution));
  });
  const restore = setEnv({ VELVARR_TPDB_FLARESOLVER_URL: flare.origin });
  try {
    const { f, directExtras, replayExtras } = hookHarness(
      () => challengeResponse(),
      noReplay,
    );
    for (let call = 1; call <= 2; call++) {
      const result = await tpdbChallengeFetch(f);
      assert.equal(result.status, 429);
      assert.equal(result.headers.get("retry-after"), retryAfter);
      assert.equal(await result.text(), "");
    }
    assert.deepEqual(replayExtras, [], "no replay");
    assert.deepEqual(
      directExtras,
      [undefined, undefined],
      "the next call carries no cached clearance",
    );
  } finally {
    restore();
    await flare.close();
  }
}

test("a solver-reported 429 returns 429 with its Retry-After and no replay", async () => {
  await assertSolverRateLimited({ "retry-after": "120" }, "120");
});

test("a solver-reported 429 without headers returns 429 without Retry-After", async () => {
  await assertSolverRateLimited(undefined, null);
});

// --- bundle-shared solve state (VELV-355) ---

// Next builds this module into more than one server chunk (the API routes and
// the instrumentation discovery loop), so one process holds several copies of
// this module. A query-string specifier imports a second copy of exactly that
// kind: a different module record, but the same globalThis. The clearance
// cache and the in-flight solve map must live on a shared registry there, or
// every bundle solves its own challenge.
function secondModuleCopy(): Promise<typeof ChallengeModule> {
  return import(
    new URL("../src/server/tpdb-flaresolverr.ts?copyB", import.meta.url).href
  ) as Promise<typeof ChallengeModule>;
}

function solutionWithToken(token: string): Record<string, unknown> {
  return {
    ...solvedSolution(),
    cookies: [
      { name: "__cf_bm", value: "x" },
      { name: "cf_clearance", value: token },
    ],
  };
}

test("a solve started by one module copy is joined by a second copy", async () => {
  resetTpdbChallengeState();
  const copyB = await secondModuleCopy();
  // Real-delay exception (suite precedent: "concurrent challenges share one
  // flaresolverr solve"): the 30 ms hold keeps copy A's solve genuinely in
  // flight on a live socket when copy B arrives — with an instant answer the
  // solve would complete first and copy B would exercise the cache-reuse path
  // instead of the join. The test awaits firstHit and the callers' promises;
  // it never sleeps on the delay.
  const firstHit = Promise.withResolvers<void>();
  let hits = 0;
  const flare = await startFixture((_req, res) => {
    const token = `tok${++hits}`;
    firstHit.resolve();
    setTimeout(() => sendJson(res, 200, flareOk(solutionWithToken(token))), 30);
  });
  const restore = setEnv({ VELVARR_TPDB_FLARESOLVER_URL: flare.origin });
  try {
    const a = hookHarness(
      () => challengeResponse(),
      () => jsonReplay({ from: "A" }),
    );
    const b = hookHarness(
      () => challengeResponse(),
      () => jsonReplay({ from: "B" }),
    );
    const charged: string[] = [];
    a.f.beforeSolve = () => charged.push("A");
    b.f.beforeSolve = () => charged.push("B");
    const joined = firstHit.promise.then(() => copyB.tpdbChallengeFetch(b.f));
    const ra = await tpdbChallengeFetch(a.f);
    const rb = await joined;
    assertSolveRequest(flare.log, TARGET);
    assert.equal(ra.status, 200);
    assert.equal(rb.status, 200);
    assert.deepEqual(await ra.json(), { from: "A" });
    assert.deepEqual(await rb.json(), { from: "B" });
    assert.deepEqual(
      a.replayExtras,
      [{ cookie: "cf_clearance=tok1", "user-agent": WIRED_UA }],
      "copy A replayed with its own solve's clearance",
    );
    assert.deepEqual(
      b.replayExtras,
      [{ cookie: "cf_clearance=tok1", "user-agent": WIRED_UA }],
      "copy B joined copy A's solve and replayed with its clearance",
    );
    assert.deepEqual(
      charged,
      ["A"],
      "a joined solve never charges the joiner's budget",
    );
  } finally {
    restore();
    await flare.close();
  }
});

test("a clearance cached by one module copy is reused by a second copy", async () => {
  resetTpdbChallengeState();
  const copyB = await secondModuleCopy();
  const flare = await startFixture((_req, res) => {
    sendJson(res, 200, flareOk(solutionWithToken("tok1")));
  });
  const restore = setEnv({ VELVARR_TPDB_FLARESOLVER_URL: flare.origin });
  try {
    const a = hookHarness(
      () => challengeResponse(),
      () => jsonReplay({ first: true }),
    );
    const ra = await tpdbChallengeFetch(a.f);
    assert.equal(ra.status, 200);
    assertSolveRequest(flare.log, TARGET);
    // Copy B faces the origin again: its first direct attempt must already
    // carry copy A's cached clearance, the origin accepts it, and no second
    // solve happens.
    const b = hookHarness(() => jsonReplay({ cached: true }), noReplay);
    const rb = await copyB.tpdbChallengeFetch(b.f);
    assert.equal(rb.status, 200);
    assert.deepEqual(await rb.json(), { cached: true });
    assert.deepEqual(
      b.directExtras,
      [{ cookie: "cf_clearance=tok1", "user-agent": WIRED_UA }],
      "copy B's first attempt carries copy A's cached clearance",
    );
    assert.deepEqual(
      b.replayExtras,
      [],
      "a cached clearance never contacts flaresolverr again",
    );
    assert.equal(flare.log.length, 1, "one solve across both copies");
  } finally {
    restore();
    await flare.close();
  }
});
