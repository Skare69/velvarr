// Integration-layer regression tests: isolated 127.0.0.1 HTTP fixtures only.
// No real network, no real credentials. Covers base-URL prefix/scheme rules,
// redirect denial, upstream error mapping, Jellyfin user-token scoping and
// library-membership denial, image bounds, aggregate pagination, credential-
// free watch links, and read-only Whisparr status mapping.

import http from "node:http";
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  AppError,
  isPrivateHost,
  requestBytes,
  requestJson,
  upstreamCheckError,
  validateBaseUrl,
} from "../src/server/http.ts";
import {
  authenticate,
  getLibraryImage,
  getLibraryItem,
  getServer,
  listLibraries,
  listLibraryItems,
  listRecentlyAddedItems,
  listUsers,
  normalizeItemId,
  validateUser,
} from "../src/server/jellyfin.ts";
import {
  adminJellyfin,
  adminWhisparr,
  providerCheckFailure,
} from "../src/app/api/[...path]/routes/admin.ts";
import { verifySetupSelection } from "../src/app/api/[...path]/routes/auth.ts";
import type { AuthContext } from "../src/app/api/[...path]/admission.ts";
import { getWhisparrStatus } from "../src/server/whisparr.ts";
import type { IntegrationConfig, LibraryItem } from "../src/lib/contracts.ts";
import {
  ADMIN_KEY,
  ITEM_ID,
  LIB_A,
  LIB_B,
  LIB_C,
  ME_ID,
  SERVER_ID,
  TOKEN,
  WH_KEY,
  account,
  appError,
  dashed,
  hexId,
  jellyfinConfig,
  pathOf,
  queryOf,
  sendBytes,
  sendJson,
  whisparrConfig,
  withFixture,
} from "./fixture.ts";
import type { Fixture, FixtureHandler, RecordedRequest } from "./fixture.ts";

// --- suite-specific fixtures ---

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const IMAGE_LIMIT = 8 * 1024 * 1024;

const ME = {
  Id: dashed(ME_ID),
  Name: "bob",
  Policy: {
    IsAdministrator: false,
    IsDisabled: false,
    EnableRemoteAccess: true,
    EnableMediaPlayback: true,
  },
};

// Standard Jellyfin routes: /Users/Me identity plus per-library paged item
// lists with optional search filtering.
function itemsByParentHandler(
  byParent: Record<string, unknown[]>,
): FixtureHandler {
  return (req, res) => {
    const url = req.url ?? "";
    if (pathOf(url) === "/users/me") return sendJson(res, 200, ME);
    if (pathOf(url) === `/users/${ME_ID}/items`) {
      const query = queryOf(url);
      const parent = query.get("parentId") ?? "";
      const search = (query.get("searchTerm") ?? "").toLowerCase();
      let items = byParent[parent] ?? [];
      if (search) {
        items = items.filter((item) =>
          String((item as { Name?: string }).Name)
            .toLowerCase()
            .includes(search),
        );
      }
      const startIndex = Number(query.get("startIndex") ?? 0);
      const limit = Number(query.get("limit") ?? 10);
      return sendJson(res, 200, {
        Items: items.slice(startIndex, startIndex + limit),
        TotalRecordCount: items.length,
      });
    }
    sendJson(res, 404, {});
  };
}

function movieItem(n: number, name: string): Record<string, unknown> {
  return {
    Id: dashed(hexId(n)),
    Name: name,
    SortName: name,
    Type: "Movie",
    LocationType: "FileSystem",
  };
}

// --- validateBaseUrl ---

test("validateBaseUrl preserves reverse-proxy prefixes and strips trailing slashes", () => {
  assert.equal(
    validateBaseUrl("https://media.example.com/jellyfin/"),
    "https://media.example.com/jellyfin",
  );
  assert.equal(
    validateBaseUrl("https://media.example.com/jf///"),
    "https://media.example.com/jf",
  );
  assert.equal(
    validateBaseUrl("https://media.example.com"),
    "https://media.example.com",
  );
  assert.equal(
    validateBaseUrl("http://127.0.0.1:8096"),
    "http://127.0.0.1:8096",
  );
  assert.equal(
    validateBaseUrl("http://localhost:8096/jellyfin/"),
    "http://localhost:8096/jellyfin",
  );
  process.env.VELVARR_ALLOW_HTTP = "1";
  assert.equal(
    validateBaseUrl("http://jellyfin:8096/"),
    "http://jellyfin:8096",
  );
  assert.equal(
    validateBaseUrl("http://192.168.1.10:8096"),
    "http://192.168.1.10:8096",
  );
  assert.throws(
    () => validateBaseUrl("http://media.example.com"),
    appError(400, "invalid_url"),
  );
  delete process.env.VELVARR_ALLOW_HTTP;
  assert.throws(
    () => validateBaseUrl("http://jellyfin:8096/"),
    appError(400, "invalid_url"),
  );
});

test("validateBaseUrl rejects query strings, fragments, userinfo, and bad schemes", () => {
  assert.throws(
    () => validateBaseUrl("https://media.example.com/?a=b"),
    appError(400, "invalid_url"),
  );
  assert.throws(
    () => validateBaseUrl("https://media.example.com/#frag"),
    appError(400, "invalid_url"),
  );
  assert.throws(
    () => validateBaseUrl("https://user:pass@media.example.com"),
    appError(400, "invalid_url"),
  );
  assert.throws(
    () => validateBaseUrl("ftp://media.example.com"),
    appError(400, "invalid_url"),
  );
  assert.throws(
    () => validateBaseUrl("https://media.example.com/\\evil"),
    appError(400, "invalid_url"),
  );
  assert.throws(
    () => validateBaseUrl("not a url"),
    appError(400, "invalid_url"),
  );
});

test("validateBaseUrl allows private HTTP only through VELVARR_ALLOW_HTTP=1", () => {
  const previous = process.env.VELVARR_ALLOW_HTTP;
  try {
    delete process.env.VELVARR_ALLOW_HTTP;
    assert.throws(
      () => validateBaseUrl("http://192.168.1.50:8096/jf/"),
      appError(400, "invalid_url"),
    );
    process.env.VELVARR_ALLOW_HTTP = "1";
    assert.equal(
      validateBaseUrl("http://192.168.1.50:8096/jf/"),
      "http://192.168.1.50:8096/jf",
    );
    // The flag covers trusted private addresses only, never public hosts.
    assert.throws(
      () => validateBaseUrl("http://media.example.com"),
      appError(400, "invalid_url"),
    );
  } finally {
    if (previous === undefined) delete process.env.VELVARR_ALLOW_HTTP;
    else process.env.VELVARR_ALLOW_HTTP = previous;
  }
});

test("isPrivateHost classifies public DNS names and IPv6 literals as public", () => {
  // fc/fd are unique-local hextets, not DNS-name prefixes; IPv6 literals are
  // not dotless Docker service names; IPv4-mapped IPv6 classifies by its
  // embedded IPv4 (the URL parser serializes [::ffff:8.8.8.8] to the hex
  // form [::ffff:808:808]).
  assert.equal(isPrivateHost("fdic.gov"), false);
  assert.equal(isPrivateHost("fc.attacker.example.com"), false);
  assert.equal(isPrivateHost("[2001:4860:4860::8888]"), false);
  assert.equal(isPrivateHost("[::ffff:808:808]"), false);
  assert.equal(isPrivateHost("[::ffff:8.8.8.8]"), false);
  assert.equal(isPrivateHost("[::ffff:10.0.0.1]"), true);
  assert.equal(isPrivateHost("[fd00::1]"), true);
  assert.equal(isPrivateHost("jellyfin"), true);
  const previous = process.env.VELVARR_ALLOW_HTTP;
  try {
    process.env.VELVARR_ALLOW_HTTP = "1";
    assert.throws(
      () => validateBaseUrl("http://[2001:4860:4860::8888]:8096"),
      appError(400, "invalid_url"),
    );
    assert.throws(
      () => validateBaseUrl("http://fdic.gov"),
      appError(400, "invalid_url"),
    );
    assert.throws(
      () => validateBaseUrl("http://fc.attacker.example.com"),
      appError(400, "invalid_url"),
    );
    assert.throws(
      () => validateBaseUrl("http://[::ffff:8.8.8.8]"),
      appError(400, "invalid_url"),
    );
    assert.throws(
      () => validateBaseUrl("http://velvarr.example.com"),
      appError(400, "invalid_url"),
    );
    // Docker service names and unique-local literals stay admitted.
    assert.equal(
      validateBaseUrl("http://jellyfin:8096"),
      "http://jellyfin:8096",
    );
    assert.equal(
      validateBaseUrl("http://[fd00::1]:8096"),
      "http://[fd00::1]:8096",
    );
  } finally {
    if (previous === undefined) delete process.env.VELVARR_ALLOW_HTTP;
    else process.env.VELVARR_ALLOW_HTTP = previous;
  }
});

// --- requestJson transport ---

test("requestJson sends the MediaBrowser header and parses JSON bodies", async () => {
  await withFixture(
    (req, res, body) => {
      sendJson(res, 200, {
        auth: req.headers.authorization,
        contentType: req.headers["content-type"],
        echo: JSON.parse(body || "{}"),
      });
    },
    async (fx) => {
      const out = await requestJson<{
        auth: string;
        contentType: string;
        echo: { a: number };
      }>(fx.origin, "/echo", TOKEN, { method: "POST", body: { a: 1 } });
      assert.equal(
        out.auth,
        `MediaBrowser Client="Velvarr", Device="Server", DeviceId="velvarr", Version="0.1.0", Token="${TOKEN}"`,
      );
      assert.equal(out.contentType, "application/json");
      assert.deepEqual(out.echo, { a: 1 });
    },
  );
});

test("requestJson authenticates Whisparr with X-Api-Key, not Jellyfin auth", async () => {
  await withFixture(
    (req, res) => {
      sendJson(res, 200, {
        key: req.headers["x-api-key"],
        auth: req.headers.authorization ?? null,
      });
    },
    async (fx) => {
      const out = await requestJson<{ key: string; auth: string | null }>(
        fx.origin,
        "/api/v3/system/status",
        WH_KEY,
        { service: "whisparr" },
      );
      assert.equal(out.key, WH_KEY);
      assert.equal(out.auth, null);
    },
  );
});

test("requestJson rejects header-injecting tokens before any request", async () => {
  await withFixture(
    (_req, res) => sendJson(res, 200, { ok: true }),
    async (fx) => {
      await assert.rejects(
        requestJson(fx.origin, "/x", "bad\nEVIL: 1"),
        appError(400, "invalid_token"),
      );
      await assert.rejects(
        requestJson(fx.origin, "/x", 'bad"path1'),
        appError(400, "invalid_token"),
      );
      assert.equal(fx.log.length, 0);
    },
  );
});

test("requestJson distinguishes auth, forbidden, missing, outage, and timeout", async () => {
  await withFixture(
    (req, res) => {
      const path = pathOf(req.url ?? "");
      if (path === "/unauth")
        return sendJson(res, 401, { detail: "secret detail" });
      if (path === "/forbid") return sendJson(res, 403, {});
      if (path === "/missing") return sendJson(res, 404, {});
      if (path === "/boom") return sendJson(res, 500, { stack: "internal" });
      if (path === "/text")
        return sendBytes(res, 200, Buffer.from("hi"), "text/plain");
      if (path === "/hop")
        return void res
          .writeHead(302, { location: "http://evil.example/steal" })
          .end();
      if (path === "/huge")
        return sendJson(res, 200, { pad: "x".repeat(2 * 1024 * 1024 + 16) });
      if (path === "/slow") return; // never responds; the client aborts
      sendJson(res, 200, { ok: true });
    },
    async (fx) => {
      await assert.rejects(
        requestJson(fx.origin, "/unauth", TOKEN),
        appError(401, "upstream_auth"),
      );
      await assert.rejects(
        requestJson(fx.origin, "/forbid", TOKEN),
        appError(403, "upstream_forbidden"),
      );
      await assert.rejects(
        requestJson(fx.origin, "/missing", TOKEN),
        appError(404, "upstream_not_found"),
      );
      await assert.rejects(
        requestJson(fx.origin, "/boom", TOKEN),
        appError(502, "upstream_unavailable"),
      );
      await assert.rejects(
        requestJson(fx.origin, "/text", TOKEN),
        appError(502, "upstream_bad_response"),
      );
      await assert.rejects(
        requestJson(fx.origin, "/hop", TOKEN),
        appError(502, "upstream_unavailable"),
      );
      await assert.rejects(
        requestJson(fx.origin, "/huge", TOKEN),
        appError(502, "upstream_bad_response"),
      );
      await assert.rejects(
        requestJson(fx.origin, "/slow", TOKEN, { timeoutMs: 100 }),
        appError(504, "upstream_timeout"),
      );
      // Sanitized error messages: the upstream body and the redirect target
      // never surface, whatever the recorded request log holds.
      const boomMessage = await requestJson(fx.origin, "/boom", TOKEN).then(
        () => "",
        (err: unknown) => String(err),
      );
      const hopMessage = await requestJson(fx.origin, "/hop", TOKEN).then(
        () => "",
        (err: unknown) => String(err),
      );
      assert.ok(!boomMessage.includes("internal"), boomMessage);
      assert.ok(!hopMessage.includes("evil.example"), hopMessage);
    },
  );
});

test("provider transports use Bearer for TPDB and ApiKey for StashDB", async () => {
  await withFixture(
    (req, res) => {
      sendJson(res, 200, {
        auth: req.headers.authorization ?? null,
        apiKey: req.headers.apikey ?? null,
      });
    },
    async (fx) => {
      const tpdb = await requestJson<{
        auth: string | null;
        apiKey: string | null;
      }>(fx.origin, "/tpdb", TOKEN, { service: "tpdb" });
      assert.equal(tpdb.auth, `Bearer ${TOKEN}`);
      assert.equal(tpdb.apiKey, null);
      const stashdb = await requestJson<{
        auth: string | null;
        apiKey: string | null;
      }>(fx.origin, "/stashdb", TOKEN, { service: "stashdb" });
      assert.equal(stashdb.auth, null);
      assert.equal(stashdb.apiKey, TOKEN);
    },
  );
});

test("credential-free provider artwork sends no credential header", async () => {
  await withFixture(
    (_req, res) => sendBytes(res, 200, PNG_BYTES, "image/png"),
    async (fx) => {
      for (const service of ["tpdb", "stashdb"] as const) {
        fx.log.length = 0;
        const out = await requestBytes(fx.origin, "/poster.jpg", "", {
          service,
        });
        assert.equal(out.contentType, "image/png");
        assert.ok(Buffer.from(out.bytes).equals(PNG_BYTES));
        assert.equal(fx.log.length, 1);
        assert.equal(fx.log[0]?.headers.authorization, undefined);
        assert.equal(fx.log[0]?.headers.apikey, undefined);
      }
    },
  );
});

test("proven provider rejection carries upstreamStatus; timeout and resets do not", async () => {
  await withFixture(
    (req, res) => {
      const path = pathOf(req.url ?? "");
      if (path === "/tpdb401") return sendJson(res, 401, { detail: "bad key" });
      if (path === "/bad400") return sendJson(res, 400, { error: "nope" });
      if (path === "/reset") return void res.socket?.destroy();
      if (path === "/hang") return; // never responds; the client aborts
      sendJson(res, 200, { ok: true });
    },
    async (fx) => {
      // A metadata provider credential failure is a proven upstream 401,
      // never session expiry: distinct code, and the upstream body is not
      // echoed into the sanitized message.
      await assert.rejects(
        requestJson(fx.origin, "/tpdb401", TOKEN, { service: "tpdb" }),
        (err: unknown) =>
          err instanceof AppError &&
          err.status === 401 &&
          err.code === "upstream_auth" &&
          err.upstreamStatus === 401 &&
          err.message.includes("TPDB") &&
          !err.message.includes("bad key"),
      );
      // Whisparr HTTP 400 is a proven rejection, never re-labeled success.
      await assert.rejects(
        requestJson(fx.origin, "/bad400", WH_KEY, { service: "whisparr" }),
        (err: unknown) =>
          err instanceof AppError &&
          err.status === 502 &&
          err.code === "upstream_unavailable" &&
          err.upstreamStatus === 400,
      );
      // Connection reset: genuine uncertainty — same code, no proven status.
      await assert.rejects(
        requestJson(fx.origin, "/reset", TOKEN),
        (err: unknown) =>
          err instanceof AppError &&
          err.status === 502 &&
          err.code === "upstream_unavailable" &&
          err.upstreamStatus === undefined,
      );
      await assert.rejects(
        requestJson(fx.origin, "/hang", TOKEN, { timeoutMs: 100 }),
        (err: unknown) =>
          err instanceof AppError &&
          err.status === 504 &&
          err.code === "upstream_timeout" &&
          err.upstreamStatus === undefined,
      );
    },
  );
});

test("provider redirects are never followed to credential-capturing targets", async () => {
  await withFixture(
    (req, res) => {
      if (pathOf(req.url ?? "") === "/bounce") {
        return void res.writeHead(302, { location: `/steal?t=${TOKEN}` }).end();
      }
      sendJson(res, 200, { ok: true });
    },
    async (fx) => {
      await assert.rejects(
        requestJson(fx.origin, "/bounce", TOKEN, { service: "tpdb" }),
        appError(502, "upstream_unavailable"),
      );
      // Exactly one request was made: /steal was never contacted, so the
      // bearer token can never leak through a redirect.
      assert.equal(fx.log.length, 1);
      assert.equal(pathOf(fx.log[0]?.url ?? ""), "/bounce");
    },
  );
});

test("overall deadline fires while a stalled response body streams", async () => {
  await withFixture(
    (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"ok":');
      // Never end(): the body stalls after headers; the deadline must fire.
    },
    async (fx) => {
      const started = Date.now();
      await assert.rejects(
        requestJson(fx.origin, "/stall", TOKEN, { timeoutMs: 150 }),
        appError(504, "upstream_timeout"),
      );
      // Far below the 15s default: proves the deadline covers body reads.
      assert.ok(Date.now() - started < 5_000);
    },
  );
});

// --- Jellyfin identity ---

test("getServer reads public info and canonicalizes the server id", async () => {
  await withFixture(
    (req, res) => {
      if (pathOf(req.url ?? "") === "/system/info/public") {
        return sendJson(res, 200, {
          Id: dashed(SERVER_ID),
          ServerName: "Jellyfin",
          Version: "12.0.0",
        });
      }
      sendJson(res, 404, {});
    },
    async (fx) => {
      const server = await getServer(fx.origin);
      assert.deepEqual(server, { id: SERVER_ID, name: "Jellyfin" });
    },
  );
});

