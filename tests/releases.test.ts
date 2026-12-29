// VELV-378 release suite: the optional Prowlarr connection, release search,
// and the grab-through-Whisparr lifecycle, exercised over the wire. One
// loopback HTTP server plays both upstreams — its /api/v1/* surface answers
// as Prowlarr, /api/v3/* as Whisparr — and storage runs on a throwaway data
// dir. Assertions read recorded requests and returned JSON only; no fetch
// stubs and no module patches.

import assert from "node:assert/strict";
import { test, before, after, beforeEach } from "node:test";
import { createHash, randomUUID } from "node:crypto";
import * as fc from "fast-check";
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
import {
  transmissionDraft,
  transmissionPatch,
  type TransmissionSettingsInfo,
} from "../src/lib/transmission-settings.ts";
import type { Fixture, FixtureHandler } from "./fixture.ts";
import { rmTempDir, testTempDir } from "./setup.ts";
import { REDACTED } from "../src/lib/redact.ts";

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

/** Every byte of s as a %XX escape — no raw key substring survives. */
const pct = (s: string): string =>
  [...s]
    .map((c) => `%${c.charCodeAt(0).toString(16).padStart(2, "0")}`)
    .join("");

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
const transmission = await import("../src/server/transmission.ts");
const releaseLib = await import("../src/lib/releases.ts");
const releaseRequests = await import("../src/server/release-requests.ts");
const whisparr = await import("../src/server/whisparr.ts");
const releaseRoutes =
  await import("../src/app/api/[...path]/routes/releases.ts");
const adminRoutes = await import("../src/app/api/[...path]/routes/admin.ts");
const registry = await import("../src/app/api/[...path]/registry.ts");
const { appError, pathOf, queryOf, sendBytes, sendJson, startFixture } =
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
  // The pages the /api/v3/history handler was asked for, in order: the
  // settlement tests pin how far the client paged.
  historyPages: [] as number[],
  // How the /dl/ torrent endpoint answers: the real bytes, a magnet
  // redirect, a 404, or 200 bytes that are not bencode.
  downloadMode: "ok" as "ok" | "magnet-redirect" | "notfound" | "garbage",
  // The Transmission RPC surface (VELV-413): a real 409 session handshake
  // and scripted add/progress answers. calls and sessionHeaders record
  // every RPC POST, the handshake attempt included.
  transmission: {
    rpcMode: "ok" as
      "ok" | "garbage" | "hang" | "server-error" | "unauthorized",
    session: "FIXTURE-SESSION-0",
    addMode: "added" as "added" | "duplicate" | "refused",
    refusedResult: "unrecognized info",
    // Overrides the hashString the torrent-add answer names; the fixture
    // cannot decode metainfo, so it answers the identity the test pins.
    addHash: undefined as string | undefined,
    torrents: new Map<
      string,
      {
        percentDone: number;
        status: number;
        error: number;
        errorString?: string;
      }
    >(),
    adds: [] as { method: string; args: Record<string, unknown> }[],
    gets: [] as { method: string; args: Record<string, unknown> }[],
    calls: [] as string[],
    sessionHeaders: [] as (string | null)[],
  },
};

const seenProwlarrKeys = new Set<string>();
const seenWhisparrKeys = new Set<string>();
const pushes: Record<string, unknown>[] = [];

// --- bencode: the fixture's torrent builder and the property oracle ---

type BencodeValue = number | string | BencodeList | BencodeDict;
// Deferred through interfaces: a recursive type alias circularly references
// itself here; interfaces do not.
interface BencodeList extends Array<BencodeValue> {}
interface BencodeDict {
  [key: string]: BencodeValue;
}

/** Minimal bencode encoder: dict/list/int/bytes with byte-wise sorted dict
 * keys, so the encoding is canonical. The fixture serves torrents built with
 * it, and the hash properties compare `torrentInfoHash` against SHA-1 over
 * exactly the bytes it produces. */
function be(value: BencodeValue): Uint8Array {
  const parts: Buffer[] = [];
  const encode = (v: BencodeValue): void => {
    if (typeof v === "number") {
      parts.push(Buffer.from(`i${v}e`, "latin1"));
      return;
    }
    if (typeof v === "string") {
      const bytes = Buffer.from(v, "utf8");
      parts.push(Buffer.from(`${bytes.length}:`, "latin1"), bytes);
      return;
    }
    if (Array.isArray(v)) {
      parts.push(Buffer.from("l", "latin1"));
      for (const entry of v) encode(entry);
      parts.push(Buffer.from("e", "latin1"));
      return;
    }
    const keys = Object.keys(v).sort((a, b) =>
      Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8")),
    );
    parts.push(Buffer.from("d", "latin1"));
    for (const key of keys) {
      encode(key);
      encode(v[key]!);
    }
    parts.push(Buffer.from("e", "latin1"));
  };
  encode(value);
  return new Uint8Array(Buffer.concat(parts));
}

/** The one torrent the fixture serves from /dl/: well-formed, so a grab
 * fetches real bytes whose info hash the tests compute independently. */
const TORRENT_A = {
  announce: "http://fixture.invalid/announce",
  comment: "velvarr fixture torrent",
  info: {
    name: "Fixture Torrent A",
    "piece length": 16384,
    // One 20-byte piece digest: shape, not content.
    pieces: "0123456789abcdefghij",
    length: 1_234_567,
  },
};
const TORRENT_A_BYTES = be(TORRENT_A);
/** TORRENT_A's info hash — the identity every BitTorrent client keys it by. */
const HASH_A = createHash("sha1").update(be(TORRENT_A.info)).digest("hex");
/** A second identity for magnet-only cases: a torrent this fixture never
 * holds as a file, so a magnet fallback proves itself by this hash alone. */
const HASH_B = "beef".repeat(10);

