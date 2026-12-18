// VELV-378 release suite: the optional Prowlarr connection, release search,
// and the grab-through-Whisparr lifecycle, exercised over the wire. One
// loopback HTTP server plays both upstreams — its /api/v1/* surface answers
// as Prowlarr, /api/v3/* as Whisparr — and storage runs on a throwaway data
// dir. Assertions read recorded requests and returned JSON only; no fetch
// stubs and no module patches.

import assert from "node:assert/strict";
import { test, before, after, beforeEach } from "node:test";
import { randomUUID } from "node:crypto";
import type { AuthContext } from "../src/app/api/[...path]/admission.ts";
import type {
  Account,
  ExternalUser,
  IntegrationConfig,
} from "../src/lib/contracts.ts";
import type {
  ReleaseRequestView,
  ReleaseSearchResponse,
} from "../src/lib/releases.ts";
import type { Fixture, FixtureHandler } from "./fixture.ts";
import { rmTempDir, testTempDir } from "./setup.ts";

// Isolated storage BEFORE any src module loads: the key and the data dir
// must exist when storage first opens its database.
const dataDir = testTempDir("velvarr-releases-");
process.env.VELVARR_DATA_DIR = dataDir;
process.env.VELVARR_SECRET_KEY = "3d".repeat(32);
process.env.VELVARR_ORIGIN = "http://127.0.0.1:5577";
process.env.VELVARR_SETUP_SECRET = "setup-secret-for-tests-0123456789abcdef";
delete process.env.TPDB_API_TOKEN;
delete process.env.STASHDB_API_KEY;

const ADMIN_KEY = "a".repeat(32);
const WH_KEY = "w".repeat(32);
// The Prowlarr key rides inside Prowlarr download links; the whole suite
// proves it never reaches a browser, an error message, or a push reply.
const PW_KEY = "p".repeat(32);

const OWNER_ID = "c1".repeat(16);
const MOD_ID = "7e".repeat(16);
const REQ1_ID = "d0".repeat(16);
const REQ2_ID = "e1".repeat(16);
const GRANT_ID = "f2".repeat(16);
const LIB_A = "aa11".repeat(8);

// Dynamic imports: the env block above must exist before storage binds its
// key, and the [...path] bracket directory is not addressable as a static
// ESM specifier.
const storage = await import("../src/server/storage.ts");
const prowlarr = await import("../src/server/prowlarr.ts");
const releaseLib = await import("../src/lib/releases.ts");
const releaseRequests = await import("../src/server/release-requests.ts");
const whisparr = await import("../src/server/whisparr.ts");
const releaseRoutes =
  await import("../src/app/api/[...path]/routes/releases.ts");
const adminRoutes = await import("../src/app/api/[...path]/routes/admin.ts");
const registry = await import("../src/app/api/[...path]/registry.ts");
const { appError, pathOf, queryOf, sendJson, startFixture } =
  await import("./fixture.ts");

// --- the loopback upstream pair ---

const upstream = {
  appName: "Prowlarr",
  version: "2.0.1",
  indexers: [{ enable: true }, { enable: false }] as Record<string, unknown>[],
  searchStatus: 200,
  searchRows: [] as Record<string, unknown>[],
  // When set, the search answers this body instead of searchRows.
  searchBody: undefined as unknown,
  searchHangMs: 0,
  searchQueries: [] as (string | null)[],
  pushMode: "approved" as
    | "approved"
    | "rejected"
    | "unauthorized"
    | "server-error"
    | "garbage"
    | "hang",
  history: [] as { sourceTitle: string; date: string }[],
};

const seenProwlarrKeys = new Set<string>();
const seenWhisparrKeys = new Set<string>();
const pushes: Record<string, unknown>[] = [];

const upstreamHandler: FixtureHandler = (req, res, body) => {
  const path = pathOf(req.url ?? "");
  const apiKey = req.headers["x-api-key"];
  const keyText =
    typeof apiKey === "string"
      ? apiKey
      : Array.isArray(apiKey)
        ? apiKey[0]
        : undefined;
  if (path.startsWith("/api/v1/") && keyText) seenProwlarrKeys.add(keyText);
  if (path.startsWith("/api/v3/") && keyText) seenWhisparrKeys.add(keyText);
  if (path === "/api/v1/system/status") {
    return sendJson(res, 200, {
      appName: upstream.appName,
      version: upstream.version,
    });
  }
  if (path === "/api/v1/indexer") return sendJson(res, 200, upstream.indexers);
  if (path === "/api/v1/search") {
    upstream.searchQueries.push(queryOf(req.url ?? "").get("query"));
    // A real withheld response: the timeout under test is the client's own
    // AbortSignal against a live socket, which fake timers cannot drive.
    if (upstream.searchHangMs > 0) {
      const rows = upstream.searchRows;
      setTimeout(() => {
        try {
          sendJson(res, 200, rows);
        } catch {
          // The client gave up first.
        }
      }, upstream.searchHangMs);
      return;
    }
    if (upstream.searchStatus !== 200) {
      return sendJson(res, upstream.searchStatus, {
        message: `search refused ${PW_KEY}`,
      });
    }
    if (upstream.searchBody !== undefined)
      return sendJson(res, 200, upstream.searchBody);
    return sendJson(res, 200, upstream.searchRows);
  }
  if (path === "/api/v3/release/push") {
    const pushed = JSON.parse(body) as Record<string, unknown>;
    pushes.push(pushed);
    switch (upstream.pushMode) {
      case "approved":
        return sendJson(res, 200, [{ approved: true, rejected: false }]);
      case "rejected":
        // Whisparr's rejection words echo the pushed download URL back; that
        // URL carries the Prowlarr key, so the stored detail must scrub it.
        return sendJson(res, 200, [
          {
            approved: false,
            rejected: true,
            rejections: [
              { errorMessage: `Refused: ${String(pushed.downloadUrl ?? "")}` },
            ],
          },
        ]);
      case "unauthorized":
        return sendJson(res, 401, { message: `no such key ${PW_KEY}` });
      case "server-error":
        return sendJson(res, 500, { message: `boom ${PW_KEY}` });
      case "garbage":
        return sendJson(res, 200, { nope: true });
      case "hang": {
        // Same reason as the search hang: the push timeout under test is the
        // client's real deadline, so the fixture must truly withhold.
        setTimeout(() => {
          try {
            sendJson(res, 200, [{ approved: true, rejected: false }]);
          } catch {
            // The client gave up first.
          }
        }, 400);
        return;
      }
    }
    return;
  }
  if (path === "/api/v3/history") {
    return sendJson(res, 200, {
      records: upstream.history,
      totalRecords: upstream.history.length,
      page: 1,
      pageSize: 200,
    });
  }
  sendJson(res, 404, { unknown: path });
};