test("authenticate posts AuthenticateByName without a token header and maps the user", async () => {
  await withFixture(
    (req, res, body) => {
      if (
        req.method === "POST" &&
        pathOf(req.url ?? "") === "/users/authenticatebyname"
      ) {
        const parsed = JSON.parse(body) as { Username?: string; Pw?: string };
        assert.deepEqual(parsed, { Username: "bob", Pw: "secret" });
        assert.equal(
          (req.headers.authorization ?? "").includes("Token="),
          false,
        );
        return sendJson(res, 200, {
          User: {
            Id: dashed(ME_ID),
            Name: "bob",
            Policy: {
              IsAdministrator: false,
              IsDisabled: false,
              EnableRemoteAccess: true,
              EnableMediaPlayback: true,
            },
          },
          AccessToken: TOKEN,
        });
      }
      sendJson(res, 404, {});
    },
    async (fx) => {
      const { user, token } = await authenticate(fx.origin, "bob", "secret");
      assert.deepEqual(user, {
        id: ME_ID,
        name: "bob",
        isDisabled: false,
        enableRemoteAccess: true,
        enableMediaPlayback: true,
        isAdministrator: false,
      });
      assert.equal(token, TOKEN);
    },
  );
});

test("authenticate rejects results without an access token", async () => {
  await withFixture(
    (req, res) => {
      if (
        req.method === "POST" &&
        pathOf(req.url ?? "") === "/users/authenticatebyname"
      ) {
        return sendJson(res, 200, { User: ME });
      }
      sendJson(res, 404, {});
    },
    async (fx) => {
      await assert.rejects(
        authenticate(fx.origin, "bob", "secret"),
        appError(401, "upstream_auth"),
      );
    },
  );
});

test("validateUser maps the live token identity and propagates rejection", async () => {
  await withFixture(
    (req, res) => {
      if (pathOf(req.url ?? "") === "/users/me") {
        // Wrong tokens are rejected by the fixture, as the real server would.
        if ((req.headers.authorization ?? "").includes(`Token="${TOKEN}"`))
          return sendJson(res, 200, ME);
        return sendJson(res, 401, {});
      }
      sendJson(res, 404, {});
    },
    async (fx) => {
      const user = await validateUser(
        jellyfinConfig(fx.origin, [LIB_A]),
        TOKEN,
      );
      assert.equal(user.id, ME_ID);
      assert.equal(user.enableRemoteAccess, true);
      assert.equal(user.enableMediaPlayback, true);
      await assert.rejects(
        validateUser(jellyfinConfig(fx.origin, [LIB_A]), "wrongtoken123"),
        appError(401, "upstream_auth"),
      );
    },
  );
});

test("validateUser is conservative when the server omits the user policy", async () => {
  await withFixture(
    (req, res) => {
      if (pathOf(req.url ?? "") === "/users/me")
        return sendJson(res, 200, { Id: dashed(ME_ID), Name: "x" });
      sendJson(res, 404, {});
    },
    async (fx) => {
      const user = await validateUser(
        jellyfinConfig(fx.origin, [LIB_A]),
        TOKEN,
      );
      assert.deepEqual(user, {
        id: ME_ID,
        name: "x",
        isDisabled: false,
        enableRemoteAccess: false,
        enableMediaPlayback: false,
        isAdministrator: false,
      });
    },
  );
});

test("listUsers uses the integration key and skips malformed rows", async () => {
  await withFixture(
    (req, res) => {
      if (pathOf(req.url ?? "") === "/users") {
        assert.ok(
          (req.headers.authorization ?? "").includes(`Token="${ADMIN_KEY}"`),
        );
        return sendJson(res, 200, [
          ME,
          { Id: "not-a-uuid", Name: "broken" },
          {
            Id: dashed(hexId(9)),
            Name: "carol",
            Policy: { IsAdministrator: true, IsDisabled: false },
          },
        ]);
      }
      sendJson(res, 404, {});
    },
    async (fx) => {
      const users = await listUsers(jellyfinConfig(fx.origin, []));
      assert.deepEqual(
        users.map((u) => u.id),
        [ME_ID, hexId(9)],
      );
      assert.equal(users[1]?.isAdministrator, true);
    },
  );
});

test("listUsers rejects a non-array user list instead of reading it as empty", async () => {
  await withFixture(
    (req, res) => {
      if (pathOf(req.url ?? "") === "/users")
        return sendJson(res, 200, { Users: [], TotalRecordCount: 0 });
      sendJson(res, 404, {});
    },
    async (fx) => {
      await assert.rejects(
        listUsers(jellyfinConfig(fx.origin, [])),
        (err) =>
          err instanceof AppError &&
          err.status === 502 &&
          err.code === "upstream_bad_response" &&
          err.message === "Jellyfin returned an unexpected user/library list.",
      );
    },
  );
});

// --- libraries and items ---

test("listLibraries keeps only movie/video/mixed views with canonical ids", async () => {
  await withFixture(
    (req, res) => {
      const path = pathOf(req.url ?? "");
      if (path === "/users/me") return sendJson(res, 200, ME);
      if (path === `/users/${ME_ID}/views`) {
        return sendJson(res, 200, {
          Items: [
            { Id: dashed(LIB_A), Name: "Movies", CollectionType: "movies" },
            { Id: dashed(LIB_B), Name: "Videos", CollectionType: null },
            { Id: dashed(LIB_C), Name: "TV", CollectionType: "tvshows" },
            { Id: dashed(hexId(3)), Name: "Music", CollectionType: "music" },
            { Id: "garbage", Name: "Broken" },
            {
              Id: dashed(LIB_A),
              Name: "Movies again",
              CollectionType: "movies",
            },
          ],
          TotalRecordCount: 6,
        });
      }
      sendJson(res, 404, {});
    },
    async (fx) => {
      const libraries = await listLibraries(
        jellyfinConfig(fx.origin, []),
        TOKEN,
      );
      assert.deepEqual(libraries, [
        { id: LIB_A, name: "Movies" },
        { id: LIB_B, name: "Videos" },
      ]);
    },
  );
});

test("listLibraries never turns an upstream outage into an empty library", async () => {
  await withFixture(
    (req, res) => {
      if (pathOf(req.url ?? "") === "/users/me") return sendJson(res, 200, ME);
      sendJson(res, 500, { message: "database locked" });
    },
    async (fx) => {
      await assert.rejects(
        listLibraries(jellyfinConfig(fx.origin, []), TOKEN),
        appError(502, "upstream_unavailable"),
      );
    },
  );
});

test("listLibraries rejects a Views payload without an Items list", async () => {
  await withFixture(
    (req, res) => {
      const path = pathOf(req.url ?? "");
      if (path === "/users/me") return sendJson(res, 200, ME);
      if (path === `/users/${ME_ID}/views`)
        return sendJson(res, 200, { TotalRecordCount: 3 });
      sendJson(res, 404, {});
    },
    async (fx) => {
      await assert.rejects(
        listLibraries(jellyfinConfig(fx.origin, []), TOKEN),
        appError(502, "upstream_bad_response"),
      );
    },
  );
});

// A malformed /Users answer must surface as an upstream fault at setup,
// not as identity_mismatch: authentication succeeded, so the selected
// user was found — the inventory itself was unparseable.
test("setup reports an unparseable user list as upstream_bad_response, not identity_mismatch", async () => {
  await withFixture(
    (req, res) => {
      const path = pathOf(req.url ?? "");
      if (req.method === "POST" && path === "/users/authenticatebyname")
        return sendJson(res, 200, { User: ME, AccessToken: TOKEN });
      if (path === "/system/info/public")
        return sendJson(res, 200, {
          Id: dashed(SERVER_ID),
          ServerName: "jax",
        });
      if (path === "/users") return sendJson(res, 200, {});
      sendJson(res, 404, {});
    },
    async (fx) => {
      await assert.rejects(
        verifySetupSelection({
          username: "bob",
          password: "secret",
          jellyfinUrl: fx.origin,
          jellyfinExternalUrl: `${fx.origin}/jf`,
          jellyfinApiKey: ADMIN_KEY,
        }),
        appError(502, "upstream_bad_response"),
      );
    },
  );
});

test("listLibraryItems maps a real page with playability and safe watch links", async () => {
  await withFixture(
    (req, res) => {
      const path = pathOf(req.url ?? "");
      if (path === "/users/me") return sendJson(res, 200, ME);
      if (path === `/users/${ME_ID}/items`) {
        const query = queryOf(req.url ?? "");
        assert.equal(query.get("parentId"), LIB_A);
        assert.equal(query.get("sortBy"), "SortName");
        assert.equal(query.get("recursive"), "true");
        return sendJson(res, 200, {
          Items: [
            {
              Id: dashed(ITEM_ID),
              Name: "Alpha",
              Type: "Movie",
              ProductionYear: 2001,
              Overview: "synopsis",
              RunTimeTicks: 600,
              ImageTags: { Primary: "tag" },
              LocationType: "FileSystem",
              Path: "/mnt/secret/alpha.mkv",
              SortName: "alpha",
              MediaSources: [{ Id: "ms1", SupportsDirectPlay: true }],
            },
          ],
          TotalRecordCount: 1,
        });
      }
      sendJson(res, 404, {});
    },
    async (fx) => {
      const page = await listLibraryItems(
        jellyfinConfig(fx.origin, [LIB_A]),
        TOKEN,
        account([LIB_A]),
        {
          start: 0,
          limit: 24,
          search: "",
        },
      );
      assert.equal(page.total, 1);
      assert.equal(page.start, 0);
      assert.deepEqual(page.items[0], {
        id: ITEM_ID,
        name: "Alpha",
        kind: "movie",
        year: 2001,
        overview: "synopsis",
        durationTicks: 600,
        image: `/api/images/${ITEM_ID}`,
        canPlay: true,
        watchUrl: `${fx.origin}/jf/web/index.html#!/details?id=${ITEM_ID}&serverId=${SERVER_ID}`,
      });
      // Upstream Paths never leak into browser records.
      assert.equal(JSON.stringify(page.items).includes("/mnt/secret"), false);
      // Watch links are credential-free with the external prefix preserved.
      const watchUrl = page.items[0].watchUrl ?? "";
      assert.equal(/key|token|api/i.test(watchUrl), false);
      assert.ok(watchUrl.startsWith(`${fx.origin}/jf/web/index.html`));
    },
  );
});

test("listLibraryItems marks items unplayable when the user policy denies playback", async () => {
  const noPlayback = {
    ...ME,
    Policy: { ...ME.Policy, EnableMediaPlayback: false },
  };
  await withFixture(
    (req, res) => {
      const path = pathOf(req.url ?? "");
      if (path === "/users/me") return sendJson(res, 200, noPlayback);
      if (path === `/users/${ME_ID}/items`) {
        return sendJson(res, 200, {
          Items: [
            {
              Id: dashed(ITEM_ID),
              Name: "Alpha",
              Type: "Movie",
              LocationType: "FileSystem",
              MediaSources: [{ Id: "ms1", SupportsDirectPlay: true }],
            },
          ],
          TotalRecordCount: 1,
        });
      }
      sendJson(res, 404, {});
    },
    async (fx) => {
      const page = await listLibraryItems(
        jellyfinConfig(fx.origin, [LIB_A]),
        TOKEN,
        account([LIB_A]),
        {
          start: 0,
          limit: 24,
          search: "",
        },
      );
      const item = page.items[0];
      assert.ok(item);
      assert.equal(item.canPlay, false);
      assert.equal("watchUrl" in item, false);
    },
  );
});

test("empty library grants yield an empty page without any upstream call", async () => {
  await withFixture(
    (_req, res) => sendJson(res, 200, {}),
    async (fx) => {
      const page = await listLibraryItems(
        jellyfinConfig(fx.origin, [LIB_A]),
        TOKEN,
        account([]),
        {
          start: 0,
          limit: 24,
          search: "",
        },
      );
      assert.deepEqual(page, { items: [], total: 0, start: 0, limit: 24 });
      assert.equal(fx.log.length, 0);
    },
  );
});

test("listLibraryItems denies libraries outside the grant intersection", async () => {
  await withFixture(
    (_req, res) => sendJson(res, 200, {}),
    async (fx) => {
      await assert.rejects(
        listLibraryItems(
          jellyfinConfig(fx.origin, [LIB_A]),
          TOKEN,
          account([LIB_A]),
          {
            start: 0,
            limit: 24,
            search: "",
            libraryId: LIB_C,
          },
        ),
        appError(403, "library_denied"),
      );
      assert.equal(fx.log.length, 0);
    },
  );
});

test("cross-library pagination merges into one stable global order", async () => {
  const byParent: Record<string, unknown[]> = {
    [LIB_A]: [movieItem(1, "a"), movieItem(3, "c"), movieItem(5, "e")],
    [LIB_B]: [movieItem(2, "b"), movieItem(4, "d")],
  };
  await withFixture(itemsByParentHandler(byParent), async (fx) => {
    const config = jellyfinConfig(fx.origin, [LIB_A, LIB_B]);
    const grants = account([LIB_A, LIB_B]);
    const page0 = await listLibraryItems(config, TOKEN, grants, {
      start: 0,
      limit: 2,
      search: "",
    });
    assert.deepEqual(
      page0.items.map((i) => i.name),
      ["a", "b"],
    );
    assert.equal(page0.total, 5);
    const page1 = await listLibraryItems(config, TOKEN, grants, {
      start: 2,
      limit: 2,
      search: "",
    });
    assert.deepEqual(
      page1.items.map((i) => i.name),
      ["c", "d"],
    );
    const page2 = await listLibraryItems(config, TOKEN, grants, {
      start: 4,
      limit: 2,
      search: "",
    });
    assert.deepEqual(
      page2.items.map((i) => i.name),
      ["e"],
    );
    // Searches merge across libraries with honest totals too.
    const found = await listLibraryItems(config, TOKEN, grants, {
      start: 0,
      limit: 10,
      search: "d",
    });
    assert.deepEqual(
      found.items.map((i) => i.name),
      ["d"],
    );
    assert.equal(found.total, 1);
  });
});

test("cross-library merge refills per-library chunks for deep pages", async () => {
  const libraryA = Array.from({ length: 70 }, (_v, index) =>
    movieItem(index + 1, `g${String(index + 1).padStart(2, "0")}`),
  );
  await withFixture(
    itemsByParentHandler({ [LIB_A]: libraryA, [LIB_B]: [] }),
    async (fx) => {
      const page = await listLibraryItems(
        jellyfinConfig(fx.origin, [LIB_A, LIB_B]),
        TOKEN,
        account([LIB_A, LIB_B]),
        {
          start: 65,
          limit: 3,
          search: "",
        },
      );
      assert.deepEqual(
        page.items.map((i) => i.name),
        ["g66", "g67", "g68"],
      );
      assert.equal(page.total, 70);
      assert.ok(fx.log.some((r) => queryOf(r.url).get("startIndex") === "60"));
    },
  );
});

test("cross-library merge answers a start at or past the total with one read per library", async () => {
  // 300 items per library is five merge chunks each: walking to the start
  // would cost ten Items reads, the known total answers it after the two
  // first-chunk reads.
  const library = (offset: number) =>
    Array.from({ length: 300 }, (_v, index) =>
      movieItem(
        offset + index + 1,
        `m${String(offset + index).padStart(4, "0")}`,
      ),
    );
  await withFixture(
    itemsByParentHandler({ [LIB_A]: library(0), [LIB_B]: library(300) }),
    async (fx) => {
      const config = jellyfinConfig(fx.origin, [LIB_A, LIB_B]);
      const grants = account([LIB_A, LIB_B]);
      for (const start of [600, 100_000]) {
        fx.log.length = 0;
        const page = await listLibraryItems(config, TOKEN, grants, {
          start,
          limit: 24,
          search: "",
        });
        assert.deepEqual(page.items, []);
        assert.equal(page.total, 600);
        assert.equal(page.start, start);
        const itemReads = fx.log.filter((r) =>
          pathOf(r.url).endsWith("/items"),
        );
        assert.equal(itemReads.length, 2, `start=${start}`);
      }
    },
  );
});

test("listLibraryItems sort=dateAdded orders by DateCreated, not SortName", async () => {
  // Fixture order is the server's DateCreated-desc stream (what
  // sortBy=DateCreated asks for); SortName would put Alpha first, so the
  // name order proves the requested ordering won.
  const items = [
    datedItem(0x3c1, "Zulu", "2026-09-03T10:00:00.000Z"),
    datedItem(0x3c2, "Mike", "2026-09-02T10:00:00.000Z"),
    datedItem(0x3c3, "Alpha", "2026-09-01T10:00:00.000Z"),
  ];
  await withFixture(itemsByParentHandler({ [LIB_A]: items }), async (fx) => {
    const config = jellyfinConfig(fx.origin, [LIB_A]);
    const grants = account([LIB_A]);
    const scoped = await listLibraryItems(config, TOKEN, grants, {
      start: 0,
      limit: 24,
      search: "",
      libraryId: LIB_A,
      sort: "dateAdded",
    });
    assert.deepEqual(
      scoped.items.map((i) => i.name),
      ["Zulu", "Mike", "Alpha"],
    );
    const itemsCalls = fx.log.filter(
      (r) => r.method === "GET" && pathOf(r.url) === `/users/${ME_ID}/items`,
    );
    assert.equal(itemsCalls.length, 1);
    const query = queryOf(itemsCalls[0]?.url ?? "");
    assert.equal(query.get("sortBy"), "DateCreated");
    assert.equal(query.get("sortOrder"), "Descending");
    // Without the sort the default stays SortName/Ascending.
    await listLibraryItems(config, TOKEN, grants, {
      start: 0,
      limit: 24,
      search: "",
      libraryId: LIB_A,
    });
    const afterCalls = fx.log.filter(
      (r) => r.method === "GET" && pathOf(r.url) === `/users/${ME_ID}/items`,
    );
    assert.equal(afterCalls.length, 2);
    assert.equal(queryOf(afterCalls[1]?.url ?? "").get("sortBy"), "SortName");
  });
});

test("cross-library dateAdded merge keeps one global DateCreated order across pages", async () => {
  // Per-library streams arrive DateCreated-desc (the dateAdded query's own
  // upstream request); the merge must interleave them into one global order.
  const byParent: Record<string, unknown[]> = {
    [LIB_A]: [
      datedItem(0x3d1, "A New", "2026-09-04T10:00:00.000Z"),
      datedItem(0x3d2, "A Old", "2026-09-01T10:00:00.000Z"),
    ],
    [LIB_B]: [
      datedItem(0x3d3, "B New", "2026-09-03T10:00:00.000Z"),
      datedItem(0x3d4, "B Old", "2026-09-02T10:00:00.000Z"),
    ],
  };
  await withFixture(itemsByParentHandler(byParent), async (fx) => {
    const config = jellyfinConfig(fx.origin, [LIB_A, LIB_B]);
    const grants = account([LIB_A, LIB_B]);
    const page0 = await listLibraryItems(config, TOKEN, grants, {
      start: 0,
      limit: 2,
      search: "",
      sort: "dateAdded",
    });
    assert.deepEqual(
      page0.items.map((i) => i.name),
      ["A New", "B New"],
    );
    const page1 = await listLibraryItems(config, TOKEN, grants, {
      start: 2,
      limit: 2,
      search: "",
      sort: "dateAdded",
    });
    assert.deepEqual(
      page1.items.map((i) => i.name),
      ["B Old", "A Old"],
    );
    for (const r of fx.log.filter(
      (x) => pathOf(x.url) === `/users/${ME_ID}/items`,
    )) {
      assert.equal(queryOf(r.url).get("sortBy"), "DateCreated");
      assert.equal(queryOf(r.url).get("sortOrder"), "Descending");
    }
  });
});

