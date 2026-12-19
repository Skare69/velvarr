// The rate-limit dashboard's data (GET /api/admin/rate-limits): the pure
// gate usage view and upstream call classification, then the snapshot end to
// end through the real module-global gates with fetch and performance.now
// mocked (the same setup as tests/tpdb-rate-limit.test.ts). Each end-to-end
// test clears the shared gate state and activity logs first.

import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { UPSTREAM_ACTIVITY_SERVICES } from "../src/lib/contracts.ts";
import {
  PROVIDER_BUDGETS,
  gateUsage,
  type ProviderGateState,
} from "../src/lib/provider-gate.ts";
import {
  classifyUpstreamCall,
  emptyUpstreamActivityLog,
  recordUpstreamCall,
} from "../src/lib/upstream-activity.ts";
import {
  rateLimitSnapshot,
  requestJsonBytes,
  resetProviderGateState,
  setProviderGateWaitSleepForTest,
} from "../src/server/http.ts";

const TPDB = "https://api.theporndb.net";
const STASHDB = "https://stashdb.org";
const TPDB_WINDOWS = PROVIDER_BUDGETS["api.theporndb.net"]!.windows;

function gateState(starts: number[][], cooldownUntil = -Infinity) {
  return { starts, cooldown: { cooldownUntil } } satisfies ProviderGateState;
}

test("gateUsage counts only entries the gate would keep", () => {
  // At 100_000 a minute-window entry at 40_000 is exactly windowMs old.
  const state = gateState([
    [40_000, 40_001, 95_000],
    [90_000, 95_000],
  ]);
  const before = structuredClone(state);
  const usage = gateUsage(TPDB_WINDOWS, state, 100_000);
  assert.deepEqual(usage.windows, [
    {
      limit: 60,
      used: 2,
      windowMs: 60_000,
      window: "minute",
      nextFreeInMs: 1,
    },
    {
      limit: 20,
      used: 1,
      windowMs: 10_000,
      window: "10 seconds",
      nextFreeInMs: 5_000,
    },
  ]);
  assert.deepEqual(state, before, "the snapshot prunes nothing");
});

test("gateUsage reports an empty window and no pause", () => {
  const usage = gateUsage(TPDB_WINDOWS, gateState([[], []]), 100_000);
  assert.deepEqual(
    usage.windows.map(({ used, nextFreeInMs }) => ({ used, nextFreeInMs })),
    [
      { used: 0, nextFreeInMs: null },
      { used: 0, nextFreeInMs: null },
    ],
  );
  assert.equal(usage.pauseMs, 0);
});

test("gateUsage rounds a running pause up and ignores a past one", () => {
  const state = gateState([[], []], 100_000.2);
  assert.equal(gateUsage(TPDB_WINDOWS, state, 70_000).pauseMs, 30_001);
  assert.equal(gateUsage(TPDB_WINDOWS, state, 100_001).pauseMs, 0);
  assert.equal(state.cooldown.cooldownUntil, 100_000.2);
});

test("a provider 429 classifies as provider_429, not throttled", () => {
  assert.equal(
    classifyUpstreamCall({
      error: { code: "upstream_rate_limited", upstreamStatus: 429 },
      durationMs: 10,
      slowMs: 5_000,
    }),
    "provider_429",
  );
  // StashDB's 429 maps to upstream_unavailable but is still the provider's.
  assert.equal(
    classifyUpstreamCall({
      error: { code: "upstream_unavailable", upstreamStatus: 429 },
      durationMs: 10,
      slowMs: 5_000,
    }),
    "provider_429",
  );
});

test("a rate-limit refusal without upstream status is throttled", () => {
  assert.equal(
    classifyUpstreamCall({
      error: { code: "upstream_rate_limited" },
      durationMs: 0,
      slowMs: 5_000,
    }),
    "throttled",
  );
});

