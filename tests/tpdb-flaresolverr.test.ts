// TPDB FlareSolverr hook: unit tests for the classifier and the
// challenge/solve/replay flow against fake loopback servers, plus the
// http.ts wiring (service gating, header injection, env opt-in).

import assert from "node:assert/strict";
import type { ServerResponse } from "node:http";
import { test, type TestContext } from "node:test";
import * as fc from "fast-check";

import {
  isChallengeResponse,
  resetTpdbChallengeState,
  tpdbChallengeFetch,
  type ChallengeFetch,
} from "../src/server/tpdb-flaresolverr.ts";
import type * as ChallengeModule from "../src/server/tpdb-flaresolverr.ts";
import { AppError, requestJsonBytes } from "../src/server/http.ts";
import { submitTpdbMovieMerge } from "../src/server/tpdb-merge.ts";
import {
  appError,
  assertNoHandlerErrors,
  pathOf,
  sendBytes,
  sendJson,
  startFixture,
} from "./fixture.ts";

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
  // The merge-target regression needs the whole credential chain.
  "TPDB_API_TOKEN",
  "TPDB_SITE_URL",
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
    assertNoHandlerErrors(flare);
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
      "[tpdb] VELVARR_TPDB_FLARESOLVER_URL (or its alias VELVARR_TPDB_FLARESOLVERR_URL) is not a valid URL; FlareSolverr handling is disabled",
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
// --- 18. mutation-killer pins: classifier edges (VELV-357) ---

test("classifier edges pin the JSON and html sniff boundaries", () => {
  assert.equal(
    isChallengeResponse(403, "application/vnd.api+json", "<!DOCTYPE html>"),
    false,
    "a +json content type is JSON whatever its vendor prefix",
  );
  assert.equal(
    isChallengeResponse(403, "", "<!doctypehtml>"),
    false,
    "the doctype sniff needs whitespace before html",
  );
  assert.equal(
    isChallengeResponse(403, "", "<htmlx>"),
    false,
    "the html sniff needs a separator after html",
  );
  assert.equal(
    isChallengeResponse(403, "", "junk <!DOCTYPE html>"),
    false,
    "the doctype sniff is anchored at the start",
  );
  assert.equal(
    isChallengeResponse(403, "", "<!DOCTYPE  html>"),
    true,
    "the doctype sniff takes any run of whitespace",
  );
});

// --- 19. mutation-killer pins: env parsing ---

test("an unset hook parses no URL and logs nothing", async (t) => {
  resetTpdbChallengeState();
  const { warns } = captureConsole(t);
  const restore = setEnv({});
  try {
    const { fetchImpl, calls } = recordingFetch();
    const direct = jsonReplay({ passthrough: true });
    const { f } = hookHarness(() => direct, noReplay);
    const result = await tpdbChallengeFetch(f, { fetchImpl });
    assert.equal(result, direct);
    assert.deepEqual(calls, [], "no flaresolverr contact");
    assert.deepEqual(warns, [], "an unset hook logs nothing");
  } finally {
    restore();
  }
});

test("an unset hook passes a challenge through untouched", async (t) => {
  resetTpdbChallengeState();
  const { warns } = captureConsole(t);
  const restore = setEnv({});
  try {
    const { fetchImpl, calls } = recordingFetch();
    const challenge = challengeResponse();
    const { f } = hookHarness(() => challenge, noReplay);
    const result = await tpdbChallengeFetch(f, { fetchImpl });
    assert.equal(result, challenge, "the challenge object comes back as-is");
    assert.deepEqual(calls, [], "no flaresolverr contact");
    assert.deepEqual(warns, [], "the disabled hook never announces a solve");
  } finally {
    restore();
  }
});

test("URLs with untrimmable whitespace still enable the hook", async () => {
  resetTpdbChallengeState();
  const flare = await startFixture((_req, res) => {
    sendJson(res, 200, flareOk(solvedSolution()));
  });
  // NBSP is whitespace for String.trim but not for the URL parser, so only
  // a trimmed value parses here.
  const restore = setEnv({
    VELVARR_TPDB_FLARESOLVER_URL: ` \u00a0${flare.origin}\u00a0 `,
  });
  try {
    const { f, replayExtras } = hookHarness(
      () => challengeResponse(),
      () => jsonReplay({ ok: true }),
    );
    const result = await tpdbChallengeFetch(f);
    assert.equal(result.status, 200);
    assert.equal(flare.log.length, 1, "the hook is enabled");
    assert.equal(replayExtras.length, 1);
  } finally {
    restore();
    await flare.close();
  }
});

// --- 20. mutation-killer pins: solver envelope and failure reasons ---

test("a solver fetch failure logs the sanitized reason", async (t) => {
  resetTpdbChallengeState();
  const { warns } = captureConsole(t);
  const restore = setEnv({ VELVARR_TPDB_FLARESOLVER_URL: "http://x.test" });
  try {
    const { f } = hookHarness(() => challengeResponse(), noReplay);
    const throwing = (message: string) => async () => {
      throw new Error(message);
    };
    const r1 = await tpdbChallengeFetch(f, {
      fetchImpl: throwing(" \u0007a\u0007b "),
    });
    assert.equal(r1.status, 403);
    assert.equal(await r1.text(), BLOCK_PAGE);
    assertSolveWarns(warns, "a b");
    warns.length = 0;
    const r2 = await tpdbChallengeFetch(f, {
      fetchImpl: throwing("x" + "A".repeat(210)),
    });
    assert.equal(r2.status, 403);
    assertSolveWarns(warns, `x${"A".repeat(199)}`);
  } finally {
    restore();
  }
});

test("a non-JSON solver envelope fails with a named reason", async (t) => {
  resetTpdbChallengeState();
  const { warns } = captureConsole(t);
  const flare = await startFixture((_req, res) => {
    sendBytes(res, 200, "not json", "text/plain");
  });
  const restore = setEnv({ VELVARR_TPDB_FLARESOLVER_URL: flare.origin });
  try {
    const { f } = hookHarness(() => challengeResponse(), noReplay);
    const result = await tpdbChallengeFetch(f);
    assert.equal(result.status, 403);
    assert.equal(await result.text(), BLOCK_PAGE);
    assertSolveWarns(warns, "flaresolverr returned a non-JSON envelope");
  } finally {
    restore();
    await flare.close();
  }
});

test("a JSON null envelope fails with the HTTP status reason", async (t) => {
  resetTpdbChallengeState();
  const { warns } = captureConsole(t);
  const flare = await startFixture((_req, res) => {
    sendBytes(res, 200, "null", "application/json");
  });
  const restore = setEnv({ VELVARR_TPDB_FLARESOLVER_URL: flare.origin });
  try {
    const { f } = hookHarness(() => challengeResponse(), noReplay);
    const result = await tpdbChallengeFetch(f);
    assert.equal(result.status, 403);
    assertSolveWarns(warns, "HTTP 200");
  } finally {
    restore();
    await flare.close();
  }
});

test("an empty envelope message falls back to the HTTP status", async (t) => {
  resetTpdbChallengeState();
  const { warns } = captureConsole(t);
  const flare = await startFixture((_req, res) => {
    sendJson(res, 200, { status: "ok", message: "" });
  });
  const restore = setEnv({ VELVARR_TPDB_FLARESOLVER_URL: flare.origin });
  try {
    const { f } = hookHarness(() => challengeResponse(), noReplay);
    const result = await tpdbChallengeFetch(f);
    assert.equal(result.status, 403);
    assertSolveWarns(warns, "HTTP 200");
  } finally {
    restore();
    await flare.close();
  }
});

