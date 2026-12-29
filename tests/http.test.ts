import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fc from "fast-check";
import packageJson from "../package.json" with { type: "json" };

import {
  AppError,
  requestBytes,
  requestJsonBytes,
  upstreamCheckError,
} from "../src/server/http.ts";
import {
  PROVIDER_BUDGETS,
  createProviderRateLimit,
  parseHttpDate,
  parseRetryAfter,
  type ProviderBudget,
} from "../src/lib/provider-gate.ts";

// The unit tests below drive the shared limiter logic with the budgets the
// module-global instances use; the StashDB budget test through
// requestJsonBytes and tests/tpdb-rate-limit.test.ts pin the real
// PROVIDER_BUDGETS values end to end.
const STASHDB_BUDGET: ProviderBudget = {
  name: "StashDB",
  windows: [{ limit: 60, windowMs: 60_000, window: "minute" }],
};

const TPDB_BUDGET: ProviderBudget = {
  name: "TPDB",
  windows: [
    { limit: 60, windowMs: 60_000, window: "minute" },
    { limit: 20, windowMs: 10_000, window: "10 seconds" },
  ],
  honorRetryAfter: true,
};

// A whole second (2027-01-15), so an HTTP-date built from it round-trips
// exactly through toUTCString.
const WALL = 1_800_000_000_000;

const REQUESTS = 200;
// Keep-alive leaves at most the in-flight socket plus a freshly opened
// replacement open; a leaked unread body pins one socket per request.
const BOUNDED = 3;

function neverEndingErrorServer(): Promise<Server> {
  const { promise, resolve } = Promise.withResolvers<Server>();
  const server: Server = createServer((_req, res) => {
    res.writeHead(500, { "content-type": "text/plain" });
    res.write("x".repeat(65536));
    // Deliberately never end(): the error body stays open, like a
    // wedged upstream.
  });
  server.listen(0, "127.0.0.1", () => resolve(server));
  return promise;
}

function mismatchedTypeServer(): Promise<Server> {
  const { promise, resolve } = Promise.withResolvers<Server>();
  const server: Server = createServer((_req, res) => {
    // 200 OK with a non-JSON body that never ends: trips the content-type
    // guard, whose throw abandons the body unread mid-stream.
    res.writeHead(200, { "content-type": "text/plain" });
    res.write("not json");
  });
  server.listen(0, "127.0.0.1", () => resolve(server));
  return promise;
}

function openConnections(server: Server): Promise<number> {
  const { promise, resolve, reject } = Promise.withResolvers<number>();
  server.getConnections((err, n) => (err ? reject(err) : resolve(n)));
  return promise;
}

// Socket teardown is a real OS event that fake timers cannot drive, so the
// steady-state count is polled until it settles (immediately when the bodies
// are released) instead of sleeping a guessed duration.
async function settledOpen(server: Server): Promise<number> {
  const deadline = Date.now() + 2000;
  for (;;) {
    const open = await openConnections(server);
    if (open <= BOUNDED || Date.now() > deadline) return open;
    await new Promise((r) => setTimeout(r, 25));
  }
}

function track(server: Server, t: { after: (fn: () => void) => unknown }) {
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
}

test("unread error bodies keep no sockets open after repeated 500s", async (t) => {
  const server = await neverEndingErrorServer();
  track(server, t);
  const addr = server.address() as AddressInfo;
  const token = "test-token";
  const codes = new Set<string>();
  for (let i = 0; i < REQUESTS; i++) {
    try {
      await requestJsonBytes(`http://127.0.0.1:${addr.port}`, "/x", token);
      assert.fail("request should have thrown");
    } catch (err) {
      assert.ok(err instanceof AppError, `expected AppError, got ${err}`);
      codes.add(err.code);
    }
  }
  assert.deepEqual([...codes], ["upstream_unavailable"]);
  const open = await settledOpen(server);
  assert.ok(
    open <= BOUNDED,
    `${open} sockets still open after ${REQUESTS} error responses; body cancel is missing`,
  );
});

test("an unexpected content type keeps no sockets open when repeated", async (t) => {
  const server = await mismatchedTypeServer();
  track(server, t);
  const addr = server.address() as AddressInfo;
  const token = "test-token";
  const codes = new Set<string>();
  for (let i = 0; i < REQUESTS; i++) {
    try {
      await requestJsonBytes(`http://127.0.0.1:${addr.port}`, "/x", token);
      assert.fail("request should have thrown");
    } catch (err) {
      assert.ok(err instanceof AppError, `expected AppError, got ${err}`);
      codes.add(err.code);
    }
  }
  assert.deepEqual([...codes], ["upstream_bad_response"]);
  const open = await settledOpen(server);
  assert.ok(
    open <= BOUNDED,
    `${open} sockets still open after ${REQUESTS} content-type rejections; body cancel is missing`,
  );
});