// --- suite identities and helpers ---

let fx: Fixture;
let origin = "";
let ownerGrantToken = "";

function externalUser(id: string, name: string): ExternalUser {
  return {
    id,
    name,
    isDisabled: false,
    enableRemoteAccess: true,
    enableMediaPlayback: true,
    isAdministrator: false,
  };
}

function baseConfig(): IntegrationConfig {
  return {
    jellyfin: {
      url: origin,
      externalUrl: origin,
      apiKey: ADMIN_KEY,
      serverId: "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d",
      libraryIds: [LIB_A],
    },
    whisparr: {
      url: origin,
      apiKey: WH_KEY,
      delivery: {
        enabled: true,
        rootFolderPath: "/data/movies",
        qualityProfileId: 1,
        searchOnAdd: false,
      },
    },
    prowlarr: { url: origin, apiKey: PW_KEY },
  };
}

function cfg(): IntegrationConfig {
  return storage.getConfig() as IntegrationConfig;
}

function acct(id: string): Account {
  return storage.getAccount(id) as Account;
}

function adminCtx(): AuthContext {
  return {
    config: cfg(),
    account: acct(OWNER_ID),
    token: "jf-owner-token",
    rawSessionToken: ownerGrantToken,
  };
}

function userCtx(id: string): AuthContext {
  return {
    config: cfg(),
    account: acct(id),
    token: `jf-${id}`,
    rawSessionToken: `session-${id}`,
  };
}

before(async () => {
  fx = await startFixture(upstreamHandler);
  origin = fx.origin;
  const grant = storage.bootstrap(
    baseConfig(),
    externalUser(OWNER_ID, "Owner"),
    "jf-owner-token",
  );
  ownerGrantToken = grant.token;
  const [mod] = storage.importAccounts([externalUser(MOD_ID, "Moderator")]);
  storage.updateAccount(mod!.id, {
    enabled: true,
    role: "moderator",
    libraryIds: [],
  });
  const [req1] = storage.importAccounts([
    externalUser(REQ1_ID, "Requester One"),
  ]);
  storage.updateAccount(req1!.id, {
    enabled: true,
    role: "requester",
    libraryIds: [],
  });
  const [req2] = storage.importAccounts([
    externalUser(REQ2_ID, "Requester Two"),
  ]);
  storage.updateAccount(req2!.id, {
    enabled: true,
    role: "requester",
    libraryIds: [],
  });
  const [granter] = storage.importAccounts([externalUser(GRANT_ID, "Granter")]);
  storage.updateAccount(granter!.id, {
    enabled: true,
    role: "requester",
    libraryIds: [],
    autoApprove: true,
  });
});

beforeEach(() => {
  upstream.appName = "Prowlarr";
  upstream.version = "2.0.1";
  upstream.indexers = [{ enable: true }, { enable: false }];
  upstream.searchStatus = 200;
  upstream.searchRows = [];
  upstream.searchBody = undefined;
  upstream.searchHangMs = 0;
  upstream.searchQueries = [];
  upstream.pushMode = "approved";
  upstream.history = [];
  seenProwlarrKeys.clear();
  seenWhisparrKeys.clear();
  pushes.length = 0;
  prowlarr.resetReleaseCache();
  // Every test starts with no release requests, so listing assertions read
  // only what the test itself filed.
  storage.database().prepare("DELETE FROM release_requests").run();
  storage.saveConfig(baseConfig());
});

after(async () => {
  await fx.close();
  storage.closeStorage();
  rmTempDir(dataDir);
});

function req(method: string, path: string, body?: unknown): Request {
  return new Request(`http://velvarr.test${path}`, {
    method,
    ...(body === undefined
      ? {}
      : {
          body: JSON.stringify(body),
          headers: { "content-type": "application/json" },
        }),
  });
}

type RowSpec = {
  guid: string;
  title?: string;
  indexer?: unknown;
  indexerId?: number;
  protocol?: unknown;
  downloadUrl?: unknown;
  magnetUrl?: unknown;
  infoHash?: unknown;
  size?: unknown;
  seeders?: unknown;
  leechers?: unknown;
  publishDate?: unknown;
  infoUrl?: unknown;
};

/** One Prowlarr search row; its download link carries the Prowlarr key,
 * exactly as real Prowlarr links do. */
function row(spec: RowSpec): Record<string, unknown> {
  return {
    title: spec.title ?? `Release ${spec.guid}`,
    indexer: "FixtureIndexer",
    indexerId: 1,
    protocol: "torrent",
    downloadUrl: `${origin}/dl/${spec.guid}?apikey=${PW_KEY}`,
    size: 1_234_567,
    seeders: 10,
    leechers: 2,
    publishDate: "2026-12-01T10:00:00.000Z",
    infoUrl: `${origin}/info/${spec.guid}`,
    ...spec,
  };
}

async function searchViaRoute(
  q: string | null,
  config: IntegrationConfig = cfg(),
): Promise<{ status: number; body: ReleaseSearchResponse; text: string }> {
  const url =
    q === null ? "/api/releases" : `/api/releases?q=${encodeURIComponent(q)}`;
  const res = await releaseRoutes.searchReleasesRoute(
    {
      config,
      account: acct(REQ1_ID),
      token: "jf-token",
      rawSessionToken: "session-token",
    },
    req("GET", url),
  );
  const text = await res.text();
  return {
    status: res.status,
    body: JSON.parse(text) as ReleaseSearchResponse,
    text,
  };
}