test("an error envelope never solves even with a clearance", async (t) => {
  resetTpdbChallengeState();
  const { warns } = captureConsole(t);
  const flare = await startFixture((_req, res) => {
    sendJson(res, 200, {
      status: "error",
      message: "Cloudflare blocked",
      solution: solvedSolution(),
    });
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
    assert.deepEqual(replayExtras, [], "no replay for an error envelope");
    assertSolveWarns(warns, "Cloudflare blocked");
  } finally {
    restore();
    await flare.close();
  }
});

test("a missing solution fails with the envelope message", async (t) => {
  resetTpdbChallengeState();
  const { warns } = captureConsole(t);
  const flare = await startFixture((_req, res) => {
    sendJson(res, 200, { status: "ok", message: "no solution here" });
  });
  const restore = setEnv({ VELVARR_TPDB_FLARESOLVER_URL: flare.origin });
  try {
    const { f } = hookHarness(() => challengeResponse(), noReplay);
    const result = await tpdbChallengeFetch(f);
    assert.equal(result.status, 403);
    assertSolveWarns(warns, "no solution here");
  } finally {
    restore();
    await flare.close();
  }
});

test("the solve request posts JSON headers", async () => {
  resetTpdbChallengeState();
  const flare = await startFixture((_req, res) => {
    sendJson(res, 200, flareOk(solvedSolution()));
  });
  const restore = setEnv({ VELVARR_TPDB_FLARESOLVER_URL: flare.origin });
  try {
    const { f } = hookHarness(
      () => challengeResponse(),
      () => jsonReplay({ ok: true }),
    );
    const result = await tpdbChallengeFetch(f);
    assert.equal(result.status, 200);
    assert.equal(flare.log.length, 1);
    const solve = flare.log[0];
    assert.ok(solve !== undefined);
    assert.equal(solve.headers["content-type"], "application/json");
  } finally {
    restore();
    await flare.close();
  }
});

// --- 21. mutation-killer pins: the solver's own Retry-After ---

test("solver Retry-After headers match case-insensitively with strict types", async (t) => {
  const cases: { headers: unknown; retryAfter: string | null }[] = [
    { headers: null, retryAfter: null },
    { headers: { "RETRY-AFTER": "90" }, retryAfter: "90" },
    { headers: { "content-type": "x", "Retry-After": "30" }, retryAfter: "30" },
    { headers: { "Retry-After": { x: 1 } }, retryAfter: null },
  ];
  for (const c of cases) {
    resetTpdbChallengeState();
    const { warns } = captureConsole(t);
    const solution: Record<string, unknown> = {
      ...solvedSolution(),
      status: 429,
      response: "",
      headers: c.headers,
    };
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
      assert.equal(result.status, 429);
      assert.equal(result.headers.get("retry-after"), c.retryAfter);
      assert.deepEqual(replayExtras, [], "no replay");
      assert.equal(warns.length, 2);
      assert.match(
        warns[0] ?? "",
        /^\[tpdb\] cloudflare challenge \(HTTP 403 html\) on https:\/\/api\.theporndb\.net; engaging flaresolverr \(/,
      );
      assert.equal(
        warns[1] ?? "",
        "[tpdb] flaresolverr reported HTTP 429 from TPDB; no replay",
      );
    } finally {
      restore();
      await flare.close();
    }
  }
});

// --- 22. mutation-killer pins: solution validation ---

test("an empty cf_clearance cookie value is a failed solve", async (t) => {
  resetTpdbChallengeState();
  const { warns } = captureConsole(t);
  const flare = await startFixture((_req, res) => {
    sendJson(res, 200, {
      status: "ok",
      message: "Challenge solved!",
      solution: {
        ...solvedSolution(),
        cookies: [{ name: "cf_clearance", value: "" }],
      },
    });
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
    assertSolveWarns(warns, "flaresolverr returned no cf_clearance cookie");
  } finally {
    restore();
    await flare.close();
  }
});

test("a non-string userAgent is a failed solve", async (t) => {
  resetTpdbChallengeState();
  const { warns } = captureConsole(t);
  const flare = await startFixture((_req, res) => {
    sendJson(res, 200, {
      status: "ok",
      message: "Challenge solved!",
      solution: { ...solvedSolution(), userAgent: 42 },
    });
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
    assertSolveWarns(warns, "flaresolverr returned no userAgent");
  } finally {
    restore();
    await flare.close();
  }
});

test("a non-array cookies list fails back to the original challenge", async (t) => {
  resetTpdbChallengeState();
  const { warns } = captureConsole(t);
  const flare = await startFixture((_req, res) => {
    sendJson(res, 200, {
      status: "ok",
      message: "Challenge solved!",
      solution: { ...solvedSolution(), cookies: "nope" },
    });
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
    assertSolveWarns(warns, "flaresolverr returned no cf_clearance cookie");
  } finally {
    restore();
    await flare.close();
  }
});

test("a null cookie entry never matches cf_clearance", async () => {
  resetTpdbChallengeState();
  const flare = await startFixture((_req, res) => {
    sendJson(res, 200, {
      status: "ok",
      message: "Challenge solved!",
      solution: {
        ...solvedSolution(),
        cookies: [null, { name: "cf_clearance", value: "tok" }],
      },
    });
  });
  const restore = setEnv({ VELVARR_TPDB_FLARESOLVER_URL: flare.origin });
  try {
    const { f, replayExtras } = hookHarness(
      () => challengeResponse(),
      () => jsonReplay({ ok: true }),
    );
    const result = await tpdbChallengeFetch(f);
    assert.equal(result.status, 200);
    assert.deepEqual(replayExtras, [
      { cookie: "cf_clearance=tok", "user-agent": WIRED_UA },
    ]);
  } finally {
    restore();
    await flare.close();
  }
});

test("a non-string solver response is never served", async () => {
  resetTpdbChallengeState();
  const flare = await startFixture((_req, res) => {
    sendJson(res, 200, {
      status: "ok",
      message: "Challenge solved!",
      solution: { ...solvedSolution(), response: 123 },
    });
  });
  const restore = setEnv({ VELVARR_TPDB_FLARESOLVER_URL: flare.origin });
  try {
    const { f } = hookHarness(
      () => challengeResponse(),
      () => challengeResponse(),
    );
    const result = await tpdbChallengeFetch(f);
    assert.equal(result.status, 403);
    assert.equal(await result.text(), BLOCK_PAGE);
  } finally {
    restore();
    await flare.close();
  }
});

test("a zero solution status serves the body with status 200", async () => {
  resetTpdbChallengeState();
  const flare = await startFixture((_req, res) => {
    sendJson(res, 200, {
      status: "ok",
      message: "Challenge solved!",
      solution: { ...solvedSolution(), status: 0, response: '{"ok":1}' },
    });
  });
  const restore = setEnv({ VELVARR_TPDB_FLARESOLVER_URL: flare.origin });
  try {
    const { f } = hookHarness(
      () => challengeResponse(),
      () => challengeResponse(),
    );
    const result = await tpdbChallengeFetch(f);
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), { ok: 1 });
  } finally {
    restore();
    await flare.close();
  }
});

test("a solve without a response field never serves a body", async () => {
  resetTpdbChallengeState();
  const { response: _omitted, ...bare } = solvedSolution();
  const flare = await startFixture((_req, res) => {
    sendJson(res, 200, flareOk(bare));
  });
  const restore = setEnv({ VELVARR_TPDB_FLARESOLVER_URL: flare.origin });
  try {
    const { f } = hookHarness(
      () => challengeResponse(),
      () => challengeResponse(),
    );
    const result = await tpdbChallengeFetch(f);
    assert.equal(result.status, 403);
    assert.equal(await result.text(), BLOCK_PAGE);
  } finally {
    restore();
    await flare.close();
  }
});

// --- 23. mutation-killer pins: flow decisions and logs ---

test("the cached clearance logs one direct-serve line and only when cached", async (t) => {
  resetTpdbChallengeState();
  const { logs } = captureConsole(t);
  const flare = await startFixture((_req, res) => {
    sendJson(res, 200, flareOk(solvedSolution()));
  });
  const restore = setEnv({ VELVARR_TPDB_FLARESOLVER_URL: flare.origin });
  try {
    const first = hookHarness(
      () => challengeResponse(),
      () => jsonReplay({ c: 1 }),
    );
    assert.equal((await tpdbChallengeFetch(first.f)).status, 200);
    assert.deepEqual(logs, [
      "[tpdb] served https://api.theporndb.net via flaresolverr replay",
    ]);
    logs.length = 0;
    const second = hookHarness(() => jsonReplay({ cached: true }), noReplay);
    assert.equal((await tpdbChallengeFetch(second.f)).status, 200);
    assert.deepEqual(logs, [
      "[tpdb] served https://api.theporndb.net via direct (cached cf_clearance)",
    ]);
    resetTpdbChallengeState();
    logs.length = 0;
    const third = hookHarness(() => jsonReplay({ fresh: true }), noReplay);
    assert.equal((await tpdbChallengeFetch(third.f)).status, 200);
    assert.deepEqual(logs, [], "an uncached direct serve logs nothing");
  } finally {
    restore();
    await flare.close();
  }
});

test("the engaging warn and the replay log are pinned", async (t) => {
  resetTpdbChallengeState();
  const { warns, logs } = captureConsole(t);
  const flare = await startFixture((_req, res) => {
    sendJson(res, 200, flareOk(solvedSolution()));
  });
  const restore = setEnv({ VELVARR_TPDB_FLARESOLVER_URL: flare.origin });
  try {
    const { f } = hookHarness(
      () => challengeResponse(),
      () => jsonReplay({ ok: true }),
    );
    const result = await tpdbChallengeFetch(f);
    assert.equal(result.status, 200);
    assert.deepEqual(warns, [
      // host, never the href: the warn must not carry basic-auth userinfo
      // from VELVARR_TPDB_FLARESOLVER_URL (VELV-359 moved this pin from .href).
      `[tpdb] cloudflare challenge (HTTP 403 html) on https://api.theporndb.net; engaging flaresolverr (${new URL(flare.origin).host})`,
    ]);
    assert.deepEqual(logs, [
      "[tpdb] served https://api.theporndb.net via flaresolverr replay",
    ]);
  } finally {
    restore();
    await flare.close();
  }
});

test("a successful reuse logs the cached-direct line", async (t) => {
  resetTpdbChallengeState();
  const { logs } = captureConsole(t);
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
        await p1;
        return challengeResponse();
      },
      () => jsonReplay({ caller: 2 }),
    );
    p1 = tpdbChallengeFetch(f1.f);
    const p2 = tpdbChallengeFetch(f2.f);
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(flare.log.length, 1, "one shared solve");
    assert.deepEqual(logs, [
      "[tpdb] served https://api.theporndb.net via flaresolverr replay",
      "[tpdb] served https://api.theporndb.net via direct (cached cf_clearance)",
    ]);
  } finally {
    restore();
    await flare.close();
  }
});

test("the last-resort body log is pinned", async (t) => {
  resetTpdbChallengeState();
  const { logs } = captureConsole(t);
  const solution = solvedSolution();
  solution.response = '{"a":1}';
  const flare = await startFixture((_req, res) => {
    sendJson(res, 200, flareOk(solution));
  });
  const restore = setEnv({ VELVARR_TPDB_FLARESOLVER_URL: flare.origin });
  try {
    const { f } = hookHarness(
      () => challengeResponse(),
      () => challengeResponse(),
    );
    const result = await tpdbChallengeFetch(f);
    assert.equal(result.status, 200);
    assert.deepEqual(logs, [
      "[tpdb] served https://api.theporndb.net via flaresolverr body (replay challenged)",
    ]);
  } finally {
    restore();
    await flare.close();
  }
});

test("a JSON-content-type 403 on the first leg is passed through", async (t) => {
  resetTpdbChallengeState();
  const { warns } = captureConsole(t);
  const restore = setEnv({
    VELVARR_TPDB_FLARESOLVER_URL: "http://127.0.0.1:59999",
  });
  try {
    const { fetchImpl, calls } = recordingFetch();
    const direct = new Response("<html></html>", {
      status: 403,
      headers: { "content-type": "application/json" },
    });
    const { f, replayExtras } = hookHarness(() => direct, noReplay);
    const result = await tpdbChallengeFetch(f, { fetchImpl });
    assert.equal(result.status, 403);
    assert.equal(await result.text(), "<html></html>");
    assert.equal(result.headers.get("content-type"), "application/json");
    assert.deepEqual(calls, [], "no flaresolverr contact");
    assert.deepEqual(replayExtras, [], "no replay");
    assert.deepEqual(warns, [], "no challenge is announced");
  } finally {
    restore();
  }
});

test("a JSON-content-type replay is passed through without the solver body", async () => {
  resetTpdbChallengeState();
  const solution = solvedSolution();
  solution.response = '{"page":"a"}';
  const flare = await startFixture((_req, res) => {
    sendJson(res, 200, flareOk(solution));
  });
  const restore = setEnv({ VELVARR_TPDB_FLARESOLVER_URL: flare.origin });
  try {
    const replay = new Response("<html></html>", {
      status: 403,
      headers: { "content-type": "application/json" },
    });
    const { f } = hookHarness(
      () => challengeResponse(),
      () => replay,
    );
    const result = await tpdbChallengeFetch(f);
    assert.equal(result.status, 403);
    assert.equal(await result.text(), "<html></html>");
  } finally {
    restore();
    await flare.close();
  }
});

test("a clearance expiring exactly now is stale", async () => {
  resetTpdbChallengeState();
  let clock = 1_000;
  const flare = await startFixture((_req, res) => {
    sendJson(res, 200, flareOk(solvedSolution()));
  });
  const restore = setEnv({ VELVARR_TPDB_FLARESOLVER_URL: flare.origin });
  try {
    const opts = { now: () => clock, ttlMs: 5_000 };
    const f1 = hookHarness(
      () => challengeResponse(),
      () => jsonReplay({ c: 1 }),
    );
    assert.equal((await tpdbChallengeFetch(f1.f, opts)).status, 200);
    clock = 6_000;
    const f2 = hookHarness(
      () => challengeResponse(),
      () => jsonReplay({ c: 2 }),
    );
    const result = await tpdbChallengeFetch(f2.f, opts);
    assert.equal(result.status, 200);
    assert.equal(
      flare.log.length,
      2,
      "a clearance expiring exactly now solves again",
    );
    assert.deepEqual(
      f2.directExtras,
      [undefined],
      "the expired clearance rides nothing",
    );
  } finally {
    restore();
    await flare.close();
  }
});