test("provider API and artwork requests identify the current Velvarr version", async (t) => {
  const seen: { ua: string | undefined; hasKey: boolean }[] = [];
  const { promise, resolve } = Promise.withResolvers<Server>();
  const server: Server = createServer((req, res) => {
    seen.push({
      ua: req.headers["user-agent"],
      hasKey: req.headers.apikey !== undefined,
    });
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
  server.listen(0, "127.0.0.1", () => resolve(server));
  await promise;
  track(server, t);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (const service of ["stashdb", "tpdb"] as const) {
    await requestJsonBytes(base, "/graphql", "test-api-key", { service });
    await requestBytes(base, "/images/fixture", "", { service });
  }
  const ua = `Velvarr/${packageJson.version} (+https://github.com/Skare69/velvarr)`;
  assert.deepEqual(seen, [
    { ua, hasKey: true },
    { ua, hasKey: false },
    { ua, hasKey: false },
    { ua, hasKey: false },
  ]);
});

function rateLimited(error: unknown): boolean {
  assert.ok(error instanceof AppError);
  assert.equal(error.status, 503);
  assert.equal(error.code, "upstream_rate_limited");
  assert.equal(error.upstreamStatus, undefined);
  assert.deepEqual(upstreamCheckError(error), {
    code: error.code,
    message: error.message,
  });
  return true;
}

test("public StashDB API and artwork share a budget across credentials", async (t) => {
  let clock = 0;
  t.mock.method(performance, "now", () => clock);
  const sent: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = new URL(String(input));
    sent.push(url.hostname);
    return new Response("{}", {
      status:
        url.pathname === "/failure" ? 503 : url.pathname === "/429" ? 429 : 200,
      headers: {
        "content-type": "application/json",
        ...(url.pathname === "/429" ? { "retry-after": "30" } : {}),
      },
    });
  });

  // Invalid requests consume no provider budget.
  await assert.rejects(
    requestJsonBytes("https://stashdb.org", "/graphql", "bad", {
      service: "stashdb",
    }),
    { code: "invalid_token" },
  );
  const api = () =>
    requestJsonBytes("https://stashdb.org", "/graphql", "test-api-key", {
      service: "stashdb",
    });
  const art = () =>
    requestBytes("https://stashdb.org", "/images/fixture", "", {
      service: "stashdb",
    });
  await Promise.all(
    Array.from({ length: 60 }, (_, i) =>
      i % 2 === 0
        ? requestJsonBytes(
            "https://STASHDB.org",
            "/graphql",
            `fixture-key-${i}`,
            {
              service: "stashdb",
            },
          )
        : art(),
    ),
  );
  await assert.rejects(api(), rateLimited);
  await assert.rejects(art(), rateLimited);
  assert.equal(sent.length, 60, "blocked requests never reach fetch");

  // The public provider policy does not throttle a private Stash-Box.
  for (const base of [
    "http://127.0.0.1:6789",
    "https://private-stash.example",
  ]) {
    for (let i = 0; i < 61; i++) {
      await requestJsonBytes(base, "/graphql", "test-api-key", {
        service: "stashdb",
      });
    }
  }
  assert.equal(sent.filter((host) => host === "stashdb.org").length, 60);

  clock = 59_999;
  await assert.rejects(api(), rateLimited);
  clock = 60_000;
  // A failed upstream attempt still consumes one dispatch.
  await assert.rejects(
    requestJsonBytes("https://stashdb.org", "/failure", "test-api-key", {
      service: "stashdb",
    }),
    { code: "upstream_unavailable", upstreamStatus: 503 },
  );
  for (let i = 0; i < 59; i++) await api();
  await assert.rejects(api(), rateLimited);
  assert.equal(sent.filter((host) => host === "stashdb.org").length, 120);

  // A StashDB 429 keeps the generic upstream mapping and arms no cooldown;
  // only TPDB names it upstream_rate_limited (tests/tpdb-rate-limit.test.ts).
  clock = 120_000;
  await assert.rejects(
    requestJsonBytes("https://stashdb.org", "/429", "test-api-key", {
      service: "stashdb",
    }),
    { code: "upstream_unavailable", status: 502, upstreamStatus: 429 },
  );
  await api();
  assert.equal(sent.filter((host) => host === "stashdb.org").length, 122);
});

// A limiter on injected monotonic and wall clocks; tests move clock.now and
// clock.wall directly.
function limiter(budget: ProviderBudget) {
  const clock = { now: 0, wall: WALL };
  const slot = createProviderRateLimit(
    budget,
    ({ status, code, message }) => {
      throw new AppError(status, code, message);
    },
    () => clock.now,
    () => clock.wall,
  );
  return {
    clock,
    take: () => slot.take(),
    retryAfter: (header: string | null) => slot.retryAfter(header),
  };
}

function takeN(take: () => void, n: number): void {
  for (let i = 0; i < n; i++) take();
}

// A limiter with the dispatch wait wired (waitMs > 0): the fake sleep
// advances the same clock by the tick it was handed, so a waited dispatch
// runs in no real time and the tick count pins the wait's pacing exactly.
function waitingLimiter(budget: ProviderBudget, waitMs: number) {
  const clock = { now: 0, wall: WALL };
  const state = {
    starts: budget.windows.map(() => [] as number[]),
    cooldown: { cooldownUntil: -Infinity },
  };
  let ticks = 0;
  const slot = createProviderRateLimit(
    budget,
    ({ status, code, message }) => {
      throw new AppError(status, code, message);
    },
    () => clock.now,
    () => clock.wall,
    state,
    {
      waitMs,
      sleep: async (ms) => {
        clock.now += ms;
        ticks += 1;
      },
    },
  );
  return {
    clock,
    state,
    ticks: () => ticks,
    take: () => slot.take(),
    admitWithin: (maxWaitMs: number) => slot.admitWithin(maxWaitMs),
    dispatch: () => slot.dispatch(),
    retryAfter: (header: string | null) => slot.retryAfter(header),
  };
}

test("StashDB budget releases each request only at its window boundary", () => {
  const { clock, take } = limiter(STASHDB_BUDGET);
  // StashDB has no short window: 30 in one instant pass.
  takeN(take, 30);
  clock.now = 10_000;
  takeN(take, 30);
  clock.now = 59_999;
  assert.throws(take, rateLimited);
  clock.now = 60_000;
  takeN(take, 30);
  assert.throws(take, rateLimited);
  clock.now = 69_999;
  assert.throws(take, rateLimited);
  clock.now = 70_000;
  takeN(take, 30);
  assert.throws(take, rateLimited);
});

test("StashDB rate limit agrees with a rolling-window reference", () => {
  fc.assert(
    fc.property(
      fc.array(fc.integer({ min: 0, max: 2_000 }), {
        minLength: 100,
        maxLength: 300,
      }),
      (deltas) => {
        const { clock, take } = limiter(STASHDB_BUDGET);
        let accepted: number[] = [];
        for (const delta of deltas) {
          clock.now += delta;
          accepted = accepted.filter((time) => time > clock.now - 60_000);
          if (accepted.length === 60) {
            assert.throws(take, rateLimited);
          } else {
            take();
            accepted.push(clock.now);
          }
        }
      },
    ),
  );
});