/** One row through the real search path: caches the release server-side and
 * returns the wire key, the title, and the row for later re-serves. */
async function searchOne(spec: RowSpec): Promise<{
  key: string;
  title: string;
  served: Record<string, unknown>;
}> {
  const served = row(spec);
  upstream.searchRows = [served];
  const { body } = await searchViaRoute("query");
  assert.equal(body.configured, true);
  assert.equal(body.releases.length, 1);
  return { key: body.releases[0]!.key, title: body.releases[0]!.title, served };
}

function fileRelease(
  key: string,
  accountId = REQ1_ID,
): Promise<{ request: ReleaseRequestView; autoApproved: boolean }> {
  return releaseRequests.submitReleaseRequest(cfg(), accountId, key);
}

function decide(
  actorId: string,
  id: string,
  decision: "approved" | "declined",
): Promise<ReleaseRequestView> {
  return releaseRequests.decideReleaseRequest(
    cfg(),
    acct(actorId),
    id,
    decision,
  );
}

function backdateAttempt(id: string, minusMs: number): void {
  storage
    .database()
    .prepare("UPDATE release_requests SET attempt_at = ? WHERE id = ?")
    .run(Date.now() - minusMs, id);
}

function rowStatus(id: string): ReleaseRequestView {
  const row = releaseRequests
    .listReleaseRequests(acct(REQ1_ID), "mine")
    .requests.find((entry) => entry.id === id);
  assert.ok(row, "request row must exist on the owner's list");
  return row;
}

function scrubProof(text: string): void {
  assert.ok(!text.includes(PW_KEY), "text carries the Prowlarr key");
}

/** Pins status AND code, and proves the failure message stays key-free. */
async function rejectsScrubbed(
  promise: Promise<unknown>,
  status: number,
  code: string,
): Promise<void> {
  await assert.rejects(promise, (err) => {
    assert.ok(
      appError(status, code)(err),
      `expected ${status} ${code}, got ${String(err)}`,
    );
    scrubProof((err as Error).message);
    return true;
  });
}

// --- search: normalization, dedupe, ranking, cap, wire ---

test("search normalizes optional fields to null and drops rows it cannot grab", async () => {
  upstream.searchRows = [
    row({
      guid: "bare-1",
      size: "12",
      seeders: -3,
      leechers: null,
      publishDate: "yesterday",
      infoUrl: `${origin}/i?apikey=${PW_KEY}`,
    }),
    row({
      guid: "magnet-only-1",
      title: "Magnet Only",
      downloadUrl: "not a url",
      magnetUrl: `magnet:?xt=urn:btih:${"a".repeat(40)}`,
      protocol: "usenet",
      indexer: "OtherIndexer",
      seeders: null,
      publishDate: null,
    }),
    // Dropped: neither a usable download link nor a magnet.
    row({ guid: "linkless-1", downloadUrl: "not a url", magnetUrl: null }),
    // Dropped: protocol outside the torrent/usenet pair.
    row({ guid: "bad-protocol-1", protocol: "ftp" }),
  ];
  const { body } = await searchViaRoute("query");
  assert.equal(body.configured, true);
  assert.equal(body.truncated, false);
  assert.deepEqual(
    body.releases.map((release) => release.title),
    ["Release bare-1", "Magnet Only"],
  );
  const bare = body.releases[0]!;
  assert.equal(bare.size, null);
  assert.equal(bare.seeders, null);
  assert.equal(bare.leechers, null);
  assert.equal(bare.publishDate, null);
  // An info link carrying the key never reaches the browser.
  assert.equal(bare.infoUrl, null);
  const magnet = body.releases[1]!;
  assert.equal(magnet.indexer, "OtherIndexer");
  assert.equal(magnet.size, 1_234_567);
});

test("search dedupes by shared infoHash and by identical indexer identity, keeping the better-seeded copy", async () => {
  const hash = "ab12".repeat(10);
  upstream.searchRows = [
    row({
      guid: "hash-low-1",
      indexerId: 1,
      infoHash: hash.toUpperCase(),
      seeders: 3,
      title: "Hash Low",
    }),
    row({
      guid: "hash-high-1",
      indexerId: 2,
      infoHash: hash.toLowerCase(),
      seeders: 9,
      title: "Hash High",
    }),
    row({ guid: "key-dup-1", indexerId: 5, seeders: 1, title: "Key First" }),
    row({ guid: "key-dup-1", indexerId: 5, seeders: 7, title: "Key Better" }),
  ];
  const { body } = await searchViaRoute("query");
  assert.deepEqual(
    body.releases.map((release) => release.title),
    // Ranked seeders-desc: each pair answers once, with the better copy.
    ["Hash High", "Key Better"],
  );
});

test("search ranks seeders descending, then newest first, with unknown seeders last", async () => {
  upstream.searchRows = [
    row({ guid: "rank-e", seeders: null, title: "Unseeded" }),
    row({ guid: "rank-a", seeders: 5, title: "Five" }),
    row({
      guid: "rank-c",
      seeders: 12,
      publishDate: "2026-12-01T00:00:00.000Z",
      title: "Twelve Old",
    }),
    row({ guid: "rank-b", seeders: 20, title: "Twenty" }),
    row({
      guid: "rank-d",
      seeders: 12,
      publishDate: "2026-12-02T00:00:00.000Z",
      title: "Twelve New",
    }),
  ];
  const { body } = await searchViaRoute("query");
  assert.deepEqual(
    body.releases.map((release) => release.title),
    ["Twenty", "Twelve New", "Twelve Old", "Five", "Unseeded"],
  );
});