test("a clearance that expires during the direct attempt is not reused", async () => {
  resetTpdbChallengeState();
  let clock = 1_000;
  const flare = await startFixture((_req, res) => {
    sendJson(res, 200, flareOk(solvedSolution()));
  });
  const restore = setEnv({ VELVARR_TPDB_FLARESOLVER_URL: flare.origin });
  try {
    const opts = { now: () => clock, ttlMs: 1_000 };
    const f1 = hookHarness(
      () => challengeResponse(),
      () => jsonReplay({ c: 1 }),
    );
    assert.equal((await tpdbChallengeFetch(f1.f, opts)).status, 200);
    const f2 = hookHarness(
      async () => {
        clock = 2_500;
        return challengeResponse();
      },
      () => jsonReplay({ c: 2 }),
    );
    const result = await tpdbChallengeFetch(f2.f, opts);
    assert.equal(result.status, 200);
    assert.equal(flare.log.length, 2, "an expired clearance is re-solved");
  } finally {
    restore();
    await flare.close();
  }
});

test("a reset during an in-flight solve makes the next challenge solve again", async () => {
  resetTpdbChallengeState();
  let solveCount = 0;
  const held = Promise.withResolvers<ServerResponse>();
  const flare = await startFixture((_req, res) => {
    solveCount += 1;
    if (solveCount === 2) {
      // Hold the solve in flight: resolve the signal, answer only later.
      held.resolve(res);
      return;
    }
    sendJson(res, 200, flareOk(solvedSolution()));
  });
  const restore = setEnv({ VELVARR_TPDB_FLARESOLVER_URL: flare.origin });
  try {
    const f1 = hookHarness(
      () => challengeResponse(),
      () => jsonReplay({ c: 1 }),
    );
    assert.equal((await tpdbChallengeFetch(f1.f)).status, 200);
    const f2 = hookHarness(
      () => challengeResponse(),
      () => jsonReplay({ c: 2 }),
    );
    const pending = tpdbChallengeFetch(f2.f);
    const heldRes = await held.promise; // the held solve request arrived
    resetTpdbChallengeState();
    // The next challenge starts after the reset and before the held solve
    // completes: it must start its own solve, not join the stale entry.
    const f3 = hookHarness(
      () => challengeResponse(),
      () => jsonReplay({ c: 3 }),
    );
    const r3 = tpdbChallengeFetch(f3.f);
    sendJson(heldRes, 200, flareOk(solvedSolution()));
    assert.equal((await pending).status, 200);
    assert.equal((await r3).status, 200);
    assert.equal(
      solveCount,
      3,
      "a reset during a solve makes the next challenge solve again",
    );
  } finally {
    restore();
    await flare.close();
  }
});

test("a failed reuse discards the retry body", async () => {
  resetTpdbChallengeState();
  let solveCount = 0;
  const flare = await startFixture((_req, res) => {
    solveCount += 1;
    const solution = solvedSolution();
    solution.response = `<html>solve ${solveCount}</html>`;
    sendJson(res, 200, flareOk(solution));
  });
  const restore = setEnv({ VELVARR_TPDB_FLARESOLVER_URL: flare.origin });
  try {
    const f1 = hookHarness(
      () => challengeResponse(),
      () => jsonReplay({ caller: 1 }),
    );
    let p1!: Promise<Response>;
    const retry = challengeResponse();
    let replayCalls = 0;
    const f2 = hookHarness(
      async () => {
        await p1;
        return challengeResponse();
      },
      () => {
        replayCalls += 1;
        return replayCalls === 1 ? retry : challengeResponse();
      },
    );
    p1 = tpdbChallengeFetch(f1.f);
    const p2 = tpdbChallengeFetch(f2.f);
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 403);
    assert.equal(solveCount, 2);
    await assert.rejects(
      retry.text(),
      /unusable/,
      "the failed retry body was discarded",
    );
  } finally {
    restore();
    await flare.close();
  }
});

test("a retry response without a body is discarded without error", async () => {
  resetTpdbChallengeState();
  let solveCount = 0;
  const flare = await startFixture((_req, res) => {
    solveCount += 1;
    const solution = solvedSolution();
    solution.response = `<html>solve ${solveCount}</html>`;
    sendJson(res, 200, flareOk(solution));
  });
  const restore = setEnv({ VELVARR_TPDB_FLARESOLVER_URL: flare.origin });
  try {
    const f1 = hookHarness(
      () => challengeResponse(),
      () => jsonReplay({ caller: 1 }),
    );
    let p1!: Promise<Response>;
    let replayCalls = 0;
    const f2 = hookHarness(
      async () => {
        await p1;
        return challengeResponse();
      },
      () => {
        replayCalls += 1;
        return replayCalls === 1
          ? new Response(null, {
              status: 403,
              headers: { "content-type": "text/html" },
            })
          : challengeResponse();
      },
    );
    p1 = tpdbChallengeFetch(f1.f);
    const p2 = tpdbChallengeFetch(f2.f);
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 403);
    assert.equal(solveCount, 2);
  } finally {
    restore();
    await flare.close();
  }
});

test("a 503 on the reused replay is a failure, not a serve", async () => {
  resetTpdbChallengeState();
  let solveCount = 0;
  const flare = await startFixture((_req, res) => {
    solveCount += 1;
    const solution = solvedSolution();
    solution.response = `<html>solve ${solveCount}</html>`;
    sendJson(res, 200, flareOk(solution));
  });
  const restore = setEnv({ VELVARR_TPDB_FLARESOLVER_URL: flare.origin });
  try {
    const f1 = hookHarness(
      () => challengeResponse(),
      () => jsonReplay({ caller: 1 }),
    );
    let p1!: Promise<Response>;
    let replayCalls = 0;
    const f2 = hookHarness(
      async () => {
        await p1;
        return challengeResponse();
      },
      () => {
        replayCalls += 1;
        return replayCalls === 1
          ? new Response(BLOCK_PAGE, {
              status: 503,
              headers: { "content-type": "text/html" },
            })
          : jsonReplay({ caller: 2 });
      },
    );
    p1 = tpdbChallengeFetch(f1.f);
    const p2 = tpdbChallengeFetch(f2.f);
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200, "the fresh solve's replay serves");
    assert.equal(solveCount, 2, "the 503 replay is replaced by a fresh solve");
    assert.equal(f2.replayExtras.length, 2);
  } finally {
    restore();
    await flare.close();
  }
});

test("a 503 after a fresh solve is still a challenge", async () => {
  resetTpdbChallengeState();
  const solution = solvedSolution();
  solution.response = '{"a":1}';
  const flare = await startFixture((_req, res) => {
    sendJson(res, 200, flareOk(solution));
  });
  const restore = setEnv({ VELVARR_TPDB_FLARESOLVER_URL: flare.origin });
  try {
    const { f } = hookHarness(
      () => challengeResponse(),
      () =>
        new Response(BLOCK_PAGE, {
          status: 503,
          headers: { "content-type": "text/html" },
        }),
    );
    const result = await tpdbChallengeFetch(f);
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), { a: 1 });
  } finally {
    restore();
    await flare.close();
  }
});

test("a solver failure after a reuse returns the original challenge", async () => {
  resetTpdbChallengeState();
  let solveCount = 0;
  const flare = await startFixture((_req, res) => {
    solveCount += 1;
    if (solveCount === 2) {
      sendJson(res, 200, {
        status: "error",
        message: "solver died",
      });
      return;
    }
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
        await p1;
        return challengeResponse();
      },
      () => challengeResponse(),
    );
    p1 = tpdbChallengeFetch(f1.f);
    const p2 = tpdbChallengeFetch(f2.f);
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 403);
    assert.equal(await r2.text(), BLOCK_PAGE);
    assert.equal(solveCount, 2);
    assert.equal(
      f2.replayExtras.length,
      1,
      "no second replay after the failed fresh solve",
    );
  } finally {
    restore();
    await flare.close();
  }
});

test("a fresh solve that the solver rate-limits is returned as a 429", async () => {
  resetTpdbChallengeState();
  let solveCount = 0;
  const flare = await startFixture((_req, res) => {
    solveCount += 1;
    if (solveCount === 2) {
      sendJson(res, 200, {
        status: "ok",
        message: "Challenge solved!",
        solution: {
          ...solvedSolution(),
          status: 429,
          response: "",
          headers: { "Retry-After": "60" },
        },
      });
      return;
    }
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
        await p1;
        return challengeResponse();
      },
      () => challengeResponse(),
    );
    p1 = tpdbChallengeFetch(f1.f);
    const p2 = tpdbChallengeFetch(f2.f);
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 429);
    assert.equal(r2.headers.get("retry-after"), "60");
    assert.equal(solveCount, 2);
    assert.equal(
      f2.replayExtras.length,
      1,
      "the solver's 429 is never replayed",
    );
  } finally {
    restore();
    await flare.close();
  }
});

test("a 503 challenge on the first leg engages the solver and the replay serves", async (t) => {
  resetTpdbChallengeState();
  const { warns } = captureConsole(t);
  const flare = await startFixture((_req, res) => {
    sendJson(res, 200, flareOk(solvedSolution()));
  });
  const restore = setEnv({ VELVARR_TPDB_FLARESOLVER_URL: flare.origin });
  try {
    const { f, replayExtras } = hookHarness(
      () =>
        new Response(BLOCK_PAGE, {
          status: 503,
          headers: { "content-type": "text/html" },
        }),
      () => jsonReplay({ ok: true }),
    );
    const result = await tpdbChallengeFetch(f);
    assert.equal(result.status, 200);
    assert.equal(replayExtras.length, 1);
    assert.match(
      warns[0] ?? "",
      /^\[tpdb\] cloudflare challenge \(HTTP 503 html\)/,
    );
  } finally {
    restore();
    await flare.close();
  }
});

// --- 18. solver error paths and passthroughs (VELV-356 mutation gap) ---
//
// Each test pins one guarded decision of the hook: a failing solve degrades
// to the original challenge and names the reason on console.warn, a
// non-challenge response passes through untouched, and the 503 retry paths
// either solve again or serve the response they were given.

// Asserts one captured warn names the reason; the hook emits several warns
// per call, so scan them all.
function assertWarned(warns: string[], needle: string): void {
  assert.ok(
    warns.some((message) => message.includes(needle)),
    `expected a warning containing ${JSON.stringify(needle)}, got: ` +
      JSON.stringify(warns),
  );
}