// --- item detail and membership proof ---

const ITEM_DTO = {
  Id: dashed(ITEM_ID),
  Name: "Secret Movie",
  Type: "Movie",
  LocationType: "FileSystem",
  Path: "/mnt/secret/x.mkv",
  ImageTags: { Primary: "tag" },
  SortName: "secret movie",
};

function membershipHandler(): {
  handler: FixtureHandler;
  playbackAuth: () => string | undefined;
} {
  let playbackAuthorization: string | undefined;
  const handler: FixtureHandler = (req, res) => {
    const url = req.url ?? "";
    const path = pathOf(url);
    if (path === "/users/me") return sendJson(res, 200, ME);
    if (path === `/users/${ME_ID}/items`) {
      // The lab Jellyfin 12.0.0 ignores parentId whenever ids is present,
      // so this stub returns the item for ANY ids query — exactly like the
      // real build. Membership must therefore come from the ancestor chain.
      const found = queryOf(url).get("ids") === ITEM_ID;
      return sendJson(res, 200, {
        Items: found ? [ITEM_DTO] : [],
        TotalRecordCount: found ? 1 : 0,
      });
    }
    if (path === `/items/${ITEM_ID}/ancestors`) {
      // The item lives in LIB_B.
      return sendJson(res, 200, [
        {
          Id: dashed(LIB_B),
          Name: "Adult Movies",
          Type: "CollectionFolder",
        },
      ]);
    }
    if (path === `/items/${ITEM_ID}/playbackinfo`) {
      playbackAuthorization = req.headers.authorization;
      return sendJson(res, 200, {
        MediaSources: [
          { Id: "ms1", SupportsDirectPlay: false, SupportsDirectStream: true },
        ],
      });
    }
    sendJson(res, 404, {});
  };
  return { handler, playbackAuth: () => playbackAuthorization };
}

test("getLibraryItem proves membership under a granted library before detail", async () => {
  const { handler, playbackAuth } = membershipHandler();
  await withFixture(handler, async (fx) => {
    const { item } = await getLibraryItem(
      jellyfinConfig(fx.origin, [LIB_A, LIB_B]),
      TOKEN,
      account([LIB_A, LIB_B]),
      ITEM_ID,
    );
    assert.equal(item.id, ITEM_ID);
    assert.equal(item.canPlay, true);
    assert.equal(
      item.watchUrl,
      `${fx.origin}/jf/web/index.html#!/details?id=${ITEM_ID}&serverId=${SERVER_ID}`,
    );
    // PlaybackInfo and the ancestor proof both ran under the caller's own
    // user token; ungranted LIB_C was never part of any check.
    assert.ok((playbackAuth() ?? "").includes(`Token="${TOKEN}"`));
    assert.equal(JSON.stringify(item).includes("/mnt/secret"), false);
    const ancestorsQuery = fx.log.find(
      (r) => pathOf(r.url) === `/items/${ITEM_ID}/ancestors`,
    );
    assert.ok(ancestorsQuery, "expected the ancestor membership probe");
    assert.ok(
      (ancestorsQuery.headers.authorization ?? "").includes(`Token="${TOKEN}"`),
    );
    assert.equal(
      fx.log.some((r) => queryOf(r.url).get("parentId") === LIB_C),
      false,
    );
  });
});

test("library items carry the media server's own file facts, path only for admins", async () => {
  // Field names source-verified against the lab's Jellyfin 12.0.0 OpenAPI:
  // MediaSourceInfo.Size/Container/MediaStreams, MediaStream.Codec/Width/Height.
  const sourceWith = (extra: Record<string, unknown>) => ({
    Id: "ms1",
    SupportsDirectStream: true,
    ...extra,
  });
  const handlerFor = (
    source: Record<string, unknown>,
    isAdministrator: boolean,
  ): FixtureHandler => {
    const { handler } = membershipHandler();
    return (req, res, body) => {
      const path = pathOf(req.url ?? "");
      if (path === "/users/me")
        return sendJson(res, 200, {
          ...ME,
          Policy: { ...ME.Policy, IsAdministrator: isAdministrator },
        });
      if (path === `/items/${ITEM_ID}/playbackinfo`)
        return sendJson(res, 200, { MediaSources: [source] });
      return handler(req, res, body);
    };
  };
  const read = async (
    source: Record<string, unknown>,
    isAdministrator = false,
  ): Promise<LibraryItem> => {
    let item: LibraryItem | null = null;
    await withFixture(handlerFor(source, isAdministrator), async (fx) => {
      ({ item } = await getLibraryItem(
        jellyfinConfig(fx.origin, [LIB_A, LIB_B]),
        TOKEN,
        account([LIB_A, LIB_B]),
        ITEM_ID,
      ));
    });
    assert.ok(item, "expected the item read to succeed");
    return item;
  };

  const full = await read(
    sourceWith({
      Size: 6764573491,
      Container: "mp4",
      Path: "/mnt/secret/x.mkv",
      MediaStreams: [
        { Type: "Audio", Codec: "aac" },
        { Type: "Video", Codec: "h264", Width: 3840, Height: 2160 },
      ],
    }),
  );
  assert.deepEqual(full.file, {
    sizeBytes: 6764573491,
    container: "mp4",
    resolution: "2160p",
    videoCodec: "h264",
  });

  // Same source, Jellyfin administrator: the on-disk path is included.
  const asAdmin = await read(
    sourceWith({ Size: 1, Path: "/mnt/secret/x.mkv" }),
    true,
  );
  assert.equal(asAdmin.file?.path, "/mnt/secret/x.mkv");

  // Missing facts are dropped, never faked: a zero size is no size, width
  // stands in only when height is absent, and a source with nothing usable
  // yields no file block at all.
  const sparse = await read(
    sourceWith({ Size: 0, MediaStreams: [{ Type: "Video", Width: 1920 }] }),
  );
  assert.deepEqual(sparse.file, { resolution: "1920w" });
  const bare = await read(sourceWith({}));
  assert.equal(bare.file, undefined);
});

test("getLibraryItem denies items that live outside granted libraries", async () => {
  const { handler } = membershipHandler();
  await withFixture(handler, async (fx) => {
    // Regression for the lab Jellyfin 12.0.0, which ignores parentId when
    // ids is present: the fixture returns the item for ANY ids query, so the
    // old ids+parentId proof wrongly granted access here. Only the ancestor
    // chain (item lives in LIB_B, grants cover LIB_A) can deny it.
    await assert.rejects(
      getLibraryItem(
        jellyfinConfig(fx.origin, [LIB_A]),
        TOKEN,
        account([LIB_A]),
        ITEM_ID,
      ),
      appError(404, "item_not_found"),
    );
    assert.equal(
      fx.log.some((r) => r.url.includes("playbackinfo")),
      false,
    );
    assert.equal(
      fx.log.some((r) => queryOf(r.url).get("parentId") === LIB_B),
      false,
    );
    // The denial came from the ancestor chain, not from query scoping.
    assert.ok(
      fx.log.some((r) => pathOf(r.url) === `/items/${ITEM_ID}/ancestors`),
    );
  });
});

test("getLibraryItem reports an ancestors outage as an upstream error", async () => {
  // A genuine outage during the membership proof is an error — never a
  // silent allow and never a fabricated denial.
  await withFixture(
    (req, res) => {
      const path = pathOf(req.url ?? "");
      if (path === "/users/me") return sendJson(res, 200, ME);
      if (path === `/users/${ME_ID}/items`) {
        const found = queryOf(req.url ?? "").get("ids") === ITEM_ID;
        return sendJson(res, 200, {
          Items: found ? [ITEM_DTO] : [],
          TotalRecordCount: found ? 1 : 0,
        });
      }
      if (path === `/items/${ITEM_ID}/ancestors`)
        return sendJson(res, 500, { message: "boom" });
      sendJson(res, 404, {});
    },
    async (fx) => {
      await assert.rejects(
        getLibraryItem(
          jellyfinConfig(fx.origin, [LIB_A, LIB_B]),
          TOKEN,
          account([LIB_A, LIB_B]),
          ITEM_ID,
        ),
        appError(502, "upstream_unavailable"),
      );
    },
  );
});

test("getLibraryItem denies empty grant sets without upstream calls", async () => {
  const { handler } = membershipHandler();
  await withFixture(handler, async (fx) => {
    const before = fx.log.length;
    await assert.rejects(
      getLibraryItem(
        jellyfinConfig(fx.origin, [LIB_A]),
        TOKEN,
        account([]),
        ITEM_ID,
      ),
      appError(404, "item_not_found"),
    );
    assert.equal(fx.log.length, before);
  });
});

// --- images ---

test("getLibraryImage returns authorized raster bytes with allowlisted MIME", async () => {
  await withFixture(
    (req, res) => {
      const path = pathOf(req.url ?? "");
      if (path === "/users/me") return sendJson(res, 200, ME);
      if (path === `/users/${ME_ID}/items`) {
        // Real-build mimicry: ids wins, parentId is ignored.
        const found = queryOf(req.url ?? "").get("ids") === ITEM_ID;
        return sendJson(res, 200, {
          Items: found ? [ITEM_DTO] : [],
          TotalRecordCount: found ? 1 : 0,
        });
      }
      if (path === `/items/${ITEM_ID}/ancestors`) {
        return sendJson(res, 200, [
          { Id: dashed(LIB_A), Name: "Adult Movies", Type: "CollectionFolder" },
        ]);
      }
      if (path === `/items/${ITEM_ID}/images/primary`) {
        return sendBytes(res, 200, PNG_BYTES, "image/png");
      }
      sendJson(res, 404, {});
    },
    async (fx) => {
      const image = await getLibraryImage(
        jellyfinConfig(fx.origin, [LIB_A]),
        TOKEN,
        account([LIB_A]),
        ITEM_ID,
      );
      assert.equal(image.contentType, "image/png");
      assert.ok(Buffer.from(image.bytes).equals(PNG_BYTES));
    },
  );
});

test("getLibraryImage reauthorizes membership first and enforces bounds", async () => {
  // Ordered image behaviors across sequential calls: SVG, oversize, valid PNG.
  const imageBehaviors: Array<(res: http.ServerResponse) => void> = [
    (res) =>
      sendBytes(
        res,
        200,
        Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),
        "image/svg+xml",
      ),
    (res) => sendBytes(res, 200, Buffer.alloc(IMAGE_LIMIT + 1, 7), "image/png"),
    (res) => sendBytes(res, 200, PNG_BYTES, "image/png"),
  ];
  await withFixture(
    (req, res) => {
      const path = pathOf(req.url ?? "");
      if (path === "/users/me") return sendJson(res, 200, ME);
      if (path === `/users/${ME_ID}/items`) {
        const member = queryOf(req.url ?? "").get("ids") === ITEM_ID;
        return sendJson(res, 200, {
          Items: member ? [ITEM_DTO] : [],
          TotalRecordCount: member ? 1 : 0,
        });
      }
      if (path === `/items/${ITEM_ID}/ancestors`) {
        return sendJson(res, 200, [
          { Id: dashed(LIB_A), Name: "Adult Movies", Type: "CollectionFolder" },
        ]);
      }
      if (path === `/items/${ITEM_ID}/images/primary`) {
        const next = imageBehaviors.shift();
        if (next) return next(res);
        return sendBytes(res, 200, PNG_BYTES, "image/png");
      }
      sendJson(res, 404, {});
    },
    async (fx) => {
      const config = jellyfinConfig(fx.origin, [LIB_A]);
      const grants = account([LIB_A]);
      // A non-member id is denied before any image bytes are fetched.
      await assert.rejects(
        getLibraryImage(config, TOKEN, grants, "e".repeat(32)),
        appError(404, "item_not_found"),
      );
      const afterDenial = fx.log.length;
      assert.ok(fx.log.some((r) => r.url.includes("e".repeat(32))));
      assert.equal(
        fx.log.some((r) => r.url.includes("/images/")),
        false,
      );
      // SVG is refused even when upstream serves it.
      await assert.rejects(
        getLibraryImage(config, TOKEN, grants, ITEM_ID),
        appError(502, "image_type"),
      );
      // Oversized images are refused without delivery.
      await assert.rejects(
        getLibraryImage(config, TOKEN, grants, ITEM_ID),
        appError(502, "upstream_bad_response"),
      );
      // Within bounds and allowlisted, the bytes flow.
      await getLibraryImage(config, TOKEN, grants, ITEM_ID);
      const imageFetches = fx.log.filter((r) =>
        pathOf(r.url).includes("/images/"),
      );
      // Reauthorization ran before every single image fetch.
      const membershipQueries = fx.log.filter(
        (r) =>
          pathOf(r.url) === `/users/${ME_ID}/items` &&
          queryOf(r.url).get("ids") === ITEM_ID,
      );
      assert.equal(imageFetches.length, 3);
      assert.ok(membershipQueries.length >= 3);
      assert.ok(fx.log.length > afterDenial);
    },
  );
});

test("getLibraryImage rejects items without a primary image before fetching", async () => {
  await withFixture(
    (req, res) => {
      const path = pathOf(req.url ?? "");
      if (path === "/users/me") return sendJson(res, 200, ME);
      if (path === `/users/${ME_ID}/items`) {
        return sendJson(res, 200, {
          Items: [{ ...ITEM_DTO, ImageTags: {} }],
          TotalRecordCount: 1,
        });
      }
      if (path === `/items/${ITEM_ID}/ancestors`) {
        return sendJson(res, 200, [
          { Id: dashed(LIB_A), Name: "Adult Movies", Type: "CollectionFolder" },
        ]);
      }
      sendJson(res, 404, {});
    },
    async (fx) => {
      await assert.rejects(
        getLibraryImage(
          jellyfinConfig(fx.origin, [LIB_A]),
          TOKEN,
          account([LIB_A]),
          ITEM_ID,
        ),
        appError(404, "image_not_found"),
      );
      assert.equal(
        fx.log.some((r) => r.url.includes("/images/")),
        false,
      );
    },
  );
});

// --- Whisparr ---

test("getWhisparrStatus is unconfigured without Whisparr credentials", async () => {
  const status = await getWhisparrStatus(
    jellyfinConfig("http://127.0.0.1:8096", []),
  );
  assert.deepEqual(status, { configured: false });
});

test("getWhisparrStatus maps read-only status, root folders, and profiles", async () => {
  await withFixture(
    (req, res) => {
      const path = pathOf(req.url ?? "");
      if (req.method !== "GET") return sendJson(res, 405, {});
      if (path === "/api/v3/system/status")
        return sendJson(res, 200, {
          appName: "Whisparr",
          version: "3.4.0.1387",
          branch: "eros",
        });
      if (path === "/api/v3/rootfolder") {
        return sendJson(res, 200, [
          { id: 1, path: "/data/media", freeSpace: 5, unmappedFolders: [] },
          { id: "bad" },
          { path: "/no-id" },
        ]);
      }
      if (path === "/api/v3/qualityprofile")
        return sendJson(res, 200, [{ id: 7, name: "HD", cutoff: 1 }]);
      sendJson(res, 404, {});
    },
    async (fx) => {
      const status = await getWhisparrStatus(whisparrConfig(fx.origin));
      assert.deepEqual(status, {
        configured: true,
        version: "3.4.0.1387",
        appName: "Whisparr",
        rootFolders: [{ id: 1, path: "/data/media" }],
        profiles: [{ id: 7, name: "HD" }],
      });
      // Strictly read-only: GETs only, key header on every call.
      assert.ok(fx.log.every((r) => r.method === "GET"));
      assert.ok(fx.log.every((r) => r.headers["x-api-key"] === WH_KEY));
      assert.deepEqual(fx.log.map((r) => pathOf(r.url)).sort(), [
        "/api/v3/qualityprofile",
        "/api/v3/rootfolder",
        "/api/v3/system/status",
      ]);
    },
  );
});

test("getWhisparrStatus reports genuine upstream outages", async () => {
  await withFixture(
    (req, res) => {
      if (pathOf(req.url ?? "") === "/api/v3/rootfolder")
        return sendJson(res, 500, { message: "boom" });
      sendJson(res, 200, {});
    },
    async (fx) => {
      await assert.rejects(
        getWhisparrStatus(whisparrConfig(fx.origin)),
        appError(502, "upstream_unavailable"),
      );
    },
  );
});

// --- id canonicalization ---

test("normalizeItemId canonicalizes external UUIDs and rejects everything else", () => {
  assert.equal(
    normalizeItemId("A1B2C3D4-E5F6-0789-ABCD-EF0123456789"),
    "a1b2c3d4e5f60789abcdef0123456789",
  );
  assert.equal(normalizeItemId("a".repeat(32)), "a".repeat(32));
  assert.throws(() => normalizeItemId("nope"), appError(400, "invalid_id"));
  assert.throws(() => normalizeItemId(undefined), appError(400, "invalid_id"));
  assert.throws(
    () => normalizeItemId(`${"a".repeat(31)}g`),
    appError(400, "invalid_id"),
  );
});

// --- M2 availability: per-user resolvePlaybackAccess ---
// Disjoint block owned by M2Availability. All fixtures are local 127.0.0.1
// HTTP stubs; every verdict must run under the caller's user token and never
// mutate the server (GET only, user token only).

import { resolvePlaybackAccess } from "../src/server/jellyfin.ts";
import type { PlaybackAccess } from "../src/lib/contracts.ts";

const AV_PID = hexId(0x101);
const AV_PATH = hexId(0x102);
const AV_ED1 = hexId(0x103);
const AV_ED2 = hexId(0x104);
const AV_DENY = hexId(0x105);
const AV_OUTSIDE = hexId(0x106);
const AV_SEQ = hexId(0x107);
const AV_SIM = hexId(0x108);
const AV_PHANTOM = hexId(0x109);

interface AvEntry {
  item: Record<string, unknown>;
  lib: string;
}

function avItem(o: {
  id: string;
  name: string;
  year?: number;
  type?: string;
  providerIds?: Record<string, string>;
  path?: string;
  locationType?: string;
}): Record<string, unknown> {
  const path = o.path ?? "";
  return {
    Id: dashed(o.id),
    Name: o.name,
    Type: o.type ?? "Movie",
    ...(o.year ? { ProductionYear: o.year } : {}),
    LocationType: o.locationType ?? "FileSystem",
    ProviderIds: o.providerIds ?? {},
    ...(path ? { Path: path } : {}),
    ...(path
      ? {
          MediaSources: [
            {
              Id: "src1",
              Path: path,
              Size: 21_000,
              SupportsDirectPlay: true,
              SupportsDirectStream: true,
              SupportsTranscoding: true,
            },
          ],
        }
      : { MediaSources: [] }),
  };
}