test("search caps the answer at 50 and reports the truncation", async () => {
  upstream.searchRows = Array.from(
    { length: prowlarr.RELEASE_CAP + 30 },
    (_, i) =>
      row({
        guid: `cap-${i}`,
        seeders: prowlarr.RELEASE_CAP + 30 - i,
        title: `Cap ${i}`,
      }),
  );
  const { body } = await searchViaRoute("query");
  assert.equal(body.releases.length, prowlarr.RELEASE_CAP);
  assert.equal(body.truncated, true);
  assert.equal(body.releases[0]!.seeders, prowlarr.RELEASE_CAP + 30);
  // And a short answer is not truncated.
  upstream.searchRows = [row({ guid: "cap-small-1" })];
  const short = await searchViaRoute("query");
  assert.equal(short.body.releases.length, 1);
  assert.equal(short.body.truncated, false);
});

test("the search wire carries only the opaque key view of a release", async () => {
  upstream.searchRows = [
    row({ guid: "wire-1", title: "Wire One" }),
    row({ guid: "wire-2", title: "Wire Two", indexerId: 3 }),
  ];
  const { body, text } = await searchViaRoute("query");
  for (const banned of [
    "downloadUrl",
    "magnet",
    "guid",
    "infoHash",
    "indexerId",
    "protocol",
    "apikey",
  ]) {
    assert.ok(!text.includes(banned), `wire carries ${banned}`);
  }
  scrubProof(text);
  const keys = body.releases.map((release) => release.key);
  assert.ok(keys.every((key) => /^[0-9a-f]{32}$/.test(key)));
  assert.notEqual(keys[0], keys[1]);
  // The clean info link stays; only the key-carrying one is dropped.
  assert.equal(body.releases[0]!.infoUrl, `${origin}/info/wire-1`);
  // The fixture saw the Prowlarr key as the X-Api-Key header.
  assert.ok(seenProwlarrKeys.has(PW_KEY));
});

// --- query validation ---

test("query validation rejects null, blank, short, long, and control-character queries", async () => {
  await assert.rejects(searchViaRoute(null), appError(400, "invalid_query"));
  await assert.rejects(searchViaRoute(""), appError(400, "invalid_query"));
  await assert.rejects(searchViaRoute("a"), appError(400, "invalid_query"));
  await assert.rejects(
    searchViaRoute("x".repeat(releaseLib.RELEASE_QUERY_MAX + 1)),
    appError(400, "invalid_query"),
  );
  await assert.rejects(
    searchViaRoute("ok\tline"),
    appError(400, "invalid_query"),
  );
});

test("search trims the query, sends it upstream, and hides the section when unconfigured", async () => {
  const { body } = await searchViaRoute("  warp drive  ");
  assert.equal(body.query, "warp drive");
  assert.ok(upstream.searchQueries.includes("warp drive"));

  const unconfigured: IntegrationConfig = { ...cfg() };
  delete unconfigured.prowlarr;
  const empty = await searchViaRoute("warp", unconfigured);
  assert.deepEqual(empty.body, {
    configured: false,
    grabEnabled: false,
    query: "warp",
    releases: [],
    truncated: false,
  });
  // The unconfigured answer never left for Prowlarr.
  assert.equal(upstream.searchQueries.length, 1);
});

// --- search failures ---

test("search maps upstream auth, outage, malformed reply, and timeout without leaking the key", async () => {
  upstream.searchStatus = 401;
  await rejectsScrubbed(searchViaRoute("query"), 401, "upstream_auth");
  upstream.searchStatus = 500;
  await rejectsScrubbed(searchViaRoute("query"), 502, "upstream_unavailable");
  upstream.searchStatus = 200;
  upstream.searchBody = { nope: true };
  await rejectsScrubbed(searchViaRoute("query"), 502, "upstream_bad_response");
  upstream.searchBody = undefined;
  upstream.searchHangMs = 400;
  try {
    prowlarr.setSearchTimeoutForTest(150);
    await rejectsScrubbed(searchViaRoute("query"), 504, "upstream_timeout");
  } finally {
    prowlarr.setSearchTimeoutForTest(undefined);
    upstream.searchHangMs = 0;
  }
});

// --- status probe ---

test("the status probe names Prowlarr, its version, and its enabled indexer count", async () => {
  assert.deepEqual(await prowlarr.getProwlarrStatus(cfg()), {
    configured: true,
    appName: "Prowlarr",
    version: "2.0.1",
    indexerCount: 1,
  });
  // A server that names itself something else is refused, not presented.
  upstream.appName = "Sonarr V3";
  await assert.rejects(
    prowlarr.getProwlarrStatus(cfg()),
    appError(502, "upstream_bad_response"),
  );
});

// --- connection settings ---

test("nextProwlarr rejects bad schemes, public plain HTTP, and half connections", () => {
  const next = adminRoutes.nextProwlarr;
  assert.throws(
    () =>
      next(undefined, {
        prowlarrUrl: "ftp://127.0.0.1:9696",
        prowlarrApiKey: PW_KEY,
      }),
    appError(400, "invalid_url"),
  );
  assert.throws(
    () =>
      next(undefined, {
        prowlarrUrl: "http://example.com:9696",
        prowlarrApiKey: PW_KEY,
      }),
    appError(400, "invalid_url"),
  );
  // A new connection needs a key.
  assert.throws(
    () => next(undefined, { prowlarrUrl: origin }),
    appError(400, "invalid_field"),
  );
  // A present key must be a full one.
  assert.throws(
    () => next(undefined, { prowlarrUrl: origin, prowlarrApiKey: "1234567" }),
    appError(400, "invalid_token"),
  );
  // A key without a URL is never a valid half-connection.
  assert.throws(
    () => next(undefined, { prowlarrApiKey: PW_KEY }),
    appError(400, "invalid_field"),
  );
  assert.throws(
    () => next(undefined, { prowlarrUrl: "", prowlarrApiKey: PW_KEY }),
    appError(400, "invalid_field"),
  );
});

