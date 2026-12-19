// The api() failure contract (src/lib/api.ts), pinned without a React
// harness. The two happy-path tests in contracts.test.ts left every error
// branch unexecuted: the mutation gate scored the file 71.43% covered with
// 27 no-coverage mutants — the error envelope parsing and its fallbacks,
// the 204 and unparseable-body edges, the network catch, the per-failure
// console diagnosis (VELV-167), and the 401 sign-out event with its log
// suppression. Node has no `window` and a real 401 never happens here, so
// the 401 test installs a dispatchEvent stub; fetch is stubbed per test and
// restored in finally.

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { api, ApiError, messageOf } from "../src/lib/api.ts";

// Replace globalThis.fetch with a stub that records every outgoing init and
// answers through `answer`; returns the restore function.
function stubFetch(
  seen: RequestInit[],
  answer: () => Response | Promise<Response>,
): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    seen.push(init ?? {});
    return answer();
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

// Node has no `window`; the DOM lib types it as Window | undefined. The 401
// branch only calls dispatchEvent, so the stub narrows to exactly that.
type WindowStub = { window?: { dispatchEvent: (event: Event) => boolean } };
const globalWindow = globalThis as WindowStub;
const originalWindow = globalWindow.window;

// Install a `window` whose dispatchEvent records event types, so the 401
// branch is reachable in node; returns the restore function.
function stubWindow(events: string[]): () => void {
  globalWindow.window = {
    dispatchEvent: (event: Event) => {
      events.push(event.type);
      return true;
    },
  };
  return () => {
    globalWindow.window = originalWindow;
  };
}

// Rejects with ApiError when `check` holds; the ApiError fields are the
// contract, so every failure test pins them through this helper.
async function assertApiError(
  promise: Promise<unknown>,
  check: (err: ApiError) => void,
): Promise<void> {
  await assert.rejects(promise, (err: unknown) => {
    assert.ok(err instanceof ApiError, `not an ApiError: ${String(err)}`);
    check(err);
    return true;
  });
}

test("a rejected fetch becomes an ApiError with status 0 and code network", async () => {
  const seen: RequestInit[] = [];
  const restoreFetch = stubFetch(seen, () =>
    Promise.reject(new Error("ECONNREFUSED")),
  );
  const error = mock.method(console, "error");
  try {
    await assertApiError(api("/catalog/x"), (err) => {
      assert.equal(err.status, 0);
      assert.equal(err.code, "network");
      assert.equal(err.message, "Cannot reach the Velvarr server.");
      assert.equal(err.name, "ApiError");
    });
    // The network failure never reaches logApiFailure: it is thrown before
    // a response exists.
    assert.equal(error.mock.callCount(), 0);
  } finally {
    restoreFetch();
    error.mock.restore();
  }
});

test("an error envelope maps to ApiError and logs its diagnosis line", async () => {
  const seen: RequestInit[] = [];
  const restoreFetch = stubFetch(
    seen,
    () =>
      new Response(
        JSON.stringify({
          error: {
            code: "upstream_timeout",
            message: "TPDB timed out",
            details: { provider: "tpdb" },
          },
        }),
        { status: 500 },
      ),
  );
  const error = mock.method(console, "error");
  try {
    await assertApiError(api("/browse", { method: "DELETE" }), (err) => {
      assert.equal(err.status, 500);
      assert.equal(err.code, "upstream_timeout");
      assert.equal(err.message, "TPDB timed out");
    });
  } finally {
    restoreFetch();
    error.mock.restore();
  }
  const lines = error.mock.calls.map((call) => String(call.arguments[0]));
  assert.deepEqual(lines, [
    '[velvarr:api] DELETE /browse → 500 upstream_timeout: TPDB timed out {"provider":"tpdb"}',
  ]);
});

test("a parseable error body without an envelope falls back to code error", async () => {
  const seen: RequestInit[] = [];
  const restoreFetch = stubFetch(
    seen,
    () => new Response('{"foo":1}', { status: 503 }),
  );
  const error = mock.method(console, "error");
  try {
    await assertApiError(api("/x"), (err) => {
      assert.equal(err.status, 503);
      assert.equal(err.code, "error");
      assert.equal(err.message, "Request failed (503).");
    });
  } finally {
    restoreFetch();
    error.mock.restore();
  }
  // No method in the init means GET in the diagnosis line.
  const lines = error.mock.calls.map((call) => String(call.arguments[0]));
  assert.deepEqual(lines, [
    "[velvarr:api] GET /x → 503 error: Request failed (503).",
  ]);
});

test("an unparseable error body reads as null and takes the same fallbacks", async () => {
  const seen: RequestInit[] = [];
  const restoreFetch = stubFetch(
    seen,
    () => new Response("gateway junk", { status: 502 }),
  );
  const error = mock.method(console, "error");
  try {
    await assertApiError(api("/x"), (err) => {
      assert.equal(err.status, 502);
      assert.equal(err.code, "error");
      assert.equal(err.message, "Request failed (502).");
    });
  } finally {
    restoreFetch();
    error.mock.restore();
  }
  const lines = error.mock.calls.map((call) => String(call.arguments[0]));
  assert.deepEqual(lines, [
    "[velvarr:api] GET /x → 502 error: Request failed (502).",
  ]);
});

test("an unparseable success body resolves as null", async () => {
  const seen: RequestInit[] = [];
  const restoreFetch = stubFetch(
    seen,
    () => new Response("not json", { status: 200 }),
  );
  try {
    assert.equal(await api("/x"), null);
  } finally {
    restoreFetch();
  }
});

test("a 204 answers null without reading a body", async () => {
  const seen: RequestInit[] = [];
  const restoreFetch = stubFetch(
    seen,
    () => new Response(null, { status: 204 }),
  );
  try {
    assert.equal(await api("/x"), null);
  } finally {
    restoreFetch();
  }
});

test("a 401 dispatches the sign-out event and logs nothing", async () => {
  const seen: RequestInit[] = [];
  const restoreFetch = stubFetch(
    seen,
    () =>
      new Response(
        JSON.stringify({
          error: { code: "unauthorized", message: "Sign in required" },
        }),
        { status: 401 },
      ),
  );
  const error = mock.method(console, "error");
  const events: string[] = [];
  const restoreWindow = stubWindow(events);
  try {
    await assertApiError(api("/me", { method: "GET" }), (err) => {
      assert.equal(err.status, 401);
      assert.equal(err.code, "unauthorized");
      assert.equal(err.message, "Sign in required");
    });
  } finally {
    restoreFetch();
    error.mock.restore();
    restoreWindow();
  }
  // The signed-out flow drives its redirect through this exact event and
  // suppresses the console diagnosis: /api/me answers 401 on every
  // anonymous load, so a log line per visit would cry wolf.
  assert.deepEqual(events, ["velvarr:unauthorized"]);
  assert.equal(error.mock.callCount(), 0);
});

test("messageOf passes an Error's message and falls back otherwise", () => {
  assert.equal(messageOf(new ApiError(500, "error", "boom")), "boom");
  assert.equal(messageOf(new Error("plain")), "plain");
  assert.equal(messageOf("a string"), "Something went wrong.");
  assert.equal(messageOf(null), "Something went wrong.");
  assert.equal(messageOf(undefined), "Something went wrong.");
});