test("TPDB budget caps a burst at 20 requests per 10 seconds", () => {
  const { clock, take } = limiter(TPDB_BUDGET);
  for (let i = 0; i < 20; i++) {
    clock.now = i * 100;
    take();
  }
  assert.throws(take, rateLimited);
  clock.now = 9_999;
  assert.throws(take, rateLimited);
  // Each request leaves the short window exactly 10 s after it started.
  clock.now = 10_000;
  take();
  assert.throws(take, rateLimited);
  clock.now = 10_099;
  assert.throws(take, rateLimited);
  clock.now = 10_100;
  take();
  assert.throws(take, rateLimited);
});

test("TPDB budget caps 60 requests per minute across short windows", () => {
  const { clock, take } = limiter(TPDB_BUDGET);
  for (const start of [0, 10_000, 20_000]) {
    clock.now = start;
    takeN(take, 20);
    assert.throws(take, rateLimited);
  }
  // The short window is empty again, but the minute is spent.
  clock.now = 30_000;
  assert.throws(take, rateLimited);
  clock.now = 59_999;
  assert.throws(take, rateLimited);
  clock.now = 60_000;
  takeN(take, 20);
  assert.throws(take, rateLimited);
});

test("a blocked TPDB take consumes neither window", () => {
  const { clock, take } = limiter(TPDB_BUDGET);
  takeN(take, 20);
  // Refused by the short window: had these counted, the minute would be
  // spent and the short window still full at 10 s.
  clock.now = 5_000;
  for (let i = 0; i < 100; i++) assert.throws(take, rateLimited);
  clock.now = 10_000;
  takeN(take, 20);
  clock.now = 20_000;
  takeN(take, 20);
  // Refused by the minute window: had these counted in the short window,
  // it would still be full at 60 s.
  clock.now = 55_000;
  for (let i = 0; i < 100; i++) assert.throws(take, rateLimited);
  clock.now = 60_000;
  takeN(take, 20);
  assert.throws(take, rateLimited);
});

test("TPDB rate limit agrees with a two-window rolling reference", () => {
  fc.assert(
    fc.property(
      // About 2 attempts per second on average: both caps trip regularly.
      fc.array(fc.integer({ min: 0, max: 1_000 }), {
        minLength: 100,
        maxLength: 300,
      }),
      (deltas) => {
        const { clock, take } = limiter(TPDB_BUDGET);
        let accepted: number[] = [];
        for (const delta of deltas) {
          clock.now += delta;
          accepted = accepted.filter((time) => time > clock.now - 60_000);
          const recent = accepted.filter(
            (time) => time > clock.now - 10_000,
          ).length;
          if (accepted.length === 60 || recent === 20) {
            assert.throws(take, rateLimited);
          } else {
            take();
            accepted.push(clock.now);
          }
        }
      },
    ),
  );
});

test("Retry-After seconds pause TPDB until the exact boundary", () => {
  const { clock, take, retryAfter } = limiter(TPDB_BUDGET);
  clock.now = 1_000;
  retryAfter("5");
  assert.throws(take, rateLimited);
  clock.now = 5_999;
  assert.throws(take, rateLimited);
  clock.now = 6_000;
  take();
});

test("an HTTP-date Retry-After pauses TPDB on the monotonic clock", () => {
  const { clock, take, retryAfter } = limiter(TPDB_BUDGET);
  clock.now = 500;
  retryAfter(new Date(WALL + 7_000).toUTCString());
  // A wall-clock jump after arming releases nothing early.
  clock.wall = WALL + 3_600_000;
  clock.now = 7_499;
  assert.throws(take, rateLimited);
  clock.now = 7_500;
  take();
});

test("invalid, zero, and past Retry-After values arm no TPDB cooldown", () => {
  // "-3" and "1.5" fail both the delay-seconds and the HTTP-date grammar.
  for (const header of [
    null,
    "",
    "  ",
    "soon",
    "-3",
    "1.5",
    "1e3",
    "0",
    new Date(WALL).toUTCString(),
    new Date(WALL - 5_000).toUTCString(),
  ]) {
    const { take, retryAfter } = limiter(TPDB_BUDGET);
    retryAfter(header);
    assert.doesNotThrow(
      take,
      `Retry-After ${JSON.stringify(header)} armed a cooldown`,
    );
  }
});

test("a later, shorter Retry-After never shortens an armed TPDB cooldown", () => {
  const { clock, take, retryAfter } = limiter(TPDB_BUDGET);
  retryAfter("30");
  clock.now = 1_000;
  retryAfter("5");
  retryAfter("soon");
  clock.now = 29_999;
  assert.throws(take, rateLimited);
  // A header that ends later extends the cooldown.
  retryAfter("10");
  clock.now = 39_998;
  assert.throws(take, rateLimited);
  clock.now = 39_999;
  take();
});

// The review found that the old one-hour cap cut valid cooldowns short: a
// 3601-second Retry-After now pauses TPDB until its exact end.
test("a Retry-After beyond one hour pauses TPDB in full", () => {
  const { clock, take, retryAfter } = limiter(TPDB_BUDGET);
  retryAfter("3601");
  clock.now = 3_600_000;
  assert.throws(take, rateLimited);
  clock.now = 3_600_999;
  assert.throws(take, rateLimited);
  clock.now = 3_601_000;
  take();
});

test("a Retry-After beyond any finite clock still keeps a real deadline", () => {
  const { clock, take, retryAfter } = limiter(TPDB_BUDGET);
  retryAfter("99999999999999999999");
  clock.now = Number.MAX_SAFE_INTEGER - 1;
  assert.throws(take, rateLimited);
  clock.now = Number.MAX_SAFE_INTEGER;
  take();
});

test("a budget without honorRetryAfter ignores Retry-After", () => {
  const { take, retryAfter } = limiter(STASHDB_BUDGET);
  retryAfter("30");
  take();
});

test("a take blocked by a TPDB cooldown consumes no window slot", () => {
  const { clock, take, retryAfter } = limiter(TPDB_BUDGET);
  retryAfter("5");
  for (let i = 0; i < 100; i++) {
    clock.now = i * 49;
    assert.throws(take, rateLimited);
  }
  clock.now = 5_000;
  takeN(take, 20);
  assert.throws(take, rateLimited);
});