// The solver's ok envelope as fetchImpl would answer it.
function solverEnvelope(solution: Record<string, unknown>): Response {
  return new Response(JSON.stringify(flareOk(solution)), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

// A 503 challenge page, as TPDB answers a replay whose clearance stopped
// working.
function challenged503(): Response {
  return new Response(BLOCK_PAGE, {
    status: 503,
    headers: { "content-type": "text/html" },
  });
}

test("an unreachable solver returns the original challenge and names the error", async (t) => {
  resetTpdbChallengeState();
  const restore = setEnv({
    VELVARR_TPDB_FLARESOLVER_URL: "http://127.0.0.1:59999",
  });
  const warns: string[] = [];
  const warn = t.mock.method(console, "warn", (...args: unknown[]) => {
    warns.push(args.map(String).join(" "));
  });
  try {
    let solverCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      solverCalls += 1;
      throw new Error("solver down");
    };
    const { f, replayExtras } = hookHarness(
      () => challengeResponse(),
      noReplay,
    );
    const result = await tpdbChallengeFetch(f, { fetchImpl });
    assert.equal(result.status, 403);
    assert.equal(result.headers.get("content-type"), "text/html");
    assert.equal(await result.text(), BLOCK_PAGE);
    assert.deepEqual(replayExtras, [], "no replay after a failed solve");
    assert.equal(solverCalls, 1, "exactly one solver attempt");
    assertWarned(
      warns,
      "flaresolverr fallback failed (solver down); mode=direct",
    );
  } finally {
    restore();
    warn.mock.restore();
  }
});

test("a non-Error solver rejection still names the reason", async (t) => {
  resetTpdbChallengeState();
  const restore = setEnv({
    VELVARR_TPDB_FLARESOLVER_URL: "http://127.0.0.1:59999",
  });
  const warns: string[] = [];
  const warn = t.mock.method(console, "warn", (...args: unknown[]) => {
    warns.push(args.map(String).join(" "));
  });
  try {
    let solverCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      solverCalls += 1;
      throw "boom";
    };
    const { f, replayExtras } = hookHarness(
      () => challengeResponse(),
      noReplay,
    );
    const result = await tpdbChallengeFetch(f, { fetchImpl });
    assert.equal(result.status, 403);
    assert.equal(result.headers.get("content-type"), "text/html");
    assert.equal(await result.text(), BLOCK_PAGE);
    assert.deepEqual(replayExtras, []);
    assert.equal(solverCalls, 1);
    assertWarned(warns, "flaresolverr fallback failed (boom); mode=direct");
  } finally {
    restore();
    warn.mock.restore();
  }
});

test("a non-JSON solver envelope fails back with a named reason", async (t) => {
  resetTpdbChallengeState();
  const restore = setEnv({
    VELVARR_TPDB_FLARESOLVER_URL: "http://127.0.0.1:59999",
  });
  const warns: string[] = [];
  const warn = t.mock.method(console, "warn", (...args: unknown[]) => {
    warns.push(args.map(String).join(" "));
  });
  try {
    let solverCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      solverCalls += 1;
      return new Response("<html>not json</html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    };
    const { f, replayExtras } = hookHarness(
      () => challengeResponse(),
      noReplay,
    );
    const result = await tpdbChallengeFetch(f, { fetchImpl });
    assert.equal(result.status, 403);
    assert.equal(result.headers.get("content-type"), "text/html");
    assert.equal(await result.text(), BLOCK_PAGE);
    assert.deepEqual(replayExtras, []);
    assert.equal(solverCalls, 1);
    assertWarned(warns, "flaresolverr returned a non-JSON envelope");
  } finally {
    restore();
    warn.mock.restore();
  }
});

test("a solve whose cookies are not an array fails back with a named reason", async (t) => {
  resetTpdbChallengeState();
  const restore = setEnv({
    VELVARR_TPDB_FLARESOLVER_URL: "http://127.0.0.1:59999",
  });
  const warns: string[] = [];
  const warn = t.mock.method(console, "warn", (...args: unknown[]) => {
    warns.push(args.map(String).join(" "));
  });
  try {
    const solution = solvedSolution();
    solution.cookies = "nope";
    let solverCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      solverCalls += 1;
      return solverEnvelope(solution);
    };
    const { f, replayExtras } = hookHarness(
      () => challengeResponse(),
      noReplay,
    );
    const result = await tpdbChallengeFetch(f, { fetchImpl });
    assert.equal(result.status, 403);
    assert.equal(result.headers.get("content-type"), "text/html");
    assert.equal(await result.text(), BLOCK_PAGE);
    assert.deepEqual(replayExtras, []);
    assert.equal(solverCalls, 1);
    assertWarned(warns, "flaresolverr returned no cf_clearance cookie");
  } finally {
    restore();
    warn.mock.restore();
  }
});

test("an empty cf_clearance value fails back and caches nothing", async (t) => {
  resetTpdbChallengeState();
  const restore = setEnv({
    VELVARR_TPDB_FLARESOLVER_URL: "http://127.0.0.1:59999",
  });
  const warns: string[] = [];
  const warn = t.mock.method(console, "warn", (...args: unknown[]) => {
    warns.push(args.map(String).join(" "));
  });
  try {
    const solution = solvedSolution();
    solution.cookies = [{ name: "cf_clearance", value: "" }];
    let solverCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      solverCalls += 1;
      return solverEnvelope(solution);
    };
    const { f, directExtras, replayExtras } = hookHarness(
      () => challengeResponse(),
      noReplay,
    );
    const first = await tpdbChallengeFetch(f, { fetchImpl });
    assert.equal(first.status, 403);
    assert.equal(first.headers.get("content-type"), "text/html");
    assert.equal(await first.text(), BLOCK_PAGE);
    const second = await tpdbChallengeFetch(f, { fetchImpl });
    assert.equal(second.status, 403);
    assert.equal(await second.text(), BLOCK_PAGE);
    assert.deepEqual(replayExtras, [], "no replay");
    assert.equal(solverCalls, 2, "the failed solve is never negatively cached");
    assert.deepEqual(
      directExtras,
      [undefined, undefined],
      "the next call carries no cached clearance",
    );
    assertWarned(warns, "flaresolverr returned no cf_clearance cookie");
  } finally {
    restore();
    warn.mock.restore();
  }
});

test("a solve without a userAgent property fails back and caches nothing", async (t) => {
  resetTpdbChallengeState();
  const restore = setEnv({
    VELVARR_TPDB_FLARESOLVER_URL: "http://127.0.0.1:59999",
  });
  const warns: string[] = [];
  const warn = t.mock.method(console, "warn", (...args: unknown[]) => {
    warns.push(args.map(String).join(" "));
  });
  try {
    // The cookie is fine; only the userAgent property is missing entirely.
    const solution: Record<string, unknown> = {
      status: 200,
      response: "<html>ignored</html>",
      cookies: [{ name: "cf_clearance", value: "tok123" }],
    };
    let solverCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      solverCalls += 1;
      return solverEnvelope(solution);
    };
    const { f, directExtras, replayExtras } = hookHarness(
      () => challengeResponse(),
      noReplay,
    );
    const first = await tpdbChallengeFetch(f, { fetchImpl });
    assert.equal(first.status, 403);
    assert.equal(first.headers.get("content-type"), "text/html");
    assert.equal(await first.text(), BLOCK_PAGE);
    const second = await tpdbChallengeFetch(f, { fetchImpl });
    assert.equal(second.status, 403);
    assert.equal(await second.text(), BLOCK_PAGE);
    assert.deepEqual(replayExtras, [], "no replay");
    assert.equal(solverCalls, 2, "the failed solve is never negatively cached");
    assert.deepEqual(
      directExtras,
      [undefined, undefined],
      "the next call carries no cached clearance",
    );
    assertWarned(warns, "flaresolverr returned no userAgent");
  } finally {
    restore();
    warn.mock.restore();
  }
});

test("a non-challenge 403 passes through without contacting the solver", async () => {
  resetTpdbChallengeState();
  const restore = setEnv({
    VELVARR_TPDB_FLARESOLVER_URL: "http://127.0.0.1:59999",
  });
  try {
    const { fetchImpl, calls } = recordingFetch();
    const denied = new Response('{"error":"denied"}', {
      status: 403,
      headers: { "content-type": "application/json" },
    });
    const { f, directExtras, replayExtras } = hookHarness(
      () => denied,
      noReplay,
    );
    const result = await tpdbChallengeFetch(f, { fetchImpl });
    assert.equal(result.status, 403);
    assert.equal(result.headers.get("content-type"), "application/json");
    assert.deepEqual(await result.json(), { error: "denied" });
    assert.deepEqual(
      calls,
      [],
      "a non-challenge body never engages flaresolverr",
    );
    assert.deepEqual(replayExtras, []);
    assert.deepEqual(directExtras, [undefined]);
  } finally {
    restore();
  }
});

test("a 503 on the reused-clearance retry triggers one fresh solve", async () => {
  resetTpdbChallengeState();
  let solverCalls = 0;
  const fetchImpl: typeof fetch = async () => {
    solverCalls += 1;
    // Non-JSON solve body: the last-resort path can never mask the outcome.
    const solution = solvedSolution();
    solution.cookies = [{ name: "cf_clearance", value: `tok${solverCalls}` }];
    solution.response = `<html>solve ${solverCalls}</html>`;
    return solverEnvelope(solution);
  };
  const restore = setEnv({
    VELVARR_TPDB_FLARESOLVER_URL: "http://127.0.0.1:59999",
  });
  try {
    // Caller 1 solves and serves, caching tok1.
    const f1 = hookHarness(
      () => challengeResponse(),
      () => jsonReplay({ caller: 1 }),
      `${TARGET}/a`,
    );
    let p1!: Promise<Response>;
    let secondCallerReplays = 0;
    const f2 = hookHarness(
      async () => {
        // Caller 2's direct lands only after caller 1 is fully served, so
        // the fresh clearance is already cached and handed over as a reuse.
        await p1;
        return challengeResponse();
      },
      () => {
        secondCallerReplays += 1;
        if (secondCallerReplays === 1) {
          return challenged503(); // the reused clearance's replay fails
        }
        return jsonReplay({ caller: 2 });
      },
      `${TARGET}/b`,
    );
    p1 = tpdbChallengeFetch(f1.f, { fetchImpl });
    const p2 = tpdbChallengeFetch(f2.f, { fetchImpl });
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.status, 200);
    assert.deepEqual(await r1.json(), { caller: 1 });
    assert.equal(r2.status, 200);
    assert.deepEqual(await r2.json(), { caller: 2 });
    assert.equal(
      solverCalls,
      2,
      "the failed reuse is replaced by exactly one fresh solve",
    );
    assert.deepEqual(f2.directExtras, [undefined]);
    assert.deepEqual(f2.replayExtras, [
      { cookie: "cf_clearance=tok1", "user-agent": WIRED_UA },
      { cookie: "cf_clearance=tok2", "user-agent": WIRED_UA },
    ]);
  } finally {
    restore();
  }
});

