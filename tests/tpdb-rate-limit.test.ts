// TPDB burst limits and HTTP 429 handling end to end (VELV-344). Requests go
// through requestJsonBytes/requestBytes with fetch, performance.now, and
// Date.now mocked, so the module-global provider gates run as in production.
//
// The gates are process-global and the tests in this file run in order, so
// each test starts its monotonic clock in its own region (region * 1e9):
// every window entry and any cooldown (none here is longer than 3601
// seconds) that an earlier test left behind has expired there. Since
// VELV-369 the file also imports the artwork dispatch wait's sleep seam, so
// it no longer loads against code older than that fix.

import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import {
  AppError,
  requestBytes,
  requestJsonBytes,
  setProviderGateWaitSleepForTest,
  upstreamCheckError,
} from "../src/server/http.ts";
import { resetTpdbChallengeState } from "../src/server/tpdb-flaresolverr.ts";

const TPDB = "https://api.theporndb.net";
// Real TPDB artwork lives on these CDN hosts (VELV-354).
const TPDB_ART = "https://cdn.theporndb.net";
const TPDB_THUMB = "https://thumb.theporndb.net";
const STASHDB = "https://stashdb.org";
const MIRROR = "https://tpdb-mirror.example";
const FLARE = "http://flaresolverr.test:8191";
const CHALLENGE_PAGE = "<!DOCTYPE html><html>challenge</html>";
// A whole second, so an HTTP-date built from it round-trips exactly.
const WALL = 1_800_000_000_000;