// VELV-398: the dispatch wait's own loop — the waited path the artwork CDN
// hosts run when a burst overflows the window. The harness sleeps in fake
// ticks, so the pacing is exact and nothing waits in real time.
test("a waited dispatch sleeps out the window, admits at the boundary, and charges one slot", async () => {
  const g = waitingLimiter(
    {
      name: "Test",
      windows: [{ limit: 1, windowMs: 10_000, window: "10 seconds" }],
    },
    30_000,
  );
  g.take();
  await g.dispatch();
  assert.equal(
    g.ticks(),
    40,
    "one 250 ms tick per step until the window frees",
  );
  // Admitted at the exact boundary, where the taken start has just left
  // the window: the slot now holds the waited dispatch alone.
  assert.deepEqual(g.state.starts[0], [10_000]);
});

test("a waited dispatch refuses at its deadline with the window's refusal copy", async () => {
  const g = waitingLimiter(
    {
      name: "Test",
      windows: [{ limit: 1, windowMs: 60_000, window: "minute" }],
    },
    5_000,
  );
  g.take();
  await assert.rejects(g.dispatch(), (error: AppError) => {
    assert.equal(error.status, 503);
    assert.equal(error.code, "upstream_rate_limited");
    assert.equal(
      error.message,
      "Test allows 1 requests per minute. Velvarr paused new requests. Try again shortly.",
    );
    return true;
  });
  assert.equal(g.ticks(), 20, "slept exactly to the deadline, never past it");
  assert.deepEqual(
    g.state.starts[0],
    [0],
    "the refused dispatch recorded nothing",
  );
});

test("a waited dispatch refuses an armed cooldown at once and rounds the seconds up", async () => {
  const g = waitingLimiter(
    {
      name: "Test",
      windows: [{ limit: 60, windowMs: 60_000, window: "minute" }],
      honorRetryAfter: true,
    },
    5_000,
  );
  g.retryAfter("120");
  g.clock.now = 250;
  await assert.rejects(g.dispatch(), (error: AppError) => {
    assert.equal(error.status, 503);
    assert.equal(error.code, "upstream_rate_limited");
    // 119.75 s are left; the copy names whole seconds rounded up.
    assert.equal(
      error.message,
      "Test asked Velvarr to wait 120 more seconds. Velvarr paused new requests.",
    );
    return true;
  });
  assert.equal(g.ticks(), 0, "a provider-announced pause is never waited out");
});

test("a waited dispatch at the exact cooldown boundary waits out its budget", async () => {
  const g = waitingLimiter(
    {
      name: "Test",
      windows: [{ limit: 1, windowMs: 1_000_000, window: "long window" }],
    },
    5_000,
  );
  g.take();
  // The cooldown ends exactly now; the full window keeps the wait alive.
  g.state.cooldown.cooldownUntil = 10_000;
  g.clock.now = 10_000;
  await assert.rejects(g.dispatch(), (error: AppError) => {
    assert.equal(
      error.message,
      "Test allows 1 requests per long window. Velvarr paused new requests. Try again shortly.",
    );
    return true;
  });
  assert.equal(g.ticks(), 20, "the expired cooldown bound no longer refuses");
});

test("admitWithin sleeps out the window, records no entry, and the dispatch then charges", async () => {
  const g = waitingLimiter(
    {
      name: "Test",
      windows: [{ limit: 1, windowMs: 10_000, window: "10 seconds" }],
    },
    30_000,
  );
  g.take();
  await g.admitWithin(30_000);
  // The peek waited out the window (40 ticks, not the 120 its deadline
  // would cost), recorded no entry, and the expired start left at the
  // boundary when its last check pruned the window.
  assert.equal(g.ticks(), 40);
  assert.deepEqual(g.state.starts[0], [], "the peek wait recorded no entry");
  await g.dispatch();
  assert.deepEqual(
    g.state.starts[0],
    [10_000],
    "the dispatch charged the slot",
  );
});

test("admitWithin returns at once on an armed cooldown and at its deadline", async () => {
  const cooldown = waitingLimiter(
    {
      name: "Test",
      windows: [{ limit: 60, windowMs: 60_000, window: "minute" }],
      honorRetryAfter: true,
    },
    5_000,
  );
  cooldown.retryAfter("120");
  await cooldown.admitWithin(5_000);
  assert.equal(cooldown.ticks(), 0, "the cooldown exit slept no ticks");
  assert.deepEqual(cooldown.state.starts[0], []);

  const deadline = waitingLimiter(
    {
      name: "Test",
      windows: [{ limit: 1, windowMs: 1_000_000, window: "long window" }],
    },
    5_000,
  );
  deadline.take();
  await deadline.admitWithin(1_000);
  assert.equal(deadline.ticks(), 4, "slept exactly to its deadline");
  assert.deepEqual(
    deadline.state.starts[0],
    [0],
    "no entry at the deadline exit",
  );
});

test("admitWithin keeps waiting at the exact cooldown boundary", async () => {
  const g = waitingLimiter(
    {
      name: "Test",
      windows: [{ limit: 1, windowMs: 1_000_000, window: "long window" }],
    },
    30_000,
  );
  g.take();
  // The cooldown ends exactly now; the full window keeps the wait alive.
  g.state.cooldown.cooldownUntil = 10_000;
  g.clock.now = 10_000;
  await g.admitWithin(30_000);
  assert.equal(
    g.ticks(),
    120,
    "the expired cooldown no longer refuses, so the wait runs to its deadline",
  );
});

// The production seam: with no injected sleep the wait sleeps real 250 ms
// timer ticks, so this one waited dispatch runs against the wall clock.
test("the default wait sleeps real timer ticks and admits at the boundary", async () => {
  const state = {
    starts: [[] as number[]],
    cooldown: { cooldownUntil: -Infinity },
  };
  const slot = createProviderRateLimit(
    {
      name: "Test",
      windows: [{ limit: 1, windowMs: 300, window: "300 ms" }],
    },
    ({ status, code, message }) => {
      throw new AppError(status, code, message);
    },
    undefined,
    () => WALL,
    state,
    { waitMs: 5_000 },
  );
  slot.take();
  const start = performance.now();
  await slot.dispatch();
  const elapsed = performance.now() - start;
  assert.ok(
    elapsed >= 400,
    `the wait slept real ticks, not microtasks (${elapsed} ms)`,
  );
  assert.ok(
    elapsed < 4_000,
    "the wait admitted, it did not ride to the deadline",
  );
  // The taken start left the 300 ms window at the boundary; the slot holds
  // the waited dispatch alone.
  assert.equal(state.starts[0]!.length, 1);
});