test("nextProwlarr saves trimmed URLs, preserves omissions, keeps keys on origin moves, and removes on blank", () => {
  const next = adminRoutes.nextProwlarr;
  assert.deepEqual(
    next(undefined, { prowlarrUrl: `${origin}/`, prowlarrApiKey: PW_KEY }),
    { url: origin, apiKey: PW_KEY },
  );
  const saved = { url: origin, apiKey: PW_KEY };
  // Omitted fields preserve the saved connection.
  assert.deepEqual(next(saved, {}), saved);
  // A path change inside one origin keeps the stored key.
  assert.deepEqual(next(saved, { prowlarrUrl: `${origin}/prowlarr` }), {
    url: `${origin}/prowlarr`,
    apiKey: PW_KEY,
  });
  // A cross-origin move without the key is refused before any upstream call.
  assert.throws(
    () => next(saved, { prowlarrUrl: "http://127.0.0.1:9696" }),
    appError(400, "invalid_field"),
  );
  // A blank URL removes the connection.
  assert.equal(next(saved, { prowlarrUrl: "" }), undefined);
});

test("integrationsShape exposes only the url and the configured fact for Prowlarr", () => {
  const shape = adminRoutes.integrationsShape(cfg()) as {
    prowlarr: { url: string; apiKeyConfigured: boolean };
  };
  assert.deepEqual(shape.prowlarr, { url: origin, apiKeyConfigured: true });
  scrubProof(JSON.stringify(shape));
});

// --- PATCH paths ---

test("PATCH saves Prowlarr, normalizes the URL, and never echoes the key", async () => {
  const res = await adminRoutes.adminUpdateIntegrations(
    req("PATCH", "/api/admin/integrations", {
      prowlarrUrl: `${origin}/`,
      prowlarrApiKey: PW_KEY,
    }),
    adminCtx(),
  );
  assert.equal(res.status, 200);
  const text = await res.text();
  const body = JSON.parse(text) as {
    prowlarr: { url: string; apiKeyConfigured: boolean };
  };
  assert.deepEqual(body.prowlarr, { url: origin, apiKeyConfigured: true });
  scrubProof(text);
  assert.deepEqual(cfg().prowlarr, { url: origin, apiKey: PW_KEY });
});

test("a provider-only and a whisparr-only PATCH each preserve Prowlarr", async () => {
  await adminRoutes.adminUpdateIntegrations(
    req("PATCH", "/api/admin/integrations", {
      tpdbApiToken: "provider-token-1",
    }),
    adminCtx(),
  );
  assert.deepEqual(cfg().prowlarr, { url: origin, apiKey: PW_KEY });

  await adminRoutes.adminUpdateIntegrations(
    req("PATCH", "/api/admin/integrations", {
      whisparrUrl: origin,
      whisparrApiKey: WH_KEY,
    }),
    adminCtx(),
  );
  assert.deepEqual(cfg().prowlarr, { url: origin, apiKey: PW_KEY });
});

test("the draft test route probes without saving and answers outages as status data", async () => {
  const draft = await adminRoutes.adminProwlarrTest(
    req("POST", "/api/admin/prowlarr/test", { url: origin, apiKey: PW_KEY }),
    adminCtx(),
  );
  assert.equal(draft.status, 200);
  const draftText = await draft.text();
  assert.deepEqual(JSON.parse(draftText), {
    configured: true,
    appName: "Prowlarr",
    version: "2.0.1",
    indexerCount: 1,
  });
  scrubProof(draftText);

  // The saved connection answers the same shape, also key-free.
  const saved = await adminRoutes.adminProwlarr(adminCtx());
  const savedText = await saved.text();
  const savedBody = JSON.parse(savedText) as {
    configured: boolean;
    error?: unknown;
  };
  assert.equal(savedBody.configured, true);
  assert.equal(savedBody.error, undefined);
  scrubProof(savedText);

  // A draft moved to another origin without its key is refused up front.
  await assert.rejects(
    adminRoutes.adminProwlarrTest(
      req("POST", "/api/admin/prowlarr/test", { url: "http://127.0.0.1:9696" }),
      adminCtx(),
    ),
    appError(400, "invalid_field"),
  );

  // An unreachable draft is status data with the upstream code, not an HTTP failure.
  const unreachable = await adminRoutes.adminProwlarrTest(
    req("POST", "/api/admin/prowlarr/test", {
      url: "http://127.0.0.1:9",
      apiKey: PW_KEY,
    }),
    adminCtx(),
  );
  assert.equal(unreachable.status, 200);
  const unreachableText = await unreachable.text();
  const unreachableBody = JSON.parse(unreachableText) as {
    configured: boolean;
    error: { code: string };
  };
  assert.equal(unreachableBody.configured, true);
  assert.equal(unreachableBody.error.code, "upstream_unavailable");
  scrubProof(unreachableText);
});

test("a blank URL PATCH removes Prowlarr from the config and the shape", async () => {
  // A removal never accepts a key alongside the blank URL.
  await assert.rejects(
    adminRoutes.adminUpdateIntegrations(
      req("PATCH", "/api/admin/integrations", {
        prowlarrUrl: "",
        prowlarrApiKey: PW_KEY,
      }),
      adminCtx(),
    ),
    appError(400, "invalid_field"),
  );
  const res = await adminRoutes.adminUpdateIntegrations(
    req("PATCH", "/api/admin/integrations", { prowlarrUrl: "" }),
    adminCtx(),
  );
  const body = (await res.json()) as { prowlarr: unknown };
  assert.equal(body.prowlarr, null);
  assert.equal(cfg().prowlarr, undefined);
});

// --- routes ---

test("release and admin-prowlarr routes declare the pinned admission", () => {
  const table = registry.routeTable();
  const releaseDefs = table.filter((def) => def.segments[0] === "releases");
  assert.deepEqual(
    releaseDefs.map((def) => `${def.method} /${def.segments.join("/")}`).sort(),
    [
      "GET /releases",
      "GET /releases/requests",
      "POST /releases/requests",
      "POST /releases/requests/:id/check",
      "PATCH /releases/requests/:id",
    ].sort(),
  );
  for (const def of releaseDefs) assert.equal(def.auth, "session");
  const prowlarrStatus = table.find(
    (def) =>
      def.method === "GET" && def.segments.join("/") === "admin/prowlarr",
  );
  assert.equal(prowlarrStatus?.auth, "admin");
  const prowlarrTest = table.find(
    (def) =>
      def.method === "POST" && def.segments.join("/") === "admin/prowlarr/test",
  );
  assert.equal(prowlarrTest?.auth, "admin");
});