function json(status = 200, headers: Record<string, string> = {}): Response {
  return new Response("{}", {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

// Mocks fetch and returns every URL that reached it: a request the gate
// refuses never appears in the list.
function mockFetch(
  t: TestContext,
  reply: (url: URL) => Response | Promise<Response> = () => json(),
): URL[] {
  const sent: URL[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    sent.push(url);
    return reply(url);
  });
  return sent;
}

function hits(sent: URL[], hostname: string): number {
  return sent.filter((url) => url.hostname === hostname).length;
}

// Puts performance.now at the start of this test's clock region and returns
// a setter for the offset into it. VELV-369: the artwork gate's dispatch
// wait sleeps through a seam that advances the same fake clock, so a
// waited dispatch runs deterministically and in no real time; waitMs()
// reports how much fake time the waits consumed, and advance(ms) moves the
// clock for a test that overrides the seam with its own step.
function regionClock(
  t: TestContext,
  region: number,
): ((offsetMs: number) => void) & {
  waitedMs(): number;
  advance(offsetMs: number): void;
} {
  const base = region * 1e9;
  let now = base;
  t.mock.method(performance, "now", () => now);
  let waitedMs = 0;
  setProviderGateWaitSleepForTest(async (ms) => {
    now += ms;
    waitedMs += ms;
  });
  t.after(() => setProviderGateWaitSleepForTest(undefined));
  const at = (offsetMs: number) => {
    now = base + offsetMs;
  };
  return Object.assign(at, {
    waitedMs: () => waitedMs,
    advance: (offsetMs: number) => {
      now += offsetMs;
    },
  });
}

function tpdbApi(key = "test-api-key", path = "/scenes", base = TPDB) {
  return requestJsonBytes(base, path, key, { service: "tpdb" });
}

function tpdbArt(base = TPDB_ART) {
  return requestBytes(base, "/images/fixture", "", { service: "tpdb" });
}

function stash(path = "/graphql") {
  return requestJsonBytes(STASHDB, path, "test-api-key", {
    service: "stashdb",
  });
}

// Refused by Velvarr's own gate: no upstream status, still status data.
function blocked(error: unknown): boolean {
  assert.ok(error instanceof AppError, `expected AppError, got ${error}`);
  assert.equal(error.status, 503);
  assert.equal(error.code, "upstream_rate_limited");
  assert.equal(error.upstreamStatus, undefined);
  assert.deepEqual(upstreamCheckError(error), {
    code: error.code,
    message: error.message,
  });
  return true;
}

// Refused by TPDB itself with HTTP 429.
function refusedByTpdb(error: unknown): boolean {
  assert.ok(error instanceof AppError, `expected AppError, got ${error}`);
  assert.equal(error.status, 503);
  assert.equal(error.code, "upstream_rate_limited");
  assert.equal(error.upstreamStatus, 429);
  assert.deepEqual(upstreamCheckError(error), {
    code: error.code,
    message: error.message,
  });
  return true;
}

function flareSolved(): Response {
  return new Response(
    JSON.stringify({
      status: "ok",
      solution: {
        status: 200,
        response: "<html></html>",
        cookies: [{ name: "cf_clearance", value: "tok" }],
        userAgent: "UA",
      },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

// FlareSolverr's own fetch of TPDB got HTTP 429. The envelope still says
// "ok" and carries a clearance, which must not be used.
function flareRateLimited(): Response {
  return new Response(
    JSON.stringify({
      status: "ok",
      solution: {
        status: 429,
        headers: { "Retry-After": "60" },
        response: "",
        cookies: [{ name: "cf_clearance", value: "tok" }],
        userAgent: "UA",
      },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

// Opts this test into the FlareSolverr hook; the ambient env and the
// clearance cache are restored when it ends.
function withFlareSolverr(t: TestContext): void {
  const saved = process.env.VELVARR_TPDB_FLARESOLVER_URL;
  process.env.VELVARR_TPDB_FLARESOLVER_URL = FLARE;
  resetTpdbChallengeState();
  t.after(() => {
    if (saved === undefined) delete process.env.VELVARR_TPDB_FLARESOLVER_URL;
    else process.env.VELVARR_TPDB_FLARESOLVER_URL = saved;
    resetTpdbChallengeState();
  });
}

test("TPDB API and artwork budgets refuse independently per 10 seconds", async (t) => {
  const at = regionClock(t, 1);
  const sent = mockFetch(t);
  // Invalid requests consume no TPDB budget.
  await assert.rejects(tpdbApi("bad"), { code: "invalid_token" });
  await Promise.all([
    ...Array.from({ length: 20 }, (_, i) =>
      i % 2 === 0
        ? tpdbApi(`fixture-key-${i}`)
        : tpdbApi(`fixture-key-${i}`, "/scenes", "https://API.theporndb.net"),
    ),
    ...Array.from({ length: 20 }, () => tpdbArt()),
  ]);
  assert.equal(sent.length, 40, "each budget allows its own 20 in the window");
  at(9_999);
  await assert.rejects(tpdbApi("another-key-1"), blocked);
  // VELV-369: the API refusal stays fail-fast; the artwork overflow waits
  // out its window and dispatches, having spent no API budget.
  await tpdbArt();
  assert.equal(sent.length, 41, "the waited artwork dispatch reaches fetch");
  assert.equal(hits(sent, "api.theporndb.net"), 20);
});

test("the TPDB short window releases each request at its exact boundary", async (t) => {
  const at = regionClock(t, 2);
  const sent = mockFetch(t);
  await Promise.all(Array.from({ length: 20 }, () => tpdbApi()));
  at(9_999);
  await assert.rejects(tpdbApi(), blocked);
  at(10_000);
  for (let i = 0; i < 20; i++) await tpdbApi();
  await assert.rejects(tpdbApi(), blocked);
  assert.equal(sent.length, 40);
});

test("TPDB allows 60 requests per minute across short windows", async (t) => {
  const at = regionClock(t, 3);
  const sent = mockFetch(t);
  for (const offset of [0, 10_000, 20_000]) {
    at(offset);
    for (let i = 0; i < 20; i++) await tpdbApi();
    for (let i = 0; i < 20; i++) await tpdbArt();
    // Each budget spent its own short window; the API refusal stays
    // fail-fast. The artwork overflow waits since VELV-369, and its caps
    // are pinned by the budget-independence and CDN-sharing tests.
    await assert.rejects(tpdbApi(), blocked);
  }
  // The short windows are empty again, but each minute budget is spent.
  at(30_000);
  await assert.rejects(tpdbApi(), blocked);
  await assert.rejects(tpdbArt(), blocked);
  at(59_999);
  await assert.rejects(tpdbApi(), blocked);
  assert.equal(sent.length, 120);
  at(60_000);
  for (let i = 0; i < 20; i++) await tpdbApi();
  await assert.rejects(tpdbApi(), blocked);
  assert.equal(sent.length, 140);
});

test("failed TPDB attempts consume the budget and blocked attempts do not", async (t) => {
  const at = regionClock(t, 4);
  const sent = mockFetch(t, (url) =>
    json(url.pathname === "/failure" ? 500 : 200),
  );
  for (let i = 0; i < 20; i++) {
    await assert.rejects(tpdbApi("test-api-key", "/failure"), {
      code: "upstream_unavailable",
      upstreamStatus: 500,
    });
  }
  await assert.rejects(tpdbApi(), blocked);
  at(5_000);
  for (let i = 0; i < 30; i++) await assert.rejects(tpdbApi(), blocked);
  assert.equal(sent.length, 20);
  // Had the 31 refusals counted, fewer than 20 would pass here and the
  // minute would already be spent.
  at(10_000);
  for (let i = 0; i < 20; i++) await tpdbApi();
  await assert.rejects(tpdbApi(), blocked);
  at(20_000);
  for (let i = 0; i < 20; i++) await tpdbApi();
  at(30_000);
  await assert.rejects(tpdbApi(), blocked);
  assert.equal(sent.length, 60);
});

test("a TPDB 429 rejects as upstream_rate_limited and still counts", async (t) => {
  regionClock(t, 5);
  const sent = mockFetch(t, (url) => json(url.pathname === "/429" ? 429 : 200));
  await assert.rejects(tpdbApi("test-api-key", "/429"), refusedByTpdb);
  // Without Retry-After the next request dispatches at once; the refused
  // dispatch holds one of the API budget's 20 short-window slots.
  for (let i = 0; i < 19; i++) await tpdbApi();
  await assert.rejects(tpdbApi(), blocked);
  assert.equal(sent.length, 20);
});

test("Retry-After seconds pause every TPDB dispatch until the exact boundary", async (t) => {
  const at = regionClock(t, 6);
  const sent = mockFetch(t, (url) =>
    url.pathname === "/429" ? json(429, { "retry-after": "30" }) : json(),
  );
  await assert.rejects(tpdbApi("test-api-key", "/429"), refusedByTpdb);
  for (const offset of [0, 15_000, 29_999]) {
    at(offset);
    await assert.rejects(tpdbApi("another-key-1"), blocked);
    await assert.rejects(tpdbArt(), blocked);
    await assert.rejects(
      tpdbApi("test-api-key", "/scenes", "https://API.theporndb.net"),
      blocked,
    );
  }
  assert.equal(hits(sent, "api.theporndb.net"), 1, "no dispatch in cooldown");
  // The TPDB cooldown leaves StashDB alone.
  await stash();
  at(30_000);
  await tpdbApi("another-key-1");
  await tpdbArt();
  // Artwork dispatches to its real CDN host (VELV-354); the shared cooldown
  // released both hosts at the boundary.
  assert.equal(hits(sent, "api.theporndb.net"), 2);
  assert.equal(hits(sent, "cdn.theporndb.net"), 1);
  assert.equal(hits(sent, "stashdb.org"), 1);
});

test("an HTTP-date Retry-After pauses TPDB on the monotonic clock", async (t) => {
  const at = regionClock(t, 7);
  let wall = WALL;
  t.mock.method(Date, "now", () => wall);
  const sent = mockFetch(t, (url) =>
    url.pathname === "/429"
      ? json(429, { "retry-after": new Date(WALL + 45_000).toUTCString() })
      : json(),
  );
  await assert.rejects(tpdbApi("test-api-key", "/429"), refusedByTpdb);
  // A wall-clock jump past the date releases nothing early.
  wall = WALL + 3_600_000;
  at(44_999);
  await assert.rejects(tpdbApi(), blocked);
  assert.equal(sent.length, 1);
  at(45_000);
  await tpdbApi();
  assert.equal(sent.length, 2);
});

test("missing, malformed, and past Retry-After values arm no TPDB cooldown", async (t) => {
  regionClock(t, 8);
  t.mock.method(Date, "now", () => WALL);
  let retryAfter: string | undefined;
  const sent = mockFetch(t, (url) =>
    url.pathname === "/429"
      ? json(429, retryAfter === undefined ? {} : { "retry-after": retryAfter })
      : json(),
  );
  for (const value of [
    undefined,
    "later",
    "",
    new Date(WALL - 60_000).toUTCString(),
  ]) {
    retryAfter = value;
    const before = sent.length;
    await assert.rejects(tpdbApi("test-api-key", "/429"), refusedByTpdb);
    await tpdbApi();
    assert.equal(
      sent.length,
      before + 2,
      `Retry-After ${JSON.stringify(value)} blocked the next request`,
    );
  }
});

test("StashDB keeps one 60-per-minute window and ignores Retry-After", async (t) => {
  regionClock(t, 9);
  const sent = mockFetch(t, (url) =>
    url.pathname === "/429" ? json(429, { "retry-after": "30" }) : json(),
  );
  // 30 in one instant: StashDB has no short window.
  await Promise.all(Array.from({ length: 30 }, () => stash()));
  await assert.rejects(stash("/429"), {
    code: "upstream_unavailable",
    status: 502,
    upstreamStatus: 429,
  });
  // Its Retry-After arms no cooldown: the rest of the minute dispatches.
  for (let i = 0; i < 29; i++) await stash();
  await assert.rejects(stash(), blocked);
  assert.equal(sent.length, 60);
});

test("a custom TPDB host has no gate and its Retry-After pauses nothing", async (t) => {
  regionClock(t, 10);
  t.mock.method(Date, "now", () => WALL);
  const sent = mockFetch(t, (url) =>
    url.pathname === "/429" ? json(429, { "retry-after": "30" }) : json(),
  );
  for (let i = 0; i < 70; i++) {
    await (i % 2 === 0
      ? tpdbApi(`fixture-key-${i}`, "/scenes", MIRROR)
      : tpdbArt(MIRROR));
  }
  // The 429 is named after the service, whatever the host.
  await assert.rejects(tpdbApi("test-api-key", "/429", MIRROR), refusedByTpdb);
  await tpdbApi("test-api-key", "/scenes", MIRROR);
  await tpdbApi();
  assert.equal(hits(sent, "tpdb-mirror.example"), 72);
  assert.equal(hits(sent, "api.theporndb.net"), 1);
});

test("a FlareSolverr solve takes one TPDB dispatch", async (t) => {
  const at = regionClock(t, 11);
  t.mock.method(Date, "now", () => WALL);
  withFlareSolverr(t);
  let challengeNext = false;
  const sent = mockFetch(t, (url) => {
    if (url.hostname === "flaresolverr.test") return flareSolved();
    if (url.pathname === "/challenged" && challengeNext) {
      challengeNext = false;
      return new Response(CHALLENGE_PAGE, {
        status: 403,
        headers: { "content-type": "text/html" },
      });
    }
    return json();
  });

  // 17 spent: direct 18, solve 19, replay 20, so the request is served and
  // the short window is full.
  for (let i = 0; i < 17; i++) await tpdbApi();
  challengeNext = true;
  await tpdbApi("test-api-key", "/challenged");
  assert.equal(hits(sent, "api.theporndb.net"), 19);
  assert.equal(hits(sent, "flaresolverr.test"), 1);
  await assert.rejects(tpdbApi(), blocked);

  // 18 spent: direct 19, solve 20, replay 21, so the replay is refused
  // before it reaches TPDB.
  at(60_000);
  resetTpdbChallengeState();
  for (let i = 0; i < 18; i++) await tpdbApi();
  challengeNext = true;
  await assert.rejects(tpdbApi("test-api-key", "/challenged"), blocked);
  assert.equal(
    hits(sent, "api.theporndb.net"),
    19 + 19,
    "18 dispatches and the direct attempt",
  );
  assert.equal(hits(sent, "flaresolverr.test"), 2);
});

test("a TPDB 429 is never sent to FlareSolverr", async (t) => {
  regionClock(t, 12);
  t.mock.method(Date, "now", () => WALL);
  withFlareSolverr(t);
  // An HTML 429 still is no challenge.
  const sent = mockFetch(t, (url) =>
    url.hostname === "flaresolverr.test"
      ? flareSolved()
      : new Response(CHALLENGE_PAGE, {
          status: 429,
          headers: { "content-type": "text/html" },
        }),
  );
  await assert.rejects(tpdbApi(), refusedByTpdb);
  assert.equal(hits(sent, "api.theporndb.net"), 1);
  assert.equal(hits(sent, "flaresolverr.test"), 0);
});

// The review found that the old one-hour cap cut valid cooldowns short.
test("a Retry-After beyond one hour pauses TPDB until its exact end", async (t) => {
  const at = regionClock(t, 13);
  t.mock.method(Date, "now", () => WALL);
  const sent = mockFetch(t, (url) =>
    url.pathname === "/429" ? json(429, { "retry-after": "3601" }) : json(),
  );
  await assert.rejects(tpdbApi("test-api-key", "/429"), refusedByTpdb);
  for (const offset of [3_600_000, 3_600_999]) {
    at(offset);
    await assert.rejects(tpdbApi(), blocked);
    await assert.rejects(tpdbArt(), blocked);
  }
  assert.equal(sent.length, 1, "no dispatch in cooldown");
  at(3_601_000);
  await tpdbApi();
  assert.equal(sent.length, 2);
});

test("Retry-After dates that only a lenient parser reads arm no TPDB cooldown", async (t) => {
  regionClock(t, 14);
  // Date.parse reads both values as later than this wall time: the first
  // has no weekday and reads 30 s ahead, the second rolls Feb 31 into
  // March 3.
  t.mock.method(Date, "now", () => Date.UTC(2027, 0, 10));
  let retryAfter = "";
  const sent = mockFetch(t, (url) =>
    url.pathname === "/429" ? json(429, { "retry-after": retryAfter }) : json(),
  );
  for (const value of [
    "Jan 10 2027 00:00:30 GMT",
    "Sun, 31 Feb 2027 00:00:00 GMT",
  ]) {
    retryAfter = value;
    const before = sent.length;
    await assert.rejects(tpdbApi("test-api-key", "/429"), refusedByTpdb);
    await tpdbApi();
    assert.equal(
      sent.length,
      before + 2,
      `Retry-After ${JSON.stringify(value)} blocked the next request`,
    );
  }
});

test("a TPDB 429 that FlareSolverr reports is never replayed and pauses TPDB", async (t) => {
  const at = regionClock(t, 15);
  t.mock.method(Date, "now", () => WALL);
  withFlareSolverr(t);
  let challengeNext = true;
  const sent = mockFetch(t, (url) => {
    if (url.hostname === "flaresolverr.test") return flareRateLimited();
    if (challengeNext) {
      challengeNext = false;
      return new Response(CHALLENGE_PAGE, {
        status: 403,
        headers: { "content-type": "text/html" },
      });
    }
    return json();
  });

  await assert.rejects(tpdbApi(), refusedByTpdb);
  assert.equal(hits(sent, "api.theporndb.net"), 1, "no replay");
  assert.equal(hits(sent, "flaresolverr.test"), 1);

  // The solver's Retry-After arms the shared TPDB cooldown.
  at(59_999);
  await assert.rejects(tpdbApi(), blocked);
  await assert.rejects(tpdbArt(), blocked);
  assert.equal(hits(sent, "api.theporndb.net"), 1, "no dispatch in cooldown");
  at(60_000);
  await tpdbApi();
  assert.equal(hits(sent, "api.theporndb.net"), 2);
  assert.equal(hits(sent, "flaresolverr.test"), 1);
});

// The remaining gate decisions from VELV-356: only a 429 response may arm
// the Retry-After cooldown, the request deadline must abort a hung
// dispatch, and the 429 rejection names TPDB. Regions 16-18 keep these
// tests clear of the window entries and cooldowns that the tests above
// leave behind.
test("a non-429 TPDB status with Retry-After arms no cooldown", async (t) => {
  regionClock(t, 16);
  const sent = mockFetch(t, (url) =>
    url.pathname === "/degraded" ? json(503, { "retry-after": "300" }) : json(),
  );
  // A 503 with Retry-After still surfaces as an upstream failure; the
  // header belongs to TPDB's own retry advice, not to Velvarr's gate.
  await assert.rejects(tpdbApi("test-api-key", "/degraded"), (error) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.status, 502);
    assert.equal(error.code, "upstream_unavailable");
    assert.equal(error.upstreamStatus, 503);
    return true;
  });
  // A 503 Retry-After never pauses TPDB: the next dispatch goes through.
  await tpdbApi();
  assert.equal(sent.length, 2);
});

test("the request deadline aborts a hung TPDB call", async (t) => {
  regionClock(t, 17);
  // No FlareSolverr hook, so the direct dispatch is the call the deadline
  // aborts. Save and restore the ambient value as withFlareSolverr does.
  const savedFlareUrl = process.env.VELVARR_TPDB_FLARESOLVER_URL;
  delete process.env.VELVARR_TPDB_FLARESOLVER_URL;
  t.after(() => {
    if (savedFlareUrl === undefined)
      delete process.env.VELVARR_TPDB_FLARESOLVER_URL;
    else process.env.VELVARR_TPDB_FLARESOLVER_URL = savedFlareUrl;
  });
  // A fetch that never settles and rejects only when the caller's signal
  // aborts, like undici does against a silent upstream.
  t.mock.method(
    globalThis,
    "fetch",
    (_input: string | URL | Request, init?: RequestInit) => {
      const { promise, reject } = Promise.withResolvers<Response>();
      init?.signal?.addEventListener("abort", () => {
        const err = new Error("This operation was aborted");
        err.name = "AbortError";
        reject(err);
      });
      return promise;
    },
  );
  // The deadline arms a real setTimeout, so this test runs against the
  // platform clock; fake timers cannot separate the 50 ms abort from the
  // watchdog that must stay armed when the deadline never fires. The race
  // fails this test in 500 ms instead of hanging the suite.
  const stillHung = Promise.withResolvers<"still-hung">();
  setTimeout(() => stillHung.resolve("still-hung"), 500);
  const outcome = await Promise.race([
    requestJsonBytes(TPDB, "/hung", "test-api-key", {
      service: "tpdb",
      timeoutMs: 50,
    }).then(
      () => "served" as const,
      (error) => error,
    ),
    stillHung.promise,
  ]);
  assert.ok(
    outcome instanceof AppError,
    `deadline did not abort the hung call: ${String(outcome)}`,
  );
  assert.equal((outcome as AppError).status, 504);
  assert.equal((outcome as AppError).code, "upstream_timeout");
});

test("a TPDB 429 error names TPDB and the upstream status", async (t) => {
  regionClock(t, 18);
  const sent = mockFetch(t, (url) =>
    url.pathname === "/429" ? json(429, { "retry-after": "10" }) : json(),
  );
  await assert.rejects(tpdbApi("test-api-key", "/429"), (error) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.status, 503);
    assert.equal(error.code, "upstream_rate_limited");
    assert.equal(error.upstreamStatus, 429);
    assert.equal(
      error.message,
      "TPDB is rate limiting Velvarr. Try again shortly.",
    );
    return true;
  });
  assert.equal(sent.length, 1);
});

// --- VELV-356 residue: the module-global gates' own refusal copy ---
// The limiter-section tests drive budget copies; these drive the real
// providerGates through requestJsonBytes, so the PROVIDER_BUDGETS literals
// themselves are on the wire.

test("the real TPDB short-window refusal names TPDB and its window", async (t) => {
  const at = regionClock(t, 19);
  const sent = mockFetch(t);
  for (let i = 0; i < 20; i++) await tpdbApi();
  at(5_000);
  await assert.rejects(tpdbApi(), (error) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.status, 503);
    assert.equal(error.code, "upstream_rate_limited");
    assert.equal(
      error.message,
      "TPDB allows 20 requests per 10 seconds. Velvarr paused new requests. Try again shortly.",
    );
    return true;
  });
  assert.equal(sent.length, 20);
});

test("the real TPDB minute-window refusal names the minute", async (t) => {
  const at = regionClock(t, 20);
  const sent = mockFetch(t);
  for (const offset of [0, 10_000, 20_000]) {
    at(offset);
    for (let i = 0; i < 20; i++) await tpdbApi();
  }
  at(30_000);
  await assert.rejects(tpdbApi(), (error) => {
    assert.ok(error instanceof AppError);
    assert.equal(
      error.message,
      "TPDB allows 60 requests per minute. Velvarr paused new requests. Try again shortly.",
    );
    return true;
  });
  assert.equal(sent.length, 60);
});

test("the real StashDB gate refusal names StashDB and the minute", async (t) => {
  regionClock(t, 21);
  const sent = mockFetch(t);
  await Promise.all(Array.from({ length: 60 }, () => stash()));
  await assert.rejects(stash(), (error) => {
    assert.ok(error instanceof AppError);
    assert.equal(
      error.message,
      "StashDB allows 60 requests per minute. Velvarr paused new requests. Try again shortly.",
    );
    return true;
  });
  assert.equal(sent.length, 60);
});

test("an invalid FlareSolverr URL warns the disabled notice exactly once", async (t) => {
  regionClock(t, 22);
  const saved = process.env.VELVARR_TPDB_FLARESOLVER_URL;
  process.env.VELVARR_TPDB_FLARESOLVER_URL = "not-a-url";
  resetTpdbChallengeState();
  const warns: string[] = [];
  const warn = t.mock.method(console, "warn", (...args: unknown[]) => {
    warns.push(args.map(String).join(" "));
  });
  t.after(() => {
    warn.mock.restore();
    if (saved === undefined) delete process.env.VELVARR_TPDB_FLARESOLVER_URL;
    else process.env.VELVARR_TPDB_FLARESOLVER_URL = saved;
    resetTpdbChallengeState();
  });
  const sent = mockFetch(t);
  await tpdbApi();
  await tpdbApi();
  assert.deepEqual(warns, [
    "[tpdb] VELVARR_TPDB_FLARESOLVER_URL (or its alias VELVARR_TPDB_FLARESOLVERR_URL) is not a valid URL; FlareSolverr handling is disabled",
  ]);
  assert.equal(sent.length, 2, "the hook stays disabled for both calls");
});
// VELV-354: real TPDB artwork resolves to the CDN hosts, and the two hosts
// share one artwork budget, so a burst cannot dodge the window by splitting
// across hosts. VELV-365 moved that budget out of the API host's state; the
// Retry-After cooldown stays shared with the API (the test after this one).
test("TPDB artwork on the CDN hosts shares one artwork budget", async (t) => {
  const at = regionClock(t, 23);
  const sent = mockFetch(t);
  await Promise.all(Array.from({ length: 20 }, () => tpdbArt()));
  // The 21st dispatch, from the second CDN host, shares the artwork budget:
  // it waits out the 10-second window (VELV-369) and only then dispatches
  // on thumb.theporndb.net. A per-host window would have dispatched at
  // once, so the waited time pins the sharing.
  await tpdbArt(TPDB_THUMB);
  assert.ok(
    at.waitedMs() >= 10_000,
    "the shared-budget overflow waited for the window",
  );
  assert.equal(hits(sent, "cdn.theporndb.net"), 20);
  assert.equal(hits(sent, "thumb.theporndb.net"), 1);
  assert.equal(sent.length, 21);
});
// VELV-367: the outer timer fires while a FlareSolverr solve is still
// running, and the failure that surfaces afterwards is the replay's network
// error. Classification must follow the abort reason of the call that
// failed: a plain TypeError is never a deadline, even though
// controller.signal.aborted is true by then.
test("a replay network error after the outer deadline fired is unavailable, not a timeout", async (t) => {
  regionClock(t, 24);
  withFlareSolverr(t);
  let tpdbCalls = 0;
  // The deadlines under test are the real timers that requestBounded
  // (setTimeout) and each replay (AbortSignal.timeout) arm on the platform
  // clock, so fake timers cannot drive them; the solve resolves late on a
  // real timer and outlives the caller's 30 ms deadline. The solve budget
  // (75000 ms in production) is the solve's own deadline, not the caller's,
  // so the mock ignores the caller's signal entirely.
  const solved = Promise.withResolvers<Response>();
  const sent = mockFetch(t, (url) => {
    if (url.hostname === "flaresolverr.test") return solved.promise;
    tpdbCalls++;
    if (tpdbCalls === 1) {
      return new Response(CHALLENGE_PAGE, {
        status: 403,
        headers: { "content-type": "text/html" },
      });
    }
    // The replay fails like a reset connection: a plain TypeError, no abort.
    throw new TypeError("fetch failed");
  });
  setTimeout(() => solved.resolve(flareSolved()), 100);
  await assert.rejects(
    requestJsonBytes(TPDB, "/scenes", "test-api-key", {
      service: "tpdb",
      timeoutMs: 30,
    }),
    (error) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.status, 502);
      assert.equal(error.code, "upstream_unavailable");
      return true;
    },
  );
  // The deadline fired mid-solve, yet the solve finished and the replay was
  // attempted; the failure is the replay's, not the direct call's.
  assert.equal(hits(sent, "api.theporndb.net"), 2);
  assert.equal(hits(sent, "flaresolverr.test"), 1);
});

// The flip side (VELV-367): a replay killed by its own fresh timeoutMs is a
// deadline and reports upstream_timeout, even though the outer timer has
// fired meanwhile too (a replay starts after the solve, so its fresh timeout
// always fires after the outer one).
test("a replay killed by its own fresh timeout still reports upstream_timeout", async (t) => {
  regionClock(t, 25);
  withFlareSolverr(t);
  let tpdbCalls = 0;
  t.mock.method(
    globalThis,
    "fetch",
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname === "flaresolverr.test") return flareSolved();
      tpdbCalls++;
      if (tpdbCalls === 1) {
        return new Response(CHALLENGE_PAGE, {
          status: 403,
          headers: { "content-type": "text/html" },
        });
      }
      // Reject with the replay signal's own reason when its deadline fires,
      // like undici does.
      const { promise, reject } = Promise.withResolvers<Response>();
      init?.signal?.addEventListener("abort", () => {
        reject(
          new DOMException(
            "This operation was aborted due to timeout",
            "TimeoutError",
          ),
        );
      });
      return promise;
    },
  );
  await assert.rejects(
    requestJsonBytes(TPDB, "/scenes", "test-api-key", {
      service: "tpdb",
      timeoutMs: 30,
    }),
    (error) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.status, 504);
      assert.equal(error.code, "upstream_timeout");
      return true;
    },
  );
  assert.equal(tpdbCalls, 2);
});