test("parseRetryAfter reads delay-seconds and HTTP-dates", () => {
  assert.equal(parseRetryAfter("5", WALL), 5_000);
  assert.equal(parseRetryAfter(" 120 ", WALL), 120_000);
  assert.equal(parseRetryAfter("0", WALL), 0);
  assert.equal(parseRetryAfter("3600", WALL), 3_600_000);
  // The review found that the old one-hour cap cut valid cooldowns short.
  assert.equal(parseRetryAfter("3601", WALL), 3_601_000);
  assert.equal(
    parseRetryAfter("99999999999999999999", WALL),
    Number.MAX_SAFE_INTEGER,
  );
  assert.equal(
    parseRetryAfter(new Date(WALL + 7_000).toUTCString(), WALL),
    7_000,
  );
  assert.equal(parseRetryAfter(new Date(WALL - 7_000).toUTCString(), WALL), 0);
  // The review found that the old one-hour cap cut valid cooldowns short.
  assert.equal(
    parseRetryAfter(new Date(WALL + 86_400_000).toUTCString(), WALL),
    86_400_000,
  );
  for (const value of [null, "", "soon", "-3", "1.5", "1e3", "Infinity"]) {
    assert.equal(parseRetryAfter(value, WALL), 0, JSON.stringify(value));
  }
});

// The review found that the old one-hour cap cut valid cooldowns short, so
// the only bound left is the largest exact deadline.
test("property: parseRetryAfter is always a bounded, finite delay", () => {
  const header = fc.oneof(
    fc.string(),
    fc.constant(null),
    fc.nat().map(String),
    fc
      .integer({ min: -1e13, max: 1e13 })
      .map((ms) => new Date(WALL + ms).toUTCString()),
  );
  const nowMs = fc.double({ noNaN: true, noDefaultInfinity: true });
  fc.assert(
    fc.property(header, nowMs, (value, now) => {
      const delay = parseRetryAfter(value, now);
      assert.ok(
        Number.isFinite(delay) &&
          delay >= 0 &&
          delay <= Number.MAX_SAFE_INTEGER,
        `parseRetryAfter(${JSON.stringify(value)}, ${now}) = ${delay}`,
      );
    }),
  );
});

// The review found that the old one-hour cap cut valid cooldowns short:
// delay-seconds are honored in full up to the largest exact deadline.
test("property: delay-seconds ignore the clock and are honored in full", () => {
  fc.assert(
    fc.property(
      fc.integer({ min: 0, max: Number.MAX_SAFE_INTEGER }),
      fc.double({ noNaN: true, noDefaultInfinity: true }),
      (seconds, now) => {
        assert.equal(
          parseRetryAfter(String(seconds), now),
          Math.min(seconds * 1000, Number.MAX_SAFE_INTEGER),
        );
      },
    ),
  );
});

const DAY_NAMES = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];
const MONTH_NAMES = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

type HttpDateFields = {
  weekday: string;
  day: number;
  month: string;
  year: number;
  hour: number;
  minute: number;
  second: number;
};

// The three RFC 9110 HTTP-date forms, built field by field without the
// parser under test. The fields may name an impossible date.
function renderHttpDate(
  form: "imf" | "rfc850" | "asctime",
  f: HttpDateFields,
): string {
  const time = `${pad2(f.hour)}:${pad2(f.minute)}:${pad2(f.second)}`;
  switch (form) {
    case "imf":
      return `${f.weekday}, ${pad2(f.day)} ${f.month} ${f.year} ${time} GMT`;
    case "rfc850":
      return `${f.weekday}, ${pad2(f.day)}-${f.month}-${pad2(f.year % 100)} ${time} GMT`;
    case "asctime":
      return `${f.weekday} ${f.month} ${String(f.day).padStart(2, " ")} ${time} ${f.year}`;
  }
}