test("release request bodies are validated before any release is touched", async () => {
  await assert.rejects(
    releaseRoutes.createReleaseRequestRoute(
      req("POST", "/api/releases/requests", {}),
      userCtx(REQ1_ID),
    ),
    appError(400, "invalid_field"),
  );
  await assert.rejects(
    releaseRoutes.createReleaseRequestRoute(
      req("POST", "/api/releases/requests", { releaseKey: "5" }),
      userCtx(REQ1_ID),
    ),
    appError(400, "invalid_field"),
  );
  await assert.rejects(
    releaseRoutes.decideReleaseRequestRoute(
      req("PATCH", "/api/releases/requests/:id", { decision: "maybe" }),
      userCtx(REQ1_ID),
      randomUUID(),
    ),
    appError(400, "invalid_field"),
  );
  await assert.rejects(
    releaseRoutes.decideReleaseRequestRoute(
      req("PATCH", "/api/releases/requests/:id", { decision: "approved" }),
      userCtx(MOD_ID),
      "zzz",
    ),
    appError(400, "invalid_id"),
  );
  assert.equal(pushes.length, 0);
});

test("the created release request answer carries no key material", async () => {
  const { key, title } = await searchOne({
    guid: "create-1",
    title: "Create One",
  });
  const res = await releaseRoutes.createReleaseRequestRoute(
    req("POST", "/api/releases/requests", { releaseKey: key }),
    userCtx(REQ1_ID),
  );
  assert.equal(res.status, 201);
  const text = await res.text();
  const body = JSON.parse(text) as {
    request: ReleaseRequestView;
    autoApproved?: boolean;
  };
  assert.equal(body.request.status, "pending");
  assert.equal(body.request.title, title);
  assert.equal(body.autoApproved, undefined);
  scrubProof(text);
  assert.ok(!text.includes("downloadUrl"));
});

// --- lifecycle: submit, decide, grab ---

test("a requester files a release pending and nothing is sent; duplicates are refused", async () => {
  const { key, title } = await searchOne({ guid: "file-1", title: "File One" });
  const { request } = await fileRelease(key);
  assert.equal(request.status, "pending");
  assert.equal(request.title, title);
  assert.equal(request.autoApproved, false);
  assert.equal(request.decidedAt, null);
  assert.equal(pushes.length, 0);
  assert.equal(seenWhisparrKeys.size, 0);
  await assert.rejects(fileRelease(key), appError(409, "request_exists"));
  assert.equal(pushes.length, 0);
});

test("only staff or the own-row grant can decide; nobody else can", async () => {
  const { key } = await searchOne({ guid: "decide-1" });
  const { request } = await fileRelease(key);
  // A stranger requester, the grant-less owner of the row, and the grant
  // holder on someone else's row are all refused.
  await assert.rejects(
    decide(REQ2_ID, request.id, "approved"),
    appError(403, "forbidden"),
  );
  await assert.rejects(
    decide(REQ1_ID, request.id, "approved"),
    appError(403, "forbidden"),
  );
  await assert.rejects(
    decide(GRANT_ID, request.id, "approved"),
    appError(403, "forbidden"),
  );
  assert.equal(pushes.length, 0);
  assert.equal(rowStatus(request.id).status, "pending");
});

test("staff approval grabs exactly once through Whisparr; a second decision is refused", async () => {
  const { key, title } = await searchOne({ guid: "grab-1", title: "Grab One" });
  const { request } = await fileRelease(key);
  const view = await decide(MOD_ID, request.id, "approved");
  assert.equal(view.status, "grabbed");
  assert.equal(view.detail, "Sent to Whisparr.");
  assert.equal(pushes.length, 1);
  const push = pushes[0]!;
  assert.equal(push.title, title);
  assert.equal(push.protocol, "torrent");
  assert.equal(typeof push.downloadUrl, "string");
  // The push never names the indexer: Whisparr 400s on names it does not host.
  assert.ok(!("indexer" in push));
  // Whisparr authenticated with its own key, not Prowlarr's.
  assert.ok(seenWhisparrKeys.has(WH_KEY));
  assert.ok(!seenWhisparrKeys.has(PW_KEY));
  await assert.rejects(
    decide(MOD_ID, request.id, "approved"),
    appError(409, "request_not_pending"),
  );
  assert.equal(pushes.length, 1);
});

test("an administrator's own filing sends at once as a human approval", async () => {
  const { key } = await searchOne({ guid: "admin-1" });
  const { request, autoApproved } = await fileRelease(key, OWNER_ID);
  assert.equal(autoApproved, false);
  assert.equal(request.autoApproved, false);
  assert.equal(request.status, "grabbed");
  assert.equal(pushes.length, 1);
  // Grabbed is a live intent: the same account cannot file it again.
  await assert.rejects(
    fileRelease(key, OWNER_ID),
    appError(409, "request_exists"),
  );
});

test("the auto-approve grant sends its own filing at once and marks it machine-approved", async () => {
  const { key } = await searchOne({ guid: "grant-1" });
  const { request, autoApproved } = await fileRelease(key, GRANT_ID);
  assert.equal(autoApproved, true);
  assert.equal(request.autoApproved, true);
  assert.equal(request.status, "grabbed");
  assert.equal(pushes.length, 1);
});

test("another account's approval of a taken release fails without a second push", async () => {
  const { key } = await searchOne({ guid: "taken-1" });
  const first = await fileRelease(key);
  await decide(MOD_ID, first.request.id, "approved");
  assert.equal(pushes.length, 1);
  // A second account may still file the same release; its approval cannot
  // send it again — the one-hold index turns it into a proven failure.
  const second = await fileRelease(key, REQ2_ID);
  assert.equal(second.request.status, "pending");
  const failed = await decide(MOD_ID, second.request.id, "approved");
  assert.equal(failed.status, "failed");
  assert.match(failed.detail ?? "", /already sent/i);
  assert.equal(pushes.length, 1);
});