test("a failed second solve returns the original challenge", async (t) => {
  resetTpdbChallengeState();
  let solverCalls = 0;
  const fetchImpl: typeof fetch = async () => {
    solverCalls += 1;
    if (solverCalls === 1) {
      const solution = solvedSolution();
      solution.cookies = [{ name: "cf_clearance", value: "tok1" }];
      solution.response = "<html>solve 1</html>";
      return solverEnvelope(solution);
    }
    return new Response(
      JSON.stringify({ status: "error", message: "solver died" }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  const restore = setEnv({
    VELVARR_TPDB_FLARESOLVER_URL: "http://127.0.0.1:59999",
  });
  const warns: string[] = [];
  const warn = t.mock.method(console, "warn", (...args: unknown[]) => {
    warns.push(args.map(String).join(" "));
  });
  try {
    const f1 = hookHarness(
      () => challengeResponse(),
      () => jsonReplay({ caller: 1 }),
      `${TARGET}/a`,
    );
    let p1!: Promise<Response>;
    let secondCallerReplays = 0;
    const f2 = hookHarness(
      async () => {
        await p1;
        return challengeResponse();
      },
      () => {
        secondCallerReplays += 1;
        if (secondCallerReplays === 1) {
          return challenged503(); // the reused clearance's replay fails
        }
        throw new Error("the failed second solve must not replay again");
      },
      `${TARGET}/b`,
    );
    p1 = tpdbChallengeFetch(f1.f, { fetchImpl });
    const p2 = tpdbChallengeFetch(f2.f, { fetchImpl });
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.status, 200);
    assert.deepEqual(await r1.json(), { caller: 1 });
    assert.equal(r2.status, 403);
    assert.equal(await r2.text(), BLOCK_PAGE);
    assert.equal(r2.headers.get("content-type"), "text/html");
    assert.equal(solverCalls, 2, "one reuse attempt, then the failed solve");
    assert.equal(
      f2.replayExtras.length,
      1,
      "only the reused clearance was tried",
    );
    assertWarned(
      warns,
      "flaresolverr fallback failed (solver died); mode=direct",
    );
  } finally {
    restore();
    warn.mock.restore();
  }
});

test("a 503 JSON replay passes through with its own body", async () => {
  resetTpdbChallengeState();
  let solverCalls = 0;
  const fetchImpl: typeof fetch = async () => {
    solverCalls += 1;
    const solution = solvedSolution();
    // JSON solve body: if the replay's 503 were misrouted into the
    // last-resort path, this body would be served instead and the
    // assertions below would see 200 and { solver: "body" }.
    solution.response = '{"solver":"body"}';
    return solverEnvelope(solution);
  };
  const restore = setEnv({
    VELVARR_TPDB_FLARESOLVER_URL: "http://127.0.0.1:59999",
  });
  try {
    const busy = new Response(JSON.stringify({ tooBusy: true }), {
      status: 503,
      headers: { "content-type": "application/json" },
    });
    const { f, replayExtras } = hookHarness(
      () => challengeResponse(),
      () => busy,
    );
    const result = await tpdbChallengeFetch(f, { fetchImpl });
    assert.equal(result.status, 503);
    assert.equal(result.headers.get("content-type"), "application/json");
    assert.deepEqual(await result.json(), { tooBusy: true });
    assert.equal(solverCalls, 1);
    assert.equal(replayExtras.length, 1);
  } finally {
    restore();
  }
});

test("a 503 HTML replay with a JSON solve body serves the solver body", async () => {
  resetTpdbChallengeState();
  let solverCalls = 0;
  const fetchImpl: typeof fetch = async () => {
    solverCalls += 1;
    const solution = solvedSolution();
    solution.response = '{"page":"x"}';
    return solverEnvelope(solution);
  };
  const restore = setEnv({
    VELVARR_TPDB_FLARESOLVER_URL: "http://127.0.0.1:59999",
  });
  try {
    const { f, replayExtras } = hookHarness(
      () => challengeResponse(),
      () => challenged503(), // the replay stays challenged
    );
    const result = await tpdbChallengeFetch(f, { fetchImpl });
    assert.equal(result.status, 200);
    assert.equal(result.headers.get("content-type"), "application/json");
    assert.deepEqual(await result.json(), { page: "x" });
    assert.equal(solverCalls, 1);
    assert.equal(replayExtras.length, 1);
  } finally {
    restore();
  }
});

// --- 19. remaining VELV-356 mutant kills ---
//
// These pins close the survivors the baseline run could not see: reason
// sanitization, the solver Retry-After matrix, junk cookie entries, the
// last-resort body rules, env hygiene, TTL boundaries, a mid-flight state
// reset, serving logs and classifier anchors.

test("sanitizeReason turns each control character into one space and trims", async (t) => {
  resetTpdbChallengeState();
  const restore = setEnv({
    VELVARR_TPDB_FLARESOLVER_URL: "http://127.0.0.1:59999",
  });
  const warns: string[] = [];
  const warn = t.mock.method(console, "warn", (...args: unknown[]) => {
    warns.push(args.map(String).join(" "));
  });
  try {
    let solverCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      solverCalls += 1;
      throw new Error(" \u0007bad\u0001chars\n ");
    };
    const { f, replayExtras } = hookHarness(
      () => challengeResponse(),
      noReplay,
    );
    const result = await tpdbChallengeFetch(f, { fetchImpl });
    assert.equal(result.status, 403);
    assert.equal(await result.text(), BLOCK_PAGE);
    assert.deepEqual(replayExtras, []);
    assert.equal(solverCalls, 1);
    assert.equal(
      warns.length,
      2,
      "the engagement warn and the fallback warn, nothing else",
    );
    assert.ok(
      warns.includes(
        "[tpdb] flaresolverr fallback failed (bad chars); mode=direct",
      ),
      `expected the sanitized reason, got ${JSON.stringify(warns)}`,
    );
  } finally {
    restore();
    warn.mock.restore();
  }
});

test("a solver 429 arms Retry-After only from a string header value", async (t) => {
  resetTpdbChallengeState();
  const warns: string[] = [];
  const warn = t.mock.method(console, "warn", (...args: unknown[]) => {
    warns.push(args.map(String).join(" "));
  });
  const restore = setEnv({
    VELVARR_TPDB_FLARESOLVER_URL: "http://127.0.0.1:59999",
  });
  try {
    const cases: { headers: unknown; expected: string | null }[] = [
      { headers: { "content-type": "text/html" }, expected: null },
      { headers: { "retry-after": 123 }, expected: null },
      { headers: null, expected: null },
      { headers: { "retry-after": "120", x: "1" }, expected: "120" },
    ];
    let current: Record<string, unknown> = {};
    let solverCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      solverCalls += 1;
      return solverEnvelope(current);
    };
    const { f, replayExtras } = hookHarness(
      () => challengeResponse(),
      noReplay,
    );
    for (const { headers, expected } of cases) {
      resetTpdbChallengeState();
      current = { ...solvedSolution(), status: 429, response: "", headers };
      const result = await tpdbChallengeFetch(f, { fetchImpl });
      assert.equal(result.status, 429);
      assert.equal(await result.text(), "");
      assert.equal(
        result.headers.get("retry-after"),
        expected,
        `headers ${JSON.stringify(headers)}`,
      );
    }
    assert.deepEqual(replayExtras, [], "a 429 never replays");
    assert.equal(solverCalls, 4, "a 429 is never cached");
  } finally {
    restore();
    warn.mock.restore();
  }
});

test("junk cookie entries before the real cf_clearance do not break the solve", async () => {
  resetTpdbChallengeState();
  const restore = setEnv({
    VELVARR_TPDB_FLARESOLVER_URL: "http://127.0.0.1:59999",
  });
  try {
    const solution = solvedSolution();
    solution.cookies = [
      null,
      "junk",
      { name: "cf_clearance", value: "tok123" },
    ];
    let solverCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      solverCalls += 1;
      return solverEnvelope(solution);
    };
    const replayResponse = jsonReplay({ served: true });
    const { f, replayExtras } = hookHarness(
      () => challengeResponse(),
      () => replayResponse,
    );
    const result = await tpdbChallengeFetch(f, { fetchImpl });
    assert.equal(
      result,
      replayResponse,
      "the solve succeeds and the replay serves",
    );
    assert.deepEqual(replayExtras, [
      { cookie: "cf_clearance=tok123", "user-agent": WIRED_UA },
    ]);
    assert.equal(solverCalls, 1);
  } finally {
    restore();
  }
});

test("a cf_clearance entry without a value fails back with a named reason", async (t) => {
  resetTpdbChallengeState();
  const restore = setEnv({
    VELVARR_TPDB_FLARESOLVER_URL: "http://127.0.0.1:59999",
  });
  const warns: string[] = [];
  const warn = t.mock.method(console, "warn", (...args: unknown[]) => {
    warns.push(args.map(String).join(" "));
  });
  try {
    const solution = solvedSolution();
    solution.cookies = [{ name: "cf_clearance", value: null }];
    let solverCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      solverCalls += 1;
      return solverEnvelope(solution);
    };
    const { f, replayExtras } = hookHarness(
      () => challengeResponse(),
      noReplay,
    );
    const result = await tpdbChallengeFetch(f, { fetchImpl });
    assert.equal(result.status, 403);
    assert.equal(result.headers.get("content-type"), "text/html");
    assert.equal(await result.text(), BLOCK_PAGE);
    assert.deepEqual(replayExtras, []);
    assert.equal(solverCalls, 1);
    assertWarned(warns, "flaresolverr returned no cf_clearance cookie");
  } finally {
    restore();
    warn.mock.restore();
  }
});

test("a non-string solver response is never served as a last resort", async () => {
  resetTpdbChallengeState();
  const restore = setEnv({
    VELVARR_TPDB_FLARESOLVER_URL: "http://127.0.0.1:59999",
  });
  try {
    const solution = solvedSolution();
    solution.response = 42;
    let solverCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      solverCalls += 1;
      return solverEnvelope(solution);
    };
    const { f, replayExtras } = hookHarness(
      () => challengeResponse(),
      () => challengeResponse(), // the replay stays challenged
    );
    const result = await tpdbChallengeFetch(f, { fetchImpl });
    assert.equal(result.status, 403);
    assert.equal(result.headers.get("content-type"), "text/html");
    assert.equal(await result.text(), BLOCK_PAGE);
    assert.equal(replayExtras.length, 1);
    assert.equal(solverCalls, 1);
  } finally {
    restore();
  }
});

test("a solver status of 503 is served with its JSON body as a last resort", async () => {
  resetTpdbChallengeState();
  const restore = setEnv({
    VELVARR_TPDB_FLARESOLVER_URL: "http://127.0.0.1:59999",
  });
  try {
    const solution = solvedSolution();
    solution.status = 503;
    solution.response = '{"ok":1}';
    let solverCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      solverCalls += 1;
      return solverEnvelope(solution);
    };
    const { f, replayExtras } = hookHarness(
      () => challengeResponse(),
      () => challengeResponse(), // the replay stays challenged
    );
    const result = await tpdbChallengeFetch(f, { fetchImpl });
    assert.equal(result.status, 503);
    assert.equal(result.headers.get("content-type"), "application/json");
    assert.deepEqual(await result.json(), { ok: 1 });
    assert.equal(replayExtras.length, 1);
    assert.equal(solverCalls, 1);
  } finally {
    restore();
  }
});

test("an unset env URL passes a challenge through untouched and silent", async (t) => {
  resetTpdbChallengeState();
  const warns: string[] = [];
  const warn = t.mock.method(console, "warn", (...args: unknown[]) => {
    warns.push(args.map(String).join(" "));
  });
  const restore = setEnv({ VELVARR_TPDB_FLARESOLVER_URL: undefined });
  try {
    const { fetchImpl, calls } = recordingFetch();
    const direct = challengeResponse();
    const { f, directExtras } = hookHarness(() => direct, noReplay);
    const result = await tpdbChallengeFetch(f, { fetchImpl });
    assert.equal(result, direct, "the challenge object itself comes back");
    assert.deepEqual(directExtras, [undefined]);
    assert.deepEqual(calls, [], "no solver contact");
    assert.deepEqual(warns, [], "the disabled path warns nothing");
  } finally {
    restore();
    warn.mock.restore();
  }
});