// The canonical renderings of one instant: IMF-fixdate and asctime name the
// weekday in three letters, RFC 850 in full.
function httpDates(ms: number): {
  imf: string;
  rfc850: string;
  asctime: string;
} {
  const d = new Date(ms);
  const fullDay = DAY_NAMES[d.getUTCDay()] ?? "";
  const fields: HttpDateFields = {
    weekday: fullDay.slice(0, 3),
    day: d.getUTCDate(),
    month: MONTH_NAMES[d.getUTCMonth()] ?? "",
    year: d.getUTCFullYear(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    second: d.getUTCSeconds(),
  };
  return {
    imf: renderHttpDate("imf", fields),
    rfc850: renderHttpDate("rfc850", { ...fields, weekday: fullDay }),
    asctime: renderHttpDate("asctime", fields),
  };
}

test("parseHttpDate reads IMF-fixdate, RFC 850, and asctime alike", () => {
  const target = WALL + 30_000;
  const forms = httpDates(target);
  assert.deepEqual(forms, {
    imf: "Fri, 15 Jan 2027 08:00:30 GMT",
    rfc850: "Friday, 15-Jan-27 08:00:30 GMT",
    asctime: "Fri Jan 15 08:00:30 2027",
  });
  assert.equal(forms.imf, new Date(target).toUTCString());
  for (const text of Object.values(forms)) {
    assert.equal(parseHttpDate(text, WALL), target, text);
    assert.equal(parseRetryAfter(text, WALL), 30_000, text);
    assert.equal(parseHttpDate(text.toUpperCase(), WALL), target, text);
  }
  // The RFC 9110 examples name one instant.
  const example = Date.UTC(1994, 10, 6, 8, 49, 37);
  for (const text of [
    "Sun, 06 Nov 1994 08:49:37 GMT",
    "Sunday, 06-Nov-94 08:49:37 GMT",
    "Sun Nov  6 08:49:37 1994",
  ]) {
    assert.equal(parseHttpDate(text, WALL), example, text);
  }
});

test("an asctime date pads a single-digit day with a space", () => {
  const feb6 = Date.UTC(2027, 1, 6, 8, 49, 37);
  assert.equal(httpDates(feb6).asctime, "Sat Feb  6 08:49:37 2027");
  assert.equal(parseHttpDate("Sat Feb  6 08:49:37 2027", WALL), feb6);
  assert.equal(parseRetryAfter("Sat Feb  6 08:49:37 2027", WALL), feb6 - WALL);
  assert.ok(Number.isNaN(parseHttpDate("Sat Feb 6 08:49:37 2027", WALL)));
  assert.equal(parseRetryAfter("Sat Feb 6 08:49:37 2027", WALL), 0);
});

test("an RFC 850 year more than 50 years ahead is in the past", () => {
  // WALL is in 2027: 76 and 77 are at most 50 years ahead, 78 is not.
  for (const expected of [
    Date.UTC(2076, 5, 1),
    Date.UTC(2077, 11, 31, 23, 59, 59),
    Date.UTC(1978, 0, 1),
    Date.UTC(2027, 0, 1),
  ]) {
    const text = httpDates(expected).rfc850;
    assert.equal(parseHttpDate(text, WALL), expected, text);
  }
});

test("parseHttpDate rejects dates that Date.parse accepts", () => {
  // No weekday: V8 reads it 30 s ahead of this wall clock.
  const jan10 = Date.UTC(2027, 0, 10);
  const noWeekday = "Jan 10 2027 00:00:30 GMT";
  assert.equal(Date.parse(noWeekday) - jan10, 30_000);
  assert.ok(Number.isNaN(parseHttpDate(noWeekday, jan10)));
  assert.equal(parseRetryAfter(noWeekday, jan10), 0);

  // An impossible date: V8 rolls Feb 31 into March 3.
  const feb1 = Date.UTC(2027, 1, 1);
  const feb31 = "Sun, 31 Feb 2027 00:00:00 GMT";
  assert.equal(Date.parse(feb31), Date.UTC(2027, 2, 3));
  assert.ok(Number.isNaN(parseHttpDate(feb31, feb1)));
  assert.equal(parseRetryAfter(feb31, feb1), 0);

  // The right format with the wrong weekday: 2027-01-15 is a Friday.
  const { imf, rfc850, asctime } = httpDates(WALL + 30_000);
  for (const text of [
    imf.replace("Fri,", "Sat,"),
    rfc850.replace("Friday,", "Saturday,"),
    asctime.replace("Fri ", "Sat "),
    // Each form names the weekday in its own length.
    imf.replace("Fri,", "Friday,"),
    rfc850.replace("Friday,", "Fri,"),
    // Other syntax Date.parse reads.
    "2027-01-15T08:00:30Z",
    "Fri, 15 Jan 2027 08:00:30 +0000",
    "Fri, 15 Jan 2027 08:00:30 UTC",
    "Fri, 15 Jan 2027 08:00:30",
    "Fri Jan 15 08:00:30 2027 GMT",
    "Fri, 15 Jan 2027 24:00:30 GMT",
    "Fri, 15 Jan 2027 08:60:30 GMT",
    "Fri, 15 Jan 2027 08:00:60 GMT",
    // A day of 00 composes into the previous month. A 4-digit year names
    // itself: 0027 never reads as the 1927 that Date.UTC would build, and
    // the written weekday is the rolled date's (Saturday), so only the
    // year conjunct can reject it.
    "Fri, 00 Jan 2027 08:00:30 GMT",
    "Sat, 15 Jan 0027 08:00:30 GMT",
    "Fri, 15 Foo 2027 08:00:30 GMT",
  ]) {
    assert.ok(Number.isNaN(parseHttpDate(text, WALL)), text);
    assert.equal(parseRetryAfter(text, WALL), 0, text);
  }
});

test("parseHttpDate reads asctime as UTC in any local time zone", (t) => {
  const saved = process.env.TZ;
  t.after(() => {
    if (saved === undefined) delete process.env.TZ;
    else process.env.TZ = saved;
  });
  const { asctime } = httpDates(WALL + 30_000);
  for (const zone of ["Asia/Tokyo", "America/Los_Angeles"]) {
    process.env.TZ = zone;
    // The zone took effect: a local-time parse is hours off.
    assert.notEqual(new Date(WALL).getTimezoneOffset(), 0, zone);
    assert.notEqual(Date.parse(asctime) - WALL, 30_000, zone);
    assert.equal(parseHttpDate(asctime, WALL), WALL + 30_000, zone);
    assert.equal(parseRetryAfter(asctime, WALL), 30_000, zone);
  }
});

// Whole seconds from 1990 through 2090.
const wholeSecond = fc
  .integer({
    min: Date.UTC(1990, 0, 1) / 1000,
    max: Date.UTC(2091, 0, 1) / 1000 - 1,
  })
  .map((seconds) => seconds * 1000);

test("property: parseHttpDate reads every rendering of an instant back exactly", () => {
  fc.assert(
    fc.property(
      wholeSecond,
      fc.double({ noNaN: true }),
      // RFC 850 has a two-digit year: it names the instant only while the
      // clock is less than 50 years after it and at most 50 years before.
      fc.integer({ min: -50, max: 49 }),
      fc.integer({ min: 0, max: 364 * 86_400_000 }),
      (t, now, yearOffset, intoYear) => {
        const forms = httpDates(t);
        assert.equal(parseHttpDate(new Date(t).toUTCString(), now), t);
        assert.equal(parseHttpDate(forms.imf, now), t);
        assert.equal(parseHttpDate(forms.asctime, now), t);
        const year = new Date(t).getUTCFullYear();
        const nearNow = Date.UTC(year + yearOffset, 0, 1) + intoYear;
        assert.equal(parseHttpDate(forms.rfc850, nearNow), t);
      },
    ),
  );
});

// A result that is not NaN renders back to the exact text that was parsed:
// no rolled-over date, no ignored weekday, no fractional second.
test("property: parseHttpDate never reads a date other than the one written", () => {
  const written = fc
    .record({
      form: fc.constantFrom("imf", "rfc850", "asctime"),
      weekday: fc.constantFrom(
        ...DAY_NAMES,
        ...DAY_NAMES.map((name) => name.slice(0, 3)),
        "Fry",
      ),
      day: fc.integer({ min: 0, max: 39 }),
      month: fc.constantFrom(...MONTH_NAMES, "Foo"),
      year: fc.integer({ min: 1900, max: 2199 }),
      hour: fc.integer({ min: 0, max: 29 }),
      minute: fc.integer({ min: 0, max: 69 }),
      second: fc.integer({ min: 0, max: 69 }),
    })
    .map(({ form, ...fields }) => renderHttpDate(form, fields));
  const nowMs = fc.oneof(
    fc.double({ noNaN: true }),
    fc.integer({ min: Date.UTC(1900, 0, 1), max: Date.UTC(2200, 0, 1) }),
  );
  fc.assert(
    fc.property(fc.oneof(written, fc.string()), nowMs, (text, now) => {
      const v = parseHttpDate(text, now);
      if (Number.isNaN(v)) return;
      // Pre-1970 instants are negative, and -0 % 1000 is -0.
      assert.ok(v % 1000 === 0, `${text} -> ${v}`);
      assert.ok(
        Object.values(httpDates(v)).some(
          (form) => form.toLowerCase() === text.toLowerCase(),
        ),
        `${JSON.stringify(text)} read as ${new Date(v).toISOString()}`,
      );
    }),
  );
});

// Next bundles http.ts separately into the API routes and the
// instrumentation hook. A distinct specifier loads a second module instance
// the same way; both must draw one TPDB budget and one cooldown. Keep this
// test last: it leaves TPDB gate state at 9e12 on the monotonic clock.
test("two bundled copies of http.ts share one TPDB budget and cooldown", async (t) => {
  type Http = {
    AppError: typeof AppError;
    requestJsonBytes: typeof requestJsonBytes;
  };
  const a: Http = { AppError, requestJsonBytes };
  // Dynamic on purpose: a static import of the same file shares one module
  // instance, so only a second URL can stand in for a second bundle.
  const b: Http = await import(
    new URL("../src/server/http.ts?bundle=2", import.meta.url).href
  );
  assert.notEqual(
    b.requestJsonBytes,
    a.requestJsonBytes,
    "a distinct URL loads a second module instance",
  );
  assert.notEqual(b.AppError, a.AppError);

  const base = 9e12;
  let now = base;
  t.mock.method(performance, "now", () => now);
  t.mock.method(Date, "now", () => WALL);
  const sent: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = new URL(String(input));
    sent.push(url.pathname);
    const limited = url.pathname === "/429";
    return new Response("{}", {
      status: limited ? 429 : 200,
      headers: {
        "content-type": "application/json",
        ...(limited ? { "retry-after": "30" } : {}),
      },
    });
  });
  const tpdb = (http: Http, path = "/scenes") =>
    http.requestJsonBytes("https://api.theporndb.net", path, "test-api-key", {
      service: "tpdb",
    });
  // Each instance throws its own AppError class.
  const refused =
    (http: Http, upstreamStatus?: number) =>
    (error: unknown): boolean => {
      assert.ok(error instanceof http.AppError, `expected AppError: ${error}`);
      assert.equal(error.status, 503);
      assert.equal(error.code, "upstream_rate_limited");
      assert.equal(error.upstreamStatus, upstreamStatus);
      return true;
    };

  for (let i = 0; i < 20; i++) await tpdb(a);
  await assert.rejects(tpdb(b), refused(b));
  assert.equal(sent.length, 20, "request 21 never reaches fetch");

  now = base + 60_000;
  await assert.rejects(tpdb(b, "/429"), refused(b, 429));
  for (const offset of [60_000, 89_999]) {
    now = base + offset;
    await assert.rejects(tpdb(a), refused(a));
  }
  assert.equal(sent.length, 21, "the cooldown from B blocks A");
  now = base + 90_000;
  await tpdb(a);
  assert.equal(sent.length, 22);
});