test("declined and cancelled requests free the release again; strangers cannot cancel", async () => {
  const { key } = await searchOne({ guid: "free-1" });
  const filed = await fileRelease(key);
  const declined = await decide(MOD_ID, filed.request.id, "declined");
  assert.equal(declined.status, "declined");
  const refiled = await fileRelease(key);
  assert.equal(refiled.request.status, "pending");
  const cancelled = releaseRequests.cancelReleaseRequest(
    acct(REQ1_ID),
    refiled.request.id,
  );
  assert.equal(cancelled.status, "cancelled");
  const again = await fileRelease(key);
  assert.equal(again.request.status, "pending");

  // A stranger cannot even see another account's row to cancel it.
  assert.throws(
    () => releaseRequests.cancelReleaseRequest(acct(REQ2_ID), again.request.id),
    appError(404, "request_not_found"),
  );
});

// --- lifecycle: expired keys, delivery gate, cache loss ---

test("a release the server never returned cannot be filed, and a lost cache expires it", async () => {
  await assert.rejects(
    fileRelease("e".repeat(32)),
    appError(409, "release_expired"),
  );
  await assert.rejects(fileRelease("abc"), appError(400, "invalid_field"));
  assert.equal(
    releaseRequests.listReleaseRequests(acct(REQ1_ID), "mine").requests.length,
    0,
  );

  const { key } = await searchOne({ guid: "expire-1" });
  prowlarr.resetReleaseCache();
  await assert.rejects(fileRelease(key), appError(409, "release_expired"));
  assert.equal(
    releaseRequests.listReleaseRequests(acct(REQ1_ID), "mine").requests.length,
    0,
  );
});

test("delivery off refuses filings before any row exists", async () => {
  const { key } = await searchOne({ guid: "paused-1" });
  const paused = baseConfig();
  delete paused.whisparr!.delivery;
  storage.saveConfig(paused);
  await assert.rejects(fileRelease(key), appError(409, "delivery_disabled"));
  assert.equal(
    releaseRequests.listReleaseRequests(acct(REQ1_ID), "mine").requests.length,
    0,
  );
});

test("a pending request survives cache loss by re-resolving its recorded title", async () => {
  const { key, served } = await searchOne({
    guid: "survive-1",
    title: "Cache Survivor",
  });
  const { request } = await fileRelease(key);
  assert.equal(request.status, "pending");
  prowlarr.resetReleaseCache();
  upstream.searchRows = [served];
  const view = await decide(MOD_ID, request.id, "approved");
  assert.equal(view.status, "grabbed");
  assert.equal(pushes.length, 1);
});

test("an approval whose release vanished from search fails cleanly without a push", async () => {
  const { key } = await searchOne({
    guid: "vanished-1",
    title: "Vanished Release",
  });
  const { request } = await fileRelease(key);
  prowlarr.resetReleaseCache();
  upstream.searchRows = [];
  const view = await decide(MOD_ID, request.id, "approved");
  assert.equal(view.status, "failed");
  assert.match(view.detail ?? "", /no longer/);
  assert.equal(pushes.length, 0);
});

// --- lifecycle: push outcomes ---

test("a rejection records Whisparr's words with the echoed key scrubbed out", async () => {
  const { key } = await searchOne({ guid: "reject-1", title: "Reject One" });
  const { request } = await fileRelease(key);
  upstream.pushMode = "rejected";
  const view = await decide(MOD_ID, request.id, "approved");
  assert.equal(view.status, "rejected");
  assert.match(view.detail ?? "", /Refused: /);
  // Whisparr echoed the pushed download URL back; the key inside it is gone.
  assert.match(view.detail ?? "", /\[redacted\]/);
  scrubProof(view.detail ?? "");
  assert.equal(pushes.length, 1);
});

test("an upstream auth refusal is a proven non-send the account can retry", async () => {
  const { key } = await searchOne({ guid: "authfail-1" });
  const { request } = await fileRelease(key);
  upstream.pushMode = "unauthorized";
  const view = await decide(MOD_ID, request.id, "approved");
  assert.equal(view.status, "failed");
  assert.match(view.detail ?? "", /credentials/);
  scrubProof(view.detail ?? "");
  assert.equal(pushes.length, 1);
  // failed is not a live intent: the same account may file the release again.
  const retry = await fileRelease(key);
  assert.equal(retry.request.status, "pending");
});

test("a 500 push holds the release until settled, across duplicate submits and accounts", async () => {
  const { key } = await searchOne({ guid: "outage-1" });
  const { request } = await fileRelease(key);
  upstream.pushMode = "server-error";
  const view = await decide(MOD_ID, request.id, "approved");
  assert.equal(view.status, "unknown");
  assert.equal(pushes.length, 1);
  scrubProof(view.detail ?? "");
  // unknown is a live intent for the filer...
  await assert.rejects(fileRelease(key), appError(409, "request_exists"));
  // ...and for every other account: an approval cannot push a held release.
  const other = await fileRelease(key, REQ2_ID);
  const failed = await decide(MOD_ID, other.request.id, "approved");
  assert.equal(failed.status, "failed");
  assert.match(failed.detail ?? "", /already sent/i);
  assert.equal(pushes.length, 1);
});

test("a hung push lands on unknown and holds the release", async () => {
  const { key } = await searchOne({ guid: "hang-1" });
  const { request } = await fileRelease(key);
  upstream.pushMode = "hang";
  try {
    whisparr.setPushTimeoutForTest(150);
    const view = await decide(MOD_ID, request.id, "approved");
    assert.equal(view.status, "unknown");
    assert.equal(pushes.length, 1);
    await assert.rejects(fileRelease(key), appError(409, "request_exists"));
  } finally {
    whisparr.setPushTimeoutForTest(undefined);
  }
});

test("a garbage 200 reply lands on unknown and holds the release", async () => {
  const { key } = await searchOne({ guid: "garbage-1" });
  const { request } = await fileRelease(key);
  upstream.pushMode = "garbage";
  const view = await decide(MOD_ID, request.id, "approved");
  assert.equal(view.status, "unknown");
  assert.equal(pushes.length, 1);
  await assert.rejects(fileRelease(key), appError(409, "request_exists"));
});