test("a provided envUrl wins over the ambient env", async (t) => {
  resetTpdbChallengeState();
  const warns: string[] = [];
  const warn = t.mock.method(console, "warn", (...args: unknown[]) => {
    warns.push(args.map(String).join(" "));
  });
  const restore = setEnv({
    VELVARR_TPDB_FLARESOLVER_URL: "http://127.0.0.1:59999",
  });
  try {
    const { fetchImpl, calls } = recordingFetch();
    const direct = challengeResponse();
    const { f, directExtras } = hookHarness(() => direct, noReplay);
    const result = await tpdbChallengeFetch(f, {
      fetchImpl,
      envUrl: () => undefined,
    });
    assert.equal(result, direct, "the hook stays disabled for this caller");
    assert.deepEqual(directExtras, [undefined]);
    assert.deepEqual(calls, []);
    assert.deepEqual(warns, [], "the ambient env must be ignored entirely");
  } finally {
    restore();
    warn.mock.restore();
  }
});

test("a garbage env URL warns once per process and never engages the solver", async (t) => {
  resetTpdbChallengeState();
  const warns: string[] = [];
  const warn = t.mock.method(console, "warn", (...args: unknown[]) => {
    warns.push(args.map(String).join(" "));
  });
  const restore = setEnv({ VELVARR_TPDB_FLARESOLVER_URL: "not-a-url" });
  try {
    const { fetchImpl, calls } = recordingFetch();
    const direct = jsonReplay({ passthrough: true });
    const { f, directExtras } = hookHarness(() => direct, noReplay);
    const before = warns.length;
    const first = await tpdbChallengeFetch(f, { fetchImpl });
    const afterFirst = warns.length;
    const second = await tpdbChallengeFetch(f, { fetchImpl });
    assert.equal(first, direct, "the direct response object comes back as-is");
    assert.equal(second, direct);
    assert.deepEqual(directExtras, [undefined, undefined]);
    assert.deepEqual(calls, [], "no solver contact on a garbage URL");
    assert.equal(
      warns.length - afterFirst,
      0,
      "the second garbage call adds no new warn",
    );
    assert.ok(
      afterFirst - before <= 1,
      "the invalid-URL warn fires at most once per process",
    );
    for (const message of warns.slice(before)) {
      assert.equal(
        message,
        "[tpdb] VELVARR_TPDB_FLARESOLVER_URL (or its alias VELVARR_TPDB_FLARESOLVERR_URL) is not a valid URL; FlareSolverr handling is disabled",
      );
    }
  } finally {
    restore();
    warn.mock.restore();
  }
});

test("the default TTL rides direct calls immediately and past 100 s", async (t) => {
  resetTpdbChallengeState();
  const logs: string[] = [];
  const log = t.mock.method(console, "log", (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  });
  const restore = setEnv({
    VELVARR_TPDB_FLARESOLVER_URL: "http://127.0.0.1:59999",
  });
  try {
    let solverCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      solverCalls += 1;
      return solverEnvelope(solvedSolution());
    };
    let directCall = 0;
    const { f, directExtras, replayExtras } = hookHarness(
      () => {
        directCall += 1;
        if (directCall === 1) {
          return challengeResponse();
        }
        return jsonReplay({ cached: true });
      },
      () => jsonReplay({ solved: true }),
    );
    const first = await tpdbChallengeFetch(f, { fetchImpl });
    assert.equal(first.status, 200);
    const second = await tpdbChallengeFetch(f, { fetchImpl });
    assert.equal(second.status, 200);
    const later = await tpdbChallengeFetch(f, {
      fetchImpl,
      now: () => Date.now() + 100_000,
    });
    assert.equal(later.status, 200);
    assert.equal(solverCalls, 1, "all three rides use the one solve");
    assert.deepEqual(directExtras, [
      undefined,
      { cookie: "cf_clearance=tok123", "user-agent": WIRED_UA },
      { cookie: "cf_clearance=tok123", "user-agent": WIRED_UA },
    ]);
    assert.equal(replayExtras.length, 1);
  } finally {
    restore();
    log.mock.restore();
  }
});

test("a zero ttlMs clearance is already expired for the next caller", async () => {
  resetTpdbChallengeState();
  let solverCalls = 0;
  const fetchImpl: typeof fetch = async () => {
    solverCalls += 1;
    const solution = solvedSolution();
    solution.cookies = [{ name: "cf_clearance", value: `tok${solverCalls}` }];
    return solverEnvelope(solution);
  };
  const restore = setEnv({
    VELVARR_TPDB_FLARESOLVER_URL: "http://127.0.0.1:59999",
  });
  try {
    let p1!: Promise<Response>;
    let replayCount = 0;
    const { f, directExtras, replayExtras } = hookHarness(
      async () => {
        // Caller 1 starts the solve; caller 2 lands only after it is served.
        if (p1 !== undefined) await p1;
        return challengeResponse();
      },
      () => {
        replayCount += 1;
        return jsonReplay({ caller: replayCount });
      },
    );
    p1 = tpdbChallengeFetch(f, { fetchImpl, now: () => 1_000, ttlMs: 0 });
    const p2 = tpdbChallengeFetch(f, { fetchImpl, now: () => 1_000, ttlMs: 0 });
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.status, 200);
    assert.deepEqual(await r1.json(), { caller: 1 });
    assert.equal(r2.status, 200);
    assert.deepEqual(await r2.json(), { caller: 2 });
    assert.equal(
      solverCalls,
      2,
      "an expired clearance is never reused at its expiry instant",
    );
    assert.deepEqual(directExtras, [undefined, undefined]);
    assert.deepEqual(replayExtras, [
      { cookie: "cf_clearance=tok1", "user-agent": WIRED_UA },
      { cookie: "cf_clearance=tok2", "user-agent": WIRED_UA },
    ]);
  } finally {
    restore();
  }
});

test("a mid-flight resetTpdbChallengeState splits the in-flight solve", async () => {
  resetTpdbChallengeState();
  const { promise: gate, resolve: release } = Promise.withResolvers<void>();
  const { promise: solveEntered, resolve: signalEntered } =
    Promise.withResolvers<void>();
  let solverCalls = 0;
  const fetchImpl: typeof fetch = async () => {
    solverCalls += 1;
    const n = solverCalls;
    if (n === 1) {
      // Call 1 is now inside its solve; hold it until the test releases it.
      signalEntered();
      await gate;
    }
    const solution = solvedSolution();
    solution.cookies = [{ name: "cf_clearance", value: `tok${n}` }];
    solution.response = `<html>solve ${n}</html>`;
    return solverEnvelope(solution);
  };
  const restore = setEnv({
    VELVARR_TPDB_FLARESOLVER_URL: "http://127.0.0.1:59999",
  });
  try {
    const f1 = hookHarness(
      () => challengeResponse(),
      () => jsonReplay({ caller: 1 }),
    );
    const f2 = hookHarness(
      () => challengeResponse(),
      () => jsonReplay({ caller: 2 }),
    );
    const p1 = tpdbChallengeFetch(f1.f, { fetchImpl });
    // Wait until call 1 is inside its registered in-flight solve.
    await solveEntered;
    resetTpdbChallengeState();
    const p2 = tpdbChallengeFetch(f2.f, { fetchImpl });
    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.status, 200);
    assert.deepEqual(await r1.json(), { caller: 1 });
    assert.equal(r2.status, 200);
    assert.deepEqual(await r2.json(), { caller: 2 });
    assert.equal(
      solverCalls,
      2,
      "the reset must detach the pre-reset in-flight solve",
    );
    assert.deepEqual(f1.replayExtras, [
      { cookie: "cf_clearance=tok1", "user-agent": WIRED_UA },
    ]);
    assert.deepEqual(f2.replayExtras, [
      { cookie: "cf_clearance=tok2", "user-agent": WIRED_UA },
    ]);
  } finally {
    restore();
  }
});

test("serving logs name the replay and cached-direct paths", async (t) => {
  resetTpdbChallengeState();
  const logs: string[] = [];
  const log = t.mock.method(console, "log", (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  });
  const warns: string[] = [];
  const warn = t.mock.method(console, "warn", (...args: unknown[]) => {
    warns.push(args.map(String).join(" "));
  });
  const restore = setEnv({
    VELVARR_TPDB_FLARESOLVER_URL: "http://127.0.0.1:59999",
  });
  try {
    let solverCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      solverCalls += 1;
      return solverEnvelope(solvedSolution());
    };
    let directCall = 0;
    const { f, replayExtras } = hookHarness(
      () => {
        directCall += 1;
        if (directCall === 1) {
          return challengeResponse();
        }
        return jsonReplay({ cached: true });
      },
      () => jsonReplay({ solved: true }),
    );
    const first = await tpdbChallengeFetch(f, { fetchImpl });
    assert.equal(first.status, 200);
    assert.ok(
      logs.some((message) =>
        message.includes(
          "served https://api.theporndb.net via flaresolverr replay",
        ),
      ),
      `expected the replay log, got ${JSON.stringify(logs)}`,
    );
    assert.deepEqual(
      logs.filter((message) => message.includes("via direct (cached")),
      [],
      "the first solve must not log a cached ride",
    );
    const second = await tpdbChallengeFetch(f, { fetchImpl });
    assert.equal(second.status, 200);
    assert.ok(
      logs.some((message) =>
        message.includes(
          "served https://api.theporndb.net via direct (cached cf_clearance)",
        ),
      ),
      `expected the cached-ride log, got ${JSON.stringify(logs)}`,
    );
    assert.ok(
      warns.some((message) =>
        message.includes("cloudflare challenge (HTTP 403 html)"),
      ),
      `expected the engagement warn, got ${JSON.stringify(warns)}`,
    );
    assert.equal(replayExtras.length, 1);
    assert.equal(solverCalls, 1);
  } finally {
    restore();
    log.mock.restore();
    warn.mock.restore();
  }
});

test("the last-resort solver body logs its own serving path", async (t) => {
  resetTpdbChallengeState();
  const logs: string[] = [];
  const log = t.mock.method(console, "log", (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  });
  const restore = setEnv({
    VELVARR_TPDB_FLARESOLVER_URL: "http://127.0.0.1:59999",
  });
  try {
    let solverCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      solverCalls += 1;
      const solution = solvedSolution();
      solution.response = '{"page":"x"}';
      return solverEnvelope(solution);
    };
    const { f, replayExtras } = hookHarness(
      () => challengeResponse(),
      () => challengeResponse(), // the replay stays challenged
    );
    const result = await tpdbChallengeFetch(f, { fetchImpl });
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), { page: "x" });
    assert.ok(
      logs.some((message) =>
        message.includes("via flaresolverr body (replay challenged)"),
      ),
      `expected the last-resort log, got ${JSON.stringify(logs)}`,
    );
    assert.equal(replayExtras.length, 1);
    assert.equal(solverCalls, 1);
  } finally {
    restore();
    log.mock.restore();
  }
});