function avEntries(): AvEntry[] {
  return [
    {
      lib: LIB_A,
      item: avItem({
        id: AV_PID,
        name: "Provider Movie",
        year: 2024,
        providerIds: { Tmdb: "6789", Tpdb: "tpdb-movie-uuid" },
        path: "C:\\media\\movies\\Provider Movie\\Provider Movie.mkv",
      }),
    },
    {
      lib: LIB_A,
      item: avItem({
        id: AV_PATH,
        name: "Path Movie",
        year: 2020,
        path: "C:\\media\\movies\\Path Movie (2020)\\Path Movie (2020).mkv",
      }),
    },
    {
      lib: LIB_A,
      item: avItem({
        id: AV_ED1,
        name: "Edition Split",
        year: 2019,
        path: "C:\\media\\movies\\Edition Split\\Edition A.mkv",
      }),
    },
    {
      lib: LIB_A,
      item: avItem({
        id: AV_ED2,
        name: "Edition Split",
        year: 2019,
        path: "C:\\media\\movies\\Edition Split\\Edition B.mkv",
      }),
    },
    {
      lib: LIB_A,
      item: avItem({
        id: AV_DENY,
        name: "Empty File Movie",
        providerIds: { Tpdb: "tpdb-deny-uuid" },
        path: "C:\\media\\movies\\Empty File Movie\\Empty File Movie.mkv",
      }),
    },
    {
      lib: LIB_A,
      item: avItem({
        id: AV_OUTSIDE,
        name: "Ungranted Movie",
        providerIds: { Tpdb: "tpdb-outside-uuid" },
        path: "C:\\media\\movies\\Ungranted Movie\\Ungranted Movie.mkv",
      }),
    },
    {
      lib: LIB_A,
      item: avItem({
        id: AV_SEQ,
        name: "Path Movie (2020) Sequel",
        year: 2023,
        path: "C:\\media\\movies\\Path Movie (2020) Sequel\\Sequel.mkv",
      }),
    },
    {
      lib: LIB_A,
      item: avItem({
        id: AV_SIM,
        name: "Similar Title",
        year: 2021,
        path: "C:\\media\\movies\\Similar Title\\Similar Title.mkv",
      }),
    },
    {
      lib: LIB_A,
      item: avItem({
        id: AV_PHANTOM,
        name: "Phantom Movie",
        providerIds: { Tpdb: "tpdb-phantom-uuid" },
        locationType: "Virtual",
      }),
    },
  ];
}

function avConfig(origin: string, libraryIds: string[]): IntegrationConfig {
  return {
    ...jellyfinConfig(origin, libraryIds),
    whisparr: {
      url: origin,
      apiKey: WH_KEY,
      pathMappings: [
        {
          whisparrPrefix: "X:\\Media\\Movies",
          jellyfinPrefix: "C:\\media\\movies",
        },
      ],
    },
  };
}

function avHandler(opts: {
  entries: AvEntry[];
  me?: Record<string, unknown>;
  meStatus?: number;
  sweepStatus?: number;
  /** compact item id -> PlaybackInfo MediaSources override. */
  playback?: Record<string, unknown[]>;
  /** Status forced for every /Items/{id}/Ancestors probe. */
  ancestorsStatus?: number;
  /** Status forced for every /Items/{id}/PlaybackInfo probe. */
  playbackStatus?: number;
}): FixtureHandler {
  return (req, res) => {
    const path = pathOf(req.url ?? "");
    const q = queryOf(req.url ?? "");
    if (path === "/users/me") {
      if (opts.meStatus) return sendJson(res, opts.meStatus, {});
      return sendJson(res, 200, opts.me ?? ME);
    }
    if (path === `/users/${ME_ID}/items`) {
      if (opts.sweepStatus) return sendJson(res, opts.sweepStatus, {});
      // Real Jellyfin filters includeItemTypes server-side; the sweep's
      // per-type walks rely on it.
      const allow = new Set(
        (q.get("includeItemTypes") ?? "Movie,Video,MusicVideo,Episode").split(
          ",",
        ),
      );
      const items = opts.entries
        // Real Jellyfin scopes a parentId query to that library.
        .filter((e) => !q.get("parentId") || e.lib === q.get("parentId"))
        .map((e) => e.item)
        .filter((it) => allow.has(String(it.Type)));
      const start = Number(q.get("startIndex") ?? 0);
      const limit = Number(q.get("limit") ?? items.length);
      return sendJson(res, 200, {
        Items: items.slice(start, start + limit),
        TotalRecordCount: items.length,
      });
    }
    const anc = path.match(/^\/items\/([0-9a-f]{32})\/ancestors$/);
    if (anc) {
      if (opts.ancestorsStatus) return sendJson(res, opts.ancestorsStatus, {});
      const entry = opts.entries.find(
        (e) => String(e.item.Id).replace(/-/g, "") === (anc[1] ?? ""),
      );
      if (!entry) return sendJson(res, 404, {});
      // The item's library folder is its only meaningful ancestor here.
      return sendJson(res, 200, [
        {
          Id: dashed(entry.lib),
          Name: "Adult Library",
          Type: "CollectionFolder",
        },
      ]);
    }
    const info = path.match(/^\/items\/([0-9a-f]{32})\/playbackinfo$/);
    if (info) {
      if (opts.playbackStatus) return sendJson(res, opts.playbackStatus, {});
      const sources = opts.playback?.[info[1] ?? ""] ?? [
        {
          Id: "src1",
          Size: 21_000,
          SupportsDirectPlay: true,
          SupportsDirectStream: true,
          SupportsTranscoding: true,
        },
      ];
      return sendJson(res, 200, { MediaSources: sources });
    }
    sendJson(res, 404, {});
  };
}

function avItemId(verdict: PlaybackAccess): string {
  return verdict.outcome === "available" ? verdict.item.id : "";
}

function avSweepRequest(fx: Fixture): RecordedRequest {
  const sweep = fx.log.find((r) => pathOf(r.url) === `/users/${ME_ID}/items`);
  assert.ok(sweep, "expected a user-token candidate sweep request");
  return sweep;
}

test("resolvePlaybackAccess matches exactly by provider id and links only playable items", async () => {
  await withFixture(avHandler({ entries: avEntries() }), async (fx) => {
    const verdict = await resolvePlaybackAccess(
      avConfig(fx.origin, [LIB_A]),
      TOKEN,
      account([LIB_A]),
      { provider: "tpdb", kind: "movie", id: "tpdb-movie-uuid" },
    );
    const watchUrl = `${fx.origin}/jf/web/index.html#!/details?id=${AV_PID}&serverId=${SERVER_ID}`;
    assert.deepEqual(verdict, {
      outcome: "available",
      item: {
        id: AV_PID,
        name: "Provider Movie",
        kind: "movie",
        year: 2024,
        canPlay: true,
        watchUrl,
        // The size is all this fixture's source carries; the non-admin
        // caller gets no path and the absent facts are simply absent.
        file: { sizeBytes: 21000 },
      },
      watchUrl,
    });
    // Security posture: the sweep is a user-token GET that asks for
    // ProviderIds and Path (no provider-id filter exists on this build).
    const sweep = avSweepRequest(fx);
    const fields = queryOf(sweep.url).get("fields") ?? "";
    assert.ok(fields.includes("ProviderIds"));
    assert.ok(fields.includes("Path"));
    const auth = String(sweep.headers.authorization ?? "");
    assert.ok(auth.includes(`Token="${TOKEN}"`));
    assert.ok(!auth.includes(ADMIN_KEY));
    assert.equal(sweep.body, "");
    assert.ok(
      fx.log.every((r) => r.method === "GET"),
      "read-only",
    );
  });
});

test("resolvePlaybackAccess pages rich Jellyfin metadata without losing late matches or ambiguity", async () => {
  // A 300-item sweep exceeds the 2 MiB response guard with realistic metadata.
  const entries: AvEntry[] = Array.from({ length: 320 }, (_, i) => ({
    lib: LIB_A,
    item: {
      ...avItem({
        id: hexId(0x2000 + i),
        name: `Library item ${i}`,
        path: `/media/library/${i}.mkv`,
      }),
      Overview: "x".repeat(10_000),
    },
  }));
  const match = avEntries()[0]!;
  entries.push(match);
  await withFixture(avHandler({ entries }), async (fx) => {
    const config = avConfig(fx.origin, [LIB_A]);
    const hints = {
      provider: "tpdb",
      kind: "movie",
      id: "tpdb-movie-uuid",
    } as const;
    const verdict = await resolvePlaybackAccess(
      config,
      TOKEN,
      account([LIB_A]),
      hints,
    );
    assert.equal(verdict.outcome, "available", JSON.stringify(verdict));
    assert.equal(avItemId(verdict), AV_PID);

    // The same identity on an earlier page must prevent a false watch link.
    entries[0]!.item.ProviderIds = match.item.ProviderIds;
    const ambiguous = await resolvePlaybackAccess(
      config,
      TOKEN,
      account([LIB_A]),
      hints,
    );
    assert.equal(ambiguous.outcome, "ambiguous");
    assert.equal("watchUrl" in ambiguous, false);
  });
});

test("resolvePlaybackAccess matches by mapped path with full components only", async () => {
  await withFixture(avHandler({ entries: avEntries() }), async (fx) => {
    const cfg = avConfig(fx.origin, [LIB_A]);
    const grants = account([LIB_A]);
    // Forward-slash Whisparr path maps onto the Windows Jellyfin path.
    assert.equal(
      avItemId(
        await resolvePlaybackAccess(cfg, TOKEN, grants, {
          provider: "tpdb",
          kind: "movie",
          id: "tpdb-unmapped-uuid",
          whisparrPath: "X:/Media/Movies/Path Movie (2020)",
        }),
      ),
      AV_PATH,
    );
    // Windows-style mappings are case-insensitive on components.
    assert.equal(
      avItemId(
        await resolvePlaybackAccess(cfg, TOKEN, grants, {
          provider: "tpdb",
          kind: "movie",
          id: "tpdb-unmapped-uuid",
          whisparrPath: "x:\\MEDIA\\MOVIES\\Path Movie (2020)",
        }),
      ),
      AV_PATH,
    );
    // A suffix inside one component is never a substring match.
    assert.deepEqual(
      await resolvePlaybackAccess(cfg, TOKEN, grants, {
        provider: "tpdb",
        kind: "movie",
        id: "tpdb-unmapped-uuid",
        whisparrPath: "X:\\Media\\Movies\\Path Movie (2020) x",
      }),
      { outcome: "missing" },
    );
    // The Sequel item is its own exact match, not a collision.
    assert.equal(
      avItemId(
        await resolvePlaybackAccess(cfg, TOKEN, grants, {
          provider: "tpdb",
          kind: "movie",
          id: "tpdb-unmapped-uuid",
          whisparrPath: "X:\\Media\\Movies\\Path Movie (2020) Sequel",
        }),
      ),
      AV_SEQ,
    );
  });
});

test("resolvePlaybackAccess reports ambiguity instead of guessing", async () => {
  await withFixture(avHandler({ entries: avEntries() }), async (fx) => {
    const cfg = avConfig(fx.origin, [LIB_A]);
    // Two editions share one mapped folder: ambiguous, never a guess.
    assert.deepEqual(
      await resolvePlaybackAccess(cfg, TOKEN, account([LIB_A]), {
        provider: "tpdb",
        kind: "movie",
        id: "tpdb-unmapped-uuid",
        whisparrPath: "X:\\Media\\Movies\\Edition Split",
      }),
      {
        outcome: "ambiguous",
        reason: "Multiple Jellyfin items match this identity.",
      },
    );
    // Title/year agreement alone is also ambiguous for review.
    assert.deepEqual(
      await resolvePlaybackAccess(cfg, TOKEN, account([LIB_A]), {
        provider: "tpdb",
        kind: "movie",
        id: "tpdb-unknown-uuid",
        title: "Similar Title",
        year: 2021,
      }),
      {
        outcome: "ambiguous",
        reason: "Title/year similarity only; administrator review required.",
      },
    );
  });
});

/** Intercepts api.typesafe.ai judgment calls, counts them, and answers
 * "same work" (noul 0.93); every other URL passes through untouched. The
 * returned callable is a plain two-arg fetch; the named cast only satisfies
 * lib.dom's read-only fetch signature, no shape beyond it. */