// Tests register special bytes per guid; an unregistered guid serves
// TORRENT_A — the default every search row's download link points at.
const torrentFiles = new Map<string, Uint8Array>();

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
    // Radarr-family paging (VELV-408): the server sorts by date and
    // applies page/pageSize, so page 1 is only the newest pageSize grabs.
    const query = queryOf(req.url ?? "");
    const page = Number(query.get("page") ?? "1") || 1;
    const pageSize = Number(query.get("pageSize") ?? "200") || 200;
    upstream.historyPages.push(page);
    const sorted = [...upstream.history].sort(
      (a, b) => Date.parse(b.date) - Date.parse(a.date),
    );
    return sendJson(res, 200, {
      records: sorted.slice((page - 1) * pageSize, page * pageSize),
      totalRecords: sorted.length,
      page,
      pageSize,
    });
  }
  if (path === "/transmission/rpc") {
    const t = upstream.transmission;
    let method = "unknown";
    let args: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      if (typeof parsed.method === "string") method = parsed.method;
      if (
        typeof parsed.arguments === "object" &&
        parsed.arguments !== null &&
        !Array.isArray(parsed.arguments)
      ) {
        args = parsed.arguments as Record<string, unknown>;
      }
    } catch {
      // A body that is not JSON names no RPC this fixture can script.
    }
    t.calls.push(method);
    const header = req.headers["x-transmission-session-id"];
    const carried = typeof header === "string" ? header : null;
    t.sessionHeaders.push(carried);
    const answer = (): void => {
      if (t.rpcMode === "unauthorized") {
        return sendJson(res, 401, {
          message: `Transmission auth refused ${PW_KEY}`,
        });
      }
      if (t.rpcMode === "server-error") {
        return sendJson(res, 500, { message: `Transmission broke ${PW_KEY}` });
      }
      if (t.rpcMode === "garbage") return sendJson(res, 200, { nope: true });
      // The real handshake: a request without the current session id draws
      // 409 plus the id, and the client must repeat the call carrying it.
      if (carried !== t.session) {
        res.statusCode = 409;
        res.setHeader("X-Transmission-Session-Id", t.session);
        res.end();
        return;
      }
      switch (method) {
        case "session-get":
          return sendJson(res, 200, {
            result: "success",
            arguments: { version: "4.0.6" },
          });
        case "torrent-add": {
          t.adds.push({ method, args });
          if (t.addMode === "refused") {
            // Transmission's own refusal words, verbatim.
            return sendJson(res, 200, { result: t.refusedResult });
          }
          const key =
            t.addMode === "duplicate" ? "torrent-duplicate" : "torrent-added";
          return sendJson(res, 200, {
            result: "success",
            arguments: { [key]: { hashString: t.addHash ?? HASH_A } },
          });
        }
        case "torrent-get": {
          t.gets.push({ method, args });
          const ids = Array.isArray(args.ids)
            ? args.ids.map(String).map((id) => id.toLowerCase())
            : [];
          const torrents = [...t.torrents.entries()]
            .filter(([hash]) => ids.includes(hash.toLowerCase()))
            .map(([hashString, spec]) => ({
              hashString,
              percentDone: spec.percentDone,
              status: spec.status,
              error: spec.error,
              ...(spec.errorString === undefined
                ? {}
                : { errorString: spec.errorString }),
            }));
          return sendJson(res, 200, {
            result: "success",
            arguments: { torrents },
          });
        }
        default:
          return sendJson(res, 200, { result: "success", arguments: {} });
      }
    };
    if (t.rpcMode === "hang") {
      // Withhold like a stuck upstream: the client's own timeout is the
      // thing under test, so the fixture must truly not answer in time.
      setTimeout(() => {
        try {
          answer();
        } catch {
          // The client gave up first.
        }
      }, 400);
      return;
    }
    answer();
    return;
  }
  if (path.startsWith("/dl/")) {
    const guid = path.slice("/dl/".length);
    switch (upstream.downloadMode) {
      case "notfound":
        return sendJson(res, 404, { message: `no such file ${PW_KEY}` });
      case "garbage":
        // An HTML error page answering 200: bencode validation must refuse
        // it before the bytes reach Transmission.
        return sendBytes(res, 200, "<html>no torrent here</html>", "text/html");
      case "magnet-redirect":
        // Prowlarr hands back a magnet pointer for this release.
        res.statusCode = 302;
        res.setHeader("Location", `magnet:?xt=urn:btih:${HASH_B}&dn=x`);
        res.end();
        return;
      default:
        return sendBytes(
          res,
          200,
          torrentFiles.get(guid) ?? TORRENT_A_BYTES,
          "application/x-bittorrent",
        );
    }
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

const TRANSMISSION_PASSWORD = "t".repeat(16);
/** A second password for a password-only edit: distinct from the stored
 * one, so the stored password provably got replaced. */
const TRANSMISSION_PASSWORD_NEW = "u".repeat(16);

/** The fixture's Transmission connection on the same loopback origin. */
function cfgWithTransmission(
  overrides: Partial<NonNullable<IntegrationConfig["transmission"]>> = {},
): IntegrationConfig {
  const config = baseConfig();
  config.transmission = {
    url: origin,
    username: "admin",
    password: TRANSMISSION_PASSWORD,
    downloadDir: "/downloads/velvarr",
    ...overrides,
  };
  return config;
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
  upstream.historyPages = [];
  seenProwlarrKeys.clear();
  seenWhisparrKeys.clear();
  pushes.length = 0;
  upstream.downloadMode = "ok";
  upstream.transmission.rpcMode = "ok";
  upstream.transmission.addMode = "added";
  upstream.transmission.refusedResult = "unrecognized info";
  upstream.transmission.addHash = undefined;
  upstream.transmission.torrents.clear();
  upstream.transmission.adds = [];
  upstream.transmission.gets = [];
  upstream.transmission.calls = [];
  upstream.transmission.sessionHeaders = [];
  torrentFiles.clear();
  // Session ids are module memory: forgetting them makes every test
  // exercise the 409 handshake from scratch.
  transmission.resetTransmissionSessions();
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

async function rowStatus(id: string): Promise<ReleaseRequestView> {
  const row = (
    await releaseRequests.listReleaseRequests(cfg(), acct(REQ1_ID), "mine")
  ).requests.find((entry) => entry.id === id);
  assert.ok(row, "request row must exist on the owner's list");
  return row;
}

function scrubProof(text: string): void {
  assert.ok(!text.includes(PW_KEY), "text carries the Prowlarr key");
}

/** The Transmission password is a stored secret like the Prowlarr key: no
 * surface may echo it. */
function scrubProofPassword(text: string): void {
  assert.ok(
    !text.includes(TRANSMISSION_PASSWORD),
    "text carries the Transmission password",
  );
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

test("a search row that echoes the Prowlarr key serves it nowhere", async () => {
  // Regression (VELV-406, validated in VELV-452): an upstream row can echo
  // the stored key in its display fields — raw in title and indexer,
  // percent-encoded in the info link. The served view and the filed
  // request's stored title must carry no form of the key.
  upstream.searchRows = [
    row({
      guid: "echo-key",
      title: `Echo release x?apikey=${PW_KEY}`,
      indexer: PW_KEY,
      infoUrl: `${origin}/info/echo?%61pikey%3D${pct(PW_KEY)}`,
    }),
    row({
      guid: "echo-key-walk",
      title: "Echo release walk",
      // One non-UTF-8 escape must not stop the key scan: the link hides
      // the key behind "%61pikey%3D" after a "%FF".
      infoUrl: `${origin}/info/echo?x=%FF&%61pikey%3D${pct(PW_KEY)}`,
    }),
    row({
      guid: "echo-key-fragments",
      // The key percent-encoded in 6-char fragments: no contiguous run of
      // it survives in the raw title, so only a decode-aware scrub sees it.
      title: `Echo release ${(PW_KEY.match(/.{1,6}/g) ?? [])
        .map(pct)
        .join("")}`,
    }),
    row({
      guid: "echo-key-mixed",
      // Raw run and encoded remainder at once: redacting the raw run alone
      // leaves the encoded part behind.
      title: `${PW_KEY.slice(0, 10)}${pct(PW_KEY.slice(10))}`,
    }),
  ];
  const { status, body, text } = await searchViaRoute("Echo release");
  assert.equal(status, 200);
  assert.equal(body.releases.length, 4);
  const served = body.releases[0]!;
  assert.equal(served.title, `Echo release x?apikey=${REDACTED}`);
  assert.equal(served.indexer, REDACTED);
  assert.equal(served.infoUrl, null, "a key-bearing info link is refused");
  scrubProof(text);
  // "p".repeat(32) percent-encodes to itself, so one scan covers both
  // spellings.
  assert.ok(!text.includes(PW_KEY), "wire carries the Prowlarr key");
  assert.equal(
    body.releases[1]!.infoUrl,
    null,
    "a malformed-escape key link is refused",
  );
  const servedFragments = body.releases[2]!;
  assert.equal(
    servedFragments.title,
    "Echo release [redacted]",
    "a fragment-encoded key title serves redacted",
  );
  assert.equal(
    body.releases[3]!.title,
    REDACTED,
    "a mixed raw-and-encoded key title serves redacted",
  );
  const filed = await fileRelease(served.key);
  assert.equal(filed.request.title, `Echo release x?apikey=${REDACTED}`);
  assert.equal(filed.request.indexer, REDACTED);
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

// --- Transmission connection (VELV-413): save, credential retention, status ---

test("the Transmission card saves credentials and the shape never echoes the password", async () => {
  const res = await adminRoutes.adminUpdateIntegrations(
    req("PATCH", "/api/admin/integrations", {
      transmissionUrl: `${origin}/`,
      transmissionUsername: "admin",
      transmissionPassword: TRANSMISSION_PASSWORD,
      transmissionDownloadDir: "/downloads/velvarr",
    }),
    adminCtx(),
  );
  assert.equal(res.status, 200);
  const text = await res.text();
  const body = JSON.parse(text) as {
    transmission: {
      url: string;
      username: string | null;
      downloadDir: string;
      passwordConfigured: boolean;
    } | null;
  };
  assert.deepEqual(body.transmission, {
    url: origin,
    username: "admin",
    downloadDir: "/downloads/velvarr",
    passwordConfigured: true,
  });
  scrubProof(text);
  scrubProofPassword(text);
  assert.deepEqual(cfg().transmission, {
    url: origin,
    username: "admin",
    password: TRANSMISSION_PASSWORD,
    downloadDir: "/downloads/velvarr",
  });

  // A blank-password save on the same origin and username keeps the stored
  // password: it can never be read back, so retention is the only way.
  const kept = await adminRoutes.adminUpdateIntegrations(
    req("PATCH", "/api/admin/integrations", {
      transmissionUrl: origin,
      transmissionUsername: "admin",
      transmissionPassword: "",
      transmissionDownloadDir: "/downloads/velvarr",
    }),
    adminCtx(),
  );
  const keptBody = (await kept.json()) as {
    transmission: { passwordConfigured: boolean };
  };
  assert.equal(keptBody.transmission.passwordConfigured, true);
  assert.equal(cfg().transmission?.password, TRANSMISSION_PASSWORD);

  // A username change without a password would silently drop the stored
  // one: refused, because it can never be recovered.
  await assert.rejects(
    adminRoutes.adminUpdateIntegrations(
      req("PATCH", "/api/admin/integrations", {
        transmissionUrl: origin,
        transmissionUsername: "other",
        transmissionDownloadDir: "/downloads/velvarr",
      }),
      adminCtx(),
    ),
    appError(400, "invalid_field"),
  );

  // An origin move without a password is refused the same way.
  await assert.rejects(
    adminRoutes.adminUpdateIntegrations(
      req("PATCH", "/api/admin/integrations", {
        transmissionUrl: "http://127.0.0.1:9091",
        transmissionDownloadDir: "/downloads/velvarr",
      }),
      adminCtx(),
    ),
    appError(400, "invalid_field"),
  );
  // Both refusals happened before any write: the save stands.
  assert.equal(cfg().transmission?.username, "admin");

  // A blank URL removes the connection; the shape answers null.
  const removed = await adminRoutes.adminUpdateIntegrations(
    req("PATCH", "/api/admin/integrations", { transmissionUrl: "" }),
    adminCtx(),
  );
  const removedBody = (await removed.json()) as { transmission: unknown };
  assert.equal(removedBody.transmission, null);
  assert.equal(cfg().transmission, undefined);
});

test("a saved Transmission edit with one changed field saves through transmissionPatch's body (VELV-438)", async () => {
  // A saved connection to edit: the state the card's first save leaves.
  const first = await adminRoutes.adminUpdateIntegrations(
    req("PATCH", "/api/admin/integrations", {
      transmissionUrl: `${origin}/`,
      transmissionUsername: "admin",
      transmissionPassword: TRANSMISSION_PASSWORD,
      transmissionDownloadDir: "/downloads/velvarr",
    }),
    adminCtx(),
  );
  assert.equal(first.status, 200);
  const firstBody = (await first.json()) as {
    transmission: TransmissionSettingsInfo;
  };
  const saved = firstBody.transmission;
  assert.ok(saved);

  // A directory-only edit rides in the client's real patch body: the url
  // and the download directory always travel, so the new directory is
  // stored and the url, username and password all stay.
  const dirDraft = {
    ...transmissionDraft(saved),
    downloadDir: "/downloads/b",
  };
  const dirRes = await adminRoutes.adminUpdateIntegrations(
    req("PATCH", "/api/admin/integrations", transmissionPatch(dirDraft, saved)),
    adminCtx(),
  );
  assert.equal(dirRes.status, 200);
  const dirText = await dirRes.text();
  scrubProof(dirText);
  scrubProofPassword(dirText);
  const dirBody = JSON.parse(dirText) as {
    transmission: {
      url: string;
      username: string | null;
      downloadDir: string;
      passwordConfigured: boolean;
    } | null;
  };
  assert.deepEqual(dirBody.transmission, {
    url: origin,
    username: "admin",
    downloadDir: "/downloads/b",
    passwordConfigured: true,
  });
  assert.deepEqual(cfg().transmission, {
    url: origin,
    username: "admin",
    password: TRANSMISSION_PASSWORD,
    downloadDir: "/downloads/b",
  });

  // A username-only edit is refused, never silently lost: the stored
  // password follows its origin and username only, and the save stands.
  // Later drafts read the freshly stored shape, like the editor does after
  // each save.
  assert.ok(dirBody.transmission);
  const fresh = dirBody.transmission;
  const userDraft = { ...transmissionDraft(fresh), username: "ops" };
  await assert.rejects(
    adminRoutes.adminUpdateIntegrations(
      req(
        "PATCH",
        "/api/admin/integrations",
        transmissionPatch(userDraft, saved),
      ),
      adminCtx(),
    ),
    appError(400, "invalid_field"),
  );
  assert.equal(cfg().transmission?.username, "admin");
  assert.equal(cfg().transmission?.downloadDir, "/downloads/b");

  // A password-only edit stores the typed password and keeps the rest: the
  // url and directory always ride, so the route never sees a lone password.
  const pwDraft = {
    ...transmissionDraft(fresh),
    password: TRANSMISSION_PASSWORD_NEW,
  };
  const pwRes = await adminRoutes.adminUpdateIntegrations(
    req("PATCH", "/api/admin/integrations", transmissionPatch(pwDraft, saved)),
    adminCtx(),
  );
  assert.equal(pwRes.status, 200);
  const pwText = await pwRes.text();
  assert.ok(
    !pwText.includes(TRANSMISSION_PASSWORD_NEW),
    "text carries the new Transmission password",
  );
  scrubProof(pwText);
  scrubProofPassword(pwText);
  assert.deepEqual(cfg().transmission, {
    url: origin,
    username: "admin",
    password: TRANSMISSION_PASSWORD_NEW,
    downloadDir: "/downloads/b",
  });
});

test("the Transmission status routes probe over the real 409 handshake", async () => {
  await adminRoutes.adminUpdateIntegrations(
    req("PATCH", "/api/admin/integrations", {
      transmissionUrl: origin,
      transmissionUsername: "admin",
      transmissionPassword: TRANSMISSION_PASSWORD,
      transmissionDownloadDir: "/downloads/velvarr",
    }),
    adminCtx(),
  );
  const res = await adminRoutes.adminTransmission(adminCtx());
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.deepEqual(JSON.parse(text), {
    configured: true,
    appName: "Transmission",
    version: "4.0.6",
  });
  scrubProof(text);
  scrubProofPassword(text);
  // The handshake ran for real: the first attempt carried no session id and
  // drew the 409, and the retry carried the id the fixture handed out.
  assert.deepEqual(upstream.transmission.calls, ["session-get", "session-get"]);
  assert.equal(upstream.transmission.sessionHeaders[0], null);
  assert.equal(upstream.transmission.sessionHeaders[1], "FIXTURE-SESSION-0");

  // A draft test probes the same way and persists nothing: storage still
  // holds the saved credentials.
  const before = JSON.stringify(cfg().transmission);
  const draft = await adminRoutes.adminTransmissionTest(
    req("POST", "/api/admin/transmission/test", {
      url: origin,
      username: "admin",
      password: TRANSMISSION_PASSWORD,
      downloadDir: "/downloads/velvarr",
    }),
    adminCtx(),
  );
  assert.equal(draft.status, 200);
  const draftText = await draft.text();
  assert.deepEqual(JSON.parse(draftText), {
    configured: true,
    appName: "Transmission",
    version: "4.0.6",
  });
  scrubProof(draftText);
  scrubProofPassword(draftText);
  assert.equal(JSON.stringify(cfg().transmission), before);

  // A blank draft URL answers unconfigured and touches no upstream.
  upstream.transmission.calls = [];
  upstream.transmission.sessionHeaders = [];
  const blank = await adminRoutes.adminTransmissionTest(
    req("POST", "/api/admin/transmission/test", { url: "" }),
    adminCtx(),
  );
  assert.deepEqual(await blank.json(), { configured: false });
  assert.equal(upstream.transmission.calls.length, 0);
});

// --- routes ---

test("release and admin-prowlarr routes declare the pinned admission", () => {
  const table = registry.routeTable();
  const releaseDefs = table.filter((def) => def.segments[0] === "releases");
  assert.deepEqual(
    releaseDefs.map((def) => `${def.method} /${def.segments.join("/")}`).sort(),
    [
      "GET /releases",
      "GET /releases/image/:ref",
      "GET /releases/requests",
      // The Discover rail's Refresh: drops the cached posterless verdicts.
      "POST /releases/match-refresh",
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
  // VELV-413: the Transmission status and draft-test routes pin the same
  // admin admission.
  const transmissionStatus = table.find(
    (def) =>
      def.method === "GET" && def.segments.join("/") === "admin/transmission",
  );
  assert.equal(transmissionStatus?.auth, "admin");
  const transmissionTest = table.find(
    (def) =>
      def.method === "POST" &&
      def.segments.join("/") === "admin/transmission/test",
  );
  assert.equal(transmissionTest?.auth, "admin");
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
  assert.equal((await rowStatus(request.id)).status, "pending");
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
    (await releaseRequests.listReleaseRequests(cfg(), acct(REQ1_ID), "mine"))
      .requests.length,
    0,
  );

  const { key } = await searchOne({ guid: "expire-1" });
  prowlarr.resetReleaseCache();
  await assert.rejects(fileRelease(key), appError(409, "release_expired"));
  assert.equal(
    (await releaseRequests.listReleaseRequests(cfg(), acct(REQ1_ID), "mine"))
      .requests.length,
    0,
  );
});

test("delivery off refuses filings before any row exists", async () => {
  const { key } = await searchOne({ guid: "paused-1" });
  const paused = baseConfig();
  delete paused.whisparr!.delivery;
  storage.saveConfig(paused);
  await assert.rejects(fileRelease(key), (err) => {
    assert.ok(appError(409, "delivery_disabled")(err), String(err));
    // Contract move (VELV-413): the gate is the combined one — either
    // grab target enables delivery — so the message names the missing
    // target, not Whisparr's delivery settings alone.
    assert.match((err as Error).message, /No grab target is configured/);
    return true;
  });
  assert.equal(
    (await releaseRequests.listReleaseRequests(cfg(), acct(REQ1_ID), "mine"))
      .requests.length,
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

test("a grab scrolled past the first history page still settles grabbed", async () => {
  // VELV-408: Whisparr pages its history server-side (200 grabs per page),
  // so a busy instance can push the matching grab past page 1. The check
  // must walk the pages: settling failed on a page-1 miss releases the
  // hold and invites a duplicate push.
  const { key, title } = await searchOne({
    guid: "history-page-1",
    title: "Paged Grab",
  });
  const { request } = await fileRelease(key);
  upstream.pushMode = "server-error";
  await decide(MOD_ID, request.id, "approved");
  const attemptAt = Date.now() - 3 * 60_000;
  backdateAttempt(request.id, 3 * 60_000);
  // A full first page of newer grabs; the matching grab sits one record
  // past it, dated just after the attempt (inside the 60 s grace window).
  upstream.history = [
    { sourceTitle: title, date: new Date(attemptAt + 1_000).toISOString() },
    ...Array.from({ length: 200 }, (_, i) => ({
      sourceTitle: `newer grab ${i}`,
      date: new Date(attemptAt + 2_000 + i).toISOString(),
    })),
  ];
  const settled = await releaseRequests.checkUnknownRelease(
    cfg(),
    acct(REQ1_ID),
    request.id,
  );
  assert.equal(settled.status, "grabbed");
  // Both pages were read; the fixture records each requested page.
  assert.deepEqual(upstream.historyPages, [1, 2]);
});

test("a history read that cannot finish keeps the row unknown", async () => {
  const { key } = await searchOne({ guid: "history-cap-1" });
  const { request } = await fileRelease(key);
  upstream.pushMode = "server-error";
  await decide(MOD_ID, request.id, "approved");
  backdateAttempt(request.id, 3 * 60_000);
  // More recent grabs than the check's page cap: the read never reaches a
  // record older than the attempt, so absence is unprovable. The row must
  // stay unknown and the hold must keep blocking a re-file.
  const attemptAt = Date.now() - 3 * 60_000;
  upstream.history = Array.from({ length: 10_200 }, (_, i) => ({
    sourceTitle: `filler grab ${i}`,
    date: new Date(attemptAt + i).toISOString(),
  }));
  await assert.rejects(
    releaseRequests.checkUnknownRelease(cfg(), acct(REQ1_ID), request.id),
    appError(502, "history_read_incomplete"),
  );
  assert.equal((await rowStatus(request.id)).status, "unknown");
  await assert.rejects(fileRelease(key), appError(409, "request_exists"));
  assert.equal(upstream.historyPages.length, 50);
});

test("a matching history record with an unreadable date keeps the row unknown", async () => {
  const { key, title } = await searchOne({
    guid: "history-date-1",
    title: "Bad Date Grab",
  });
  const { request } = await fileRelease(key);
  upstream.pushMode = "server-error";
  await decide(MOD_ID, request.id, "approved");
  backdateAttempt(request.id, 3 * 60_000);
  // The record names this release but cannot date itself, so neither
  // grabbed nor absent is provable: refuse the settlement.
  upstream.history = [{ sourceTitle: title, date: "not-a-date" }];
  await assert.rejects(
    releaseRequests.checkUnknownRelease(cfg(), acct(REQ1_ID), request.id),
    appError(502, "history_read_incomplete"),
  );
  assert.equal((await rowStatus(request.id)).status, "unknown");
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
  assert.equal((await rowStatus(request.id)).status, "unknown");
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

  const mine = await releaseRequests.listReleaseRequests(
    cfg(),
    acct(REQ1_ID),
    "mine",
  );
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

  await assert.rejects(
    releaseRequests.listReleaseRequests(cfg(), acct(REQ1_ID), "all"),
    appError(403, "forbidden"),
  );
  await assert.rejects(
    releaseRequests.listReleaseRequests(cfg(), acct(REQ1_ID), "pending"),
    appError(403, "forbidden"),
  );

  const all = await releaseRequests.listReleaseRequests(
    cfg(),
    acct(MOD_ID),
    "all",
  );
  const pairs = all.requests.map(
    (entry) => `${entry.requestedById}:${entry.requestedBy}`,
  );
  assert.ok(pairs.includes(`${REQ1_ID}:Requester One`));
  assert.ok(pairs.includes(`${REQ2_ID}:Requester Two`));

  // A declined row leaves the pending scope but stays on the full one.
  await decide(MOD_ID, one.request.id, "declined");
  const pending = await releaseRequests.listReleaseRequests(
    cfg(),
    acct(MOD_ID),
    "pending",
  );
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

// --- lifecycle: the Transmission grab target (VELV-413) ---

test("a Transmission grab sends the file, records the info hash, and never pushes Whisparr", async () => {
  storage.saveConfig(cfgWithTransmission());
  const { key, title } = await searchOne({ guid: "tx-1", title: "TX One" });
  const { request } = await fileRelease(key);
  const view = await decide(MOD_ID, request.id, "approved");
  assert.equal(view.status, "grabbed");
  assert.equal(view.detail, "Sent to Transmission.");
  assert.equal(view.target, "transmission");
  assert.equal(view.title, title);
  // Transmission wins the send: Whisparr never sees this release.
  assert.equal(pushes.length, 0);
  // One torrent-add over the real handshake, with the configured download
  // dir and the fetched file's bytes as metainfo.
  assert.deepEqual(upstream.transmission.calls, ["torrent-add", "torrent-add"]);
  assert.equal(upstream.transmission.sessionHeaders[0], null);
  assert.equal(upstream.transmission.sessionHeaders[1], "FIXTURE-SESSION-0");
  const add = upstream.transmission.adds[0]!;
  assert.equal(add.method, "torrent-add");
  assert.equal(add.args["download-dir"], "/downloads/velvarr");
  assert.equal(add.args.paused, false);
  assert.deepEqual(
    Buffer.from(String(add.args.metainfo), "base64"),
    Buffer.from(TORRENT_A_BYTES),
  );
  // The stored identity is the file's own info hash — SHA-1 over the exact
  // info dict bytes, computed here the way a BitTorrent client computes it.
  const stored = storage
    .database()
    .prepare("SELECT info_hash, target FROM release_requests WHERE id = ?")
    .get(request.id) as { info_hash: string | null; target: string | null };
  assert.equal(stored.target, "transmission");
  assert.equal(
    stored.info_hash,
    createHash("sha1").update(be(TORRENT_A.info)).digest("hex"),
  );
});

test("a duplicate add counts as grabbed: Transmission already had this torrent", async () => {
  storage.saveConfig(cfgWithTransmission());
  const { key } = await searchOne({ guid: "tx-dup-1" });
  const { request } = await fileRelease(key);
  upstream.transmission.addMode = "duplicate";
  const view = await decide(MOD_ID, request.id, "approved");
  assert.equal(view.status, "grabbed");
  assert.equal(view.detail, "Transmission already had this torrent.");
  assert.equal(view.target, "transmission");
  assert.equal(pushes.length, 0);
});

test("a proven refusal marks the row failed with Transmission's words", async () => {
  storage.saveConfig(cfgWithTransmission());
  const { key } = await searchOne({ guid: "tx-refused-1" });
  const { request } = await fileRelease(key);
  upstream.transmission.addMode = "refused";
  const view = await decide(MOD_ID, request.id, "approved");
  assert.equal(view.status, "failed");
  assert.match(view.detail ?? "", /unrecognized info/);
  scrubProof(view.detail ?? "");
  scrubProofPassword(view.detail ?? "");
  assert.equal(pushes.length, 0);
  // failed is settled: the same account may file the release again.
  const retry = await fileRelease(key);
  assert.equal(retry.request.status, "pending");
});

test("a lost add settles by the recorded hash, or frees the release as a proven non-send", async () => {
  storage.saveConfig(cfgWithTransmission());
  const { key } = await searchOne({ guid: "tx-settle-1" });
  const { request } = await fileRelease(key);
  // The add's answer never arrives: the client's own 50 ms deadline makes
  // the outcome honestly unknown.
  upstream.transmission.rpcMode = "hang";
  try {
    transmission.setTransmissionTimeoutForTest(50);
    const view = await decide(MOD_ID, request.id, "approved");
    assert.equal(view.status, "unknown");
    assert.match(view.detail ?? "", /not known/);
    assert.equal(pushes.length, 0);
  } finally {
    transmission.setTransmissionTimeoutForTest(undefined);
    upstream.transmission.rpcMode = "ok";
  }
  // The hash was recorded before the add was sent: even with the add's
  // outcome lost, the row carries the identity Check status settles by.
  const stored = storage
    .database()
    .prepare("SELECT info_hash, target FROM release_requests WHERE id = ?")
    .get(request.id) as { info_hash: string | null; target: string | null };
  assert.equal(stored.info_hash, HASH_A);
  assert.equal(stored.target, "transmission");
  await assert.rejects(fileRelease(key), appError(409, "request_exists"));

  // Transmission holds the torrent: Check status settles grabbed by the
  // hash alone, with one torrent-get for exactly that identity.
  backdateAttempt(request.id, 3 * 60_000);
  upstream.transmission.torrents.set(HASH_A, {
    status: 4,
    percentDone: 0.42,
    error: 0,
  });
  const grabbed = await releaseRequests.checkUnknownRelease(
    cfg(),
    acct(REQ1_ID),
    request.id,
  );
  assert.equal(grabbed.status, "grabbed");
  assert.equal(grabbed.detail, "Transmission has this torrent.");
  assert.equal(upstream.transmission.gets.length, 1);
  assert.deepEqual(upstream.transmission.gets[0]!.args.ids, [HASH_A]);

  // A second lost add Transmission does NOT hold settles failed and frees
  // the release for a retry.
  const second = await searchOne({ guid: "tx-settle-2" });
  const filed = await fileRelease(second.key);
  upstream.transmission.rpcMode = "hang";
  try {
    transmission.setTransmissionTimeoutForTest(50);
    const unknownView = await decide(MOD_ID, filed.request.id, "approved");
    assert.equal(unknownView.status, "unknown");
  } finally {
    transmission.setTransmissionTimeoutForTest(undefined);
    upstream.transmission.rpcMode = "ok";
  }
  backdateAttempt(filed.request.id, 3 * 60_000);
  // Transmission's answer this time: an empty torrent list, so the stored
  // hash proves nothing was ever taken.
  upstream.transmission.torrents.clear();
  const failed = await releaseRequests.checkUnknownRelease(
    cfg(),
    acct(REQ1_ID),
    filed.request.id,
  );
  assert.equal(failed.status, "failed");
  assert.equal(
    failed.detail,
    "Transmission does not have this torrent, so it is safe to request again.",
  );
  const retry = await fileRelease(second.key);
  assert.equal(retry.request.status, "pending");
});

test("an unknown row without a recorded hash settles failed without any RPC", async () => {
  storage.saveConfig(cfgWithTransmission());
  const { key } = await searchOne({ guid: "tx-neversent-1" });
  const { request } = await fileRelease(key);
  // A crash between the claim and the hash write: the row was claimed for
  // Transmission, then the process died before anything was sent — and
  // before the identity that would prove a send existed.
  storage
    .database()
    .prepare(
      "UPDATE release_requests SET status = 'unknown', target = 'transmission', attempt_at = ? WHERE id = ?",
    )
    .run(Date.now() - 3 * 60_000, request.id);
  const view = await releaseRequests.checkUnknownRelease(
    cfg(),
    acct(REQ1_ID),
    request.id,
  );
  assert.equal(view.status, "failed");
  assert.match(view.detail ?? "", /never sent/);
  assert.equal(view.target, "transmission");
  // Never sent means never asked: no RPC reached the fixture.
  assert.equal(upstream.transmission.calls.length, 0);
  assert.equal(pushes.length, 0);
});

test("a grabbed row's listing records and keeps Transmission's live transfer state", async () => {
  storage.saveConfig(cfgWithTransmission());
  const { key } = await searchOne({ guid: "tx-transfer-1" });
  const { request } = await fileRelease(key);
  await decide(MOD_ID, request.id, "approved");
  upstream.transmission.torrents.set(HASH_A, {
    status: 4,
    percentDone: 0.42,
    error: 0,
  });
  const list = await releaseRequests.listReleaseRequests(
    cfg(),
    acct(REQ1_ID),
    "mine",
  );
  const view = list.requests.find((entry) => entry.id === request.id)!;
  assert.equal(view.status, "grabbed");
  assert.equal(view.target, "transmission");
  assert.deepEqual(view.transfer, { state: "downloading", percent: 42 });
  // The observed state is persisted, not just shown.
  const stored = storage
    .database()
    .prepare(
      "SELECT transfer_state, transfer_percent, transfer_error FROM release_requests WHERE id = ?",
    )
    .get(request.id) as {
    transfer_state: string | null;
    transfer_percent: number | null;
    transfer_error: string | null;
  };
  assert.equal(stored.transfer_state, "downloading");
  assert.equal(stored.transfer_percent, 42);
  assert.equal(stored.transfer_error, null);

  // Transmission becomes unreachable: the listing still answers, and the
  // row keeps the last recorded state — progress is never faked, never
  // cleared.
  storage.saveConfig({
    ...cfgWithTransmission(),
    transmission: {
      url: "http://127.0.0.1:9",
      username: "admin",
      password: TRANSMISSION_PASSWORD,
      downloadDir: "/downloads/velvarr",
    },
  });
  const degraded = await releaseRequests.listReleaseRequests(
    cfg(),
    acct(REQ1_ID),
    "mine",
  );
  const degradedView = degraded.requests.find(
    (entry) => entry.id === request.id,
  )!;
  assert.deepEqual(degradedView.transfer, {
    state: "downloading",
    percent: 42,
  });
});

test("Transmission's own error words become the row's transfer state", async () => {
  storage.saveConfig(cfgWithTransmission());
  const { key } = await searchOne({ guid: "tx-transfer-error-1" });
  const { request } = await fileRelease(key);
  await decide(MOD_ID, request.id, "approved");
  upstream.transmission.torrents.set(HASH_A, {
    status: 0,
    percentDone: 0,
    error: 3,
    errorString: "Unregistered torrent",
  });
  const list = await releaseRequests.listReleaseRequests(
    cfg(),
    acct(REQ1_ID),
    "mine",
  );
  const view = list.requests.find((entry) => entry.id === request.id)!;
  assert.deepEqual(view.transfer, {
    state: "error",
    percent: 0,
    error: "Unregistered torrent",
  });
  const stored = storage
    .database()
    .prepare("SELECT transfer_error FROM release_requests WHERE id = ?")
    .get(request.id) as { transfer_error: string | null };
  assert.equal(stored.transfer_error, "Unregistered torrent");
});

test("a magnet pointer wins when the torrent file is a redirect or missing", async () => {
  storage.saveConfig(cfgWithTransmission());
  const magnet = `magnet:?xt=urn:btih:${HASH_B}&dn=x`;
  // Prowlarr 302s the file to a magnet URI: the pointer is the torrent.
  upstream.downloadMode = "magnet-redirect";
  const redirected = await searchOne({
    guid: "tx-magnet-1",
    magnetUrl: magnet,
  });
  const first = await fileRelease(redirected.key);
  const grabbed = await decide(MOD_ID, first.request.id, "approved");
  assert.equal(grabbed.status, "grabbed");
  assert.equal(grabbed.detail, "Sent to Transmission.");
  const add = upstream.transmission.adds[0]!;
  assert.equal(add.args.filename, magnet);
  assert.ok(!("metainfo" in add.args));
  const stored = storage
    .database()
    .prepare("SELECT info_hash FROM release_requests WHERE id = ?")
    .get(first.request.id) as { info_hash: string | null };
  assert.equal(stored.info_hash, HASH_B);
  assert.equal(pushes.length, 0);

  // A dead file link falls back to the magnet the same way.
  upstream.downloadMode = "notfound";
  upstream.transmission.adds = [];
  const missing = await searchOne({ guid: "tx-magnet-2", magnetUrl: magnet });
  const second = await fileRelease(missing.key);
  const grabbedAgain = await decide(MOD_ID, second.request.id, "approved");
  assert.equal(grabbedAgain.status, "grabbed");
  assert.equal(upstream.transmission.adds[0]!.args.filename, magnet);
  assert.ok(!("metainfo" in upstream.transmission.adds[0]!.args));
  const storedAgain = storage
    .database()
    .prepare("SELECT info_hash FROM release_requests WHERE id = ?")
    .get(second.request.id) as { info_hash: string | null };
  assert.equal(storedAgain.info_hash, HASH_B);
});

test("a download link off the Prowlarr origin is never fetched; the magnet or nothing wins", async () => {
  storage.saveConfig(cfgWithTransmission());
  const magnet = `magnet:?xt=urn:btih:${HASH_B}`;
  // With a magnet present, the refused fetch falls back to it.
  const withMagnet = await searchOne({
    guid: "tx-foreign-1",
    downloadUrl: `https://evil.example/dl/file.torrent?apikey=${PW_KEY}`,
    magnetUrl: magnet,
  });
  const first = await fileRelease(withMagnet.key);
  const grabbed = await decide(MOD_ID, first.request.id, "approved");
  assert.equal(grabbed.status, "grabbed");
  assert.equal(upstream.transmission.adds[0]!.args.filename, magnet);
  const stored = storage
    .database()
    .prepare("SELECT info_hash FROM release_requests WHERE id = ?")
    .get(first.request.id) as { info_hash: string | null };
  assert.equal(stored.info_hash, HASH_B);

  // Without a magnet, the refused link is a proven non-send: nothing was
  // handed to Transmission, and no request left for the foreign host.
  upstream.transmission.adds = [];
  upstream.transmission.calls = [];
  const withoutMagnet = await searchOne({
    guid: "tx-foreign-2",
    downloadUrl: `https://evil.example/dl/file.torrent?apikey=${PW_KEY}`,
  });
  const second = await fileRelease(withoutMagnet.key);
  const failed = await decide(MOD_ID, second.request.id, "approved");
  assert.equal(failed.status, "failed");
  // The refused fetch names its real cause now (the row used to claim the
  // release had no usable torrent file at all); the proven non-send is
  // unchanged.
  assert.match(
    failed.detail ?? "",
    /download link does not point at the configured Prowlarr/,
  );
  assert.match(failed.detail ?? "", /No magnet link to fall back on/);
  scrubProof(failed.detail ?? "");
  assert.equal(upstream.transmission.adds.length, 0);
  assert.equal(upstream.transmission.calls.length, 0);
});

test("a failed torrent fetch with no magnet names the real cause", async () => {
  storage.saveConfig(cfgWithTransmission());
  // Prowlarr 404s the torrent file and the release carries no magnet: the
  // row must name the 404, not claim the release has no torrent file.
  upstream.downloadMode = "notfound";
  const missing = await searchOne({
    guid: "tx-notfound-1",
    downloadUrl: `${origin}/dl/tx-notfound-1?apikey=${PW_KEY}`,
  });
  const filed = await fileRelease(missing.key);
  const failed = await decide(MOD_ID, filed.request.id, "approved");
  assert.equal(failed.status, "failed");
  assert.match(
    failed.detail ?? "",
    /Prowlarr reported HTTP 404 for the torrent file/,
  );
  assert.match(failed.detail ?? "", /No magnet link to fall back on/);
  scrubProof(failed.detail ?? "");
  assert.equal(upstream.transmission.adds.length, 0);
});

test("a rejected row does not hold its release: the same release can be grabbed again", async () => {
  // Whisparr-only config: the rejection path rows decided before
  // Transmission existed went through.
  const { key } = await searchOne({ guid: "tx-rejected-1" });
  const first = await fileRelease(key);
  upstream.pushMode = "rejected";
  const rejected = await decide(MOD_ID, first.request.id, "approved");
  assert.equal(rejected.status, "rejected");
  assert.equal(pushes.length, 1);
  // rejected is settled: it holds neither the account nor the release. The
  // hold indexes exclude it, so the next grab of the same release sends
  // again instead of failing with the claim-lost refusal.
  const again = await fileRelease(key);
  assert.equal(again.request.status, "pending");
  upstream.pushMode = "approved";
  const grabbed = await decide(MOD_ID, again.request.id, "approved");
  assert.equal(grabbed.status, "grabbed");
  assert.equal(grabbed.detail, "Sent to Whisparr.");
  assert.equal(grabbed.target, "whisparr");
  assert.equal(pushes.length, 2);
});

test("grabEnabled follows the targets: Transmission alone is enough, neither is not", async () => {
  // Transmission configured, Whisparr removed entirely: still grabbable.
  const transmissionOnly = cfgWithTransmission();
  delete transmissionOnly.whisparr;
  const withTx = await searchViaRoute("query", transmissionOnly);
  assert.equal(withTx.body.configured, true);
  assert.equal(withTx.body.grabEnabled, true);
  // Neither target: Prowlarr still searches, but nothing can be grabbed.
  const neither = baseConfig();
  delete neither.whisparr;
  const off = await searchViaRoute("query", neither);
  assert.equal(off.body.configured, true);
  assert.equal(off.body.grabEnabled, false);
});

// --- lifecycle: the grab target follows the release protocol (VELV-442) ---

test("a usenet release goes to Whisparr even when Transmission is configured", async () => {
  storage.saveConfig(cfgWithTransmission());
  // The download link serves NZB bytes, exactly the shape a real usenet
  // result hands out; a torrent client cannot read them.
  torrentFiles.set(
    "us-tx-1",
    Buffer.from('<?xml version="1.0"?><nzb><file>&</file></nzb>', "utf8"),
  );
  const { key } = await searchOne({
    guid: "us-tx-1",
    title: "Usenet One",
    protocol: "usenet",
  });
  const { request } = await fileRelease(key);
  const view = await decide(MOD_ID, request.id, "approved");
  // Whisparr takes the send; Transmission never sees this release.
  assert.equal(view.status, "grabbed");
  assert.equal(view.detail, "Sent to Whisparr.");
  assert.equal(view.target, "whisparr");
  assert.equal(pushes.length, 1);
  assert.deepEqual(upstream.transmission.calls, []);
  const stored = storage
    .database()
    .prepare("SELECT target, info_hash FROM release_requests WHERE id = ?")
    .get(request.id) as { target: string | null; info_hash: string | null };
  // The re-point is recorded, so a held outcome later settles against
  // Whisparr's history, not Transmission's torrent list.
  assert.equal(stored.target, "whisparr");
  assert.equal(stored.info_hash, null);
});

test("Transmission alone cannot take a usenet release: the row fails with a named reason", async () => {
  const transmissionOnly = cfgWithTransmission();
  delete transmissionOnly.whisparr;
  storage.saveConfig(transmissionOnly);
  torrentFiles.set("us-tx-2", Buffer.from("<nzb></nzb>", "utf8"));
  const { key } = await searchOne({
    guid: "us-tx-2",
    title: "Usenet Two",
    protocol: "usenet",
  });
  const { request } = await fileRelease(key);
  const view = await decide(MOD_ID, request.id, "approved");
  assert.equal(view.status, "failed");
  assert.equal(view.detail, "Transmission cannot download usenet releases.");
  // Nothing was sent anywhere: the claim names Transmission and no push
  // or RPC ever ran.
  assert.equal(view.target, "transmission");
  assert.equal(pushes.length, 0);
  assert.deepEqual(upstream.transmission.calls, []);
});

test("no surface of the transmission flow carries a secret or the key-carrying URL", async () => {
  storage.saveConfig(cfgWithTransmission());
  // The search surface.
  upstream.searchRows = [row({ guid: "tx-secrets-1", title: "Secrets One" })];
  const search = await searchViaRoute("query");
  scrubProof(search.text);
  scrubProofPassword(search.text);
  const key = search.body.releases[0]!.key;
  // The created request answer and the listing surface, grabbed row included.
  const filed = await fileRelease(key);
  const createdText = JSON.stringify(filed);
  scrubProof(createdText);
  scrubProofPassword(createdText);
  await decide(MOD_ID, filed.request.id, "approved");
  upstream.transmission.torrents.set(HASH_A, {
    status: 4,
    percentDone: 0.42,
    error: 0,
  });
  const listed = await releaseRequests.listReleaseRequests(
    cfg(),
    acct(MOD_ID),
    "all",
  );
  const listText = JSON.stringify(listed);
  scrubProof(listText);
  scrubProofPassword(listText);
  // The unknown-and-check surface: the settle answer is scrubbed too.
  const second = await searchOne({ guid: "tx-secrets-2" });
  const held = await fileRelease(second.key);
  upstream.transmission.rpcMode = "hang";
  try {
    transmission.setTransmissionTimeoutForTest(50);
    await decide(MOD_ID, held.request.id, "approved");
  } finally {
    transmission.setTransmissionTimeoutForTest(undefined);
    upstream.transmission.rpcMode = "ok";
  }
  backdateAttempt(held.request.id, 3 * 60_000);
  const checked = await releaseRequests.checkUnknownRelease(
    cfg(),
    acct(REQ1_ID),
    held.request.id,
  );
  const checkText = JSON.stringify(checked);
  scrubProof(checkText);
  scrubProofPassword(checkText);
  // The proven-failure detail carrying Transmission's own words.
  upstream.transmission.addMode = "refused";
  const third = await searchOne({ guid: "tx-secrets-3" });
  const refused = await fileRelease(third.key);
  const failed = await decide(MOD_ID, refused.request.id, "approved");
  const failedText = JSON.stringify(failed);
  scrubProof(failedText);
  scrubProofPassword(failedText);
  // The admin surfaces: saved shape, status probe, draft test.
  upstream.transmission.addMode = "added";
  const shape = await adminRoutes.adminUpdateIntegrations(
    req("PATCH", "/api/admin/integrations", {
      transmissionUrl: origin,
      transmissionUsername: "admin",
      transmissionPassword: TRANSMISSION_PASSWORD,
      transmissionDownloadDir: "/downloads/velvarr",
    }),
    adminCtx(),
  );
  const shapeText = await shape.text();
  scrubProof(shapeText);
  scrubProofPassword(shapeText);
  const status = await adminRoutes.adminTransmission(adminCtx());
  const statusText = await status.text();
  scrubProof(statusText);
  scrubProofPassword(statusText);
  const draft = await adminRoutes.adminTransmissionTest(
    req("POST", "/api/admin/transmission/test", {
      url: origin,
      username: "admin",
      password: TRANSMISSION_PASSWORD,
      downloadDir: "/downloads/velvarr",
    }),
    adminCtx(),
  );
  const draftText = await draft.text();
  scrubProof(draftText);
  scrubProofPassword(draftText);
});

// --- property tests (fast-check, fixed seed 42 per property) ---

// Latin1-safe alphabet: every generated byte is one UTF-8 code unit, so the
// encoder's length prefixes and the scanner's byte reads agree exactly.
const BENCODE_ALPHABET =
  "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 _-.!/";
const arbitraryBencodeBytes = fc
  .array(fc.nat(BENCODE_ALPHABET.length - 1), { minLength: 0, maxLength: 64 })
  .map((indexes) => indexes.map((i) => BENCODE_ALPHABET[i]!).join(""));

const { value: arbBencodeValue } = fc.letrec(
  (tie): { value: fc.Arbitrary<BencodeValue> } => ({
    value: fc.oneof(
      fc.integer({ min: -(2 ** 31), max: 2 ** 31 }),
      arbitraryBencodeBytes,
      // tie() is untyped in fast-check 4.x; the casts keep the recursion
      // inside BencodeValue for the oneof's inferred type.
      fc.array(tie("value") as fc.Arbitrary<BencodeValue>, { maxLength: 6 }),
      fc.dictionary(
        arbitraryBencodeBytes,
        tie("value") as fc.Arbitrary<BencodeValue>,
        { maxKeys: 6 },
      ),
    ),
  }),
);

/** An info dict: the only shape torrentInfoHash accepts at the top level,
 * because every BitTorrent info value is a dict. */
const arbInfoDict = fc.dictionary(arbitraryBencodeBytes, arbBencodeValue, {
  maxKeys: 8,
});

test("property: torrentInfoHash hashes the exact info bytes of a well-formed torrent", () => {
  // Oracle: SHA-1 over be(info) computed here, never via the module under
  // test, reached through generated torrent structure.
  fc.assert(
    fc.property(arbInfoDict, (info) => {
      const bytes = be({ announce: "http://fixture.invalid/announce", info });
      const expected = createHash("sha1").update(be(info)).digest("hex");
      assert.equal(transmission.torrentInfoHash(bytes), expected);
    }),
    { seed: 42, numRuns: 150 },
  );
});

test("property: a truncated torrent is null or the exact hash, never a throw", () => {
  fc.assert(
    fc.property(
      arbInfoDict,
      fc.integer({ min: 0, max: 4096 }),
      (info, cutRaw) => {
        const bytes = be({ announce: "x", info });
        const truncated = bytes.subarray(0, Math.min(cutRaw, bytes.length));
        const result = transmission.torrentInfoHash(truncated);
        const expected = createHash("sha1").update(be(info)).digest("hex");
        assert.ok(
          result === null || result === expected,
          `unexpected result ${String(result)}`,
        );
      },
    ),
    { seed: 42, numRuns: 150 },
  );
});

test("property: torrentInfoHash survives arbitrary bytes without throwing", () => {
  // Oracle: total function — every input answers null or a 40-hex hash.
  fc.assert(
    fc.property(fc.uint8Array({ minLength: 0, maxLength: 512 }), (bytes) => {
      let result: string | null;
      try {
        result = transmission.torrentInfoHash(bytes);
      } catch (err) {
        return assert.fail(`threw on ${String(err)}`);
      }
      assert.ok(
        result === null || /^[0-9a-f]{40}$/.test(result),
        `unexpected result ${String(result)}`,
      );
    }),
    { seed: 42, numRuns: 150 },
  );
});

test("property: magnetInfoHash round-trips 40-hex btih values, case-mixed", () => {
  const mixedHex = fc
    .stringMatching(/^[0-9a-f]{40}$/)
    .map((hex) =>
      [...hex].map((ch, i) => (i % 2 === 0 ? ch.toUpperCase() : ch)).join(""),
    );
  fc.assert(
    fc.property(mixedHex, (hex) => {
      const magnet = `magnet:?xt=urn:btih:${hex}&dn=Fixture&tr=http://fixture.invalid/announce`;
      assert.equal(transmission.magnetInfoHash(magnet), hex.toLowerCase());
    }),
    { seed: 42, numRuns: 150 },
  );
});

test("property: magnetInfoHash decodes base32 btih values to the same hex", () => {
  // Independent oracle: RFC 4648 base32 decode computed here, not via the
  // module under test.
  const base32ToHex = (value: string): string => {
    const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    let acc = 0;
    let bits = 0;
    const out: number[] = [];
    for (const ch of value.toUpperCase()) {
      acc = (acc << 5) | ALPHABET.indexOf(ch);
      bits += 5;
      if (bits >= 8) {
        out.push((acc >>> (bits - 8)) & 0xff);
        bits -= 8;
      }
    }
    return out.map((b) => b.toString(16).padStart(2, "0")).join("");
  };
  const mixedBase32 = fc
    .stringMatching(/^[a-z2-7]{32}$/)
    .map((value) =>
      [...value].map((ch, i) => (i % 3 === 0 ? ch.toUpperCase() : ch)).join(""),
    );
  fc.assert(
    fc.property(mixedBase32, (value) => {
      assert.equal(
        transmission.magnetInfoHash(`magnet:?xt=urn:btih:${value}`),
        base32ToHex(value),
      );
    }),
    { seed: 42, numRuns: 150 },
  );
});

test("property: magnetInfoHash rejects everything that is not a btih magnet", () => {
  fc.assert(
    fc.property(fc.string({ maxLength: 120 }), (junk) => {
      // A generated string that happens to be a real magnet is outside this
      // property's scope; every other string must answer null.
      if (junk.toLowerCase().startsWith("magnet:")) return;
      assert.equal(transmission.magnetInfoHash(junk), null);
    }),
    { seed: 42, numRuns: 150 },
  );
});