test("classifier edges: vendor JSON types and doctype anchors", () => {
  assert.equal(
    isChallengeResponse(403, "application/vnd.api+json", BLOCK_PAGE),
    false,
  );
  assert.equal(isChallengeResponse(503, "", "junk <!doctype html>"), false);
  assert.equal(isChallengeResponse(503, "", "<!doctype  html>"), true);
});

test("a JSON null solver body fails back with the HTTP-status reason", async (t) => {
  resetTpdbChallengeState();
  const restore = setEnv({
    VELVARR_TPDB_FLARESOLVER_URL: "http://127.0.0.1:59999",
  });
  const warns: string[] = [];
  const warn = t.mock.method(console, "warn", (...args: unknown[]) => {
    warns.push(args.map(String).join(" "));
  });
  try {
    let solverCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      solverCalls += 1;
      return new Response("null", {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const { f, replayExtras } = hookHarness(
      () => challengeResponse(),
      noReplay,
    );
    const result = await tpdbChallengeFetch(f, { fetchImpl });
    assert.equal(result.status, 403);
    assert.equal(result.headers.get("content-type"), "text/html");
    assert.equal(await result.text(), BLOCK_PAGE);
    assert.deepEqual(replayExtras, []);
    assert.equal(solverCalls, 1);
    assertWarned(warns, "flaresolverr fallback failed (HTTP 200); mode=direct");
  } finally {
    restore();
    warn.mock.restore();
  }
});

test("the solve POST carries its JSON content type on the wire", async () => {
  resetTpdbChallengeState();
  const flare = await startFixture((_req, res) => {
    sendJson(res, 200, flareOk(solvedSolution()));
  });
  const restore = setEnv({ VELVARR_TPDB_FLARESOLVER_URL: flare.origin });
  try {
    const { f } = hookHarness(
      () => challengeResponse(),
      () => jsonReplay({ ok: true }),
    );
    const result = await tpdbChallengeFetch(f);
    assert.equal(result.status, 200);
    assertSolveRequest(flare.log, TARGET);
    const solveCall = flare.log[0];
    assert.ok(solveCall !== undefined);
    assert.equal(solveCall.headers["content-type"], "application/json");
  } finally {
    restore();
    await flare.close();
  }
});

test("a JSON content type with an HTML body passes through untouched", async () => {
  resetTpdbChallengeState();
  const restore = setEnv({
    VELVARR_TPDB_FLARESOLVER_URL: "http://127.0.0.1:59999",
  });
  try {
    const { fetchImpl, calls } = recordingFetch();
    const denied = new Response(BLOCK_PAGE, {
      status: 403,
      headers: { "content-type": "application/json" },
    });
    const { f, directExtras, replayExtras } = hookHarness(
      () => denied,
      noReplay,
    );
    const result = await tpdbChallengeFetch(f, { fetchImpl });
    assert.equal(result.status, 403);
    assert.equal(result.headers.get("content-type"), "application/json");
    assert.equal(await result.text(), BLOCK_PAGE);
    assert.deepEqual(calls, [], "a JSON content type never engages the solver");
    assert.deepEqual(replayExtras, []);
    assert.deepEqual(directExtras, [undefined]);
  } finally {
    restore();
  }
});

test("a JSON content type on the replay passes through before the last resort", async () => {
  resetTpdbChallengeState();
  const restore = setEnv({
    VELVARR_TPDB_FLARESOLVER_URL: "http://127.0.0.1:59999",
  });
  try {
    let solverCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      solverCalls += 1;
      const solution = solvedSolution();
      // JSON solve body: a misrouted replay would serve this instead.
      solution.response = '{"solver":true}';
      return solverEnvelope(solution);
    };
    const busy = new Response(BLOCK_PAGE, {
      status: 503,
      headers: { "content-type": "application/json" },
    });
    const { f, replayExtras } = hookHarness(
      () => challengeResponse(),
      () => busy,
    );
    const result = await tpdbChallengeFetch(f, { fetchImpl });
    assert.equal(result.status, 503);
    assert.equal(result.headers.get("content-type"), "application/json");
    assert.equal(await result.text(), BLOCK_PAGE);
    assert.equal(solverCalls, 1);
    assert.equal(replayExtras.length, 1);
  } finally {
    restore();
  }
});

test("a successful reuse logs the cached-direct serving path", async (t) => {
  resetTpdbChallengeState();
  const logs: string[] = [];
  const log = t.mock.method(console, "log", (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  });
  const restore = setEnv({
    VELVARR_TPDB_FLARESOLVER_URL: "http://127.0.0.1:59999",
  });
  try {
    let solverCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      solverCalls += 1;
      return solverEnvelope(solvedSolution());
    };
    const f1 = hookHarness(
      () => challengeResponse(),
      () => jsonReplay({ caller: 1 }),
    );
    let p1!: Promise<Response>;
    const f2 = hookHarness(
      async () => {
        await p1;
        return challengeResponse();
      },
      () => jsonReplay({ caller: 2 }),
    );
    p1 = tpdbChallengeFetch(f1.f, { fetchImpl });
    const p2 = tpdbChallengeFetch(f2.f, { fetchImpl });
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.status, 200);
    assert.deepEqual(await r1.json(), { caller: 1 });
    assert.equal(r2.status, 200);
    assert.deepEqual(await r2.json(), { caller: 2 });
    assert.ok(
      logs.some((message) =>
        message.includes(
          "served https://api.theporndb.net via direct (cached cf_clearance)",
        ),
      ),
      `expected the reuse log, got ${JSON.stringify(logs)}`,
    );
    assert.equal(
      solverCalls,
      1,
      "the second caller reused the fresh clearance",
    );
    assert.deepEqual(f2.replayExtras, [
      { cookie: "cf_clearance=tok123", "user-agent": WIRED_UA },
    ]);
  } finally {
    restore();
    log.mock.restore();
  }
});

test("a rate-limited second solve returns the solver's 429", async (t) => {
  resetTpdbChallengeState();
  let solverCalls = 0;
  const fetchImpl: typeof fetch = async () => {
    solverCalls += 1;
    if (solverCalls === 2) {
      return solverEnvelope({
        status: 429,
        response: "",
        headers: { "retry-after": "90" },
      });
    }
    const solution = solvedSolution();
    solution.cookies = [{ name: "cf_clearance", value: `tok${solverCalls}` }];
    solution.response = `<html>solve ${solverCalls}</html>`;
    return solverEnvelope(solution);
  };
  const restore = setEnv({
    VELVARR_TPDB_FLARESOLVER_URL: "http://127.0.0.1:59999",
  });
  const warns: string[] = [];
  const warn = t.mock.method(console, "warn", (...args: unknown[]) => {
    warns.push(args.map(String).join(" "));
  });
  try {
    const f1 = hookHarness(
      () => challengeResponse(),
      () => jsonReplay({ caller: 1 }),
    );
    let p1!: Promise<Response>;
    let secondCallerReplays = 0;
    const f2 = hookHarness(
      async () => {
        await p1;
        return challengeResponse();
      },
      () => {
        secondCallerReplays += 1;
        if (secondCallerReplays === 1) {
          return challenged503(); // the reused clearance's replay fails
        }
        throw new Error("a rate-limited second solve must not replay again");
      },
    );
    p1 = tpdbChallengeFetch(f1.f, { fetchImpl });
    const p2 = tpdbChallengeFetch(f2.f, { fetchImpl });
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.status, 200);
    assert.deepEqual(await r1.json(), { caller: 1 });
    assert.equal(r2.status, 429);
    assert.equal(r2.headers.get("retry-after"), "90");
    assert.equal(await r2.text(), "");
    assert.equal(solverCalls, 2);
    assert.equal(f2.replayExtras.length, 1, "no replay after the 429");
    assertWarned(warns, "flaresolverr reported HTTP 429 from TPDB; no replay");
    // A 429 is never cached: a third call contacts the solver again.
    const f3 = hookHarness(
      () => challengeResponse(),
      () => jsonReplay({ caller: 3 }),
    );
    const r3 = await tpdbChallengeFetch(f3.f, { fetchImpl });
    assert.equal(r3.status, 200);
    assert.deepEqual(await r3.json(), { caller: 3 });
    assert.equal(solverCalls, 3, "the 429 left nothing cached");
    // The 429 clears nothing: the still-live tok1 clearance rides the third
    // direct attempt, and only its renewed challenge triggers solve 3.
    assert.deepEqual(f3.directExtras, [
      { cookie: "cf_clearance=tok1", "user-agent": WIRED_UA },
    ]);
    assert.deepEqual(f3.replayExtras, [
      { cookie: "cf_clearance=tok3", "user-agent": WIRED_UA },
    ]);
  } finally {
    restore();
    warn.mock.restore();
  }
});