// --- VELV-357 mutation-killer pins: the budget table ---

test("PROVIDER_BUDGETS pins the provider budget table", () => {
  assert.deepEqual(PROVIDER_BUDGETS, {
    "api.theporndb.net": {
      name: "TPDB",
      windows: [
        { limit: 60, windowMs: 60_000, window: "minute" },
        { limit: 20, windowMs: 10_000, window: "10 seconds" },
      ],
      honorRetryAfter: true,
    },
    "stashdb.org": {
      name: "StashDB",
      windows: [{ limit: 60, windowMs: 60_000, window: "minute" }],
    },
  });
});

// --- VELV-357 mutation-killer pins: strict HTTP-date forms ---

test("parseHttpDate rejects dates that are not exactly RFC 9110 forms", () => {
  const imf = "Sun, 06 Nov 1994 08:49:37 GMT";
  const rfc = "Sunday, 06-Nov-94 08:49:37 GMT";
  const asc = "Sun Nov  6 08:49:37 1994";
  for (const text of [imf, rfc, asc]) {
    assert.ok(!Number.isNaN(parseHttpDate(text, WALL)), text);
  }
  assert.ok(Number.isNaN(parseHttpDate(`x${imf}`, WALL)));
  assert.ok(Number.isNaN(parseHttpDate(`${imf}x`, WALL)));
  assert.ok(Number.isNaN(parseHttpDate(`x${rfc}`, WALL)));
  assert.ok(Number.isNaN(parseHttpDate(`${rfc}x`, WALL)));
  // A non-letter prefix is skipped by an unanchored scan, so it must still
  // be rejected.
  assert.ok(Number.isNaN(parseHttpDate(` ${rfc}`, WALL)));
  assert.ok(Number.isNaN(parseHttpDate(`x${asc}`, WALL)));
  // A composed date whose weekday matches the text must still be rejected:
  // Feb 31 2027 composes into Wednesday, Mar 3.
  assert.ok(Number.isNaN(parseHttpDate("Wed, 31 Feb 2027 08:49:37 GMT", WALL)));
});

test("parseHttpDate rejects a month name it does not know", () => {
  // An unknown month composes into December of the previous year; the
  // strict chain must reject it, not accept the composed date.
  assert.ok(Number.isNaN(parseHttpDate("Sun, 06 dez 2027 08:49:37 GMT", WALL)));
});