function typeSafeJudgeYes(count: { judged: number }): typeof fetch {
  const realFetch = globalThis.fetch;
  const intercept = async (
    url: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    if (String(url).includes("api.typesafe.ai")) {
      count.judged += 1;
      return new Response(
        JSON.stringify({ answers: { sameWork: { type: "noul", noul: 0.93 } } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return realFetch(url, init);
  };
  return intercept as unknown as typeof fetch; // lib.dom fetch signature
}

test("resolvePlaybackAccess near-miss uses the stored TypeSafe key with no environment key", async () => {
  // A key saved in Settings is reported as configured, yet the sweep's
  // default ask called sameWork without it: the judgment then read only
  // TYPESAFE_API_KEY, and every near-miss degraded to 'missing' while
  // Settings showed "AI-assisted matching on".
  const priorEnvKey = process.env.TYPESAFE_API_KEY;
  delete process.env.TYPESAFE_API_KEY;
  const priorFetch = globalThis.fetch;
  const counter = { judged: 0 };
  globalThis.fetch = typeSafeJudgeYes(counter);
  try {
    await withFixture(avHandler({ entries: avEntries() }), async (fx) => {
      const cfg = {
        ...avConfig(fx.origin, [LIB_A]),
        providers: { typesafeApiKey: "ts_availability_stored" },
      };
      // Not the item's exact title, so only the same-work judgment can
      // lift the verdict above 'missing'.
      assert.deepEqual(
        await resolvePlaybackAccess(cfg, TOKEN, account([LIB_A]), {
          provider: "tpdb",
          kind: "movie",
          id: "tpdb-unjudged-uuid",
          title: "Similar Title Director's Cut",
          year: 2021,
        }),
        {
          outcome: "ambiguous",
          reason: "Title/year similarity only; administrator review required.",
        },
      );
      assert.equal(counter.judged, 1);
    });
  } finally {
    globalThis.fetch = priorFetch;
    if (priorEnvKey === undefined) delete process.env.TYPESAFE_API_KEY;
    else process.env.TYPESAFE_API_KEY = priorEnvKey;
  }
});

test("resolvePlaybackAccess spends no judgment on contradicting years", async () => {
  // The year policy lives in code: an exact title whose catalog year
  // contradicts the item's ProductionYear is 'missing', and the same-work
  // judgment is never asked even when a key is configured.
  const priorEnvKey = process.env.TYPESAFE_API_KEY;
  delete process.env.TYPESAFE_API_KEY;
  const priorFetch = globalThis.fetch;
  const counter = { judged: 0 };
  globalThis.fetch = typeSafeJudgeYes(counter);
  try {
    await withFixture(
      // Only the contradicting item is in the pool: any other near-miss
      // candidate without a year would legitimately reach the judgment.
      avHandler({ entries: avEntries().slice(0, 1) }),
      async (fx) => {
        const cfg = {
          ...avConfig(fx.origin, [LIB_A]),
          providers: { typesafeApiKey: "ts_contradicting_year" },
        };
        // "Provider Movie" is the fixture item's exact name (year 2024); a
        // 1999 record is a different work — a remake, not a naming variant.
        assert.deepEqual(
          await resolvePlaybackAccess(cfg, TOKEN, account([LIB_A]), {
            provider: "tpdb",
            kind: "movie",
            id: "tpdb-unjudged-uuid",
            title: "Provider Movie",
            year: 1999,
          }),
          { outcome: "missing" },
        );
        assert.equal(counter.judged, 0);
      },
    );
  } finally {
    globalThis.fetch = priorFetch;
    if (priorEnvKey === undefined) delete process.env.TYPESAFE_API_KEY;
    else process.env.TYPESAFE_API_KEY = priorEnvKey;
  }
});

test("resolvePlaybackAccess denies playback for policy, empty, and placeholder items", async () => {
  await withFixture(
    avHandler({
      entries: avEntries(),
      me: {
        ...ME,
        Policy: { ...ME.Policy, EnableMediaPlayback: false },
      },
    }),
    async (fx) => {
      const cfg = avConfig(fx.origin, [LIB_A]);
      assert.deepEqual(
        await resolvePlaybackAccess(cfg, TOKEN, account([LIB_A]), {
          provider: "tpdb",
          kind: "movie",
          id: "tpdb-movie-uuid",
        }),
        {
          outcome: "denied",
          reason: "Playback is disabled for this Jellyfin user.",
        },
      );
    },
  );
  await withFixture(
    avHandler({
      entries: avEntries(),
      playback: {
        // Zero-length media: proven present but unplayable.
        [AV_DENY]: [
          {
            Id: "src1",
            Size: 0,
            SupportsDirectPlay: true,
            SupportsDirectStream: true,
            SupportsTranscoding: true,
          },
        ],
      },
    }),
    async (fx) => {
      const cfg = avConfig(fx.origin, [LIB_A]);
      const grants = account([LIB_A]);
      assert.deepEqual(
        await resolvePlaybackAccess(cfg, TOKEN, grants, {
          provider: "tpdb",
          kind: "movie",
          id: "tpdb-deny-uuid",
        }),
        {
          outcome: "denied",
          reason: "No playable media source (file missing or empty).",
        },
      );
      assert.deepEqual(
        await resolvePlaybackAccess(cfg, TOKEN, grants, {
          provider: "tpdb",
          kind: "movie",
          id: "tpdb-phantom-uuid",
        }),
        {
          outcome: "denied",
          reason: "The matched item is a placeholder without media.",
        },
      );
    },
  );
});

test("resolvePlaybackAccess reports absent items as missing", async () => {
  await withFixture(avHandler({ entries: avEntries() }), async (fx) => {
    assert.deepEqual(
      await resolvePlaybackAccess(
        avConfig(fx.origin, [LIB_A]),
        TOKEN,
        account([LIB_A]),
        {
          provider: "tpdb",
          kind: "scene",
          id: "tpdb-nothing",
        },
      ),
      { outcome: "missing" },
    );
  });
});

test("resolvePlaybackAccess finds a movie behind a 12,000-episode wall", async () => {
  // The regression: one shared cap over one unscoped query let an ordinary
  // TV library's episodes occupy the sweep's 12,000 rows, so a movie sorted
  // after them read as missing. The movie pool keeps its own cap; episodes
  // sweep per granted library.
  const wall: AvEntry[] = Array.from({ length: 12_010 }, (_, i) => ({
    lib: LIB_A,
    item: {
      Id: dashed(hexId(0x2000 + i)),
      Name: `Wall Episode ${i}`,
      Type: "Episode",
      LocationType: "FileSystem",
      ProviderIds: {},
      MediaSources: [],
    },
  }));
  const target: AvEntry = {
    lib: LIB_A,
    item: avItem({
      id: hexId(0x3001),
      name: "Wall Movie",
      providerIds: { Tpdb: "tpdb-wall-movie-uuid" },
      path: "C:\\media\\movies\\Wall Movie\\Wall Movie.mkv",
    }),
  };
  await withFixture(avHandler({ entries: [...wall, target] }), async (fx) => {
    const verdict = await resolvePlaybackAccess(
      avConfig(fx.origin, [LIB_A]),
      TOKEN,
      account([LIB_A]),
      { provider: "tpdb", kind: "movie", id: "tpdb-wall-movie-uuid" },
    );
    assert.equal(verdict.outcome, "available");
    assert.equal(avItemId(verdict), hexId(0x3001));
    // Wire: the movie pool sweeps unscoped without Episode; episodes sweep
    // only per granted library.
    const itemReqs = fx.log.filter(
      (r) => r.method === "GET" && pathOf(r.url) === `/users/${ME_ID}/items`,
    );
    assert.ok(
      itemReqs.some(
        (r) =>
          queryOf(r.url).get("includeItemTypes") === "Movie,Video,MusicVideo" &&
          !queryOf(r.url).has("parentId"),
      ),
      "expected an unscoped movie/video walk",
    );
    assert.ok(
      itemReqs.some(
        (r) =>
          queryOf(r.url).get("includeItemTypes") === "Episode" &&
          queryOf(r.url).get("parentId") === LIB_A,
      ),
      "expected a per-granted-library episode walk",
    );
  });
});

test("resolvePlaybackAccess still matches scenes stored as Episode items in granted libraries", async () => {
  // Whisparr files scenes under a TV-Shows library; Jellyfin stores them as
  // Episode items. The per-granted-library episode sweep keeps them
  // matchable while ordinary TV episodes stay out of the movie pool.
  const episode: AvEntry = {
    lib: LIB_A,
    item: avItem({
      id: hexId(0x4001),
      name: "Studio Session",
      type: "Episode",
      providerIds: { Tpdb: "tpdb-episode-scene-uuid" },
      path: "C:\\media\\tv\\Studio Session\\S01E01.mkv",
    }),
  };
  await withFixture(avHandler({ entries: [episode] }), async (fx) => {
    const verdict = await resolvePlaybackAccess(
      avConfig(fx.origin, [LIB_A]),
      TOKEN,
      account([LIB_A]),
      { provider: "tpdb", kind: "scene", id: "tpdb-episode-scene-uuid" },
    );
    assert.equal(verdict.outcome, "available");
    assert.equal(avItemId(verdict), hexId(0x4001));
  });
});

test("resolvePlaybackAccess sweeps episodes only from granted libraries", async () => {
  // The flip that keeps ordinary TV episodes out of the pool: an episode
  // in a library this account is not granted reads missing, not denied —
  // the sweep never sees it. Movies keep the unscoped denied-not-missing
  // semantics.
  const episode: AvEntry = {
    lib: LIB_B,
    item: avItem({
      id: hexId(0x4002),
      name: "Other Library Episode",
      type: "Episode",
      providerIds: { Tpdb: "tpdb-ungranted-episode-uuid" },
      path: "D:\\media\\tv\\Other\\E01.mkv",
    }),
  };
  await withFixture(avHandler({ entries: [episode] }), async (fx) => {
    assert.deepEqual(
      await resolvePlaybackAccess(
        avConfig(fx.origin, [LIB_A]),
        TOKEN,
        account([LIB_A]),
        { provider: "tpdb", kind: "scene", id: "tpdb-ungranted-episode-uuid" },
      ),
      { outcome: "missing" },
    );
  });
});

test("resolvePlaybackAccess reports a capped sweep as unavailable, never missing", async () => {
  // A walk that fills its cap may not have seen the whole library; a
  // nothing-found verdict from it is a named degradation, not a statement
  // about the library.
  const wall: AvEntry[] = Array.from({ length: 12_005 }, (_, i) => ({
    lib: LIB_A,
    item: avItem({ id: hexId(0x5000 + i), name: `Filler Movie ${i}` }),
  }));
  await withFixture(avHandler({ entries: wall }), async (fx) => {
    const cfg = avConfig(fx.origin, [LIB_A]);
    const hints = {
      provider: "tpdb" as const,
      kind: "movie" as const,
      id: "tpdb-absent-uuid",
    };
    const verdict = await resolvePlaybackAccess(
      cfg,
      TOKEN,
      account([LIB_A]),
      hints,
    );
    assert.equal(verdict.outcome, "unavailable");
    if (verdict.outcome !== "unavailable") return assert.fail("unreachable");
    assert.ok(verdict.reason !== undefined);
    assert.match(verdict.reason, /12,000-item cap/);
    // A cached truncated verdict stands: the cap is static, a fresh walk
    // truncates identically — no forced second sweep. The movie walk fills
    // its 12,000-row cap in 200 full pages (the 5 rows past the cap stay
    // unfetched — that is the truncation); the granted-library episode walk
    // adds one empty page.
    const again = await resolvePlaybackAccess(
      cfg,
      TOKEN,
      account([LIB_A]),
      hints,
      { cachedSweep: true },
    );
    assert.equal(again.outcome, "unavailable");
    const itemReqs = fx.log.filter(
      (r) => r.method === "GET" && pathOf(r.url) === `/users/${ME_ID}/items`,
    );
    assert.equal(itemReqs.length, 201);
  });
});

test("resolvePlaybackAccess retries a truncated cached pool when the matched item 404s", async (t) => {
  // The stale-index case at the cap: Jellyfin replaces a matched item (an
  // upgraded file gets a new id), so the cached pool still holds the old id
  // whose Ancestors probe 404s into 'denied'. A truncated pool must not
  // blanket-skip the forced fresh retry — only its nothing-found verdict
  // stands; the retried walk finds the replacement and reads available.
  // The retry fires only for a sweep older than the 30 s forced-sweep
  // floor, so the clock is pinned and advanced past it.
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const entries: AvEntry[] = [
    {
      lib: LIB_A,
      item: avItem({
        id: hexId(0x6001),
        name: "Replaced Movie",
        providerIds: { Tpdb: "tpdb-replaced-uuid" },
        path: "C:\\media\\movies\\Replaced Movie\\Replaced Movie.mkv",
      }),
    },
    ...Array.from({ length: 12_001 }, (_, i) => ({
      lib: LIB_A,
      item: avItem({ id: hexId(0x6100 + i), name: `Filler Movie ${i}` }),
    })),
  ];
  await withFixture(avHandler({ entries }), async (fx) => {
    const cfg = avConfig(fx.origin, [LIB_A]);
    const hints = {
      provider: "tpdb" as const,
      kind: "movie" as const,
      id: "tpdb-replaced-uuid",
    };
    // First resolve walks a truncated pool (12,002 items, 12,000 fetched),
    // matches the old id, proves it live: available. 200 movie pages plus
    // one empty episode page.
    const first = await resolvePlaybackAccess(
      cfg,
      TOKEN,
      account([LIB_A]),
      hints,
    );
    assert.equal(first.outcome, "available");
    if (first.outcome !== "available") return assert.fail("unreachable");
    assert.equal(first.item.id, hexId(0x6001));
    assert.equal(
      fx.log.filter(
        (r) => r.method === "GET" && pathOf(r.url) === `/users/${ME_ID}/items`,
      ).length,
      201,
    );
    // The upgrade swaps the item id under the same provider id; the cached
    // pool still holds the old one, which now 404s on Ancestors.
    entries[0] = {
      lib: LIB_A,
      item: avItem({
        id: hexId(0x6002),
        name: "Replaced Movie",
        providerIds: { Tpdb: "tpdb-replaced-uuid" },
        path: "C:\\media\\movies\\Replaced Movie\\Replaced Movie.mkv",
      }),
    };
    now += 30_001;
    const again = await resolvePlaybackAccess(
      cfg,
      TOKEN,
      account([LIB_A]),
      hints,
      { cachedSweep: true },
    );
    // The stale pooled 'denied' took the forced fresh retry, and the retried
    // walk found the replacement: the verdict reflects the live library.
    assert.equal(again.outcome, "available");
    if (again.outcome !== "available") return assert.fail("unreachable");
    assert.equal(again.item.id, hexId(0x6002));
    assert.equal(
      fx.log.filter(
        (r) => r.method === "GET" && pathOf(r.url) === `/users/${ME_ID}/items`,
      ).length,
      402,
    );
  });
});

test("resolvePlaybackAccess reports outages as unavailable and propagates auth failures", async () => {
  await withFixture(
    avHandler({ entries: avEntries(), sweepStatus: 500 }),
    async (fx) => {
      const verdict = await resolvePlaybackAccess(
        avConfig(fx.origin, [LIB_A]),
        TOKEN,
        account([LIB_A]),
        { provider: "tpdb", kind: "movie", id: "tpdb-movie-uuid" },
      );
      assert.equal(verdict.outcome, "unavailable");
      if (verdict.outcome !== "unavailable") return assert.fail("unreachable");
      assert.ok(verdict.reason !== undefined && verdict.reason.length > 0);
    },
  );
  await withFixture(
    avHandler({ entries: avEntries(), meStatus: 401 }),
    async (fx) => {
      await assert.rejects(
        resolvePlaybackAccess(
          avConfig(fx.origin, [LIB_A]),
          TOKEN,
          account([LIB_A]),
          {
            provider: "tpdb",
            kind: "movie",
            id: "tpdb-movie-uuid",
          },
        ),
        appError(401, "upstream_auth"),
      );
    },
  );
});

test("resolvePlaybackAccess enforces grant scope before availability", async () => {
  await withFixture(avHandler({ entries: avEntries() }), async (fx) => {
    // Empty grants deny without contacting Jellyfin at all.
    assert.deepEqual(
      await resolvePlaybackAccess(avConfig(fx.origin, []), TOKEN, account([]), {
        provider: "tpdb",
        kind: "movie",
        id: "tpdb-outside-uuid",
      }),
      {
        outcome: "denied",
        reason: "No libraries are granted to this account.",
      },
    );
    assert.equal(fx.log.length, 0, "empty grants must not touch upstream");
    // Visible to the user's token but outside the account's grants:
    // denied, never missing.
    assert.deepEqual(
      await resolvePlaybackAccess(
        avConfig(fx.origin, [LIB_B]),
        TOKEN,
        account([LIB_B]),
        {
          provider: "tpdb",
          kind: "movie",
          id: "tpdb-outside-uuid",
        },
      ),
      {
        outcome: "denied",
        reason: "The matched item is outside this account's granted libraries.",
      },
    );
  });
});

// --- M2 delivery: Whisparr resolution, adoption, observation, gated adds ---
// Disjoint block owned by M2Delivery. Fixture-local helpers; every flow is
// GET-only except the explicitly POSTed add path, which is only ever pointed
// at the local stub.

import {
  buildMoviePayload,
  deliverToWhisparr,
  findWhisparrItem,
  findWhisparrItemByPath,
  MOVIE_LIST_BYTES,
  movieListBytes,
  observeWhisparrItem,
  resolveWhisparrItem,
} from "../src/server/whisparr.ts";
import { gzipSync } from "node:zlib";
import type { WhisparrDelivery } from "../src/lib/contracts.ts";

const MOVIE_UUID = dashed(hexId(0x2a1));
const SCENE_UUID = dashed(hexId(0x2b2));
const OTHER_UUID = dashed(hexId(0x2c3));

const DELIVERY: WhisparrDelivery = {
  enabled: true,
  rootFolderPath: "/data/xxx",
  qualityProfileId: 7,
  searchOnAdd: true,
};
function deliveryConfig(
  origin: string,
  delivery?: WhisparrDelivery,
): IntegrationConfig {
  return {
    ...whisparrConfig(origin),
    whisparr: {
      url: origin,
      apiKey: WH_KEY,
      // Absent delivery is the disabled state; gate variants pass a full but
      // invalid/disabled WhisparrDelivery.
      ...(delivery ? { delivery } : {}),
    },
  };
}
const movieRef = { provider: "tpdb", kind: "movie", id: MOVIE_UUID } as const;
const sceneRef = {
  provider: "stashdb",
  kind: "scene",
  id: SCENE_UUID,
} as const;

/** Stored TPDB movie resource, using exactly the fields observed live on
 * GET /api/v3/movie/{id} (rootFolderPath only appears on the unfiltered
 * list, so it is never required on a read). */
function storedMovie(overrides: Record<string, unknown> = {}) {
  return {
    id: 2,
    itemType: "movie",
    title: "Sample Movie",
    monitored: true,
    hasFile: false,
    movieFileId: 0,
    movieFile: null,
    sizeOnDisk: 0,
    status: "released",
    isAvailable: true,
    path: "/data/xxx/Sample Movie",
    foreignId: `tpdbId:${MOVIE_UUID}`,
    tmdbId: 0,
    tpdbId: MOVIE_UUID,
    statistics: { movieFileCount: 0, sizeOnDisk: 0, releaseGroups: [] },
    ...overrides,
  };
}

/** Stored StashDB scene resource: bare UUID ForeignId, no tpdbId key. */
function storedScene(overrides: Record<string, unknown> = {}) {
  return {
    id: 3,
    itemType: "scene",
    title: "Sample Scene",
    monitored: true,
    hasFile: false,
    movieFileId: 0,
    movieFile: null,
    sizeOnDisk: 0,
    status: "released",
    isAvailable: true,
    path: "/data/xxx/Sample Scene",
    foreignId: SCENE_UUID,
    tmdbId: 0,
    stashId: SCENE_UUID,
    statistics: { movieFileCount: 0, sizeOnDisk: 0, releaseGroups: [] },
    ...overrides,
  };
}

/** Lookup results carry no stored id and no path — they are never stored
 * items and must never be spread into an add body. */
function lookupMovie(overrides: Record<string, unknown> = {}) {
  return {
    itemType: "movie",
    title: "Sample Movie",
    foreignId: `tpdbId:${MOVIE_UUID}`,
    tmdbId: 0,
    tpdbId: MOVIE_UUID,
    ...overrides,
  };
}

function lookupScene(overrides: Record<string, unknown> = {}) {
  return {
    itemType: "scene",
    title: "Sample Scene",
    foreignId: SCENE_UUID,
    tmdbId: 0,
    stashId: SCENE_UUID,
    ...overrides,
  };
}

/** Test-side mirror of the documented Whisparr AddMovieService.GetMetadata
 * precedence: numeric ForeignId -> TmdbId>0 -> TpdbId -> ForeignId
 * "tpdbid:" prefix -> GetSceneInfo(ForeignId). Used to prove the constructed
 * payloads route to the intended metadata source. */
function metadataSource(payload: {
  foreignId: string;
  tmdbId: number;
  tpdbId?: string;
}): "tmdb-numeric" | "tmdb" | "tpdb" | "scene" {
  if (/^-?\d+$/.test(payload.foreignId)) return "tmdb-numeric";
  if (payload.tmdbId > 0) return "tmdb";
  if (payload.tpdbId) return "tpdb";
  if (/^tpdbid:/i.test(payload.foreignId)) return "tpdb";
  return "scene";
}

// --- full-list read bound ---

test("the full movie-list read carries its own bound above the shared JSON cap", async () => {
  const served =
    (pad: number, count: number): FixtureHandler =>
    (req, res) => {
      if (pathOf(req.url ?? "") === "/api/v3/movie") {
        return sendJson(
          res,
          200,
          Array.from({ length: count }, (_, i) =>
            storedMovie({
              id: i + 1,
              path: `/data/xxx/Pad Movie ${i + 1}`,
              pad: "x".repeat(pad),
            }),
          ),
        );
      }
      sendJson(res, 404, {});
    };
  // A >2 MiB list (the shared JSON_LIMIT) still resolves by path.
  await withFixture(served(2300, 1000), async (fx) => {
    assert.deepEqual(
      await findWhisparrItemByPath(deliveryConfig(fx.origin), [
        "/data/xxx/Pad Movie 7/file.mkv",
      ]),
      { provider: "tpdb", kind: "movie", id: MOVIE_UUID },
    );
  });
  // Above the movie-list bound the failure keeps its name.
  await withFixture(
    served(Math.ceil(MOVIE_LIST_BYTES / 12000) + 200, 12000),
    async (fx) => {
      await assert.rejects(
        findWhisparrItemByPath(deliveryConfig(fx.origin), [
          "/data/xxx/Pad Movie 7/file.mkv",
        ]),
        (err: unknown) =>
          err instanceof AppError &&
          err.message === "Whisparr returned an oversized response.",
      );
    },
  );
});

const LIMIT_ENV = "VELVARR_WHISPARR_LIBRARY_LIMIT_MIB";

/** Runs fn with the movie-list limit env set (undefined → unset), then
 * restores the previous value so later tests see the default. */
async function withListLimit(
  value: string | undefined,
  fn: () => Promise<void>,
): Promise<void> {
  const before = process.env[LIMIT_ENV];
  if (value === undefined) delete process.env[LIMIT_ENV];
  else process.env[LIMIT_ENV] = value;
  try {
    await fn();
  } finally {
    if (before === undefined) delete process.env[LIMIT_ENV];
    else process.env[LIMIT_ENV] = before;
  }
}

const isOversized = (err: unknown) =>
  err instanceof AppError &&
  err.message === "Whisparr returned an oversized response.";

/** count stored movies at /data/xxx/Pad Movie N, each padded by pad bytes. */
function paddedList(count: number, pad: number) {
  return Array.from({ length: count }, (_, i) =>
    storedMovie({
      id: i + 1,
      path: `/data/xxx/Pad Movie ${i + 1}`,
      pad: "x".repeat(pad),
    }),
  );
}

test("the movie-list limit env reads whole MiB in [2, 256] and defaults when unset", async () => {
  await withListLimit(undefined, async () => {
    assert.equal(movieListBytes(), MOVIE_LIST_BYTES);
  });
  await withListLimit(" ", async () => {
    assert.equal(movieListBytes(), MOVIE_LIST_BYTES);
  });
  await withListLimit("2", async () => {
    assert.equal(movieListBytes(), 2 * 1024 * 1024);
  });
  await withListLimit("256", async () => {
    assert.equal(movieListBytes(), 256 * 1024 * 1024);
  });
});

test("an invalid movie-list limit fails with a named error before any Whisparr request", async () => {
  for (const value of ["1", "257", "0", "-4", "2.5", "64MiB", "abc", "1e2"]) {
    await withFixture(
      (_req, res) => sendJson(res, 200, [storedMovie()]),
      async (fx) => {
        await withListLimit(value, async () => {
          await assert.rejects(
            findWhisparrItemByPath(deliveryConfig(fx.origin), [
              "/data/xxx/Sample Movie/file.mkv",
            ]),
            (err: unknown) =>
              err instanceof AppError && err.code === "bad_whisparr_config",
            value,
          );
        });
        assert.equal(fx.log.length, 0, value);
      },
    );
  }
});

test("the movie-list limit bounds the decoded body of a gzip response", async () => {
  // ~3 MiB of JSON compresses to a few KiB: only a decoded-size check
  // catches it under a 2 MiB limit.
  const body = gzipSync(JSON.stringify(paddedList(300, 10_000)));
  assert.ok(body.length < 1024 * 1024);
  await withFixture(
    (req, res) => {
      if (pathOf(req.url ?? "") !== "/api/v3/movie")
        return sendJson(res, 404, {});
      res.writeHead(200, {
        "content-type": "application/json",
        "content-encoding": "gzip",
        "content-length": String(body.length),
      });
      res.end(body);
    },
    async (fx) => {
      await withListLimit("2", async () => {
        await assert.rejects(
          findWhisparrItemByPath(deliveryConfig(fx.origin), [
            "/data/xxx/Pad Movie 7/file.mkv",
          ]),
          isOversized,
        );
      });
      // The same compressed body fits under a larger limit.
      await withListLimit("8", async () => {
        assert.deepEqual(
          await findWhisparrItemByPath(deliveryConfig(fx.origin), [
            "/data/xxx/Pad Movie 7/file.mkv",
          ]),
          movieRef,
        );
      });
    },
  );
});

test("a changed API key or movie-list limit refetches instead of reusing the cached list", async () => {
  await withFixture(
    (req, res) => {
      if (pathOf(req.url ?? "") === "/api/v3/movie")
        return sendJson(res, 200, [storedMovie()]);
      sendJson(res, 404, {});
    },
    async (fx) => {
      const paths = ["/data/xxx/Sample Movie/file.mkv"];
      const config = deliveryConfig(fx.origin);
      const rekeyed: IntegrationConfig = {
        ...config,
        whisparr: { ...config.whisparr!, apiKey: `${WH_KEY}-rotated` },
      };
      await withListLimit("16", async () => {
        assert.deepEqual(await findWhisparrItemByPath(config, paths), movieRef);
        assert.deepEqual(await findWhisparrItemByPath(config, paths), movieRef);
        assert.equal(fx.log.length, 1); // same key and limit: cache hit
        assert.deepEqual(
          await findWhisparrItemByPath(rekeyed, paths),
          movieRef,
        );
        assert.equal(fx.log.length, 2);
        assert.equal(fx.log[1]!.headers["x-api-key"], `${WH_KEY}-rotated`);
      });
      await withListLimit("24", async () => {
        assert.deepEqual(
          await findWhisparrItemByPath(rekeyed, paths),
          movieRef,
        );
        assert.equal(fx.log.length, 3);
      });
    },
  );
});

test("an oversized movie list is evicted, so the next read refetches and recovers", async () => {
  let oversized = true;
  await withFixture(
    (req, res) => {
      if (pathOf(req.url ?? "") !== "/api/v3/movie")
        return sendJson(res, 404, {});
      sendJson(
        res,
        200,
        oversized ? paddedList(300, 10_000) : paddedList(10, 0),
      );
    },
    async (fx) => {
      const paths = ["/data/xxx/Pad Movie 7/file.mkv"];
      await withListLimit("2", async () => {
        await assert.rejects(
          findWhisparrItemByPath(deliveryConfig(fx.origin), paths),
          isOversized,
        );
        // Same key and limit inside the TTL: the failure is not cached.
        oversized = false;
        assert.deepEqual(
          await findWhisparrItemByPath(deliveryConfig(fx.origin), paths),
          movieRef,
        );
      });
      assert.equal(fx.log.length, 2);
    },
  );
});

test("the compacted cached list still detects ambiguous paths", async () => {
  await withFixture(
    (req, res) => {
      if (pathOf(req.url ?? "") === "/api/v3/movie")
        return sendJson(res, 200, [
          storedMovie({ path: "/data/xxx/Shared" }),
          storedScene({ path: "/data/xxx/Shared" }),
        ]);
      sendJson(res, 404, {});
    },
    async (fx) => {
      const paths = ["/data/xxx/Shared/file.mkv"];
      for (let round = 0; round < 2; round++) {
        await assert.rejects(
          findWhisparrItemByPath(deliveryConfig(fx.origin), paths),
          (err: unknown) =>
            err instanceof AppError && err.code === "ambiguous_identity",
        );
      }
      // The second round ran against the compacted cache entry.
      assert.equal(fx.log.length, 1);
    },
  );
});

// --- resolution ---

test("resolveWhisparrItem verifies the movie identity from the typed tpdb lookup", async () => {
  await withFixture(
    (req, res) => {
      if (pathOf(req.url ?? "") === "/api/v3/movie/lookup/tpdb")
        return sendJson(res, 200, lookupMovie());
      sendJson(res, 404, {});
    },
    async (fx) => {
      assert.deepEqual(
        await resolveWhisparrItem(deliveryConfig(fx.origin), movieRef),
        {
          itemType: "movie",
          identity: MOVIE_UUID,
          title: "Sample Movie",
        },
      );
      assert.equal(fx.log.length, 1);
      assert.equal(fx.log[0]!.method, "GET");
      assert.equal(fx.log[0]!.headers["x-api-key"], WH_KEY);
      assert.equal(pathOf(fx.log[0]!.url), "/api/v3/movie/lookup/tpdb");
      assert.equal(queryOf(fx.log[0]!.url).get("tpdbId"), MOVIE_UUID);
    },
  );
});

test("resolveWhisparrItem matches the exact stash scene among lookup results", async () => {
  await withFixture(
    (req, res) => {
      if (pathOf(req.url ?? "") === "/api/v3/movie/lookup")
        return sendJson(res, 200, [
          lookupScene({
            foreignId: OTHER_UUID,
            stashId: OTHER_UUID,
            title: "x",
          }),
          lookupScene(),
        ]);
      sendJson(res, 404, {});
    },
    async (fx) => {
      assert.deepEqual(
        await resolveWhisparrItem(deliveryConfig(fx.origin), sceneRef),
        {
          itemType: "scene",
          identity: SCENE_UUID,
          title: "Sample Scene",
        },
      );
      assert.equal(queryOf(fx.log[0]!.url).get("term"), `stash:${SCENE_UUID}`);
    },
  );
});

test("resolveWhisparrItem treats identity and kind mismatches as hard errors", async () => {
  const wrongIdentity = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ) => {
    if (pathOf(req.url ?? "") === "/api/v3/movie/lookup/tpdb")
      return sendJson(res, 200, lookupMovie({ tpdbId: OTHER_UUID }));
    sendJson(res, 404, {});
  };
  const wrongKind = (req: http.IncomingMessage, res: http.ServerResponse) => {
    // A scene-shaped resource cannot satisfy a movie reference.
    if (pathOf(req.url ?? "") === "/api/v3/movie/lookup/tpdb")
      return sendJson(res, 200, lookupScene());
    sendJson(res, 404, {});
  };
  await withFixture(wrongIdentity, async (fx) => {
    await assert.rejects(
      resolveWhisparrItem(deliveryConfig(fx.origin, DELIVERY), movieRef),
      appError(502, "identity_mismatch"),
    );
  });
  await withFixture(wrongKind, async (fx) => {
    await assert.rejects(
      resolveWhisparrItem(deliveryConfig(fx.origin, DELIVERY), movieRef),
      appError(502, "identity_mismatch"),
    );
  });
});

test("resolveWhisparrItem surfaces import exclusion only when the API reveals it", async () => {
  await withFixture(
    (req, res) => {
      if (pathOf(req.url ?? "") === "/api/v3/movie/lookup/tpdb")
        return sendJson(res, 200, lookupMovie({ isExcluded: true }));
      sendJson(res, 404, {});
    },
    async (fx) => {
      const resolved = await resolveWhisparrItem(
        deliveryConfig(fx.origin, DELIVERY),
        movieRef,
      );
      assert.equal(resolved.importExcluded, true);
    },
  );
  await withFixture(
    (req, res) => {
      if (pathOf(req.url ?? "") === "/api/v3/movie/lookup/tpdb")
        return sendJson(res, 200, lookupMovie());
      sendJson(res, 404, {});
    },
    async (fx) => {
      const resolved = await resolveWhisparrItem(
        deliveryConfig(fx.origin, DELIVERY),
        movieRef,
      );
      assert.equal("importExcluded" in resolved, false);
    },
  );
});

// --- adoption reads ---

test("findWhisparrItem reads stored items by exact identity", async () => {
  await withFixture(
    (req, res) => {
      const p = pathOf(req.url ?? "");
      if (p === "/api/v3/movie") {
        const query = queryOf(req.url ?? "");
        if (query.get("tpdbId") === MOVIE_UUID)
          return sendJson(res, 200, [storedMovie()]);
        if (query.get("stashId") === SCENE_UUID)
          return sendJson(res, 200, [storedScene()]);
        return sendJson(res, 200, []);
      }
      sendJson(res, 404, {});
    },
    async (fx) => {
      const movie = await findWhisparrItem(
        deliveryConfig(fx.origin, DELIVERY),
        movieRef,
      );
      assert.equal(movie?.whisparrId, 2);
      assert.equal(movie?.itemType, "movie");
      assert.equal(movie?.identity, MOVIE_UUID);
      assert.equal(movie?.path, "/data/xxx/Sample Movie");
      const scene = await findWhisparrItem(
        deliveryConfig(fx.origin, DELIVERY),
        sceneRef,
      );
      assert.equal(scene?.whisparrId, 3);
      assert.equal(scene?.itemType, "scene");
      // 200 + [] is authoritative absence, never an error.
      const other = { ...movieRef, id: OTHER_UUID };
      assert.equal(
        await findWhisparrItem(deliveryConfig(fx.origin, DELIVERY), other),
        null,
      );
    },
  );
  // Conflicting duplicates are an upstream inconsistency, not a pick.
  await withFixture(
    (req, res) => {
      if (pathOf(req.url ?? "") === "/api/v3/movie")
        return sendJson(res, 200, [storedMovie(), storedMovie({ id: 9 })]);
      sendJson(res, 404, {});
    },
    async (fx) => {
      await assert.rejects(
        findWhisparrItem(deliveryConfig(fx.origin, DELIVERY), movieRef),
        appError(502, "identity_mismatch"),
      );
    },
  );
});

// --- observation mapping ---

test("observeWhisparrItem maps monitoring, downloading, and imported from real fields", async () => {
  // Eros QueueResource: size/sizeleft are C# decimals that may arrive as
  // JSON numbers or numeric strings; timeleft is a verbatim duration string.
  const queueRecord = (overrides: Record<string, unknown> = {}) => ({
    movieId: 2,
    movie: { id: 2, title: "Sample Movie" },
    size: 4000000000,
    sizeleft: 1000000000,
    timeleft: "00:12:34",
    estimatedCompletionTime: "2026-09-18T12:34:56Z",
    status: "downloading",
    trackedDownloadState: "downloading",
    trackedDownloadStatus: "ok",
    errorMessage: null,
    ...overrides,
  });
  // Every progress case and the queue page that serves it, in call order.
  const progressCases: Array<
    [
      Record<string, unknown>,
      { percent: number | null; timeleft: string | null },
    ]
  > = [
    // C# decimals may serialize as numeric strings — same parse.
    [
      { size: "4000000000", sizeleft: "1000000000" },
      { percent: 75, timeleft: "00:12:34" },
    ],
    // No usable size means percent null, never a fabricated 0%.
    [
      { size: 0, sizeleft: 0 },
      { percent: null, timeleft: "00:12:34" },
    ],
    [
      { size: undefined, sizeleft: 0 },
      { percent: null, timeleft: "00:12:34" },
    ],
    // A finished download (sizeleft 0) is 100%.
    [
      { sizeleft: 0, timeleft: "00:00:00" },
      { percent: 100, timeleft: "00:00:00" },
    ],
    // Missing or empty timeleft is null; the item still downloads.
    [{ timeleft: "" }, { percent: 75, timeleft: null }],
    [{ timeleft: undefined }, { percent: 75, timeleft: null }],
    // Verbatim shape captured from the homelab (Whisparr 3.6.0.1660 `eros`,
    // 2026-09-18): no nested `movie`, numeric size/sizeleft, "hh:mm:ss".
    [
      {
        movie: undefined,
        size: 1892418550,
        sizeleft: 1441858550,
        timeleft: "00:17:38",
        estimatedCompletionTime: "2026-09-18T23:40:24Z",
        downloadClient: "qBittorrent",
        protocol: "torrent",
      },
      { percent: 24, timeleft: "00:17:38" },
    ],
  ];
  const queueFixture = { reads: 0 };
  // Read 1: empty queue (monitoring). Read 2: full record (downloading).
  // Reads 3+: one record per progress case.
  const queuePages: unknown[][] = [
    [],
    [queueRecord()],
    ...progressCases.map(([overrides]) => [queueRecord(overrides)]),
  ];
  await withFixture(
    (req, res) => {
      const p = pathOf(req.url ?? "");
      if (p === "/api/v3/movie") {
        if (queryOf(req.url ?? "").get("tpdbId") === MOVIE_UUID)
          return sendJson(res, 200, [storedMovie()]);
        return sendJson(res, 200, []);
      }
      if (p === "/api/v3/queue") {
        queueFixture.reads += 1;
        const records = queuePages[queueFixture.reads - 1] ?? [];
        return sendJson(res, 200, {
          page: 1,
          pageSize: 200,
          totalRecords: records.length,
          records,
        });
      }
      sendJson(res, 404, {});
    },
    async (fx) => {
      // Monitoring with no release is not failure.
      const idle = await observeWhisparrItem(
        deliveryConfig(fx.origin, DELIVERY),
        movieRef,
      );
      assert.deepEqual(
        {
          state: idle.found ? idle.state : null,
          monitored: idle.found ? idle.item.monitored : null,
        },
        { state: "monitoring", monitored: true },
      );
      // Progress only exists while downloading.
      assert.equal(idle.found ? (idle.progress ?? null) : null, null);
      // Queue presence (by movieId or nested movie.id) means downloading.
      const busy = await observeWhisparrItem(
        deliveryConfig(fx.origin, DELIVERY),
        movieRef,
      );
      assert.equal(busy.found && busy.state, "downloading");
      // (4000000000 - 1000000000) / 4000000000 = 75; timeleft is verbatim.
      assert.deepEqual(busy.found ? busy.progress : null, {
        percent: 75,
        timeleft: "00:12:34",
      });
      for (const [overrides, progress] of progressCases) {
        const obs = await observeWhisparrItem(
          deliveryConfig(fx.origin, DELIVERY),
          movieRef,
        );
        assert.equal(obs.found && obs.state, "downloading");
        assert.deepEqual(
          obs.found ? obs.progress : null,
          progress,
          JSON.stringify(overrides),
        );
      }
      // Unknown identity is simply not found.
      const missing = await observeWhisparrItem(
        deliveryConfig(fx.origin, DELIVERY),
        {
          ...movieRef,
          id: OTHER_UUID,
        },
      );
      assert.deepEqual(missing, { found: false });
    },
  );
  // A file on disk means imported — the queue is not even consulted.
  await withFixture(
    (req, res) => {
      if (pathOf(req.url ?? "") === "/api/v3/movie")
        return sendJson(res, 200, [
          storedMovie({ hasFile: true, movieFileId: 7 }),
        ]);
      sendJson(res, 404, {});
    },
    async (fx) => {
      const imported = await observeWhisparrItem(
        deliveryConfig(fx.origin, DELIVERY),
        movieRef,
      );
      assert.equal(imported.found && imported.state, "imported");
      assert.equal(imported.found ? (imported.progress ?? null) : null, null);
      assert.equal(
        fx.log.some((r) => r.url.includes("/queue")),
        false,
      );
    },
  );
  // An unreadable queue is a named failed check, never a clean monitoring
  // state and never a fabricated absence (VELV-379).
  await withFixture(
    (req, res) => {
      const p = pathOf(req.url ?? "");
      if (p === "/api/v3/movie") return sendJson(res, 200, [storedMovie()]);
      if (p === "/api/v3/queue") return sendJson(res, 500, {});
      sendJson(res, 404, {});
    },
    async (fx) => {
      await assert.rejects(
        observeWhisparrItem(deliveryConfig(fx.origin, DELIVERY), movieRef),
        appError(502, "queue_read_failed"),
      );
    },
  );
  // A 200 without a records array is also a failed read, not an empty queue.
  await withFixture(
    (req, res) => {
      const p = pathOf(req.url ?? "");
      if (p === "/api/v3/movie") return sendJson(res, 200, [storedMovie()]);
      if (p === "/api/v3/queue") return sendJson(res, 200, {});
      sendJson(res, 404, {});
    },
    async (fx) => {
      await assert.rejects(
        observeWhisparrItem(deliveryConfig(fx.origin, DELIVERY), movieRef),
        appError(502, "queue_read_failed"),
      );
    },
  );
});

// --- delivery gating and add path ---

test("delivery requires an enabled and complete delivery config and makes no calls otherwise", async () => {
  const variants: Record<string, WhisparrDelivery | undefined> = {
    absent: undefined,
    disabled: { ...DELIVERY, enabled: false },
    badRoot: { ...DELIVERY, rootFolderPath: " /data/xxx" },
    badProfile: { ...DELIVERY, qualityProfileId: 0 },
  };
  for (const [name, delivery] of Object.entries(variants)) {
    await withFixture(
      () => {
        throw new Error("no upstream call may happen for a gated delivery");
      },
      async (fx) => {
        await assert.rejects(
          deliverToWhisparr(deliveryConfig(fx.origin, delivery), movieRef),
          appError(409, "delivery_disabled"),
        );
        assert.equal(fx.log.length, 0, `${name} must block before any request`);
      },
    );
  }
});

test("deliverToWhisparr adopts an existing exact identity without adding", async () => {
  await withFixture(
    (req, res) => {
      if (pathOf(req.url ?? "") === "/api/v3/movie")
        return sendJson(res, 200, [storedMovie()]);
      sendJson(res, 404, {});
    },
    async (fx) => {
      const result = await deliverToWhisparr(
        deliveryConfig(fx.origin, DELIVERY),
        movieRef,
      );
      assert.equal(result.outcome, "adopted");
      assert.ok(
        fx.log.every((r) => r.method === "GET"),
        "adoption never POSTs",
      );
      assert.equal(fx.log.length, 1);
    },
  );
});

test("deliverToWhisparr sends an exact server-owned payload and accepts the stored echo", async () => {
  const posted: string[] = [];
  const handler = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    body: string,
  ) => {
    const p = pathOf(req.url ?? "");
    if (req.method === "POST" && p === "/api/v3/movie") {
      posted.push(body);
      return sendJson(res, 201, storedMovie());
    }
    if (p === "/api/v3/movie") return sendJson(res, 200, []);
    if (p === "/api/v3/movie/lookup/tpdb")
      return sendJson(res, 200, lookupMovie());
    sendJson(res, 404, {});
  };
  await withFixture(handler, async (fx) => {
    const result = await deliverToWhisparr(
      deliveryConfig(fx.origin, DELIVERY),
      movieRef,
    );
    assert.equal(result.outcome, "accepted");
    assert.equal(result.outcome === "accepted" && result.item.whisparrId, 2);
    assert.equal(posted.length, 1);
    assert.deepEqual(JSON.parse(posted[0]!), {
      title: "Sample Movie",
      foreignId: `tpdbId:${MOVIE_UUID}`,
      tmdbId: 0,
      tpdbId: MOVIE_UUID,
      rootFolderPath: "/data/xxx",
      qualityProfileId: 7,
      monitored: true,
      addOptions: { searchForMovie: true, addMethod: "Manual" },
    });
    assert.deepEqual(
      fx.log.map((r) => `${r.method} ${pathOf(r.url)}`),
      [
        "GET /api/v3/movie",
        "GET /api/v3/movie/lookup/tpdb",
        "POST /api/v3/movie",
      ],
    );
  });
});

test("scene payloads carry a bare UUID ForeignId with no tpdbId and route to scene lookup", async () => {
  const posted: string[] = [];
  await withFixture(
    (req: http.IncomingMessage, res: http.ServerResponse, body: string) => {
      const p = pathOf(req.url ?? "");
      if (req.method === "POST" && p === "/api/v3/movie") {
        posted.push(body);
        return sendJson(res, 201, storedScene());
      }
      if (p === "/api/v3/movie") return sendJson(res, 200, []);
      if (p === "/api/v3/movie/lookup")
        return sendJson(res, 200, [lookupScene()]);
      sendJson(res, 404, {});
    },
    async (fx) => {
      const result = await deliverToWhisparr(
        deliveryConfig(fx.origin, { ...DELIVERY, searchOnAdd: false }),
        sceneRef,
      );
      assert.equal(result.outcome, "accepted");
      assert.deepEqual(JSON.parse(posted[0]!), {
        title: "Sample Scene",
        foreignId: SCENE_UUID,
        tmdbId: 0,
        rootFolderPath: "/data/xxx",
        qualityProfileId: 7,
        monitored: true,
        addOptions: { searchForMovie: false, addMethod: "Manual" },
      });
      assert.equal(queryOf(fx.log[1]!.url).get("term"), `stash:${SCENE_UUID}`);
    },
  );
});

test("payload routing holds under the documented precedence, not by accident", () => {
  // Precedence order: numeric ForeignId, then TmdbId>0, then TpdbId, then
  // the tpdbid: prefix, then scene lookup.
  assert.equal(
    metadataSource({ foreignId: "12345", tmdbId: 5, tpdbId: MOVIE_UUID }),
    "tmdb-numeric",
  );
  assert.equal(
    metadataSource({
      foreignId: `tpdbId:${MOVIE_UUID}`,
      tmdbId: 9,
      tpdbId: MOVIE_UUID,
    }),
    "tmdb",
  );
  assert.equal(
    metadataSource({
      foreignId: `tpdbId:${MOVIE_UUID}`,
      tmdbId: 0,
      tpdbId: MOVIE_UUID,
    }),
    "tpdb",
  );
  assert.equal(
    metadataSource({ foreignId: `tpdbId:${MOVIE_UUID}`, tmdbId: 0 }),
    "tpdb",
  );
  assert.equal(metadataSource({ foreignId: SCENE_UUID, tmdbId: 0 }), "scene");
  // The builder emits exactly one routing source per kind.
  assert.equal(
    metadataSource(buildMoviePayload(movieRef, "Sample Movie", DELIVERY)),
    "tpdb",
  );
  assert.equal(
    metadataSource(buildMoviePayload(sceneRef, "Sample Scene", DELIVERY)),
    "scene",
  );
});

test("deliverToWhisparr explains a revealed import exclusion instead of adding", async () => {
  await withFixture(
    (req, res) => {
      const p = pathOf(req.url ?? "");
      if (p === "/api/v3/movie") return sendJson(res, 200, []);
      if (p === "/api/v3/movie/lookup/tpdb")
        return sendJson(res, 200, lookupMovie({ isExcluded: true }));
      sendJson(res, 404, {});
    },
    async (fx) => {
      const result = await deliverToWhisparr(
        deliveryConfig(fx.origin, DELIVERY),
        movieRef,
      );
      assert.equal(result.outcome, "failed");
      assert.ok(
        result.outcome === "failed" &&
          result.reason.includes("import-excluded"),
      );
      assert.equal(
        fx.log.some((r) => r.method === "POST"),
        false,
      );
    },
  );
});

test("rejected adds fail without already-exists guessing; uncertain adds re-resolve first", async () => {
  // Proven 400: absence after re-read fails; nothing is guessed.
  const rejected = (req: http.IncomingMessage, res: http.ServerResponse) => {
    const p = pathOf(req.url ?? "");
    if (req.method === "POST" && p === "/api/v3/movie")
      return sendJson(res, 400, {});
    if (p === "/api/v3/movie") return sendJson(res, 200, []);
    if (p === "/api/v3/movie/lookup/tpdb")
      return sendJson(res, 200, lookupMovie());
    sendJson(res, 404, {});
  };
  await withFixture(rejected, async (fx) => {
    const result = await deliverToWhisparr(
      deliveryConfig(fx.origin, DELIVERY),
      movieRef,
    );
    assert.equal(result.outcome, "failed");
    assert.ok(
      fx.log.filter((r) => r.method === "GET" && r.url.includes("tpdbId="))
        .length >= 2,
      "the identity is re-read before deciding",
    );
  });
  // Timeout-class 500 whose identity re-read finds the item: accepted.
  const recovered = (req: http.IncomingMessage, res: http.ServerResponse) => {
    const p = pathOf(req.url ?? "");
    if (req.method === "POST" && p === "/api/v3/movie")
      return sendJson(res, 500, {});
    if (p === "/api/v3/movie") {
      // First adoption read: absent. Re-read after the failed submission:
      // present.
      recovered.reads += 1;
      return sendJson(res, 200, recovered.reads > 1 ? [storedMovie()] : []);
    }
    if (p === "/api/v3/movie/lookup/tpdb")
      return sendJson(res, 200, lookupMovie());
    sendJson(res, 404, {});
  };
  recovered.reads = 0;
  await withFixture(recovered, async (fx) => {
    const result = await deliverToWhisparr(
      deliveryConfig(fx.origin, DELIVERY),
      movieRef,
    );
    assert.equal(result.outcome, "accepted");
  });
  // 500 whose re-read proves absence: failed.
  const absent = (req: http.IncomingMessage, res: http.ServerResponse) => {
    const p = pathOf(req.url ?? "");
    if (req.method === "POST" && p === "/api/v3/movie")
      return sendJson(res, 500, {});
    if (p === "/api/v3/movie") return sendJson(res, 200, []);
    if (p === "/api/v3/movie/lookup/tpdb")
      return sendJson(res, 200, lookupMovie());
    sendJson(res, 404, {});
  };
  await withFixture(absent, async (fx) => {
    const result = await deliverToWhisparr(
      deliveryConfig(fx.origin, DELIVERY),
      movieRef,
    );
    assert.equal(result.outcome, "failed");
  });
  // 500 whose re-read stays broken: uncertain, never fabricated.
  const opaque = (req: http.IncomingMessage, res: http.ServerResponse) => {
    const p = pathOf(req.url ?? "");
    if (req.method === "POST" && p === "/api/v3/movie")
      return sendJson(res, 500, {});
    if (p === "/api/v3/movie") {
      // First adoption read succeeds; the re-read after the failed
      // submission stays broken, so the outcome stays unknown.
      opaque.reads += 1;
      if (opaque.reads === 1) return sendJson(res, 200, []);
    }
    if (p === "/api/v3/movie/lookup/tpdb")
      return sendJson(res, 200, lookupMovie());
    sendJson(res, 500, {});
  };
  opaque.reads = 0;
  await withFixture(opaque, async (fx) => {
    const result = await deliverToWhisparr(
      deliveryConfig(fx.origin, DELIVERY),
      movieRef,
    );
    assert.equal(result.outcome, "uncertain");
  });
});

// --- M3 Discover: per-user recently added in Jellyfin ---
// Disjoint block owned by M3Jellyfin. Same local 127.0.0.1 fixtures as the
// list path; the fixture hands back items in server DateCreated-descending
// order, exactly what the lab Jellyfin 12.0.0 returns for
// sortBy=DateCreated&sortOrder=Descending with parentId-only scoping
// (verified live: filters correctly when ids is absent, DateCreated present
// when requested in fields).

function datedItem(
  n: number,
  name: string,
  dateCreated: string,
): Record<string, unknown> {
  return { ...movieItem(n, name), DateCreated: dateCreated };
}

test("listRecentlyAddedItems orders by the server's recently-added ordering", async () => {
  // Server order (DateCreated desc) is Zulu > Mike > Alpha; SortName would
  // put Alpha first, so name order proves the requested ordering won.
  const items = [
    datedItem(0x331, "Zulu", "2026-09-03T10:00:00.000Z"),
    datedItem(0x332, "Mike", "2026-09-02T10:00:00.000Z"),
    datedItem(0x333, "Alpha", "2026-09-01T10:00:00.000Z"),
  ];
  await withFixture(itemsByParentHandler({ [LIB_A]: items }), async (fx) => {
    const result = await listRecentlyAddedItems(
      jellyfinConfig(fx.origin, [LIB_A]),
      TOKEN,
      account([LIB_A]),
      2,
    );
    assert.deepEqual(
      result.map((item) => item.name),
      ["Zulu", "Mike"],
    );
    const itemsCalls = fx.log.filter(
      (r) => r.method === "GET" && pathOf(r.url) === `/users/${ME_ID}/items`,
    );
    assert.equal(itemsCalls.length, 1);
    const query = queryOf(itemsCalls[0]?.url ?? "");
    assert.equal(query.get("sortBy"), "DateCreated");
    assert.equal(query.get("sortOrder"), "Descending");
    assert.equal(query.get("parentId"), LIB_A);
    assert.equal(query.get("limit"), "2");
    assert.equal(query.get("recursive"), "true");
    assert.equal(query.get("ids"), null);
  });
});

test("listRecentlyAddedItems includes Episode items — scenes filed under a TV library", async () => {
  const items = [
    datedItem(0x371, "Feature", "2026-09-03T10:00:00.000Z"),
    {
      Id: dashed(hexId(0x372)),
      Name: "Studio Scene",
      SortName: "studio scene",
      Type: "Episode",
      LocationType: "FileSystem",
      DateCreated: "2026-09-02T10:00:00.000Z",
    },
  ];
  await withFixture(itemsByParentHandler({ [LIB_A]: items }), async (fx) => {
    const result = await listRecentlyAddedItems(
      jellyfinConfig(fx.origin, [LIB_A]),
      TOKEN,
      account([LIB_A]),
      5,
    );
    assert.deepEqual(
      result.map((item) => [item.name, item.kind]),
      [
        ["Feature", "movie"],
        ["Studio Scene", "episode"],
      ],
    );
    const itemsCalls = fx.log.filter(
      (r) => r.method === "GET" && pathOf(r.url) === `/users/${ME_ID}/items`,
    );
    assert.equal(itemsCalls.length, 1);
    assert.equal(
      queryOf(itemsCalls[0]?.url ?? "").get("includeItemTypes"),
      "Movie,Video,MusicVideo,Episode",
    );
  });
});

test("listRecentlyAddedItems labels Whisparr-managed scenes as scene", async () => {
  // Whisparr files scenes Radarr-style, so Jellyfin types them "Movie".
  // Path correspondence — never name matching — upgrades only the item whose
  // file path sits inside a Whisparr scene's folder.
  const items = [
    {
      ...datedItem(0x381, "Library Scene", "2026-09-03T10:00:00.000Z"),
      MediaSources: [{ Path: "/media/scenes/alpha/scene.mkv" }],
    },
    {
      ...datedItem(0x382, "Whisparr Feature", "2026-09-02T10:00:00.000Z"),
      MediaSources: [{ Path: "/media/movies/beta/feature.mkv" }],
    },
    datedItem(0x383, "Untracked", "2026-09-01T10:00:00.000Z"),
  ];
  const whisparrItems = [
    {
      id: 1,
      title: "Alpha",
      path: "/media/scenes/alpha",
      stashId: dashed(hexId(0x5a1)),
    },
    { id: 2, title: "Beta", path: "/media/movies/beta", tpdbId: 12345 },
  ];
  const handler: FixtureHandler = (req, res, body) => {
    if (pathOf(req.url ?? "") === "/api/v3/movie")
      return sendJson(res, 200, whisparrItems);
    itemsByParentHandler({ [LIB_A]: items })(req, res, body);
  };
  await withFixture(handler, async (fx) => {
    const result = await listRecentlyAddedItems(
      {
        ...jellyfinConfig(fx.origin, [LIB_A]),
        whisparr: { url: fx.origin, apiKey: WH_KEY },
      },
      TOKEN,
      account([LIB_A]),
      5,
    );
    assert.deepEqual(
      result.map((item) => [item.name, item.kind]),
      [
        ["Library Scene", "scene"],
        ["Whisparr Feature", "movie"],
        ["Untracked", "movie"],
      ],
    );
    const sweeps = fx.log.filter(
      (r) => r.method === "GET" && pathOf(r.url) === "/api/v3/movie",
    );
    assert.equal(sweeps.length, 1);
  });
});

test("ambiguous Whisparr paths keep the honest library kind", async () => {
  const items = [
    {
      ...datedItem(0x384, "Contested", "2026-09-03T10:00:00.000Z"),
      MediaSources: [{ Path: "/media/scenes/alpha/scene.mkv" }],
    },
  ];
  const whisparrItems = [
    {
      id: 1,
      title: "Alpha",
      path: "/media/scenes/alpha",
      stashId: dashed(hexId(0x5a2)),
    },
    {
      id: 2,
      title: "Alpha File Dup",
      path: "/media/scenes/alpha/scene.mkv",
      stashId: dashed(hexId(0x5a3)),
    },
  ];
  const handler: FixtureHandler = (req, res, body) => {
    if (pathOf(req.url ?? "") === "/api/v3/movie")
      return sendJson(res, 200, whisparrItems);
    itemsByParentHandler({ [LIB_A]: items })(req, res, body);
  };
  await withFixture(handler, async (fx) => {
    const result = await listRecentlyAddedItems(
      {
        ...jellyfinConfig(fx.origin, [LIB_A]),
        whisparr: { url: fx.origin, apiKey: WH_KEY },
      },
      TOKEN,
      account([LIB_A]),
      5,
    );
    assert.deepEqual(
      result.map((item) => [item.name, item.kind]),
      [["Contested", "movie"]],
    );
  });
});

test("a Whisparr outage degrades to library kinds, never sinks the shelf", async () => {
  const items = [
    {
      ...datedItem(0x385, "Offline Scene", "2026-09-03T10:00:00.000Z"),
      MediaSources: [{ Path: "/media/scenes/alpha/scene.mkv" }],
    },
  ];
  const handler: FixtureHandler = (req, res, body) => {
    if (pathOf(req.url ?? "") === "/api/v3/movie")
      return sendJson(res, 500, { error: "down" });
    itemsByParentHandler({ [LIB_A]: items })(req, res, body);
  };
  await withFixture(handler, async (fx) => {
    const result = await listRecentlyAddedItems(
      {
        ...jellyfinConfig(fx.origin, [LIB_A]),
        whisparr: { url: fx.origin, apiKey: WH_KEY },
      },
      TOKEN,
      account([LIB_A]),
      5,
    );
    assert.deepEqual(
      result.map((item) => [item.name, item.kind]),
      [["Offline Scene", "movie"]],
    );
  });
});

test("two list calls inside the TTL share one /api/v3/movie fetch", async () => {
  // The per-URL enrichment cache turns the second list call's sweep into a
  // cache hit; the labels stay true on both calls.
  const items = [
    {
      ...datedItem(0x387, "Shared Sweep Scene", "2026-09-03T10:00:00.000Z"),
      MediaSources: [{ Path: "/media/scenes/alpha/scene.mkv" }],
    },
  ];
  const whisparrItems = [
    {
      id: 1,
      title: "Alpha",
      path: "/media/scenes/alpha",
      stashId: dashed(hexId(0x5a6)),
    },
  ];
  const handler: FixtureHandler = (req, res, body) => {
    if (pathOf(req.url ?? "") === "/api/v3/movie")
      return sendJson(res, 200, whisparrItems);
    itemsByParentHandler({ [LIB_A]: items })(req, res, body);
  };
  await withFixture(handler, async (fx) => {
    const config = {
      ...jellyfinConfig(fx.origin, [LIB_A]),
      whisparr: { url: fx.origin, apiKey: WH_KEY },
    };
    assert.deepEqual(
      (await listRecentlyAddedItems(config, TOKEN, account([LIB_A]), 5)).map(
        (item) => [item.name, item.kind],
      ),
      [["Shared Sweep Scene", "scene"]],
    );
    assert.deepEqual(
      (await listRecentlyAddedItems(config, TOKEN, account([LIB_A]), 5)).map(
        (item) => [item.name, item.kind],
      ),
      [["Shared Sweep Scene", "scene"]],
    );
    const sweeps = fx.log.filter(
      (r) => r.method === "GET" && pathOf(r.url) === "/api/v3/movie",
    );
    assert.equal(sweeps.length, 1);
  });
});

test("a slow /api/v3/movie returns the shelf inside the enrichment ceiling", async () => {
  const items = [
    {
      ...datedItem(0x388, "Slow Sweep Scene", "2026-09-03T10:00:00.000Z"),
      MediaSources: [{ Path: "/media/scenes/alpha/scene.mkv" }],
    },
  ];
  const whisparrItems = [
    {
      id: 1,
      title: "Alpha",
      path: "/media/scenes/alpha",
      stashId: dashed(hexId(0x5a7)),
    },
  ];
  const handler: FixtureHandler = (req, res, body) => {
    if (pathOf(req.url ?? "") === "/api/v3/movie") {
      // Real-clock delay by design: the behavior under test is the ceiling
      // racing a live upstream answer, so both sides must share the platform
      // clock — fake timers would freeze the production ceiling while its
      // fetch runs on real I/O. Bounded at 4 s and guarded: the fixture may
      // be torn down before the write.
      setTimeout(() => {
        if (!res.writableEnded && !res.socket?.destroyed)
          sendJson(res, 200, whisparrItems);
      }, 4_000);
      return;
    }
    itemsByParentHandler({ [LIB_A]: items })(req, res, body);
  };
  await withFixture(handler, async (fx) => {
    const start = Date.now();
    const result = await listRecentlyAddedItems(
      {
        ...jellyfinConfig(fx.origin, [LIB_A]),
        whisparr: { url: fx.origin, apiKey: WH_KEY },
      },
      TOKEN,
      account([LIB_A]),
      5,
    );
    const elapsed = Date.now() - start;
    assert.deepEqual(
      result.map((item) => [item.name, item.kind]),
      // Degraded: the honest library kind, not a scene label from a sweep
      // that had not landed inside the ceiling.
      [["Slow Sweep Scene", "movie"]],
    );
    // Bounded by the enrichment ceiling, not the 15 s request timeout the
    // delayed handler would otherwise hold the sweep to.
    assert.ok(elapsed < 6_000, `list took ${elapsed} ms`);
  });
});

test("unconfigured Whisparr upgrades nothing and calls nothing", async () => {
  const items = [
    {
      ...datedItem(0x386, "Plain", "2026-09-03T10:00:00.000Z"),
      MediaSources: [{ Path: "/media/scenes/alpha/scene.mkv" }],
    },
  ];
  await withFixture(itemsByParentHandler({ [LIB_A]: items }), async (fx) => {
    const result = await listRecentlyAddedItems(
      jellyfinConfig(fx.origin, [LIB_A]),
      TOKEN,
      account([LIB_A]),
      5,
    );
    assert.deepEqual(
      result.map((item) => item.kind),
      ["movie"],
    );
    assert.equal(
      fx.log.filter((r) => pathOf(r.url) === "/api/v3/movie").length,
      0,
    );
  });
});

test("listLibraryItems labels Whisparr-managed scenes as scene and carries their catalog identity", async () => {
  const items = [
    {
      ...datedItem(0x387, "Grid Scene", "2026-09-03T10:00:00.000Z"),
      MediaSources: [{ Path: "/media/scenes/alpha/scene.mkv" }],
    },
  ];
  const whisparrItems = [
    {
      id: 1,
      title: "Alpha",
      path: "/media/scenes/alpha",
      stashId: dashed(hexId(0x5a4)),
    },
  ];
  const handler: FixtureHandler = (req, res, body) => {
    if (pathOf(req.url ?? "") === "/api/v3/movie")
      return sendJson(res, 200, whisparrItems);
    itemsByParentHandler({ [LIB_A]: items })(req, res, body);
  };
  await withFixture(handler, async (fx) => {
    const page = await listLibraryItems(
      {
        ...jellyfinConfig(fx.origin, [LIB_A]),
        whisparr: { url: fx.origin, apiKey: WH_KEY },
      },
      TOKEN,
      account([LIB_A]),
      { start: 0, limit: 24, search: "", libraryId: LIB_A },
    );
    assert.deepEqual(
      page.items.map((item) => [item.name, item.kind]),
      [["Grid Scene", "scene"]],
    );
    // The tile reads its catalog facts through this reference; it is the
    // record Whisparr files at the path, never a name match.
    assert.deepEqual(page.items[0]!.catalog, {
      provider: "stashdb",
      kind: "scene",
      id: dashed(hexId(0x5a4)),
    });
  });
});

test("listRecentlyAddedItems restricts results to granted libraries", async () => {
  const byParent: Record<string, unknown[]> = {
    [LIB_A]: [datedItem(0x341, "Old A", "2026-09-01T10:00:00.000Z")],
    [LIB_B]: [
      datedItem(0x342, "New B", "2026-09-03T10:00:00.000Z"),
      datedItem(0x343, "Mid B", "2026-09-02T10:00:00.000Z"),
    ],
    [LIB_C]: [datedItem(0x344, "Never C", "2026-09-04T10:00:00.000Z")],
  };
  await withFixture(itemsByParentHandler(byParent), async (fx) => {
    // Configured A/B/C, granted A/B: C items exist upstream but must never
    // be queried, and A+B merge into one DateCreated-descending order.
    const result = await listRecentlyAddedItems(
      jellyfinConfig(fx.origin, [LIB_A, LIB_B, LIB_C]),
      TOKEN,
      account([LIB_A, LIB_B]),
      5,
    );
    assert.deepEqual(
      result.map((item) => item.name),
      ["New B", "Mid B", "Old A"],
    );
    const queriedParents = fx.log
      .filter((r) => pathOf(r.url) === `/users/${ME_ID}/items`)
      .map((r) => queryOf(r.url).get("parentId"))
      .sort();
    assert.deepEqual(queriedParents, [LIB_A, LIB_B]);
  });
});

test("recently-added shelf with empty grants makes zero upstream calls", async () => {
  await withFixture(
    (_req, res) => sendJson(res, 200, {}),
    async (fx) => {
      const result = await listRecentlyAddedItems(
        jellyfinConfig(fx.origin, [LIB_A]),
        TOKEN,
        account([]),
        10,
      );
      assert.deepEqual(result, []);
      assert.equal(fx.log.length, 0);
    },
  );
});

test("recently-added shelf reports an upstream outage as an error, not an empty shelf", async () => {
  await withFixture(
    (req, res) => {
      if (pathOf(req.url ?? "") === "/users/me") return sendJson(res, 200, ME);
      sendJson(res, 500, {});
    },
    async (fx) => {
      await assert.rejects(
        listRecentlyAddedItems(
          jellyfinConfig(fx.origin, [LIB_A]),
          TOKEN,
          account([LIB_A]),
          10,
        ),
        appError(502, "upstream_unavailable"),
      );
    },
  );
});

test("recently-added items carry playability and watch links matching the list path", async () => {
  const playable = {
    ...movieItem(0x351, "Feature"),
    DateCreated: "2026-09-02T10:00:00.000Z",
    ProductionYear: 2024,
    Overview: "A lab feature.",
    RunTimeTicks: 6000000000,
    ImageTags: { Primary: "primary" },
    MediaSources: [{ Id: "ms1", SupportsDirectPlay: true }],
  };
  const inert = {
    ...movieItem(0x352, "Placeholder"),
    DateCreated: "2026-09-03T10:00:00.000Z",
    LocationType: "Virtual",
  };
  await withFixture(
    itemsByParentHandler({ [LIB_A]: [playable, inert] }),
    async (fx) => {
      const config = jellyfinConfig(fx.origin, [LIB_A]);
      const grants = account([LIB_A]);
      const shelf = await listRecentlyAddedItems(config, TOKEN, grants, 10);
      const page = await listLibraryItems(config, TOKEN, grants, {
        start: 0,
        limit: 24,
        search: "",
      });
      const byId = (items: { id: string }[]) =>
        [...items].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      // Identical mapping pipeline: same items, same playability, same links.
      assert.deepEqual(byId(shelf), byId(page.items));
      const feature = shelf.find((item) => item.name === "Feature");
      assert.ok(feature);
      assert.equal(feature.canPlay, true);
      assert.equal(
        feature.watchUrl,
        `${fx.origin}/jf/web/index.html#!/details?id=${feature.id}&serverId=${SERVER_ID}`,
      );
    },
  );
});

// --- M4 availability hardening: revalidation, multi-source, distinct
// --- outcomes, remote policy (hazard table rows 3, 4, 9, 10). Uses the M2
// --- availability fixtures above, unchanged.

const AV_MULTI = hexId(0x10a);
const AV_STUB = hexId(0x10b);

function avSource(
  size: number | undefined,
  playable: boolean,
): Record<string, unknown> {
  return {
    Id: `src-${size ?? "none"}-${playable}`,
    ...(size === undefined ? {} : { Size: size }),
    SupportsDirectPlay: playable,
    SupportsDirectStream: playable,
    SupportsTranscoding: playable,
  };
}

function avSourcesEntry(o: {
  id: string;
  name: string;
  providerId: string;
  sources: Record<string, unknown>[];
}): AvEntry {
  return {
    lib: LIB_A,
    item: {
      Id: dashed(o.id),
      Name: o.name,
      Type: "Movie",
      LocationType: "FileSystem",
      ProviderIds: { Tpdb: o.providerId },
      MediaSources: o.sources,
    },
  };
}

test("resolvePlaybackAccess revalidates a stale persisted path against the live item", async () => {
  await withFixture(avHandler({ entries: avEntries() }), async (fx) => {
    const cfg = avConfig(fx.origin, [LIB_A]);
    const grants = account([LIB_A]);
    // Persisted path points at a folder that no longer exists on any live
    // item, but the provider id still matches: the exact id match wins and
    // the stale path is never trusted.
    assert.equal(
      avItemId(
        await resolvePlaybackAccess(cfg, TOKEN, grants, {
          provider: "tpdb",
          kind: "movie",
          id: "tpdb-movie-uuid",
          whisparrPath: "X:\\Media\\Movies\\Vanished Movie",
        }),
      ),
      AV_PID,
    );
    // Stale path, unknown provider id, title/year agrees with a live item:
    // similarity is ambiguous for review, never an available match.
    assert.deepEqual(
      await resolvePlaybackAccess(cfg, TOKEN, grants, {
        provider: "tpdb",
        kind: "movie",
        id: "tpdb-unknown-uuid",
        whisparrPath: "X:\\Media\\Movies\\Vanished Movie",
        title: "Path Movie",
        year: 2020,
      }),
      {
        outcome: "ambiguous",
        reason: "Title/year similarity only; administrator review required.",
      },
    );
    // Stale path with no other signal: proven absent, not available.
    assert.deepEqual(
      await resolvePlaybackAccess(cfg, TOKEN, grants, {
        provider: "tpdb",
        kind: "movie",
        id: "tpdb-unknown-uuid",
        whisparrPath: "X:\\Media\\Movies\\Vanished Movie",
      }),
      { outcome: "missing" },
    );
  });
  // The edition's file was renamed under a folder that still holds two
  // editions: the persisted file-level path no longer matches anything, and
  // title agreement alone stays ambiguous.
  const renamed = avEntries();
  const editionA = renamed.find((e) => e.item.Id === dashed(AV_ED1));
  assert.ok(editionA);
  editionA.item = {
    ...editionA.item,
    Path: "C:\\media\\movies\\Edition Split\\Edition C.mkv",
    MediaSources: [
      {
        Id: "src1",
        Path: "C:\\media\\movies\\Edition Split\\Edition C.mkv",
        Size: 21_000,
        SupportsDirectPlay: true,
        SupportsDirectStream: true,
        SupportsTranscoding: true,
      },
    ],
  };
  await withFixture(avHandler({ entries: renamed }), async (fx) => {
    assert.deepEqual(
      await resolvePlaybackAccess(
        avConfig(fx.origin, [LIB_A]),
        TOKEN,
        account([LIB_A]),
        {
          provider: "tpdb",
          kind: "movie",
          id: "tpdb-unknown-uuid",
          whisparrPath: "X:\\Media\\Movies\\Edition Split\\Edition A.mkv",
          title: "Edition Split",
          year: 2019,
        },
      ),
      {
        outcome: "ambiguous",
        reason: "Title/year similarity only; administrator review required.",
      },
    );
  });
});

test("resolvePlaybackAccess judges every source and denies placeholder-only items", async () => {
  await withFixture(
    avHandler({
      entries: [
        avSourcesEntry({
          id: AV_MULTI,
          name: "Multi Source Movie",
          providerId: "tpdb-multi-uuid",
          sources: [avSource(0, true), avSource(21_000, true)],
        }),
        avSourcesEntry({
          id: AV_STUB,
          name: "Stub Source Movie",
          providerId: "tpdb-stub-uuid",
          sources: [
            avSource(0, true),
            avSource(undefined, true),
            avSource(21_000, false),
          ],
        }),
      ],
      playback: {
        [AV_MULTI]: [avSource(0, true), avSource(21_000, true)],
        [AV_STUB]: [
          avSource(0, true),
          avSource(undefined, true),
          avSource(21_000, false),
        ],
      },
    }),
    async (fx) => {
      const cfg = avConfig(fx.origin, [LIB_A]);
      const grants = account([LIB_A]);
      // Several sources, one genuinely playable: available. Never decided by
      // the first source alone.
      assert.equal(
        (
          await resolvePlaybackAccess(cfg, TOKEN, grants, {
            provider: "tpdb",
            kind: "movie",
            id: "tpdb-multi-uuid",
          })
        ).outcome,
        "available",
      );
      // Only zero-length, size-less, and undeliverable sources: denied,
      // never available on the strength of the first entry.
      assert.deepEqual(
        await resolvePlaybackAccess(cfg, TOKEN, grants, {
          provider: "tpdb",
          kind: "movie",
          id: "tpdb-stub-uuid",
        }),
        {
          outcome: "denied",
          reason: "No playable media source (file missing or empty).",
        },
      );
    },
  );
  // The media source vanished upstream: PlaybackInfo reports none, so the
  // exact match can no longer produce a stale 'available'.
  await withFixture(
    avHandler({
      entries: [
        avSourcesEntry({
          id: AV_MULTI,
          name: "Multi Source Movie",
          providerId: "tpdb-multi-uuid",
          sources: [avSource(21_000, true)],
        }),
      ],
      playback: { [AV_MULTI]: [] },
    }),
    async (fx) => {
      assert.deepEqual(
        await resolvePlaybackAccess(
          avConfig(fx.origin, [LIB_A]),
          TOKEN,
          account([LIB_A]),
          { provider: "tpdb", kind: "movie", id: "tpdb-multi-uuid" },
        ),
        {
          outcome: "denied",
          reason: "No playable media source (file missing or empty).",
        },
      );
    },
  );
});

test("resolvePlaybackAccess denies remote-restricted and disabled accounts", async () => {
  const cases: Array<[Record<string, unknown>, string]> = [
    [
      { ...ME.Policy, EnableRemoteAccess: false },
      "Remote access is disabled for this Jellyfin user.",
    ],
    // Conservative: a missing remote-access policy never grants playback.
    [
      { IsAdministrator: false, IsDisabled: false, EnableMediaPlayback: true },
      "Remote access is disabled for this Jellyfin user.",
    ],
    [{ ...ME.Policy, IsDisabled: true }, "This Jellyfin account is disabled."],
  ];
  for (const [policy, reason] of cases) {
    await withFixture(
      avHandler({
        entries: avEntries(),
        me: { ...ME, Policy: policy },
      }),
      async (fx) => {
        assert.deepEqual(
          await resolvePlaybackAccess(
            avConfig(fx.origin, [LIB_A]),
            TOKEN,
            account([LIB_A]),
            { provider: "tpdb", kind: "movie", id: "tpdb-movie-uuid" },
          ),
          { outcome: "denied", reason },
        );
      },
    );
  }
});

test("resolvePlaybackAccess keeps proven rejections, outages, and auth deaths distinct", async () => {
  // Ancestors outage on an exactly matched item: 'unavailable', never
  // folded into 'denied' or 'missing'.
  await withFixture(
    avHandler({ entries: avEntries(), ancestorsStatus: 500 }),
    async (fx) => {
      const verdict = await resolvePlaybackAccess(
        avConfig(fx.origin, [LIB_A]),
        TOKEN,
        account([LIB_A]),
        { provider: "tpdb", kind: "movie", id: "tpdb-movie-uuid" },
      );
      assert.equal(verdict.outcome, "unavailable");
      if (verdict.outcome !== "unavailable") return assert.fail("unreachable");
      assert.ok(verdict.reason !== undefined && verdict.reason.length > 0);
    },
  );
  // PlaybackInfo outage on an exactly matched item: also 'unavailable'.
  await withFixture(
    avHandler({ entries: avEntries(), playbackStatus: 500 }),
    async (fx) => {
      assert.equal(
        (
          await resolvePlaybackAccess(
            avConfig(fx.origin, [LIB_A]),
            TOKEN,
            account([LIB_A]),
            { provider: "tpdb", kind: "movie", id: "tpdb-movie-uuid" },
          )
        ).outcome,
        "unavailable",
      );
    },
  );
  // Token revoked after identity resolution: the caller-visible 401
  // propagates as an auth rejection, never as missing or unavailable.
  await withFixture(
    avHandler({ entries: avEntries(), ancestorsStatus: 401 }),
    async (fx) => {
      await assert.rejects(
        resolvePlaybackAccess(
          avConfig(fx.origin, [LIB_A]),
          TOKEN,
          account([LIB_A]),
          { provider: "tpdb", kind: "movie", id: "tpdb-movie-uuid" },
        ),
        appError(401, "upstream_auth"),
      );
    },
  );
});

test("provider checks report only upstream failures as credential status", () => {
  for (const code of [
    "upstream_auth",
    "upstream_forbidden",
    "upstream_not_found",
    "upstream_unavailable",
    "upstream_timeout",
    "upstream_bad_response",
  ]) {
    assert.deepEqual(
      providerCheckFailure(
        "tpdb",
        new AppError(502, code, "Synthetic upstream failure"),
      ),
      {
        provider: "tpdb",
        configured: true,
        verified: false,
        error: { code, message: "Synthetic upstream failure" },
      },
    );
  }
});

test("provider checks preserve storage, decryption, configuration and unexpected errors", () => {
  for (const error of [
    new AppError(500, "secret_key_mismatch", "Cannot decrypt configuration"),
    new AppError(400, "invalid_config", "Invalid settings"),
    new AppError(500, "invalid_secret_key", "Invalid encryption key"),
    new Error("Unexpected storage fault"),
  ]) {
    assert.throws(
      () => providerCheckFailure("stashdb", error),
      (thrown) => thrown === error,
    );
  }
});

test("all service checks preserve local and unexpected errors instead of reporting credential failures", () => {
  for (const error of [
    new AppError(500, "secret_key_mismatch", "Cannot decrypt configuration"),
    new AppError(400, "invalid_config", "Invalid settings"),
    new AppError(400, "invalid_url", "Invalid service URL"),
    new AppError(500, "invalid_secret_key", "Invalid encryption key"),
    new Error("Unexpected storage fault"),
  ])
    assert.throws(
      () => upstreamCheckError(error),
      (thrown) => thrown === error,
    );
});

for (const service of ["jellyfin", "whisparr"] as const) {
  const endpoint = service === "jellyfin" ? adminJellyfin : adminWhisparr;
  const context = (config: IntegrationConfig): AuthContext => ({
    config,
    account: account([]),
    token: TOKEN,
    rawSessionToken: "synthetic-session",
  });
  for (const [httpStatus, expectedCode] of [
    [401, "upstream_auth"],
    [403, "upstream_forbidden"],
    [404, "upstream_not_found"],
    [429, "upstream_unavailable"],
    [500, "upstream_unavailable"],
  ] as const) {
    test(`${service} status endpoint converts upstream HTTP ${httpStatus} to status data without signing out the administrator`, async () => {
      await withFixture(
        (_req, res) => sendJson(res, httpStatus, {}),
        async (fx) => {
          const config = {
            ...jellyfinConfig(fx.origin, []),
            whisparr: whisparrConfig(fx.origin).whisparr,
          };
          const response = await endpoint(context(config));
          assert.equal(response.status, 200);
          const status = await response.json();
          assert.equal(status.configured, true);
          assert.equal(status.error.code, expectedCode);
          assert.deepEqual(Object.keys(status).sort(), ["configured", "error"]);
        },
      );
    });
  }
  test(`${service} status endpoint converts a malformed upstream response to status data`, async () => {
    await withFixture(
      (_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("invalid-json");
      },
      async (fx) => {
        const config = {
          ...jellyfinConfig(fx.origin, []),
          whisparr: whisparrConfig(fx.origin).whisparr,
        };
        const response = await endpoint(context(config));
        assert.equal(response.status, 200);
        const status = await response.json();
        assert.equal(status.configured, true);
        assert.equal(status.error.code, "upstream_bad_response");
      },
    );
  });
  test(`${service} status endpoint propagates local URL validation errors`, async () => {
    const config = {
      ...jellyfinConfig("https://jellyfin.example.test", []),
      whisparr: whisparrConfig("https://whisparr.example.test").whisparr,
    };
    config[service]!.url = "not-a-url";
    await assert.rejects(
      endpoint(context(config)),
      (error) =>
        error instanceof AppError &&
        error.status === 400 &&
        error.code === "invalid_url",
    );
  });
}