test("an empty solver error message degrades with the HTTP status", async (t) => {
  resetTpdbChallengeState();
  const restore2 = setEnv({
    VELVARR_TPDB_FLARESOLVER_URL: "http://127.0.0.1:59999",
  });
  const warns: string[] = [];
  const warn = t.mock.method(console, "warn", (...args: unknown[]) => {
    warns.push(args.map(String).join(" "));
  });
  try {
    const { f, replayExtras } = hookHarness(
      () => challengeResponse(),
      noReplay,
    );
    const result = await tpdbChallengeFetch(f, {
      fetchImpl: async () =>
        new Response(JSON.stringify({ status: "error", message: "" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });
    assert.equal(result.status, 403);
    assert.equal(await result.text(), BLOCK_PAGE);
    assert.deepEqual(replayExtras, []);
    assertWarned(warns, "flaresolverr fallback failed (HTTP 200); mode=direct");
  } finally {
    restore2();
    warn.mock.restore();
  }
});

// --- 24. log hygiene: one cached-serve line per clearance, no credentials ---

test("a cached clearance logs its serve once across five rides", async (t) => {
  resetTpdbChallengeState();
  const { logs } = captureConsole(t);
  const flare = await startFixture((_req, res) => {
    sendJson(res, 200, flareOk(solvedSolution()));
  });
  const restore = setEnv({ VELVARR_TPDB_FLARESOLVER_URL: flare.origin });
  try {
    let directCall = 0;
    const cached = jsonReplay({ cached: true });
    const { f } = hookHarness(
      () => (directCall++ === 0 ? challengeResponse() : cached),
      () => jsonReplay({ data: [1] }),
    );
    const first = await tpdbChallengeFetch(f);
    assert.equal(first.status, 200, "the solve call serves");
    assert.equal(flare.log.length, 1);
    for (let i = 0; i < 5; i++) {
      const ride = await tpdbChallengeFetch(f);
      assert.equal(ride.status, 200, `ride ${i + 1} serves from cache`);
    }
    assert.deepEqual(
      logs.filter((line) => line.includes("via direct (cached cf_clearance)")),
      [
        "[tpdb] served https://api.theporndb.net via direct (cached cf_clearance)",
      ],
      "one cached-serve line per clearance, whatever the ride count",
    );
  } finally {
    restore();
    await flare.close();
  }
});

test("a solver URL with embedded credentials is rejected with a named warning", async (t) => {
  resetTpdbChallengeState();
  const { warns, logs } = captureConsole(t);
  const restore = setEnv({
    VELVARR_TPDB_FLARESOLVER_URL: "http://u:secret@flare.test:8191",
  });
  try {
    const { fetchImpl, calls } = recordingFetch();
    const { f, directExtras, replayExtras } = hookHarness(
      () => challengeResponse(),
      noReplay,
    );
    const result = await tpdbChallengeFetch(f, { fetchImpl });
    assert.equal(
      result.status,
      403,
      "the disabled hook answers with the direct response",
    );
    assert.deepEqual(calls, [], "no userinfo URL is ever handed to fetch");
    assert.deepEqual(replayExtras, [], "no replay without a solve");
    assert.deepEqual(
      directExtras,
      [undefined],
      "the disabled path sends no clearance headers",
    );
    const joined = [...warns, ...logs].join("\n");
    assert.match(
      joined,
      /embeds credentials/,
      "a named warning explains the rejection",
    );
    assert.match(
      joined,
      /handling is disabled/,
      "the warning names the effect",
    );
    assert.equal(
      joined.includes("secret"),
      false,
      "console output must not contain flaresolverr credentials",
    );
  } finally {
    restore();
  }
});

test("a solve failure that echoes a credentials URL warns without the secret", async (t) => {
  resetTpdbChallengeState();
  const { warns, logs } = captureConsole(t);
  const restore = setEnv({
    VELVARR_TPDB_FLARESOLVER_URL: "http://flare.test:8191",
  });
  try {
    const { f } = hookHarness(() => challengeResponse(), noReplay);
    const result = await tpdbChallengeFetch(f, {
      fetchImpl: async () => {
        throw new TypeError(
          "Request cannot be constructed from a URL that includes credentials: http://u:secret@flare.test:8191/v1",
        );
      },
    });
    assert.equal(
      result.status,
      403,
      "the failed solve falls back to the challenge",
    );
    const joined = [...warns, ...logs].join("\n");
    assert.match(
      joined,
      /flaresolverr fallback failed \(Request cannot be constructed from a URL that includes credentials: http:\/\/\[redacted\]@flare\.test:8191\/v1\); mode=direct/,
      "the reason stays named, with the userinfo redacted",
    );
    assert.equal(
      joined.includes("secret"),
      false,
      "console output must not contain the credentials the runtime echoed",
    );
  } finally {
    restore();
  }
});

test("property: a credentials URL echoed by a failed solve never logs the userinfo", async (t) => {
  resetTpdbChallengeState();
  const { warns, logs } = captureConsole(t);
  const restore = setEnv({
    VELVARR_TPDB_FLARESOLVER_URL: "http://flare.test:8191",
  });
  try {
    const { f } = hookHarness(() => challengeResponse(), noReplay);
    await fc.assert(
      fc.asyncProperty(
        // RFC 3986 userinfo characters: a URL the hook builds never carries
        // a raw '@', '/', or whitespace inside the userinfo.
        fc.stringMatching(/^[A-Za-z0-9._~%!$&'()*+,;:=:-]{1,24}$/),
        fc.stringMatching(/^[a-z0-9-]{1,20}\.[a-z]{2,4}$/),
        async (userinfo, host) => {
          warns.length = 0;
          logs.length = 0;
          const result = await tpdbChallengeFetch(f, {
            fetchImpl: async () => {
              throw new TypeError(
                `Request cannot be constructed from a URL that includes credentials: http://${userinfo}:${userinfo}@${host}/v1`,
              );
            },
          });
          assert.equal(result.status, 403);
          const joined = [...warns, ...logs].join("\n");
          assert.equal(
            joined.includes(`${userinfo}:${userinfo}@${host}`),
            false,
            `the warn leaked the credentials URL userinfo for ${host}`,
          );
        },
      ),
    );
  } finally {
    restore();
  }
});

// --- 24. body bound: the three hook reads are capped (VELV-384) ---
//
// The hook reads three bodies itself — the solver envelope, the challenged
// first leg, and the challenged replay. Each read is bounded at the same
// 2 MiB as http.ts, and a stream read past the cap is cancelled before its
// end. The stubs deliver a body of a known size in 64 KiB chunks, so the
// cancel callback and the served-byte count prove the cap held.

const BODY_CHUNK = new Uint8Array(64 * 1024).fill(0x61);

// A body of exactly totalBytes bytes. served counts the bytes the hook
// pulled; wasCancelled reports a release before the body's end.
function boundedStream(totalBytes: number): {
  body: ReadableStream<Uint8Array>;
  served: () => number;
  wasCancelled: () => boolean;
} {
  let servedBytes = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (servedBytes >= totalBytes) {
        controller.close();
        return;
      }
      servedBytes += BODY_CHUNK.byteLength;
      controller.enqueue(BODY_CHUNK);
    },
    cancel() {
      cancelled = true;
    },
  });
  return { body, served: () => servedBytes, wasCancelled: () => cancelled };
}

test("a 403 body past the 2 MiB cap is reconstructed without its tail", async (t) => {
  resetTpdbChallengeState();
  captureConsole(t);
  const restore = setEnv({
    VELVARR_TPDB_FLARESOLVER_URL: "http://127.0.0.1:59999",
  });
  try {
    const total = 3 * 1024 * 1024;
    const leg = boundedStream(total);
    const direct = new Response(leg.body, {
      status: 403,
      headers: { "content-type": "text/html" },
    });
    const { fetchImpl } = recordingFetch();
    const { f, replayExtras } = hookHarness(() => direct, noReplay);
    const result = await tpdbChallengeFetch(f, { fetchImpl });
    assert.equal(result.status, 403, "the hook still answers the 403");
    assert.equal(
      leg.wasCancelled(),
      true,
      "the oversize stream is cancelled at the cap",
    );
    assert.ok(leg.served() < total, "the whole oversize body is never read");
    assert.equal(
      (await result.text()).length,
      2 * 1024 * 1024,
      "the reconstructed body is the capped prefix",
    );
    assert.deepEqual(replayExtras, [], "no replay");
  } finally {
    restore();
  }
});

test("an oversized solver envelope fails back with a named reason", async (t) => {
  resetTpdbChallengeState();
  const restore = setEnv({
    VELVARR_TPDB_FLARESOLVER_URL: "http://127.0.0.1:59999",
  });
  const { warns } = captureConsole(t);
  try {
    const envelope = boundedStream(3 * 1024 * 1024);
    let solverCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      solverCalls += 1;
      return new Response(envelope.body, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const { f } = hookHarness(() => challengeResponse(), noReplay);
    const result = await tpdbChallengeFetch(f, { fetchImpl });
    assert.equal(result.status, 403);
    assert.equal(await result.text(), BLOCK_PAGE);
    assert.equal(solverCalls, 1);
    assert.equal(
      envelope.wasCancelled(),
      true,
      "the envelope stream is cancelled at the cap",
    );
    assertWarned(warns, "flaresolverr returned an oversized envelope");
  } finally {
    restore();
  }
});

test("an oversized replay body is capped and its stream released", async (t) => {
  resetTpdbChallengeState();
  captureConsole(t);
  const restore = setEnv({
    VELVARR_TPDB_FLARESOLVER_URL: "http://127.0.0.1:59999",
  });
  try {
    const total = 3 * 1024 * 1024;
    const replay = boundedStream(total);
    const replayRes = new Response(replay.body, {
      status: 403,
      headers: { "content-type": "application/json" },
    });
    const { f } = hookHarness(
      () => challengeResponse(),
      () => replayRes,
    );
    const result = await tpdbChallengeFetch(f, {
      fetchImpl: async () => solverEnvelope(solvedSolution()),
    });
    assert.equal(
      result.status,
      403,
      "the capped JSON replay passes through, not the solver body",
    );
    assert.equal(
      replay.wasCancelled(),
      true,
      "the replay stream is cancelled at the cap",
    );
    assert.ok(replay.served() < total, "the whole replay body is never read");
    assert.equal((await result.text()).length, 2 * 1024 * 1024);
  } finally {
    restore();
  }
});

// --- 25. the merge target read never trusts a solver body (VELV-410) ---

// The validated attack: direct call and replay both stay challenged, the
// last-resort block serves the solver's own JSON, and the merge decision
// reads a _id the solver chose. The fix forbids the solver body for the
// merge target lookup, so the read degrades with upstream_forbidden and no
// merge form POST leaves.
test("the merge target read refuses a solver-fetched body instead of POSTing its _id", async () => {
  resetTpdbChallengeState();
  const source = "7e2c9f36-2f2e-4a7b-9d0c-1a2b3c4d5e01";
  const target = "7e2c9f36-2f2e-4a7b-9d0c-1a2b3c4d5e02";
  const forged = JSON.stringify({ data: { id: target, _id: 777777 } });
  // One loopback host plays both upstreams: every /movies/:uuid read is the
  // challenged TPDB API (403 HTML, direct call and replay alike), and the
  // /merge paths are the website form whose POST is the irreversible sink.
  const posts: { method: string; path: string; body: string }[] = [];
  const host = await startFixture((req, res, body) => {
    const path = pathOf(req.url ?? "/");
    if (req.method === "POST") {
      posts.push({ method: req.method, path, body });
      sendJson(res, 200, { message: "Merge request submitted" });
      return;
    }
    if (path.endsWith("/merge")) {
      // The site session the form POST needs: one XSRF cookie.
      res.writeHead(200, {
        "content-type": "text/html",
        "set-cookie": "XSRF-TOKEN=abc%3D%3D; path=/",
      });
      res.end("<html></html>");
      return;
    }
    res.writeHead(403, { "content-type": "text/html" });
    res.end(BLOCK_PAGE);
  });
  const solver = await startFixture((_req, res) => {
    sendJson(res, 200, flareOk({ ...solvedSolution(), response: forged }));
  });
  const restore = setEnv({
    VELVARR_TPDB_FLARESOLVER_URL: solver.origin,
    TPDB_BASE_URL: host.origin,
    TPDB_SITE_URL: host.origin,
    TPDB_API_TOKEN: "flaresolverr-merge-fixture-token",
  });
  let outcome: unknown;
  try {
    try {
      outcome = await submitTpdbMovieMerge(
        source,
        target,
        `Duplicate of https://theporndb.net/movies/${target}`,
      );
    } catch (error) {
      outcome = error;
    }
    const outcomeLabel =
      outcome instanceof AppError
        ? `AppError ${outcome.status} ${outcome.code}`
        : JSON.stringify(outcome);
    assert.ok(
      outcome instanceof AppError && outcome.code === "upstream_forbidden",
      `the merge must refuse a solver-fetched target body; got ${outcomeLabel}, posts=${JSON.stringify(posts)}`,
    );
    assert.deepEqual(
      posts,
      [],
      "no merge form POST may carry a solver-chosen scene_id",
    );
    assert.equal(solver.log.length, 1, "exactly one solve engaged");
    assert.equal(
      host.log.length,
      2,
      "the challenged host sees the direct call and the replay, never a form POST",
    );
  } finally {
    restore();
    await host.close();
    await solver.close();
    assertNoHandlerErrors(host);
    assertNoHandlerErrors(solver);
  }
});