// --- lifecycle: settling unknown rows ---

test("check settles an unknown row only after the window, for its owner or staff", async () => {
  const { key, title } = await searchOne({
    guid: "settle-1",
    title: "Settle One",
  });
  const { request } = await fileRelease(key);
  upstream.pushMode = "server-error";
  const unknown = await decide(MOD_ID, request.id, "approved");
  assert.equal(unknown.status, "unknown");
  // Too soon, even for the owner...
  await assert.rejects(
    releaseRequests.checkUnknownRelease(cfg(), acct(REQ1_ID), request.id),
    appError(409, "check_too_soon"),
  );
  // ...and a stranger cannot check another account's row at all.
  await assert.rejects(
    releaseRequests.checkUnknownRelease(cfg(), acct(REQ2_ID), request.id),
    appError(404, "request_not_found"),
  );
  backdateAttempt(request.id, 3 * 60_000);
  upstream.history = [{ sourceTitle: title, date: new Date().toISOString() }];
  const grabbed = await releaseRequests.checkUnknownRelease(
    cfg(),
    acct(REQ1_ID),
    request.id,
  );
  assert.equal(grabbed.status, "grabbed");
});

test("a clean history read settles failed and frees the release", async () => {
  const { key } = await searchOne({ guid: "clean-1" });
  const { request } = await fileRelease(key);
  upstream.pushMode = "server-error";
  await decide(MOD_ID, request.id, "approved");
  backdateAttempt(request.id, 3 * 60_000);
  upstream.history = [
    { sourceTitle: "something else", date: new Date().toISOString() },
  ];
  const settled = await releaseRequests.checkUnknownRelease(
    cfg(),
    acct(REQ1_ID),
    request.id,
  );
  assert.equal(settled.status, "failed");
  // failed frees the release: the same account may file it again.
  const refiled = await fileRelease(key);
  assert.equal(refiled.request.status, "pending");

  // Checking a live row is refused outright.
  await assert.rejects(
    releaseRequests.checkUnknownRelease(
      cfg(),
      acct(REQ1_ID),
      refiled.request.id,
    ),
    appError(409, "request_not_unknown"),
  );
});

test("boot recovery converts an interrupted send to unknown and keeps the hold until settled", async () => {
  const { key, title } = await searchOne({
    guid: "recover-1",
    title: "Recover One",
  });
  const { request } = await fileRelease(key);
  // Simulate the crash: the claim moved the row to grabbing, then the
  // process died before any outcome was recorded.
  storage
    .database()
    .prepare(
      "UPDATE release_requests SET status = 'grabbing', attempt_at = ?, updated_at = ? WHERE id = ?",
    )
    .run(Date.now() - 180_000, Date.now() - 180_000, request.id);
  assert.ok(releaseRequests.recoverReleaseGrabs() >= 1);
  assert.equal(rowStatus(request.id).status, "unknown");
  // The unknown hold still blocks a resubmit.
  await assert.rejects(fileRelease(key), appError(409, "request_exists"));
  // And the settled check still works on the recovered row.
  upstream.history = [{ sourceTitle: title, date: new Date().toISOString() }];
  const settled = await releaseRequests.checkUnknownRelease(
    cfg(),
    acct(REQ1_ID),
    request.id,
  );
  assert.equal(settled.status, "grabbed");
});

// --- listing scopes ---

test("listing scopes keep own rows private and widen for staff with names", async () => {
  const { key: key1 } = await searchOne({ guid: "list-1", title: "List One" });
  const { key: key2 } = await searchOne({ guid: "list-2", title: "List Two" });
  const one = await fileRelease(key1);
  const two = await fileRelease(key2, REQ2_ID);

  const mine = releaseRequests.listReleaseRequests(acct(REQ1_ID), "mine");
  assert.ok(
    mine.requests.some((entry) => entry.id === one.request.id),
    "mine shows the own row",
  );
  assert.ok(
    !mine.requests.some((entry) => entry.id === two.request.id),
    "mine never shows another account's row",
  );
  const mineText = JSON.stringify(mine);
  assert.ok(!mineText.includes("requestedBy"));
  assert.equal(mine.pendingApprovals, 0);

  assert.throws(
    () => releaseRequests.listReleaseRequests(acct(REQ1_ID), "all"),
    appError(403, "forbidden"),
  );
  assert.throws(
    () => releaseRequests.listReleaseRequests(acct(REQ1_ID), "pending"),
    appError(403, "forbidden"),
  );

  const all = releaseRequests.listReleaseRequests(acct(MOD_ID), "all");
  const pairs = all.requests.map(
    (entry) => `${entry.requestedById}:${entry.requestedBy}`,
  );
  assert.ok(pairs.includes(`${REQ1_ID}:Requester One`));
  assert.ok(pairs.includes(`${REQ2_ID}:Requester Two`));

  // A declined row leaves the pending scope but stays on the full one.
  await decide(MOD_ID, one.request.id, "declined");
  const pending = releaseRequests.listReleaseRequests(acct(MOD_ID), "pending");
  assert.ok(pending.requests.some((entry) => entry.id === two.request.id));
  assert.ok(!pending.requests.some((entry) => entry.id === one.request.id));
});

// --- two-approver race ---

test("two approvers racing one approval produce exactly one push", async () => {
  const { key } = await searchOne({ guid: "race-1" });
  const { request } = await fileRelease(key);
  const results = await Promise.allSettled([
    decide(MOD_ID, request.id, "approved"),
    decide(OWNER_ID, request.id, "approved"),
  ]);
  assert.equal(pushes.length, 1);
  let grabbedViews = 0;
  for (const result of results) {
    if (result.status === "fulfilled") {
      assert.equal(result.value.status, "grabbed");
      grabbedViews += 1;
    } else {
      assert.ok(
        appError(409, "request_not_pending")(result.reason),
        `unexpected rejection: ${String(result.reason)}`,
      );
    }
  }
  assert.equal(grabbedViews, 1);
});