// VELV-365: a Browse grid's poster burst draws the artwork budget, so it
// cannot spend the API budget that page 2, detail pages, search, and the
// discovery loop need. VELV-369: the overflow waits out the window, so all
// 24 dispatch.
test("24 artwork fetches in one window all dispatch; the next API call is untouched", async (t) => {
  const at = regionClock(t, 26);
  const sent = mockFetch(t);
  const results = await Promise.allSettled(
    Array.from({ length: 24 }, () => tpdbArt()),
  );
  const fulfilled = results.filter((r) => r.status === "fulfilled").length;
  assert.equal(
    fulfilled,
    24,
    "every artwork dispatch waits out the window and succeeds",
  );
  assert.ok(at.waitedMs() >= 10_000, "the overflow waited out the window");
  assert.equal(
    hits(sent, "cdn.theporndb.net"),
    24,
    "the artwork burst fills its own 20-per-10-seconds window plus the waited overflow",
  );
  await tpdbApi();
  assert.equal(
    hits(sent, "api.theporndb.net"),
    1,
    "the next metadata call dispatches",
  );
});

// The cooldown is provider-wide in both directions: a 429 from the artwork
// CDN must pause the API host; the region-6 test pins the reverse.
test("a Retry-After from artwork pauses the API host too", async (t) => {
  const at = regionClock(t, 27);
  const sent = mockFetch(t, (url) =>
    url.hostname === "cdn.theporndb.net"
      ? json(429, { "retry-after": "30" })
      : json(),
  );
  await assert.rejects(tpdbArt(), refusedByTpdb);
  at(29_999);
  await assert.rejects(tpdbApi(), blocked);
  await assert.rejects(tpdbArt(), blocked);
  assert.equal(
    hits(sent, "api.theporndb.net"),
    0,
    "no dispatch in the shared cooldown",
  );
  at(30_000);
  await tpdbApi();
  assert.equal(hits(sent, "api.theporndb.net"), 1);
});