test("any other upstream error classifies as failed, even when slow", () => {
  assert.equal(
    classifyUpstreamCall({
      error: { code: "upstream_unavailable", upstreamStatus: 503 },
      durationMs: 9_000,
      slowMs: 5_000,
    }),
    "failed",
  );
  assert.equal(
    classifyUpstreamCall({
      error: { code: "upstream_timeout" },
      durationMs: 15_000,
      slowMs: 5_000,
    }),
    "failed",
  );
});

test("a success is slow from exactly slowMs", () => {
  const at = (durationMs: number) =>
    classifyUpstreamCall({ error: null, durationMs, slowMs: 5_000 });
  assert.equal(at(5_000), "slow");
  assert.equal(at(4_999), null);
});

test("recordUpstreamCall keeps the newest 20 events and counts every call", () => {
  const log = emptyUpstreamActivityLog();
  const event = (i: number) => ({
    at: i,
    method: "GET",
    path: `/call/${i}`,
    durationMs: 1,
    upstreamStatus: null,
    code: "upstream_timeout",
    message: "timed out",
  });
  for (let i = 0; i < 25; i++) recordUpstreamCall(log, "failed", event(i));
  recordUpstreamCall(log, null, event(25));
  recordUpstreamCall(log, "slow", event(26));
  assert.equal(log.recent.length, 20);
  assert.deepEqual(
    log.recent.map((e) => e.at),
    [26, ...Array.from({ length: 19 }, (_, i) => 24 - i)],
  );
  assert.equal(log.recent[0]!.kind, "slow");
  assert.deepEqual(log.totals, {
    calls: 27,
    throttled: 0,
    provider429: 0,
    failed: 25,
    slow: 1,
  });
});

// Mocks fetch and performance.now; the reply may move the clock to make a
// call take time. Starts from cleared gates and activity logs.
function setup(
  t: TestContext,
  reply: (url: URL, clock: { now: number }) => Response = () => json(),
): { now: number } {
  resetProviderGateState();
  const clock = { now: 1e9 };
  t.mock.method(performance, "now", () => clock.now);
  setProviderGateWaitSleepForTest(async (ms) => {
    clock.now += ms;
  });
  t.after(() => {
    setProviderGateWaitSleepForTest(undefined);
    resetProviderGateState();
  });
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) =>
    reply(new URL(input instanceof Request ? input.url : String(input)), clock),
  );
  t.mock.method(console, "warn", () => {});
  return clock;
}