test("parseHttpDate rejects a four-digit year before 100", () => {
  // Date.UTC maps years 0-99 onto 1900-1999; "0000" composes into
  // Tue 06 Nov 1900, whose weekday the text names, so only the year
  // check rejects it.
  assert.ok(Number.isNaN(parseHttpDate("Tue, 06 Nov 0000 08:49:37 GMT", WALL)));
});

// --- VELV-357 mutation-killer pins: refusal messages ---

test("refusal messages name the remaining wait and the spent budget", () => {
  const cooldown = limiter(TPDB_BUDGET);
  cooldown.clock.now = 5_000;
  cooldown.retryAfter("30");
  assert.throws(cooldown.take, (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(
      error.message,
      "TPDB asked Velvarr to wait 30 more seconds. Velvarr paused new requests.",
    );
    return true;
  });
  const burst = limiter(TPDB_BUDGET);
  takeN(burst.take, 20);
  assert.throws(burst.take, (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(
      error.message,
      "TPDB allows 20 requests per 10 seconds. Velvarr paused new requests. Try again shortly.",
    );
    return true;
  });
});

// Mutation testing (VELV-356) found these guards unasserted: the date-form
// anchors, the field-validity conjunction, and the refusal message text.
// Existing refusal tests check status and code, which cannot see messages.
test("parseHttpDate rejects dates with surrounding junk", () => {
  // IMF-fixdate anchors: text around the date must not parse.
  assert.ok(
    Number.isNaN(parseHttpDate("Fri, 15 Jan 2027 08:00:30 GMT trailing", WALL)),
  );
  assert.ok(
    Number.isNaN(parseHttpDate(" Fri, 15 Jan 2027 08:00:30 GMT", WALL)),
  );
  // RFC 850 anchors, weekday spelled in full.
  assert.ok(
    Number.isNaN(
      parseHttpDate("Friday, 15-Jan-27 08:00:30 GMT trailing", WALL),
    ),
  );
  assert.ok(
    Number.isNaN(parseHttpDate(" Friday, 15-Jan-27 08:00:30 GMT", WALL)),
  );
  // asctime anchor.
  assert.ok(
    Number.isNaN(parseHttpDate("Fri Jan 15 08:00:30 2027 trailing", WALL)),
  );
});

// A rolled date can still render a self-consistent day and time, so each
// validity conjunct must fail on its own field. Both texts below agree on
// day, time, and weekday, so only the wrong field can reject them.
test("parseHttpDate rejects a valid-shaped date whose fields rolled", () => {
  // "Foo" gives monthIndex -1, and Date.UTC(2027, -1, 15) rolls back to
  // 2026-12-15. new Date(Date.UTC(2026, 11, 15)).getUTCDay() is 2 (Tuesday,
  // Tue = 2), so day, time, and weekday all check out and only the month
  // and year conjuncts can reject this text.
  assert.ok(Number.isNaN(parseHttpDate("Tue, 15 Foo 2027 00:00:00 GMT", WALL)));
  // new Date(Date.UTC(2027, 1, 15)).getUTCDay() is 1 (Monday, Mon = 1): a
  // valid date except that "Sun" names the wrong weekday, so only the
  // weekday conjunct can reject this text.
  assert.ok(Number.isNaN(parseHttpDate("Sun, 15 Feb 2027 00:00:00 GMT", WALL)));
});

// assert.throws validator: the refusal is an AppError whose operator-facing
// message is exactly this text.
function refusesWith(message: string) {
  return (error: unknown): boolean => {
    assert.ok(error instanceof AppError);
    assert.equal(error.message, message);
    return true;
  };
}

// The refusal messages name the provider, the window, and the remaining
// wait. Pin them exactly, so none of these can drift.
test("budget refusals name the provider, window, and remaining wait", () => {
  // 20 takes spend the TPDB short window, and the next take names it.
  const { clock, take, retryAfter } = limiter(TPDB_BUDGET);
  takeN(take, 20);
  clock.now = 5_000;
  assert.throws(
    take,
    refusesWith(
      "TPDB allows 20 requests per 10 seconds. Velvarr paused new requests. Try again shortly.",
    ),
  );
  // A 30-second Retry-After armed at 5_000 pauses until 35_000. At 7_000 the
  // message names the remaining wait, ceil(28_000 / 1_000) = 28 seconds.
  retryAfter("30");
  clock.now = 7_000;
  assert.throws(
    take,
    refusesWith(
      "TPDB asked Velvarr to wait 28 more seconds. Velvarr paused new requests.",
    ),
  );
  // The TPDB minute window names its own label. Empty the short window with
  // 10-second gaps so 60 takes fit inside one minute on a fresh limiter.
  const { clock: minuteClock, take: minuteTake } = limiter(TPDB_BUDGET);
  for (const at of [0, 10_000, 20_000]) {
    minuteClock.now = at;
    takeN(minuteTake, 20);
  }
  minuteClock.now = 25_000;
  assert.throws(
    minuteTake,
    refusesWith(
      "TPDB allows 60 requests per minute. Velvarr paused new requests. Try again shortly.",
    ),
  );
  // StashDB has one window: 30 takes at 0 and 30 more at 10_000 spend it.
  const { clock: stashClock, take: stashTake } = limiter(STASHDB_BUDGET);
  takeN(stashTake, 30);
  stashClock.now = 10_000;
  takeN(stashTake, 30);
  assert.throws(
    stashTake,
    refusesWith(
      "StashDB allows 60 requests per minute. Velvarr paused new requests. Try again shortly.",
    ),
  );
});

test("parseHttpDate rejects Feb 31 even when the rolled weekday matches", () => {
  // Feb 31 2027 rolls to Wednesday Mar 3 2027: the weekday check passes and
  // only the month and day comparisons reject the impossible date.
  assert.ok(Number.isNaN(parseHttpDate("Wed, 31 Feb 2027 00:00:00 GMT", WALL)));
  assert.equal(parseRetryAfter("Wed, 31 Feb 2027 00:00:00 GMT", WALL), 0);
});