// VELV-369: a provider-announced pause is never waited out — the artwork
// dispatch wait returns at once when the cooldown is armed, on both hosts.
test("an armed TPDB cooldown refuses waiting artwork dispatches at once", async (t) => {
  const at = regionClock(t, 28);
  const sent = mockFetch(t, (url) =>
    url.hostname === "cdn.theporndb.net"
      ? json(429, { "retry-after": "30" })
      : json(),
  );
  await assert.rejects(tpdbArt(), refusedByTpdb);
  await assert.rejects(tpdbArt(), blocked);
  await assert.rejects(tpdbApi(), blocked);
  assert.equal(at.waitedMs(), 0, "the cooldown refusal waited no ticks");
  assert.equal(sent.length, 1, "no dispatch in the shared cooldown");
});

// VELV-369: the dispatch wait is bounded — when the minute window holds no
// room until long after the budget expires, the overflow still refuses.
test("the artwork dispatch wait gives up at its deadline", async (t) => {
  const at = regionClock(t, 29);
  const sent = mockFetch(t);
  // Three short-window bursts, spaced one window apart, fill the minute.
  for (const offset of [0, 10_000, 20_000]) {
    at(offset);
    for (let i = 0; i < 20; i++) await tpdbArt();
  }
  assert.equal(sent.length, 60);
  // The minute window only frees at 60 s; the 12 s wait budget expires
  // first. The seam steps 1 s per tick to reach it.
  setProviderGateWaitSleepForTest(async () => at.advance(1_000));
  await assert.rejects(tpdbArt(), blocked);
  assert.equal(sent.length, 60, "the deadline expiry never reaches fetch");
});
