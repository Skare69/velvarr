import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import packageJson from "../package.json" with { type: "json" };

import {
  AppError,
  createProviderRateLimit,
  MAX_RETRY_AFTER_MS,
  parseRetryAfter,
  requestBytes,
  requestJsonBytes,
  upstreamCheckError,
  type ProviderBudget,
} from "../src/server/http.ts";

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
  // "-3" and "1.5" fail the delay-seconds grammar; V8's Date.parse reads
  // them as 2001 dates, which are in the past.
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

test("Retry-After pauses TPDB for at most one hour", () => {
  const { clock, take, retryAfter } = limiter(TPDB_BUDGET);
  retryAfter("99999999999999999999");
  clock.now = 3_599_999;
  assert.throws(take, rateLimited);
  clock.now = 3_600_000;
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

test("parseRetryAfter reads delay-seconds and HTTP-dates", () => {
  assert.equal(parseRetryAfter("5", WALL), 5_000);
  assert.equal(parseRetryAfter(" 120 ", WALL), 120_000);
  assert.equal(parseRetryAfter("0", WALL), 0);
  assert.equal(parseRetryAfter("3600", WALL), 3_600_000);
  assert.equal(parseRetryAfter("3601", WALL), 3_600_000);
  assert.equal(
    parseRetryAfter(new Date(WALL + 7_000).toUTCString(), WALL),
    7_000,
  );
  assert.equal(parseRetryAfter(new Date(WALL - 7_000).toUTCString(), WALL), 0);
  assert.equal(
    parseRetryAfter(new Date(WALL + 86_400_000).toUTCString(), WALL),
    3_600_000,
  );
  for (const value of [null, "", "soon", "-3", "1.5", "1e3", "Infinity"]) {
    assert.equal(parseRetryAfter(value, WALL), 0, JSON.stringify(value));
  }
});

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
        Number.isFinite(delay) && delay >= 0 && delay <= MAX_RETRY_AFTER_MS,
        `parseRetryAfter(${JSON.stringify(value)}, ${now}) = ${delay}`,
      );
    }),
  );
});

test("property: delay-seconds ignore the clock and cap at one hour", () => {
  fc.assert(
    fc.property(
      fc.integer({ min: 0, max: Number.MAX_SAFE_INTEGER }),
      fc.double({ noNaN: true, noDefaultInfinity: true }),
      (seconds, now) => {
        assert.equal(
          parseRetryAfter(String(seconds), now),
          Math.min(seconds * 1000, MAX_RETRY_AFTER_MS),
        );
      },
    ),
  );
});