function json(status = 200, headers: Record<string, string> = {}): Response {
  return new Response("{}", {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

const tpdb = (path = "/scenes") =>
  requestJsonBytes(TPDB, path, "test-api-key", { service: "tpdb" });
const stash = () =>
  requestJsonBytes(STASHDB, "/graphql", "test-api-key", {
    service: "stashdb",
  });

function budget(id: string) {
  const found = rateLimitSnapshot().budgets.find((b) => b.id === id);
  assert.ok(found, `budget ${id}`);
  return found;
}

function activity(service: string) {
  const found = rateLimitSnapshot().activity.find((a) => a.service === service);
  assert.ok(found, `activity ${service}`);
  return found;
}

test("the snapshot shows TPDB dispatches in the TPDB API budget only", async (t) => {
  setup(t);
  for (let i = 0; i < 3; i++) await tpdb();
  const snapshot = rateLimitSnapshot();
  assert.deepEqual(
    snapshot.budgets.map(({ id, label, provider, hosts, waitMs }) => ({
      id,
      label,
      provider,
      hosts,
      waitMs,
    })),
    [
      {
        id: "tpdb-api",
        label: "TPDB API",
        provider: "tpdb",
        hosts: ["api.theporndb.net"],
        waitMs: 0,
      },
      {
        id: "tpdb-artwork",
        label: "TPDB artwork",
        provider: "tpdb",
        hosts: ["cdn.theporndb.net", "thumb.theporndb.net"],
        waitMs: 12_000,
      },
      {
        id: "stashdb",
        label: "StashDB",
        provider: "stashdb",
        hosts: ["stashdb.org"],
        waitMs: 0,
      },
    ],
  );
  assert.deepEqual(
    budget("tpdb-api").windows.map(({ used, limit, nextFreeInMs }) => ({
      used,
      limit,
      nextFreeInMs,
    })),
    [
      { used: 3, limit: 60, nextFreeInMs: 60_000 },
      { used: 3, limit: 20, nextFreeInMs: 10_000 },
    ],
  );
  assert.deepEqual(
    budget("tpdb-artwork").windows.map((w) => w.used),
    [0, 0],
  );
  assert.deepEqual(
    budget("stashdb").windows.map(({ used, nextFreeInMs }) => ({
      used,
      nextFreeInMs,
    })),
    [{ used: 0, nextFreeInMs: null }],
  );
  assert.equal(snapshot.slowMs, 5_000);
  assert.deepEqual(
    snapshot.activity.map((a) => a.service),
    [...UPSTREAM_ACTIVITY_SERVICES],
  );
  // Fast successes count as calls and log no event.
  assert.equal(activity("tpdb").totals.calls, 3);
  assert.deepEqual(activity("tpdb").recent, []);
});

test("a TPDB 429 pauses both TPDB budgets and the next call logs as throttled", async (t) => {
  setup(t, () => json(429, { "retry-after": "30" }));
  await assert.rejects(tpdb("/scenes?q=secret-term&page=2"), {
    code: "upstream_rate_limited",
    upstreamStatus: 429,
  });
  assert.equal(budget("tpdb-api").pauseMs, 30_000);
  assert.equal(budget("tpdb-artwork").pauseMs, 30_000);
  assert.equal(budget("stashdb").pauseMs, 0);
  let tpdbLog = activity("tpdb");
  assert.equal(tpdbLog.recent[0]!.kind, "provider_429");
  assert.equal(tpdbLog.recent[0]!.upstreamStatus, 429);
  assert.equal(tpdbLog.recent[0]!.code, "upstream_rate_limited");
  assert.equal(tpdbLog.recent[0]!.method, "GET");
  assert.equal(tpdbLog.recent[0]!.path, "/scenes");

  // Velvarr's own pause refuses before dispatch: no upstream status.
  await assert.rejects(tpdb("/performers?token=hidden"), {
    code: "upstream_rate_limited",
  });
  tpdbLog = activity("tpdb");
  assert.equal(tpdbLog.recent[0]!.kind, "throttled");
  assert.equal(tpdbLog.recent[0]!.upstreamStatus, null);
  assert.equal(tpdbLog.recent[0]!.path, "/performers");
  assert.equal(tpdbLog.recent[1]!.kind, "provider_429");
  assert.deepEqual(tpdbLog.totals, {
    calls: 2,
    throttled: 1,
    provider429: 1,
    failed: 0,
    slow: 0,
  });
  for (const event of tpdbLog.recent) {
    assert.doesNotMatch(event.path, /\?|secret|hidden/);
  }
  assert.equal(activity("stashdb").totals.calls, 0);
});

test("StashDB slow successes and failures log under stashdb", async (t) => {
  let fail = false;
  setup(t, (_url, clock) => {
    if (fail) return json(500);
    clock.now += 5_000;
    return json();
  });
  await stash();
  fail = true;
  await assert.rejects(stash(), { code: "upstream_unavailable" });
  const log = activity("stashdb");
  assert.deepEqual(
    log.recent.map(({ kind, upstreamStatus, durationMs, code }) => ({
      kind,
      upstreamStatus,
      durationMs,
      code,
    })),
    [
      {
        kind: "failed",
        upstreamStatus: 500,
        durationMs: 0,
        code: "upstream_unavailable",
      },
      { kind: "slow", upstreamStatus: null, durationMs: 5_000, code: null },
    ],
  );
  assert.deepEqual(log.totals, {
    calls: 2,
    throttled: 0,
    provider429: 0,
    failed: 1,
    slow: 1,
  });
  // The snapshot hands out copies: editing one leaves the log intact.
  log.recent.length = 0;
  log.totals.calls = 99;
  assert.equal(activity("stashdb").recent.length, 2);
  assert.equal(activity("stashdb").totals.calls, 2);
});
