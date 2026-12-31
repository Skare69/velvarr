// API regression tests: privilege, CSRF, session, library denial, outage honesty.
// Runs handlers directly against local fixture servers. No real network, no real providers.
import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
  type Server,
} from "node:http";
import {
  closeSync,
  existsSync,
  fstatSync,
  futimesSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { rmTempDir, testTempDir } from "./setup.ts";
import { Buffer } from "node:buffer";
import { Readable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  fetchProviderArtwork,
  resetMetaCache,
} from "../src/server/providers.ts";
import sharp from "sharp";
import {
  artworkStoreStateForTest,
  setArtworkStoreBudgetForTest,
} from "../src/server/artwork-store.ts";
import {
  UPSTREAM_ACTIVITY_SERVICES,
  catalogImageUrl,
  normalizeFacetName,
} from "../src/lib/contracts.ts";
import type {
  Account,
  IntegrationConfig,
  ProviderCheck,
} from "../src/lib/contracts.ts";
import type {
  DuplicateMoviesResponse,
  RateLimitsSnapshot,
  TpdbMergeRequest,
  TpdbMergeResponse,
} from "../src/lib/contracts.ts";
import type {
  DiscordCheck,
  DiscordSettingsInfo,
} from "../src/lib/discord-settings.ts";
import {
  DISCOVER_CACHE_TTL_MS,
  releasesCacheKey,
} from "../src/server/discovery.ts";
import {
  clearDiscoverCache,
  database,
  FOLLOW_CAP_PER_ACCOUNT,
  FOLLOW_IMAGE_URL_MAX,
  followPerformer,
  getDiscoverCache,
  getConfig,
  getMovieMerge,
  OPEN_REQUEST_CAP,
  putDiscoverCache,
  saveConfig,
  unfollowPerformer,
  getTpdbMergeSubmission,
  recordTpdbMergeSubmission,
  revokeSession,
} from "../src/server/storage.ts";
import { mergeMovies } from "../src/server/movie-merge.ts";
import { runDueWork } from "../src/server/acquisition.ts";
import { resetSweepCache } from "../src/server/jellyfin.ts";
import { resetMovieListCache } from "../src/server/whisparr.ts";
import { resetUpdateCache } from "../src/server/update.ts";
import { resetLoginBuckets } from "../src/server/security.ts";
import { AppError } from "../src/server/http.ts";
import { REQUEST_PAGE_MAX, REQUEST_PAGE_SIZE } from "../src/lib/decisions.ts";
import type {
  AuthContext,
  RouteDef,
} from "../src/app/api/[...path]/admission.ts";
import {
  ARTWORK_BURST,
  PRELOAD_BURST,
  PRELOAD_REFILL_PER_MINUTE,
  RATE_BUCKETS_CAP,
  RATE_BURST,
  RATE_REFILL_PER_MINUTE,
  chargeRateBudget,
  resetRateBuckets,
  resetSessionCache,
} from "../src/app/api/[...path]/admission.ts";
import { routes as catalogRoutes } from "../src/app/api/[...path]/routes/catalog.ts";
import { BULK_SCAN_PAGES } from "../src/app/api/[...path]/routes/requests.ts";
import { routeTable } from "../src/app/api/[...path]/registry.ts";
import { allowArtworkFixture, appError } from "./fixture.ts";
import * as fc from "fast-check";
import { BODY_LIMIT_BYTES, readJson } from "../src/app/api/[...path]/parse.ts";

test("route tables never shadow: every request shape matches at most one def", () => {
  const all: RouteDef[] = routeTable();
  // Exact match semantics (method + segment count + literal/:param) make the
  // fold order irrelevant ONLY if no two defs can match the same request. A
  // param at position i makes any other def with that method+length a
  // conflict — the param would swallow its literal depending on fold order.
  const shadow = (a: RouteDef, b: RouteDef): boolean =>
    a.method === b.method &&
    a.segments.length === b.segments.length &&
    a.segments.every(
      (pat, i) =>
        pat.startsWith(":") ||
        b.segments[i]!.startsWith(":") ||
        pat === b.segments[i],
    );
  for (let i = 0; i < all.length; i++) {
    for (let j = i + 1; j < all.length; j++) {
      assert.ok(
        !shadow(all[i]!, all[j]!),
        `${all[i]!.method} [${all[i]!.segments}] is shadowed by ${all[j]!.method} [${all[j]!.segments}]`,
      );
    }
  }
  // The whole pre-session surface: exactly these routes answer without
  // admission, nothing else.
  const open = all
    .filter((r) => r.auth === "open")
    .map((r) => `${r.method} /${r.segments.join("/")}`)
    .sort();
  // GET /update joined the pre-session surface: the login screen's credit
  // needs the release chip before any account exists.
  assert.deepEqual(open, [
    "GET /health",
    "GET /status",
    "GET /update",
    "POST /login",
    "POST /logout",
    "POST /setup",
    "POST /setup/inspect",
  ]);
});

// Isolated environment BEFORE importing route/storage modules.
const apiDataDir = testTempDir("velvarr-api-test-");
process.env.VELVARR_DATA_DIR = apiDataDir;
process.env.VELVARR_SECRET_KEY = "ab".repeat(32);
process.env.VELVARR_SETUP_SECRET = "setup-secret-".repeat(4);
process.env.VELVARR_ORIGIN = "http://127.0.0.1:5577";
delete process.env.TPDB_API_TOKEN;
delete process.env.STASHDB_API_KEY;

const ORIGIN = process.env.VELVARR_ORIGIN;

// --- fixture identities (32-hex Jellyfin-style IDs) ---

const SERVER_ID = "c".repeat(32);
const OWNER_ID = "d".repeat(32);
const MEMBER_ID = "e".repeat(32);
const MEMBER2_ID = "4".repeat(32);
const DISABLED_ID = "f0".repeat(16);
const OUTSIDER_ID = "6".repeat(32);
const NOGRANT_ID = "7".repeat(32);
const MOVIES_LIB = "a".repeat(32);
const SHOWS_LIB = "b".repeat(32);
const ITEM_MOVIE = "1".repeat(32);
const ITEM_SHOW = "2".repeat(32);
const TPDB_MOVIE = "2a2b3c4d-0000-0000-0000-000000000001";
const TPDB_MOVIE2 = "2a2b3c4d-0000-0000-0000-000000000002";
const TPDB_MOVIE3 = "2a2b3c4d-0000-0000-0000-000000000003";
const TPDB_MOVIE4 = "2a2b3c4d-0000-0000-0000-000000000004";
// Dedicated to the availability year-hint test: its catalog row and
// acquisition belong to that test alone, so no other case's observation
// facts can leak in or out (recordObservation merges, never replaces).
const TPDB_MOVIE_YEAR = "2a2b3c4d-0000-0000-0000-0000000000c2";
// Dedicated to the availability verdicts test: its "available" and "denied"
// reads need an acquisition the test approves itself, so the verdicts never
// depend on a row another test wrote (recordObservation merges, never
// replaces — a shared acquisition would leak facts across tests).
const TPDB_MOVIE_AVAIL = "2a2b3c4d-0000-0000-0000-00000000000b";
// Dedicated to the scan-lag test for the same reason: its monitoring,
// imported and absent observations must land on its own acquisition.
const TPDB_MOVIE_SCAN = "2a2b3c4d-0000-0000-0000-00000000000a";
// Filed by the discover-order test as member2: the staff-view proof needs a
// row from another account, and the admin user-rows test pins the owner's
// count at a true zero before its own filings. Fresh id: never filed
// elsewhere, so the filing cannot collide with an active intent.
const TPDB_MOVIE_RAIL = "2a2b3c4d-0000-0000-0000-000000000016";
// Filed by the discover rail test as member2, so its velvarr-requests shelf
// has a row without reading the lifecycle test's rows.
const TPDB_MOVIE10 = "2a2b3c4d-0000-0000-0000-000000000017";
// Only used by the performer-filmography bulk test: TPDB_MOVIE3 already
// carries approved intents from earlier tests, and an active-intent row
// would collide with the bulk's new pending intent and show up in the
// owner's request list.
const TPDB_MOVIE5 = "2a2b3c4d-0000-0000-0000-000000000005";
// The followed-shelf tests' movie: TPDB_PERFORMER3's only filmography row.
const TPDB_MOVIE6 = "2a2b3c4d-0000-0000-0000-000000000006";
// The admin user-row test's own movies: never filed elsewhere, so the
// owner's request count moves 0 -> 2 with no duplicate-intent collisions.
const TPDB_MOVIE7 = "2a2b3c4d-0000-0000-0000-000000000007";
const TPDB_MOVIE8 = "2a2b3c4d-0000-0000-0000-000000000008";
// Second row on the /movies snapshot: carries TPDB_STUDIO2 and the
// counterpart-less genre for the unified facet shelves.
const TPDB_MOVIE9 = "2a2b3c4d-0000-0000-0000-000000000009";
// The movie-merge band: three tpdb movie details the handler serves, kept
// apart from every other test's ids so no stored row, intent or link
// collides with the merge tests' state.
const TPDB_MERGE_A = "2a2b3c4d-0000-0000-0e57-000000000001";
const TPDB_MERGE_B = "2a2b3c4d-0000-0000-0e57-000000000002";
const TPDB_MERGE_C = "2a2b3c4d-0000-0000-0e57-000000000003";
// VELV-318's browse-filter pair: the request and its acquisition are stored
// under the merged-away id, while browse lists only the primary. Fresh band
// and ids — no other test's stored row, intent, link or fixture touches them.
const VELV318_PRIMARY = "3e3f4041-0000-0000-0000-000000000401";
const VELV318_MERGED = "3e3f4041-0000-0000-0000-000000000402";
// The precedence cases' pairs: acquisitions exist under BOTH members with
// disagreeing states, one case per imported member. Fresh ids — no other
// test's stored row, intent, link or fixture touches them.
const VELV318_PAIR1_PRIMARY = "3e3f4041-0000-0000-0000-000000000404";
const VELV318_PAIR1_MERGED = "3e3f4041-0000-0000-0000-000000000403";
const VELV318_PAIR2_PRIMARY = "3e3f4041-0000-0000-0000-000000000405";
const VELV318_PAIR2_MERGED = "3e3f4041-0000-0000-0000-000000000406";
// Submission rows persist across the file, so every sub-test that stores
// one submits its own pair from this band's free ids.
const mergePairId = (n: number) =>
  `2a2b3c4d-0000-0000-0e57-${String(n).padStart(12, "0")}`;
// The library grouping test's second Jellyfin movie: its file is the one
// Whisparr files under the primary, so the collapsed pair keeps this tile.
const LIBRARY_TWIN_ITEM = "8".repeat(32);
const TPDB_PERFORMER3 = "2a2b3c4d-0000-0000-0000-00000000000d";
const TPDB_PERFORMER = "2a2b3c4d-0000-0000-0000-00000000000f";
const TPDB_PERFORMER2 = "2a2b3c4d-0000-0000-0000-00000000000e";
// Filmography of 120 distinct titles across five 24-row pages: the bulk
// continuation test needs unfiled backlog past the first 100 the cap files.
const TPDB_PERFORMER_PAGING = "2a2b3c4d-0000-0000-0000-00000000b161";
// Same shape as PAGING but in its own band: the pending-cap test needs an
// unfiled backlog bigger than the pass's 100-title cap, on titles no other
// test has filed.
const TPDB_PERFORMER_CAPFILL = "2a2b3c4d-0000-0000-0000-00000000ca70";
// A published cross-provider pair: the TPDB record links to the StashDB one,
// so following either follows both. Fresh ids — every other performer follow
// in this file must stay single-provider.
const TPDB_PERFORMER4 = "2a2b3c4d-0000-0000-0000-00000000000c";
const STASH_PERFORMER2 = "4c4d5e6f-0000-0000-0000-0000000000d5";
// A user-merge pair: both followed standalone, no provider publishes any URL
// between them, so the identity exists only because the user asserts it.
// (Spec's …000e was taken by TPDB_PERFORMER2; …014/…0d7/…0d8 are the next
// free ids.) Fresh ids — the merge tests must not touch any other pair.
const TPDB_PERFORMER5 = "2a2b3c4d-0000-0000-0000-000000000014";
const STASH_PERFORMER3 = "4c4d5e6f-0000-0000-0000-0000000000d7";
const STASH_PERFORMER4 = "4c4d5e6f-0000-0000-0000-0000000000d8";
// Only a merge-refusal prop: followed, never merged, unfollowed in the same
// test.
const TPDB_PERFORMER6 = "2a2b3c4d-0000-0000-0000-000000000015";
// Carries a third-party identity link and no explicit counterpart, so
// linkedPerformerCounterpart runs the other provider's name search — the
// only fixture reaching that branch.
const TPDB_PERFORMER7 = "2a2b3c4d-0000-0000-0000-000000000018";
// Performer match suggestions (docs/specs/performer-matches.md): one person
// with a TPDB and a StashDB record that publish no link to each other (same
// name, same day birth date, same gender), plus a same-named StashDB decoy
// of another gender. Both sides serve detail and name search. Fresh ids and
// a name no other test searches, so no existing count moves.
const MATCH_NAME = "Suggested Match Performer";
const TPDB_PERFORMER_MATCH = "2a2b3c4d-0000-0000-0000-00000000a7c1";
const STASH_PERFORMER_MATCH = "4c4d5e6f-0000-0000-0000-0000000a7c01";
const STASH_PERFORMER_DECOY = "4c4d5e6f-0000-0000-0000-0000000a7c02";
// A StashDB performer the provider authoritatively lacks
// (findPerformer: null): the merge's missing-counterpart refusal.
const STASH_PERFORMER_GONE = "4c4d5e6f-0000-0000-0000-0000000a7c03";
const stashMatchRows = [
  { id: STASH_PERFORMER_MATCH, gender: "FEMALE" },
  { id: STASH_PERFORMER_DECOY, gender: "MALE" },
].map(({ id, gender }) => ({
  id,
  name: MATCH_NAME,
  deleted: false,
  aliases: [],
  urls: [],
  images: [],
  gender,
  birthdate: { date: "1990-05-04", accuracy: "DAY" },
}));
const TPDB_STUDIO = "2a2b3c4d-0000-0000-0000-0000000000a1";
// Second studio on the /movies snapshot: no published counterpart anywhere,
// so the unified Studios shelf can prove unlinked tiles still render.
const TPDB_STUDIO2 = "2a2b3c4d-0000-0000-0000-0000000000a2";
const STASH_STUDIO = "3b3c4d5e-0000-0000-0000-0000000000b2";
const STASH_SCENE = "4c4d5e6f-0000-0000-0000-0000000000c3";
const STASH_PERFORMER = "4c4d5e6f-0000-0000-0000-0000000000d4";
const TAG_A = "cc000000-0000-0000-0000-000000000001";
const TAG_B = "cc000000-0000-0000-0000-000000000002";
// Second movie tag: its counterpart lookup answers only near-misses, so the
// Genres shelf proves unlinked tags still render.
const TAG_C = "cc000000-0000-0000-0000-000000000003";
// StashDB's same-normalized-name twin of TAG_A ("fixture-tag-a"): pairing
// folds case and separators exactly, and never fuzzes.
const TAG_D = "cc000000-0000-0000-0000-000000000004";
// Family-matching fixtures: a hidden tag whose label is a whole word of a
// longer label ("Anal" in "Anal Creampie") must hide the longer-tagged
// title; a letter overlap with no word boundary ("Analingus") must never
// match. Served only through the q=Family branch and the family filmography
// route, so the shared /movies snapshot rows — and every assertion pinned
// to them — stay untouched.
const TAG_FAMILY_PARENT = "cc000000-0000-0000-0000-000000000005";
const TAG_FAMILY_CHILD = "cc000000-0000-0000-0000-000000000006";
const TAG_FAMILY_BOUNDARY = "cc000000-0000-0000-0000-000000000007";
const TPDB_MOVIE_FAMILY_EXACT = "2a2b3c4d-0000-0000-0000-000000000010";
const TPDB_MOVIE_FAMILY_CHILD = "2a2b3c4d-0000-0000-0000-000000000011";
const TPDB_MOVIE_FAMILY_WIDE = "2a2b3c4d-0000-0000-0000-000000000012";
const TPDB_PERFORMER_FAMILY = "2a2b3c4d-0000-0000-0000-000000000013";
// The bulk scan ceiling's own filmographies: all keep a provider `next`
// link alive forever. UNREADABLE serves only rows the mapper drops; SPARSE
// serves one readable row (TPDB_MOVIE_SPARSE) among unreadable ones per page;
// FULL serves the same 24 readable titles (fresh ids, filed by no other
// test) on every page.
const TPDB_PERFORMER_UNREADABLE = "2a2b3c4d-0000-0000-0000-000000000019";
const TPDB_PERFORMER_SPARSE = "2a2b3c4d-0000-0000-0000-00000000001a";
const TPDB_MOVIE_SPARSE = "2a2b3c4d-0000-0000-0000-00000000001b";
const TPDB_PERFORMER_FULL = "2a2b3c4d-0000-0000-0000-00000000001c";
const TPDB_FULL_PAGE_MOVIES = Array.from(
  { length: 24 },
  (_, i) =>
    `2a2b3c4d-0000-0000-0000-0000000006${i.toString(16).padStart(2, "0")}`,
);
// StashDB serves images from stashdb.org/images/<uuid>; a provider-hosted
// URL so the artwork gate accepts it end to end.
const STASH_IMAGE =
  "https://stashdb.org/images/5e6f7a8b-0000-0000-0000-0000000000e1";

interface FxUser {
  id: string;
  name: string;
  admin: boolean;
  disabled: boolean;
  remote: boolean;
  playback: boolean;
  /** Jellyfin PrimaryImageTag; absent when the user has no avatar upstream. */
  imageTag?: string;
}

const fx = {
  adminKey: "jf-admin-key-9",
  serverId: SERVER_ID,
  tokenCounter: 0,
  // VELV-236: set to a release promise to hold the unfiltered Whisparr
  // movie-list response open; the held request answers 500 on release, so
  // the loser fetch rejects and its cache entry cleans itself up.
  holdMovieList: null as Promise<unknown> | null,
  users: [
    {
      id: OWNER_ID,
      name: "owner",
      admin: true,
      disabled: false,
      remote: true,
      playback: true,
    },
    {
      id: MEMBER_ID,
      name: "member",
      admin: false,
      disabled: false,
      remote: true,
      playback: true,
    },
    {
      id: MEMBER2_ID,
      name: "member2",
      admin: false,
      disabled: false,
      remote: true,
      playback: true,
      // The only avatar holder; the owner deliberately has none so avatar
      // absence is asserted on a stable identity.
      imageTag: "member2-image-1",
    },
    {
      id: DISABLED_ID,
      name: "wrecked",
      admin: false,
      disabled: false,
      remote: true,
      playback: true,
    },
    {
      id: OUTSIDER_ID,
      name: "outsider",
      admin: false,
      disabled: false,
      remote: true,
      playback: true,
    },
    {
      id: NOGRANT_ID,
      name: "nogrants",
      admin: false,
      disabled: false,
      remote: true,
      playback: true,
    },
  ] as FxUser[],
  tokens: new Map<string, string>(), // access token -> user id
  impersonate: null as string | null, // force /Users/Me identity for regression testing
  // VELV-244: a test parks one fixture path mid-flight (an upstream probe
  // held while a second session changes privileges) by setting holdPath.
  holdPath: null as string | null,
  holdArrived: null as (() => void) | null,
  holdRelease: null as (() => void) | null,

  fail: { items: 0, views: 0, me401: 0, info: 0 },
  // Every /Users/{id}/Items hit; the sweep cache test reads the delta.
  sweepHits: 0,
  // Wired only inside tests that must prove which fixture requests fire:
  // every request either fixture server sees while it is on.
  journalOn: false,
  journal: [] as { method: string; path: string }[],
  libraries: [
    { id: MOVIES_LIB, name: "Movies", type: "movies" },
    { id: SHOWS_LIB, name: "Shows", type: "homevideos" },
  ],
  grants: new Map<string, string[]>(), // user id -> allowed library ids (missing entry = unrestricted)
  items: [
    { Id: ITEM_MOVIE, Name: "Alpha Movie", libraryId: MOVIES_LIB },
    { Id: ITEM_SHOW, Name: "Beta Show", libraryId: SHOWS_LIB },
  ],
};

// Sequential tests share session cookies through this module state.
let owner = "";
let member = "";
let member2 = "";
let nogrants = "";

const PNG_1PX = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  ),
);

// Resolvable artwork sources for the width-variant tests, one distinct image
// per path (populated lazily with sharp), so each URL hashes to its own
// variant file. Every other .png/.jpg path keeps serving PNG_1PX.
const artworkSources = new Map<string, Buffer>();

function jfUser(user: FxUser) {
  return {
    Id: user.id,
    Name: user.name,
    Policy: {
      IsAdministrator: user.admin,
      IsDisabled: user.disabled,
      EnableRemoteAccess: user.remote,
      EnableMediaPlayback: user.playback,
    },
    ...(user.imageTag ? { PrimaryImageTag: user.imageTag } : {}),
  };
}

function jfItem(item: (typeof fx.items)[number]) {
  return {
    Id: item.Id,
    Name: item.Name,
    Type: "Movie",
    ProductionYear: 2020,
    Overview: `Overview of ${item.Name}`,
    RunTimeTicks: 6_000_000_000,
    LocationType: "FileSystem",
    MediaType: "Video",
    ImageTags: { Primary: "primary" },
    Path: `/media/${item.Id}.mkv`,
    MediaSources: [
      {
        Id: item.Id,
        Path: `/media/${item.Id}.mkv`,
        Protocol: "File",
        SupportsDirectPlay: true,
        // Real Jellyfin sources always report a positive Size; the verdict
        // treats a size-less source as a placeholder.
        Size: 600_000_000,
      },
    ],
  };
}

function grantsFor(userId: string | undefined): string[] | null {
  if (!userId) return null;
  const entry = fx.grants.get(userId);
  return entry ? entry : null;
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readBody(
  req: IncomingMessage,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

async function jellyfinHandler(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://fixture");
  // "/jf" stands in for a reverse-proxy path prefix: same origin, different
  // path, so a same-origin integration URL move is exercisable end to end.
  const p = url.pathname.startsWith("/jf/")
    ? url.pathname.slice(3)
    : url.pathname;
  const token = /Token="([^"]*)"/.exec(
    String(req.headers.authorization ?? ""),
  )?.[1];
  const userId = token ? (fx.tokens.get(token) ?? null) : null;
  if (fx.journalOn) fx.journal.push({ method: req.method ?? "", path: p });

  if (p === "/System/Info/Public") {
    // VELV-244: a test parks this one probe; the hold clears on release and
    // the fixture keeps answering once holdRelease is set.
    if (fx.holdPath === p && !fx.holdRelease) {
      fx.holdArrived?.();
      const hold = Promise.withResolvers<void>();
      fx.holdRelease = hold.resolve;
      await hold.promise;
    }
    return json(res, 200, { Id: fx.serverId, ServerName: "FixtureJF" });
  }
  if (p === "/System/Info") {
    // Countdown knob: one armed rejection for the admin status probe, then
    // honest answers again (same pattern as fail.me401).
    if (fx.fail.info > 0) {
      fx.fail.info -= 1;
      return json(res, 401, {});
    }
    if (token !== fx.adminKey) return json(res, 401, {});
    return json(res, 200, { ServerName: "FixtureJF", Version: "10.9.0" });
  }
  if (p === "/Users/AuthenticateByName" && req.method === "POST") {
    const body = await readBody(req);
    const match = fx.users.find(
      (entry) =>
        entry.name === body.Username && body.Pw === `pass-${entry.name}`,
    );
    if (!match || match.disabled) return json(res, 401, {});
    fx.tokenCounter += 1;
    const access = `jf-${match.id}-${fx.tokenCounter}`;
    fx.tokens.set(access, match.id);
    return json(res, 200, {
      User: jfUser(match),
      AccessToken: access,
      ServerId: fx.serverId,
    });
  }
  if (p === "/Users/Me") {
    // VELV-329: a test parks this read mid-admission (a revocation lands
    // while the request holds) the same way /System/Info/Public parks.
    if (fx.holdPath === p && !fx.holdRelease) {
      fx.holdArrived?.();
      const hold = Promise.withResolvers<void>();
      fx.holdRelease = hold.resolve;
      await hold.promise;
    }
    if (fx.fail.me401 > 0) {
      fx.fail.me401 -= 1;
      return json(res, 401, {});
    }
    const effectiveId = fx.impersonate ?? userId;
    const effective = fx.users.find((entry) => entry.id === effectiveId);
    if (!effective) return json(res, 401, {});
    return json(res, 200, jfUser(effective));
  }
  if (p === "/Users") {
    if (token !== fx.adminKey) return json(res, 401, {});
    return json(res, 200, fx.users.map(jfUser));
  }
  // User avatar: mirrors the item image handler — same bytes, same
  // content-type, admin-key callers only, 404 without an upstream tag.
  if (/^\/Users\/[0-9a-f]{32}\/Images\/Primary$/.test(p)) {
    if (token !== fx.adminKey) return json(res, 401, {});
    const uid = /Users\/([0-9a-f]{32})\/Images/.exec(p)?.[1];
    const user = fx.users.find((entry) => entry.id === uid);
    if (!user?.imageTag) return json(res, 404, {});
    res.writeHead(200, { "content-type": "image/png" });
    res.end(Buffer.from(PNG_1PX));
    return;
  }
  if (/^\/Users\/[^/]+\/Views$/.test(p) || p === "/Library/MediaFolders") {
    if (fx.fail.views > 0) {
      fx.fail.views -= 1;
      return json(res, 500, {});
    }
    const grants = grantsFor(userId ?? undefined);
    const libs = grants
      ? fx.libraries.filter((lib) => grants.includes(lib.id))
      : fx.libraries;
    return json(res, 200, {
      Items: libs.map((lib) => ({
        Id: lib.id,
        Name: lib.name,
        CollectionType: lib.type,
      })),
      TotalRecordCount: libs.length,
    });
  }
  // listLibraryItems always queries /Users/{id}/Items with camelCase params.
  if (/^\/Users\/[0-9a-f]{32}\/Items$/.test(p)) {
    if (fx.fail.items > 0) {
      fx.fail.items -= 1;
      return json(res, 500, {});
    }
    fx.sweepHits += 1;
    const grants = grantsFor(userId ?? undefined);
    const parentId = url.searchParams.get("parentId");
    if (parentId && grants && !grants.includes(parentId))
      return json(res, 404, {});
    let list = fx.items.filter(
      (item) => !grants || grants.includes(item.libraryId),
    );
    if (parentId) list = list.filter((item) => item.libraryId === parentId);
    const search = url.searchParams.get("searchTerm");
    if (search)
      list = list.filter((item) =>
        item.Name.toLowerCase().includes(search.toLowerCase()),
      );
    const ids = url.searchParams.get("ids");
    if (ids) list = list.filter((item) => ids.split(",").includes(item.Id));
    const start = Number(url.searchParams.get("startIndex") ?? 0);
    const limit = Number(url.searchParams.get("limit") ?? list.length);
    return json(res, 200, {
      Items: list.slice(start, start + limit).map(jfItem),
      TotalRecordCount: list.length,
    });
  }
  // getLibraryItem proves playback with a real PlaybackInfo verdict.
  if (/^\/Items\/[0-9a-f]{32}\/PlaybackInfo$/.test(p) && req.method === "GET") {
    const itemId = /Items\/([0-9a-f]{32})\/PlaybackInfo/.exec(p)?.[1];
    const item = fx.items.find((entry) => entry.Id === itemId);
    if (!item) return json(res, 404, {});
    return json(res, 200, { MediaSources: jfItem(item).MediaSources });
  }
  // Membership proof on Jellyfin 12.0.0: ancestors, never query scoping.
  // Jellyfin reports the true library regardless of Velvarr grants; Velvarr
  // compares it against the account's effective libraries.
  if (/^\/Items\/[0-9a-f]{32}\/Ancestors$/.test(p) && req.method === "GET") {
    const itemId = /Items\/([0-9a-f]{32})\/Ancestors/.exec(p)?.[1];
    const item = fx.items.find((entry) => entry.Id === itemId);
    if (!item) return json(res, 404, {});
    return json(res, 200, [
      { Id: item.libraryId, Name: "Fixture library", Type: "CollectionFolder" },
      { Id: "f".repeat(32), Name: "media", Type: "UserRootFolder" },
    ]);
  }
  if (/^\/(?:Users\/[^/]+\/)?Items\/[0-9a-f]{32}\/Images\/Primary$/.test(p)) {
    const itemId = /Items\/([0-9a-f]{32})\/Images/.exec(p)?.[1];
    const item = fx.items.find((entry) => entry.Id === itemId);
    const grants = grantsFor(userId ?? undefined);
    if (!item || (grants && !grants.includes(item.libraryId)))
      return json(res, 404, {});
    res.writeHead(200, { "content-type": "image/png" });
    res.end(Buffer.from(PNG_1PX));
    return;
  }
  json(res, 404, {});
}

const whisparrKey = "wh-fixture-key";

// Stored Whisparr movie backing Whisparr-backed previews and lookups. Its
// path runs through the configured "/data/whisparr" -> "/media" mapping.
const whisparrMovies: {
  id: number;
  title: string;
  monitored: boolean;
  path: string;
  hasFile: boolean;
  movieFileId: number;
  sizeOnDisk: number;
  added: string;
  tmdbId: number;
  tpdbId?: string;
  stashId?: string;
  foreignId: string;
  itemType: string;
  statistics: { movieFileCount: number; sizeOnDisk: number };
}[] = [
  {
    id: 411,
    title: "Alpha Movie",
    monitored: true,
    path: `/data/whisparr/${ITEM_MOVIE}.mkv`,
    hasFile: true,
    movieFileId: 5,
    sizeOnDisk: 741_234_567,
    added: "2026-09-10T12:00:00Z",
    tmdbId: 0,
    tpdbId: TPDB_MOVIE,
    foreignId: `tpdbId:${TPDB_MOVIE}`,
    itemType: "movie",
    statistics: { movieFileCount: 2, sizeOnDisk: 741_234_567 },
  },
];

// VELV-317: movies the acquisition worker's dispatch POSTs into the
// fixture. Only the merge-group approval test drives them; the unfiltered
// /api/v3/movie list stays untouched, so no other test sees synthetic rows.
const whisparrAddedMovies: {
  id: number;
  title: string;
  monitored: boolean;
  path: string;
  hasFile: boolean;
  movieFileId: number;
  sizeOnDisk: number;
  added: string;
  tmdbId: number;
  tpdbId?: string;
  stashId?: string;
  foreignId: string;
  itemType: string;
  statistics: { movieFileCount: number; sizeOnDisk: number };
}[] = [];
let whisparrAddedId = 900;
// VELV-336: when set, the add POST for this tpdbId answers 400 — a proven
// client-side rejection the delivery resolves as a failed row. Reset in the
// test's finally.
let whisparrRejectAddId: string | null = null;
// Lookup candidates the dispatch path reads (/api/v3/movie/lookup before
// any add). Only the merge-group approval test dispatches, so arming only
// the merge ids changes no other test.
const whisparrLookupMovies = [
  {
    itemType: "movie",
    title: "Merge Alpha",
    foreignId: `tpdbId:${TPDB_MERGE_A}`,
    tmdbId: 0,
    tpdbId: TPDB_MERGE_A,
  },
  {
    itemType: "movie",
    title: "Merge Beta",
    foreignId: `tpdbId:${TPDB_MERGE_B}`,
    tmdbId: 0,
    tpdbId: TPDB_MERGE_B,
  },
  {
    itemType: "movie",
    title: "Merge Gamma",
    foreignId: `tpdbId:${TPDB_MERGE_C}`,
    tmdbId: 0,
    tpdbId: TPDB_MERGE_C,
  },
];

async function whisparrHandler(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://fixture");
  // "/wh" stands in for a reverse-proxy path prefix, mirroring "/jf" above.
  const p = url.pathname.startsWith("/wh/")
    ? url.pathname.slice(3)
    : url.pathname;
  if (req.headers["x-api-key"] !== whisparrKey) return json(res, 401, {});
  if (p === "/api/v3/system/status")
    return json(res, 200, { version: "3.4.0.1387", appName: "Whisparr" });
  if (p === "/api/v3/rootfolder")
    return json(res, 200, [{ id: 1, path: "/movies" }]);
  if (p === "/api/v3/qualityprofile")
    return json(res, 200, [{ id: 1, name: "HD" }]);
  if (fx.journalOn) fx.journal.push({ method: req.method ?? "", path: p });
  // VELV-317: the acquisition worker's add. Echo a stored resource so
  // deliverToWhisparr accepts it without a re-read.
  if (req.method === "POST" && p === "/api/v3/movie") {
    const payload = await readBody(req);
    const tpdbId = typeof payload.tpdbId === "string" ? payload.tpdbId : "";
    if (tpdbId !== "" && tpdbId === whisparrRejectAddId) {
      return json(res, 400, { message: "add rejected by fixture" });
    }
    const added = {
      id: ++whisparrAddedId,
      title: typeof payload.title === "string" ? payload.title : "Added",
      monitored: true,
      path: `/data/whisparr/${tpdbId}.mkv`,
      hasFile: false,
      movieFileId: 0,
      sizeOnDisk: 0,
      added: new Date().toISOString(),
      tmdbId: 0,
      tpdbId,
      foreignId: `tpdbId:${tpdbId}`,
      itemType: "movie",
      statistics: { movieFileCount: 0, sizeOnDisk: 0 },
    };
    whisparrAddedMovies.push(added);
    return json(res, 201, added);
  }
  // Lookup reads (typed and term form) answer armed candidates that no add
  // has landed yet: resolveWhisparrItem requires exactly one identity match.
  if (p === "/api/v3/movie/lookup/tpdb" || p === "/api/v3/movie/lookup") {
    const requested =
      url.searchParams.get("tpdbId") ??
      (url.searchParams.get("term") ?? "").replace(/^tpdb:/, "");
    const addedIds = new Set(whisparrAddedMovies.map((m) => m.tpdbId));
    return json(
      res,
      200,
      whisparrLookupMovies.filter(
        (m) => m.tpdbId === requested && !addedIds.has(m.tpdbId),
      ),
    );
  }
  // Exact-identity stored-item read (GET).
  if (p === "/api/v3/movie") {
    const tpdbId = url.searchParams.get("tpdbId");
    const stashId = url.searchParams.get("stashId");
    // Unfiltered list: the library-detail enrichment resolves identity by
    // walking every stored movie and matching paths itself.
    if (tpdbId === null && stashId === null) {
      // A test can hold this response open to prove the availability badge
      // never waits it out; releasing answers 500 so the loser fetch
      // rejects and the cache's own failure path cleans up after it.
      if (fx.holdMovieList !== null) {
        await fx.holdMovieList;
        return json(res, 500, {});
      }
      return json(res, 200, whisparrMovies);
    }
    return json(
      res,
      200,
      [...whisparrMovies, ...whisparrAddedMovies].filter(
        (m) =>
          (tpdbId !== null && m.tpdbId === tpdbId) ||
          (stashId !== null && m.stashId === stashId),
      ),
    );
  }
  json(res, 404, {});
}

async function differentServerHandler(
  _req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  json(res, 200, { Id: "dead".repeat(8), ServerName: "OtherServer" });
}

// --- harness ---

let jellyfinServer: Server;
let whisparrServer: Server;
let otherServer: Server;
let otherServerUrl: string;
let jellyfinUrl: string;
let whisparrUrl: string;
let tpdbServer: Server;
let tpdbUrl: string;
let stashdbServer: Server;
let stashdbUrl: string;

// --- M2 fixtures: TPDB metadata + artwork ---

const tpdbToken = "tpdb-fixture-token";
const tpdbFx = {
  fail: 0,
  failPaths: [] as string[],
  calls: 0,
  /** Filmography page reads per path, for the bulk scan ceiling tests. */
  pageReads: new Map<string, number>(),
  imageAuth: "unset",
  lastQuery: "",
  /** VELV-240: the fan-out amplification test adds its five tag rows to
   * the /tags listing while on, so the uuid->number walk behind the
   * native fan-out criterion resolves them; every other test keeps the
   * two-row listing. */
  amplifyTags: false,
};

const DUPLICATE_SOURCE = "2a2b3c4d-0000-0000-d001-000000000001";
const DUPLICATE_CANDIDATE = "2a2b3c4d-0000-0000-d001-000000000002";
let duplicateFixture:
  | {
      source: Record<string, unknown>;
      candidates: Record<string, unknown>[];
      failMetadata: boolean;
      hashReads: number;
    }
  | undefined;

// VELV-288: TPDB's website merge form. Armed only by the movie merge test;
// undefined everywhere else, so tpdbMergeHandler never answers a request.
type MergeMode =
  | "ok"
  | "json200"
  | "empty200"
  | "csrf"
  | "invalid"
  | "login"
  | "flashError"
  | "down"
  | "lost"
  | "confirmLost"
  | "confirm503"
  | "offOrigin"
  | "noFlash"
  | "errorAfterSuccess";
type MergeFixture = {
  mode: MergeMode;
  sourceId: string;
  targetId: string;
  targetStatus: number;
  targetRow: Record<string, unknown>;
  sessionStatus: number;
  sessionCookies: string[];
  /** Serves the pair's reversed roles (the other record as source) from
   * the same script, for the concurrent-submit race test. */
  mirror?: boolean;
  /** Lets a test hold the route inside the merge target's API read: the
   * fixture resolves `arrived` when that read lands and waits for
   * `release` before answering. */
  targetGate?: {
    arrived: PromiseWithResolvers<void>;
    release: PromiseWithResolvers<void>;
  };
  requests: {
    method: string;
    path: string;
    auth: string;
    xsrf: string | undefined;
    cookie: string | undefined;
    body?: Record<string, unknown>;
  }[];
  // VELV-329: a test parks one fixture read mid-submit (a revocation lands
  // while the request holds) the way the Jellyfin fixture parks.
  holdPath: string | null;
  holdArrived: (() => void) | null;
  holdRelease: (() => void) | null;
};
let mergeFixture: MergeFixture | undefined;

function mergeFlashPage(
  flash: Record<string, string | null> | undefined,
): string {
  const props = JSON.stringify({ component: "x", props: { flash } });
  return `<!DOCTYPE html><html><body><script>${props}</script></body></html>`;
}

/** VELV-410 audit pin: the resolved_scene_id of a pair's submission row,
 * read through the app's own storage connection (the storage read API
 * stays narrow). */
function mergeAuditScene(sourceId: string): number | null {
  const row = database()
    .prepare(
      "SELECT resolved_scene_id FROM tpdb_merge_submissions WHERE source_id = ?",
    )
    .get(sourceId.toLowerCase()) as
    { resolved_scene_id: number | null } | undefined;
  // A released pair has no row: no audit record exists.
  return row?.resolved_scene_id ?? null;
}

async function tpdbMergeHandler(
  merge: MergeFixture,
  req: IncomingMessage,
  res: ServerResponse,
  p: string,
): Promise<boolean> {
  // With mirror armed, the pair's reversed roles run through the same
  // script: a read of the other record serves its own row (a distinct
  // numeric id), and the other record's merge form path posts like the
  // forward one, redirecting back to the other record. Without mirror,
  // only the armed direction answers.
  const mirrored =
    merge.mirror === true &&
    (p === `/movies/${merge.sourceId}` ||
      p === `/movies/${merge.targetId}/merge`);
  const target = mirrored
    ? `/movies/${merge.sourceId}`
    : `/movies/${merge.targetId}`;
  const form = mirrored
    ? `/movies/${merge.targetId}/merge`
    : `/movies/${merge.sourceId}/merge`;
  const targetRow = mirrored
    ? { ...tpdbMovieRow(merge.sourceId), _id: 5388831 }
    : merge.targetRow;
  if (p !== target && p !== form) return false;
  const header = (name: string) => {
    const value = req.headers[name];
    return typeof value === "string" ? value : undefined;
  };
  const entry: MergeFixture["requests"][number] = {
    method: req.method ?? "GET",
    path: p,
    auth: header("authorization") ?? "",
    xsrf: header("x-xsrf-token"),
    cookie: header("cookie"),
  };
  merge.requests.push(entry);
  // VELV-329: the parked read above fires holdArrived before holdRelease is
  // assigned, and the assignment lands before the test's continuation runs,
  // so the test always sees holdRelease set once arrived resolves.
  if (merge.holdPath === p && !merge.holdRelease) {
    merge.holdArrived?.();
    const hold = Promise.withResolvers<void>();
    merge.holdRelease = hold.resolve;
    await hold.promise;
  }
  const html = (status: number, body: string) => {
    res.writeHead(status, { "content-type": "text/html; charset=utf-8" });
    res.end(body);
  };
  const redirect = (location: string) => {
    res.writeHead(302, { location });
    res.end();
  };
  if (p === target && entry.method === "GET") {
    // The API row read carries no cookie; the redirect page read after the
    // form POST carries the site session, on the same fixture origin.
    if (entry.cookie !== undefined) {
      if (merge.mode === "confirmLost") {
        // TPDB stored the merge, then the confirmation page never arrives.
        req.socket.destroy();
        return true;
      }
      if (merge.mode === "confirm503") {
        html(503, "<!DOCTYPE html><html><body>busy</body></html>");
        return true;
      }
      html(
        200,
        mergeFlashPage(
          merge.mode === "flashError"
            ? { error: "Already merged", success: null }
            : merge.mode === "errorAfterSuccess"
              ? // Key order is TPDB's to choose: error after success.
                { success: null, error: "Already merged" }
              : merge.mode === "noFlash"
                ? undefined
                : { error: null, success: "Merge request submitted" },
        ),
      );
      return true;
    }
    if (merge.targetGate !== undefined) {
      merge.targetGate.arrived.resolve();
      await merge.targetGate.release.promise;
    }
    if (merge.targetStatus !== 200) json(res, merge.targetStatus, {});
    else json(res, 200, { data: targetRow });
    return true;
  }
  if (p === form && entry.method === "GET") {
    if (merge.sessionCookies.length > 0) {
      res.setHeader("set-cookie", merge.sessionCookies);
    }
    html(merge.sessionStatus, "<!DOCTYPE html><html><body>form</body></html>");
    return true;
  }
  if (p === form && entry.method === "POST") {
    entry.body = await readBody(req);
    switch (merge.mode) {
      case "ok":
      case "confirmLost":
      case "confirm503":
      case "noFlash":
      case "errorAfterSuccess":
        redirect(target);
        break;
      case "offOrigin":
        // An external authorization hop: Velvarr must not follow it.
        redirect("https://auth.example.test/authorize");
        break;
      case "lost":
        // The form reached TPDB, but its answer is lost on the way back.
        req.socket.destroy();
        break;
      case "flashError":
        // Absolute same-origin Location: the relative form is "ok" above.
        redirect(`${tpdbUrl}${target}`);
        break;
      case "login":
        redirect("/login");
        break;
      case "json200":
        json(res, 200, { message: "Merge queued" });
        break;
      case "empty200":
        json(res, 200, {});
        break;
      case "csrf":
        json(res, 419, { message: "CSRF token mismatch." });
        break;
      case "invalid":
        json(res, 422, {
          message: "The scene id field is required.",
          errors: { scene_id: ["The scene id field is required."] },
        });
        break;
      case "down":
        json(res, 500, {});
        break;
    }
    return true;
  }
  return false;
}

function duplicateMovieRow(id: string): Record<string, unknown> {
  return {
    ...tpdbMovieRow(id),
    title: id === DUPLICATE_SOURCE ? "Originaltitel" : "Translated title",
    duration: 1000,
    posters: { full: "https://cdn.theporndb.net/duplicate-poster.png" },
    performers: [
      {
        id: TPDB_PERFORMER,
        name: "Fixture performer",
        parent: { id: TPDB_PERFORMER, _id: 123, name: "Fixture performer" },
      },
    ],
    hashes: [],
  };
}

// Distinct uuids for the bulk continuation filmography: 120 titles the
// paging fixture serves five pages of, in the performer's own id band.
const bulkContinuationId = (n: number) =>
  `2a2b3c4d-0000-0000-b161-${String(n).padStart(12, "0")}`;
// Same for the pending-cap filmography, in its own band.
const capFillId = (n: number) =>
  `2a2b3c4d-0000-0000-ca70-${String(n).padStart(12, "0")}`;
// VELV-211: bulk pre-skip mixed-case filmography. The movie id is UPPERCASE
// like a raw provider row; the single-request route stores the lowercase
// spelling, so the bulk key must fold to match it.
const TPDB_PERFORMER_MIXED = "2a2b3c4d-0000-0000-0000-00000000001b";
const TPDB_MOVIE_MIXED_UPPER = "2A2B3C4D-0000-0000-0000-00000000001C";
const TPDB_MOVIE_MIXED = TPDB_MOVIE_MIXED_UPPER.toLowerCase();
const bulkMixedBacklogId = (n: number) =>
  `2a2b3c4d-0000-0000-0ba5-${String(n).padStart(12, "0")}`;
// VELV-240 worst-case bands: 5 fan-out tag ids (the native fan-out group),
// 6 tag ids that miss FANOUT_GROUP_CAP and re-check locally, 5 studio
// entities resolving to site ids 555001..555005, one movie row band.
const amplificationFanId = (n: number) =>
  `2a2b3c4d-0000-0000-fa00-${String(n).padStart(12, "0")}`;
const amplificationOffId = (n: number) =>
  `2a2b3c4d-0000-0000-0ff6-${String(n).padStart(12, "0")}`;
const amplificationStudioId = (n: number) =>
  `2a2b3c4d-0000-0000-517d-${String(n).padStart(12, "0")}`;
const amplificationMovieId = (n: number) =>
  `2a2b3c4d-0000-0000-fa11-${String(n).padStart(12, "0")}`;

function tpdbMovieRow(id: string) {
  return {
    id,
    title: `Fixture Movie ${id.slice(-1)}`,
    date: "2024-02-03",
    description: "Fixture description",
    url: `https://theporndb.net/movies/${id}`,
    // Numeric id rides along (provider-native shape): the UUID is the
    // external-API identity, the numeric id the tag-filter encoding.
    site: { name: "Fixture Studio", uuid: TPDB_STUDIO },
    posters: { full: "https://cdn.theporndb.net/fixture-poster.jpg" },
    performers: [],
    tags: [{ id: 70, uuid: TAG_A, name: "Fixture Tag A" }],
    scenes: [],
  };
}
/** The three family-proof rows: exact-label parent, whole-word child, and a
 * letter-overlap tag with no word boundary. One source so the q=Family
 * browse/search snapshot and the family filmography stay identical. */
function tpdbFamilyMovieRows() {
  const row = (
    id: string,
    title: string,
    uuid: string,
    name: string,
    numeric: number,
  ) => ({
    ...tpdbMovieRow(id),
    title,
    tags: [{ id: numeric, uuid, name }],
  });
  return [
    row(TPDB_MOVIE_FAMILY_EXACT, "Family Exact", TAG_FAMILY_PARENT, "Anal", 72),
    row(
      TPDB_MOVIE_FAMILY_CHILD,
      "Family Child",
      TAG_FAMILY_CHILD,
      "Anal Creampie",
      73,
    ),
    row(
      TPDB_MOVIE_FAMILY_WIDE,
      "Family Wide",
      TAG_FAMILY_BOUNDARY,
      "Analingus",
      74,
    ),
  ];
}

function tpdbSiteRow(id: string) {
  return {
    uuid: id,
    id: 4242,
    name: "Fixture Studio",
    url: "https://fixture-studio.example",
    description: "Fixture studio description",
    poster: "https://cdn.theporndb.net/fixture-poster.jpg",
  };
}

// Rows the uncapped-directory test injects into the unfiltered /movies
// snapshot; empty outside it, so every other pin keeps its exact fixture.
interface InjectedMovieRow {
  id: string;
  title: string;
  date: string;
  description: string;
  url: string;
  site: { name: string; uuid: string };
  posters: { full: string };
  performers: never[];
  tags: { id: number; uuid: string; name: string }[];
  scenes: never[];
}

let extraTpdbMovies: InjectedMovieRow[] = [];

// While armed, the unfiltered /movies branch serves extraTpdbMovies as real
// upstream pages: per_page-sized slices, a provider next link while rows
// remain. Reads counts /movies hits, so a test pins the walk depth. Empty
// outside the merged-page walk test, so every other pin keeps its fixture.
let pagedExtraMovies: { reads: number } | undefined;

const HISTORICAL_BROWSE_QUERY = "HistoricalRanges";
const historicalBrowseId = (year: number, index: number) =>
  `b1800000-0000-0000-${year}-${String(index).padStart(12, "0")}`;
const historicalBrowseDate = (year: number, index: number) =>
  index === 39
    ? `${year}-12-31`
    : new Date(Date.UTC(year, 0, index + 1)).toISOString().slice(0, 10);
const historicalBrowseCatalog = [2024, 2012, 2011, 2010, 2005].flatMap((year) =>
  Array.from(
    { length: year === 2024 || year === 2005 ? 2500 : 40 },
    (_, index) => ({
      id: historicalBrowseId(year, index),
      date:
        year === 2024 || year === 2005
          ? `${year}-06-15`
          : historicalBrowseDate(year, index),
    }),
  ),
);
let historicalBrowseMode:
  { reads: { movie: number; scene: number } } | undefined;

function historicalBrowseRows(
  cutoff: string | undefined,
  operation: string | undefined,
  ascending: boolean,
) {
  return historicalBrowseCatalog
    .filter(({ date }) => {
      if (cutoff === undefined) return true;
      switch (operation) {
        case "<":
          return date < cutoff;
        case "<=":
          return date <= cutoff;
        case "=":
          return date === cutoff;
        case ">":
          return date > cutoff;
        case ">=":
          return date >= cutoff;
        default:
          throw new Error(`Unexpected historical date operator: ${operation}`);
      }
    })
    .sort(
      (a, b) =>
        (ascending
          ? a.date.localeCompare(b.date)
          : b.date.localeCompare(a.date)) || a.id.localeCompare(b.id),
    );
}

async function tpdbHandler(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://fixture");
  const p = url.pathname;
  tpdbFx.calls += 1;
  tpdbFx.lastQuery = url.search;
  const auth = String(req.headers.authorization ?? "");
  // Artwork pass-through: no credential may ever arrive here.
  if (p.endsWith(".svg")) {
    tpdbFx.imageAuth = auth;
    res.writeHead(200, { "content-type": "image/svg+xml" });
    res.end(
      '<svg xmlns="http://www.w3.org/2000/svg"><script>fetch("/api/me")</script></svg>',
    );
    return;
  }
  if (p.endsWith(".png") || p.endsWith(".jpg")) {
    tpdbFx.imageAuth = auth;
    res.writeHead(200, { "content-type": "image/png" });
    res.end(artworkSources.get(p) ?? Buffer.from(PNG_1PX));
    return;
  }
  if (tpdbFx.fail > 0) {
    tpdbFx.fail -= 1;
    return json(res, 500, {});
  }
  // Path-matched outage: fail specific upstream reads no matter how many
  // calls a route happens to issue around them.
  if (tpdbFx.failPaths.includes(p)) return json(res, 500, {});
  // Before the Bearer gate so the merge test can assert which requests
  // carried the token instead of seeing a fixture 401.
  if (mergeFixture && (await tpdbMergeHandler(mergeFixture, req, res, p))) {
    return;
  }
  if (auth !== `Bearer ${tpdbToken}`) return json(res, 401, {});
  if (duplicateFixture) {
    // The movie-merge test's source id serves the fixture source too: its
    // plain detail row has no performer, which would skip the metadata rule.
    // The marker test's flipped view reads its pair target as the source.
    if (
      p === `/movies/${DUPLICATE_SOURCE}` ||
      p === `/movies/${TPDB_MERGE_B}` ||
      p === `/movies/${mergePairId(38)}`
    ) {
      return json(res, 200, { data: duplicateFixture.source });
    }
    if (p === "/movies") {
      if (url.searchParams.has("hash")) duplicateFixture.hashReads += 1;
      else if (duplicateFixture.failMetadata) return json(res, 503, {});
      return json(res, 200, {
        data: duplicateFixture.candidates,
        links: { next: null },
      });
    }
  }
  if (p === "/user") return json(res, 200, { data: { name: "Fixture TPDB" } });
  if (p === "/movies") {
    if (
      historicalBrowseMode &&
      url.searchParams.get("q") === HISTORICAL_BROWSE_QUERY
    ) {
      historicalBrowseMode.reads.movie += 1;
      const rows = historicalBrowseRows(
        url.searchParams.get("date") ?? undefined,
        url.searchParams.get("date_operation") ?? undefined,
        url.searchParams.get("orderBy") === "former_released",
      ).filter(
        ({ date }) =>
          !url.searchParams.has("year") ||
          date.slice(0, 4) === url.searchParams.get("year"),
      );
      const page = Number(url.searchParams.get("page") ?? 1);
      const perPage = Number(url.searchParams.get("per_page") ?? 50);
      return json(res, 200, {
        data: rows.slice((page - 1) * perPage, page * perPage).map((row) => ({
          ...tpdbMovieRow(row.id),
          title: `${HISTORICAL_BROWSE_QUERY} ${row.id}`,
          date: row.date,
          tags: [],
        })),
        meta: { total: rows.length },
        links: {
          next:
            page * perPage < rows.length
              ? `http://fixture/movies?page=${page + 1}`
              : null,
        },
      });
    }
    // Family-proof snapshot, isolated behind an exact q marker so the
    // shared unfiltered /movies rows keep feeding every existing
    // assertion unchanged.
    if (url.searchParams.get("q") === "Family") {
      return json(res, 200, {
        data: tpdbFamilyMovieRows(),
        meta: { total: 3 },
        links: {},
      });
    }
    // Isolated behind an exact q marker: a full first page with a provider
    // next link under the fake 10000 cap total — more results exist while
    // the count stays unknown.
    if (url.searchParams.get("q") === "Many") {
      return json(res, 200, {
        data: Array.from({ length: 6 }, (_, i) =>
          tpdbMovieRow(
            `b1c2d3e4-0000-0000-0000-${String(700 + i).padStart(12, "0")}`,
          ),
        ),
        meta: { total: 10000 },
        links: { next: "https://fixture.test/next" },
      });
    }
    // TPDB caps unfiltered totals at the fake 10000 marker; a countable
    // filter (q) yields a real total. Mirrors the live provider behavior.
    // VELV-166: the two rows gain performer credits so a TPDB filmography
    // for the fixture performers returns real credited rows (tpdbCredits
    // maps performers[].id into the details' credits).
    // VELV-240: the amplification test's five studio filters arrive as
    // site ids 555001..555005. Every page keeps a provider `next` link and
    // its one row carries only "Fixture Tag A", so every mapped row fails
    // the browse's local include re-check and each stream walks toward the
    // scan ceiling.
    if ((url.searchParams.get("site_id") ?? "").startsWith("55500")) {
      tpdbFx.pageReads.set(
        "/movies",
        (tpdbFx.pageReads.get("/movies") ?? 0) + 1,
      );
      return json(res, 200, {
        data: [tpdbMovieRow(amplificationMovieId(1))],
        meta: { total: 10000 },
        links: { next: "https://fixture.test/next" },
      });
    }
    // Paged extra rows (merged-page walk test): slice extraTpdbMovies by
    // the upstream paging params so a merged-away window sits on real
    // pages. Only the unfiltered shape is paged; q-pages stay untouched.
    if (pagedExtraMovies && url.searchParams.get("q") === null) {
      pagedExtraMovies.reads += 1;
      const page = Number(url.searchParams.get("page") ?? 1);
      const per = Number(url.searchParams.get("per_page") ?? 50);
      const start = (page - 1) * per;
      return json(res, 200, {
        data: extraTpdbMovies.slice(start, start + per),
        meta: { total: 10000 },
        links:
          start + per < extraTpdbMovies.length
            ? { next: `${tpdbUrl}/movies?page=${page + 1}` }
            : {},
      });
    }
    const realTotal = url.searchParams.get("q") !== null;
    return json(res, 200, {
      // Second row feeds the unified facet shelves an unlinked studio tile
      // (TPDB_STUDIO2) and a counterpart-less genre tile (TAG_C).
      data: [
        {
          ...tpdbMovieRow(TPDB_MOVIE),
          performers: [{ id: TPDB_PERFORMER, name: "Fixture Performer" }],
        },
        {
          ...tpdbMovieRow(TPDB_MOVIE9),
          site: { name: "Second Studio", uuid: TPDB_STUDIO2 },
          tags: [{ id: 71, uuid: TAG_C, name: "Fixture Tag C" }],
          performers: [{ id: TPDB_PERFORMER3, name: "Bulk Fixture Performer" }],
        },
        ...extraTpdbMovies,
      ],
      meta: { total: realTotal ? 1 : 10000 },
      links: {},
    });
  }
  if (p === "/scenes") {
    return json(res, 200, {
      data: [tpdbMovieRow(TPDB_MOVIE2)],
      meta: { total: 10000 },
      links: {},
    });
  }
  if (p === "/performers") {
    const matchSearch = url.searchParams.get("q") === MATCH_NAME;
    return json(res, 200, {
      data: matchSearch
        ? [{ id: TPDB_PERFORMER_MATCH, name: MATCH_NAME }]
        : [{ id: TPDB_PERFORMER, name: "Fixture Performer" }],
      meta: { total: 1 },
      links: {},
    });
  }
  // The match pair's TPDB side: no extras.links, so nothing names its
  // StashDB record; only the published facts can suggest it.
  if (p === `/performers/${TPDB_PERFORMER_MATCH}`) {
    return json(res, 200, {
      data: {
        id: TPDB_PERFORMER_MATCH,
        name: MATCH_NAME,
        extras: { gender: "Female", birthday: "1990-05-04" },
      },
    });
  }
  // The only performer record with a published counterpart URL; TPDB carries
  // these in extras.links, keyed by site name.
  if (p === `/performers/${TPDB_PERFORMER4}`) {
    return json(res, 200, {
      data: {
        id: TPDB_PERFORMER4,
        name: "Linked Fixture Performer",
        extras: {
          links: {
            stashdb: `https://stashdb.org/performers/${STASH_PERFORMER2}`,
          },
        },
      },
    });
  }
  // The user-merge pair's TPDB side, and one not-followed performer with no
  // links: no extras.links, so no provider publishes a counterpart and the
  // catalog link can only come from the account's own stored merge.
  if (p === `/performers/${TPDB_PERFORMER5}`) {
    return json(res, 200, {
      data: { id: TPDB_PERFORMER5, name: "User-Merged Fixture Performer" },
    });
  }
  if (p === `/performers/${TPDB_PERFORMER7}`) {
    return json(res, 200, {
      data: {
        id: TPDB_PERFORMER7,
        name: "Identity-Linked Fixture Performer",
        extras: { links: { twitter: "https://twitter.com/IdentityFixture" } },
      },
    });
  }
  if (p === `/performers/${TPDB_PERFORMER3}`) {
    return json(res, 200, {
      data: { id: TPDB_PERFORMER3, name: "Bulk Fixture Performer" },
    });
  }
  if (p === "/sites") {
    return json(res, 200, {
      data: [tpdbSiteRow(TPDB_STUDIO)],
      meta: { total: 1 },
      links: {},
    });
  }
  // VELV-240: the amplification test's five studio uuids resolve to
  // numeric site ids 555001..555005.
  if (p.startsWith("/sites/2a2b3c4d-0000-0000-517d-")) {
    return json(res, 200, { data: { id: 555000 + Number(p.slice(-1)) } });
  }
  if (p === `/sites/${TPDB_STUDIO}`)
    return json(res, 200, { data: tpdbSiteRow(TPDB_STUDIO) });
  if (p === "/tags") {
    // The suggestion path lists tags with no term and, for the magic
    // no-match term, an empty result — so the route's judged-suggestion
    // branch is reachable in tests.
    const empty = url.searchParams.get("q") === "zznomatchy";
    return json(res, 200, {
      data: empty
        ? []
        : [
            { id: 70, uuid: TAG_A, name: "Fixture Tag A" },
            { id: 194, uuid: TAG_B, name: "Fixture Tag B" },
            ...(tpdbFx.amplifyTags
              ? Array.from({ length: 5 }, (_, i) => ({
                  id: 901 + i,
                  uuid: amplificationFanId(i + 1),
                  name: `Amplify Fan ${i + 1}`,
                }))
              : []),
          ],
      meta: { total: empty ? 0 : tpdbFx.amplifyTags ? 7 : 2 },
      links: {},
    });
  }
  // Performer filmography (the paging-only route). The scenes route keeps a
  // provider `next` link alive so the bulk cap is reachable across pages;
  // the movies route has none, so a bulk pass stops after one page.
  if (p === `/performers/${TPDB_PERFORMER}/scenes`)
    return json(res, 200, {
      data: [tpdbMovieRow(TPDB_MOVIE2)],
      meta: { total: 1 },
      links: { next: "https://fixture.test/next" },
    });
  if (p === `/performers/${TPDB_PERFORMER}/movies`)
    // Fresh movie id: TPDB_MOVIE3 already carries approved intents from the
    // autoApprove and availability tests, which would both collide with the
    // bulk's new pending intent (active-intent unique index) and appear in
    // the owner's request list below. The credited partner feeds the
    // co-appearance rail; credits never reach requests.
    return json(res, 200, {
      data: [
        {
          ...tpdbMovieRow(TPDB_MOVIE5),
          performers: [{ id: TPDB_PERFORMER4, name: "Dee Vine" }],
        },
      ],
      meta: { total: 1 },
      links: {},
    });
  // TPDB_PERFORMER3's movie filmography keeps a provider `next` link alive.
  // (TPDB_PERFORMER's movie route stops after one page, which is what the
  // single-page bulk test asserts.)
  if (p === `/performers/${TPDB_PERFORMER3}/movies`)
    return json(res, 200, {
      data: [
        {
          ...tpdbMovieRow(TPDB_MOVIE6),
          // VELV-166: the filmography row credits her, so an all-mode
          // browse whose entries re-check credits returns real rows.
          performers: [{ id: TPDB_PERFORMER3, name: "Bulk Fixture Performer" }],
        },
      ],
      meta: { total: 1 },
      links: { next: "https://fixture.test/next" },
    });
  // VELV-211: one row whose provider id is UPPERCASE, plus 100 unfiled
  // backlog rows behind it over five 24-row pages. With the fold the
  // pre-skip frees the cap slot for the backlog; without it the mixed-case
  // row 409-skips inside the pass and costs one backlog title.
  if (p === `/performers/${TPDB_PERFORMER_MIXED}/movies`) {
    const page = Number(url.searchParams.get("page") ?? "1");
    const start = (page - 1) * 24;
    const rows = [
      tpdbMovieRow(TPDB_MOVIE_MIXED_UPPER),
      ...Array.from({ length: 100 }, (_, i) =>
        tpdbMovieRow(bulkMixedBacklogId(i + 1)),
      ),
    ];
    return json(res, 200, {
      data: rows.slice(start, start + 24),
      meta: { total: 101 },
      links: page < 5 ? { next: "https://fixture.test/next" } : {},
    });
  }
  // The bulk cap test's filmography: full pages of the same 24 readable
  // titles and a `next` link that never ends, so the pass fills the
  // 100-title cap inside the page ceiling.
  if (p === `/performers/${TPDB_PERFORMER_FULL}/movies`) {
    tpdbFx.pageReads.set(p, (tpdbFx.pageReads.get(p) ?? 0) + 1);
    return json(res, 200, {
      data: TPDB_FULL_PAGE_MOVIES.map(tpdbMovieRow),
      meta: { total: 10000 },
      links: { next: "https://fixture.test/next" },
    });
  }
  if (
    p === `/performers/${TPDB_PERFORMER_UNREADABLE}/movies` ||
    p === `/performers/${TPDB_PERFORMER_SPARSE}/movies`
  ) {
    tpdbFx.pageReads.set(p, (tpdbFx.pageReads.get(p) ?? 0) + 1);
    // A non-uuid id fails the mapper: a raw row, never a mapped survivor.
    const unreadable = Array.from({ length: 23 }, (_, i) => ({
      ...tpdbMovieRow(TPDB_MOVIE_SPARSE),
      id: `not-a-uuid-${i}`,
    }));
    return json(res, 200, {
      data:
        p === `/performers/${TPDB_PERFORMER_SPARSE}/movies`
          ? [tpdbMovieRow(TPDB_MOVIE_SPARSE), ...unreadable]
          : unreadable,
      meta: { total: 10000 },
      links: { next: "https://fixture.test/next" },
    });
  }
  // Five 24-row pages of distinct titles (120 total); the first four pages
  // carry a provider `next` link, the last runs dry. The bulk continuation
  // test files the first 100 on one pass and the remaining 20 on the next.
  if (p === `/performers/${TPDB_PERFORMER_PAGING}/movies`) {
    const page = Number(url.searchParams.get("page") ?? "1");
    const start = (page - 1) * 24;
    return json(res, 200, {
      data: Array.from({ length: 24 }, (_, i) => ({
        ...tpdbMovieRow(bulkContinuationId(start + i + 1)),
        title: `Bulk Continuation ${start + i + 1}`,
      })),
      meta: { total: 120 },
      links: page < 5 ? { next: "https://fixture.test/next" } : {},
    });
  }
  // Same walk as PAGING, own band: the pending-cap test reads five pages to
  // fill the pass's 100-title cap, then the account's pending cap refuses.
  if (p === `/performers/${TPDB_PERFORMER_CAPFILL}/movies`) {
    tpdbFx.pageReads.set(p, (tpdbFx.pageReads.get(p) ?? 0) + 1);
    const page = Number(url.searchParams.get("page") ?? "1");
    const start = (page - 1) * 24;
    return json(res, 200, {
      data: Array.from({ length: 24 }, (_, i) => ({
        ...tpdbMovieRow(capFillId(start + i + 1)),
        title: `Pending Cap ${start + i + 1}`,
      })),
      meta: { total: 120 },
      links: page < 5 ? { next: "https://fixture.test/next" } : {},
    });
  }
  // Family-proof filmography: every row this performer could return is one
  // of the three family rows, so hide/exclude/include behavior is fully
  // observable on a single page.
  if (p === `/performers/${TPDB_PERFORMER_FAMILY}/movies`)
    return json(res, 200, {
      data: tpdbFamilyMovieRows(),
      meta: { total: 3 },
      links: {},
    });
  if (p === `/movies/${TPDB_MOVIE}`)
    return json(res, 200, { data: tpdbMovieRow(TPDB_MOVIE) });
  if (p === `/movies/${TPDB_MOVIE_YEAR}`)
    return json(res, 200, { data: tpdbMovieRow(TPDB_MOVIE_YEAR) });
  if (p === `/movies/${TPDB_MOVIE4}`)
    return json(res, 200, { data: tpdbMovieRow(TPDB_MOVIE4) });
  if (p === `/movies/${TPDB_MOVIE_AVAIL}`)
    return json(res, 200, { data: tpdbMovieRow(TPDB_MOVIE_AVAIL) });
  if (p === `/movies/${TPDB_MOVIE_SCAN}`)
    return json(res, 200, { data: tpdbMovieRow(TPDB_MOVIE_SCAN) });
  // The merge tests' three records: mergeMovies reads both details before
  // it stores a link, so every id the tests pair must be fetchable here.
  if (p === `/movies/${TPDB_MERGE_A}`)
    return json(res, 200, { data: tpdbMovieRow(TPDB_MERGE_A) });
  if (p === `/movies/${TPDB_MERGE_B}`)
    return json(res, 200, { data: tpdbMovieRow(TPDB_MERGE_B) });
  if (p === `/movies/${TPDB_MERGE_C}`)
    return json(res, 200, { data: tpdbMovieRow(TPDB_MERGE_C) });
  // VELV-318's pair: mergeMovies reads both details before it stores the
  // link, so both ids must be fetchable here too.
  if (p === `/movies/${VELV318_PRIMARY}`)
    return json(res, 200, { data: tpdbMovieRow(VELV318_PRIMARY) });
  if (p === `/movies/${VELV318_MERGED}`)
    return json(res, 200, { data: tpdbMovieRow(VELV318_MERGED) });
  if (p === `/movies/${VELV318_PAIR1_PRIMARY}`)
    return json(res, 200, { data: tpdbMovieRow(VELV318_PAIR1_PRIMARY) });
  if (p === `/movies/${VELV318_PAIR1_MERGED}`)
    return json(res, 200, { data: tpdbMovieRow(VELV318_PAIR1_MERGED) });
  if (p === `/movies/${VELV318_PAIR2_PRIMARY}`)
    return json(res, 200, { data: tpdbMovieRow(VELV318_PAIR2_PRIMARY) });
  if (p === `/movies/${VELV318_PAIR2_MERGED}`)
    return json(res, 200, { data: tpdbMovieRow(VELV318_PAIR2_MERGED) });
  json(res, 404, {});
}

// --- M3 fixtures: StashDB graphql ---

const stashdbKey = "stash-fixture-key";
// hits counts every request, even ones the apikey check refuses, so a test
// can prove that no StashDB request happened at all.
const stashdbFx = { hits: 0, fail: 0, calls: 0, lastQuery: "", lastVars: "" };

// Scenes the uncapped-directory test injects into the queryScenes snapshot;
// empty outside it, so every other pin keeps its exact fixture.
interface InjectedSceneRow {
  id: string;
  title: string;
  date: string;
  duration: number;
  urls: never[];
  images: never[];
  studio: { id: string; name: string };
  tags: { id: string; name: string }[];
  performers: never[];
}

let extraStashScenes: InjectedSceneRow[] = [];

async function stashdbHandler(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  stashdbFx.hits += 1;
  if (String(req.headers.apikey ?? "") !== stashdbKey) {
    return json(res, 401, {});
  }
  if (stashdbFx.fail > 0) {
    stashdbFx.fail -= 1;
    return json(res, 500, {});
  }
  stashdbFx.calls += 1;
  const body = await readBody(req);
  const query = typeof body.query === "string" ? body.query : "";
  stashdbFx.lastVars = JSON.stringify(body.variables ?? null);
  // Identity probe for the credential check: `query { me { ... } }`.
  if (/\{\s*me\s*\{/.test(query)) {
    return json(res, 200, {
      data: { me: { id: "fixture-user", name: "Fixture StashDB", roles: [] } },
    });
  }
  if (query.includes("queryStudios")) {
    // studioCounterpart matches the exact stored URL: the one published
    // theporndb.net/studios/<uuid> pair resolves; every other URL is
    // authoritative absence.
    const vars = body.variables as
      { url?: unknown; input?: { url?: unknown } } | undefined;
    const url = vars?.url ?? vars?.input?.url;
    return json(res, 200, {
      data: {
        queryStudios:
          url === `https://theporndb.net/studios/${TPDB_STUDIO}`
            ? [{ id: STASH_STUDIO, name: "Fixture Studio", deleted: false }]
            : [],
      },
    });
  }
  if (query.includes("searchStudio")) {
    return json(res, 200, {
      data: {
        searchStudio: [
          { id: STASH_STUDIO, name: "Fixture Studio", deleted: false },
        ],
      },
    });
  }
  if (query.includes("queryScenes")) {
    const input = (
      body.variables as
        | {
            f?: {
              text?: string;
              date?: { value: string; modifier: string };
              sort?: string;
              direction?: string;
              page?: number;
              per_page?: number;
            };
          }
        | undefined
    )?.f;
    if (historicalBrowseMode && input?.text === HISTORICAL_BROWSE_QUERY) {
      historicalBrowseMode.reads.scene += 1;
      const operators: Record<string, string> = {
        LESS_THAN: "<",
        EQUALS: "=",
        GREATER_THAN: ">",
      };
      const rows = historicalBrowseRows(
        input.date?.value,
        input.date ? operators[input.date.modifier] : undefined,
        input.sort === "DATE" && input.direction === "ASC",
      );
      const page = input.page ?? 1;
      const perPage = input.per_page ?? 50;
      return json(res, 200, {
        data: {
          queryScenes: {
            count: rows.length,
            scenes: rows
              .slice((page - 1) * perPage, page * perPage)
              .map((row) => ({
                ...row,
                title: `${HISTORICAL_BROWSE_QUERY} ${row.id}`,
                duration: 600,
                urls: [],
                images: [],
                studio: { id: STASH_STUDIO, name: "Fixture Studio" },
                tags: [],
                performers: [],
              })),
          },
        },
      });
    }
    return json(res, 200, {
      data: {
        queryScenes: {
          count: 1 + extraStashScenes.length,
          scenes: [
            {
              id: STASH_SCENE,
              title: "Fixture Scene",
              date: "2024-05-06",
              duration: 600,
              urls: [],
              images: [{ url: STASH_IMAGE }],
              studio: { id: STASH_STUDIO, name: "Fixture Studio" },
              tags: [{ id: TAG_B, name: "Fixture Stash Tag" }],
              performers: [],
            },
            ...extraStashScenes,
          ],
        },
      },
    });
  }
  if (query.includes("searchPerformers")) {
    const term = (body.variables as { t?: unknown } | undefined)?.t;
    const performers =
      term === MATCH_NAME
        ? stashMatchRows
        : [
            {
              id: STASH_PERFORMER,
              name: "Fixture Performer",
              deleted: false,
              images: [],
            },
          ];
    return json(res, 200, {
      data: {
        searchPerformers: { count: performers.length, performers },
      },
    });
  }
  // The match pair's StashDB side and its decoy, plus one performer StashDB
  // authoritatively lacks (a null dataKey, not an outage).
  if (query.includes("findPerformer")) {
    const wanted = (body.variables as { id?: unknown } | undefined)?.id;
    const row = stashMatchRows.find((r) => r.id === wanted);
    if (row !== undefined) {
      return json(res, 200, { data: { findPerformer: row } });
    }
    if (wanted === STASH_PERFORMER_GONE) {
      return json(res, 200, { data: { findPerformer: null } });
    }
  }
  // Only the counterpart of the linked TPDB record resolves, plus the
  // user-merge pair's StashDB side; every other StashDB performer detail
  // stays absent (data null), as before.
  if (query.includes("findPerformer")) {
    const wanted = (body.variables as { id?: unknown } | undefined)?.id;
    return json(res, 200, {
      data:
        wanted === STASH_PERFORMER2
          ? {
              findPerformer: {
                id: STASH_PERFORMER2,
                name: "Linked Fixture Performer",
                deleted: false,
                aliases: [],
                urls: [],
                images: [],
              },
            }
          : wanted === STASH_PERFORMER3
            ? {
                findPerformer: {
                  id: STASH_PERFORMER3,
                  name: "User-Merged Fixture Performer",
                  deleted: false,
                  aliases: [],
                  urls: [],
                  images: [],
                },
              }
            : null,
    });
  }
  if (query.includes("queryTags")) {
    // The complete listing the counterpart lookup reads for pairing (and
    // the free-text expansion walk): TAG_D ("fixture-tag-a") is TAG_A's
    // same-normalized-name twin; every other row is a near-miss that must
    // stay unlinked.
    return json(res, 200, {
      data: {
        queryTags: {
          count: 2,
          tags: [
            { id: TAG_D, name: "fixture-tag-a" },
            { id: TAG_B, name: "Fixture Stash Tag" },
          ],
        },
      },
    });
  }
  if (query.includes("searchTag")) {
    // listCatalogTags (the no-match suggestion path) inlines the empty
    // term; the counterpart lookup left searchTag for the queryTags
    // listing above. A cold picker search goes native with a real term
    // and finds nothing here, so the judged-suggestion branch stays
    // reachable.
    const term = (body.variables as { t?: string } | undefined)?.t;
    return json(res, 200, {
      data: {
        searchTag:
          term === undefined || term === ""
            ? [{ id: TAG_B, name: "Fixture Stash Tag" }]
            : [],
      },
    });
  }
  // Studio detail read (discover enrichment, catalog detail): one studio
  // with a provider-hosted logo; every other id is authoritative absence.
  if (query.includes("findStudio")) {
    const wanted = (body.variables as { id?: unknown } | undefined)?.id;
    return json(res, 200, {
      data:
        wanted === STASH_STUDIO
          ? {
              findStudio: {
                id: STASH_STUDIO,
                name: "Fixture Studio",
                deleted: false,
                // The published cross-provider URL is what pairs this
                // studio with its TPDB counterpart on the Studios rail.
                urls: [
                  {
                    url: `https://theporndb.net/studios/${TPDB_STUDIO}`,
                    type: "STUDIO",
                  },
                ],
                images: [{ url: STASH_IMAGE }],
                parent: null,
                child_studios: [],
              },
            }
          : // The documented absence signal for find* queries: a null
            // dataKey without errors. A bare null data object reads as an
            // outage and would name StashDB on the shelf instead of
            // resolving nothing.
            { findStudio: null },
    });
  }
  json(res, 200, { data: null });
}

// Real StashDB HTTP dispatches, one per request the fixture receives,
// whether it carries one query or an aliased batch.
const stashDispatches = { count: 0 };

// Velvarr batches concurrent StashDB lookups into one aliased document
// (s0: findStudio(id: $id0) {…} s1: …). The fixtures answer single
// queries, so this wrapper replays each alias as its own single query
// against the handler and merges the answers by alias, with each
// GraphQL error's path moved under its alias. A non-200 single answer
// fails the whole batch, as an HTTP-level failure does upstream.
function unbatchStash(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const replay = async (
    req: IncomingMessage,
    raw: string,
  ): Promise<{ status: number; text: string }> => {
    const fake = Object.assign(Readable.from([Buffer.from(raw)]), {
      headers: req.headers,
      url: req.url,
      method: req.method,
    }) as unknown as IncomingMessage;
    let status = 200;
    let text = "";
    const sink = {
      writeHead(code: number) {
        status = code;
        return sink;
      },
      end(chunk?: string) {
        text = chunk ?? "";
      },
    } as unknown as ServerResponse;
    await handler(fake, sink);
    return { status, text };
  };
  return async (req, res) => {
    stashDispatches.count += 1;
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    const body = (raw ? JSON.parse(raw) : {}) as {
      query?: unknown;
      variables?: Record<string, unknown>;
    };
    const query = typeof body.query === "string" ? body.query : "";
    const aliases = [...query.matchAll(/\bs(\d+): (\w+)\(/g)];
    if (aliases.length === 0) {
      const single = await replay(req, raw);
      res.writeHead(single.status, { "content-type": "application/json" });
      res.end(single.text);
      return;
    }
    const data: Record<string, unknown> = {};
    const errors: unknown[] = [];
    for (const [n, match] of aliases.entries()) {
      const index = match[1]!;
      const alias = `s${index}`;
      const end = aliases[n + 1]?.index ?? query.lastIndexOf("}");
      const field = query
        .slice(match.index! + alias.length + 2, end)
        .replace(/\$([A-Za-z_]+)\d+/g, "$$$1");
      const variables = Object.fromEntries(
        Object.entries(body.variables ?? {}).flatMap(([name, value]) => {
          const m = /^(.*\D)(\d+)$/.exec(name);
          return m !== null && m[2] === index ? [[m[1]!, value]] : [];
        }),
      );
      const single = await replay(
        req,
        JSON.stringify({ query: `query { ${field} }`, variables }),
      );
      if (single.status !== 200) {
        res.writeHead(single.status, { "content-type": "application/json" });
        res.end(single.text);
        return;
      }
      const answer = JSON.parse(single.text) as {
        data?: Record<string, unknown> | null;
        errors?: { path?: unknown[] }[];
      };
      data[alias] = answer.data?.[match[2]!] ?? null;
      for (const error of answer.errors ?? []) {
        errors.push({
          ...error,
          path: [alias, ...(error.path ?? []).slice(1)],
        });
      }
    }
    json(res, 200, { data, ...(errors.length > 0 ? { errors } : {}) });
  };
}

function listen(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
): Promise<{ server: Server; url: string }> {
  const { promise, resolve } = Promise.withResolvers<{
    server: Server;
    url: string;
  }>();
  const server = createServer((req, res) => {
    void handler(req, res);
  });
  server.listen(0, "127.0.0.1", () => {
    const address = server.address() as { port: number };
    const url = `http://127.0.0.1:${address.port}`;
    allowArtworkFixture(url);
    resolve({ server, url });
  });
  return promise;
}

function segments(pathname: string): string[] {
  return pathname
    .replace(/^\/+/, "")
    .split("/")
    .map((part) => decodeURIComponent(part));
}

type Handler = (
  request: Request,
  context: { params: Promise<{ path: string[] }> },
) => Promise<Response>;
let api: { GET: Handler; POST: Handler; PATCH: Handler; DELETE: Handler };
let closeStorage: () => void;
let getAcquisitionByReference: (media: {
  provider: "tpdb" | "stashdb";
  kind: "movie" | "scene";
  id: string;
}) => { id: string; state: string } | null;
let recordAcquisitionObservation: (
  id: string,
  observation: unknown,
  claimToken?: string,
) => unknown;

async function call(
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  init: {
    origin?: string | null;
    cookie?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
): Promise<Response> {
  const headers: Record<string, string> = {};
  const origin = init.origin === undefined ? ORIGIN : init.origin;
  if (origin) headers.origin = origin;
  if (init.cookie) headers.cookie = init.cookie;
  if (init.body !== undefined) headers["content-type"] = "application/json";
  Object.assign(headers, init.headers);
  const request = new Request(ORIGIN + path, {
    method,
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const handler =
    method === "GET"
      ? api.GET
      : method === "POST"
        ? api.POST
        : method === "DELETE"
          ? api.DELETE
          : api.PATCH;
  return handler(request, {
    params: Promise.resolve({ path: segments(new URL(path, ORIGIN).pathname) }),
  });
}

function cookieOf(response: Response): string {
  return (response.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
}

async function loginAs(name: string): Promise<string> {
  const attempt = () =>
    call("POST", "/api/login", {
      body: { username: name, password: `pass-${name}` },
    });
  let res = await attempt();
  // CI run 45055559291 failed one login with 502 upstream_unavailable
  // ("Jellyfin could not be reached."): the upstream fetch threw, so the
  // fixture never returned a status. The runner was saturated — four test
  // files on four vCPUs, directly after the 50 000-row pagination test —
  // while the keep-alive defaults probe clean and six stressed runs pass.
  // That points at runner timing, not app code. One retry rides out the
  // transient; a real outage fails every login, so the second response is
  // still asserted below.
  if (res.status === 502) {
    await res.text();
    res = await attempt();
  }
  const text = await res.text();
  assert.equal(
    res.status,
    200,
    `login as ${name} failed: ${res.status} ${text}`,
  );
  const cookie = cookieOf(res);
  assert.match(cookie, /^velvarr_session=/);
  return cookie;
}

async function errorShape(
  response: Response,
  minStatus = 400,
): Promise<{ code: string; message: string }> {
  assert.ok(
    response.status >= minStatus,
    `expected status >= ${minStatus}, got ${response.status}`,
  );
  const body = (await response.json()) as {
    error?: { code?: unknown; message?: unknown };
  };
  assert.ok(
    body.error &&
      typeof body.error.code === "string" &&
      typeof body.error.message === "string",
  );
  return body.error as { code: string; message: string };
}

/**
 * Standalone boot for tests that must pass alone (--test-name-pattern):
 * setup commit, account import, the standing grants, provider env and the
 * Whisparr integration, in the same shapes the file-order tests create
 * them. A no-op once the suite has initialized, so the full file runs
 * unchanged.
 */
async function boot(): Promise<void> {
  // Providers read credentials and base at call time; point them at the
  // fixtures. Same values the catalog-search and studio-search tests arm.
  process.env.TPDB_API_TOKEN = tpdbToken;
  process.env.TPDB_BASE_URL = tpdbUrl;
  process.env.STASHDB_API_KEY = stashdbKey;
  process.env.STASHDB_BASE_URL = stashdbUrl;
  const status = (await (await call("GET", "/api/status")).json()) as {
    initialized: boolean;
  };
  if (status.initialized) return;
  const owner = cookieOf(
    await call("POST", "/api/setup", {
      body: { ...inspectBody(), libraryIds: [MOVIES_LIB, SHOWS_LIB] },
    }),
  );
  assert.match(owner, /^velvarr_session=/);
  assert.equal(
    (await call("POST", "/api/admin/users/import", { cookie: owner })).status,
    200,
  );
  fx.grants.set(MEMBER_ID, [MOVIES_LIB]);
  fx.grants.set(NOGRANT_ID, []);
  const enables: [
    string,
    { enabled: boolean; role: string; libraryIds: string[] },
  ][] = [
    [MEMBER_ID, { enabled: true, role: "requester", libraryIds: [MOVIES_LIB] }],
    [MEMBER2_ID, { enabled: true, role: "requester", libraryIds: [SHOWS_LIB] }],
    [NOGRANT_ID, { enabled: true, role: "requester", libraryIds: [] }],
  ];
  for (const [id, body] of enables) {
    assert.equal(
      (
        await call("PATCH", `/api/admin/users/${id}`, {
          cookie: owner,
          body,
        })
      ).status,
      200,
    );
  }
  // The standing Whisparr integration, with the pathMappings the
  // availability path-correlation logic reads.
  assert.equal(
    (
      await call("PATCH", "/api/admin/integrations", {
        cookie: owner,
        body: {
          jellyfinUrl,
          jellyfinExternalUrl: jellyfinUrl,
          whisparrUrl,
          whisparrApiKey: whisparrKey,
          pathMappings: [
            { whisparrPrefix: "/data/whisparr", jellyfinPrefix: "/media" },
          ],
        },
      })
    ).status,
    200,
  );
}

// --- tests ---

before(async () => {
  ({ server: jellyfinServer, url: jellyfinUrl } =
    await listen(jellyfinHandler));
  ({ server: whisparrServer, url: whisparrUrl } =
    await listen(whisparrHandler));
  ({ server: tpdbServer, url: tpdbUrl } = await listen(tpdbHandler));
  ({ server: stashdbServer, url: stashdbUrl } = await listen(
    unbatchStash(stashdbHandler),
  ));
  ({ server: otherServer, url: otherServerUrl } = await listen(
    differentServerHandler,
  ));
  // Dynamic import required: the env block above must exist before storage binds,
  // and the [...path] bracket directory is not addressable as a static ESM specifier.
  const routeHref = pathToFileURL(
    fileURLToPath(
      new URL("../src/app/api/[...path]/route.ts", import.meta.url),
    ),
  ).href;
  api = (await import(routeHref)) as {
    GET: Handler;
    POST: Handler;
    PATCH: Handler;
    DELETE: Handler;
  };
  const storageHref = pathToFileURL(
    fileURLToPath(new URL("../src/server/storage.ts", import.meta.url)),
  ).href;
  const storage = (await import(storageHref)) as {
    closeStorage: () => void;
    getAcquisitionByReference: (media: {
      provider: "tpdb" | "stashdb";
      kind: "movie" | "scene";
      id: string;
    }) => { id: string; state: string } | null;
    recordAcquisitionObservation: (
      id: string,
      observation: unknown,
      claimToken?: string,
    ) => unknown;
  };
  ({ closeStorage, getAcquisitionByReference, recordAcquisitionObservation } =
    storage);
});

// Oracle: readJson's verdict is decided by the bytes themselves — oversize
// always rejects 413 payload_too_large; an empty body resolves {}; a valid
// JSON object resolves to that exact object; other valid JSON rejects 400
// invalid_body; unparseable bytes reject 400 invalid_json. JSON.parse on the
// same bytes is the independent reference, so an always-{} or always-throw
// implementation cannot pass.
test("readJson: every body yields a plain object or an AppError", async () => {
  const arbitraryBody = fc.oneof(
    fc.uint8Array({ minLength: 0, maxLength: 2000 }),
    fc.uint8Array({ minLength: 32769, maxLength: 36000 }),
    fc
      .jsonValue()
      .map((value) => new TextEncoder().encode(JSON.stringify(value))),
  );
  await fc.assert(
    fc.asyncProperty(arbitraryBody, async (bytes) => {
      const request = new Request("http://127.0.0.1/t", {
        method: "POST",
        body: bytes,
        // undici sets content-length at dispatch, not on a constructed
        // Request; the header routes oversize bodies through readJson's
        // declared-length guard instead of only the stream-count guard.
        headers: { "content-length": String(bytes.length) },
      });
      const oversize = bytes.length > BODY_LIMIT_BYTES;
      const text = new TextDecoder().decode(bytes);
      let expectedObject: object | undefined;
      let expectedCode: string | undefined;
      if (!oversize && text.trim() !== "") {
        try {
          const expected: unknown = JSON.parse(text);
          if (
            typeof expected === "object" &&
            expected !== null &&
            !Array.isArray(expected)
          ) {
            expectedObject = expected as Record<string, unknown>;
          } else {
            expectedCode = "invalid_body";
          }
        } catch {
          expectedCode = "invalid_json";
        }
      }
      try {
        const parsed = await readJson(request);
        assert.ok(!oversize, `oversize body resolved: ${bytes.length} bytes`);
        assert.equal(expectedCode, undefined, "resolved where 400 expected");
        assert.deepEqual(parsed, expectedObject ?? {});
      } catch (error) {
        assert.ok(error instanceof AppError, `non-AppError: ${String(error)}`);
        if (oversize) {
          assert.equal(error.status, 413);
          assert.equal(error.code, "payload_too_large");
        } else {
          assert.equal(error.status, 400);
          assert.equal(error.code, expectedCode);
        }
      }
    }),
  );
});

after(() => {
  for (const server of [
    jellyfinServer,
    whisparrServer,
    tpdbServer,
    otherServer,
    stashdbServer,
  ]) {
    server.closeAllConnections?.();
    server.close();
  }
  closeStorage();
  rmTempDir(apiDataDir);
});

test("public surface: health, status, unknown routes", async () => {
  const health = await call("GET", "/api/health");
  assert.deepEqual(await health.json(), { ok: true });

  const status = await call("GET", "/api/status");
  assert.deepEqual(await status.json(), {
    initialized: false,
    setupReady: true,
  });

  const unknown = await call("GET", "/api/nope");
  assert.equal(unknown.status, 404);
  assert.ok(((await unknown.json()) as { error: object }).error);

  const wrongMethod = await call("GET", "/api/login");
  assert.equal(wrongMethod.status, 404);

  const traversal = await call("GET", "/api/library/../../status");
  assert.notEqual(traversal.status, 200);
});

test("update chip: surfaces once per check, untrusted urls and failure degrade to null", async () => {
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () =>
      Response.json({
        tag_name: "v9.9.9",
        html_url: "https://github.com/Skare69/velvarr/releases/tag/v9.9.9",
      })) as typeof fetch;
    resetUpdateCache();
    const newer = await call("GET", "/api/update");
    assert.equal(newer.status, 200);
    assert.deepEqual(await newer.json(), {
      update: {
        version: "9.9.9",
        url: "https://github.com/Skare69/velvarr/releases/tag/v9.9.9",
      },
    });

    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return Response.json({
        tag_name: "v9.9.9",
        html_url: "https://github.com/Skare69/velvarr/releases/tag/v9.9.9",
      });
    }) as typeof fetch;
    resetUpdateCache();
    // The route needs no auth: a burst of parallel hits on a cold or expired
    // cache must fan out to one github fetch, not one per caller (the client
    // dedupes the same way with updatePromise ??=).
    const shared = await Promise.all(
      Array.from({ length: 5 }, () => call("GET", "/api/update")),
    );
    assert.equal(calls, 1);
    for (const res of shared) {
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), {
        update: {
          version: "9.9.9",
          url: "https://github.com/Skare69/velvarr/releases/tag/v9.9.9",
        },
      });
    }

    // html_url becomes the chip href; a payload pointing anywhere but this
    // repo's release pages is unexpected, not a link to render.
    globalThis.fetch = (async () =>
      Response.json({
        tag_name: "v9.9.9",
        html_url: "https://evil.example/releases/v9.9.9",
      })) as typeof fetch;
    resetUpdateCache();
    const untrusted = await call("GET", "/api/update");
    assert.deepEqual(await untrusted.json(), { update: null });

    globalThis.fetch = (async () =>
      new Response("rate limited", { status: 403 })) as typeof fetch;
    resetUpdateCache();
    const degraded = await call("GET", "/api/update");
    assert.deepEqual(await degraded.json(), { update: null });

    // A non-OK status degrades even when the body happens to carry a valid
    // payload, and only a *leading* v is stripped from the tag: a malformed
    // tag must not become a chip (1.v0.0 would otherwise strip to 1.0.0).
    globalThis.fetch = (async () =>
      Response.json(
        {
          tag_name: "v9.9.9",
          html_url: "https://github.com/Skare69/velvarr/releases/tag/v9.9.9",
        },
        { status: 403 },
      )) as typeof fetch;
    resetUpdateCache();
    const nonOk = await call("GET", "/api/update");
    assert.deepEqual(await nonOk.json(), { update: null });

    globalThis.fetch = (async () =>
      Response.json({
        tag_name: "1.v0.0",
        html_url: "https://github.com/Skare69/velvarr/releases/tag/1.v0.0",
      })) as typeof fetch;
    resetUpdateCache();
    const malformed = await call("GET", "/api/update");
    assert.deepEqual(await malformed.json(), { update: null });
  } finally {
    globalThis.fetch = realFetch;
    resetUpdateCache();
  }
});

test("update chip: VELVARR_UPDATE_CHECK=0 opts out with no github call", async () => {
  const realFetch = globalThis.fetch;
  const hadEnv = "VELVARR_UPDATE_CHECK" in process.env;
  const realEnv = process.env.VELVARR_UPDATE_CHECK;
  let calls = 0;
  try {
    process.env.VELVARR_UPDATE_CHECK = "0";
    globalThis.fetch = (async () => {
      calls++;
      return Response.json({ tag_name: "v9.9.9", html_url: "x" });
    }) as typeof fetch;
    resetUpdateCache();
    const optedOut = await call("GET", "/api/update");
    assert.equal(optedOut.status, 200);
    assert.deepEqual(await optedOut.json(), { update: null });
    assert.equal(calls, 0);
  } finally {
    if (hadEnv) process.env.VELVARR_UPDATE_CHECK = realEnv;
    else delete process.env.VELVARR_UPDATE_CHECK;
    globalThis.fetch = realFetch;
    resetUpdateCache();
  }
});

test("update chip: cache windows — one hour after success, one minute after failure", async () => {
  const realFetch = globalThis.fetch;
  const realNow = Date.now;
  let now = 1_700_000_000_000;
  let calls = 0;
  let seenUrl = "";
  let seenAccept = "";
  let stub: () => Response = () => Response.json({});
  try {
    // docs/configuration.md promises github is asked "at most once an hour after a
    // success" and at most once a minute while it fails. The windows are
    // hardcoded here, not imported, so swapping FRESH_MS or
    // FAILURE_BACKOFF_MS in src/server/update.ts fails this test.
    Date.now = () => now;
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      calls++;
      seenUrl = String(input);
      seenAccept =
        (init?.headers as Record<string, string> | undefined)?.accept ?? "";
      return stub();
    }) as typeof fetch;

    // A success is trusted for one hour: 1 ms inside the window is served
    // from cache, exactly 1 h later github is asked again.
    stub = () =>
      Response.json({
        tag_name: "v9.9.9",
        html_url: "https://github.com/Skare69/velvarr/releases/tag/v9.9.9",
      });
    resetUpdateCache();
    const first = await call("GET", "/api/update");
    assert.deepEqual(await first.json(), {
      update: {
        version: "9.9.9",
        url: "https://github.com/Skare69/velvarr/releases/tag/v9.9.9",
      },
    });
    assert.equal(
      seenUrl,
      "https://api.github.com/repos/Skare69/velvarr/releases/latest",
    );
    assert.equal(seenAccept, "application/vnd.github+json");
    assert.equal(calls, 1);
    now += 60 * 60 * 1000 - 1;
    await call("GET", "/api/update");
    assert.equal(calls, 1);
    now += 1;
    await call("GET", "/api/update");
    assert.equal(calls, 2);

    // A failed check arms a one-minute backoff, not a no-update window
    // (VELV-135): calls inside the window cost github nothing and share the
    // last successful answer — null here, because resetUpdateCache left no
    // prior success to serve. The failure reason logs once per window.
    stub = () => new Response("rate limited", { status: 403 });
    resetUpdateCache();
    const warnings: string[] = [];
    const realWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    try {
      const degraded = await call("GET", "/api/update");
      assert.deepEqual(await degraded.json(), { update: null });
      assert.equal(calls, 3);
      assert.equal(warnings.length, 1);
      for (let i = 0; i < 4; i++) {
        const again = await call("GET", "/api/update");
        assert.deepEqual(await again.json(), { update: null });
      }
      // Exactly one github fetch inside the backoff window, one log line.
      assert.equal(calls, 3);
      assert.equal(warnings.length, 1);

      // Past the window the check runs again: a tag older than the current
      // build still answers null — a failure never fabricates a no-update
      // answer (VELV-125), and a real recovery surfaces real state.
      now += 60 * 1000 + 1;
      stub = () =>
        Response.json({
          tag_name: "v0.0.1",
          html_url: "https://github.com/Skare69/velvarr/releases/tag/v0.0.1",
        });
      const older = await call("GET", "/api/update");
      assert.deepEqual(await older.json(), { update: null });
      assert.equal(calls, 4);
    } finally {
      console.warn = realWarn;
    }
  } finally {
    Date.now = realNow;
    globalThis.fetch = realFetch;
    resetUpdateCache();
  }
});

test("update chip: a 403/429 retry-after or x-ratelimit-reset extends the failure backoff", async () => {
  const realFetch = globalThis.fetch;
  const realNow = Date.now;
  // Divisible by 1000, so the epoch-second math stays exact.
  let now = 1_700_000_000_000;
  let calls = 0;
  try {
    Date.now = () => now;
    globalThis.fetch = (async () => {
      calls++;
      return new Response("rate limited", {
        status: 403,
        headers: { "retry-after": "120" },
      });
    }) as typeof fetch;
    resetUpdateCache();
    const degraded = await call("GET", "/api/update");
    assert.deepEqual(await degraded.json(), { update: null });
    assert.equal(calls, 1);
    // 61 s in: past the default 60 s backoff, still inside the honored
    // retry-after — github is not asked again.
    now += 61 * 1000;
    const held = await call("GET", "/api/update");
    assert.deepEqual(await held.json(), { update: null });
    assert.equal(calls, 1);

    // A 429 carrying x-ratelimit-reset (epoch seconds) honors the reset
    // the same way.
    now += 60 * 1000; // 121 s in: the retry-after window has expired
    globalThis.fetch = (async () => {
      calls++;
      return new Response("rate limited", {
        status: 429,
        headers: {
          "x-ratelimit-reset": String(Math.floor((now + 90 * 1000) / 1000)),
        },
      });
    }) as typeof fetch;
    const limited = await call("GET", "/api/update");
    assert.deepEqual(await limited.json(), { update: null });
    assert.equal(calls, 2);
    now += 61 * 1000; // past the default backoff, inside the 90 s reset
    const stillHeld = await call("GET", "/api/update");
    assert.deepEqual(await stillHeld.json(), { update: null });
    assert.equal(calls, 2);

    // Both windows expire: the next call reaches github again.
    now += 30 * 1000; // 91 s past the 429: the 90 s reset has passed
    globalThis.fetch = (async () => {
      calls++;
      return Response.json({
        tag_name: "v9.9.9",
        html_url: "https://github.com/Skare69/velvarr/releases/tag/v9.9.9",
      });
    }) as typeof fetch;
    const recovered = await call("GET", "/api/update");
    assert.deepEqual(await recovered.json(), {
      update: {
        version: "9.9.9",
        url: "https://github.com/Skare69/velvarr/releases/tag/v9.9.9",
      },
    });
    assert.equal(calls, 3);
  } finally {
    Date.now = realNow;
    globalThis.fetch = realFetch;
    resetUpdateCache();
  }
});

test("update chip: a malformed retry-after falls back to the default backoff", async () => {
  const realFetch = globalThis.fetch;
  const realNow = Date.now;
  // Divisible by 1000, so the epoch-second math stays exact.
  let now = 1_700_000_000_000;
  let calls = 0;
  let stub: () => Response = () => Response.json({});
  try {
    Date.now = () => now;
    globalThis.fetch = (async () => {
      calls++;
      return stub();
    }) as typeof fetch;
    // A retry-after that is neither delta-seconds nor an HTTP date must be
    // ignored, not poisoned into a NaN window: NaN propagates through the
    // clamps and makes failUntil NaN, which is never in the future — the
    // backoff would switch off during the outage. The default 60 s window
    // has to hold instead.
    stub = () =>
      new Response("rate limited", {
        status: 403,
        headers: { "retry-after": "garbage" },
      });
    resetUpdateCache();
    const degraded = await call("GET", "/api/update");
    assert.deepEqual(await degraded.json(), { update: null });
    assert.equal(calls, 1);
    now += 30 * 1000;
    const held = await call("GET", "/api/update");
    assert.deepEqual(await held.json(), { update: null });
    assert.equal(calls, 1);
    now += 31 * 1000;
    stub = () =>
      Response.json({
        tag_name: "v9.9.9",
        html_url: "https://github.com/Skare69/velvarr/releases/tag/v9.9.9",
      });
    const recovered = await call("GET", "/api/update");
    assert.deepEqual(await recovered.json(), {
      update: {
        version: "9.9.9",
        url: "https://github.com/Skare69/velvarr/releases/tag/v9.9.9",
      },
    });
    assert.equal(calls, 2);

    // The same malformed header must not cancel a valid x-ratelimit-reset
    // on the same reply (Math.max(NaN, reset) would): the reset window
    // holds past the default 60 s and expires on time.
    resetUpdateCache();
    stub = () =>
      new Response("rate limited", {
        status: 403,
        headers: {
          "retry-after": "garbage",
          "x-ratelimit-reset": String(Math.floor((now + 90 * 1000) / 1000)),
        },
      });
    const limited = await call("GET", "/api/update");
    assert.deepEqual(await limited.json(), { update: null });
    assert.equal(calls, 3);
    now += 61 * 1000;
    const stillHeld = await call("GET", "/api/update");
    assert.deepEqual(await stillHeld.json(), { update: null });
    assert.equal(calls, 3);
    now += 30 * 1000;
    const expired = await call("GET", "/api/update");
    assert.deepEqual(await expired.json(), { update: null });
    assert.equal(calls, 4);
  } finally {
    Date.now = realNow;
    globalThis.fetch = realFetch;
    resetUpdateCache();
  }
});

test("update chip: a failed check serves the last successful answer, the retry surfaces a multi-version gap", async () => {
  const realFetch = globalThis.fetch;
  const realNow = Date.now;
  let now = 1_700_000_000_000;
  let calls = 0;
  let stub: () => Response = () => Response.json({});
  try {
    Date.now = () => now;
    globalThis.fetch = (async () => {
      calls++;
      return stub();
    }) as typeof fetch;
    // A success surfaces the chip and is trusted for an hour.
    stub = () =>
      Response.json({
        tag_name: "v9.9.9",
        html_url: "https://github.com/Skare69/velvarr/releases/tag/v9.9.9",
      });
    resetUpdateCache();
    const first = await call("GET", "/api/update");
    assert.deepEqual(await first.json(), {
      update: {
        version: "9.9.9",
        url: "https://github.com/Skare69/velvarr/releases/tag/v9.9.9",
      },
    });
    assert.equal(calls, 1);

    // The cache expires and github then fails: the last successful answer
    // stays up — a failure never drops the chip to a fabricated no-update
    // (VELV-125) and never arms a no-update window either.
    now += 60 * 60 * 1000 + 1;
    stub = () => new Response("rate limited", { status: 403 });
    const degraded = await call("GET", "/api/update");
    assert.deepEqual(await degraded.json(), {
      update: {
        version: "9.9.9",
        url: "https://github.com/Skare69/velvarr/releases/tag/v9.9.9",
      },
    });
    assert.equal(calls, 2);
    // Inside the one-minute backoff: no fetch, same last-known answer.
    const held = await call("GET", "/api/update");
    assert.deepEqual(await held.json(), {
      update: {
        version: "9.9.9",
        url: "https://github.com/Skare69/velvarr/releases/tag/v9.9.9",
      },
    });
    assert.equal(calls, 2);

    // Past the backoff the retry runs, and a release several versions ahead
    // of this build surfaces at once (VELV-125's multi-version gap).
    now += 60 * 1000 + 1;
    stub = () =>
      Response.json({
        tag_name: "v10.0.0",
        html_url: "https://github.com/Skare69/velvarr/releases/tag/v10.0.0",
      });
    const recovered = await call("GET", "/api/update");
    assert.deepEqual(await recovered.json(), {
      update: {
        version: "10.0.0",
        url: "https://github.com/Skare69/velvarr/releases/tag/v10.0.0",
      },
    });
    assert.equal(calls, 3);
  } finally {
    Date.now = realNow;
    globalThis.fetch = realFetch;
    resetUpdateCache();
  }
});

test("mutations are origin protected (CSRF)", async () => {
  const missing = await call("POST", "/api/setup/inspect", {
    origin: null,
    body: {},
  });
  await errorShape(missing, 403);
  const foreign = await call("POST", "/api/setup/inspect", {
    origin: "https://evil.example",
    body: {},
  });
  await errorShape(foreign, 403);
  const setupForeign = await call("POST", "/api/setup", {
    origin: "https://evil.example",
    body: {},
  });
  await errorShape(setupForeign, 403);
  const loginForeign = await call("POST", "/api/login", {
    origin: "https://evil.example",
    body: {},
  });
  await errorShape(loginForeign, 403);
});

const inspectBody = () => ({
  setupSecret: process.env.VELVARR_SETUP_SECRET,
  username: "owner",
  password: "pass-owner",
  jellyfinUrl,
  jellyfinExternalUrl: jellyfinUrl,
  jellyfinApiKey: fx.adminKey,
});

test("setup inspect validates secret, authenticates, returns real selection", async () => {
  const badSecret = await call("POST", "/api/setup/inspect", {
    body: {
      ...inspectBody(),
      setupSecret: "wrong-secret-wrong-secret-wrong-secret!",
    },
  });
  await errorShape(badSecret);

  const unknownUser = await call("POST", "/api/setup/inspect", {
    body: { ...inspectBody(), username: "ghost", password: "pass-ghost" },
  });
  await errorShape(unknownUser);

  const ok = await call("POST", "/api/setup/inspect", { body: inspectBody() });
  assert.equal(ok.status, 200);
  const body = (await ok.json()) as {
    user: { id: string; name: string };
    libraries: { id: string }[];
  };
  assert.deepEqual(body.user, { id: OWNER_ID, name: "owner" });
  assert.deepEqual(
    body.libraries.map((lib) => lib.id).sort(),
    [MOVIES_LIB, SHOWS_LIB].sort(),
  );
  assert.equal(ok.headers.get("set-cookie"), null);
  assert.equal(JSON.stringify(body).includes("pass-owner"), false);
  assert.equal(JSON.stringify(body).includes(fx.adminKey), false);
});

test("setup secret guesses are bounded per source", async () => {
  // The setup secret is the only credential on a not-yet-bootstrapped
  // instance: without a charge before the comparison, every guess of
  // VELVARR_SETUP_SECRET is free at network speed.
  resetLoginBuckets();
  const wrong = {
    ...inspectBody(),
    setupSecret: "wrong-secret-wrong-secret-wrong-secret!",
  };
  try {
    for (let guess = 0; guess < 5; guess += 1) {
      await errorShape(
        await call("POST", "/api/setup/inspect", { body: { ...wrong } }),
        403,
      );
    }
    // Both secret-carrying routes share the per-source bucket: the sixth
    // guess on either is refused 429 before the comparison runs.
    await errorShape(
      await call("POST", "/api/setup/inspect", { body: { ...wrong } }),
      429,
    );
    const error = await errorShape(
      await call("POST", "/api/setup", {
        body: { ...wrong, libraryIds: [MOVIES_LIB] },
      }),
      429,
    );
    assert.equal(error.code, "too_many_attempts");
  } finally {
    resetLoginBuckets();
  }
});

test("without a trusted proxy, setup attempts share one bounded bucket", async () => {
  // The handler cannot tell a client-supplied X-Forwarded-For from the
  // one Next fills with the socket address, so without
  // VELVARR_TRUSTED_PROXY every setup attempt keys on one shared
  // "unverified" source. A spoofed-header flood stays bounded - five
  // gate guesses, then five exempt compares, then refusals without a
  // compare - but it can deny that one shared source for the rest of
  // the window, the owner's correct secret included. That residual is
  // the cost of direct exposure; the saturated-cap test pins the
  // trusted-proxy topology that removes it.
  resetLoginBuckets();
  const wrong = {
    ...inspectBody(),
    setupSecret: "wrong-secret-wrong-secret-wrong-secret!",
  };
  const source = (n: number) => ({
    "x-forwarded-for": `198.51.${Math.floor(n / 256)}.${n % 256}`,
  });
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    for (let guess = 0; guess < 5; guess += 1) {
      await errorShape(
        await call("POST", "/api/setup/inspect", {
          headers: source(guess),
          body: { ...wrong },
        }),
        403,
      );
    }
    // The shared source bucket is full: further guesses are refused and
    // each pays one of the five exempt compare slots.
    for (const guess of [5, 6, 7, 8, 9]) {
      await errorShape(
        await call("POST", "/api/setup/inspect", {
          headers: source(guess),
          body: { ...wrong },
        }),
        429,
      );
    }
    // The compare budget is spent: refusal without a compare, whatever
    // the header says.
    const budgetGone = await errorShape(
      await call("POST", "/api/setup/inspect", {
        headers: source(10),
        body: { ...wrong },
      }),
      429,
    );
    assert.equal(budgetGone.code, "too_many_attempts");
    // The shared key couples attacker and owner: the owner's correct
    // secret keys on the same shared source and is refused until the
    // window rolls. Pinned, disclosed residual of direct exposure.
    const ownerDenied = await errorShape(
      await call("POST", "/api/setup/inspect", { body: inspectBody() }),
      429,
    );
    assert.equal(ownerDenied.code, "too_many_attempts");
    // With the trusted proxy configured, the same owner request keys on
    // the address the proxy appended: fresh source, proof accepted.
    process.env.VELVARR_TRUSTED_PROXY = "1";
    const proxied = await call("POST", "/api/setup/inspect", {
      headers: { "x-forwarded-for": "192.0.2.140" },
      body: inspectBody(),
    });
    assert.equal(proxied.status, 200);
  } finally {
    console.warn = originalWarn;
    resetLoginBuckets();
    delete process.env.VELVARR_TRUSTED_PROXY;
  }
});

test("a saturated setup cap keeps compares bounded and accepts the owner's secret", async () => {
  // Behind a trusted proxy the limiter keys on the last X-Forwarded-For
  // entry, the one the proxy appended. Enough sources can still fill the
  // global cap, so the owner's proof must survive a full window - but
  // never as a free compare. Under a saturated window every compare
  // pays the source's own five-per-window compare budget, so
  // 429-versus-200 stays a bounded oracle per source - ten compares per
  // source per window in total: five at the gate, five exempt. A source
  // that spent its own budget is refused without a compare until the
  // window rolls, and the owner's browser, which has not been guessing,
  // still has its own budget no matter how many other sources spent
  // theirs.
  process.env.VELVARR_TRUSTED_PROXY = "1";
  resetLoginBuckets();
  const wrong = {
    ...inspectBody(),
    setupSecret: "wrong-secret-wrong-secret-wrong-secret!",
  };
  const source = (n: number) => ({
    "x-forwarded-for": `198.51.${Math.floor(n / 256)}.${n % 256}`,
  });
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    for (let guess = 0; guess < 300; guess += 1) {
      await errorShape(
        await call("POST", "/api/setup/inspect", {
          headers: source(guess),
          body: { ...wrong },
        }),
        403,
      );
    }
    // Saturated: the global cap refuses a fresh source before any
    // compare runs.
    const saturated = await errorShape(
      await call("POST", "/api/setup/inspect", {
        headers: source(999),
        body: { ...wrong },
      }),
      429,
    );
    assert.equal(saturated.code, "too_many_attempts");
    // The owner's proof survives the full window: the compare runs on
    // the owner's untouched compare budget and refunds its slot.
    const owner = await call("POST", "/api/setup/inspect", {
      headers: source(1000),
      body: inspectBody(),
    });
    assert.equal(owner.status, 200);
    // A source that guesses inside the saturated window pays its own
    // compare budget: five compares, then refusal without a compare.
    const sprayKey = source(1001)["x-forwarded-for"];
    for (let guess = 0; guess < 5; guess += 1) {
      await errorShape(
        await call("POST", "/api/setup/inspect", {
          headers: { "x-forwarded-for": sprayKey },
          body: { ...wrong },
        }),
        429,
      );
    }
    // The spent budget holds even for the correct secret from that same
    // source - self-inflicted by its own wrong guesses, gone when the
    // window rolls. A fresh source still proves ownership.
    const spent = await errorShape(
      await call("POST", "/api/setup/inspect", {
        headers: { "x-forwarded-for": sprayKey },
        body: inspectBody(),
      }),
      429,
    );
    assert.equal(spent.code, "too_many_attempts");
    // A fleet of sources can spend every source's own compare budget -
    // there is no global compare ceiling to fill - and the owner still
    // passes from a fresh source. Six more sources burn theirs.
    for (const fleet of [1002, 1003, 1004, 1005, 1006, 1007]) {
      const fleetKey = source(fleet)["x-forwarded-for"];
      for (let guess = 0; guess < 5; guess += 1) {
        await errorShape(
          await call("POST", "/api/setup/inspect", {
            headers: { "x-forwarded-for": fleetKey },
            body: { ...wrong },
          }),
          429,
        );
      }
    }
    const fresh = await call("POST", "/api/setup/inspect", {
      headers: source(1008),
      body: inspectBody(),
    });
    assert.equal(fresh.status, 200);
  } finally {
    console.warn = originalWarn;
    resetLoginBuckets();
    delete process.env.VELVARR_TRUSTED_PROXY;
  }
});

test("a correct setup secret works after the limiter window rolls over", async () => {
  resetLoginBuckets();
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  const wrong = {
    ...inspectBody(),
    setupSecret: "wrong-secret-wrong-secret-wrong-secret!",
  };
  try {
    for (let guess = 0; guess < 5; guess += 1) {
      await errorShape(
        await call("POST", "/api/setup/inspect", { body: { ...wrong } }),
        403,
      );
    }
    now += 5 * 60_000 + 1; // the login limiter's fixed window length
    const ok = await call("POST", "/api/setup/inspect", {
      body: inspectBody(),
    });
    assert.equal(ok.status, 200);
    // A passed check refunds its slot, so the owner's own traffic never
    // burns the budget: the next correct call inside the same window works.
    const again = await call("POST", "/api/setup/inspect", {
      body: inspectBody(),
    });
    assert.equal(again.status, 200);
  } finally {
    Date.now = realNow;
    resetLoginBuckets();
  }
});

test("setup commit is atomic, one-time, and race cannot overwrite config", async () => {
  const missingLibs = await call("POST", "/api/setup", {
    body: { ...inspectBody(), libraryIds: [] },
  });
  await errorShape(missingLibs);

  const unknownLib = await call("POST", "/api/setup", {
    body: { ...inspectBody(), libraryIds: ["9".repeat(32)] },
  });
  await errorShape(unknownLib);

  const whisparrNoKey = await call("POST", "/api/setup", {
    body: {
      ...inspectBody(),
      libraryIds: [MOVIES_LIB],
      whisparrUrl: whisparrUrl,
    },
  });
  await errorShape(whisparrNoKey);

  const stillFresh = await call("GET", "/api/status");
  assert.equal(
    ((await stillFresh.json()) as { initialized: boolean }).initialized,
    false,
  );

  const ok = await call("POST", "/api/setup", {
    body: { ...inspectBody(), libraryIds: [MOVIES_LIB, SHOWS_LIB] },
  });
  assert.equal(ok.status, 200);
  owner = cookieOf(ok);
  assert.match(owner, /^velvarr_session=/);
  const account = (await ok.json()) as {
    account: { id: string; isOwner: boolean; role: string; enabled: boolean };
  };
  assert.deepEqual(
    {
      id: account.account.id,
      isOwner: account.account.isOwner,
      role: account.account.role,
      enabled: account.account.enabled,
    },
    { id: OWNER_ID, isOwner: true, role: "admin", enabled: true },
  );

  const afterInit = await call("GET", "/api/status");
  assert.deepEqual(await afterInit.json(), {
    initialized: true,
    setupReady: true,
  });

  // Wrong setup race: a competing commit after initialization must fail without touching config.
  const race = await call("POST", "/api/setup", {
    body: {
      ...inspectBody(),
      username: "member2",
      password: "pass-member2",
      libraryIds: [SHOWS_LIB],
    },
  });
  await errorShape(race, 409);
  assert.equal(cookieOf(race), "");

  const integrations = await call("GET", "/api/admin/integrations", {
    cookie: owner,
  });
  const shape = (await integrations.json()) as {
    jellyfin: { url: string; serverId: string; apiKeyConfigured: boolean };
  };
  assert.equal(shape.jellyfin.url, jellyfinUrl);
  assert.equal(shape.jellyfin.serverId, SERVER_ID);
  assert.equal(shape.jellyfin.apiKeyConfigured, true);
  assert.equal(JSON.stringify(shape).includes(fx.adminKey), false);
});

test("session requirement and honest provider status", async () => {
  const anon = await call("GET", "/api/me");
  assert.equal(anon.status, 401);

  const garbage = await call("GET", "/api/me", {
    cookie: "velvarr_session=nonsense",
  });
  assert.equal(garbage.status, 401);

  // A same-host sibling origin (another port) can plant a second
  // velvarr_session with a narrower Path; browsers send the longer path
  // first (RFC 6265 §5.4). Neither order may pick a session: an ambiguous
  // session cookie is no session.
  for (const cookie of [
    `velvarr_session=planted; ${owner}`,
    `${owner}; velvarr_session=planted`,
    `${owner}; ${owner}`,
  ]) {
    const res = await call("GET", "/api/me", { cookie });
    assert.equal(res.status, 401, cookie);
    assert.equal((await errorShape(res)).code, "unauthenticated");
  }

  const me = await call("GET", "/api/me", { cookie: owner });
  assert.equal(me.status, 200);
  const body = (await me.json()) as {
    account: { name: string; isOwner: boolean };
    providers: Record<string, string>;
  };
  assert.equal(body.account.name, "owner");
  assert.equal(body.account.isOwner, true);
  assert.deepEqual(body.providers, {
    tpdb: "not_configured",
    stashdb: "not_configured",
  });
});

test("POST /api/releases/match-refresh needs a session and reports the dropped count", async () => {
  // The route reads no body. The second immediate call must answer exactly
  // { dropped: 0 }: nothing re-populates the verdict cache between the
  // two calls.
  const anon = await call("POST", "/api/releases/match-refresh", { body: {} });
  await errorShape(anon, 401);
  const cookie = await loginAs("owner");
  const first = await call("POST", "/api/releases/match-refresh", {
    cookie,
    body: {},
  });
  assert.equal(first.status, 200);
  const body = (await first.json()) as { dropped: unknown };
  assert.equal(typeof body.dropped, "number", "answers the dropped count");
  const second = await call("POST", "/api/releases/match-refresh", {
    cookie,
    body: {},
  });
  assert.deepEqual(await second.json(), { dropped: 0 });
});

test("admin import creates disabled grantless accounts; privilege boundary holds", async () => {
  const anon = await call("GET", "/api/admin/users");
  assert.equal(anon.status, 401);

  const imported = await call("POST", "/api/admin/users/import", {
    cookie: owner,
  });
  assert.equal(imported.status, 200);
  const body = (await imported.json()) as {
    accounts: {
      id: string;
      enabled: boolean;
      libraryIds: string[];
      role: string;
    }[];
  };
  assert.ok(body.accounts.length >= 5);
  for (const account of body.accounts) {
    if (account.id !== OWNER_ID) {
      assert.equal(account.enabled, false);
      assert.deepEqual(account.libraryIds, []);
      assert.equal(account.role, "requester");
    }
  }
  assert.equal(JSON.stringify(body).includes(fx.adminKey), false);

  // Re-import must not re-enable or duplicate.
  await call("POST", "/api/admin/users/import", { cookie: owner });
  const listed = await call("GET", "/api/admin/users", { cookie: owner });
  const listedBody = (await listed.json()) as {
    accounts: { id: string; enabled: boolean }[];
    libraries: { id: string }[];
  };
  assert.equal(listedBody.accounts.length, fx.users.length);
  assert.deepEqual(
    listedBody.libraries.map((lib) => lib.id).sort(),
    [MOVIES_LIB, SHOWS_LIB].sort(),
  );
  assert.equal(
    listedBody.accounts.find((account) => account.id === MEMBER_ID)?.enabled,
    false,
  );

  // Login while locally disabled is denied.
  const disabledLogin = await call("POST", "/api/login", {
    body: { username: "member", password: "pass-member" },
  });
  await errorShape(disabledLogin, 403);

  // Grant member the Movies library and enable.
  fx.grants.set(MEMBER_ID, [MOVIES_LIB]);
  const patched = await call("PATCH", `/api/admin/users/${MEMBER_ID}`, {
    cookie: owner,
    body: { enabled: true, role: "requester", libraryIds: [MOVIES_LIB] },
  });
  assert.equal(patched.status, 200);
  assert.equal(
    ((await patched.json()) as { account: { enabled: boolean } }).account
      .enabled,
    true,
  );

  // Owner protection.
  const disableOwner = await call("PATCH", `/api/admin/users/${OWNER_ID}`, {
    cookie: owner,
    body: { enabled: false, role: "admin", libraryIds: [] },
  });
  await errorShape(disableOwner, 403);
  const demoteOwner = await call("PATCH", `/api/admin/users/${OWNER_ID}`, {
    cookie: owner,
    body: { enabled: true, role: "moderator", libraryIds: [] },
  });
  await errorShape(demoteOwner, 403);
  const badLibrary = await call("PATCH", `/api/admin/users/${MEMBER_ID}`, {
    cookie: owner,
    body: { enabled: true, role: "requester", libraryIds: ["9".repeat(32)] },
  });
  await errorShape(badLibrary);
  member = await loginAs("member");
  const memberAdmin = await call("GET", "/api/admin/users", { cookie: member });
  await errorShape(memberAdmin, 403);
  const memberImport = await call("POST", "/api/admin/users/import", {
    cookie: member,
  });
  await errorShape(memberImport, 403);
  const memberEscalate = await call("PATCH", `/api/admin/users/${MEMBER_ID}`, {
    cookie: member,
    body: { enabled: true, role: "admin", libraryIds: [MOVIES_LIB, SHOWS_LIB] },
  });
  await errorShape(memberEscalate, 403);
  const memberIntegrations = await call("PATCH", "/api/admin/integrations", {
    cookie: member,
    body: {
      jellyfinUrl,
      jellyfinExternalUrl: jellyfinUrl,
    },
  });
  await errorShape(memberIntegrations, 403);
  const memberWhisparr = await call("GET", "/api/admin/whisparr", {
    cookie: member,
  });
  await errorShape(memberWhisparr, 403);
  const memberJellyfin = await call("GET", "/api/admin/jellyfin", {
    cookie: member,
  });
  await errorShape(memberJellyfin, 403);
});

test("request and body validation bounds", async () => {
  for (const query of [
    "limit=61",
    "limit=0",
    "limit=abc",
    "start=-1",
    `search=${"x".repeat(201)}`,
    "start=100001",
    "sort=bogus",
  ]) {
    const res = await call("GET", `/api/library?${query}`, { cookie: member });
    await errorShape(res);
  }
  const huge = await call("POST", "/api/login", {
    body: { username: "x".repeat(40000), password: "y" },
  });
  await errorShape(huge, 413);
  const badId = await call("GET", "/api/images/not-an-id", { cookie: member });
  await errorShape(badId);
  const traversalId = await call("GET", "/api/library/zzzz", {
    cookie: member,
  });
  await errorShape(traversalId);
});

test("library access is bounded by grants; no path leakage; protected images", async () => {
  const libs = await call("GET", "/api/libraries", { cookie: member });
  const libsBody = (await libs.json()) as { libraries: { id: string }[] };
  assert.deepEqual(
    libsBody.libraries.map((lib) => lib.id),
    [MOVIES_LIB],
  );

  const page = await call("GET", "/api/library", { cookie: member });
  assert.equal(page.status, 200);
  const pageBody = (await page.json()) as {
    items: { id: string }[];
    total: number;
  };
  assert.deepEqual(
    pageBody.items.map((item) => item.id),
    [ITEM_MOVIE],
  );
  assert.equal(pageBody.total, 1);

  const deniedLib = await call("GET", `/api/library?libraryId=${SHOWS_LIB}`, {
    cookie: member,
  });
  await errorShape(deniedLib, 403);

  const grantedLib = await call("GET", `/api/library?libraryId=${MOVIES_LIB}`, {
    cookie: member,
  });
  assert.equal(grantedLib.status, 200);

  const search = await call("GET", "/api/library?search=alpha", {
    cookie: member,
  });
  assert.equal(((await search.json()) as { total: number }).total, 1);

  const deniedItem = await call("GET", `/api/library/${ITEM_SHOW}`, {
    cookie: member,
  });
  // Denied must be an explicit error, never an empty success.
  await errorShape(deniedItem, 403);

  const item = await call("GET", `/api/library/${ITEM_MOVIE}`, {
    cookie: member,
  });
  assert.equal(item.status, 200);
  const itemText = await item.text();
  assert.equal(
    itemText.includes("/media/"),
    false,
    "server paths must never reach the browser",
  );
  assert.ok((JSON.parse(itemText) as { item: { name: string } }).item.name);

  const image = await call("GET", `/api/images/${ITEM_MOVIE}`, {
    cookie: member,
  });
  assert.equal(image.status, 200);
  assert.match(image.headers.get("content-type") ?? "", /^image\//);
  // Never stored by the browser: its cache keys on the URL, not the session,
  // so a stored copy would reach the next account on this browser with no
  // request and no grant check (VELV-148).
  assert.equal(image.headers.get("cache-control"), "private, no-store");
  assert.equal(image.headers.get("x-content-type-options"), "nosniff");
  // A same-site sibling app's <img> carries the Strict session cookie; CORP
  // keeps its load/error from revealing sign-in state or item grants.
  assert.equal(
    image.headers.get("cross-origin-resource-policy"),
    "same-origin",
  );
  assert.ok((await image.arrayBuffer()).byteLength > 0);

  // Every reply carries CORP, errors too (VELV-245): Chromium ORB-blocks a
  // CORP-less JSON error into an empty opaque reply, so a same-site page's
  // no-cors fetch resolved on 401/403/404 but rejected on the 200 image —
  // an oracle for sign-in state and item grants.
  const corp = (res: Response) =>
    assert.equal(
      res.headers.get("cross-origin-resource-policy"),
      "same-origin",
    );
  const deniedImage = await call("GET", `/api/images/${ITEM_SHOW}`, {
    cookie: member,
  });
  corp(deniedImage);
  await errorShape(deniedImage, 403);

  const missingImage = await call(
    "GET",
    "/api/images/ffffffffffffffffffffffffffffffff",
    { cookie: member },
  );
  corp(missingImage);
  await errorShape(missingImage, 404);

  const anonImage = await call("GET", `/api/images/${ITEM_MOVIE}`);
  corp(anonImage);
  await errorShape(anonImage, 401);
  // Success JSON too: CORP on errors only would flip the oracle to JSON routes.
  corp(libs);
});

test("empty grant list never means all libraries", async () => {
  fx.grants.set(NOGRANT_ID, []);
  const enabled = await call("PATCH", `/api/admin/users/${NOGRANT_ID}`, {
    cookie: owner,
    body: { enabled: true, role: "requester", libraryIds: [] },
  });
  assert.equal(enabled.status, 200);
  const cookie = await loginAs("nogrants");

  fx.fail.items = 9;
  const page = await call("GET", "/api/library", { cookie });
  assert.equal(page.status, 200);
  assert.deepEqual(await page.json(), {
    items: [],
    total: 0,
    start: 0,
    limit: 24,
  });
  const libs = await call("GET", "/api/libraries", { cookie });
  assert.deepEqual(await libs.json(), { libraries: [] });
});

test("library detail: catalog enrichment via whisparr path mappings", async (t) => {
  // Advance only the cache clock; live fixture I/O keeps its real timers.
  const realNow = Date.now;
  let elapsed = 0;
  t.mock.method(Date, "now", () => realNow() + elapsed);
  // The preceding test arms fx.fail.items and never consumes it (its empty
  // grants short-circuit before the fixture); the Jellyfin reads here are real.
  fx.fail.items = 0;
  const saveWhisparr = (whisparrUrlOverride: string): Promise<Response> =>
    call("PATCH", "/api/admin/integrations", {
      cookie: owner,
      body: {
        jellyfinUrl,
        jellyfinExternalUrl: jellyfinUrl,
        whisparrUrl: whisparrUrlOverride,
        whisparrApiKey: whisparrKey,
        pathMappings: [
          { whisparrPrefix: "/data/whisparr", jellyfinPrefix: "/media" },
        ],
      },
    });
  assert.equal((await saveWhisparr(whisparrUrl)).status, 200);
  try {
    // One distinct identity behind the mapped path: the item carries its
    // catalog reference.
    const resolved = await call("GET", `/api/library/${ITEM_MOVIE}`, {
      cookie: owner,
    });
    assert.equal(resolved.status, 200);
    const resolvedBody = (await resolved.json()) as {
      item: { id: string; kind: string };
      catalog?: { provider: string; kind: string; id: string };
      catalogNote?: string;
    };
    assert.equal(resolvedBody.item.id, ITEM_MOVIE);
    // A movie identity is no upgrade: the item keeps its Jellyfin kind.
    assert.equal(resolvedBody.item.kind, "movie");
    assert.deepEqual(resolvedBody.catalog, {
      provider: "tpdb",
      kind: "movie",
      id: TPDB_MOVIE,
    });
    assert.equal(resolvedBody.catalogNote, undefined);

    // Whisparr itself declares the identity a scene: the grid and Recently
    // added upgrade the item to kind "scene" (withSceneIdentity); the detail
    // route applies the same rule from the catalog it already resolved.
    const movieEntry = whisparrMovies[0]!;
    whisparrMovies[0] = {
      id: 413,
      title: "Alpha Scene",
      monitored: true,
      path: `/data/whisparr/${ITEM_MOVIE}.mkv`,
      hasFile: true,
      movieFileId: 7,
      sizeOnDisk: 2_000_000_000,
      added: "2026-09-11T12:00:00Z",
      tmdbId: 0,
      stashId: STASH_SCENE,
      foreignId: STASH_SCENE,
      itemType: "scene",
      statistics: { movieFileCount: 1, sizeOnDisk: 2_000_000_000 },
    };
    // Library detail now shares the list-enrichment collection cache: a read
    // inside the 30 s TTL still returns the catalog the first read resolved,
    // even though the fixture changed underneath.
    const cached = await call("GET", `/api/library/${ITEM_MOVIE}`, {
      cookie: owner,
    });
    const cachedBody = (await cached.json()) as {
      catalog?: { provider: string; kind: string; id: string };
    };
    assert.deepEqual(cachedBody.catalog, resolvedBody.catalog);
    elapsed += 30_001;
    const scene = await call("GET", `/api/library/${ITEM_MOVIE}`, {
      cookie: owner,
    });
    assert.equal(scene.status, 200);
    const sceneBody = (await scene.json()) as {
      item: { kind: string };
      catalog?: { provider: string; kind: string; id: string };
    };
    assert.deepEqual(sceneBody.catalog, {
      provider: "stashdb",
      kind: "scene",
      id: STASH_SCENE,
    });
    assert.equal(sceneBody.item.kind, "scene");
    whisparrMovies[0] = movieEntry;

    // Two distinct Whisparr identities behind one path is a real
    // misconfiguration: surfaced as catalogNote, never silent.
    whisparrMovies.push({
      id: 412,
      title: "Alpha Movie Duplicate",
      monitored: true,
      path: `/data/whisparr/${ITEM_MOVIE}.mkv`,
      hasFile: true,
      movieFileId: 6,
      sizeOnDisk: 1,
      added: "2026-09-10T12:00:00Z",
      tmdbId: 0,
      tpdbId: TPDB_MOVIE2,
      foreignId: `tpdbId:${TPDB_MOVIE2}`,
      itemType: "movie",
      statistics: { movieFileCount: 1, sizeOnDisk: 1 },
    });
    // The duplicate must become visible: expire the shared collection cache.
    elapsed += 30_001;
    const ambiguous = await call("GET", `/api/library/${ITEM_MOVIE}`, {
      cookie: owner,
    });
    assert.equal(ambiguous.status, 200);
    const ambiguousBody = (await ambiguous.json()) as {
      item: { kind: string };
      catalog?: unknown;
      catalogNote?: string;
      catalogIssue?: string;
    };
    assert.equal(ambiguousBody.catalog, undefined);
    assert.equal(typeof ambiguousBody.catalogNote, "string");
    assert.equal(ambiguousBody.catalogIssue, "ambiguous");
    // Ambiguous identity: no upgrade, the honest Jellyfin kind stays.
    assert.equal(ambiguousBody.item.kind, "movie");
    whisparrMovies.pop();

    // No whisparr item sits behind this item's path: bare item, no note —
    // an honest absence, never a faked enrichment.
    const bare = await call("GET", `/api/library/${ITEM_SHOW}`, {
      cookie: owner,
    });
    assert.equal(bare.status, 200);
    const bareBody = (await bare.json()) as {
      catalog?: unknown;
      catalogNote?: string;
      catalogIssue?: string;
    };
    assert.equal(bareBody.catalog, undefined);
    assert.equal(bareBody.catalogNote, undefined);
    // A plain absence is no issue: the page shows a neutral "No catalog match".
    assert.equal(bareBody.catalogIssue, undefined);

    // Whisparr configured but unreachable: the failure is named, not hidden.
    assert.equal((await saveWhisparr("http://127.0.0.1:9")).status, 200);
    const outage = await call("GET", `/api/library/${ITEM_MOVIE}`, {
      cookie: owner,
    });
    assert.equal(outage.status, 200);
    const outageBody = (await outage.json()) as {
      catalog?: unknown;
      catalogNote?: string;
      catalogIssue?: string;
    };
    assert.equal(outageBody.catalog, undefined);
    assert.equal(typeof outageBody.catalogNote, "string");
    assert.equal(outageBody.catalogIssue, "failed");

    // Whisparr unconfigured: no catalog, and a note that names the cause.
    // A blank URL clears the connection, so the body must not also carry the
    // key — key + blank URL is rejected by the integrations validation.
    assert.equal(
      (
        await call("PATCH", "/api/admin/integrations", {
          cookie: owner,
          body: {
            jellyfinUrl,
            jellyfinExternalUrl: jellyfinUrl,
            whisparrUrl: "",
          },
        })
      ).status,
      200,
    );
    const unconfigured = await call("GET", `/api/library/${ITEM_MOVIE}`, {
      cookie: owner,
    });
    assert.equal(unconfigured.status, 200);
    const unconfiguredBody = (await unconfigured.json()) as {
      catalog?: unknown;
      catalogNote?: string;
      catalogIssue?: string;
    };
    assert.equal(unconfiguredBody.catalog, undefined);
    // Contract move: this used to be no note, so the page claimed "no
    // provider match" when nothing could ever match. The cause is named now.
    assert.match(
      unconfiguredBody.catalogNote ?? "",
      /Whisparr is not connected/,
    );
    assert.equal(unconfiguredBody.catalogIssue, "not_connected");
  } finally {
    // Leave whisparr removed: later tests re-establish it themselves.
    await call("PATCH", "/api/admin/integrations", {
      cookie: owner,
      body: { jellyfinUrl, jellyfinExternalUrl: jellyfinUrl, whisparrUrl: "" },
    });
  }
});

test("per-card integrations saves: a Whisparr-only patch never touches Jellyfin", async () => {
  // The module `owner` session comes from the setup test; standalone runs
  // need it in the pattern (… --test-name-pattern "setup inspect|per-card").
  // boot() is not used here: it arms provider env vars, and the provider
  // tests below assert the environment fallback stays unset until they run.
  // The previous test's cleanup removed Whisparr; re-establish it the way
  // the combined form did before per-card saves existed.
  const combined = await call("PATCH", "/api/admin/integrations", {
    cookie: owner,
    body: {
      jellyfinUrl,
      jellyfinExternalUrl: jellyfinUrl,
      whisparrUrl,
      whisparrApiKey: whisparrKey,
    },
  });
  assert.equal(combined.status, 200);

  // The Whisparr card's Save sends only Whisparr fields. The stored Jellyfin
  // connection must survive untouched and no Jellyfin upstream call may run,
  // so the save still works while Jellyfin is briefly down.
  fx.journal.length = 0;
  fx.journalOn = true;
  let whisparrOnly: Response;
  try {
    whisparrOnly = await call("PATCH", "/api/admin/integrations", {
      cookie: owner,
      body: {
        whisparrUrl,
        whisparrApiKey: whisparrKey,
        delivery: {
          enabled: true,
          rootFolderPath: "/data/whisparr",
          qualityProfileId: 1,
          searchOnAdd: true,
        },
        pathMappings: [
          { whisparrPrefix: "/data/whisparr", jellyfinPrefix: "/media" },
        ],
      },
    });
  } finally {
    fx.journalOn = false;
  }
  assert.equal(whisparrOnly.status, 200);
  const shape = (await whisparrOnly.json()) as {
    jellyfin: { url: string };
    whisparr: { url: string } | null;
  };
  assert.equal(shape.jellyfin.url, jellyfinUrl);
  assert.equal(shape.whisparr?.url, whisparrUrl);
  const jellyfinReads = fx.journal.filter(
    (r) => r.path === "/Users" || r.path.startsWith("/System/Info"),
  );
  assert.deepEqual(jellyfinReads, []);

  // Blank-URL removal is a Whisparr-only save too: Jellyfin stays configured.
  const removal = await call("PATCH", "/api/admin/integrations", {
    cookie: owner,
    body: { whisparrUrl: "" },
  });
  assert.equal(removal.status, 200);
  const removedShape = (await removal.json()) as {
    jellyfin: { url: string };
    whisparr: { url: string } | null;
  };
  assert.equal(removedShape.jellyfin.url, jellyfinUrl);
  assert.equal(removedShape.whisparr, null);

  // The Jellyfin card's Save sends no Whisparr fields either, and the stored
  // Whisparr connection survives the Jellyfin save.
  const reAdd = await call("PATCH", "/api/admin/integrations", {
    cookie: owner,
    body: { whisparrUrl, whisparrApiKey: whisparrKey },
  });
  assert.equal(reAdd.status, 200);
  const jellyfinOnly = await call("PATCH", "/api/admin/integrations", {
    cookie: owner,
    body: { jellyfinUrl, jellyfinExternalUrl: jellyfinUrl },
  });
  assert.equal(jellyfinOnly.status, 200);
  const jellyfinShape = (await jellyfinOnly.json()) as {
    whisparr: { url: string } | null;
  };
  assert.equal(jellyfinShape.whisparr?.url, whisparrUrl);

  // Leave Whisparr removed: later tests re-establish it themselves.
  await call("PATCH", "/api/admin/integrations", {
    cookie: owner,
    body: { jellyfinUrl, jellyfinExternalUrl: jellyfinUrl, whisparrUrl: "" },
  });
});

test("outages are errors, never empty successes; transient failures keep sessions", async () => {
  fx.fail.views = 2; // one failure per call: both owner and member must see the outage
  const libsFail = await call("GET", "/api/libraries", { cookie: owner });
  await errorShape(libsFail, 500);
  const memberLibsFail = await call("GET", "/api/libraries", {
    cookie: member,
  });
  await errorShape(memberLibsFail, 500);

  fx.fail.items = 1;
  const pageFail = await call("GET", "/api/library", { cookie: member });
  await errorShape(pageFail, 500);

  // Session must survive transient upstream failure.
  fx.fail.me401 = 0;
  const stillIn = await call("GET", "/api/me", { cookie: member });
  assert.equal(stillIn.status, 200);

  // Unconfigured whisparr reports honestly as configured:false, not an outage.
  const whisparr = await call("GET", "/api/admin/whisparr", { cookie: owner });
  assert.equal(whisparr.status, 200);
  assert.equal(
    ((await whisparr.json()) as { configured: boolean }).configured,
    false,
  );
});

test("identity regressions: foreign identity, upstream invalidation, remote denial", async () => {
  const enable = await call("PATCH", `/api/admin/users/${MEMBER2_ID}`, {
    cookie: owner,
    // The Shows grant is member2's standing library access: the discover
    // outage test below proves a TPDB outage never starves the Jellyfin
    // rail, which needs at least one granted library to render items.
    body: { enabled: true, role: "requester", libraryIds: [SHOWS_LIB] },
  });
  assert.equal(enable.status, 200);
  let cookie = await loginAs("member2");

  // Remote-disabled upstream account is rejected.
  const fxMember2 = fx.users.find((user) => user.id === MEMBER2_ID)!;
  fxMember2.remote = false;
  const remote = await call("GET", "/api/me", { cookie });
  assert.equal(remote.status, 403);
  fxMember2.remote = true;
  // Validation is cached for 60 s; the reset stands in for the TTL.
  resetSessionCache();
  // Permission denial does not revoke: still signed in after policy restored.
  assert.equal((await call("GET", "/api/me", { cookie })).status, 200);

  // Upstream identity swap (stolen token mapping to a different user) revokes.
  fx.impersonate = OUTSIDER_ID;
  // Validation is cached for 60 s; the reset stands in for the TTL.
  resetSessionCache();
  assert.equal((await call("GET", "/api/me", { cookie })).status, 401);
  fx.impersonate = null;
  assert.equal(
    (await call("GET", "/api/me", { cookie })).status,
    401,
    "revocation must persist",
  );

  cookie = await loginAs("member2");

  // Proven upstream 401 invalidates the stored token.
  fx.fail.me401 = 1;
  assert.equal((await call("GET", "/api/me", { cookie })).status, 401);
  cookie = await loginAs("member2");

  // Upstream disabled account: rejected and session revoked.
  fxMember2.disabled = true;
  assert.equal((await call("GET", "/api/me", { cookie })).status, 403);
  fxMember2.disabled = false;
  assert.equal(
    (await call("GET", "/api/me", { cookie })).status,
    401,
    "disabled identity must revoke session",
  );
  cookie = await loginAs("member2");
  assert.equal((await call("GET", "/api/me", { cookie })).status, 200);
  // The rotation proofs above re-created this account's live session; the
  // request and Wave A follow tests below reuse it.
  member2 = cookie;
});

test("session validation is cached: one /Users/Me per token per TTL window", async () => {
  const cookie = await loginAs("member");
  fx.journalOn = true;
  fx.journal.length = 0;
  try {
    await call("GET", "/api/me", { cookie });
    await call("GET", "/api/me", { cookie });
    const meCalls = fx.journal.filter((entry) => entry.path === "/Users/Me");
    assert.equal(meCalls.length, 1);
  } finally {
    fx.journalOn = false;
  }

  // A cached validation never hides a Jellyfin-side disable once the cache
  // is out of the way (the reset stands in for the 60 s TTL expiring).
  const fxMember = fx.users.find((user) => user.id === MEMBER_ID)!;
  fxMember.disabled = true;
  // Validation is cached for 60 s; the reset stands in for the TTL.
  resetSessionCache();
  // The disable also revokes the session, so assert the code on this one
  // response before the stored session is gone.
  assert.equal(
    (await errorShape(await call("GET", "/api/me", { cookie }), 403)).code,
    "account_disabled",
  );
  fxMember.disabled = false;
  resetSessionCache();
});

test("Whisparr-only card saves retain session, administrator, origin and field validation guards", async () => {
  const original = getConfig();
  assert.ok(original);
  const body = { whisparrUrl, whisparrApiKey: whisparrKey };
  try {
    await errorShape(
      await call("PATCH", "/api/admin/integrations", { body }),
      401,
    );
    await errorShape(
      await call("PATCH", "/api/admin/integrations", { cookie: member, body }),
      403,
    );
    await errorShape(
      await call("PATCH", "/api/admin/integrations", {
        cookie: owner,
        origin: "https://foreign.example.test",
        body,
      }),
      403,
    );
    for (const invalid of [{}, { ...body, unknownField: true }]) {
      await errorShape(
        await call("PATCH", "/api/admin/integrations", {
          cookie: owner,
          body: invalid,
        }),
      );
    }
    assert.deepEqual(
      getConfig(),
      original,
      "rejected requests must preserve all saved services",
    );
  } finally {
    saveConfig(original);
  }
});

test("first-time Whisparr card save persists standalone mappings without delivery", async () => {
  const original = getConfig();
  assert.ok(original);
  try {
    saveConfig({
      jellyfin: original.jellyfin,
      ...(original.providers ? { providers: original.providers } : {}),
    });
    assert.equal(getConfig()!.whisparr, undefined);
    fx.fail.info = 503;
    const pathMappings = [
      { whisparrPrefix: "/new-downloads", jellyfinPrefix: "/new-media" },
    ];
    const response = await call("PATCH", "/api/admin/integrations", {
      cookie: owner,
      body: { whisparrUrl, whisparrApiKey: whisparrKey, pathMappings },
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.whisparr.delivery, null);
    assert.deepEqual(body.whisparr.pathMappings, pathMappings);
    assert.equal(getConfig()!.whisparr!.url, whisparrUrl);
    assert.equal(getConfig()!.whisparr!.delivery, undefined);
    assert.deepEqual(getConfig()!.whisparr!.pathMappings, pathMappings);
    assert.deepEqual(getConfig()!.jellyfin, original.jellyfin);
    assert.deepEqual(getConfig()!.providers, original.providers);
    const read = await call("GET", "/api/admin/integrations", {
      cookie: owner,
    });
    assert.equal(read.status, 200);
    const saved = await read.json();
    assert.equal(saved.whisparr.delivery, null);
    assert.deepEqual(saved.whisparr.pathMappings, pathMappings);
    assert.equal((await call("GET", "/api/me", { cookie: owner })).status, 200);
  } finally {
    fx.fail.info = 0;
    saveConfig(original);
  }
});

test("connection cards save and remove Whisparr without rewriting Jellyfin or providers", async () => {
  const original = getConfig();
  assert.ok(original);
  try {
    // Session admission can still validate /Users/Me, but the Jellyfin
    // configuration probe is unavailable. Whisparr edits must not need it.
    fx.fail.info = 503;
    fx.journal = [];
    fx.journalOn = true;
    const delivery = {
      enabled: false,
      rootFolderPath: "/independent",
      qualityProfileId: 4,
      searchOnAdd: false,
    };
    const pathMappings = [
      { whisparrPrefix: "/independent", jellyfinPrefix: "/playback" },
    ];
    const response = await call("PATCH", "/api/admin/integrations", {
      cookie: owner,
      body: {
        whisparrUrl,
        whisparrApiKey: whisparrKey,
        delivery,
        pathMappings,
      },
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(JSON.stringify(body).includes(whisparrKey), false);
    assert.deepEqual(getConfig()!.jellyfin, original.jellyfin);
    assert.deepEqual(getConfig()!.providers, original.providers);
    assert.deepEqual(getConfig()!.whisparr!.delivery, delivery);
    assert.deepEqual(getConfig()!.whisparr!.pathMappings, pathMappings);
    assert.equal(
      fx.journal.some(
        (request) =>
          request.path === "/System/Info/Public" || request.path === "/Users",
      ),
      false,
    );

    const beforeInvalid = getConfig();
    await errorShape(
      await call("PATCH", "/api/admin/integrations", {
        cookie: owner,
        body: { delivery: { ...delivery, qualityProfileId: 0 } },
      }),
    );
    assert.deepEqual(
      getConfig(),
      beforeInvalid,
      "failed validation must preserve both services",
    );

    fx.fail.info = 0;
    const jellyfinSave = await call("PATCH", "/api/admin/integrations", {
      cookie: owner,
      body: { jellyfinUrl, jellyfinExternalUrl: jellyfinUrl + "/independent" },
    });
    assert.equal(jellyfinSave.status, 200);
    assert.deepEqual(getConfig()!.whisparr, beforeInvalid!.whisparr);
    assert.deepEqual(getConfig()!.providers, original.providers);

    const savedJellyfin = getConfig()!.jellyfin;
    const removed = await call("PATCH", "/api/admin/integrations", {
      cookie: owner,
      body: { whisparrUrl: "" },
    });
    assert.equal(removed.status, 200);
    assert.equal(getConfig()!.whisparr, undefined);
    assert.deepEqual(getConfig()!.jellyfin, savedJellyfin);
    assert.deepEqual(getConfig()!.providers, original.providers);
  } finally {
    fx.fail.info = 0;
    fx.journalOn = false;
    saveConfig(original);
  }
});

test("integration rotation: no re-auth, pinned server, whisparr add/remove", async () => {
  // Same server, new external URL: allowed, grants preserved.
  const external = `${jellyfinUrl}/media`;
  const rotated = await call("PATCH", "/api/admin/integrations", {
    cookie: owner,
    body: {
      jellyfinUrl,
      jellyfinExternalUrl: external,
      jellyfinApiKey: "",
    },
  });
  assert.equal(rotated.status, 200);
  const rotatedBody = (await rotated.json()) as {
    jellyfin: { externalUrl: string; libraryIds: string[] };
  };
  assert.equal(rotatedBody.jellyfin.externalUrl, external);
  assert.deepEqual(
    rotatedBody.jellyfin.libraryIds.sort(),
    [MOVIES_LIB, SHOWS_LIB].sort(),
  );

  // Different server identity rejected.
  const other = await call("PATCH", "/api/admin/integrations", {
    cookie: owner,
    body: {
      jellyfinUrl: otherServerUrl,
      jellyfinExternalUrl: otherServerUrl,
    },
  });
  await errorShape(other);

  // Member grants survive rotation.
  const memberLibs = await call("GET", "/api/libraries", { cookie: member });
  assert.deepEqual(
    (
      (await memberLibs.json()) as { libraries: { id: string }[] }
    ).libraries.map((lib) => lib.id),
    [MOVIES_LIB],
  );

  // Whisparr: add, preserve on omission, remove explicitly.
  // Regression: saving Whisparr credentials must not re-authenticate the
  // admin. The old password confirmation logged in again under Velvarr's
  // shared DeviceId, which invalidated this session's own Jellyfin token and
  // signed the admin out on save.
  fx.journal.length = 0;
  fx.journalOn = true;
  const addWhisparr = await call("PATCH", "/api/admin/integrations", {
    cookie: owner,
    body: {
      jellyfinUrl,
      jellyfinExternalUrl: external,
      whisparrUrl,
      whisparrApiKey: whisparrKey,
    },
  });
  fx.journalOn = false;
  assert.equal(addWhisparr.status, 200);
  assert.deepEqual(
    fx.journal.filter((r) => r.path === "/Users/AuthenticateByName"),
    [],
    "saving integrations must not re-authenticate the admin",
  );
  assert.equal(
    (await call("GET", "/api/me", { cookie: owner })).status,
    200,
    "the admin session must survive saving integrations",
  );

  const status = await call("GET", "/api/admin/whisparr", { cookie: owner });
  assert.equal(status.status, 200);
  const statusBody = (await status.json()) as {
    configured: boolean;
    version?: string;
    rootFolders?: unknown[];
  };
  assert.equal(statusBody.configured, true);
  assert.equal(statusBody.version, "3.4.0.1387");
  assert.ok(Array.isArray(statusBody.rootFolders));

  // The Jellyfin twin probe: saved URL + admin key, honestly verified.
  const jellyfinStatus = await call("GET", "/api/admin/jellyfin", {
    cookie: owner,
  });
  assert.equal(jellyfinStatus.status, 200);
  const jellyfinBody = (await jellyfinStatus.json()) as {
    configured: boolean;
    serverName?: string;
    version?: string;
  };
  assert.equal(jellyfinBody.configured, true);
  assert.equal(jellyfinBody.serverName, "FixtureJF");
  assert.equal(jellyfinBody.version, "10.9.0");

  // A rejected credential is status information, never a dead session: both
  // probes answer 200 with the upstream error inline, so the client's global
  // 401 sign-out never fires from a stale or failed integration.
  const badKey = await call("PATCH", "/api/admin/integrations", {
    cookie: owner,
    body: {
      jellyfinUrl,
      jellyfinExternalUrl: external,
      whisparrUrl,
      whisparrApiKey: "wh-wrong-key",
    },
  });
  assert.equal(badKey.status, 200);
  const rejectedWhisparr = await call("GET", "/api/admin/whisparr", {
    cookie: owner,
  });
  assert.equal(rejectedWhisparr.status, 200);
  const rejectedWhisparrBody = (await rejectedWhisparr.json()) as {
    configured: boolean;
    error: { code: unknown; message: unknown };
  };
  assert.deepEqual(Object.keys(rejectedWhisparrBody).sort(), [
    "configured",
    "error",
  ]);
  assert.equal(rejectedWhisparrBody.configured, true);
  assert.deepEqual(Object.keys(rejectedWhisparrBody.error).sort(), [
    "code",
    "message",
  ]);
  assert.equal(rejectedWhisparrBody.error.code, "upstream_auth");
  assert.equal(typeof rejectedWhisparrBody.error.message, "string");
  assert.ok((rejectedWhisparrBody.error.message as string).length > 0);

  // The Jellyfin twin: fixture rejects /System/Info for exactly one probe.
  fx.fail.info = 1;
  const rejectedJellyfin = await call("GET", "/api/admin/jellyfin", {
    cookie: owner,
  });
  assert.equal(rejectedJellyfin.status, 200);
  const rejectedJellyfinBody = (await rejectedJellyfin.json()) as {
    configured: boolean;
    error: { code: unknown; message: unknown };
    serverName?: string;
    version?: string;
  };
  assert.deepEqual(Object.keys(rejectedJellyfinBody).sort(), [
    "configured",
    "error",
  ]);
  assert.equal(rejectedJellyfinBody.configured, true);
  assert.equal(rejectedJellyfinBody.error.code, "upstream_auth");
  assert.equal(typeof rejectedJellyfinBody.error.message, "string");
  assert.ok((rejectedJellyfinBody.error.message as string).length > 0);
  // No fake success fields ride along with the error.
  assert.equal(rejectedJellyfinBody.serverName, undefined);
  assert.equal(rejectedJellyfinBody.version, undefined);

  // Restore the working key so the later rotation steps keep passing.
  const restoreKey = await call("PATCH", "/api/admin/integrations", {
    cookie: owner,
    body: {
      jellyfinUrl,
      jellyfinExternalUrl: external,
      whisparrUrl,
      whisparrApiKey: whisparrKey,
    },
  });
  assert.equal(restoreKey.status, 200);
  assert.equal(
    (await call("GET", "/api/admin/whisparr", { cookie: owner })).status,
    200,
  );

  const omit = await call("PATCH", "/api/admin/integrations", {
    cookie: owner,
    body: {
      jellyfinUrl,
      jellyfinExternalUrl: external,
    },
  });
  assert.equal(omit.status, 200);
  const preserved = await call("GET", "/api/admin/whisparr", { cookie: owner });
  assert.equal(
    ((await preserved.json()) as { configured: boolean }).configured,
    true,
  );

  // A key without a URL is contradictory: the URL is the connection. Blank
  // URL alone removes Whisparr; key + blank URL is rejected, never dropped.
  const keyNoUrl = await call("PATCH", "/api/admin/integrations", {
    cookie: owner,
    body: {
      jellyfinUrl,
      jellyfinExternalUrl: external,
      whisparrUrl: "",
      whisparrApiKey: whisparrKey,
    },
  });
  await errorShape(keyNoUrl, 400);
  const stillThere = await call("GET", "/api/admin/whisparr", {
    cookie: owner,
  });
  assert.equal(
    ((await stillThere.json()) as { configured: boolean }).configured,
    true,
  );

  const remove = await call("PATCH", "/api/admin/integrations", {
    cookie: owner,
    body: {
      jellyfinUrl,
      jellyfinExternalUrl: external,
      whisparrUrl: "",
    },
  });
  assert.equal(remove.status, 200);
  const gone = await call("GET", "/api/admin/whisparr", { cookie: owner });
  assert.equal(
    ((await gone.json()) as { configured: boolean }).configured,
    false,
  );
});

test("integration URL move to a new origin requires the key again", async () => {
  const external = `${jellyfinUrl}/media`;
  // Whisparr present, so both moves below start from a stored connection.
  const reAdd = await call("PATCH", "/api/admin/integrations", {
    cookie: owner,
    body: {
      jellyfinUrl,
      jellyfinExternalUrl: external,
      whisparrUrl,
      whisparrApiKey: whisparrKey,
    },
  });
  assert.equal(reAdd.status, 200);

  // A new-origin Jellyfin URL without a key is refused before any upstream
  // call: had getServer run against the new host, its public info (a
  // different server id) would have produced server_mismatch, not
  // invalid_field, and the journal would show the attempt.
  fx.journal.length = 0;
  fx.journalOn = true;
  const jellyfinMove = await call("PATCH", "/api/admin/integrations", {
    cookie: owner,
    body: {
      jellyfinUrl: otherServerUrl,
      jellyfinExternalUrl: otherServerUrl,
    },
  });
  assert.equal((await errorShape(jellyfinMove, 400)).code, "invalid_field");
  assert.deepEqual(
    fx.journal.filter((r) => r.path !== "/Users/Me"),
    [],
    "nothing but the admin session check may reach Jellyfin",
  );
  fx.journalOn = false;

  // Same rule for Whisparr: the stored key must not follow the URL to
  // another origin, and the saved connection stays untouched.
  fx.journal.length = 0;
  fx.journalOn = true;
  const whisparrMove = await call("PATCH", "/api/admin/integrations", {
    cookie: owner,
    body: {
      jellyfinUrl,
      jellyfinExternalUrl: external,
      whisparrUrl: otherServerUrl,
    },
  });
  assert.equal((await errorShape(whisparrMove, 400)).code, "invalid_field");
  assert.deepEqual(
    fx.journal.filter((r) => r.path.startsWith("/api/v3/")),
    [],
    "no Whisparr call may happen on a refused move",
  );
  fx.journalOn = false;
  const untouched = await call("GET", "/api/admin/whisparr", { cookie: owner });
  const untouchedBody: { configured: boolean } = await untouched.json();
  assert.equal(untouchedBody.configured, true);

  // A same-origin path change keeps the stored key: the fixture 401s any
  // wrong token, so the /Users hit proves the stored key was reused.
  fx.journal.length = 0;
  fx.journalOn = true;
  const pathMove = await call("PATCH", "/api/admin/integrations", {
    cookie: owner,
    body: {
      jellyfinUrl: `${jellyfinUrl}/jf`,
      jellyfinExternalUrl: external,
    },
  });
  fx.journalOn = false;
  assert.equal(pathMove.status, 200);
  assert.ok(
    fx.journal.some((r) => r.path === "/Users"),
    "listUsers must have authenticated with the stored key on the new path",
  );

  // Whisparr twin: same origin, new path, key omitted — the status probe
  // authenticates with the reused stored key (wrong keys get 401).
  const whPathMove = await call("PATCH", "/api/admin/integrations", {
    cookie: owner,
    body: {
      jellyfinUrl,
      jellyfinExternalUrl: external,
      whisparrUrl: `${whisparrUrl}/wh`,
    },
  });
  assert.equal(whPathMove.status, 200);
  const probed = await call("GET", "/api/admin/whisparr", { cookie: owner });
  assert.equal(probed.status, 200);
  const probedBody: { version?: string } = await probed.json();
  assert.equal(
    probedBody.version,
    "3.4.0.1387",
    "the probe must authenticate with the reused stored key",
  );

  // Leave the state the rotation test ended with: plain URLs, no Whisparr.
  const restore = await call("PATCH", "/api/admin/integrations", {
    cookie: owner,
    body: {
      jellyfinUrl,
      jellyfinExternalUrl: external,
      whisparrUrl,
    },
  });
  assert.equal(restore.status, 200);
  const remove = await call("PATCH", "/api/admin/integrations", {
    cookie: owner,
    body: {
      jellyfinUrl,
      jellyfinExternalUrl: external,
      whisparrUrl: "",
    },
  });
  assert.equal(remove.status, 200);
  const gone = await call("GET", "/api/admin/whisparr", { cookie: owner });
  const goneBody: { configured: boolean } = await gone.json();
  assert.equal(goneBody.configured, false);
});

test("login admission: outsider denied, logout revokes immediately", async () => {
  const outsider = await call("POST", "/api/login", {
    body: { username: "outsider", password: "pass-outsider" },
  });
  await errorShape(outsider, 403);

  const foreign = await call("POST", "/api/logout", {
    origin: "https://evil.example",
    cookie: member,
  });
  await errorShape(foreign, 403);
  assert.equal((await call("GET", "/api/me", { cookie: member })).status, 200);

  const out = await call("POST", "/api/logout", { cookie: member, body: {} });
  assert.equal(out.status, 200);
  assert.deepEqual(await out.json(), { ok: true });
  assert.match(out.headers.get("set-cookie") ?? "", /velvarr_session=/);
  assert.equal((await call("GET", "/api/me", { cookie: member })).status, 401);
});

test("logout with a planted duplicate cookie revokes the real session", async () => {
  // boot() arms the fixture integrations so a --test-name-pattern run that
  // filters to only this test still has a bootstrapped instance to sign
  // into. Its provider env is restored after, so later tests see the
  // environment they saw before this one — the requests tests assert
  // StashDB unconfigured.
  const prevTpdb = process.env.TPDB_API_TOKEN;
  const prevTpdbBase = process.env.TPDB_BASE_URL;
  const prevStash = process.env.STASHDB_API_KEY;
  const prevStashBase = process.env.STASHDB_BASE_URL;
  try {
    await boot();
    // A same-host sibling origin can plant a narrower-Path velvarr_session;
    // the browser sends it first (RFC 6265 §5.4). Sign out must revoke every
    // copy in the header: the planted one is dead anyway, but the real
    // session behind it must not survive a 200 {ok:true}.
    const real = await loginAs("member");
    const dup = await call("POST", "/api/logout", {
      body: {},
      cookie: `velvarr_session=planted; ${real}`,
    });
    assert.equal(dup.status, 200);
    assert.deepEqual(await dup.json(), { ok: true });
    // What the browser still sends afterwards is only the real Path=/ copy.
    assert.equal((await call("GET", "/api/me", { cookie: real })).status, 401);
  } finally {
    if (prevTpdb === undefined) delete process.env.TPDB_API_TOKEN;
    else process.env.TPDB_API_TOKEN = prevTpdb;
    if (prevTpdbBase === undefined) delete process.env.TPDB_BASE_URL;
    else process.env.TPDB_BASE_URL = prevTpdbBase;
    if (prevStash === undefined) delete process.env.STASHDB_API_KEY;
    else process.env.STASHDB_API_KEY = prevStash;
    if (prevStashBase === undefined) delete process.env.STASHDB_BASE_URL;
    else process.env.STASHDB_BASE_URL = prevStashBase;
  }
});

// --- M2 phase 3: catalog, requests, availability ---
test("catalog search: auth, filter combos, honest totals, outage honesty", async () => {
  const anon = await call(
    "GET",
    "/api/catalog/search?provider=tpdb&kind=movie",
  );
  assert.equal(anon.status, 401);

  // member's session was revoked by the logout test; re-establish it once
  // for the whole M2 block.
  member = await loginAs("member");

  // Providers read credentials and base at call time; point them at the fixture.
  process.env.TPDB_API_TOKEN = tpdbToken;
  process.env.TPDB_BASE_URL = tpdbUrl;

  // Fake-capped TPDB total: totalCountKnown false, no total leaked.
  const unfiltered = await call(
    "GET",
    "/api/catalog/search?provider=tpdb&kind=movie",
    {
      cookie: member,
    },
  );
  assert.equal(unfiltered.status, 200);
  const page = (await unfiltered.json()) as {
    totalCountKnown: boolean;
    total?: number;
    hasMore: boolean;
    items: { reference: { provider: string; kind: string; id: string } }[];
  };
  assert.equal(page.totalCountKnown, false);
  assert.equal(page.total, undefined);
  assert.equal(page.hasMore, false);
  assert.deepEqual(page.items[0]?.reference, {
    provider: "tpdb",
    kind: "movie",
    id: TPDB_MOVIE,
  });

  // Countable filter: real total passes through honestly.
  const filtered = await call(
    "GET",
    "/api/catalog/search?provider=tpdb&kind=movie&q=Fixture",
    { cookie: member },
  );
  const filteredBody = (await filtered.json()) as {
    totalCountKnown: boolean;
    total?: number;
  };
  assert.equal(filteredBody.totalCountKnown, true);
  assert.equal(filteredBody.total, 1);

  // The shared 1900–2100 band is accepted and travels natively to TPDB.
  // Below the band the route refuses (1899): accepting would let the
  // adapter drop the filter and return unfiltered titles as if filtered.
  const banded = await call(
    "GET",
    "/api/catalog/search?provider=tpdb&kind=movie&year=1900",
    { cookie: member },
  );
  assert.equal(banded.status, 200);
  assert.match(tpdbFx.lastQuery, /(^|[?&])year=1900(&|$)/);

  // Unsupported provider+kind+filter combinations: explicit errors, never
  // silent ignores.
  for (const query of [
    "provider=stashdb&kind=movie",
    "provider=stashdb&kind=scene&year=2020",
    "provider=tpdb&kind=movie&year=1800",
    "provider=tpdb&kind=movie&year=1899",
    "provider=tpdb&kind=performer",
    "provider=tpdb&kind=performer&q=x&year=2020",
    `provider=tpdb&kind=performer&q=x&performer=${TPDB_PERFORMER}`,
    "provider=stashdb&kind=performer&q=x&page=2",
    "provider=stashdb&kind=scene&performer=",
    "provider=junk&kind=movie",
    "provider=tpdb&kind=movie&page=0",
    "provider=tpdb&kind=movie&perPage=101",
  ]) {
    const res = await call("GET", `/api/catalog/search?${query}`, {
      cookie: member,
    });
    await errorShape(res);
  }

  // Outage: an explicit error, never an empty result set. First-contact:
  // forget any cached read of this query so the outage actually surfaces.
  resetMetaCache();
  tpdbFx.fail = 1;
  const outage = await call(
    "GET",
    "/api/catalog/search?provider=tpdb&kind=movie",
    {
      cookie: member,
    },
  );
  const err = await errorShape(outage, 500);
  assert.equal(err.code, "upstream_unavailable");
});

test("catalog search refuses the tpdb scene pairing before any upstream call", async () => {
  // One metadata source per kind: scenes list from StashDB only, so the
  // pairing itself is the error — not a filter, not an empty page.
  const before = tpdbFx.calls;
  const refused = await call(
    "GET",
    "/api/catalog/search?provider=tpdb&kind=scene",
    { cookie: member },
  );
  assert.equal((await errorShape(refused)).code, "invalid_search");
  assert.equal(
    tpdbFx.calls,
    before,
    "the pairing refusal must not touch the upstream",
  );
});

test("provider credentials: stored config wins over environment, clear falls back", async () => {
  // The owner session from bootstrap is still valid and is reused.
  const admin = owner;

  // Environment-configured baseline: the shape reports the environment.
  const before = await call("GET", "/api/admin/integrations", {
    cookie: admin,
  });
  assert.equal(before.status, 200);
  const beforeShape = (await before.json()) as {
    providers: { tpdb: { configured: boolean; source: string } };
  };
  assert.deepEqual(beforeShape.providers.tpdb, {
    configured: true,
    source: "environment",
  });

  // Storing a WRONG key flips the live check from "not configured" to an
  // auth failure — proof the stored key is used, not the environment one.
  const stored = await call("PATCH", "/api/admin/integrations", {
    cookie: admin,
    body: {
      tpdbApiToken: "wrong-stored-token",
    },
  });
  assert.equal(stored.status, 200);
  const storedShape = (await stored.json()) as {
    providers: { tpdb: { configured: boolean; source: string } };
  };
  assert.deepEqual(storedShape.providers.tpdb, {
    configured: true,
    source: "stored",
  });
  const rejected = await call("GET", "/api/admin/providers", { cookie: admin });
  // A rejected provider key is upstream status information, not a dead
  // Velvarr session: the client signs out on any 401 (shared.tsx api()),
  // so errorResponse maps upstream 401s to 502 — code and message unchanged.
  assert.equal(rejected.status, 502);
  const rejectedBody = (await rejected.json()) as { error: { code: string } };
  assert.equal(rejectedBody.error.code, "upstream_auth");

  // The per-provider check reports the rejection as status data (200),
  // never a 401 that would sign the admin out, and never echoes the key.
  const rejectedOne = await call("GET", "/api/admin/providers/tpdb", {
    cookie: admin,
  });
  assert.equal(rejectedOne.status, 200);
  const rejectedOneText = await rejectedOne.text();
  const rejectedOneBody = JSON.parse(rejectedOneText) as {
    configured: boolean;
    verified: boolean;
    error: { code: string };
  };
  assert.equal(rejectedOneBody.configured, true);
  assert.equal(rejectedOneBody.verified, false);
  assert.equal(rejectedOneBody.error.code, "upstream_auth");
  assert.ok(!rejectedOneText.includes("wrong-stored-token"));
  assert.ok(!rejectedOneText.includes(tpdbToken));
  assert.equal((await call("GET", "/api/me", { cookie: admin })).status, 200);

  // Storing the working key verifies against the provider.
  const good = await call("PATCH", "/api/admin/integrations", {
    cookie: admin,
    body: {
      tpdbApiToken: tpdbToken,
    },
  });
  assert.equal(good.status, 200);
  const liveGood = await call("GET", "/api/admin/providers", { cookie: admin });
  assert.equal(liveGood.status, 200);
  const rows = (await liveGood.json()) as {
    providers: { provider: string; configured: boolean; account?: string }[];
  };
  const tpdbRow = rows.providers.find((r) => r.provider === "tpdb");
  assert.equal(tpdbRow?.configured, true);
  assert.equal(tpdbRow?.account, "Fixture TPDB");

  // Clearing the stored key falls back to the environment.
  const cleared = await call("PATCH", "/api/admin/integrations", {
    cookie: admin,
    body: {
      tpdbApiToken: "",
    },
  });
  assert.equal(cleared.status, 200);
  const clearedShape = (await cleared.json()) as {
    providers: {
      tpdb: { configured: boolean; source: string };
      typesafe: { configured: boolean; source: string };
    };
  };
  assert.deepEqual(clearedShape.providers.tpdb, {
    configured: true,
    source: "environment",
  });

  // The TypeSafe key rides the same stored-credentials path, but there is
  // no live-check endpoint: the shape is the only observable, and the
  // judgment features turn on and off with it.
  const tsStored = await call("PATCH", "/api/admin/integrations", {
    cookie: admin,
    body: { typesafeApiKey: "ts_test_stored" },
  });
  assert.equal(tsStored.status, 200);
  const tsStoredShape = (await tsStored.json()) as {
    providers: { typesafe: { configured: boolean; source: string } };
  };
  assert.deepEqual(tsStoredShape.providers.typesafe, {
    configured: true,
    source: "stored",
  });
  const tsCleared = await call("PATCH", "/api/admin/integrations", {
    cookie: admin,
    body: { typesafeApiKey: "" },
  });
  assert.equal(tsCleared.status, 200);
  const tsClearedShape = (await tsCleared.json()) as {
    providers: { typesafe: { configured: boolean; source: string } };
  };
  assert.deepEqual(tsClearedShape.providers.typesafe, {
    configured: Boolean(process.env.TYPESAFE_API_KEY),
    source: "environment",
  });
});

test("the rejected-key clear deletes only the key it probed", async () => {
  // The auto-clear contract (VELV-130): the rejected check carries a
  // fingerprint of the probed stored key, the clear echoes it, and the
  // server refuses (409) when the stored key changed under the failed
  // probe — a key another tab saved meanwhile must survive.
  // boot() arms the provider fixture env for a standalone run; restore it
  // after, so later tests see the environment they saw before this one —
  // the requests tests assert StashDB unconfigured.
  const prevTpdb = process.env.TPDB_API_TOKEN;
  const prevTpdbBase = process.env.TPDB_BASE_URL;
  const prevStash = process.env.STASHDB_API_KEY;
  const prevStashBase = process.env.STASHDB_BASE_URL;
  try {
    await boot();
    const admin = await loginAs("owner");
    const store = await call("PATCH", "/api/admin/integrations", {
      cookie: admin,
      body: { tpdbApiToken: "wrong-stored-token" },
    });
    assert.equal(store.status, 200);
    const rejected = await call("GET", "/api/admin/providers/tpdb", {
      cookie: admin,
    });
    assert.equal(rejected.status, 200);
    const rejectedText = await rejected.text();
    const rejectedBody = JSON.parse(rejectedText) as Extract<
      ProviderCheck,
      { configured: true; verified: false }
    >;
    assert.equal(rejectedBody.error.code, "upstream_auth");
    const fingerprint = rejectedBody.keyFingerprint;
    assert.equal(typeof fingerprint, "string");
    assert.ok(!rejectedText.includes("wrong-stored-token"));

    // A second tab saves a working key while the first tab's probe is stale.
    const good = await call("PATCH", "/api/admin/integrations", {
      cookie: admin,
      body: { tpdbApiToken: tpdbToken },
    });
    assert.equal(good.status, 200);

    // The stale rejection's clear arrives: refused, and the working key
    // stays stored and verifies.
    const staleClear = await call("PATCH", "/api/admin/integrations", {
      cookie: admin,
      body: { tpdbApiToken: "", tpdbApiTokenExpect: fingerprint },
    });
    assert.equal(staleClear.status, 409);
    assert.equal((await errorShape(staleClear)).code, "provider_key_mismatch");
    const kept = (await (
      await call("GET", "/api/admin/integrations", { cookie: admin })
    ).json()) as { providers: { tpdb: { source: string } } };
    assert.equal(kept.providers.tpdb.source, "stored");
    const live = await call("GET", "/api/admin/providers/tpdb", {
      cookie: admin,
    });
    assert.equal(live.status, 200);
    assert.equal(
      ((await live.json()) as { verified: boolean }).verified,
      true,
      "the working key saved after the failed probe must survive the stale clear",
    );

    // A guard only guards a clear: a non-empty paired field is invalid.
    const misuse = await call("PATCH", "/api/admin/integrations", {
      cookie: admin,
      body: { tpdbApiToken: tpdbToken, tpdbApiTokenExpect: fingerprint },
    });
    assert.equal(misuse.status, 400);
    assert.equal((await errorShape(misuse)).code, "invalid_field");
    // A guarded clear stays on the provider-only path: mixing in a Jellyfin
    // field would put an await between the compare and the write.
    const mixed = await call("PATCH", "/api/admin/integrations", {
      cookie: admin,
      body: {
        tpdbApiToken: "",
        tpdbApiTokenExpect: fingerprint,
        jellyfinUrl: jellyfinUrl,
      },
    });
    assert.equal(mixed.status, 400);
    assert.equal((await errorShape(mixed)).code, "invalid_field");

    // The matching clear still deletes its own key: re-store the wrong key,
    // probe, echo the fresh fingerprint, and the clear succeeds into the
    // environment fallback.
    const restore = await call("PATCH", "/api/admin/integrations", {
      cookie: admin,
      body: { tpdbApiToken: "wrong-stored-token" },
    });
    assert.equal(restore.status, 200);
    const fresh = await call("GET", "/api/admin/providers/tpdb", {
      cookie: admin,
    });
    assert.equal(fresh.status, 200);
    const freshBody = JSON.parse(await fresh.text()) as Extract<
      ProviderCheck,
      { configured: true; verified: false }
    >;
    const matchingClear = await call("PATCH", "/api/admin/integrations", {
      cookie: admin,
      body: { tpdbApiToken: "", tpdbApiTokenExpect: freshBody.keyFingerprint },
    });
    assert.equal(matchingClear.status, 200);
    const clearedShape = (await matchingClear.json()) as {
      providers: { tpdb: { configured: boolean; source: string } };
    };
    assert.deepEqual(clearedShape.providers.tpdb, {
      configured: true,
      source: "environment",
    });
  } finally {
    if (prevTpdb === undefined) delete process.env.TPDB_API_TOKEN;
    else process.env.TPDB_API_TOKEN = prevTpdb;
    if (prevTpdbBase === undefined) delete process.env.TPDB_BASE_URL;
    else process.env.TPDB_BASE_URL = prevTpdbBase;
    if (prevStash === undefined) delete process.env.STASHDB_API_KEY;
    else process.env.STASHDB_API_KEY = prevStash;
    if (prevStashBase === undefined) delete process.env.STASHDB_BASE_URL;
    else process.env.STASHDB_BASE_URL = prevStashBase;
  }
});

test("provider test route: typed key wins, blank key uses the saved one, nothing stores", async () => {
  const admin = owner;
  // Store a WRONG TPDB key, so the saved credential differs from the
  // environment fallback and the two paths are distinguishable.
  const store = await call("PATCH", "/api/admin/integrations", {
    cookie: admin,
    body: { tpdbApiToken: "wrong-stored-token" },
  });
  assert.equal(store.status, 200);

  // Blank key: the saved (wrong) credential is tested, not the environment's.
  const blank = await call("POST", "/api/admin/providers/tpdb/test", {
    cookie: admin,
    body: {},
  });
  assert.equal(blank.status, 200);
  const blankText = await blank.text();
  const blankBody = JSON.parse(blankText) as {
    provider: string;
    configured: boolean;
    verified: boolean;
    error?: { code: string; message: string };
  };
  assert.equal(blankBody.provider, "tpdb");
  assert.equal(blankBody.configured, true);
  assert.equal(blankBody.verified, false);
  assert.equal(blankBody.error?.code, "upstream_auth");
  // The secret never echoes back.
  assert.ok(!blankText.includes("wrong-stored-token"));
  assert.ok(!blankText.includes(tpdbToken));

  // Typed key: the draft value is tested.
  const typed = await call("POST", "/api/admin/providers/tpdb/test", {
    cookie: admin,
    body: { key: tpdbToken },
  });
  assert.equal(typed.status, 200);
  assert.deepEqual(await typed.json(), {
    provider: "tpdb",
    configured: true,
    verified: true,
    account: "Fixture TPDB",
  } satisfies ProviderCheck);

  // Nothing was stored: the shape still names the stored source, and the
  // saved probe still rejects — a rejected test result never auto-deletes.
  const shape = (await (
    await call("GET", "/api/admin/integrations", { cookie: admin })
  ).json()) as { providers: { tpdb: { source: string } } };
  assert.equal(shape.providers.tpdb.source, "stored");
  const savedProbe = await call("GET", "/api/admin/providers/tpdb", {
    cookie: admin,
  });
  assert.equal(savedProbe.status, 200);
  const savedProbeBody = (await savedProbe.json()) as { verified: boolean };
  assert.equal(
    savedProbeBody.verified,
    false,
    "the saved key must survive its rejection in a draft test",
  );

  // Restore the environment state the earlier tests left.
  const clear = await call("PATCH", "/api/admin/integrations", {
    cookie: admin,
    body: { tpdbApiToken: "" },
  });
  assert.equal(clear.status, 200);
});

test("provider test route: stashdb falls back to the environment key", async () => {
  // The suite keeps StashDB's environment key unset until a later test arms
  // it; arm key and fixture base here and restore, so only this test leans
  // on the fallback.
  const prev = process.env.STASHDB_API_KEY;
  const prevBase = process.env.STASHDB_BASE_URL;
  process.env.STASHDB_API_KEY = stashdbKey;
  process.env.STASHDB_BASE_URL = stashdbUrl;
  try {
    const check = await call("POST", "/api/admin/providers/stashdb/test", {
      cookie: owner,
      body: {},
    });
    assert.equal(check.status, 200);
    assert.deepEqual(await check.json(), {
      provider: "stashdb",
      configured: true,
      verified: true,
      account: "Fixture StashDB",
    } satisfies ProviderCheck);
  } finally {
    if (prev === undefined) delete process.env.STASHDB_API_KEY;
    else process.env.STASHDB_API_KEY = prev;
    if (prevBase === undefined) delete process.env.STASHDB_BASE_URL;
    else process.env.STASHDB_BASE_URL = prevBase;
  }
});

test("connection tests validate input exactly like the save path", async () => {
  const admin = owner;
  const badProvider = await call("POST", "/api/admin/providers/bogus/test", {
    cookie: admin,
    body: {},
  });
  assert.equal((await errorShape(badProvider)).code, "invalid_provider");
  const badKeyType = await call("POST", "/api/admin/providers/tpdb/test", {
    cookie: admin,
    body: { key: 42 },
  });
  assert.equal((await errorShape(badKeyType)).code, "invalid_field");
  const overlongKey = await call("POST", "/api/admin/providers/tpdb/test", {
    cookie: admin,
    body: { key: "x".repeat(1025) },
  });
  assert.equal((await errorShape(overlongKey)).code, "invalid_field");
  const badUrl = await call("POST", "/api/admin/jellyfin/test", {
    cookie: admin,
    body: { url: "not a url" },
  });
  assert.equal((await errorShape(badUrl)).code, "invalid_url");
  const badExternal = await call("POST", "/api/admin/jellyfin/test", {
    cookie: admin,
    body: { url: jellyfinUrl, externalUrl: "https://ok.example/path query" },
  });
  assert.equal((await errorShape(badExternal)).code, "invalid_url");
  const missingUrl = await call("POST", "/api/admin/whisparr/test", {
    cookie: admin,
    body: { apiKey: whisparrKey },
  });
  assert.equal((await errorShape(missingUrl)).code, "invalid_field");
  const overlongWhisparrKey = await call("POST", "/api/admin/whisparr/test", {
    cookie: admin,
    body: { url: whisparrUrl, apiKey: "x".repeat(513) },
  });
  assert.equal((await errorShape(overlongWhisparrKey)).code, "invalid_field");
});

test("jellyfin and whisparr tests: draft URLs and keys, saved fallback, upstream failure stays a 200", async () => {
  const admin = owner;

  // Saved key with the saved URL (blank key = saved secret).
  const jfBlank = await call("POST", "/api/admin/jellyfin/test", {
    cookie: admin,
    body: { url: jellyfinUrl },
  });
  assert.equal(jfBlank.status, 200);
  assert.deepEqual(await jfBlank.json(), {
    configured: true,
    serverName: "FixtureJF",
    version: "10.9.0",
  });

  // Blank key + a same-origin moved path: the saved key still applies.
  const jfMovedPath = await call("POST", "/api/admin/jellyfin/test", {
    cookie: admin,
    body: { url: jellyfinUrl + "/jf" },
  });
  assert.equal(jfMovedPath.status, 200);
  assert.deepEqual(await jfMovedPath.json(), {
    configured: true,
    serverName: "FixtureJF",
    version: "10.9.0",
  });

  // A moved draft URL with a typed key is tested as-is, stored nowhere.
  const jfTyped = await call("POST", "/api/admin/jellyfin/test", {
    cookie: admin,
    body: { url: jellyfinUrl + "/jf", apiKey: fx.adminKey },
  });
  assert.equal(jfTyped.status, 200);
  const jfTypedBody = (await jfTyped.json()) as { configured: boolean };
  assert.equal(jfTypedBody.configured, true);

  // A rejected draft key is upstream status data inside a 200 — never the
  // 401 that would sign the admin out mid-edit.
  const jfWrong = await call("POST", "/api/admin/jellyfin/test", {
    cookie: admin,
    body: { url: jellyfinUrl, apiKey: "not-the-saved-key" },
  });
  assert.equal(jfWrong.status, 200);
  const jfWrongBody = (await jfWrong.json()) as {
    configured: boolean;
    error?: { code: string };
  };
  assert.equal(jfWrongBody.configured, true);
  assert.equal(jfWrongBody.error?.code, "upstream_auth");
  assert.equal((await call("GET", "/api/me", { cookie: admin })).status, 200);

  // The draft test validates server identity exactly like the save path:
  // a reachable server that answers with a different id is server_mismatch
  // status data, never a green "Connection works".
  const savedServerId = fx.serverId;
  fx.serverId = "d".repeat(32);
  try {
    const jfForeign = await call("POST", "/api/admin/jellyfin/test", {
      cookie: admin,
      body: { url: jellyfinUrl },
    });
    assert.equal(jfForeign.status, 200);
    const jfForeignBody = (await jfForeign.json()) as {
      configured: boolean;
      error?: { code: string; message: string };
    };
    assert.equal(jfForeignBody.configured, true);
    assert.equal(jfForeignBody.error?.code, "server_mismatch");
    assert.equal(
      jfForeignBody.error?.message,
      "Jellyfin server identity cannot change, only its address.",
    );
  } finally {
    fx.serverId = savedServerId;
  }

  // Whisparr: store a connection so a blank key has a saved secret to find,
  // then restore the absent state this suite runs with. The full-save shape
  // needs the Jellyfin fields on every non-provider PATCH.
  const add = await call("PATCH", "/api/admin/integrations", {
    cookie: admin,
    body: {
      jellyfinUrl,
      jellyfinExternalUrl: jellyfinUrl,
      whisparrUrl: whisparrUrl,
      whisparrApiKey: whisparrKey,
    },
  });
  assert.equal(add.status, 200);
  const wBlank = await call("POST", "/api/admin/whisparr/test", {
    cookie: admin,
    body: { url: whisparrUrl },
  });
  assert.equal(wBlank.status, 200);
  assert.deepEqual(await wBlank.json(), {
    configured: true,
    version: "3.4.0.1387",
    appName: "Whisparr",
    rootFolders: [{ id: 1, path: "/movies" }],
    profiles: [{ id: 1, name: "HD" }],
  });
  // Blank key + a same-origin moved path: the saved key still applies.
  const wMovedPath = await call("POST", "/api/admin/whisparr/test", {
    cookie: admin,
    body: { url: whisparrUrl + "/wh" },
  });
  assert.equal(wMovedPath.status, 200);
  assert.equal(
    ((await wMovedPath.json()) as { configured: boolean }).configured,
    true,
  );

  // The save path's origin rule holds for the drafts: a blank key with a
  // cross-origin URL is refused 400 before any upstream call, so the stored
  // secret can never reach the new host. The journal proves zero requests
  // reached either fixture (the cross-origin draft URLs point at them).
  fx.journalOn = true;
  try {
    const beforeJournal = fx.journal.length;
    const jfCrossOrigin = await call("POST", "/api/admin/jellyfin/test", {
      cookie: admin,
      body: { url: whisparrUrl },
    });
    const jfCrossOriginError = await errorShape(jfCrossOrigin);
    assert.equal(jfCrossOriginError.code, "invalid_field");
    const wCrossOrigin = await call("POST", "/api/admin/whisparr/test", {
      cookie: admin,
      body: { url: jellyfinUrl },
    });
    const wCrossOriginError = await errorShape(wCrossOrigin);
    assert.equal(wCrossOriginError.code, "invalid_field");
    assert.equal(
      fx.journal.length,
      beforeJournal,
      "a cross-origin blank-key draft must not touch any upstream",
    );
  } finally {
    fx.journalOn = false;
  }
  const wWrong = await call("POST", "/api/admin/whisparr/test", {
    cookie: admin,
    body: { url: whisparrUrl, apiKey: "not-the-saved-key" },
  });
  assert.equal(wWrong.status, 200);
  const wWrongBody = (await wWrong.json()) as { error?: { code: string } };
  assert.equal(wWrongBody.error?.code, "upstream_auth");
  // A blank URL means "no Whisparr": the draft reports configured: false.
  const wNone = await call("POST", "/api/admin/whisparr/test", {
    cookie: admin,
    body: { url: "" },
  });
  assert.equal(wNone.status, 200);
  assert.deepEqual(await wNone.json(), { configured: false });

  const remove = await call("PATCH", "/api/admin/integrations", {
    cookie: admin,
    body: {
      jellyfinUrl,
      jellyfinExternalUrl: jellyfinUrl,
      whisparrUrl: "",
    },
  });
  assert.equal(remove.status, 200);
  const restored = (await (
    await call("GET", "/api/admin/integrations", { cookie: admin })
  ).json()) as { whisparr: unknown };
  assert.equal(restored.whisparr, null);
});

test("connection tests are admin-only and origin protected", async () => {
  const csrfProvider = await call("POST", "/api/admin/providers/tpdb/test", {
    origin: null,
    body: {},
  });
  await errorShape(csrfProvider, 403);
  const csrfJellyfin = await call("POST", "/api/admin/jellyfin/test", {
    origin: null,
    body: { url: jellyfinUrl },
  });
  await errorShape(csrfJellyfin, 403);
  const csrfWhisparr = await call("POST", "/api/admin/whisparr/test", {
    origin: null,
    body: { url: "" },
  });
  await errorShape(csrfWhisparr, 403);
  const memberProvider = await call("POST", "/api/admin/providers/tpdb/test", {
    cookie: member,
    body: {},
  });
  await errorShape(memberProvider, 403);
  const memberJellyfin = await call("POST", "/api/admin/jellyfin/test", {
    cookie: member,
    body: { url: jellyfinUrl },
  });
  await errorShape(memberJellyfin, 403);
  const memberWhisparr = await call("POST", "/api/admin/whisparr/test", {
    cookie: member,
    body: { url: "" },
  });
  await errorShape(memberWhisparr, 403);
});

test("Ollama settings and model verification require admin admission and preserve integrations", async () => {
  const baselineResponse = await call("GET", "/api/admin/integrations", {
    cookie: owner,
  });
  const baseline = await baselineResponse.json();
  const body = {
    judgmentProvider: "ollama",
    ollamaUrl: "http://localhost:11434",
    ollamaModel: "nimble",
  };
  const denied = await call("PATCH", "/api/admin/integrations", {
    cookie: member,
    body,
  });
  assert.equal(denied.status, 403);
  const checkDenied = await call("POST", "/api/admin/judgment/check", {
    cookie: member,
    body: {},
  });
  assert.equal(checkDenied.status, 403);
  const foreignOrigin = await call("POST", "/api/admin/judgment/check", {
    cookie: owner,
    origin: "https://foreign.example",
    body: {},
  });
  assert.equal(foreignOrigin.status, 403);

  const saved = await call("PATCH", "/api/admin/integrations", {
    cookie: owner,
    body,
  });
  assert.equal(saved.status, 200);
  const shape = await saved.json();
  assert.equal(shape.judgment.provider, "ollama");
  assert.equal(shape.judgment.configured, true);
  assert.equal(shape.judgment.stored, true);
  assert.deepEqual(shape.jellyfin, baseline.jellyfin);
  assert.deepEqual(shape.whisparr, baseline.whisparr);
  assert.deepEqual(shape.providers, baseline.providers);
  assert.equal(JSON.stringify(shape).includes('apiKey"'), false);

  const credentialEdit = await call("PATCH", "/api/admin/integrations", {
    cookie: owner,
    body: { typesafeApiKey: "unused-while-ollama-selected" },
  });
  assert.equal((await credentialEdit.json()).judgment.provider, "ollama");
  const clear = await call("PATCH", "/api/admin/integrations", {
    cookie: owner,
    body: {
      judgmentProvider: "",
      ollamaUrl: "",
      ollamaModel: "",
      typesafeApiKey: "",
    },
  });
  assert.equal(clear.status, 200);
  assert.equal((await clear.json()).judgment.provider, "typesafe");
});

test("an administrator can disable AI-assisted matching and credential edits keep it disabled", async () => {
  try {
    const disabled = await call("PATCH", "/api/admin/integrations", {
      cookie: owner,
      body: { judgmentProvider: "none" },
    });
    assert.equal(disabled.status, 200);
    const shape = await disabled.json();
    assert.equal(shape.judgment.provider, "none");
    assert.equal(shape.judgment.configured, false);

    const credentialEdit = await call("PATCH", "/api/admin/integrations", {
      cookie: owner,
      body: { typesafeApiKey: "kept-for-later" },
    });
    assert.equal(credentialEdit.status, 200);
    assert.equal((await credentialEdit.json()).judgment.provider, "none");

    const check = await call("POST", "/api/admin/judgment/check", {
      cookie: owner,
      body: {},
    });
    const result = await check.json();
    assert.equal(result.connected, false);
    assert.equal(result.error, "AI-assisted matching is disabled.");
  } finally {
    await call("PATCH", "/api/admin/integrations", {
      cookie: owner,
      body: { judgmentProvider: "", typesafeApiKey: "" },
    });
  }
});

test("an explicit typesafe provider save is accepted and stored", async () => {
  try {
    const saved = await call("PATCH", "/api/admin/integrations", {
      cookie: owner,
      body: { judgmentProvider: "typesafe" },
    });
    assert.equal(saved.status, 200);
    const shape = await saved.json();
    assert.equal(shape.judgment.provider, "typesafe");
    assert.equal(shape.judgment.stored, true);
  } finally {
    await call("PATCH", "/api/admin/integrations", {
      cookie: owner,
      body: { judgmentProvider: "", typesafeApiKey: "" },
    });
  }
});

test("an invalid environment judgment provider degrades the integrations response", async () => {
  const before = process.env.VELVARR_JUDGMENT_PROVIDER;
  try {
    process.env.VELVARR_JUDGMENT_PROVIDER = "Ollama";
    const baseline = await call("GET", "/api/admin/integrations", {
      cookie: owner,
    });
    assert.equal(baseline.status, 200, "the settings card must still load");
    const shape = await baseline.json();
    assert.equal(shape.judgment.provider, "typesafe");
    assert.equal(shape.judgment.configured, false);
    assert.match(shape.judgment.error, /invalid value "Ollama"/);
    // A credential edit that leaves the provider unset still saves and
    // returns the (degraded) shape instead of failing after the write.
    const patched = await call("PATCH", "/api/admin/integrations", {
      cookie: owner,
      body: { typesafeApiKey: "key-while-env-invalid" },
    });
    assert.equal(patched.status, 200);
    assert.match((await patched.json()).judgment.error, /invalid value/);
  } finally {
    if (before === undefined) delete process.env.VELVARR_JUDGMENT_PROVIDER;
    else process.env.VELVARR_JUDGMENT_PROVIDER = before;
  }
});

test("the integrations response never carries a raw environment Ollama URL", async () => {
  const keys = ["OLLAMA_BASE_URL", "VELVARR_JUDGMENT_PROVIDER"] as const;
  const before = keys.map((k) => process.env[k]);
  try {
    process.env.VELVARR_JUDGMENT_PROVIDER = "ollama";
    process.env.OLLAMA_BASE_URL =
      "http://user:password@127.0.0.1:11434/?token=s3cret";
    const response = await call("GET", "/api/admin/integrations", {
      cookie: owner,
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.judgment.url, "", "a rejected URL reads as no URL");
    assert.match(body.judgment.error, /valid integration base URL/);
    const wire = JSON.stringify(body);
    assert.equal(wire.includes("user:password"), false);
    assert.equal(wire.includes("s3cret"), false);
  } finally {
    keys.forEach((k, i) => {
      if (before[i] === undefined) delete process.env[k];
      else process.env[k] = before[i];
    });
  }
});

test("browse tag suggestions keep the stored-key gate for TypeSafe", async () => {
  // Local listener standing in for TypeSafe: counts decision calls, always
  // fails them — the gate, not the answer, is under test.
  const hits: string[] = [];
  const listener: Server = createServer((req, res) => {
    hits.push(req.url ?? "");
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) =>
    listener.listen(0, "127.0.0.1", resolve),
  );
  const port = (listener.address() as { port: number }).port;
  const restored = {
    key: process.env.TYPESAFE_API_KEY,
    base: process.env.TYPESAFE_BASE_URL,
    provider: process.env.VELVARR_JUDGMENT_PROVIDER,
    ollamaBase: process.env.OLLAMA_BASE_URL,
  };
  try {
    delete process.env.VELVARR_JUDGMENT_PROVIDER;
    process.env.TYPESAFE_BASE_URL = `http://127.0.0.1:${port}`;
    // Start clean: earlier tests in this file store credentials.
    await call("PATCH", "/api/admin/integrations", {
      cookie: owner,
      body: { typesafeApiKey: "", judgmentProvider: "" },
    });

    // Env-only key: the search runs, but the cloud receives no search term.
    process.env.TYPESAFE_API_KEY = "ts_env_only_key";
    const envOnly = await call("GET", "/api/browse/tags?q=zznomatchy", {
      cookie: member,
    });
    assert.equal(envOnly.status, 200, await envOnly.text());
    assert.equal(hits.length, 0, "an env-only key sends no search terms");

    // Stored key: the previous gate — the suggestion call is attempted.
    const stored = await call("PATCH", "/api/admin/integrations", {
      cookie: owner,
      body: { typesafeApiKey: "ts_stored_gate_key" },
    });
    assert.equal(stored.status, 200);
    const gated = await call("GET", "/api/browse/tags?q=zznomatchy", {
      cookie: member,
    });
    assert.equal(gated.status, 200);
    assert.equal(
      hits.filter((u) => u.includes("/v1/systemone")).length,
      1,
      "a stored key restores the judged-suggestion path",
    );

    // Environment-selected Ollama: the environment alone never sends
    // member search terms — not even with the stored TypeSafe key above,
    // which belongs to a different backend.
    if (restored.key === undefined) delete process.env.TYPESAFE_API_KEY;
    else process.env.TYPESAFE_API_KEY = restored.key;
    process.env.VELVARR_JUDGMENT_PROVIDER = "ollama";
    process.env.OLLAMA_BASE_URL = `http://127.0.0.1:${port}`;
    const envOllama = await call("GET", "/api/browse/tags?q=zznomatchy", {
      cookie: member,
    });
    assert.equal(envOllama.status, 200, await envOllama.text());
    assert.equal(
      hits.filter((u) => u.includes("/v1/systemone")).length,
      1,
      "environment-only Ollama sends no search terms",
    );

    // Saved Ollama choice: the gate reopens for the backend the admin saved.
    const saved = await call("PATCH", "/api/admin/integrations", {
      cookie: owner,
      body: { judgmentProvider: "ollama" },
    });
    assert.equal(saved.status, 200);
    const savedOllama = await call("GET", "/api/browse/tags?q=zznomatchy", {
      cookie: member,
    });
    assert.equal(savedOllama.status, 200);
    assert.equal(
      hits.filter((u) => u.includes("/v1/systemone")).length,
      2,
      "the saved Ollama choice restores the judged-suggestion path",
    );
  } finally {
    if (restored.key === undefined) delete process.env.TYPESAFE_API_KEY;
    else process.env.TYPESAFE_API_KEY = restored.key;
    if (restored.base === undefined) delete process.env.TYPESAFE_BASE_URL;
    else process.env.TYPESAFE_BASE_URL = restored.base;
    if (restored.provider === undefined)
      delete process.env.VELVARR_JUDGMENT_PROVIDER;
    else process.env.VELVARR_JUDGMENT_PROVIDER = restored.provider;
    if (restored.ollamaBase === undefined) delete process.env.OLLAMA_BASE_URL;
    else process.env.OLLAMA_BASE_URL = restored.ollamaBase;
    await call("PATCH", "/api/admin/integrations", {
      cookie: owner,
      body: { typesafeApiKey: "", judgmentProvider: "" },
    });
    listener.close();
  }
});

test("catalog search with a rejected tpdb key is 502 upstream_auth, not a 401 sign-out", async () => {
  // The client signs out on any 401 (shared.tsx api()), so an expired
  // provider key reaching the wire as 401 signs every user out of catalog
  // search. errorResponse maps upstream 401s to 502; only the session codes
  // unauthenticated/session_revoked keep 401.
  const stored = await call("PATCH", "/api/admin/integrations", {
    cookie: owner,
    body: { tpdbApiToken: "wrong-stored-token" },
  });
  assert.equal(stored.status, 200);
  resetMetaCache();
  const search = await call(
    "GET",
    "/api/catalog/search?provider=tpdb&kind=movie&q=Fixture",
    { cookie: member },
  );
  assert.equal(search.status, 502);
  const body = await errorShape(search, 502);
  assert.equal(body.code, "upstream_auth");

  // Restore the environment-configured baseline for the later suites.
  const cleared = await call("PATCH", "/api/admin/integrations", {
    cookie: owner,
    body: { tpdbApiToken: "" },
  });
  assert.equal(cleared.status, 200);
});

test("catalog detail: validation before upstream, absence vs outage, own request only", async () => {
  const anon = await call("GET", `/api/catalog/tpdb/movie/${TPDB_MOVIE}`);
  assert.equal(anon.status, 401);

  // Invalid provider/kind/UUID never reaches the provider.
  const callsBefore = tpdbFx.calls;
  await errorShape(
    await call("GET", "/api/catalog/tpdb/movie/not-a-uuid", { cookie: member }),
  );
  await errorShape(
    await call("GET", `/api/catalog/junk/movie/${TPDB_MOVIE}`, {
      cookie: member,
    }),
  );
  await errorShape(
    await call("GET", `/api/catalog/stashdb/movie/${TPDB_MOVIE}`, {
      cookie: member,
    }),
  );
  assert.equal(tpdbFx.calls, callsBefore);

  const detail = await call("GET", `/api/catalog/tpdb/movie/${TPDB_MOVIE}`, {
    cookie: member,
  });
  assert.equal(detail.status, 200);
  const body = (await detail.json()) as {
    detail: { reference: { id: string }; title: string };
    link: { unlinkedReason?: string };
    catalogRecord: { id: string; reference: { id: string } };
    myRequest: { decision: string } | null;
    acquisition: { state: string } | null;
  };
  assert.equal(body.detail.reference.id, TPDB_MOVIE);
  assert.equal(body.detail.title.length > 0, true);
  // Media is never linked across providers; the reason is explicit.
  assert.equal(typeof body.link.unlinkedReason, "string");
  assert.ok(body.catalogRecord.id);
  assert.equal(body.catalogRecord.reference.id, TPDB_MOVIE);
  assert.equal(body.myRequest, null);
  assert.equal(body.acquisition, null);

  // The library panel's detail fetch must use this bare reference route: a
  // /detail-suffixed variant matches no route and 404s as not_found, which
  // the UI renders as "not in the provider catalog" — a fake absence for
  // every library item (card 9497b69b).
  const staleSuffix = await call(
    "GET",
    `/api/catalog/tpdb/movie/${TPDB_MOVIE}/detail`,
    { cookie: member },
  );
  assert.equal(staleSuffix.status, 404);
  assert.equal((await errorShape(staleSuffix, 404)).code, "not_found");

  // Authoritative absence is 404 with a distinct code; outage is an error.
  const missing = await call("GET", `/api/catalog/tpdb/movie/${TPDB_MOVIE2}`, {
    cookie: member,
  });
  assert.equal(missing.status, 404);
  assert.equal(
    ((await missing.json()) as { error: { code: string } }).error.code,
    "catalog_not_found",
  );
  // First-contact outage: stale fallback must not mask it.
  resetMetaCache();
  tpdbFx.fail = 1;
  await errorShape(
    await call("GET", `/api/catalog/tpdb/movie/${TPDB_MOVIE}`, {
      cookie: member,
    }),
    500,
  );
});

describe("tpdb movie merge", () => {
  // boot() arms the provider env so a filtered run can sign in. Same
  // discipline as the logout test: capture the environment before the first
  // boot and restore it after the block, because later tests assert StashDB
  // unconfigured from the environment.
  const providerEnvKeys = [
    "TPDB_API_TOKEN",
    "TPDB_BASE_URL",
    "STASHDB_API_KEY",
    "STASHDB_BASE_URL",
  ] as const;
  let savedProviderEnv: [string, string | undefined][] | undefined;
  const bootArmed = async (): Promise<void> => {
    savedProviderEnv ??= providerEnvKeys.map((key) => [
      key,
      process.env[key],
    ]) as [string, string | undefined][];
    await boot();
  };
  after(() => {
    for (const [key, value] of savedProviderEnv ?? []) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const mergeRef = (id: string) => ({ provider: "tpdb", kind: "movie", id });

  const postMerge = (
    cookie: string,
    mergedId: string,
    primaryId: string,
  ): Promise<Response> =>
    call("POST", `/api/catalog/tpdb/movie/${mergedId}/velvarr-merge`, {
      cookie,
      body: { primary: mergeRef(primaryId) },
    });

  const unmerge = (cookie: string, mergedId: string): Promise<Response> =>
    call("DELETE", `/api/catalog/tpdb/movie/${mergedId}/velvarr-merge`, {
      cookie,
    });

  const detailOf = async (
    cookie: string,
    id: string,
  ): Promise<{
    detail: { reference: { id: string }; mergedFromIds?: string[] };
  }> => {
    const res = await call(`GET`, `/api/catalog/tpdb/movie/${id}`, { cookie });
    assert.equal(res.status, 200, await res.clone().text());
    return (await res.json()) as {
      detail: { reference: { id: string }; mergedFromIds?: string[] };
    };
  };

  type MergeAccount = {
    id: string;
    enabled: boolean;
    role: string;
    libraryIds: string[];
    autoApprove: boolean;
    proseSearch: boolean;
    mergeDuplicates: boolean;
  };

  const accountOf = async (
    adminCookie: string,
    id: string,
  ): Promise<MergeAccount> => {
    const listed = await call("GET", "/api/admin/users", {
      cookie: adminCookie,
    });
    assert.equal(listed.status, 200, await listed.clone().text());
    const { accounts } = (await listed.json()) as { accounts: MergeAccount[] };
    const account = accounts.find((a) => a.id === id);
    assert.ok(account, `account ${id} is listed`);
    return account;
  };

  /** Sets the nogrants account's merge grant, keeping its other fields. A
   * real change revokes that account's sessions, so the shared cookie is
   * renewed here — every later shared-nogrants call site stays valid. */
  const setMergeGrant = async (
    adminCookie: string,
    value: boolean,
  ): Promise<string> => {
    const current = await accountOf(adminCookie, NOGRANT_ID);
    const res = await call("PATCH", `/api/admin/users/${NOGRANT_ID}`, {
      cookie: adminCookie,
      body: {
        enabled: current.enabled,
        role: current.role,
        libraryIds: current.libraryIds,
        autoApprove: current.autoApprove,
        proseSearch: current.proseSearch,
        mergeDuplicates: value,
      },
    });
    assert.equal(res.status, 200, await res.clone().text());
    const { account } = (await res.json()) as { account: MergeAccount };
    assert.equal(account.mergeDuplicates, value, "the PATCH echoes the grant");
    nogrants = await loginAs("nogrants");
    return nogrants;
  };

  test("POST merge links two tpdb movies and answers exactly the pair", async () => {
    await bootArmed();
    const admin = await loginAs("owner");
    const created = await postMerge(admin, TPDB_MERGE_A, TPDB_MERGE_B);
    assert.equal(created.status, 201, await created.clone().text());
    assert.deepEqual(await created.json(), {
      mergedId: TPDB_MERGE_A,
      primaryId: TPDB_MERGE_B,
    });
    assert.equal((await unmerge(admin, TPDB_MERGE_A)).status, 200);
  });

  test(
    "a merged-away id resolves to the primary's detail, and the primary's " +
      "detail names it in mergedFromIds",
    async () => {
      await bootArmed();
      const admin = await loginAs("owner");
      assert.equal(
        (await postMerge(admin, TPDB_MERGE_A, TPDB_MERGE_B)).status,
        201,
      );
      try {
        const away = await detailOf(admin, TPDB_MERGE_A);
        assert.equal(away.detail.reference.id, TPDB_MERGE_B);
        assert.deepEqual(away.detail.mergedFromIds, [TPDB_MERGE_A]);

        const primary = await detailOf(admin, TPDB_MERGE_B);
        assert.equal(primary.detail.reference.id, TPDB_MERGE_B);
        assert.deepEqual(primary.detail.mergedFromIds, [TPDB_MERGE_A]);
      } finally {
        await unmerge(admin, TPDB_MERGE_A);
      }
    },
  );

  test("DELETE merge removes the link and the merged-away id resolves itself again", async () => {
    await bootArmed();
    const admin = await loginAs("owner");
    assert.equal(
      (await postMerge(admin, TPDB_MERGE_A, TPDB_MERGE_B)).status,
      201,
    );
    const removed = await unmerge(admin, TPDB_MERGE_A);
    assert.equal(removed.status, 200);
    assert.deepEqual(await removed.json(), { removed: true });

    const body = await detailOf(admin, TPDB_MERGE_A);
    assert.equal(body.detail.reference.id, TPDB_MERGE_A);
    assert.equal(body.detail.mergedFromIds, undefined);
  });

  test("the merge grant gates the routes: forbidden without it, allowed with it, admins need no grant", async () => {
    await bootArmed();
    const admin = await loginAs("owner");
    try {
      const denied = await setMergeGrant(admin, false);
      const refused = await postMerge(denied, TPDB_MERGE_A, TPDB_MERGE_B);
      assert.equal(refused.status, 403);
      assert.equal((await errorShape(refused, 403)).code, "forbidden");

      const granted = await setMergeGrant(admin, true);
      const allowed = await postMerge(granted, TPDB_MERGE_A, TPDB_MERGE_B);
      assert.equal(allowed.status, 201, await allowed.clone().text());
      assert.equal((await unmerge(granted, TPDB_MERGE_A)).status, 200);

      // The grant is off again at this point: the admin role merges alone.
      const byRole = await postMerge(admin, TPDB_MERGE_A, TPDB_MERGE_B);
      assert.equal(byRole.status, 201, await byRole.clone().text());
      assert.equal((await unmerge(admin, TPDB_MERGE_A)).status, 200);
    } finally {
      await setMergeGrant(admin, false);
    }
  });

  test("merging a movie into itself is refused with self_merge and stores nothing", async () => {
    await bootArmed();
    const admin = await loginAs("owner");
    const res = await postMerge(admin, TPDB_MERGE_A, TPDB_MERGE_A);
    assert.equal(res.status, 400);
    assert.equal((await errorShape(res, 400)).code, "self_merge");
    const body = await detailOf(admin, TPDB_MERGE_A);
    assert.equal(body.detail.reference.id, TPDB_MERGE_A);
    assert.equal(body.detail.mergedFromIds, undefined);
  });

  test("a second POST of an already merged pair is refused with already_merged", async () => {
    await bootArmed();
    const admin = await loginAs("owner");
    assert.equal(
      (await postMerge(admin, TPDB_MERGE_A, TPDB_MERGE_B)).status,
      201,
    );
    try {
      const again = await postMerge(admin, TPDB_MERGE_A, TPDB_MERGE_B);
      assert.equal(again.status, 400);
      assert.equal((await errorShape(again, 400)).code, "already_merged");
    } finally {
      await unmerge(admin, TPDB_MERGE_A);
    }
  });

  test("choosing a merged-away record as the primary is refused with primary_merged", async () => {
    await bootArmed();
    const admin = await loginAs("owner");
    assert.equal(
      (await postMerge(admin, TPDB_MERGE_A, TPDB_MERGE_B)).status,
      201,
    );
    try {
      const res = await postMerge(admin, TPDB_MERGE_C, TPDB_MERGE_A);
      assert.equal(res.status, 400);
      assert.equal((await errorShape(res, 400)).code, "primary_merged");
    } finally {
      await unmerge(admin, TPDB_MERGE_A);
    }
  });

  test("a merge primary that is not a tpdb movie is refused: malformed refs are invalid_field, well-formed non-movies are invalid_reference", async () => {
    await bootArmed();
    const admin = await loginAs("owner");
    // StashDB hosts no movies: the body ref parser refuses the shape before
    // the merge rule can name it, so this is the parser's invalid_field.
    const otherProvider = await call(
      "POST",
      `/api/catalog/tpdb/movie/${TPDB_MERGE_A}/velvarr-merge`,
      {
        cookie: admin,
        body: {
          primary: { provider: "stashdb", kind: "movie", id: STASH_SCENE },
        },
      },
    );
    assert.equal(otherProvider.status, 400);
    assert.equal((await errorShape(otherProvider, 400)).code, "invalid_field");
    // A well-formed media ref that is not a tpdb movie names the merge rule.
    const otherKind = await call(
      "POST",
      `/api/catalog/tpdb/movie/${TPDB_MERGE_A}/velvarr-merge`,
      {
        cookie: admin,
        body: { primary: { provider: "tpdb", kind: "scene", id: TPDB_MOVIE2 } },
      },
    );
    assert.equal(otherKind.status, 400);
    assert.equal((await errorShape(otherKind, 400)).code, "invalid_reference");
    // Neither refusal stored a link.
    const body = await detailOf(admin, TPDB_MERGE_A);
    assert.equal(body.detail.reference.id, TPDB_MERGE_A);
    assert.equal(body.detail.mergedFromIds, undefined);
  });

  test("the requests list resolves a merged-away media reference at read time and undo restores the stored id", async () => {
    await bootArmed();
    const admin = await loginAs("owner");
    const requester = await loginAs("member");
    const created = await call("POST", "/api/requests", {
      cookie: requester,
      body: { media: mergeRef(TPDB_MERGE_A) },
    });
    assert.equal(created.status, 201, await created.clone().text());
    const createdBody = (await created.json()) as { request: { id: string } };
    const requestId = createdBody.request.id;
    let merged = false;
    try {
      assert.equal(
        (await postMerge(admin, TPDB_MERGE_A, TPDB_MERGE_B)).status,
        201,
      );
      merged = true;
      const listRow = async (): Promise<{
        media: { provider: string; kind: string; id: string };
        decision: string;
      }> => {
        const page = await call("GET", "/api/requests", { cookie: requester });
        assert.equal(page.status, 200);
        const { requests } = (await page.json()) as {
          requests: {
            id: string;
            media: { provider: string; kind: string; id: string };
            decision: string;
          }[];
        };
        const row = requests.find((r) => r.id === requestId);
        assert.ok(row, "the request row is listed");
        return row;
      };
      // The stored id resolves to the primary while the link exists.
      const row = await listRow();
      assert.deepEqual(row.media, {
        provider: "tpdb",
        kind: "movie",
        id: TPDB_MERGE_B,
      });
      assert.equal(row.decision, "pending");

      assert.equal((await unmerge(admin, TPDB_MERGE_A)).status, 200);
      merged = false;
      // The stored row never changed: undo reads the original id again.
      const restored = await listRow();
      assert.deepEqual(restored.media, {
        provider: "tpdb",
        kind: "movie",
        id: TPDB_MERGE_A,
      });
    } finally {
      if (merged) await unmerge(admin, TPDB_MERGE_A);
      // Later tests pin member's request rows to exact sets, and a decided
      // row still lists, so the filed row leaves no trace: the same direct
      // cleanup the request-badge test performs on its seeded rows.
      if (requestId) dropRequests([requestId]);
    }
  });

  test("a library item's catalog reference resolves through the merge and undo restores it", async () => {
    await bootArmed();
    const admin = await loginAs("owner");
    // Whisparr + path mappings feed the library catalog enrichment.
    const saveWhisparr = await call("PATCH", "/api/admin/integrations", {
      cookie: admin,
      body: {
        jellyfinUrl,
        jellyfinExternalUrl: jellyfinUrl,
        whisparrUrl,
        whisparrApiKey: whisparrKey,
        pathMappings: [
          { whisparrPrefix: "/data/whisparr", jellyfinPrefix: "/media" },
        ],
      },
    });
    assert.equal(saveWhisparr.status, 200, await saveWhisparr.clone().text());
    const originalEntry = whisparrMovies[0]!;
    let merged = false;
    try {
      // The item's Whisparr identity is the merged-away record. Forget the
      // shared 30 s movie-list cache: earlier tests leave future-stamped
      // snapshots in it (their clock mocks run ahead of real time), and a
      // hit here would answer from a list that predates this swap.
      whisparrMovies[0] = {
        ...originalEntry,
        tpdbId: TPDB_MERGE_A,
        foreignId: `tpdbId:${TPDB_MERGE_A}`,
      };
      resetMovieListCache();
      assert.equal(
        (await postMerge(admin, TPDB_MERGE_A, TPDB_MERGE_B)).status,
        201,
      );
      merged = true;
      const resolved = await call("GET", `/api/library/${ITEM_MOVIE}`, {
        cookie: admin,
      });
      assert.equal(resolved.status, 200, await resolved.clone().text());
      const resolvedBody = (await resolved.json()) as {
        catalog?: { provider: string; kind: string; id: string };
      };
      assert.deepEqual(resolvedBody.catalog, {
        provider: "tpdb",
        kind: "movie",
        id: TPDB_MERGE_B,
      });

      assert.equal((await unmerge(admin, TPDB_MERGE_A)).status, 200);
      merged = false;
      // Read the restored fixture, not this test's earlier cached list.
      resetMovieListCache();
      const restored = await call("GET", `/api/library/${ITEM_MOVIE}`, {
        cookie: admin,
      });
      assert.equal(restored.status, 200);
      const restoredBody = (await restored.json()) as {
        catalog?: { provider: string; kind: string; id: string };
      };
      assert.deepEqual(restoredBody.catalog, {
        provider: "tpdb",
        kind: "movie",
        id: TPDB_MERGE_A,
      });
    } finally {
      // Leave the fixture row, the merge state and the shared collection
      // cache exactly as later tests expect them: the cache forgets this
      // test's lists, then one read re-resolves the original identity.
      whisparrMovies[0] = originalEntry;
      if (merged) await unmerge(admin, TPDB_MERGE_A);
      resetMovieListCache();
      await call("GET", `/api/library/${ITEM_MOVIE}`, { cookie: admin });
      await call("PATCH", "/api/admin/integrations", {
        cookie: admin,
        body: {
          jellyfinUrl,
          jellyfinExternalUrl: jellyfinUrl,
          whisparrUrl: "",
        },
      });
    }
  });

  test("a merged-away movie drops from the tpdb listing while the primary stays", async () => {
    await bootArmed();
    const admin = await loginAs("owner");
    const viewer = await loginAs("member");
    clearDiscoverCache();
    resetMetaCache();
    extraTpdbMovies = [tpdbMovieRow(TPDB_MERGE_A), tpdbMovieRow(TPDB_MERGE_B)];
    let merged = false;
    try {
      assert.equal(
        (await postMerge(admin, TPDB_MERGE_A, TPDB_MERGE_B)).status,
        201,
      );
      merged = true;
      clearDiscoverCache();
      resetMetaCache();
      const res = await call(
        "GET",
        "/api/catalog/search?provider=tpdb&kind=movie",
        { cookie: viewer },
      );
      assert.equal(res.status, 200, await res.clone().text());
      const page = (await res.json()) as {
        items: { reference: { id: string } }[];
      };
      const ids = page.items.map((item) => item.reference.id);
      assert.ok(
        !ids.includes(TPDB_MERGE_A),
        "the merged-away id must not be listed",
      );
      assert.ok(ids.includes(TPDB_MERGE_B), "the primary must stay listed");
    } finally {
      extraTpdbMovies = [];
      if (merged) await unmerge(admin, TPDB_MERGE_A);
      clearDiscoverCache();
      resetMetaCache();
    }
  });

  test("a duplicates match that is merged away carries mergedInto and stays listed", async (t) => {
    await bootArmed();
    const admin = await loginAs("owner");
    // The poster-distance evidence downloads the candidate's artwork; the
    // same fixture redirect the duplicates suite uses.
    const realFetch = globalThis.fetch;
    t.mock.method(
      globalThis,
      "fetch",
      (input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        return realFetch(
          url === "https://cdn.theporndb.net/duplicate-poster.png"
            ? `${tpdbUrl}/duplicate-poster.png`
            : input,
          init,
        );
      },
    );
    artworkSources.set(
      "/duplicate-poster.png",
      await sharp({
        create: { width: 32, height: 48, channels: 3, background: "#506070" },
      })
        .png()
        .toBuffer(),
    );
    // The check's own snapshot: the primary is the source, the merged-away
    // record its candidate — same title, cast, tags, duration, poster.
    duplicateFixture = {
      source: duplicateMovieRow(TPDB_MERGE_B),
      candidates: [duplicateMovieRow(TPDB_MERGE_A)],
      failMetadata: false,
      hashReads: 0,
    };
    let merged = false;
    try {
      assert.equal(
        (await postMerge(admin, TPDB_MERGE_A, TPDB_MERGE_B)).status,
        201,
      );
      merged = true;
      resetMetaCache();
      const res = await call(
        "GET",
        `/api/catalog/tpdb/movie/${TPDB_MERGE_B}/duplicates`,
        { cookie: admin },
      );
      const result = (await res.json()) as DuplicateMoviesResponse;
      // The merge filter stays out of the check's candidate path: the
      // merged-away record still shows as a match, naming its primary so
      // the notice can offer Unmerge.
      const match = result.matches.find((m) => m.reference.id === TPDB_MERGE_A);
      assert.ok(match, "the merged-away candidate stays listed");
      assert.equal(match.mergedInto, TPDB_MERGE_B);
      assert.equal(match.tpdbMerge, undefined, "no submission, no field");
      // A confirmed TPDB submission for the pair, stored from the other
      // record's page (A merges into B), reaches this page's match too.
      const me = (await (
        await call("GET", "/api/me", { cookie: admin })
      ).json()) as {
        account: { id: string };
      };
      recordTpdbMergeSubmission(
        TPDB_MERGE_A,
        TPDB_MERGE_B,
        me.account.id,
        null,
      );
      resetMetaCache();
      const again = (await (
        await call(
          "GET",
          `/api/catalog/tpdb/movie/${TPDB_MERGE_B}/duplicates`,
          {
            cookie: admin,
          },
        )
      ).json()) as DuplicateMoviesResponse;
      const submitted = again.matches.find(
        (m) => m.reference.id === TPDB_MERGE_A,
      )?.tpdbMerge;
      assert.equal(submitted?.sourceId, TPDB_MERGE_A.toLowerCase());
      assert.equal(submitted?.message, null);
      assert.equal(typeof submitted?.submittedAt, "number");
      assert.equal(submitted?.state, "confirmed");
    } finally {
      // The poster download above hit the tpdb fixture's image branch and
      // left its auth probe set; the artwork test below pins "unset".
      tpdbFx.imageAuth = "unset";
      duplicateFixture = undefined;
      resetMetaCache();
      if (merged) await unmerge(admin, TPDB_MERGE_A);
    }
  });

  test("DELETE merge of an id with no link is 404 not_found", async () => {
    await bootArmed();
    const admin = await loginAs("owner");
    const res = await unmerge(admin, TPDB_MERGE_C);
    assert.equal(res.status, 404);
    assert.equal((await errorShape(res, 404)).code, "not_found");
  });

  test("a merge whose target carries dependent links is refused with dependent_merge until they are unmerged", async () => {
    await bootArmed();
    const admin = await loginAs("owner");
    let chained = false;
    try {
      assert.equal(
        (await postMerge(admin, TPDB_MERGE_A, TPDB_MERGE_B)).status,
        201,
      );
      chained = true;
      // A→B exists, so B→C would leave B pointing at a merged-away record:
      // the store refuses the chain instead of silently re-pointing A.
      const refused = await postMerge(admin, TPDB_MERGE_B, TPDB_MERGE_C);
      assert.equal(refused.status, 400);
      assert.equal((await errorShape(refused, 400)).code, "dependent_merge");

      // Undo the dependent link; the same POST then succeeds.
      assert.equal((await unmerge(admin, TPDB_MERGE_A)).status, 200);
      chained = false;
      const freed = await postMerge(admin, TPDB_MERGE_B, TPDB_MERGE_C);
      assert.equal(freed.status, 201, await freed.clone().text());
    } finally {
      if (chained) await unmerge(admin, TPDB_MERGE_A);
      await unmerge(admin, TPDB_MERGE_B);
    }
  });

  test("a merged-away movie's pending request answers the primary's detail and blocks a duplicate filing", async () => {
    await bootArmed();
    const admin = await loginAs("owner");
    const requester = await loginAs("member");
    const created = await call("POST", "/api/requests", {
      cookie: requester,
      body: { media: mergeRef(TPDB_MERGE_A) },
    });
    assert.equal(created.status, 201, await created.clone().text());
    const createdBody = (await created.json()) as { request: { id: string } };
    const requestId = createdBody.request.id;
    let merged = false;
    try {
      assert.equal(
        (await postMerge(admin, TPDB_MERGE_A, TPDB_MERGE_B)).status,
        201,
      );
      merged = true;
      // The group's active intent rides the primary's detail page.
      const detail = await call(
        "GET",
        `/api/catalog/tpdb/movie/${TPDB_MERGE_B}`,
        { cookie: requester },
      );
      assert.equal(detail.status, 200, await detail.clone().text());
      const detailBody = (await detail.json()) as {
        myRequest: { decision: string } | null;
      };
      assert.equal(detailBody.myRequest?.decision, "pending");
      // The same group intent refuses a second filing, from the primary.
      const duplicate = await call("POST", "/api/requests", {
        cookie: requester,
        body: { media: mergeRef(TPDB_MERGE_B) },
      });
      assert.equal(duplicate.status, 409);
      assert.equal((await errorShape(duplicate, 409)).code, "request_exists");

      assert.equal((await unmerge(admin, TPDB_MERGE_A)).status, 200);
      merged = false;
      // The stored row never changed: undo reads the original id again.
      const listed = await call("GET", "/api/requests", { cookie: requester });
      assert.equal(listed.status, 200);
      const rows = (await listed.json()) as {
        requests: { id: string; media: { id: string } }[];
      };
      const row = rows.requests.find((r) => r.id === requestId);
      assert.ok(row, "the request row is listed");
      assert.equal(row.media.id, TPDB_MERGE_A);
    } finally {
      // Later tests pin member's request rows to exact sets: the same
      // direct cleanup the merge requests test performs.
      if (merged) await unmerge(admin, TPDB_MERGE_A);
      if (requestId) dropRequests([requestId]);
    }
  });

  test("an acquisition filed under the merged-away movie answers the primary's detail and availability", async () => {
    await bootArmed();
    const admin = await loginAs("owner");
    const requester = await loginAs("member");
    // Whisparr + path mappings feed the acquisition's instance identity and
    // the availability verdict; earlier merge tests leave it disconnected.
    const saveWhisparr = await call("PATCH", "/api/admin/integrations", {
      cookie: admin,
      body: {
        jellyfinUrl,
        jellyfinExternalUrl: jellyfinUrl,
        whisparrUrl,
        whisparrApiKey: whisparrKey,
        pathMappings: [
          { whisparrPrefix: "/data/whisparr", jellyfinPrefix: "/media" },
        ],
      },
    });
    assert.equal(saveWhisparr.status, 200, await saveWhisparr.clone().text());
    const created = await call("POST", "/api/requests", {
      cookie: requester,
      body: { media: mergeRef(TPDB_MERGE_A) },
    });
    assert.equal(created.status, 201, await created.clone().text());
    const createdBody = (await created.json()) as { request: { id: string } };
    const requestId = createdBody.request.id;
    const approved = await call("PATCH", `/api/requests/${requestId}`, {
      cookie: admin,
      body: { decision: "approved" },
    });
    assert.equal(approved.status, 200, await approved.clone().text());
    // Whisparr facts on the acquisition: the same seed the verdicts test
    // uses, so the file-backed verdict reads real observed state.
    const acquired = getAcquisitionByReference({
      provider: "tpdb",
      kind: "movie",
      id: TPDB_MERGE_A,
    });
    assert.ok(acquired, "the approved request filed an acquisition");
    recordAcquisitionObservation(acquired.id, {
      state: "monitoring",
      item: {
        whisparrId: 77,
        path: `/media/${ITEM_MOVIE}.mkv`,
        title: "Alpha Movie",
      },
    });
    let merged = false;
    try {
      assert.equal(
        (await postMerge(admin, TPDB_MERGE_A, TPDB_MERGE_B)).status,
        201,
      );
      merged = true;
      resetSweepCache();
      // Detail: the group's acquisition answers the primary's page.
      const detail = await call(
        "GET",
        `/api/catalog/tpdb/movie/${TPDB_MERGE_B}`,
        { cookie: requester },
      );
      assert.equal(detail.status, 200, await detail.clone().text());
      const detailBody = (await detail.json()) as {
        acquisition: { state: string } | null;
      };
      assert.equal(detailBody.acquisition?.state, "monitoring");
      // Availability: the primary reports the file-backed outcome the
      // merged-away record carries.
      const available = await call(
        "GET",
        `/api/availability/tpdb/movie/${TPDB_MERGE_B}`,
        { cookie: requester },
      );
      assert.equal(available.status, 200, await available.clone().text());
      const availableBody = (await available.json()) as {
        outcome: string;
        item?: { id: string };
      };
      assert.equal(availableBody.outcome, "available");
      assert.equal(availableBody.item?.id, ITEM_MOVIE);
      // Authorization stays per user: no granted libraries, no verdict.
      fx.grants.set(NOGRANT_ID, []);
      const denied = await call(
        "GET",
        `/api/availability/tpdb/movie/${TPDB_MERGE_B}`,
        { cookie: await loginAs("nogrants") },
      );
      assert.equal(
        ((await denied.json()) as { outcome: string }).outcome,
        "denied",
      );
    } finally {
      // Leave the integration state and the shared caches exactly as later
      // tests expect them: the same disconnect the library merge test
      // performs (the requests lifecycle test re-adds Whisparr itself).
      if (merged) await unmerge(admin, TPDB_MERGE_A);
      if (requestId) dropRequests([requestId]);
      await call("PATCH", "/api/admin/integrations", {
        cookie: admin,
        body: {
          jellyfinUrl,
          jellyfinExternalUrl: jellyfinUrl,
          whisparrUrl: "",
        },
      });
    }
  });

  test("approving a request on a merged-in record attaches to the group's shared acquisition: one row, one Whisparr add", async () => {
    // The acquisition worker never runs on a timer in tests: this test
    // drives one pass by hand, so a duplicate row would mean a real second
    // add against the fixture.
    await bootArmed();
    const admin = await loginAs("owner");
    const requester = await loginAs("member");
    const requester2 = await loginAs("member2");
    // Whisparr with delivery, like the merged-acquisition test: approvals
    // file dispatchable acquisitions. Leftover rows under the merge ids
    // would join this test's group, so drop them first.
    const saveWhisparr = await call("PATCH", "/api/admin/integrations", {
      cookie: admin,
      body: {
        jellyfinUrl,
        jellyfinExternalUrl: jellyfinUrl,
        whisparrUrl,
        whisparrApiKey: whisparrKey,
        delivery: {
          enabled: true,
          rootFolderPath: "/movies",
          qualityProfileId: 1,
          searchOnAdd: true,
        },
        pathMappings: [
          { whisparrPrefix: "/data/whisparr", jellyfinPrefix: "/media" },
        ],
      },
    });
    assert.equal(saveWhisparr.status, 200, await saveWhisparr.clone().text());
    const db = new DatabaseSync(join(apiDataDir, "velvarr.sqlite"));
    try {
      db.prepare(
        "DELETE FROM acquisitions WHERE provider = ? AND kind = ? AND external_id IN (?, ?)",
      ).run("tpdb", "movie", TPDB_MERGE_A, TPDB_MERGE_B);
    } finally {
      db.close();
    }
    const requestAndApprove = async (
      cookie: string,
      id: string,
    ): Promise<string> => {
      const created = await call("POST", "/api/requests", {
        cookie,
        body: { media: mergeRef(id) },
      });
      assert.equal(created.status, 201, await created.clone().text());
      const createdBody = (await created.json()) as {
        request: { id: string };
      };
      const requestId = createdBody.request.id;
      const approved = await call("PATCH", `/api/requests/${requestId}`, {
        cookie: admin,
        body: { decision: "approved" },
      });
      assert.equal(approved.status, 200, await approved.clone().text());
      return requestId;
    };
    // Row-level truth via direct SQL: listAcquisitionStates() expands each
    // row's keys through its primary (main's identityLookupKeys), so map
    // keys no longer count rows.
    const groupRows = (ids: string[]): string[] => {
      const db = new DatabaseSync(join(apiDataDir, "velvarr.sqlite"));
      try {
        return (
          db
            .prepare(
              "SELECT external_id FROM acquisitions WHERE provider = ? AND kind = ? AND external_id IN (SELECT value FROM json_each(?)) ORDER BY external_id",
            )
            .all("tpdb", "movie", JSON.stringify(ids)) as {
            external_id: string;
          }[]
        ).map((row) => row.external_id);
      } finally {
        db.close();
      }
    };

    const request1 = await requestAndApprove(requester, TPDB_MERGE_A);
    const acquiredA = getAcquisitionByReference({
      provider: "tpdb",
      kind: "movie",
      id: TPDB_MERGE_A,
    });
    assert.ok(acquiredA, "the first approval filed an acquisition");
    assert.equal(acquiredA.state, "unsent");

    let merged = false;
    let request2 = "";
    try {
      assert.equal(
        (await postMerge(admin, TPDB_MERGE_A, TPDB_MERGE_B)).status,
        201,
      );
      merged = true;

      // A different account: createRequest's group walk is per account, so
      // the primary may be requested while user 1's approved request stays
      // active on the merged-away id.
      request2 = await requestAndApprove(requester2, TPDB_MERGE_B);

      // The group shares one acquisition row: the second approval attached
      // to the row filed under A instead of filing the B identity anew.
      assert.deepEqual(groupRows([TPDB_MERGE_A, TPDB_MERGE_B]), [TPDB_MERGE_A]);
      const acquiredB = getAcquisitionByReference({
        provider: "tpdb",
        kind: "movie",
        id: TPDB_MERGE_B,
      });
      assert.ok(acquiredB, "the primary resolves the group's acquisition");
      assert.equal(acquiredB.id, acquiredA.id, "one row serves both records");
      assert.equal(acquiredB.state, "unsent");

      // Cancelling user 1's request keeps the shared acquisition: user 2's
      // approved request is still an active intent for the group.
      const cancelled = await call("PATCH", `/api/requests/${request1}`, {
        cookie: requester,
        body: { decision: "cancelled" },
      });
      assert.equal(cancelled.status, 200, await cancelled.clone().text());
      const survivor = getAcquisitionByReference({
        provider: "tpdb",
        kind: "movie",
        id: TPDB_MERGE_A,
      });
      assert.ok(survivor, "user 2's active intent keeps the acquisition");
      assert.equal(survivor.id, acquiredA.id);
      // Withdrawal never re-points rows (a sibling acquisition can already
      // hold the target identity key): the row stays where it was filed,
      // and the unmerge repair moves ownership instead.
      assert.deepEqual(groupRows([TPDB_MERGE_A, TPDB_MERGE_B]), [TPDB_MERGE_A]);

      // One worker pass: exactly one add for the whole group.
      const pass = await runDueWork();
      assert.equal(pass.delivered, 1);
      assert.equal(whisparrAddedMovies.length, 1);
      assert.equal(
        whisparrAddedMovies[0]?.tpdbId,
        TPDB_MERGE_A,
        "the group's surviving row is the add",
      );
      const observed = getAcquisitionByReference({
        provider: "tpdb",
        kind: "movie",
        id: TPDB_MERGE_B,
      });
      assert.ok(observed);
      assert.equal(observed.id, acquiredA.id);
      assert.equal(observed.state, "monitoring");
    } finally {
      whisparrAddedMovies.length = 0;
      if (merged) await unmerge(admin, TPDB_MERGE_A);
      dropRequests(request2 === "" ? [request1] : [request1, request2]);
      // Leave the integration state exactly as later tests expect it: the
      // same disconnect the sibling merge tests perform.
      await call("PATCH", "/api/admin/integrations", {
        cookie: admin,
        body: {
          jellyfinUrl,
          jellyfinExternalUrl: jellyfinUrl,
          whisparrUrl: "",
        },
      });
    }
  });

  test("a rejected add does not suppress the sibling's viable work across a merge", async () => {
    await bootArmed();
    const admin = await loginAs("owner");
    const requester = await loginAs("member");
    const requester2 = await loginAs("member2");
    const saveWhisparr = await call("PATCH", "/api/admin/integrations", {
      cookie: admin,
      body: {
        jellyfinUrl,
        jellyfinExternalUrl: jellyfinUrl,
        whisparrUrl,
        whisparrApiKey: whisparrKey,
        delivery: {
          enabled: true,
          rootFolderPath: "/movies",
          qualityProfileId: 1,
          searchOnAdd: true,
        },
        pathMappings: [
          { whisparrPrefix: "/data/whisparr", jellyfinPrefix: "/media" },
        ],
      },
    });
    assert.equal(saveWhisparr.status, 200, await saveWhisparr.clone().text());
    const db = new DatabaseSync(join(apiDataDir, "velvarr.sqlite"));
    try {
      db.prepare(
        "DELETE FROM acquisitions WHERE provider = ? AND kind = ? AND external_id IN (?, ?)",
      ).run("tpdb", "movie", TPDB_MERGE_A, TPDB_MERGE_B);
    } finally {
      db.close();
    }
    const requestAndApprove = async (
      cookie: string,
      id: string,
    ): Promise<string> => {
      const created = await call("POST", "/api/requests", {
        cookie,
        body: { media: mergeRef(id) },
      });
      assert.equal(created.status, 201, await created.clone().text());
      const createdBody = (await created.json()) as {
        request: { id: string };
      };
      const requestId = createdBody.request.id;
      const approved = await call("PATCH", `/api/requests/${requestId}`, {
        cookie: admin,
        body: { decision: "approved" },
      });
      assert.equal(approved.status, 200, await approved.clone().text());
      return requestId;
    };
    const groupRows = (ids: string[]): string[] => {
      const db = new DatabaseSync(join(apiDataDir, "velvarr.sqlite"));
      try {
        return (
          db
            .prepare(
              "SELECT external_id FROM acquisitions WHERE provider = ? AND kind = ? AND external_id IN (SELECT value FROM json_each(?)) ORDER BY external_id",
            )
            .all("tpdb", "movie", JSON.stringify(ids)) as {
            external_id: string;
          }[]
        ).map((row) => row.external_id);
      } finally {
        db.close();
      }
    };

    const request1 = await requestAndApprove(requester, TPDB_MERGE_A);
    const request2 = await requestAndApprove(requester2, TPDB_MERGE_B);
    let merged = false;
    try {
      // Only B is due: A's fresh work keeps its schedule while B's add runs
      // and Whisparr rejects it with a proven 400.
      const acquiredA = getAcquisitionByReference({
        provider: "tpdb",
        kind: "movie",
        id: TPDB_MERGE_A,
      });
      assert.ok(acquiredA);
      const db = new DatabaseSync(join(apiDataDir, "velvarr.sqlite"));
      try {
        db.prepare("UPDATE acquisitions SET due_at = ? WHERE id = ?").run(
          Date.now() + 60_000,
          acquiredA.id,
        );
      } finally {
        db.close();
      }
      whisparrRejectAddId = TPDB_MERGE_B;
      const pass = await runDueWork();
      assert.equal(pass.delivered, 0);
      assert.equal(pass.failed, 1);
      const rejected = getAcquisitionByReference({
        provider: "tpdb",
        kind: "movie",
        id: TPDB_MERGE_B,
      });
      assert.ok(rejected);
      assert.equal(rejected.state, "failed");

      // Merging A into B must not let the failed row win over A's unsent
      // work: a failed add only observes itself to terminal and never
      // re-adds, so keeping it alone would leave the release with no
      // dispatchable work at all.
      assert.equal(
        (await postMerge(admin, TPDB_MERGE_A, TPDB_MERGE_B)).status,
        201,
      );
      merged = true;
      assert.deepEqual(groupRows([TPDB_MERGE_A, TPDB_MERGE_B]), [
        TPDB_MERGE_A,
        TPDB_MERGE_B,
      ]);
      const viable = getAcquisitionByReference({
        provider: "tpdb",
        kind: "movie",
        id: TPDB_MERGE_A,
      });
      assert.equal(viable?.state, "unsent");

      // The next pass delivers A's own add; the failed row never adds.
      whisparrRejectAddId = null;
      const secondPass = await runDueWork(Date.now() + 61_000);
      assert.equal(secondPass.delivered, 1);
      assert.equal(whisparrAddedMovies.length, 1);
      assert.equal(whisparrAddedMovies[0]?.tpdbId, TPDB_MERGE_A);
    } finally {
      whisparrRejectAddId = null;
      whisparrAddedMovies.length = 0;
      if (merged) await unmerge(admin, TPDB_MERGE_A);
      dropRequests([request1, request2]);
      await call("PATCH", "/api/admin/integrations", {
        cookie: admin,
        body: {
          jellyfinUrl,
          jellyfinExternalUrl: jellyfinUrl,
          whisparrUrl: "",
        },
      });
    }
  });

  test("merging ids that were both approved pre-merge reconciles to one dispatchable row: one add per pass", async () => {
    await bootArmed();
    const admin = await loginAs("owner");
    const requester = await loginAs("member");
    const requester2 = await loginAs("member2");
    const saveWhisparr = await call("PATCH", "/api/admin/integrations", {
      cookie: admin,
      body: {
        jellyfinUrl,
        jellyfinExternalUrl: jellyfinUrl,
        whisparrUrl,
        whisparrApiKey: whisparrKey,
        delivery: {
          enabled: true,
          rootFolderPath: "/movies",
          qualityProfileId: 1,
          searchOnAdd: true,
        },
        pathMappings: [
          { whisparrPrefix: "/data/whisparr", jellyfinPrefix: "/media" },
        ],
      },
    });
    assert.equal(saveWhisparr.status, 200, await saveWhisparr.clone().text());
    const db = new DatabaseSync(join(apiDataDir, "velvarr.sqlite"));
    try {
      db.prepare(
        "DELETE FROM acquisitions WHERE provider = ? AND kind = ? AND external_id IN (?, ?)",
      ).run("tpdb", "movie", TPDB_MERGE_A, TPDB_MERGE_B);
    } finally {
      db.close();
    }
    const requestAndApprove = async (
      cookie: string,
      id: string,
    ): Promise<string> => {
      const created = await call("POST", "/api/requests", {
        cookie,
        body: { media: mergeRef(id) },
      });
      assert.equal(created.status, 201, await created.clone().text());
      const createdBody = (await created.json()) as {
        request: { id: string };
      };
      const requestId = createdBody.request.id;
      const approved = await call("PATCH", `/api/requests/${requestId}`, {
        cookie: admin,
        body: { decision: "approved" },
      });
      assert.equal(approved.status, 200, await approved.clone().text());
      return requestId;
    };
    // Row-level truth via direct SQL: listAcquisitionStates() expands each
    // row's keys through its primary, so map keys no longer count rows.
    const groupRows = (ids: string[]): string[] => {
      const db = new DatabaseSync(join(apiDataDir, "velvarr.sqlite"));
      try {
        return (
          db
            .prepare(
              "SELECT external_id FROM acquisitions WHERE provider = ? AND kind = ? AND external_id IN (SELECT value FROM json_each(?)) ORDER BY external_id",
            )
            .all("tpdb", "movie", JSON.stringify(ids)) as {
            external_id: string;
          }[]
        ).map((row) => row.external_id);
      } finally {
        db.close();
      }
    };

    // Both ids approved before any merge link exists: each approval files
    // its own identity's row — the pre-bd62e1e shape bd62e1e fixed only for
    // approvals made after the merge.
    const request1 = await requestAndApprove(requester, TPDB_MERGE_A);
    const request2 = await requestAndApprove(requester2, TPDB_MERGE_B);
    assert.deepEqual(groupRows([TPDB_MERGE_A, TPDB_MERGE_B]), [
      TPDB_MERGE_A,
      TPDB_MERGE_B,
    ]);
    let merged = false;
    try {
      assert.equal(
        (await postMerge(admin, TPDB_MERGE_A, TPDB_MERGE_B)).status,
        201,
      );
      merged = true;
      // The merge reconciles the pre-link rows: the group keeps one
      // dispatchable row — the primary's own unsent row — and the
      // merged-away id's never-sent row is withdrawn, so one pass can
      // never add the release twice.
      assert.deepEqual(groupRows([TPDB_MERGE_A, TPDB_MERGE_B]), [TPDB_MERGE_B]);

      // One worker pass: exactly one add for the whole group.
      const pass = await runDueWork();
      assert.equal(pass.delivered, 1);
      assert.equal(whisparrAddedMovies.length, 1);
      assert.equal(whisparrAddedMovies[0]?.tpdbId, TPDB_MERGE_B);
      // The merged-away id reads the survivor through the group walk.
      const observed = getAcquisitionByReference({
        provider: "tpdb",
        kind: "movie",
        id: TPDB_MERGE_A,
      });
      assert.ok(observed, "the merged-away id resolves the group's row");
      assert.equal(observed.state, "monitoring");
    } finally {
      whisparrAddedMovies.length = 0;
      if (merged) await unmerge(admin, TPDB_MERGE_A);
      dropRequests([request1, request2]);
      // Leave the integration state exactly as later tests expect it: the
      // same disconnect the sibling merge tests perform.
      await call("PATCH", "/api/admin/integrations", {
        cookie: admin,
        body: {
          jellyfinUrl,
          jellyfinExternalUrl: jellyfinUrl,
          whisparrUrl: "",
        },
      });
    }
  });

  test("a terminal survivor never strands the split side's approval", async () => {
    await bootArmed();
    const admin = await loginAs("owner");
    const requester = await loginAs("member");
    const requester2 = await loginAs("member2");
    const saveWhisparr = await call("PATCH", "/api/admin/integrations", {
      cookie: admin,
      body: {
        jellyfinUrl,
        jellyfinExternalUrl: jellyfinUrl,
        whisparrUrl,
        whisparrApiKey: whisparrKey,
        delivery: {
          enabled: true,
          rootFolderPath: "/movies",
          qualityProfileId: 1,
          searchOnAdd: true,
        },
        pathMappings: [
          { whisparrPrefix: "/data/whisparr", jellyfinPrefix: "/media" },
        ],
      },
    });
    assert.equal(saveWhisparr.status, 200, await saveWhisparr.clone().text());
    const db = new DatabaseSync(join(apiDataDir, "velvarr.sqlite"));
    try {
      db.prepare(
        "DELETE FROM acquisitions WHERE provider = ? AND kind = ? AND external_id IN (?, ?)",
      ).run("tpdb", "movie", TPDB_MERGE_A, TPDB_MERGE_B);
    } finally {
      db.close();
    }
    const requestAndApprove = async (
      cookie: string,
      id: string,
    ): Promise<string> => {
      const created = await call("POST", "/api/requests", {
        cookie,
        body: { media: mergeRef(id) },
      });
      assert.equal(created.status, 201, await created.clone().text());
      const createdBody = (await created.json()) as {
        request: { id: string };
      };
      const requestId = createdBody.request.id;
      const approved = await call("PATCH", `/api/requests/${requestId}`, {
        cookie: admin,
        body: { decision: "approved" },
      });
      assert.equal(approved.status, 200, await approved.clone().text());
      return requestId;
    };

    const request1 = await requestAndApprove(requester, TPDB_MERGE_A);
    const request2 = await requestAndApprove(requester2, TPDB_MERGE_B);
    let merged = false;
    try {
      assert.equal(
        (await postMerge(admin, TPDB_MERGE_A, TPDB_MERGE_B)).status,
        201,
      );
      merged = true;
      // The pass delivers B; A's withdrawn approval now depends on the
      // group's survivor.
      const pass = await runDueWork();
      assert.equal(pass.delivered, 1);
      const survivor = getAcquisitionByReference({
        provider: "tpdb",
        kind: "movie",
        id: TPDB_MERGE_B,
      });
      assert.ok(survivor);
      assert.equal(survivor.state, "monitoring");

      // The release is removed out of band: the worker's absence branch
      // records a terminal proven absence for the survivor.
      whisparrAddedMovies.length = 0;
      recordAcquisitionObservation(survivor.id, {
        absent: true,
        reason: "whisparr no longer has this identity",
      });
      const terminal = getAcquisitionByReference({
        provider: "tpdb",
        kind: "movie",
        id: TPDB_MERGE_B,
      });
      assert.ok(terminal);
      assert.equal(terminal.state, "failed_permanent");

      // Undo: the split must restore A's approval regardless of the
      // survivor's terminal state — the absence was observed under B's id
      // and proves nothing about A's own release.
      assert.equal((await unmerge(admin, TPDB_MERGE_A)).status, 200);
      merged = false;
      const restored = getAcquisitionByReference({
        provider: "tpdb",
        kind: "movie",
        id: TPDB_MERGE_A,
      });
      assert.ok(restored, "the terminal survivor never strands the split");
      assert.equal(restored.state, "unsent");

      // The next pass delivers A's own add.
      const secondPass = await runDueWork();
      assert.equal(secondPass.delivered, 1);
      assert.equal(whisparrAddedMovies.length, 1);
      assert.equal(whisparrAddedMovies[0]?.tpdbId, TPDB_MERGE_A);
    } finally {
      whisparrAddedMovies.length = 0;
      if (merged) await unmerge(admin, TPDB_MERGE_A);
      dropRequests([request1, request2]);
      await call("PATCH", "/api/admin/integrations", {
        cookie: admin,
        body: {
          jellyfinUrl,
          jellyfinExternalUrl: jellyfinUrl,
          whisparrUrl: "",
        },
      });
    }
  });

  test("unmerge after the survivor dispatched restores the split side's approval as fresh work", async () => {
    await bootArmed();
    const admin = await loginAs("owner");
    const requester = await loginAs("member");
    const requester2 = await loginAs("member2");
    const saveWhisparr = await call("PATCH", "/api/admin/integrations", {
      cookie: admin,
      body: {
        jellyfinUrl,
        jellyfinExternalUrl: jellyfinUrl,
        whisparrUrl,
        whisparrApiKey: whisparrKey,
        delivery: {
          enabled: true,
          rootFolderPath: "/movies",
          qualityProfileId: 1,
          searchOnAdd: true,
        },
        pathMappings: [
          { whisparrPrefix: "/data/whisparr", jellyfinPrefix: "/media" },
        ],
      },
    });
    assert.equal(saveWhisparr.status, 200, await saveWhisparr.clone().text());
    const db = new DatabaseSync(join(apiDataDir, "velvarr.sqlite"));
    try {
      db.prepare(
        "DELETE FROM acquisitions WHERE provider = ? AND kind = ? AND external_id IN (?, ?)",
      ).run("tpdb", "movie", TPDB_MERGE_A, TPDB_MERGE_B);
    } finally {
      db.close();
    }
    const requestAndApprove = async (
      cookie: string,
      id: string,
    ): Promise<string> => {
      const created = await call("POST", "/api/requests", {
        cookie,
        body: { media: mergeRef(id) },
      });
      assert.equal(created.status, 201, await created.clone().text());
      const createdBody = (await created.json()) as {
        request: { id: string };
      };
      const requestId = createdBody.request.id;
      const approved = await call("PATCH", `/api/requests/${requestId}`, {
        cookie: admin,
        body: { decision: "approved" },
      });
      assert.equal(approved.status, 200, await approved.clone().text());
      return requestId;
    };

    const request1 = await requestAndApprove(requester, TPDB_MERGE_A);
    const request2 = await requestAndApprove(requester2, TPDB_MERGE_B);
    let merged = false;
    try {
      assert.equal(
        (await postMerge(admin, TPDB_MERGE_A, TPDB_MERGE_B)).status,
        201,
      );
      merged = true;
      // The merge withdrew A's never-sent row; B's row is the group's one
      // dispatchable row and the pass delivers it.
      const pass = await runDueWork();
      assert.equal(pass.delivered, 1);
      assert.equal(whisparrAddedMovies[0]?.tpdbId, TPDB_MERGE_B);

      // Undo after delivery: A's approval is still live work, but Whisparr
      // holds the release under B's id. The split must restore A's side as
      // fresh unsent delivery — not leave an approved request stranded
      // without an acquisition.
      assert.equal((await unmerge(admin, TPDB_MERGE_A)).status, 200);
      merged = false;
      const restored = getAcquisitionByReference({
        provider: "tpdb",
        kind: "movie",
        id: TPDB_MERGE_A,
      });
      assert.ok(restored, "the split restores the deleted side's approval");
      assert.equal(restored.state, "unsent");
      const kept = getAcquisitionByReference({
        provider: "tpdb",
        kind: "movie",
        id: TPDB_MERGE_B,
      });
      assert.ok(kept);
      assert.equal(kept.state, "monitoring");
      assert.notEqual(restored.id, kept.id);

      // The next pass delivers the restored side's own add.
      const secondPass = await runDueWork();
      assert.equal(secondPass.delivered, 1);
      assert.equal(whisparrAddedMovies.length, 2);
      assert.equal(
        whisparrAddedMovies[1]?.tpdbId,
        TPDB_MERGE_A,
        "the restored side dispatches its own add",
      );
    } finally {
      whisparrAddedMovies.length = 0;
      if (merged) await unmerge(admin, TPDB_MERGE_A);
      dropRequests([request1, request2]);
      await call("PATCH", "/api/admin/integrations", {
        cookie: admin,
        body: {
          jellyfinUrl,
          jellyfinExternalUrl: jellyfinUrl,
          whisparrUrl: "",
        },
      });
    }
  });

  test("unmerge after the surviving requester's cancel forks the primary its own acquisition", async () => {
    await bootArmed();
    const admin = await loginAs("owner");
    const requester = await loginAs("member");
    const requester2 = await loginAs("member2");
    const saveWhisparr = await call("PATCH", "/api/admin/integrations", {
      cookie: admin,
      body: {
        jellyfinUrl,
        jellyfinExternalUrl: jellyfinUrl,
        whisparrUrl,
        whisparrApiKey: whisparrKey,
        delivery: {
          enabled: true,
          rootFolderPath: "/movies",
          qualityProfileId: 1,
          searchOnAdd: true,
        },
        pathMappings: [
          { whisparrPrefix: "/data/whisparr", jellyfinPrefix: "/media" },
        ],
      },
    });
    assert.equal(saveWhisparr.status, 200, await saveWhisparr.clone().text());
    const db = new DatabaseSync(join(apiDataDir, "velvarr.sqlite"));
    try {
      db.prepare(
        "DELETE FROM acquisitions WHERE provider = ? AND kind = ? AND external_id IN (?, ?)",
      ).run("tpdb", "movie", TPDB_MERGE_A, TPDB_MERGE_B);
    } finally {
      db.close();
    }
    const requestAndApprove = async (
      cookie: string,
      id: string,
    ): Promise<string> => {
      const created = await call("POST", "/api/requests", {
        cookie,
        body: { media: mergeRef(id) },
      });
      assert.equal(created.status, 201, await created.clone().text());
      const createdBody = (await created.json()) as {
        request: { id: string };
      };
      const requestId = createdBody.request.id;
      const approved = await call("PATCH", `/api/requests/${requestId}`, {
        cookie: admin,
        body: { decision: "approved" },
      });
      assert.equal(approved.status, 200, await approved.clone().text());
      return requestId;
    };
    // Row-level truth via direct SQL: listAcquisitionStates() expands each
    // row's keys through its primary (main's identityLookupKeys), so map
    // keys no longer count rows.
    const groupRows = (ids: string[]): string[] => {
      const db = new DatabaseSync(join(apiDataDir, "velvarr.sqlite"));
      try {
        return (
          db
            .prepare(
              "SELECT external_id FROM acquisitions WHERE provider = ? AND kind = ? AND external_id IN (SELECT value FROM json_each(?)) ORDER BY external_id",
            )
            .all("tpdb", "movie", JSON.stringify(ids)) as {
            external_id: string;
          }[]
        ).map((row) => row.external_id);
      } finally {
        db.close();
      }
    };

    const request1 = await requestAndApprove(requester, TPDB_MERGE_A);
    let merged = false;
    let request2 = "";
    try {
      assert.equal(
        (await postMerge(admin, TPDB_MERGE_A, TPDB_MERGE_B)).status,
        201,
      );
      merged = true;
      request2 = await requestAndApprove(requester2, TPDB_MERGE_B);
      const cancelled = await call("PATCH", `/api/requests/${request1}`, {
        cookie: requester,
        body: { decision: "cancelled" },
      });
      assert.equal(cancelled.status, 200, await cancelled.clone().text());
      // Withdrawal keeps the row where it was filed; user 2's group intent
      // is what keeps it alive.
      assert.deepEqual(groupRows([TPDB_MERGE_A, TPDB_MERGE_B]), [TPDB_MERGE_A]);

      // The split must strand nothing: the side that still holds an
      // approved request forks the undispatched row, and the cancelled
      // side — no intents left — loses it.
      assert.equal((await unmerge(admin, TPDB_MERGE_A)).status, 200);
      merged = false;
      const owned = getAcquisitionByReference({
        provider: "tpdb",
        kind: "movie",
        id: TPDB_MERGE_B,
      });
      assert.ok(owned, "the primary owns an acquisition after the split");
      assert.equal(owned.state, "unsent");
      assert.equal(
        getAcquisitionByReference({
          provider: "tpdb",
          kind: "movie",
          id: TPDB_MERGE_A,
        }),
        null,
        "the cancelled alias holds nothing",
      );
      assert.deepEqual(groupRows([TPDB_MERGE_A, TPDB_MERGE_B]), [TPDB_MERGE_B]);

      const pass = await runDueWork();
      assert.equal(pass.delivered, 1);
      assert.equal(whisparrAddedMovies.length, 1);
      assert.equal(whisparrAddedMovies[0]?.tpdbId, TPDB_MERGE_B);
      const observed = getAcquisitionByReference({
        provider: "tpdb",
        kind: "movie",
        id: TPDB_MERGE_B,
      });
      assert.ok(observed);
      assert.equal(observed.state, "monitoring");
    } finally {
      whisparrAddedMovies.length = 0;
      if (merged) await unmerge(admin, TPDB_MERGE_A);
      dropRequests(request2 === "" ? [request1] : [request1, request2]);
      await call("PATCH", "/api/admin/integrations", {
        cookie: admin,
        body: {
          jellyfinUrl,
          jellyfinExternalUrl: jellyfinUrl,
          whisparrUrl: "",
        },
      });
    }
  });

  test("unmerge forks the primary's acquisition even while its requester is disabled", async () => {
    await bootArmed();
    const admin = await loginAs("owner");
    const requester = await loginAs("member");
    const requester2 = await loginAs("member2");
    const saveWhisparr = await call("PATCH", "/api/admin/integrations", {
      cookie: admin,
      body: {
        jellyfinUrl,
        jellyfinExternalUrl: jellyfinUrl,
        whisparrUrl,
        whisparrApiKey: whisparrKey,
        delivery: {
          enabled: true,
          rootFolderPath: "/movies",
          qualityProfileId: 1,
          searchOnAdd: true,
        },
        pathMappings: [
          { whisparrPrefix: "/data/whisparr", jellyfinPrefix: "/media" },
        ],
      },
    });
    assert.equal(saveWhisparr.status, 200, await saveWhisparr.clone().text());
    const db = new DatabaseSync(join(apiDataDir, "velvarr.sqlite"));
    try {
      db.prepare(
        "DELETE FROM acquisitions WHERE provider = ? AND kind = ? AND external_id IN (?, ?)",
      ).run("tpdb", "movie", TPDB_MERGE_A, TPDB_MERGE_B);
    } finally {
      db.close();
    }
    const requestAndApprove = async (
      cookie: string,
      id: string,
    ): Promise<string> => {
      const created = await call("POST", "/api/requests", {
        cookie,
        body: { media: mergeRef(id) },
      });
      assert.equal(created.status, 201, await created.clone().text());
      const createdBody = (await created.json()) as {
        request: { id: string };
      };
      const requestId = createdBody.request.id;
      const approved = await call("PATCH", `/api/requests/${requestId}`, {
        cookie: admin,
        body: { decision: "approved" },
      });
      assert.equal(approved.status, 200, await approved.clone().text());
      return requestId;
    };
    // Row-level truth via direct SQL: listAcquisitionStates() expands each
    // row's keys through its primary (main's identityLookupKeys), so map
    // keys no longer count rows.
    const groupRows = (ids: string[]): string[] => {
      const db = new DatabaseSync(join(apiDataDir, "velvarr.sqlite"));
      try {
        return (
          db
            .prepare(
              "SELECT external_id FROM acquisitions WHERE provider = ? AND kind = ? AND external_id IN (SELECT value FROM json_each(?)) ORDER BY external_id",
            )
            .all("tpdb", "movie", JSON.stringify(ids)) as {
            external_id: string;
          }[]
        ).map((row) => row.external_id);
      } finally {
        db.close();
      }
    };
    /** Toggles member2's enabled flag at the row level: exactly the fact
     * the fork predicate and the delivery gate read. Direct SQL on purpose
     * — the admin route's session revocation would strand the suite's
     * shared member2 cookie for every later test. */
    const setMember2Enabled = (value: boolean): void => {
      const db = new DatabaseSync(join(apiDataDir, "velvarr.sqlite"));
      try {
        db.prepare("UPDATE accounts SET enabled = ? WHERE id = ?").run(
          value ? 1 : 0,
          MEMBER2_ID,
        );
      } finally {
        db.close();
      }
    };

    const request1 = await requestAndApprove(requester, TPDB_MERGE_A);
    let merged = false;
    let request2 = "";
    try {
      assert.equal(
        (await postMerge(admin, TPDB_MERGE_A, TPDB_MERGE_B)).status,
        201,
      );
      merged = true;
      request2 = await requestAndApprove(requester2, TPDB_MERGE_B);
      // Disable B's requester after its approval: the approved request
      // stays, but hasEligibleRequester no longer sees the account.
      setMember2Enabled(false);
      const cancelled = await call("PATCH", `/api/requests/${request1}`, {
        cookie: requester,
        body: { decision: "cancelled" },
      });
      assert.equal(cancelled.status, 200, await cancelled.clone().text());
      assert.deepEqual(groupRows([TPDB_MERGE_A, TPDB_MERGE_B]), [TPDB_MERGE_A]);

      // The split must judge approved intent, not current eligibility: a
      // disabled account's approval resumes when the account is re-enabled,
      // so B's side still forks the undispatched row (VELV-326, work-check
      // blocker 8). A's side — cancelled, no intents left — loses its row.
      assert.equal((await unmerge(admin, TPDB_MERGE_A)).status, 200);
      merged = false;
      const owned = getAcquisitionByReference({
        provider: "tpdb",
        kind: "movie",
        id: TPDB_MERGE_B,
      });
      assert.ok(owned, "the disabled requester's approval still forks its row");
      assert.equal(owned.state, "unsent");
      assert.deepEqual(groupRows([TPDB_MERGE_A, TPDB_MERGE_B]), [TPDB_MERGE_B]);

      // Eligibility still gates dispatch: the fork sits blocked until the
      // account is back. recordObservationError pushes due_at one recheck
      // out, so the resume pass runs against a bumped clock.
      const gated = await runDueWork();
      assert.equal(gated.delivered, 0);
      assert.equal(whisparrAddedMovies.length, 0);
      setMember2Enabled(true);
      const resumed = await runDueWork(Date.now() + 61_000);
      assert.equal(resumed.delivered, 1);
      assert.equal(whisparrAddedMovies.length, 1);
      assert.equal(whisparrAddedMovies[0]?.tpdbId, TPDB_MERGE_B);
    } finally {
      whisparrAddedMovies.length = 0;
      if (merged) await unmerge(admin, TPDB_MERGE_A);
      dropRequests(request2 === "" ? [request1] : [request1, request2]);
      // boot() seeds accounts once per process, so a later test would
      // inherit a left-disabled flag; always restore it.
      setMember2Enabled(true);
      await call("PATCH", "/api/admin/integrations", {
        cookie: admin,
        body: {
          jellyfinUrl,
          jellyfinExternalUrl: jellyfinUrl,
          whisparrUrl: "",
        },
      });
    }
  });

  test("unmerge before any cancel forks the shared acquisition for both approvals", async () => {
    await bootArmed();
    const admin = await loginAs("owner");
    const requester = await loginAs("member");
    const requester2 = await loginAs("member2");
    const saveWhisparr = await call("PATCH", "/api/admin/integrations", {
      cookie: admin,
      body: {
        jellyfinUrl,
        jellyfinExternalUrl: jellyfinUrl,
        whisparrUrl,
        whisparrApiKey: whisparrKey,
        delivery: {
          enabled: true,
          rootFolderPath: "/movies",
          qualityProfileId: 1,
          searchOnAdd: true,
        },
        pathMappings: [
          { whisparrPrefix: "/data/whisparr", jellyfinPrefix: "/media" },
        ],
      },
    });
    assert.equal(saveWhisparr.status, 200, await saveWhisparr.clone().text());
    const db = new DatabaseSync(join(apiDataDir, "velvarr.sqlite"));
    try {
      db.prepare(
        "DELETE FROM acquisitions WHERE provider = ? AND kind = ? AND external_id IN (?, ?)",
      ).run("tpdb", "movie", TPDB_MERGE_A, TPDB_MERGE_B);
    } finally {
      db.close();
    }
    const requestAndApprove = async (
      cookie: string,
      id: string,
    ): Promise<string> => {
      const created = await call("POST", "/api/requests", {
        cookie,
        body: { media: mergeRef(id) },
      });
      assert.equal(created.status, 201, await created.clone().text());
      const createdBody = (await created.json()) as {
        request: { id: string };
      };
      const requestId = createdBody.request.id;
      const approved = await call("PATCH", `/api/requests/${requestId}`, {
        cookie: admin,
        body: { decision: "approved" },
      });
      assert.equal(approved.status, 200, await approved.clone().text());
      return requestId;
    };
    // Row-level truth via direct SQL: listAcquisitionStates() expands each
    // row's keys through its primary (main's identityLookupKeys), so map
    // keys no longer count rows.
    const groupRows = (ids: string[]): string[] => {
      const db = new DatabaseSync(join(apiDataDir, "velvarr.sqlite"));
      try {
        return (
          db
            .prepare(
              "SELECT external_id FROM acquisitions WHERE provider = ? AND kind = ? AND external_id IN (SELECT value FROM json_each(?)) ORDER BY external_id",
            )
            .all("tpdb", "movie", JSON.stringify(ids)) as {
            external_id: string;
          }[]
        ).map((row) => row.external_id);
      } finally {
        db.close();
      }
    };

    const request1 = await requestAndApprove(requester, TPDB_MERGE_A);
    let merged = false;
    let request2 = "";
    try {
      assert.equal(
        (await postMerge(admin, TPDB_MERGE_A, TPDB_MERGE_B)).status,
        201,
      );
      merged = true;
      request2 = await requestAndApprove(requester2, TPDB_MERGE_B);
      // Both approvals are active when the split happens: the one shared
      // row must come out as one row per still-approved record, so neither
      // approval strands after later independent cancels.
      assert.equal((await unmerge(admin, TPDB_MERGE_A)).status, 200);
      merged = false;
      const rowA = getAcquisitionByReference({
        provider: "tpdb",
        kind: "movie",
        id: TPDB_MERGE_A,
      });
      const rowB = getAcquisitionByReference({
        provider: "tpdb",
        kind: "movie",
        id: TPDB_MERGE_B,
      });
      assert.ok(rowA, "the merged-away approval keeps its work");
      assert.ok(rowB, "the primary's approval owns its own row");
      assert.notEqual(rowA.id, rowB.id);
      assert.deepEqual(groupRows([TPDB_MERGE_A, TPDB_MERGE_B]), [
        TPDB_MERGE_A,
        TPDB_MERGE_B,
      ]);

      // Cancelling one side withdraws only its own row now.
      const cancelled = await call("PATCH", `/api/requests/${request1}`, {
        cookie: requester,
        body: { decision: "cancelled" },
      });
      assert.equal(cancelled.status, 200, await cancelled.clone().text());
      assert.deepEqual(groupRows([TPDB_MERGE_A, TPDB_MERGE_B]), [TPDB_MERGE_B]);

      const pass = await runDueWork();
      assert.equal(pass.delivered, 1);
      assert.equal(whisparrAddedMovies.length, 1);
      assert.equal(whisparrAddedMovies[0]?.tpdbId, TPDB_MERGE_B);
    } finally {
      whisparrAddedMovies.length = 0;
      if (merged) await unmerge(admin, TPDB_MERGE_A);
      dropRequests(request2 === "" ? [request1] : [request1, request2]);
      await call("PATCH", "/api/admin/integrations", {
        cookie: admin,
        body: {
          jellyfinUrl,
          jellyfinExternalUrl: jellyfinUrl,
          whisparrUrl: "",
        },
      });
    }
  });

  test("cancel and decline around a merge succeed with a sibling acquisition on the target identity", async () => {
    await bootArmed();
    const admin = await loginAs("owner");
    const requester = await loginAs("member");
    const requester2 = await loginAs("member2");
    const saveWhisparr = await call("PATCH", "/api/admin/integrations", {
      cookie: admin,
      body: {
        jellyfinUrl,
        jellyfinExternalUrl: jellyfinUrl,
        whisparrUrl,
        whisparrApiKey: whisparrKey,
        delivery: {
          enabled: true,
          rootFolderPath: "/movies",
          qualityProfileId: 1,
          searchOnAdd: true,
        },
        pathMappings: [
          { whisparrPrefix: "/data/whisparr", jellyfinPrefix: "/media" },
        ],
      },
    });
    assert.equal(saveWhisparr.status, 200, await saveWhisparr.clone().text());
    const db = new DatabaseSync(join(apiDataDir, "velvarr.sqlite"));
    try {
      db.prepare(
        "DELETE FROM acquisitions WHERE provider = ? AND kind = ? AND external_id IN (?, ?)",
      ).run("tpdb", "movie", TPDB_MERGE_A, TPDB_MERGE_B);
    } finally {
      db.close();
    }
    const approve = async (cookie: string, id: string): Promise<string> => {
      const created = await call("POST", "/api/requests", {
        cookie,
        body: { media: mergeRef(id) },
      });
      assert.equal(created.status, 201, await created.clone().text());
      const createdBody = (await created.json()) as {
        request: { id: string };
      };
      const approved = await call(
        "PATCH",
        `/api/requests/${createdBody.request.id}`,
        { cookie: admin, body: { decision: "approved" } },
      );
      assert.equal(approved.status, 200, await approved.clone().text());
      return createdBody.request.id;
    };
    // Row-level truth via direct SQL: listAcquisitionStates() expands each
    // row's keys through its primary (main's identityLookupKeys), so map
    // keys no longer count rows.
    const groupRows = (ids: string[]): string[] => {
      const db = new DatabaseSync(join(apiDataDir, "velvarr.sqlite"));
      try {
        return (
          db
            .prepare(
              "SELECT external_id FROM acquisitions WHERE provider = ? AND kind = ? AND external_id IN (SELECT value FROM json_each(?)) ORDER BY external_id",
            )
            .all("tpdb", "movie", JSON.stringify(ids)) as {
            external_id: string;
          }[]
        ).map((row) => row.external_id);
      } finally {
        db.close();
      }
    };

    // Both records were approved before the merge linked them, so the group
    // holds two rows, one per identity key.
    const request1 = await approve(requester, TPDB_MERGE_A);
    const request2 = await approve(requester2, TPDB_MERGE_B);
    let merged = false;
    let request3 = "";
    try {
      assert.equal(
        (await postMerge(admin, TPDB_MERGE_A, TPDB_MERGE_B)).status,
        201,
      );
      merged = true;
      // Both records were approved before the merge linked them. The merge
      // write itself reconciles the two never-sent rows now (VELV-336):
      // the primary's own row stays and the merged-away id's row is
      // withdrawn, so no cancel ever faces two undispatched rows.
      assert.deepEqual(groupRows([TPDB_MERGE_A, TPDB_MERGE_B]), [TPDB_MERGE_B]);

      // Cancelling one side must not touch the sibling's row on the target
      // identity (VELV-317 send-back 2): the decision succeeds and the
      // group's surviving acquisition stays put.
      const cancelled = await call("PATCH", `/api/requests/${request1}`, {
        cookie: requester,
        body: { decision: "cancelled" },
      });
      assert.equal(cancelled.status, 200, await cancelled.clone().text());

      // A decline of a pending request on the merged-away id must succeed
      // the same way (send-back 3): the group's other row stays untouched.
      // The member's earlier request is cancelled, so the account may
      // request again; the admin role would auto-approve its own POST.
      const pending = await call("POST", "/api/requests", {
        cookie: requester,
        body: { media: mergeRef(TPDB_MERGE_A) },
      });
      assert.equal(pending.status, 201, await pending.clone().text());
      request3 = ((await pending.json()) as { request: { id: string } }).request
        .id;
      const declined = await call("PATCH", `/api/requests/${request3}`, {
        cookie: admin,
        body: { decision: "declined" },
      });
      assert.equal(declined.status, 200, await declined.clone().text());
      // A's never-sent row was already withdrawn at merge time (VELV-336):
      // B's row covers the release for the whole group, so one dispatchable
      // acquisition remains (VELV-317: never two adds for one release).
      assert.deepEqual(groupRows([TPDB_MERGE_A, TPDB_MERGE_B]), [TPDB_MERGE_B]);
    } finally {
      if (merged) await unmerge(admin, TPDB_MERGE_A);
      dropRequests(
        request3 === "" ? [request1, request2] : [request1, request2, request3],
      );
      await call("PATCH", "/api/admin/integrations", {
        cookie: admin,
        body: {
          jellyfinUrl,
          jellyfinExternalUrl: jellyfinUrl,
          whisparrUrl: "",
        },
      });
    }
  });

  test("cancelling one of two pre-merge approvals keeps one dispatchable row for the group", async () => {
    await bootArmed();
    const admin = await loginAs("owner");
    const requester = await loginAs("member");
    const requester2 = await loginAs("member2");
    const saveWhisparr = await call("PATCH", "/api/admin/integrations", {
      cookie: admin,
      body: {
        jellyfinUrl,
        jellyfinExternalUrl: jellyfinUrl,
        whisparrUrl,
        whisparrApiKey: whisparrKey,
        delivery: {
          enabled: true,
          rootFolderPath: "/movies",
          qualityProfileId: 1,
          searchOnAdd: true,
        },
        pathMappings: [
          { whisparrPrefix: "/data/whisparr", jellyfinPrefix: "/media" },
        ],
      },
    });
    assert.equal(saveWhisparr.status, 200, await saveWhisparr.clone().text());
    const db = new DatabaseSync(join(apiDataDir, "velvarr.sqlite"));
    try {
      db.prepare(
        "DELETE FROM acquisitions WHERE provider = ? AND kind = ? AND external_id IN (?, ?)",
      ).run("tpdb", "movie", TPDB_MERGE_A, TPDB_MERGE_B);
    } finally {
      db.close();
    }
    const approve = async (cookie: string, id: string): Promise<string> => {
      const created = await call("POST", "/api/requests", {
        cookie,
        body: { media: mergeRef(id) },
      });
      assert.equal(created.status, 201, await created.clone().text());
      const createdBody = (await created.json()) as {
        request: { id: string };
      };
      const approved = await call(
        "PATCH",
        `/api/requests/${createdBody.request.id}`,
        { cookie: admin, body: { decision: "approved" } },
      );
      assert.equal(approved.status, 200, await approved.clone().text());
      return createdBody.request.id;
    };
    // Row-level truth via direct SQL: listAcquisitionStates() expands each
    // row's keys through its primary (main's identityLookupKeys), so map
    // keys no longer count rows.
    const groupRows = (ids: string[]): string[] => {
      const db = new DatabaseSync(join(apiDataDir, "velvarr.sqlite"));
      try {
        return (
          db
            .prepare(
              "SELECT external_id FROM acquisitions WHERE provider = ? AND kind = ? AND external_id IN (SELECT value FROM json_each(?)) ORDER BY external_id",
            )
            .all("tpdb", "movie", JSON.stringify(ids)) as {
            external_id: string;
          }[]
        ).map((row) => row.external_id);
      } finally {
        db.close();
      }
    };

    const request1 = await approve(requester, TPDB_MERGE_A);
    const request2 = await approve(requester2, TPDB_MERGE_B);
    let merged = false;
    try {
      assert.equal(
        (await postMerge(admin, TPDB_MERGE_A, TPDB_MERGE_B)).status,
        201,
      );
      merged = true;
      // Both records were approved before the merge linked them, so two
      // undispatched rows entered the merge. The merge write itself
      // reconciles them now (VELV-336): the primary's own row is the
      // group's one dispatchable row and the merged-away id's never-sent
      // row is withdrawn, so one release can no longer enter a pass twice.
      assert.deepEqual(groupRows([TPDB_MERGE_A, TPDB_MERGE_B]), [TPDB_MERGE_B]);

      // Cancelling one side keeps the surviving row: the other side's
      // active intent still covers the release, and only a group with no
      // active intent anywhere loses its row (VELV-317 send-back 3,
      // duplicate dispatch).
      const cancelled = await call("PATCH", `/api/requests/${request1}`, {
        cookie: requester,
        body: { decision: "cancelled" },
      });
      assert.equal(cancelled.status, 200, await cancelled.clone().text());
      assert.deepEqual(groupRows([TPDB_MERGE_A, TPDB_MERGE_B]), [TPDB_MERGE_B]);

      const pass = await runDueWork();
      assert.equal(pass.delivered, 1, "one add serves the whole group");
      assert.equal(whisparrAddedMovies.length, 1);
      assert.equal(whisparrAddedMovies[0]?.tpdbId, TPDB_MERGE_B);
      const observed = getAcquisitionByReference({
        provider: "tpdb",
        kind: "movie",
        id: TPDB_MERGE_B,
      });
      assert.ok(observed);
      assert.equal(observed.state, "monitoring");
    } finally {
      whisparrAddedMovies.length = 0;
      if (merged) await unmerge(admin, TPDB_MERGE_A);
      dropRequests([request1, request2]);
      await call("PATCH", "/api/admin/integrations", {
        cookie: admin,
        body: {
          jellyfinUrl,
          jellyfinExternalUrl: jellyfinUrl,
          whisparrUrl: "",
        },
      });
    }
  });

  test("unmerging one alias of a three-record group forks per side, not per alias", async () => {
    await bootArmed();
    const admin = await loginAs("owner");
    const requester = await loginAs("member");
    const requester2 = await loginAs("member2");
    const saveWhisparr = await call("PATCH", "/api/admin/integrations", {
      cookie: admin,
      body: {
        jellyfinUrl,
        jellyfinExternalUrl: jellyfinUrl,
        whisparrUrl,
        whisparrApiKey: whisparrKey,
        delivery: {
          enabled: true,
          rootFolderPath: "/movies",
          qualityProfileId: 1,
          searchOnAdd: true,
        },
        pathMappings: [
          { whisparrPrefix: "/data/whisparr", jellyfinPrefix: "/media" },
        ],
      },
    });
    assert.equal(saveWhisparr.status, 200, await saveWhisparr.clone().text());
    const db = new DatabaseSync(join(apiDataDir, "velvarr.sqlite"));
    try {
      db.prepare(
        "DELETE FROM acquisitions WHERE provider = ? AND kind = ? AND external_id IN (?, ?, ?)",
      ).run("tpdb", "movie", TPDB_MERGE_A, TPDB_MERGE_B, TPDB_MERGE_C);
    } finally {
      db.close();
    }
    const approve = async (cookie: string, id: string): Promise<string> => {
      const created = await call("POST", "/api/requests", {
        cookie,
        body: { media: mergeRef(id) },
      });
      assert.equal(created.status, 201, await created.clone().text());
      const createdBody = (await created.json()) as {
        request: { id: string };
      };
      const approved = await call(
        "PATCH",
        `/api/requests/${createdBody.request.id}`,
        { cookie: admin, body: { decision: "approved" } },
      );
      assert.equal(approved.status, 200, await approved.clone().text());
      return createdBody.request.id;
    };
    // Row-level truth via direct SQL: listAcquisitionStates() expands each
    // row's keys through its primary (main's identityLookupKeys), so map
    // keys no longer count rows.
    const groupRows = (ids: string[]): string[] => {
      const db = new DatabaseSync(join(apiDataDir, "velvarr.sqlite"));
      try {
        return (
          db
            .prepare(
              "SELECT external_id FROM acquisitions WHERE provider = ? AND kind = ? AND external_id IN (SELECT value FROM json_each(?)) ORDER BY external_id",
            )
            .all("tpdb", "movie", JSON.stringify(ids)) as {
            external_id: string;
          }[]
        ).map((row) => row.external_id);
      } finally {
        db.close();
      }
    };

    let request1 = "";
    let request2 = "";
    let mergedA = false;
    let mergedC = false;
    try {
      assert.equal(
        (await postMerge(admin, TPDB_MERGE_A, TPDB_MERGE_B)).status,
        201,
      );
      mergedA = true;
      assert.equal(
        (await postMerge(admin, TPDB_MERGE_C, TPDB_MERGE_B)).status,
        201,
      );
      mergedC = true;
      // Approvals AFTER the merges share the group's one row; the second
      // approval attaches instead of filing its own identity.
      request1 = await approve(requester, TPDB_MERGE_A);
      request2 = await approve(requester2, TPDB_MERGE_C);
      // Approvals on two aliases share the group's one row.
      assert.deepEqual(groupRows([TPDB_MERGE_A, TPDB_MERGE_B, TPDB_MERGE_C]), [
        TPDB_MERGE_A,
      ]);

      // Undoing one alias splits exactly two sides: [C] and the still-linked
      // [A, B]. One fork per side — never a fork for every former alias,
      // which would file duplicates inside the group that stays merged.
      assert.equal((await unmerge(admin, TPDB_MERGE_C)).status, 200);
      mergedC = false;
      const kept = getAcquisitionByReference({
        provider: "tpdb",
        kind: "movie",
        id: TPDB_MERGE_B,
      });
      assert.ok(kept, "the remaining group keeps its one row");
      const forked = getAcquisitionByReference({
        provider: "tpdb",
        kind: "movie",
        id: TPDB_MERGE_C,
      });
      assert.ok(forked, "the split-off alias owns its own row");
      assert.notEqual(forked.id, kept.id);
      assert.deepEqual(groupRows([TPDB_MERGE_A, TPDB_MERGE_B, TPDB_MERGE_C]), [
        TPDB_MERGE_A,
        TPDB_MERGE_C,
      ]);

      // Cancelling the remaining side's requester withdraws only its own
      // row, and the worker adds the release once, for C.
      const cancelled = await call("PATCH", `/api/requests/${request1}`, {
        cookie: requester,
        body: { decision: "cancelled" },
      });
      assert.equal(cancelled.status, 200, await cancelled.clone().text());
      assert.deepEqual(groupRows([TPDB_MERGE_A, TPDB_MERGE_B, TPDB_MERGE_C]), [
        TPDB_MERGE_C,
      ]);
      const pass = await runDueWork();
      assert.equal(pass.delivered, 1);
      assert.equal(whisparrAddedMovies.length, 1);
      assert.equal(whisparrAddedMovies[0]?.tpdbId, TPDB_MERGE_C);
    } finally {
      whisparrAddedMovies.length = 0;
      if (mergedA) await unmerge(admin, TPDB_MERGE_A);
      if (mergedC) await unmerge(admin, TPDB_MERGE_C);
      dropRequests([request1, request2]);
      await call("PATCH", "/api/admin/integrations", {
        cookie: admin,
        body: {
          jellyfinUrl,
          jellyfinExternalUrl: jellyfinUrl,
          whisparrUrl: "",
        },
      });
    }
  });

  test("unmerging one alias with approvals on every record keeps the pair to one row", async () => {
    await bootArmed();
    const admin = await loginAs("owner");
    const requester = await loginAs("member");
    const requester2 = await loginAs("member2");
    const saveWhisparr = await call("PATCH", "/api/admin/integrations", {
      cookie: admin,
      body: {
        jellyfinUrl,
        jellyfinExternalUrl: jellyfinUrl,
        whisparrUrl,
        whisparrApiKey: whisparrKey,
        delivery: {
          enabled: true,
          rootFolderPath: "/movies",
          qualityProfileId: 1,
          searchOnAdd: true,
        },
        pathMappings: [
          { whisparrPrefix: "/data/whisparr", jellyfinPrefix: "/media" },
        ],
      },
    });
    assert.equal(saveWhisparr.status, 200, await saveWhisparr.clone().text());
    const db = new DatabaseSync(join(apiDataDir, "velvarr.sqlite"));
    try {
      db.prepare(
        "DELETE FROM acquisitions WHERE provider = ? AND kind = ? AND external_id IN (?, ?, ?)",
      ).run("tpdb", "movie", TPDB_MERGE_A, TPDB_MERGE_B, TPDB_MERGE_C);
    } finally {
      db.close();
    }
    const approve = async (cookie: string, id: string): Promise<string> => {
      const created = await call("POST", "/api/requests", {
        cookie,
        body: { media: mergeRef(id) },
      });
      assert.equal(created.status, 201, await created.clone().text());
      const createdBody = (await created.json()) as {
        request: { id: string };
      };
      const approved = await call(
        "PATCH",
        `/api/requests/${createdBody.request.id}`,
        { cookie: admin, body: { decision: "approved" } },
      );
      assert.equal(approved.status, 200, await approved.clone().text());
      return createdBody.request.id;
    };
    // Row-level truth via direct SQL: listAcquisitionStates() expands each
    // row's keys through its primary (main's identityLookupKeys), so map
    // keys no longer count rows.
    const groupRows = (ids: string[]): string[] => {
      const db = new DatabaseSync(join(apiDataDir, "velvarr.sqlite"));
      try {
        return (
          db
            .prepare(
              "SELECT external_id FROM acquisitions WHERE provider = ? AND kind = ? AND external_id IN (SELECT value FROM json_each(?)) ORDER BY external_id",
            )
            .all("tpdb", "movie", JSON.stringify(ids)) as {
            external_id: string;
          }[]
        ).map((row) => row.external_id);
      } finally {
        db.close();
      }
    };

    let request1 = "";
    let request2 = "";
    let request3 = "";
    let mergedA = false;
    let mergedC = false;
    try {
      assert.equal(
        (await postMerge(admin, TPDB_MERGE_A, TPDB_MERGE_B)).status,
        201,
      );
      mergedA = true;
      assert.equal(
        (await postMerge(admin, TPDB_MERGE_C, TPDB_MERGE_B)).status,
        201,
      );
      mergedC = true;
      const request1b = await approve(requester, TPDB_MERGE_A);
      const request2b = await approve(requester2, TPDB_MERGE_B);
      request1 = request1b;
      request2 = request2b;
      // The owner's own POST auto-approves (admin role): every alias of the
      // group now holds an approved request, one row serves them all.
      const pending3 = await call("POST", "/api/requests", {
        cookie: admin,
        body: { media: mergeRef(TPDB_MERGE_C) },
      });
      assert.equal(pending3.status, 201, await pending3.clone().text());
      request3 = ((await pending3.json()) as { request: { id: string } })
        .request.id;
      assert.deepEqual(groupRows([TPDB_MERGE_A, TPDB_MERGE_B, TPDB_MERGE_C]), [
        TPDB_MERGE_A,
      ]);

      // Undoing one alias must not fork every former alias: the pair that
      // stays merged is still one release and keeps exactly one row, so the
      // remaining group never holds two acquisitions (VELV-317 send-back 3).
      assert.equal((await unmerge(admin, TPDB_MERGE_C)).status, 200);
      mergedC = false;
      assert.deepEqual(groupRows([TPDB_MERGE_A, TPDB_MERGE_B, TPDB_MERGE_C]), [
        TPDB_MERGE_A,
        TPDB_MERGE_C,
      ]);
      const alias = getAcquisitionByReference({
        provider: "tpdb",
        kind: "movie",
        id: TPDB_MERGE_A,
      });
      const pair = getAcquisitionByReference({
        provider: "tpdb",
        kind: "movie",
        id: TPDB_MERGE_B,
      });
      assert.ok(alias && pair, "the still-merged pair keeps its row");
      assert.equal(pair.id, alias.id, "the pair shares one acquisition");
      const forked = getAcquisitionByReference({
        provider: "tpdb",
        kind: "movie",
        id: TPDB_MERGE_C,
      });
      assert.ok(forked, "the split-off alias owns its own row");
      assert.notEqual(forked.id, pair.id);
    } finally {
      if (mergedA) await unmerge(admin, TPDB_MERGE_A);
      if (mergedC) await unmerge(admin, TPDB_MERGE_C);
      dropRequests(
        request3 === "" ? [request1, request2] : [request1, request2, request3],
      );
      await call("PATCH", "/api/admin/integrations", {
        cookie: admin,
        body: {
          jellyfinUrl,
          jellyfinExternalUrl: jellyfinUrl,
          whisparrUrl: "",
        },
      });
    }
  });

  test("a merged-away movie's related rail never recommends either record of the pair", async () => {
    await bootArmed();
    const admin = await loginAs("owner");
    const viewer = await loginAs("member");
    clearDiscoverCache();
    resetMetaCache();
    extraTpdbMovies = [tpdbMovieRow(TPDB_MERGE_A), tpdbMovieRow(TPDB_MERGE_B)];
    let merged = false;
    try {
      assert.equal(
        (await postMerge(admin, TPDB_MERGE_A, TPDB_MERGE_B)).status,
        201,
      );
      merged = true;
      resetMetaCache();
      // The merged-away address resolves before the query: the source is
      // the primary, candidates come from the listing (which drops
      // merged-away rows), so neither record of the pair can appear.
      const res = await call(
        "GET",
        `/api/catalog/tpdb/movie/${TPDB_MERGE_A}/related`,
        { cookie: viewer },
      );
      assert.equal(res.status, 200, await res.clone().text());
      const body = (await res.json()) as {
        items: { reference: { id: string } }[];
      };
      const ids = body.items.map((item) => item.reference.id);
      assert.ok(
        !ids.includes(TPDB_MERGE_A),
        "the merged-away id is not a candidate",
      );
      assert.ok(
        !ids.includes(TPDB_MERGE_B),
        "the primary never rides the rail through the merged-away address",
      );
    } finally {
      extraTpdbMovies = [];
      if (merged) await unmerge(admin, TPDB_MERGE_A);
      resetMetaCache();
    }
  });

  test("a library page collapses a merged pair of files into the primary's tile", async () => {
    await bootArmed();
    const admin = await loginAs("owner");
    // Whisparr + path mappings feed the library catalog enrichment.
    const saveWhisparr = await call("PATCH", "/api/admin/integrations", {
      cookie: admin,
      body: {
        jellyfinUrl,
        jellyfinExternalUrl: jellyfinUrl,
        whisparrUrl,
        whisparrApiKey: whisparrKey,
        pathMappings: [
          { whisparrPrefix: "/data/whisparr", jellyfinPrefix: "/media" },
        ],
      },
    });
    assert.equal(saveWhisparr.status, 200, await saveWhisparr.clone().text());
    const originalEntry = whisparrMovies[0]!;
    const originalWhisparrLength = whisparrMovies.length;
    const originalItemsLength = fx.items.length;
    let merged = false;
    try {
      // Two files, one per record of the pair: the shared file's Whisparr
      // identity becomes the merged-away record, the twin's file is filed
      // under the primary.
      whisparrMovies[0] = {
        ...originalEntry,
        tpdbId: TPDB_MERGE_A,
        foreignId: `tpdbId:${TPDB_MERGE_A}`,
      };
      whisparrMovies.push({
        id: 412,
        title: "Bravo Movie",
        monitored: true,
        path: `/data/whisparr/${LIBRARY_TWIN_ITEM}.mkv`,
        hasFile: true,
        movieFileId: 6,
        sizeOnDisk: 500_000_000,
        added: "2026-09-11T12:00:00Z",
        tmdbId: 0,
        tpdbId: TPDB_MERGE_B,
        foreignId: `tpdbId:${TPDB_MERGE_B}`,
        itemType: "movie",
        statistics: { movieFileCount: 1, sizeOnDisk: 500_000_000 },
      });
      fx.items.push({
        Id: LIBRARY_TWIN_ITEM,
        Name: "Bravo Movie",
        libraryId: MOVIES_LIB,
      });
      resetMovieListCache();
      assert.equal(
        (await postMerge(admin, TPDB_MERGE_A, TPDB_MERGE_B)).status,
        201,
      );
      merged = true;
      resetMovieListCache();
      const res = await call("GET", `/api/library?libraryId=${MOVIES_LIB}`, {
        cookie: admin,
      });
      assert.equal(res.status, 200, await res.clone().text());
      const page = (await res.json()) as {
        items: {
          id: string;
          catalog?: { provider: string; kind: string; id: string };
        }[];
      };
      // One tile for the group: the item filed under the primary wins, the
      // merged-away record's tile is gone.
      assert.deepEqual(
        page.items.map((item) => item.id),
        [LIBRARY_TWIN_ITEM],
      );
      assert.deepEqual(page.items[0]!.catalog, {
        provider: "tpdb",
        kind: "movie",
        id: TPDB_MERGE_B,
      });
      // The collapsed-away file's own detail still answers, catalog
      // resolved through the merge.
      const collapsed = await call("GET", `/api/library/${ITEM_MOVIE}`, {
        cookie: admin,
      });
      assert.equal(collapsed.status, 200, await collapsed.clone().text());
      const collapsedBody = (await collapsed.json()) as {
        catalog?: { id: string };
      };
      assert.equal(collapsedBody.catalog?.id, TPDB_MERGE_B);
    } finally {
      // Leave the fixture rows, the merge state and the shared collection
      // cache exactly as later tests expect them.
      whisparrMovies[0] = originalEntry;
      whisparrMovies.length = originalWhisparrLength;
      fx.items.length = originalItemsLength;
      if (merged) await unmerge(admin, TPDB_MERGE_A);
      resetMovieListCache();
      await call("GET", `/api/library/${ITEM_MOVIE}`, { cookie: admin });
      await call("PATCH", "/api/admin/integrations", {
        cookie: admin,
        body: {
          jellyfinUrl,
          jellyfinExternalUrl: jellyfinUrl,
          whisparrUrl: "",
        },
      });
    }
  });

  test("a fully merged-away upstream page walks on, and dropped rows hide the page total", async () => {
    await bootArmed();
    const admin = await loginAs("owner");
    const viewer = await loginAs("member");
    clearDiscoverCache();
    resetMetaCache();
    pagedExtraMovies = { reads: 0 };
    extraTpdbMovies = [tpdbMovieRow(TPDB_MERGE_A), tpdbMovieRow(TPDB_MERGE_B)];
    let merged = false;
    try {
      assert.equal(
        (await postMerge(admin, TPDB_MERGE_A, TPDB_MERGE_B)).status,
        201,
      );
      merged = true;
      clearDiscoverCache();
      resetMetaCache();
      // Upstream page 1 holds only the merged-away id beside a next link:
      // the walk fetches page 2, where the visible id lives, and the page
      // stays honest about the totals the drops voided.
      const res = await call("GET", "/api/browse?type=movie&perPage=1&page=1", {
        cookie: viewer,
      });
      assert.equal(res.status, 200, await res.clone().text());
      const page = (await res.json()) as {
        items: { reference: { id: string } }[];
        total?: number;
        totalCountKnown: boolean;
        hasMore: boolean;
      };
      assert.deepEqual(
        page.items.map((item) => item.reference.id),
        [TPDB_MERGE_B],
      );
      assert.equal(page.total, undefined);
      assert.equal(page.totalCountKnown, false);
      assert.equal(page.hasMore, false);
      assert.equal(
        pagedExtraMovies.reads,
        2,
        "the walk read the emptied page and the visible one, nothing more",
      );

      // Honesty on a countable page: one dropped row hides the total.
      pagedExtraMovies = undefined;
      clearDiscoverCache();
      resetMetaCache();
      const filtered = await call(
        "GET",
        "/api/catalog/search?provider=tpdb&kind=movie&q=Fixture",
        { cookie: viewer },
      );
      assert.equal(filtered.status, 200, await filtered.clone().text());
      const filteredBody = (await filtered.json()) as {
        total?: number;
        totalCountKnown: boolean;
      };
      assert.equal(filteredBody.total, undefined);
      assert.equal(filteredBody.totalCountKnown, false);

      // Control: the same page with no drops keeps its total.
      assert.equal((await unmerge(admin, TPDB_MERGE_A)).status, 200);
      merged = false;
      clearDiscoverCache();
      resetMetaCache();
      const control = await call(
        "GET",
        "/api/catalog/search?provider=tpdb&kind=movie&q=Fixture",
        { cookie: viewer },
      );
      assert.equal(control.status, 200, await control.clone().text());
      const controlBody = (await control.json()) as {
        total?: number;
        totalCountKnown: boolean;
      };
      assert.equal(controlBody.total, 1);
      assert.equal(controlBody.totalCountKnown, true);
    } finally {
      pagedExtraMovies = undefined;
      extraTpdbMovies = [];
      if (merged) await unmerge(admin, TPDB_MERGE_A);
      clearDiscoverCache();
      resetMetaCache();
    }
  });

  test("a filtered browse continues past a walked merge window to the titles behind it", async () => {
    await bootArmed();
    const admin = await loginAs("owner");
    const viewer = await loginAs("member");
    clearDiscoverCache();
    resetMetaCache();
    pagedExtraMovies = { reads: 0 };
    extraTpdbMovies = [
      tpdbMovieRow(TPDB_MERGE_A),
      tpdbMovieRow(TPDB_MERGE_B),
      tpdbMovieRow(TPDB_MERGE_C),
    ];
    let merged = false;
    try {
      assert.equal(
        (await postMerge(admin, TPDB_MERGE_A, TPDB_MERGE_B)).status,
        201,
      );
      merged = true;
      // A hidden tag no fixture row carries sets localFiltered, so the
      // browse streams its pages through the merged-stream path where the
      // upstream cursor decision lives.
      assert.equal(
        (
          await call("PATCH", "/api/me/preferences", {
            cookie: viewer,
            body: {
              hiddenTags: [
                {
                  name: "Unrelated Hidden Tag",
                  tpdb: "ffffffff-ffff-4fff-8fff-ffffffffffff",
                },
              ],
            },
          })
        ).status,
        200,
      );
      clearDiscoverCache();
      resetMetaCache();
      // Exactly three upstream pages, one row each, A merged into B:
      // page 1 walks the merged-away A and serves B; page 2 serves C,
      // never a replay of B.
      const first = await call(
        "GET",
        "/api/browse?type=movie&perPage=1&page=1",
        { cookie: viewer },
      );
      assert.equal(first.status, 200, await first.clone().text());
      const firstPage = (await first.json()) as {
        items: { reference: { id: string } }[];
      };
      assert.deepEqual(
        firstPage.items.map((item) => item.reference.id),
        [TPDB_MERGE_B],
      );
      const second = await call(
        "GET",
        "/api/browse?type=movie&perPage=1&page=2",
        { cookie: viewer },
      );
      assert.equal(second.status, 200, await second.clone().text());
      const secondPage = (await second.json()) as {
        items: { reference: { id: string } }[];
      };
      assert.deepEqual(
        secondPage.items.map((item) => item.reference.id),
        [TPDB_MERGE_C],
        "page 2 serves the title behind the walked window, never a replay of B",
      );
    } finally {
      await call("PATCH", "/api/me/preferences", {
        cookie: viewer,
        body: { hiddenTags: [] },
      });
      pagedExtraMovies = undefined;
      extraTpdbMovies = [];
      if (merged) await unmerge(admin, TPDB_MERGE_A);
      clearDiscoverCache();
      resetMetaCache();
    }
  });

  test("a logout during a merge's upstream reads refuses the write with session_expired and stores nothing", async () => {
    await bootArmed();
    const admin = await loginAs("owner");
    // The fixture serves both details (every pair id is fetchable), so only
    // the session recheck can stop this write. The HTTP route cannot
    // interleave a logout between its admission snapshot and the delayed
    // upstream reads, so the guard is pinned at the service boundary:
    // mergeMovies takes the raw token the route read and re-derives the
    // live session just before the write.
    try {
      await assert.rejects(
        mergeMovies(TPDB_MERGE_A, TPDB_MERGE_B, OWNER_ID, "logout-mid-read"),
        (error: unknown) =>
          error instanceof AppError &&
          error.status === 401 &&
          error.code === "session_expired",
      );
      // Nothing stored: no link row, and the merged-away id still resolves
      // itself on the detail route.
      assert.equal(getMovieMerge(TPDB_MERGE_A), null);
      const body = await detailOf(admin, TPDB_MERGE_A);
      assert.equal(body.detail.reference.id, TPDB_MERGE_A);
      assert.equal(body.detail.mergedFromIds, undefined);
    } finally {
      // If the refusal ever regresses, the write happened: drop the link so
      // later pins keep their exact merge state.
      if (getMovieMerge(TPDB_MERGE_A) !== null) {
        await unmerge(admin, TPDB_MERGE_A);
      }
    }
  });

  test("a served walk page continues: the follow-up request reads the next upstream page, never a replay", async () => {
    await bootArmed();
    const admin = await loginAs("owner");
    const viewer = await loginAs("member");
    clearDiscoverCache();
    resetMetaCache();
    // Three upstream rows at perPage 1: page 1 holds only the merged-away
    // record, pages 2 and 3 the visible ones. Filling the first served page
    // consumes upstream pages 1 and 2.
    pagedExtraMovies = { reads: 0 };
    extraTpdbMovies = [
      tpdbMovieRow(TPDB_MERGE_A),
      tpdbMovieRow(TPDB_MERGE_B),
      tpdbMovieRow(TPDB_MERGE_C),
    ];
    let merged = false;
    try {
      assert.equal(
        (await postMerge(admin, TPDB_MERGE_A, TPDB_MERGE_B)).status,
        201,
      );
      merged = true;
      clearDiscoverCache();
      resetMetaCache();
      const first = await call(
        "GET",
        "/api/browse?type=movie&perPage=1&page=1",
        {
          cookie: viewer,
        },
      );
      assert.equal(first.status, 200, await first.clone().text());
      const firstPage = (await first.json()) as {
        page: number;
        hasMore: boolean;
        items: { reference: { id: string } }[];
      };
      // The walk consumed the emptied page and the visible one: the served
      // page number is the last consumed upstream window, and more rows sit
      // behind it.
      assert.deepEqual(
        firstPage.items.map((item) => item.reference.id),
        [TPDB_MERGE_B],
      );
      assert.equal(firstPage.page, 2);
      assert.equal(firstPage.hasMore, true);

      // The client continues from the served page number: the follow-up
      // reads the first unread upstream page, so the tail row stays
      // reachable and the primary's row never replays.
      const second = await call(
        "GET",
        `/api/browse?type=movie&perPage=1&page=${firstPage.page + 1}`,
        { cookie: viewer },
      );
      assert.equal(second.status, 200, await second.clone().text());
      const secondPage = (await second.json()) as {
        page: number;
        hasMore: boolean;
        items: { reference: { id: string } }[];
      };
      assert.deepEqual(
        secondPage.items.map((item) => item.reference.id),
        [TPDB_MERGE_C],
      );
      assert.equal(secondPage.page, 3);
      assert.equal(secondPage.hasMore, false);
      // No replay across the two responses.
      const firstIds = firstPage.items.map((item) => item.reference.id);
      const secondIds = secondPage.items.map((item) => item.reference.id);
      for (const id of firstIds) {
        assert.ok(!secondIds.includes(id), `${id} must not replay`);
      }
    } finally {
      pagedExtraMovies = undefined;
      extraTpdbMovies = [];
      if (merged) await unmerge(admin, TPDB_MERGE_A);
      clearDiscoverCache();
      resetMetaCache();
    }
  });

  test("a library group keeps the kept record's tile whichever order Jellyfin lists the pair in", async () => {
    await bootArmed();
    const admin = await loginAs("owner");
    // Whisparr + path mappings feed the library catalog enrichment.
    const saveWhisparr = await call("PATCH", "/api/admin/integrations", {
      cookie: admin,
      body: {
        jellyfinUrl,
        jellyfinExternalUrl: jellyfinUrl,
        whisparrUrl,
        whisparrApiKey: whisparrKey,
        pathMappings: [
          { whisparrPrefix: "/data/whisparr", jellyfinPrefix: "/media" },
        ],
      },
    });
    assert.equal(saveWhisparr.status, 200, await saveWhisparr.clone().text());
    const originalEntry = whisparrMovies[0]!;
    const originalWhisparrLength = whisparrMovies.length;
    const originalItems = fx.items;
    // Two files, one per record of the pair: the shared file's Whisparr
    // identity becomes the merged-away record, the twin's file is filed
    // under the primary.
    const twinItem = {
      Id: LIBRARY_TWIN_ITEM,
      Name: "Bravo Movie",
      libraryId: MOVIES_LIB,
    };
    whisparrMovies[0] = {
      ...originalEntry,
      tpdbId: TPDB_MERGE_A,
      foreignId: `tpdbId:${TPDB_MERGE_A}`,
    };
    whisparrMovies.push({
      id: 413,
      title: "Bravo Movie",
      monitored: true,
      path: `/data/whisparr/${LIBRARY_TWIN_ITEM}.mkv`,
      hasFile: true,
      movieFileId: 7,
      sizeOnDisk: 500_000_000,
      added: "2026-09-12T12:00:00Z",
      tmdbId: 0,
      tpdbId: TPDB_MERGE_B,
      foreignId: `tpdbId:${TPDB_MERGE_B}`,
      itemType: "movie",
      statistics: { movieFileCount: 1, sizeOnDisk: 500_000_000 },
    });
    let merged = false;
    try {
      const tilesOf = async (): Promise<
        {
          id: string;
          name: string;
          catalog?: { provider: string; kind: string; id: string };
        }[]
      > => {
        const res = await call("GET", `/api/library?libraryId=${MOVIES_LIB}`, {
          cookie: admin,
        });
        assert.equal(res.status, 200, await res.clone().text());
        const page = (await res.json()) as {
          items: {
            id: string;
            name: string;
            catalog?: { provider: string; kind: string; id: string };
          }[];
        };
        return page.items;
      };
      resetMovieListCache();
      assert.equal(
        (await postMerge(admin, TPDB_MERGE_A, TPDB_MERGE_B)).status,
        201,
      );
      merged = true;
      // Order 1 — the bug's order: the alias-filed item comes first in the
      // Jellyfin list, yet the kept record's own file must win the tile.
      fx.items = [...originalItems, twinItem];
      resetMovieListCache();
      const aliasFirst = await tilesOf();
      assert.deepEqual(
        aliasFirst.map((tile) => tile.id),
        [LIBRARY_TWIN_ITEM],
      );
      assert.equal(aliasFirst[0]!.name, "Bravo Movie");
      assert.deepEqual(aliasFirst[0]!.catalog, {
        provider: "tpdb",
        kind: "movie",
        id: TPDB_MERGE_B,
      });

      // Order 2 — the kept record's file comes first: the same tile, and
      // the alias-filed file never joins it.
      fx.items = [twinItem, ...originalItems];
      resetMovieListCache();
      const keptFirst = await tilesOf();
      assert.deepEqual(
        keptFirst.map((tile) => tile.id),
        [LIBRARY_TWIN_ITEM],
      );
      assert.equal(keptFirst[0]!.name, "Bravo Movie");
      assert.deepEqual(keptFirst[0]!.catalog, {
        provider: "tpdb",
        kind: "movie",
        id: TPDB_MERGE_B,
      });
    } finally {
      // Leave the fixture rows, the merge state and the shared collection
      // cache exactly as later tests expect them.
      fx.items = originalItems;
      whisparrMovies[0] = originalEntry;
      whisparrMovies.length = originalWhisparrLength;
      if (merged) await unmerge(admin, TPDB_MERGE_A);
      resetMovieListCache();
      await call("GET", `/api/library/${ITEM_MOVIE}`, { cookie: admin });
      await call("PATCH", "/api/admin/integrations", {
        cookie: admin,
        body: {
          jellyfinUrl,
          jellyfinExternalUrl: jellyfinUrl,
          whisparrUrl: "",
        },
      });
    }
  });

  test("a merged pair split across Jellyfin pages serves one tile with the grouped total", async () => {
    await bootArmed();
    const admin = await loginAs("owner");
    // Whisparr + path mappings feed the library catalog enrichment.
    const saveWhisparr = await call("PATCH", "/api/admin/integrations", {
      cookie: admin,
      body: {
        jellyfinUrl,
        jellyfinExternalUrl: jellyfinUrl,
        whisparrUrl,
        whisparrApiKey: whisparrKey,
        pathMappings: [
          { whisparrPrefix: "/data/whisparr", jellyfinPrefix: "/media" },
        ],
      },
    });
    assert.equal(saveWhisparr.status, 200, await saveWhisparr.clone().text());
    const originalEntry = whisparrMovies[0]!;
    const originalWhisparrLength = whisparrMovies.length;
    const originalItems = fx.items;
    whisparrMovies[0] = {
      ...originalEntry,
      tpdbId: TPDB_MERGE_A,
      foreignId: `tpdbId:${TPDB_MERGE_A}`,
    };
    whisparrMovies.push({
      id: 414,
      title: "Bravo Movie",
      monitored: true,
      path: `/data/whisparr/${LIBRARY_TWIN_ITEM}.mkv`,
      hasFile: true,
      movieFileId: 8,
      sizeOnDisk: 500_000_000,
      added: "2026-09-13T12:00:00Z",
      tmdbId: 0,
      tpdbId: TPDB_MERGE_B,
      foreignId: `tpdbId:${TPDB_MERGE_B}`,
      itemType: "movie",
      statistics: { movieFileCount: 1, sizeOnDisk: 500_000_000 },
    });
    fx.items = [
      ...originalItems,
      { Id: LIBRARY_TWIN_ITEM, Name: "Bravo Movie", libraryId: MOVIES_LIB },
    ];
    let merged = false;
    try {
      const tilesAt = async (
        start: number,
      ): Promise<{ items: { id: string }[]; total: number }> => {
        // limit 1 puts the pair on different Jellyfin pages.
        const res = await call(
          "GET",
          `/api/library?libraryId=${MOVIES_LIB}&start=${start}&limit=1`,
          { cookie: admin },
        );
        assert.equal(res.status, 200, await res.clone().text());
        return (await res.json()) as {
          items: { id: string }[];
          total: number;
        };
      };
      resetMovieListCache();
      assert.equal(
        (await postMerge(admin, TPDB_MERGE_A, TPDB_MERGE_B)).status,
        201,
      );
      merged = true;
      resetMovieListCache();
      // One tile for the pair, the kept record's file, and the grouped
      // total counts it once.
      const first = await tilesAt(0);
      assert.deepEqual(
        first.items.map((tile) => tile.id),
        [LIBRARY_TWIN_ITEM],
      );
      assert.equal(first.total, 1, "the pair renders one grouped tile");
      // The collapsed-away row never replays on the next page.
      const next = await tilesAt(1);
      assert.deepEqual(
        next.items.map((tile) => tile.id),
        [],
      );
      assert.equal(next.total, 1);

      // Control: no merge active — the single-page path is unchanged.
      assert.equal((await unmerge(admin, TPDB_MERGE_A)).status, 200);
      merged = false;
      resetMovieListCache();
      const unmergedFirst = await tilesAt(0);
      assert.deepEqual(
        unmergedFirst.items.map((tile) => tile.id),
        [ITEM_MOVIE],
      );
      assert.equal(unmergedFirst.total, 2);
      const unmergedNext = await tilesAt(1);
      assert.deepEqual(
        unmergedNext.items.map((tile) => tile.id),
        [LIBRARY_TWIN_ITEM],
      );
      assert.equal(unmergedNext.total, 2);
    } finally {
      // Leave the fixture rows, the merge state and the shared collection
      // cache exactly as later tests expect them.
      fx.items = originalItems;
      whisparrMovies[0] = originalEntry;
      whisparrMovies.length = originalWhisparrLength;
      if (merged) await unmerge(admin, TPDB_MERGE_A);
      resetMovieListCache();
      await call("GET", `/api/library/${ITEM_MOVIE}`, { cookie: admin });
      await call("PATCH", "/api/admin/integrations", {
        cookie: admin,
        body: {
          jellyfinUrl,
          jellyfinExternalUrl: jellyfinUrl,
          whisparrUrl: "",
        },
      });
    }
  });

  // Shared rig for the merged-enumeration pins: Whisparr + path mappings
  // feed the library catalog enrichment, the original row's file is filed
  // under the merged-away record (A) and the twin's under the primary (B),
  // so grouping has a real pair to collapse. restore() leaves the fixture
  // rows, the merge state and the shared caches exactly as later tests
  // expect them (same discipline as the pins above).
  const armMergedEnumeration = async (
    admin: string,
    items: (typeof fx.items)[number][],
  ): Promise<{ merge: () => Promise<void>; restore: () => Promise<void> }> => {
    const saveWhisparr = await call("PATCH", "/api/admin/integrations", {
      cookie: admin,
      body: {
        jellyfinUrl,
        jellyfinExternalUrl: jellyfinUrl,
        whisparrUrl,
        whisparrApiKey: whisparrKey,
        pathMappings: [
          { whisparrPrefix: "/data/whisparr", jellyfinPrefix: "/media" },
        ],
      },
    });
    assert.equal(saveWhisparr.status, 200, await saveWhisparr.clone().text());
    const originalEntry = whisparrMovies[0]!;
    const originalWhisparrLength = whisparrMovies.length;
    const originalItems = fx.items;
    whisparrMovies[0] = {
      ...originalEntry,
      tpdbId: TPDB_MERGE_A,
      foreignId: `tpdbId:${TPDB_MERGE_A}`,
    };
    whisparrMovies.push({
      id: 416,
      title: "Bravo Movie",
      monitored: true,
      path: `/data/whisparr/${LIBRARY_TWIN_ITEM}.mkv`,
      hasFile: true,
      movieFileId: 10,
      sizeOnDisk: 500_000_000,
      added: "2026-09-15T12:00:00Z",
      tmdbId: 0,
      tpdbId: TPDB_MERGE_B,
      foreignId: `tpdbId:${TPDB_MERGE_B}`,
      itemType: "movie",
      statistics: { movieFileCount: 1, sizeOnDisk: 500_000_000 },
    });
    fx.items = items;
    let merged = false;
    const merge = async (): Promise<void> => {
      resetMovieListCache();
      assert.equal(
        (await postMerge(admin, TPDB_MERGE_A, TPDB_MERGE_B)).status,
        201,
      );
      merged = true;
      resetMovieListCache();
    };
    const restore = async (): Promise<void> => {
      fx.items = originalItems;
      whisparrMovies[0] = originalEntry;
      whisparrMovies.length = originalWhisparrLength;
      if (merged) await unmerge(admin, TPDB_MERGE_A);
      resetMovieListCache();
      await call("GET", `/api/library/${ITEM_MOVIE}`, { cookie: admin });
      await call("PATCH", "/api/admin/integrations", {
        cookie: admin,
        body: {
          jellyfinUrl,
          jellyfinExternalUrl: jellyfinUrl,
          whisparrUrl: "",
        },
      });
    };
    return { merge, restore };
  };

  test("a merged library page reads fixed chunks, not one walk per client page", async () => {
    // The old merge branch looped listLibraryItems with the client's page
    // size, and every loop step without a library re-walked from row 0, so
    // a 121-chunk library failed every page with pagination_too_deep and
    // small limits multiplied the reads. The enumeration reads MERGE_CHUNK
    // rows per library once, capped at the same 120-read ceiling, and the
    // page past the cap is a named partial instead of a refusal.
    await bootArmed();
    const admin = await loginAs("owner");
    const BULK_ROWS = 121 * 60;
    const bulk = Array.from({ length: BULK_ROWS }, (_, i) => ({
      Id: `${"c".repeat(28)}${i.toString(16).padStart(4, "0")}`,
      Name: `Bulk Movie ${String(i).padStart(5, "0")}`,
      libraryId: MOVIES_LIB,
    }));
    const { merge, restore } = await armMergedEnumeration(admin, [
      ...fx.items,
      { Id: LIBRARY_TWIN_ITEM, Name: "Bravo Movie", libraryId: MOVIES_LIB },
      ...bulk,
    ]);
    try {
      await merge();
      const readsBefore = fx.sweepHits;
      const res = await call("GET", "/api/library", { cookie: admin });
      assert.equal(res.status, 200, await res.clone().text());
      const walked = fx.sweepHits - readsBefore;
      const page = (await res.json()) as {
        items: { id: string }[];
        total: number;
        truncated?: true;
      };
      // Linear in N/60: at most one chunk read per 60 rows across the
      // grants; the old per-client-page walk needed thousands here.
      const chunks = Math.ceil(7263 / 60);
      assert.ok(
        walked <= chunks + 2,
        `expected at most ${chunks + 2} chunk reads, saw ${walked}`,
      );
      assert.ok(walked > 100, "expected the real enumeration, not a stub");
      // 121 chunks are needed and the walk stops at its 120-read cap: the
      // page answers from the rows read and names the cut.
      assert.equal(page.truncated, true);
      assert.equal(page.items.length, 24);
      // The pair collapsed inside the read rows to the kept record's tile.
      assert.equal(page.items[0]!.id, LIBRARY_TWIN_ITEM);
      assert.equal(page.total, 120 * 60 - 1);
      const ids = new Set(page.items.map((item) => item.id));
      assert.ok(!ids.has(ITEM_MOVIE), "the merged-away row left the page");
    } finally {
      await restore();
    }
  });

  test("limit=1 with a merge present reads the same chunks as limit=60", async () => {
    await bootArmed();
    const admin = await loginAs("owner");
    const { merge, restore } = await armMergedEnumeration(admin, [
      ...fx.items,
      { Id: LIBRARY_TWIN_ITEM, Name: "Bravo Movie", libraryId: MOVIES_LIB },
    ]);
    try {
      await merge();
      const readsAt = async (limit: number): Promise<number> => {
        const before = fx.sweepHits;
        const res = await call("GET", `/api/library?limit=${limit}`, {
          cookie: admin,
        });
        assert.equal(res.status, 200, await res.clone().text());
        await res.json();
        return fx.sweepHits - before;
      };
      // One MERGE_CHUNK read per granted library whatever the page asks
      // for; the client's limit only decides the served window.
      const oneByOne = await readsAt(1);
      const sixty = await readsAt(60);
      assert.equal(oneByOne, sixty);
      assert.equal(oneByOne, 2);
    } finally {
      await restore();
    }
  });

  test("availability walks the merge group: a file attributed to the merged-away id answers the kept record", async () => {
    await bootArmed();
    const admin = await loginAs("owner");
    const requester = await loginAs("member");
    // Whisparr + path mappings feed the availability verdict; earlier merge
    // tests leave it disconnected.
    const saveWhisparr = await call("PATCH", "/api/admin/integrations", {
      cookie: admin,
      body: {
        jellyfinUrl,
        jellyfinExternalUrl: jellyfinUrl,
        whisparrUrl,
        whisparrApiKey: whisparrKey,
        pathMappings: [
          { whisparrPrefix: "/data/whisparr", jellyfinPrefix: "/media" },
        ],
      },
    });
    assert.equal(saveWhisparr.status, 200, await saveWhisparr.clone().text());
    const originalEntry = whisparrMovies[0]!;
    let merged = false;
    try {
      // The file lives in Whisparr under the merged-away identity only: the
      // kept record has no Whisparr entry of its own and no acquisition
      // record, so the merge-group folder walk is the only path to the hint.
      whisparrMovies[0] = {
        ...originalEntry,
        tpdbId: TPDB_MERGE_A,
        foreignId: `tpdbId:${TPDB_MERGE_A}`,
      };
      resetMovieListCache();
      assert.equal(
        (await postMerge(admin, TPDB_MERGE_A, TPDB_MERGE_B)).status,
        201,
      );
      merged = true;
      resetMovieListCache();
      resetSweepCache();
      const available = await call(
        "GET",
        `/api/availability/tpdb/movie/${TPDB_MERGE_B}`,
        { cookie: requester },
      );
      assert.equal(available.status, 200, await available.clone().text());
      const availableBody = (await available.json()) as {
        outcome: string;
        item?: { id: string };
      };
      // The kept record reports the file-backed outcome the merged-away
      // record carries.
      assert.equal(availableBody.outcome, "available");
      assert.equal(availableBody.item?.id, ITEM_MOVIE);

      // Authorization stays per user: no granted libraries, no verdict.
      const denied = await call(
        "GET",
        `/api/availability/tpdb/movie/${TPDB_MERGE_B}`,
        { cookie: await loginAs("nogrants") },
      );
      const deniedBody = (await denied.json()) as { outcome: string };
      assert.equal(deniedBody.outcome, "denied");
    } finally {
      // Leave the integration state and the shared caches exactly as later
      // tests expect them: the same disconnect the library merge test
      // performs (the requests lifecycle test re-adds Whisparr itself).
      whisparrMovies[0] = originalEntry;
      if (merged) await unmerge(admin, TPDB_MERGE_A);
      resetMovieListCache();
      resetSweepCache();
      await call("PATCH", "/api/admin/integrations", {
        cookie: admin,
        body: {
          jellyfinUrl,
          jellyfinExternalUrl: jellyfinUrl,
          whisparrUrl: "",
        },
      });
    }
  });

  test("an imported acquisition on the kept record does not hide the twin's playable file", async () => {
    await bootArmed();
    const admin = await loginAs("owner");
    const requester = await loginAs("member");
    const saveWhisparr = await call("PATCH", "/api/admin/integrations", {
      cookie: admin,
      body: {
        jellyfinUrl,
        jellyfinExternalUrl: jellyfinUrl,
        whisparrUrl,
        whisparrApiKey: whisparrKey,
        pathMappings: [
          { whisparrPrefix: "/data/whisparr", jellyfinPrefix: "/media" },
        ],
      },
    });
    assert.equal(saveWhisparr.status, 200, await saveWhisparr.clone().text());
    const originalEntry = whisparrMovies[0]!;
    // The playable file lives in Whisparr under the merged-away identity.
    whisparrMovies[0] = {
      ...originalEntry,
      tpdbId: TPDB_MERGE_A,
      foreignId: `tpdbId:${TPDB_MERGE_A}`,
    };
    let merged = false;
    let requestId: string | undefined;
    try {
      // The kept record's acquisition is imported but Jellyfin has not
      // matched it: its observation names a path no library item backs, so
      // the kept record's own verdict is awaiting_scan.
      const req = await call("POST", "/api/requests", {
        cookie: requester,
        body: { media: { provider: "tpdb", kind: "movie", id: TPDB_MERGE_B } },
      });
      assert.equal(req.status, 201);
      const reqBody = (await req.json()) as { request: { id: string } };
      requestId = reqBody.request.id;
      await call("PATCH", `/api/requests/${requestId}`, {
        cookie: admin,
        body: { decision: "approved" },
      });
      const acq = getAcquisitionByReference({
        provider: "tpdb",
        kind: "movie",
        id: TPDB_MERGE_B,
      });
      assert.ok(acq);
      recordAcquisitionObservation(acq.id, {
        state: "imported",
        item: {
          whisparrId: 91,
          path: "/data/whisparr/unscanned.mkv",
          title: "Unscanned Movie",
        },
      });
      resetMovieListCache();
      assert.equal(
        (await postMerge(admin, TPDB_MERGE_A, TPDB_MERGE_B)).status,
        201,
      );
      merged = true;
      resetMovieListCache();
      resetSweepCache();
      const res = await call(
        "GET",
        `/api/availability/tpdb/movie/${TPDB_MERGE_B}`,
        { cookie: requester },
      );
      assert.equal(res.status, 200, await res.clone().text());
      const body = (await res.json()) as {
        outcome: string;
        item?: { id: string };
      };
      // The twin's playable file answers despite the kept record's own
      // awaiting_scan demotion: every group id is checked before a
      // negative verdict is selected.
      assert.equal(body.outcome, "available");
      assert.equal(body.item?.id, ITEM_MOVIE);
    } finally {
      whisparrMovies[0] = originalEntry;
      if (merged) await unmerge(admin, TPDB_MERGE_A);
      if (requestId) dropRequests([requestId]);
      resetMovieListCache();
      resetSweepCache();
      await call("PATCH", "/api/admin/integrations", {
        cookie: admin,
        body: {
          jellyfinUrl,
          jellyfinExternalUrl: jellyfinUrl,
          whisparrUrl: "",
        },
      });
    }
  });

  test("a denied library under the kept record does not hide the twin's playable file", async () => {
    await bootArmed();
    const admin = await loginAs("owner");
    const saveWhisparr = await call("PATCH", "/api/admin/integrations", {
      cookie: admin,
      body: {
        jellyfinUrl,
        jellyfinExternalUrl: jellyfinUrl,
        whisparrUrl,
        whisparrApiKey: whisparrKey,
        pathMappings: [
          { whisparrPrefix: "/data/whisparr", jellyfinPrefix: "/media" },
        ],
      },
    });
    assert.equal(saveWhisparr.status, 200, await saveWhisparr.clone().text());
    const originalEntry = whisparrMovies[0]!;
    // The playable file lives in Whisparr under the merged-away identity,
    // inside the library this viewer can play.
    whisparrMovies[0] = {
      ...originalEntry,
      tpdbId: TPDB_MERGE_A,
      foreignId: `tpdbId:${TPDB_MERGE_A}`,
    };
    // The kept record's file sits in the Shows library, which the member's
    // Velvarr grants exclude; the wider Jellyfin-side pool still lets the
    // sweep find it, so the kept record's own verdict is a real denial.
    fx.grants.set(MEMBER_ID, [MOVIES_LIB, SHOWS_LIB]);
    let merged = false;
    let requestId: string | undefined;
    try {
      const req = await call("POST", "/api/requests", {
        cookie: await loginAs("member"),
        body: { media: { provider: "tpdb", kind: "movie", id: TPDB_MERGE_B } },
      });
      assert.equal(req.status, 201);
      const reqBody = (await req.json()) as { request: { id: string } };
      requestId = reqBody.request.id;
      await call("PATCH", `/api/requests/${requestId}`, {
        cookie: admin,
        body: { decision: "approved" },
      });
      const acq = getAcquisitionByReference({
        provider: "tpdb",
        kind: "movie",
        id: TPDB_MERGE_B,
      });
      assert.ok(acq);
      recordAcquisitionObservation(acq.id, {
        state: "monitoring",
        item: {
          whisparrId: 92,
          path: `/data/whisparr/${ITEM_SHOW}.mkv`,
          title: "Beta Show",
        },
      });
      resetMovieListCache();
      assert.equal(
        (await postMerge(admin, TPDB_MERGE_A, TPDB_MERGE_B)).status,
        201,
      );
      merged = true;
      resetMovieListCache();
      resetSweepCache();
      const requester = await loginAs("member");
      const res = await call(
        "GET",
        `/api/availability/tpdb/movie/${TPDB_MERGE_B}`,
        { cookie: requester },
      );
      assert.equal(res.status, 200, await res.clone().text());
      const body = (await res.json()) as {
        outcome: string;
        item?: { id: string };
      };
      // The kept record's own verdict is denied (its file sits in a library
      // the viewer's grants exclude), but the twin's playable file in the
      // granted library answers: every group id is checked before a
      // negative verdict is selected.
      assert.equal(body.outcome, "available");
      assert.equal(body.item?.id, ITEM_MOVIE);

      // Authorization stays per user: an account with no granted libraries
      // is denied even though the group holds a playable file.
      const denied = await call(
        "GET",
        `/api/availability/tpdb/movie/${TPDB_MERGE_B}`,
        { cookie: await loginAs("nogrants") },
      );
      assert.equal(
        ((await denied.json()) as { outcome: string }).outcome,
        "denied",
      );
    } finally {
      fx.grants.set(MEMBER_ID, [MOVIES_LIB]);
      whisparrMovies[0] = originalEntry;
      if (merged) await unmerge(admin, TPDB_MERGE_A);
      if (requestId) dropRequests([requestId]);
      resetMovieListCache();
      resetSweepCache();
      await call("PATCH", "/api/admin/integrations", {
        cookie: admin,
        body: {
          jellyfinUrl,
          jellyfinExternalUrl: jellyfinUrl,
          whisparrUrl: "",
        },
      });
    }
  });
});

test("catalog artwork proxy: provider-only, no credentials, cacheable with revalidation", async () => {
  const target = encodeURIComponent(`${tpdbUrl}/fixture-artwork.png`);
  const anon = await call("GET", `/api/catalog/image?url=${target}`);
  assert.equal(anon.status, 401);

  // Non-provider hosts and credential-bearing URLs are rejected before fetch.
  await errorShape(
    await call(
      "GET",
      `/api/catalog/image?url=${encodeURIComponent("https://evil.example/art.png")}`,
      { cookie: member },
    ),
  );
  await errorShape(
    await call(
      "GET",
      `/api/catalog/image?url=${encodeURIComponent(
        "https://user:pass@cdn.theporndb.net/art.png",
      )}`,
      { cookie: member },
    ),
  );
  await errorShape(await call("GET", "/api/catalog/image", { cookie: member }));
  assert.equal(tpdbFx.imageAuth, "unset");

  const ok = await call("GET", `/api/catalog/image?url=${target}`, {
    cookie: member,
  });
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get("content-type") ?? "", /^image\//);
  assert.equal(ok.headers.get("cache-control"), "private, max-age=604800");
  assert.equal(ok.headers.get("x-content-type-options"), "nosniff");
  // A same-site sibling app's <img> carries the Strict session cookie; CORP
  // keeps its load/error from revealing whether the visitor is signed in.
  assert.equal(ok.headers.get("cross-origin-resource-policy"), "same-origin");
  assert.deepEqual(new Uint8Array(await ok.arrayBuffer()), PNG_1PX);
  const etag = ok.headers.get("etag");
  assert.match(etag ?? "", /^"/);
  // No Velvarr or provider credential reached the image host.
  assert.equal(tpdbFx.imageAuth, "");

  // A revalidation round trips to a body-less 304 instead of a refetch.
  const revalidate = await call("GET", `/api/catalog/image?url=${target}`, {
    cookie: member,
    headers: { "if-none-match": etag! },
  });
  assert.equal(revalidate.status, 304);
  assert.equal(revalidate.headers.get("etag"), etag);
  // The 304 refreshes the cached headers, so it carries CORP as well.
  assert.equal(
    revalidate.headers.get("cross-origin-resource-policy"),
    "same-origin",
  );
  assert.equal((await revalidate.arrayBuffer()).byteLength, 0);

  // A changed representation (different ETag) refetches in full.
  const stale = await call("GET", `/api/catalog/image?url=${target}`, {
    cookie: member,
    headers: { "if-none-match": '"stale"' },
  });
  assert.equal(stale.status, 200);
  assert.deepEqual(new Uint8Array(await stale.arrayBuffer()), PNG_1PX);

  // Studio logos are SVG upstream: active content served inert. It arrives
  // script-less by policy, cannot be embedded, and is never a document.
  const logo = await call(
    "GET",
    `/api/catalog/image?url=${encodeURIComponent(`${tpdbUrl}/studio-logo.svg`)}`,
    { cookie: member },
  );
  assert.equal(logo.status, 200);
  assert.equal(logo.headers.get("content-type"), "image/svg+xml");
  assert.equal(
    logo.headers.get("content-security-policy"),
    "default-src 'none'; style-src 'unsafe-inline'; sandbox",
  );
  assert.equal(logo.headers.get("content-disposition"), "attachment");
  assert.equal(logo.headers.get("x-content-type-options"), "nosniff");
});

test("catalog artwork proxy: query and non-image paths refused; misses charge, cached tiles stay free", async (t) => {
  resetRateBuckets();
  // Mock clock: no refill can land mid-test, so the boundary is exact.
  t.mock.timers.enable({ apis: ["Date"] });

  // A query string would vary the cache key while the fetch requests
  // origin+pathname only, so ?n=1, ?n=2, ... would each refetch the same
  // upstream path; stashdb.org is also the API host and /images/ its only
  // artwork path. The gate refuses both before any fetch: the fixture call
  // count below cannot move.
  const callsBefore = tpdbFx.calls;
  const varied = await call(
    "GET",
    `/api/catalog/image?url=${encodeURIComponent(
      `${tpdbUrl}/fixture-artwork.png?n=1`,
    )}`,
    { cookie: member },
  );
  assert.equal(varied.status, 400);
  assert.equal((await errorShape(varied, 400)).code, "invalid_artwork_url");
  await errorShape(
    await call(
      "GET",
      `/api/catalog/image?url=${encodeURIComponent(
        "https://stashdb.org/graphql",
      )}`,
      { cookie: member },
    ),
    400,
  );
  await errorShape(
    await call(
      "GET",
      `/api/catalog/image?url=${encodeURIComponent(
        "https://stashdb.org/not-images/x.jpg",
      )}`,
      { cookie: member },
    ),
    400,
  );
  assert.equal(tpdbFx.calls, callsBefore, "refused URLs must not fetch");

  // A fresh URL is an upstream miss and charges the account's artwork lane
  // once; every same-URL repeat is a cache hit and stays free even after the
  // lane is exhausted. A fresh path guarantees a miss: earlier tests
  // already cached /fixture-artwork.png in the process-wide artwork cache.
  const fresh = encodeURIComponent(`${tpdbUrl}/fixture-budget-miss.png`);
  const first = await call("GET", `/api/catalog/image?url=${fresh}`, {
    cookie: member,
  });
  assert.equal(first.status, 200);
  assert.equal(tpdbFx.calls, callsBefore + 1, "the miss fetched upstream");
  for (let i = 0; i < 5; i += 1) {
    const hit = await call("GET", `/api/catalog/image?url=${fresh}`, {
      cookie: member,
    });
    assert.equal(hit.status, 200, `cached request ${i + 1} must stay free`);
  }

  // Distinct URLs are upstream misses and spend the account's artwork lane,
  // never the dispatch bucket the API routes share: past RATE_BURST misses
  // a page's own API calls still pass (a cold discover or detail page must
  // not 429 itself mid-load), and after ARTWORK_BURST misses the next miss
  // answers 429 — a member session cannot loop this route into unbounded
  // provider fetches. A fresh path guarantees a miss: earlier tests already
  // cached /fixture-artwork.png in the process-wide artwork cache.
  for (let i = 0; i < RATE_BURST + 5; i += 1) {
    const miss = await call(
      "GET",
      `/api/catalog/image?url=${encodeURIComponent(
        `${tpdbUrl}/budget-miss-${i}.png`,
      )}`,
      { cookie: member },
    );
    assert.equal(miss.status, 200, `miss ${i + 1} must pass`);
  }
  const apiDuring = await call("GET", "/api/me", { cookie: member });
  assert.equal(apiDuring.status, 200, "artwork misses must not drain dispatch");
  for (let i = RATE_BURST + 5; i < ARTWORK_BURST - 1; i += 1) {
    const miss = await call(
      "GET",
      `/api/catalog/image?url=${encodeURIComponent(
        `${tpdbUrl}/budget-miss-${i}.png`,
      )}`,
      { cookie: member },
    );
    assert.equal(miss.status, 200, `miss ${i + 2} must pass`);
  }
  const drained = await call(
    "GET",
    `/api/catalog/image?url=${encodeURIComponent(
      `${tpdbUrl}/budget-miss-final.png`,
    )}`,
    { cookie: member },
  );
  assert.equal(drained.status, 429);
  assert.equal((await errorShape(drained, 429)).code, "rate_limited");
  // A drained artwork lane neither blocks a cache hit nor the dispatch lane.
  const hit = await call("GET", `/api/catalog/image?url=${fresh}`, {
    cookie: member,
  });
  assert.equal(hit.status, 200, "cached tiles stay free after the lane drains");
  const apiAfter = await call("GET", "/api/me", { cookie: member });
  assert.equal(apiAfter.status, 200, "dispatch survives a drained art lane");
});

test("tile URLs carry the artwork variant generation marker (VELV-207)", () => {
  const target = "https://image.tpdb.example/poster.jpg";
  // imgSrc in src/components/shared.tsx builds every provider tile through
  // catalogImageUrl: the v parameter is the variant generation, so a recipe
  // change also changes the browser cache key. v0.43.0 shipped the
  // marker-less URL and kept its pre-sharp bytes cached for up to a year.
  assert.equal(
    catalogImageUrl(target, 400),
    `/api/catalog/image?url=${encodeURIComponent(target)}&w=400&v=c`,
  );
  // No width rung: the passthrough bytes never depend on the variant
  // recipe, so the URL keeps the marker-less identity.
  assert.equal(
    catalogImageUrl(target),
    `/api/catalog/image?url=${encodeURIComponent(target)}`,
  );
});

test("catalog artwork width: ladder validation, variant headers, no-upscale passthrough, 304", async () => {
  resetRateBuckets();
  // A real resolvable source well above the ladder rung: the 400w request
  // must answer a true 400-px-wide WebP variant with immutable,
  // content-addressed caching.
  artworkSources.set(
    "/artwork-wide.png",
    await sharp({
      create: {
        width: 800,
        height: 1200,
        channels: 3,
        background: { r: 180, g: 40, b: 90 },
      },
    })
      .png()
      .toBuffer(),
  );
  const wide = encodeURIComponent(`${tpdbUrl}/artwork-wide.png`);
  const variant = await call("GET", `/api/catalog/image?url=${wide}&w=400`, {
    cookie: member,
  });
  assert.equal(variant.status, 200);
  assert.equal(variant.headers.get("content-type"), "image/webp");
  const meta = await sharp(Buffer.from(await variant.arrayBuffer())).metadata();
  assert.equal(meta.width, 400);
  assert.equal(meta.format, "webp");
  // The ETag is the variant file name: <sha256(source)>-<width>c. The
  // marker rides with the bytes: v0.43.0 ETagged different 400w bytes as
  // "<sha256>-<width>", and a browser that cached those bytes under
  // immutable cache-control never asked again (VELV-207).
  const variantEtag = variant.headers.get("etag");
  assert.match(variantEtag ?? "", /^"[0-9a-f]{64}-400c"$/);
  assert.doesNotMatch(variantEtag ?? "", /^"[0-9a-f]{64}-400"$/);
  assert.equal(
    variant.headers.get("cache-control"),
    "private, max-age=31536000, immutable",
  );
  assert.equal(
    variant.headers.get("cross-origin-resource-policy"),
    "same-origin",
  );
  assert.equal(variant.headers.get("x-content-type-options"), "nosniff");

  // The variant ETag revalidates to a body-less 304 that refreshes the
  // immutable cached headers.
  const revalidate = await call("GET", `/api/catalog/image?url=${wide}&w=400`, {
    cookie: member,
    headers: { "if-none-match": variantEtag! },
  });
  assert.equal(revalidate.status, 304);
  assert.equal(revalidate.headers.get("etag"), variantEtag);
  assert.equal(
    revalidate.headers.get("cache-control"),
    "private, max-age=31536000, immutable",
  );
  assert.equal((await revalidate.arrayBuffer()).byteLength, 0);

  // Off-ladder widths are bad queries, not upstream failures.
  const offLadder = await call("GET", `/api/catalog/image?url=${wide}&w=300`, {
    cookie: member,
  });
  assert.equal(offLadder.status, 400);
  assert.equal((await errorShape(offLadder)).code, "invalid_query");
  const notANumber = await call("GET", `/api/catalog/image?url=${wide}&w=abc`, {
    cookie: member,
  });
  assert.equal(notANumber.status, 400);
  assert.equal((await errorShape(notANumber)).code, "invalid_query");

  // The provider gate runs unchanged for width requests: a disallowed URL is
  // rejected before any fetch even with a valid width.
  const callsBefore = tpdbFx.calls;
  await errorShape(
    await call(
      "GET",
      `/api/catalog/image?url=${encodeURIComponent(
        "https://evil.example/art.png",
      )}&w=400`,
      { cookie: member },
    ),
  );
  assert.equal(tpdbFx.calls, callsBefore, "the gate must refuse before fetch");

  // Never upscale: a 1x1 source asked for 400px hands back the source bytes,
  // the source content type and today's revalidation headers.
  const small = encodeURIComponent(`${tpdbUrl}/artwork-small-1px.png`);
  const passthrough = await call(
    "GET",
    `/api/catalog/image?url=${small}&w=400`,
    { cookie: member },
  );
  assert.equal(passthrough.status, 200);
  assert.equal(passthrough.headers.get("content-type"), "image/png");
  assert.deepEqual(new Uint8Array(await passthrough.arrayBuffer()), PNG_1PX);
  assert.equal(
    passthrough.headers.get("cache-control"),
    "private, max-age=604800",
  );
  // The passthrough ETag hashes the source bytes, same as without `w`.
  const plain = await call("GET", `/api/catalog/image?url=${small}`, {
    cookie: member,
  });
  assert.equal(plain.status, 200);
  assert.equal(plain.headers.get("etag"), passthrough.headers.get("etag"));
});

test("catalog artwork width: cached passthrough preserves its index and skips expiry sweeps", async () => {
  resetRateBuckets();
  resetMetaCache();
  const indexDir = join(apiDataDir, "artwork", "index");
  const imageUrl = (name: string) => `${tpdbUrl}/artwork-warm-${name}.png`;
  const requestPath = (url: string) =>
    `/api/catalog/image?url=${encodeURIComponent(url)}&w=600`;
  const indexPath = (url: string) =>
    join(indexDir, createHash("sha256").update(url).digest("hex"));
  const readIndexSnapshot = (path: string) => {
    const fd = openSync(path, "r");
    try {
      return {
        mtimeMs: fstatSync(fd).mtimeMs,
        content: readFileSync(fd, "utf8"),
      };
    } finally {
      closeSync(fd);
    }
  };

  // Both entries come from authenticated width requests to the local fixture.
  const unrelatedUrl = imageUrl("expired");
  const unrelated = await call("GET", requestPath(unrelatedUrl), {
    cookie: member,
  });
  assert.equal(unrelated.status, 200);
  const unrelatedIndex = indexPath(unrelatedUrl);
  // The open replaces the old existsSync pin: a missing index fails here with
  // ENOENT, and open-then-open leaves no stat-then-use window on the path
  // (code scanning rule js/file-system-race).
  closeSync(openSync(unrelatedIndex, "r"));

  const sourceUrl = imageUrl("tiny");
  const callsBefore = tpdbFx.calls;
  const initial = await call("GET", requestPath(sourceUrl), { cookie: member });
  assert.equal(initial.status, 200);
  assert.equal(initial.headers.get("content-type"), "image/png");
  assert.deepEqual(new Uint8Array(await initial.arrayBuffer()), PNG_1PX);
  const etag = initial.headers.get("etag");
  assert.match(etag ?? "", /^"[A-Za-z0-9_-]{43}"$/);
  const sourceIndex = indexPath(sourceUrl);
  const indexContent = readIndexSnapshot(sourceIndex).content;
  assert.equal(
    etag,
    `"${Buffer.from(indexContent, "hex").toString("base64url")}"`,
  );
  assert.equal(
    existsSync(
      join(
        apiDataDir,
        "artwork",
        indexContent.slice(0, 2),
        `${indexContent}-600c.webp`,
      ),
    ),
    false,
    "a tiny source must not create a variant",
  );

  const fresh = new Date(Date.now() - 60 * 60_000);
  const sourceFd = openSync(sourceIndex, "r+");
  let freshMtime: number;
  try {
    futimesSync(sourceFd, fresh, fresh);
    freshMtime = fstatSync(sourceFd).mtimeMs;
  } finally {
    closeSync(sourceFd);
  }
  const expired = new Date(Date.now() - 25 * 60 * 60_000);
  const unrelatedFd = openSync(unrelatedIndex, "r+");
  try {
    futimesSync(unrelatedFd, expired, expired);
  } finally {
    closeSync(unrelatedFd);
  }

  for (let i = 0; i < 3; i += 1) {
    const cached = await call("GET", requestPath(sourceUrl), {
      cookie: member,
    });
    assert.equal(cached.status, 200);
    assert.equal(cached.headers.get("content-type"), "image/png");
    assert.deepEqual(new Uint8Array(await cached.arrayBuffer()), PNG_1PX);
    assert.equal(cached.headers.get("etag"), etag);
    assert.equal(
      tpdbFx.calls - callsBefore,
      1,
      "the source cache avoids fetches",
    );
    const cachedIndex = readIndexSnapshot(sourceIndex);
    assert.equal(cachedIndex.content, indexContent);
    assert.equal(
      cachedIndex.mtimeMs,
      freshMtime,
      "cached passthrough must not rewrite or refresh the index",
    );
    assert.ok(
      existsSync(unrelatedIndex),
      "cached passthrough must not sweep unrelated expired entries",
    );
  }

  // A new URL needs a real index write, which must still sweep expired entries.
  const newUrl = imageUrl("new");
  const written = await call("GET", requestPath(newUrl), { cookie: member });
  assert.equal(written.status, 200);
  assert.deepEqual(new Uint8Array(await written.arrayBuffer()), PNG_1PX);
  assert.ok(existsSync(indexPath(newUrl)));
  assert.equal(
    existsSync(unrelatedIndex),
    false,
    "an actual index write must sweep unrelated expired entries",
  );
});

test("catalog artwork width: an evicted variant regenerates over HTTP", async () => {
  resetRateBuckets();
  // Three distinct resolvable sources: each upstream path answers its own
  // bytes, so each 400w variant lands under its own content hash.
  for (const i of [1, 2, 3] as const) {
    artworkSources.set(
      `/artwork-evict-${i}.png`,
      await sharp({
        create: {
          width: 700 + i * 10,
          height: 900 + i * 10,
          channels: 3,
          background: { r: 30 * i, g: 90, b: 160 },
        },
      })
        .png()
        .toBuffer(),
    );
  }
  const variantUrl = (path: string) =>
    `/api/catalog/image?url=${encodeURIComponent(`${tpdbUrl}${path}`)}&w=400`;
  const first = await call("GET", variantUrl("/artwork-evict-1.png"), {
    cookie: member,
  });
  assert.equal(first.status, 200);
  const etag1 = first.headers.get("etag");
  assert.match(etag1 ?? "", /^"[0-9a-f]{64}-400c"$/);

  // Cap the store at zero spare bytes: the next variant write sweeps every
  // older entry except the one just written, evicting the first variant.
  setArtworkStoreBudgetForTest(0);
  try {
    const second = await call("GET", variantUrl("/artwork-evict-2.png"), {
      cookie: member,
    });
    assert.equal(second.status, 200);
    assert.ok(
      artworkStoreStateForTest().files <= 2,
      "the sweep must evict older entries",
    );
    // The evicted variant regenerates over HTTP: same URL, same content
    // hash, byte-identical immutable response — derived again, not served
    // from the evicted file.
    const regenerated = await call("GET", variantUrl("/artwork-evict-1.png"), {
      cookie: member,
    });
    assert.equal(regenerated.status, 200);
    assert.equal(regenerated.headers.get("content-type"), "image/webp");
    assert.equal(regenerated.headers.get("etag"), etag1);
    assert.deepEqual(
      new Uint8Array(await regenerated.arrayBuffer()),
      new Uint8Array(await first.arrayBuffer()),
    );
  } finally {
    setArtworkStoreBudgetForTest(null);
  }
});

test("catalog artwork proxy: URL spellings share one upstream fetch and index entry", async () => {
  resetRateBuckets();
  resetMetaCache();
  const indexDir = join(apiDataDir, "artwork", "index");
  const indexBefore = readdirSync(indexDir).length;
  const callsBefore = tpdbFx.calls;
  const dotted = await call(
    "GET",
    `/api/catalog/image?url=${encodeURIComponent(`${tpdbUrl}/a/./b.jpg`)}&w=400`,
    { cookie: member },
  );
  const plain = await call(
    "GET",
    `/api/catalog/image?url=${encodeURIComponent(`${tpdbUrl}/a/b.jpg`)}&w=400`,
    { cookie: member },
  );
  for (const response of [dotted, plain]) {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "image/png");
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), PNG_1PX);
  }
  assert.equal(dotted.headers.get("etag"), plain.headers.get("etag"));
  assert.equal(tpdbFx.calls - callsBefore, 1);
  assert.equal(readdirSync(indexDir).length - indexBefore, 1);

  // Without a width, only the source memory cache can avoid another fetch.
  const memory = await call(
    "GET",
    `/api/catalog/image?url=${encodeURIComponent(`${tpdbUrl}/a/step/../b.jpg`)}`,
    { cookie: member },
  );
  assert.equal(memory.status, 200);
  assert.deepEqual(new Uint8Array(await memory.arrayBuffer()), PNG_1PX);
  assert.equal(memory.headers.get("etag"), plain.headers.get("etag"));
  assert.equal(tpdbFx.calls - callsBefore, 1);
});

test("catalog artwork proxy: each index entry costs at least 4096 bytes", async () => {
  resetRateBuckets();
  const indexDir = join(apiDataDir, "artwork", "index");
  const indexBefore = readdirSync(indexDir).length;
  const storeBefore = artworkStoreStateForTest();
  const response = await call(
    "GET",
    `/api/catalog/image?url=${encodeURIComponent(`${tpdbUrl}/artwork-allocation.jpg`)}&w=400`,
    { cookie: member },
  );
  assert.equal(response.status, 200);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), PNG_1PX);
  assert.equal(readdirSync(indexDir).length - indexBefore, 1);
  const store = artworkStoreStateForTest();
  assert.equal(store.files - storeBefore.files, 1);
  const counted = store.bytes - storeBefore.bytes;
  assert.ok(
    counted >= 4096,
    `index file counted at ${counted} bytes, below one 4 KiB block`,
  );
});

test("catalog artwork proxy: concurrent URL spellings share one miss charge", async () => {
  resetRateBuckets();
  resetMetaCache();
  const indexDir = join(apiDataDir, "artwork", "index");
  const indexBefore = readdirSync(indexDir).length;
  const callsBefore = tpdbFx.calls;
  let charges = 0;
  const onMiss = () => {
    charges += 1;
    chargeRateBudget(MEMBER_ID, "artwork");
  };
  // Direct calls enter the source cache before either network read resolves.
  const [dotted, plain] = await Promise.all([
    fetchProviderArtwork(`${tpdbUrl}/concurrent/a/./b.jpg`, {
      width: 400,
      onMiss,
    }),
    fetchProviderArtwork(`${tpdbUrl}/concurrent/a/b.jpg`, {
      width: 400,
      onMiss,
    }),
  ]);
  assert.equal(charges, 1);
  assert.equal(tpdbFx.calls - callsBefore, 1);
  assert.equal(readdirSync(indexDir).length - indexBefore, 1);
  for (const result of [dotted, plain]) {
    assert.equal(result.contentType, "image/png");
    assert.deepEqual(result.bytes, PNG_1PX);
  }
  const memory = await fetchProviderArtwork(
    `${tpdbUrl}/concurrent/a/step/../b.jpg`,
    { onMiss },
  );
  assert.deepEqual(memory.bytes, PNG_1PX);
  assert.equal(charges, 1);
  assert.equal(tpdbFx.calls - callsBefore, 1);
});

test("catalog artwork proxy: another URL spelling reads the disk variant after a memory reset", async () => {
  resetRateBuckets();
  resetMetaCache();
  artworkSources.set(
    "/artwork-disk/a/b.jpg",
    await sharp({
      create: {
        width: 810,
        height: 1210,
        channels: 3,
        background: { r: 43, g: 91, b: 177 },
      },
    })
      .png()
      .toBuffer(),
  );
  const indexDir = join(apiDataDir, "artwork", "index");
  const indexBefore = readdirSync(indexDir).length;
  const callsBefore = tpdbFx.calls;
  const first = await call(
    "GET",
    `/api/catalog/image?url=${encodeURIComponent(`${tpdbUrl}/artwork-disk/a/./b.jpg`)}&w=400`,
    { cookie: member },
  );
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("content-type"), "image/webp");
  const bytes = Buffer.from(await first.arrayBuffer());
  // 810x1210 is a bit wider than 2:3: the 600 px cover height binds.
  const meta = await sharp(bytes).metadata();
  assert.deepEqual([meta.width, meta.height], [402, 600]);
  assert.equal(tpdbFx.calls - callsBefore, 1);
  resetMetaCache();
  const stored = await call(
    "GET",
    `/api/catalog/image?url=${encodeURIComponent(`${tpdbUrl}/artwork-disk/a/step/../b.jpg?#`)}&w=400`,
    { cookie: member },
  );
  assert.equal(stored.status, 200);
  assert.equal(stored.headers.get("content-type"), "image/webp");
  assert.equal(stored.headers.get("etag"), first.headers.get("etag"));
  assert.equal(
    stored.headers.get("cache-control"),
    "private, max-age=31536000, immutable",
  );
  assert.deepEqual(Buffer.from(await stored.arrayBuffer()), bytes);
  assert.equal(tpdbFx.calls - callsBefore, 1);
  assert.equal(readdirSync(indexDir).length - indexBefore, 1);
});

test("catalog artwork proxy: generated equivalent URL spellings share source and index identity", async () => {
  const archiveDir = testTempDir("velvarr-artwork-property-index-");
  let sample = 0;
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.constantFrom("./", "step/../", "./step/../"), {
        minLength: 1,
        maxLength: 8,
      }),
      fc.constantFrom("", "?", "#", "?#"),
      async (segments, suffix) => {
        resetRateBuckets();
        resetMetaCache();
        // A fresh path also keeps replay and shrink attempts independent.
        const base = `${tpdbUrl}/artwork-property-${sample++}/a/`;
        const canonical = `${base}b.jpg`;
        const alternate = `${base}${segments.join("")}b.jpg${suffix}`;
        const indexDir = join(apiDataDir, "artwork", "index");
        const indexBefore = readdirSync(indexDir).length;
        const storeBefore = artworkStoreStateForTest();
        const callsBefore = tpdbFx.calls;
        for (const url of [alternate, canonical]) {
          const response = await call(
            "GET",
            `/api/catalog/image?url=${encodeURIComponent(url)}&w=400`,
            { cookie: member },
          );
          assert.equal(response.status, 200);
          assert.equal(response.headers.get("content-type"), "image/png");
          assert.deepEqual(
            new Uint8Array(await response.arrayBuffer()),
            PNG_1PX,
          );
        }
        const memory = await call(
          "GET",
          `/api/catalog/image?url=${encodeURIComponent(`${base}./b.jpg#`)}`,
          { cookie: member },
        );
        assert.equal(memory.status, 200);
        assert.deepEqual(new Uint8Array(await memory.arrayBuffer()), PNG_1PX);
        assert.equal(tpdbFx.calls - callsBefore, 1);
        assert.equal(readdirSync(indexDir).length - indexBefore, 1);
        assert.ok(artworkStoreStateForTest().bytes - storeBefore.bytes >= 4096);
        // Retain each sample outside the active store after all assertions pass.
        // Later samples need no prior index, so their scans stay bounded.
        const indexKey = createHash("sha256").update(canonical).digest("hex");
        renameSync(join(indexDir, indexKey), join(archiveDir, indexKey));
      },
    ),
    { examples: [[["./"], ""]] },
  );
});

test("requests: lifecycle, autoApprove, privacy, roles, origin", async () => {
  // Re-establish Whisparr (removed by the rotation test) with delivery settings.
  const readd = await call("PATCH", "/api/admin/integrations", {
    cookie: owner,
    body: {
      jellyfinUrl,
      jellyfinExternalUrl: jellyfinUrl,
      whisparrUrl,
      whisparrApiKey: whisparrKey,
      delivery: {
        enabled: true,
        rootFolderPath: "/movies",
        qualityProfileId: 1,
        searchOnAdd: true,
      },
      pathMappings: [
        { whisparrPrefix: "/data/whisparr", jellyfinPrefix: "/media" },
      ],
    },
  });
  if (readd.status !== 200) console.error("READDBODY", await readd.text());
  assert.equal(readd.status, 200);
  const shape = (await readd.json()) as {
    whisparr: {
      delivery: { enabled: boolean; rootFolderPath: string } | null;
      pathMappings: { whisparrPrefix: string }[];
    };
  };
  assert.equal(shape.whisparr.delivery?.enabled, true);
  assert.equal(shape.whisparr.delivery?.rootFolderPath, "/movies");
  assert.deepEqual(shape.whisparr.pathMappings, [
    { whisparrPrefix: "/data/whisparr", jellyfinPrefix: "/media" },
  ]);

  // Delivery validation: enabled requires a root folder; ids must be positive.
  await errorShape(
    await call("PATCH", "/api/admin/integrations", {
      cookie: owner,
      body: {
        jellyfinUrl,
        jellyfinExternalUrl: jellyfinUrl,
        delivery: {
          enabled: true,
          rootFolderPath: "",
          qualityProfileId: 1,
          searchOnAdd: true,
        },
      },
    }),
  );
  await errorShape(
    await call("PATCH", "/api/admin/integrations", {
      cookie: owner,
      body: {
        jellyfinUrl,
        jellyfinExternalUrl: jellyfinUrl,
        delivery: {
          enabled: true,
          rootFolderPath: "/movies",
          qualityProfileId: 0,
          searchOnAdd: true,
        },
      },
    }),
  );

  // A path mapping needs both prefixes; an empty one is rejected by the
  // request layer (`invalid_field`) before the storage guard ever sees it.
  const badMapping = await errorShape(
    await call("PATCH", "/api/admin/integrations", {
      cookie: owner,
      body: {
        jellyfinUrl,
        jellyfinExternalUrl: jellyfinUrl,
        pathMappings: [{ whisparrPrefix: "", jellyfinPrefix: "/media" }],
      },
    }),
  );
  assert.equal(badMapping.code, "invalid_field");

  // Delivery settings cannot outlive the Whisparr connection they configure:
  // removing Whisparr in the same body that sets delivery is rejected, and
  // the stored delivery settings survive the rejection.
  await errorShape(
    await call("PATCH", "/api/admin/integrations", {
      cookie: owner,
      body: {
        jellyfinUrl,
        jellyfinExternalUrl: jellyfinUrl,
        whisparrUrl: "",
        delivery: {
          enabled: true,
          rootFolderPath: "/movies",
          qualityProfileId: 1,
          searchOnAdd: true,
        },
      },
    }),
  );
  const stillSet = await call("GET", "/api/admin/integrations", {
    cookie: owner,
  });
  const kept = (await stillSet.json()) as {
    whisparr: { delivery: { rootFolderPath: string } | null } | null;
  };
  assert.equal(kept.whisparr?.delivery?.rootFolderPath, "/movies");

  // Real provider verification on the admin surface; unconfigured stays honest.
  const providers = await call("GET", "/api/admin/providers", {
    cookie: owner,
  });
  assert.equal(providers.status, 200);
  const providersBody = (await providers.json()) as {
    providers: {
      provider: string;
      configured: boolean;
      verified?: boolean;
      account?: string;
    }[];
  };
  const tpdb = providersBody.providers.find((p) => p.provider === "tpdb");
  assert.equal(tpdb?.configured, true);
  assert.equal(tpdb?.verified, true);
  assert.equal(tpdb?.account, "Fixture TPDB");
  const stashdb = providersBody.providers.find((p) => p.provider === "stashdb");
  assert.equal(stashdb?.configured, false);
  assert.equal((await call("GET", "/api/admin/providers")).status, 401);

  // Per-provider checks: each provider reports alone.
  const stashOne = await call("GET", "/api/admin/providers/stashdb", {
    cookie: owner,
  });
  assert.equal(stashOne.status, 200);
  assert.deepEqual(await stashOne.json(), {
    provider: "stashdb",
    configured: false,
  });
  const tpdbOne = await call("GET", "/api/admin/providers/tpdb", {
    cookie: owner,
  });
  assert.equal(tpdbOne.status, 200);
  assert.deepEqual(await tpdbOne.json(), {
    provider: "tpdb",
    configured: true,
    verified: true,
    account: "Fixture TPDB",
  });
  await errorShape(await call("GET", "/api/admin/providers/tpdb"), 401);
  await errorShape(
    await call("GET", "/api/admin/providers/tpdb", { cookie: member }),
    403,
  );

  // Unauthenticated and cross-origin mutations are rejected.
  const media = { provider: "tpdb", kind: "movie", id: TPDB_MOVIE };
  assert.equal(
    (await call("POST", "/api/requests", { body: { media } })).status,
    401,
  );
  await errorShape(
    await call("POST", "/api/requests", {
      origin: null,
      cookie: member,
      body: { media },
    }),
    403,
  );

  // Forged payloads: only the server-validated reference is stored.
  await errorShape(
    await call("POST", "/api/requests", {
      cookie: member,
      body: { media: { provider: "tpdb", kind: "movie", id: "not-a-uuid" } },
    }),
  );
  await errorShape(
    await call("POST", "/api/requests", {
      cookie: member,
      body: {
        media: { provider: "tpdb", kind: "performer", id: TPDB_PERFORMER },
      },
    }),
  );

  // Plain requester: 201 pending.
  const created = await call("POST", "/api/requests", {
    cookie: member,
    body: { media },
  });
  assert.equal(created.status, 201);
  const createdBody = (await created.json()) as {
    request: { id: string; decision: string };
    autoApproved?: boolean;
  };
  assert.equal(createdBody.request.decision, "pending");
  assert.equal(createdBody.autoApproved, undefined);
  const memberRequestId = createdBody.request.id;

  // Duplicate active intent is an honest 409.
  const dup = await call("POST", "/api/requests", {
    cookie: member,
    body: { media },
  });
  assert.equal(dup.status, 409);
  assert.equal(
    ((await dup.json()) as { error: { code: string } }).error.code,
    "request_exists",
  );

  // Whisparr has no metadata source for a TPDB scene: refused at the click,
  // never filed as a request that can only fail in the worker.
  const undeliverable = await call("POST", "/api/requests", {
    cookie: member,
    body: {
      media: { provider: "tpdb", kind: "scene", id: TPDB_MOVIE2 },
    },
  });
  const undeliverableError = await errorShape(undeliverable, 400);
  assert.equal(undeliverable.status, 400);
  assert.equal(undeliverableError.code, "invalid_reference");

  // member2 (no grant yet): own request stays pending.
  const m2 = member2; // live session from the identity test above.
  const m2Created = await call("POST", "/api/requests", {
    cookie: m2,
    body: { media: { provider: "tpdb", kind: "movie", id: TPDB_MOVIE2 } },
  });
  assert.equal(m2Created.status, 201);
  const m2RequestId = ((await m2Created.json()) as { request: { id: string } })
    .request.id;

  // Role enforcement: requesters cannot decide, own or foreign.
  await errorShape(
    await call("PATCH", `/api/requests/${memberRequestId}`, {
      cookie: member,
      body: { decision: "approved" },
    }),
    403,
  );
  await errorShape(
    await call("PATCH", `/api/requests/${memberRequestId}`, {
      cookie: m2,
      body: { decision: "approved" },
    }),
    403,
  );

  // Privacy: member2 sees only their own list entry — and no requestedBy
  // echo of their own name (requester lists never carry it).
  const m2List = await call("GET", "/api/requests", { cookie: m2 });
  const m2Body = (await m2List.json()) as {
    requests: Record<string, unknown>[];
    nextCursor: string | null;
    pendingApprovals: number;
  };
  const m2Rows = m2Body.requests;
  assert.deepEqual(
    m2Rows.map((r) => r.id),
    [m2RequestId],
  );
  assert.ok(m2Rows.every((r) => !("requestedBy" in r)));
  // One page holds the whole short history, and a plain requester decides
  // nothing, so the badge count is zero even with an own pending row.
  assert.equal(m2Body.nextCursor, null);
  assert.equal(m2Body.pendingApprovals, 0);
  // The owner (staff) sees all requests, with the requester's display name
  // attached to every row — including rows they did not create.
  const ownerRows = (
    (await (await call("GET", "/api/requests", { cookie: owner })).json()) as {
      requests: { id: string; requestedBy?: string }[];
    }
  ).requests;
  const ownerIds = ownerRows.map((r) => r.id);
  assert.ok(ownerIds.includes(memberRequestId));
  assert.ok(ownerIds.includes(m2RequestId));
  assert.equal(
    ownerRows.find((r) => r.id === memberRequestId)?.requestedBy,
    "member",
  );
  assert.equal(
    ownerRows.find((r) => r.id === m2RequestId)?.requestedBy,
    "member2",
  );

  // Detail: the caller's own decision only; no acquisition before approval.
  const detailForMember = await call(
    "GET",
    `/api/catalog/tpdb/movie/${TPDB_MOVIE}`,
    { cookie: member },
  );
  const detailMemberBody = (await detailForMember.json()) as {
    myRequest: { decision: string } | null;
    acquisition: { state: string } | null;
  };
  assert.equal(detailMemberBody.myRequest?.decision, "pending");
  assert.equal(detailMemberBody.acquisition, null);
  const detailForM2 = await call(
    "GET",
    `/api/catalog/tpdb/movie/${TPDB_MOVIE}`,
    { cookie: m2 },
  );
  assert.equal(
    ((await detailForM2.json()) as { myRequest: unknown }).myRequest,
    null,
  );

  // Owner approves: shared acquisition state visible to both viewers, while
  // myRequest stays per-user.
  const approve = await call("PATCH", `/api/requests/${memberRequestId}`, {
    cookie: owner,
    body: { decision: "approved" },
  });
  assert.equal(approve.status, 200);
  const afterBody = (await (
    await call("GET", `/api/catalog/tpdb/movie/${TPDB_MOVIE}`, {
      cookie: member,
    })
  ).json()) as {
    myRequest: { decision: string } | null;
    acquisition: { state: string } | null;
  };
  assert.equal(afterBody.myRequest?.decision, "approved");
  assert.equal(afterBody.acquisition?.state, "unsent");
  const sharedForM2 = (await (
    await call("GET", `/api/catalog/tpdb/movie/${TPDB_MOVIE}`, { cookie: m2 })
  ).json()) as { acquisition: { state: string } | null };
  assert.equal(sharedForM2.acquisition?.state, "unsent");

  // A second, still-pending request for the viewer (uniqueness is per-user,
  // so m2's row on the same movie does not collide) keeps the non-approved
  // side of member's list non-empty: the approved movie is the only other row.
  const memberPending = await call("POST", "/api/requests", {
    cookie: member,
    body: { media: { provider: "tpdb", kind: "movie", id: TPDB_MOVIE2 } },
  });
  assert.equal(memberPending.status, 201);
  const memberPendingBody = (await memberPending.json()) as {
    request: { id: string };
  };
  const memberPendingId = memberPendingBody.request.id;

  // The requests LIST carries the shared acquisition state on approved rows
  // only: the requester can watch progress without another user's history.
  const listed = (await (
    await call("GET", "/api/requests", { cookie: member })
  ).json()) as {
    requests: {
      id: string;
      decision: string;
      acquisition?: { state: string } | null;
    }[];
  };
  // Requester list: acquisition facts yes, requester names no.
  assert.ok(listed.requests.every((r) => !("requestedBy" in r)));
  const approvedRow = listed.requests.find((r) => r.decision === "approved");
  assert.equal(approvedRow?.acquisition?.state, "unsent");
  // Non-approved rows return unchanged: exactly the pending row, by id,
  // and it carries no acquisition field at all.
  const nonApproved = listed.requests.filter((r) => r.decision !== "approved");
  assert.deepEqual(
    nonApproved.map((r) => r.id),
    [memberPendingId],
  );
  assert.ok(nonApproved.every((r) => !("acquisition" in r)));

  // Owner declines member2's pending request.
  const decline = await call("PATCH", `/api/requests/${m2RequestId}`, {
    cookie: owner,
    body: { decision: "declined" },
  });
  assert.equal(decline.status, 200);
  assert.equal(
    ((await decline.json()) as { request: { decision: string } }).request
      .decision,
    "declined",
  );

  // Cancel: own pending only; a foreign cancel is a bare 404 with no leak.
  const m2Second = await call("POST", "/api/requests", {
    cookie: m2,
    body: { media: { provider: "tpdb", kind: "movie", id: TPDB_MOVIE2 } },
  });
  assert.equal(m2Second.status, 201);
  const m2SecondId = ((await m2Second.json()) as { request: { id: string } })
    .request.id;
  const foreignCancel = await call("PATCH", `/api/requests/${m2SecondId}`, {
    cookie: member,
    body: { decision: "cancelled" },
  });
  assert.equal(foreignCancel.status, 404);
  assert.equal(
    ((await foreignCancel.json()) as { error: { code: string } }).error.code,
    "request_not_found",
  );
  assert.equal(
    (
      await call("PATCH", `/api/requests/${m2SecondId}`, {
        cookie: m2,
        body: { decision: "cancelled" },
      })
    ).status,
    200,
  );
  // Storage allows cancelling pending|approved; cancelling an already
  // cancelled request is the faithful 409.
  const cancelAgain = await call("PATCH", `/api/requests/${m2SecondId}`, {
    cookie: m2,
    body: { decision: "cancelled" },
  });
  assert.equal(cancelAgain.status, 409);
  assert.equal(
    ((await cancelAgain.json()) as { error: { code: string } }).error.code,
    "request_not_cancellable",
  );
  await errorShape(
    await call("PATCH", `/api/requests/${memberRequestId}`, {
      cookie: owner,
      body: { decision: "nope" },
    }),
  );
  assert.equal(
    (
      await call("PATCH", `/api/requests/${memberRequestId}`, {
        body: { decision: "approved" },
      })
    ).status,
    401,
  );
  await errorShape(
    await call("PATCH", `/api/requests/${memberRequestId}`, {
      origin: "https://evil.example",
      cookie: owner,
      body: { decision: "declined" },
    }),
    403,
  );
  // A terminal decision (decline, cancel) never blocks re-requesting: the
  // detail vacates the myRequest slot (button re-offered) and a fresh POST
  // creates a new pending row instead of 409. m2's TPDB_MOVIE request was
  // declined above; the provider fixture serves that movie's detail.
  const afterDecline = (await (
    await call("GET", `/api/catalog/tpdb/movie/${TPDB_MOVIE}`, { cookie: m2 })
  ).json()) as { myRequest: unknown };
  assert.equal(afterDecline.myRequest, null);
  const reRequest = await call("POST", "/api/requests", {
    cookie: m2,
    body: { media: { provider: "tpdb", kind: "movie", id: TPDB_MOVIE } },
  });
  assert.equal(reRequest.status, 201);
  assert.equal(
    ((await reRequest.json()) as { request: { decision: string } }).request
      .decision,
    "pending",
  );

  // autoApprove grant: the request auto-decides approved and enqueues work.
  // Uses the nogrants account: a grant change revokes the target's sessions
  // by design, so a fresh login is part of the flow.
  const grant = await call("PATCH", `/api/admin/users/${NOGRANT_ID}`, {
    cookie: owner,
    body: {
      enabled: true,
      role: "requester",
      libraryIds: [],
      autoApprove: true,
    },
  });
  assert.equal(grant.status, 200);
  assert.equal(
    ((await grant.json()) as { account: { autoApprove: boolean } }).account
      .autoApprove,
    true,
  );
  // The autoApprove PATCH above revoked this account's earlier session by
  // design (any grant change drops sessions), so the login lives here and
  // every later nogrants call site reuses the cookie.
  const autoCookie = (nogrants = await loginAs("nogrants"));
  const auto = await call("POST", "/api/requests", {
    cookie: autoCookie,
    body: { media: { provider: "tpdb", kind: "movie", id: TPDB_MOVIE3 } },
  });
  assert.equal(auto.status, 201);
  const autoBody = (await auto.json()) as {
    request: { decision: string };
    autoApproved: boolean;
  };
  assert.equal(autoBody.autoApproved, true);
  assert.equal(autoBody.request.decision, "approved");
  assert.ok(
    getAcquisitionByReference({
      provider: "tpdb",
      kind: "movie",
      id: TPDB_MOVIE3,
    }),
  );
});

test("GET /api/admin/rate-limits: admin-only snapshot of budgets and activity", async () => {
  await boot();
  const owner = await loginAs("owner");
  const member = await loginAs("member");
  const res = await call("GET", "/api/admin/rate-limits", { cookie: owner });
  assert.equal(res.status, 200);
  const body = (await res.json()) as RateLimitsSnapshot;
  assert.deepEqual(
    body.budgets.map((b) => b.id),
    ["tpdb-api", "tpdb-artwork", "stashdb"],
  );
  assert.deepEqual(
    body.activity.map((a) => a.service),
    [...UPSTREAM_ACTIVITY_SERVICES],
  );
  const denied = await call("GET", "/api/admin/rate-limits", {
    cookie: member,
  });
  assert.equal(denied.status, 403);
  await errorShape(denied, 403);
});

test("availability: distinct verdicts under the caller's own token", async () => {
  await boot();
  const member = await loginAs("member");
  const owner = await loginAs("owner");
  const nogrants = await loginAs("nogrants");
  assert.equal(
    (await call("GET", `/api/availability/tpdb/movie/${TPDB_MOVIE}`)).status,
    401,
  );

  // Approvals belong to this test: every verdict reads an acquisition the
  // test filed and approved itself, on its own movie id where an
  // observation would otherwise merge into another test's row.
  const approve = async (id: string) => {
    const req = await call("POST", "/api/requests", {
      cookie: member,
      body: { media: { provider: "tpdb", kind: "movie", id } },
    });
    assert.equal(req.status, 201, id);
    const reqBody = (await req.json()) as { request: { id: string } };
    await call("PATCH", `/api/requests/${reqBody.request.id}`, {
      cookie: owner,
      body: { decision: "approved" },
    });
    const acquired = getAcquisitionByReference({
      provider: "tpdb",
      kind: "movie",
      id,
    });
    assert.ok(acquired, id);
    return acquired;
  };

  // Worker-equivalent: persist observed Whisparr facts on the test's own
  // acquisition; the availability route must read them, never call Whisparr.
  const acq = await approve(TPDB_MOVIE_AVAIL);
  recordAcquisitionObservation(acq.id, {
    state: "monitoring",
    item: {
      whisparrId: 77,
      path: `/media/${ITEM_MOVIE}.mkv`,
      title: "Alpha Movie",
    },
  });

  // available: exact path correspondence, granted library, playable source.
  const available = await call(
    "GET",
    `/api/availability/tpdb/movie/${TPDB_MOVIE_AVAIL}`,
    { cookie: member },
  );
  assert.equal(available.status, 200);
  const availableBody = (await available.json()) as {
    outcome: string;
    item?: { id: string };
  };
  assert.equal(availableBody.outcome, "available");
  assert.equal(availableBody.item?.id, ITEM_MOVIE);

  // denied: no granted libraries for this caller.
  fx.grants.set(NOGRANT_ID, []);
  const denied = await call(
    "GET",
    `/api/availability/tpdb/movie/${TPDB_MOVIE_AVAIL}`,
    { cookie: nogrants },
  );
  assert.equal(
    ((await denied.json()) as { outcome: string }).outcome,
    "denied",
  );

  // ambiguous: title-only similarity is never upgraded to a guess.
  const acq3 = await approve(TPDB_MOVIE3);
  recordAcquisitionObservation(acq3.id, {
    state: "monitoring",
    item: { title: "Alpha Movie" },
  });
  const ambiguous = await call(
    "GET",
    `/api/availability/tpdb/movie/${TPDB_MOVIE3}`,
    { cookie: member },
  );
  assert.equal(
    ((await ambiguous.json()) as { outcome: string }).outcome,
    "ambiguous",
  );

  // missing: known identity, nothing on the media server.
  await approve(TPDB_MOVIE4);
  const missing = await call(
    "GET",
    `/api/availability/tpdb/movie/${TPDB_MOVIE4}`,
    { cookie: member },
  );
  assert.equal(
    ((await missing.json()) as { outcome: string }).outcome,
    "missing",
  );

  // unavailable: an upstream failure is never reported as missing.
  // Forget any cached sweep so the armed fixture failure actually surfaces.
  resetSweepCache();
  fx.fail.items = 1;
  const unavailable = await call(
    "GET",
    `/api/availability/tpdb/movie/${TPDB_MOVIE4}`,
    { cookie: member },
  );
  assert.equal(
    ((await unavailable.json()) as { outcome: string }).outcome,
    "unavailable",
  );

  // Performers are not requestable/available media.
  await errorShape(
    await call("GET", `/api/availability/tpdb/performer/${TPDB_PERFORMER}`, {
      cookie: member,
    }),
  );
});

test("availability: a title grabbed in Whisparr directly is matched through Whisparr's folder", async () => {
  // No Velvarr request exists for this id, so no acquisition carries a path:
  // the folder must come from Whisparr's own list (the reported "Request
  // this title" on a scene that was already in the library).
  await boot();
  const member = await loginAs("member");
  fx.fail.items = 0;
  const DIRECT = "7a1b2c3d-1111-4222-8333-0000000d1a1c";
  const UNKNOWN = "7a1b2c3d-1111-4222-8333-0000000d1a1d";
  // Written out in full: other tests swap whisparrMovies[0] in and out.
  whisparrMovies.push({
    id: 499,
    title: "Grabbed Directly",
    monitored: true,
    path: `/data/whisparr/${ITEM_MOVIE}.mkv`,
    hasFile: true,
    movieFileId: 9,
    sizeOnDisk: 1,
    added: "2026-11-19T12:00:00Z",
    tmdbId: 0,
    tpdbId: DIRECT,
    foreignId: `tpdbId:${DIRECT}`,
    itemType: "movie",
    statistics: { movieFileCount: 1, sizeOnDisk: 1 },
  });
  // Restore exactly what this test changes, so later tests see the same
  // Whisparr settings.
  const before = (
    (await (
      await call("GET", "/api/admin/integrations", { cookie: owner })
    ).json()) as {
      whisparr: { url: string; pathMappings: unknown[] } | null;
    }
  ).whisparr;
  const save = (url: string, pathMappings: unknown[]) =>
    call("PATCH", "/api/admin/integrations", {
      cookie: owner,
      body: {
        jellyfinUrl,
        jellyfinExternalUrl: jellyfinUrl,
        whisparrUrl: url,
        ...(url ? { whisparrApiKey: whisparrKey } : {}),
        pathMappings,
      },
    });
  const mappings = [
    { whisparrPrefix: "/data/whisparr", jellyfinPrefix: "/media" },
  ];
  // Change the settings only when they differ: a URL move rotates the
  // Whisparr identity, which later tests depend on.
  const differs =
    before?.url !== whisparrUrl ||
    JSON.stringify(before.pathMappings) !== JSON.stringify(mappings);
  try {
    if (differs) assert.equal((await save(whisparrUrl, mappings)).status, 200);
    resetMovieListCache();
    resetSweepCache();
    const outcome = async (id: string) =>
      (await (
        await call("GET", `/api/availability/tpdb/movie/${id}`, {
          cookie: member,
        })
      ).json()) as { outcome: string; item?: { id: string } };
    const direct = await outcome(DIRECT);
    assert.equal(direct.outcome, "available");
    assert.equal(direct.item?.id, ITEM_MOVIE);
    // An id Whisparr does not hold gets no folder and stays missing.
    assert.equal((await outcome(UNKNOWN)).outcome, "missing");
  } finally {
    whisparrMovies.pop();
    resetMovieListCache();
    if (differs) await save(before?.url ?? "", before?.pathMappings ?? []);
  }
});

test("availability: a held-open Whisparr movie list cannot stall the badge past the hint deadline", async () => {
  // The folder hint is optional: with the unfiltered list response held
  // open, the badge must answer inside the short hint deadline (2 s) with
  // a verdict — never wait out the upstream 15 s list timeout.
  await boot();
  const member = await loginAs("member");
  fx.fail.items = 0;
  resetMovieListCache();
  resetSweepCache();
  const UNKNOWN = "7a1b2c3d-1111-4222-8333-0000000d1a2b";
  const release = Promise.withResolvers<void>();
  fx.holdMovieList = release.promise;
  try {
    // The elapsed bound is the subject of this test: it asserts real
    // latency against the platform clock, which deterministic time control
    // cannot drive across the fixture server's HTTP round trip.
    const started = Date.now();
    const res = await call("GET", `/api/availability/tpdb/movie/${UNKNOWN}`, {
      cookie: member,
    });
    const elapsedMs = Date.now() - started;
    assert.equal(res.status, 200);
    const body = (await res.json()) as { outcome: string };
    assert.equal(body.outcome, "missing");
    assert.ok(
      elapsedMs < 10_000,
      `availability answered in ${elapsedMs} ms; the folder hint must give up near its 2 s deadline instead of waiting for the held 15 s list fetch`,
    );
  } finally {
    release.resolve();
    resetMovieListCache();
    resetSweepCache();
  }
});

test("availability: the catalog year reaches the judgment; no detail read without a title hint", async () => {
  // Exact title "Alpha Movie", but the catalog record (fixture row date
  // 2024-02-03) contradicts the library item's ProductionYear 2020: the year
  // policy rejects the pair, so the verdict is 'missing' — not the
  // 'ambiguous' a title-only comparison produces. The acquisition is this
  // test's own (recordObservation merges facts, so a shared one would leak).
  const ownReq = await call("POST", "/api/requests", {
    cookie: member,
    body: {
      media: { provider: "tpdb", kind: "movie", id: TPDB_MOVIE_YEAR },
    },
  });
  assert.equal(ownReq.status, 201);
  const ownId = ((await ownReq.json()) as { request: { id: string } }).request
    .id;
  await call("PATCH", `/api/requests/${ownId}`, {
    cookie: owner,
    body: { decision: "approved" },
  });
  const acq = getAcquisitionByReference({
    provider: "tpdb",
    kind: "movie",
    id: TPDB_MOVIE_YEAR,
  });
  assert.ok(acq);
  recordAcquisitionObservation(acq.id, {
    state: "monitoring",
    item: { whisparrId: 88, title: "Alpha Movie" },
  });
  const readsBefore = tpdbFx.calls;
  const contradicting = await call(
    "GET",
    `/api/availability/tpdb/movie/${TPDB_MOVIE_YEAR}`,
    { cookie: member },
  );
  assert.equal((await outcomeOf(contradicting)).outcome, "missing");
  // One detail read carried both the year and the performer; never two.
  assert.equal(tpdbFx.calls, readsBefore + 1);

  // No acquisition, no title hint: nothing can use the year or the
  // performer, so the provider is not read at all.
  const idleBefore = tpdbFx.calls;
  const neverAcquired = await call(
    "GET",
    "/api/availability/tpdb/movie/2a2b3c4d-0000-0000-0000-000000000005",
    { cookie: member },
  );
  assert.equal((await outcomeOf(neverAcquired)).outcome, "missing");
  assert.equal(tpdbFx.calls, idleBefore);
});

// --- M3 phase B: studio kind; browse params wired with explicit rejects ---
test("studio search per provider; studio references refused as media; unsupported combos 400", async () => {
  // Providers read credentials and base at call time; point StashDB at the
  // fixture. Runs after the admin/providers test, which pins stashdb as
  // unconfigured.
  process.env.STASHDB_API_KEY = stashdbKey;
  process.env.STASHDB_BASE_URL = stashdbUrl;

  // TPDB studio search (sites): q required, results are studio references.
  const tpdbStudio = await call(
    "GET",
    "/api/catalog/search?provider=tpdb&kind=studio&q=Fixture",
    { cookie: member },
  );
  assert.equal(tpdbStudio.status, 200);
  const tpdbStudioBody = (await tpdbStudio.json()) as {
    kind: string;
    items: { reference: { provider: string; kind: string; id: string } }[];
  };
  assert.equal(tpdbStudioBody.kind, "studio");
  assert.deepEqual(tpdbStudioBody.items[0]?.reference, {
    provider: "tpdb",
    kind: "studio",
    id: TPDB_STUDIO,
  });

  // StashDB studio search: unpaged, query-only.
  const stashStudio = await call(
    "GET",
    "/api/catalog/search?provider=stashdb&kind=studio&q=Fixture",
    { cookie: member },
  );
  assert.equal(stashStudio.status, 200);
  const stashStudioBody = (await stashStudio.json()) as {
    kind: string;
    page: number;
    items: { reference: { provider: string; kind: string; id: string } }[];
  };
  assert.equal(stashStudioBody.kind, "studio");
  assert.equal(stashStudioBody.page, 1);
  assert.deepEqual(stashStudioBody.items[0]?.reference, {
    provider: "stashdb",
    kind: "studio",
    id: STASH_STUDIO,
  });

  // Studio is browsable on the detail route (TPDB site detail)...
  const detail = await call("GET", `/api/catalog/tpdb/studio/${TPDB_STUDIO}`, {
    cookie: member,
  });
  assert.equal(detail.status, 200);
  const detailBody = (await detail.json()) as {
    detail: { reference: { kind: string; id: string }; title: string };
  };
  assert.equal(detailBody.detail.reference.kind, "studio");
  assert.equal(detailBody.detail.reference.id, TPDB_STUDIO);
  assert.equal(detailBody.detail.title.length > 0, true);

  // ...but a studio reference is never requestable or availability media.
  await errorShape(
    await call("POST", "/api/requests", {
      cookie: member,
      body: { media: { provider: "tpdb", kind: "studio", id: TPDB_STUDIO } },
    }),
  );
  await errorShape(
    await call("GET", `/api/availability/tpdb/studio/${TPDB_STUDIO}`, {
      cookie: member,
    }),
  );
  await errorShape(
    await call("POST", "/api/requests", {
      cookie: member,
      body: {
        media: { provider: "stashdb", kind: "studio", id: STASH_STUDIO },
      },
    }),
  );

  // Unsupported provider+kind+parameter combinations: explicit 400
  // invalid_query, never a silent ignore.
  const rejected = [
    `provider=tpdb&kind=movie&sort=popularity`,
    `provider=stashdb&kind=scene&sort=relevance`,
    `provider=tpdb&kind=movie&tagsExclude=${TAG_A}`,
    `provider=stashdb&kind=scene&tagsAll=${TAG_A}`,
    `provider=stashdb&kind=studio&q=x&page=2`,
    `provider=stashdb&kind=studio&q=x&perPage=10`,
    `provider=stashdb&kind=performer&q=x&sort=title`,
    `provider=tpdb&kind=studio&q=x&tags=${TAG_A}`,
    `provider=tpdb&kind=performer&q=x&sort=recency`,
    `provider=tpdb&kind=movie&sort=bogus`,
  ] as const;
  for (const query of rejected) {
    const res = await call("GET", `/api/catalog/search?${query}`, {
      cookie: member,
    });
    assert.equal(res.status, 400, query);
    assert.equal(
      ((await res.json()) as { error: { code: string } }).error.code,
      "invalid_query",
      query,
    );
  }

  // A supported sort wires through: the page reports the exact applied order.
  const sorted = await call(
    "GET",
    "/api/catalog/search?provider=tpdb&kind=movie&sort=recency&direction=asc",
    { cookie: member },
  );
  assert.equal(sorted.status, 200);
  assert.deepEqual(
    (
      (await sorted.json()) as {
        sort?: { key: string; direction: string; upstream: string };
      }
    ).sort,
    { key: "recency", direction: "asc", upstream: "former_released" },
  );

  // Repeatable and comma-separated tag lists both parse into one filter.
  const tagged = await call(
    "GET",
    `/api/catalog/search?provider=tpdb&kind=movie&tags=${TAG_A}&tags=${TAG_B}`,
    { cookie: member },
  );
  assert.equal(tagged.status, 200);
  // Both tag filters must reach the TPDB wire as resolved numeric
  // deep-object keys, not just the first one.
  assert.deepEqual(tagKeys(tpdbFx.lastQuery), ["194", "70"]);
  const commaed = await call(
    "GET",
    `/api/catalog/search?provider=tpdb&kind=movie&tags=${TAG_A},${TAG_B}`,
    { cookie: member },
  );
  assert.equal(commaed.status, 200);
  assert.deepEqual(tagKeys(tpdbFx.lastQuery), ["194", "70"]);
});

test("per-provider credential check: each provider verifies alone; unknown provider reads nothing", async () => {
  type Check = {
    provider: string;
    configured: boolean;
    verified?: boolean;
    account?: string;
    error?: { code: string; message: string };
  };

  // Unknown providers are refused before any provider read.
  const tpdbBefore = tpdbFx.calls;
  const stashBefore = stashdbFx.hits;
  for (const bad of ["typesafe", "TPDB"]) {
    const res = await call("GET", `/api/admin/providers/${bad}`, {
      cookie: owner,
    });
    assert.equal(res.status, 400);
    assert.equal((await errorShape(res)).code, "invalid_provider");
  }
  assert.equal(tpdbFx.calls, tpdbBefore);
  assert.equal(stashdbFx.hits, stashBefore);

  // TPDB outage: reported as status data, and StashDB is never touched.
  const previousFailPaths = tpdbFx.failPaths;
  try {
    tpdbFx.failPaths = ["/user"];
    const stashHits = stashdbFx.hits;
    const down = await call("GET", "/api/admin/providers/tpdb", {
      cookie: owner,
    });
    assert.equal(down.status, 200);
    const downBody = (await down.json()) as Check;
    assert.equal(downBody.provider, "tpdb");
    assert.equal(downBody.configured, true);
    assert.equal(downBody.verified, false);
    assert.equal(downBody.error?.code, "upstream_unavailable");
    assert.equal(stashdbFx.hits, stashHits);
  } finally {
    tpdbFx.failPaths = previousFailPaths;
  }

  // StashDB verifies alone, without a TPDB read.
  const tpdbCalls = tpdbFx.calls;
  const stashOk = await call("GET", "/api/admin/providers/stashdb", {
    cookie: owner,
  });
  assert.equal(stashOk.status, 200);
  assert.deepEqual(await stashOk.json(), {
    provider: "stashdb",
    configured: true,
    verified: true,
    account: "Fixture StashDB",
  });
  assert.equal(tpdbFx.calls, tpdbCalls);

  // StashDB rejection: 200 status data, no key in the response.
  try {
    process.env.STASHDB_API_KEY = "wrong-stash-key";
    const rejected = await call("GET", "/api/admin/providers/stashdb", {
      cookie: owner,
    });
    assert.equal(rejected.status, 200);
    const text = await rejected.text();
    const body = JSON.parse(text) as Check;
    assert.equal(body.configured, true);
    assert.equal(body.verified, false);
    assert.equal(body.error?.code, "upstream_auth");
    assert.ok(!text.includes("wrong-stash-key"));
    assert.ok(!text.includes(stashdbKey));
    assert.ok(!text.includes(tpdbToken));
  } finally {
    process.env.STASHDB_API_KEY = stashdbKey;
  }
});

test("/api/me reads provider presence from stored config, never upstream", async () => {
  await boot();
  const owner = await loginAs("owner");
  // Cold cache, warm cache, outage: the coarse signal reads the stored
  // credential, so none of them may spend an upstream identity call.
  resetMetaCache();
  const tpdbBefore = tpdbFx.calls;
  const stashBefore = stashdbFx.calls;
  const first = await call("GET", "/api/me", { cookie: owner });
  assert.equal(first.status, 200);
  const body = (await first.json()) as { providers: Record<string, string> };
  assert.deepEqual(body.providers, {
    tpdb: "not_verified",
    stashdb: "not_verified",
  });
  await call("GET", "/api/me", { cookie: owner });
  // Regression pin: 49fe462 shipped both reads as cache bypasses, so every
  // app load fired two live identity reads on the operator's credentials; a
  // warm metadata cache only hid that for ten minutes (a cold cache, an
  // expired TTL, and a rejected key have no cached answer to serve).
  assert.equal(tpdbFx.calls, tpdbBefore, "no TPDB call on /api/me");
  assert.equal(stashdbFx.calls, stashBefore, "no StashDB call on /api/me");

  // A failing provider keeps the shell honest and unstalled: /api/me stays
  // silent upstream and still reports the provider as configured.
  tpdbFx.fail = 5;
  stashdbFx.fail = 5;
  try {
    const during = await call("GET", "/api/me", { cookie: owner });
    assert.equal(during.status, 200);
    const duringBody = (await during.json()) as {
      providers: Record<string, string>;
    };
    assert.deepEqual(duringBody.providers, {
      tpdb: "not_verified",
      stashdb: "not_verified",
    });
    assert.equal(tpdbFx.calls, tpdbBefore, "no TPDB call during an outage");
    assert.equal(
      stashdbFx.calls,
      stashBefore,
      "no StashDB call during an outage",
    );
  } finally {
    tpdbFx.fail = 0;
    stashdbFx.fail = 0;
  }

  // The admin surface keeps its live check: it reaches the upstream and
  // verifies against the fixtures.
  const live = await call("GET", "/api/admin/providers", { cookie: owner });
  assert.equal(live.status, 200);
  assert.equal(tpdbFx.calls, tpdbBefore + 1, "admin check is live");
  assert.equal(stashdbFx.calls, stashBefore + 1, "admin check is live");
});

// --- M3 phase B: discover shelves + global multi-category search ---

// Response wire shapes for the endpoints under test. Named boundary casts:
// json() arrives untyped and no schema validator exists in this suite.
interface FixtureShelf {
  id: string;
  kind?: string;
  source?: string;
  description?: string;
  browse?: { view: string; params: Record<string, string> };
  items?: {
    id?: string;
    name?: string;
    imageUrl?: string;
    logoUrl?: string;
    facet?: string;
    provider?: string;
    accountId?: string;
    reference?: unknown;
    title?: string;
    linked?: { provider: string; id: string };
  }[];
  /** Per-source partial-failure evidence; coexists with items. */
  errors?: { provider: string; code: string; message: string }[];
  error?: { code: string; message: string };
  /** Providers whose answers the rail merges — the empty-rail "who was
   * searched". */
  providers?: string[];
  /** The account's hidden-tag count on hidden-filtered kinds. */
  hiddenTagCount?: number;
  /** See More previews: the next entries past the rail, not loaded. */
  more?: {
    name?: string;
    imageUrl?: string;
    media?: { provider: string; kind: string; id: string };
  }[];
}

// Facet tiles: projected to the pinned wire fields for set comparison.
type FacetTile = NonNullable<FixtureShelf["items"]>[number];

/** Reference-shaped read of a shelf item, narrowed with `in` checks — the
 * shared helper every shelf-membership assertion goes through. */
function refOf(
  item: FacetTile,
): { provider: string; kind: string; id: string } | null {
  const ref = item.reference;
  if (
    typeof ref === "object" &&
    ref !== null &&
    "provider" in ref &&
    "kind" in ref &&
    "id" in ref &&
    typeof ref.provider === "string" &&
    typeof ref.kind === "string" &&
    typeof ref.id === "string"
  ) {
    return { provider: ref.provider, kind: ref.kind, id: ref.id };
  }
  return null;
}

interface FixtureCategory {
  id: string;
  provider: string;
  kind: string;
  items: { reference: { provider: string; kind: string; id: string } }[];
  total?: number;
  totalCountKnown?: boolean;
  hasMore?: boolean;
  error?: { code: string };
}

async function shelvesOf(
  res: Response,
  cookie: string,
): Promise<FixtureShelf[]> {
  const body = (await res.json()) as { shelves: FixtureShelf[] };
  // The list endpoint answers with stubs (ids only); each shelf body comes
  // from its own fetch, in stub order. A null shelf (an empty followed
  // filmography) renders no rail, so it is skipped.
  const shelves: FixtureShelf[] = [];
  for (const stub of body.shelves) {
    const shelfRes = await call("GET", `/api/discover/shelf?id=${stub.id}`, {
      cookie,
    });
    assert.equal(shelfRes.status, 200, stub.id);
    const shelfBody = (await shelfRes.json()) as {
      shelf: FixtureShelf | null;
    };
    if (shelfBody.shelf !== null) shelves.push(shelfBody.shelf);
  }
  return shelves;
}

/** Mirrors discovery.ts's documented fingerprint shape so the cache tests
 * can address the documented key; a mismatch fails the stale-entry test.
 * The hiddenTags half is canonical — folded label + ids per selection,
 * sorted and deduped — mirroring fingerprint() exactly. */
function discoverFingerprint(hiddenTags: unknown): string {
  const stored = getConfig()?.providers;
  // credential() semantics: stored first (?? — an empty stored string means
  // unconfigured), env fallback.
  const tpdb = stored?.tpdbApiToken ?? process.env.TPDB_API_TOKEN;
  const stashdb = stored?.stashdbApiKey ?? process.env.STASHDB_API_KEY;
  const entries = (
    hiddenTags as { name: string; tpdb?: string; stashdb?: string }[]
  ).map((t) =>
    JSON.stringify([normalizeFacetName(t.name), t.tpdb ?? "", t.stashdb ?? ""]),
  );
  return JSON.stringify([
    [...new Set(entries)].sort(),
    typeof tpdb === "string" && tpdb.trim() !== "",
    typeof stashdb === "string" && stashdb.trim() !== "",
  ]);
}

async function searchOf(res: Response): Promise<{
  query: string;
  categories: FixtureCategory[];
}> {
  return (await res.json()) as {
    query: string;
    categories: FixtureCategory[];
  };
}

test("discover: mixed new releases, honest trending, facets, grants, not-configured", async () => {
  assert.equal((await call("GET", "/api/discover")).status, 401);

  const ok = await call("GET", "/api/discover", { cookie: member });
  assert.equal(ok.status, 200);
  const shelves = await shelvesOf(ok, member);
  // Mixed new releases, trending, then library/requests, then the two
  // unified facet shelves. This account follows nobody, so no
  // followed-titles rail exists (proven below via /api/follows).
  assert.deepEqual(
    shelves.map((shelf) => shelf.id),
    [
      "new-releases",
      "trending",
      "jellyfin-recent",
      "velvarr-requests",
      "studios",
      "genres",
    ],
  );
  const byId = new Map(shelves.map((shelf) => [shelf.id, shelf]));
  const memberFollows = await call("GET", "/api/follows", { cookie: member });
  assert.equal(memberFollows.status, 200);
  // json() is untyped and the suite has no validator; named const, then read.
  const memberFollowsBody = (await memberFollows.json()) as {
    follows: unknown[];
  };
  assert.deepEqual(memberFollowsBody.follows, []);
  const newReleases = byId.get("new-releases");
  const trending = byId.get("trending");
  const library = byId.get("jellyfin-recent");
  const requests = byId.get("velvarr-requests");

  // Every shelf carries items; none fails silently.
  for (const shelf of shelves) {
    assert.equal(shelf.error, undefined, shelf.id);
    assert.ok((shelf.items?.length ?? 0) > 0, `${shelf.id} carries items`);
  }

  // Empty rails name the searched providers (a velvarr-sourced merged rail
  // names both providers, never "Velvarr"), and only the kinds hidden tags
  // filter carry the account's hidden-tag count — an empty rail must be
  // able to name the filter, and a local surface must not imply one.
  assert.deepEqual(newReleases?.providers, ["tpdb", "stashdb"]);
  assert.deepEqual(trending?.providers, ["stashdb"]);
  assert.deepEqual(library?.providers, ["jellyfin"]);
  assert.deepEqual(requests?.providers, undefined);
  assert.equal(library?.hiddenTagCount, undefined);
  assert.equal(requests?.hiddenTagCount, undefined);
  assert.equal(typeof newReleases?.hiddenTagCount, "number");
  assert.equal(typeof trending?.hiddenTagCount, "number");

  // New releases is genuinely mixed: TPDB movies and StashDB scenes in one
  // velvarr-sourced rail. Membership, not merge order, is the contract.
  assert.equal(newReleases?.source, "velvarr");
  const releaseRefs = (newReleases?.items ?? []).map(refOf);
  assert.ok(
    releaseRefs.some(
      (ref) => ref?.provider === "tpdb" && ref?.kind === "movie",
    ),
    "new releases carries a TPDB movie",
  );
  assert.ok(
    releaseRefs.some(
      (ref) => ref?.provider === "stashdb" && ref?.kind === "scene",
    ),
    "new releases carries a StashDB scene",
  );

  // Browse destinations mirror the shelf's actual upstream query, including
  // the release-date bound, so clicking through shows the same set.
  assert.deepEqual(newReleases?.browse?.view, "titles");
  const browseParams = newReleases?.browse?.params ?? {};
  assert.equal(browseParams.type, "all");
  assert.equal(browseParams.sort, "recency");
  assert.equal(browseParams.direction, "desc");
  assert.equal(browseParams.date_operation, "<=");
  assert.match(browseParams.date ?? "", /^\d{4}-\d{2}-\d{2}$/);

  // Trending is honestly a StashDB-only signal: labeled as such, described
  // as such, and its browse link goes to the unified scene browse.
  assert.equal(trending?.source, "stashdb");
  assert.equal(trending?.description, "Scene trends from StashDB");
  assert.deepEqual(trending?.browse, {
    view: "titles",
    params: { type: "scene", sort: "trending", direction: "desc" },
  });
  assert.deepEqual(trending?.items?.[0]?.reference, {
    provider: "stashdb",
    kind: "scene",
    id: STASH_SCENE,
  });

  // Unified facet shelves: one tile per studio/category across BOTH
  // providers, paired only through provider-published counterpart data.
  // No single browse destination exists, so the shelf carries no browse
  // key — each tile builds its own href.
  const studiosShelf = byId.get("studios");
  const genresShelf = byId.get("genres");
  for (const shelf of [studiosShelf, genresShelf]) {
    assert.equal(shelf?.kind, "facets", String(shelf?.id));
    assert.equal(shelf?.source, "velvarr", String(shelf?.id));
    // Both sides of the shared page were searched, so an empty facet rail
    // can name both providers and the account's hidden-tag count.
    assert.deepEqual(shelf?.providers, ["tpdb", "stashdb"], String(shelf?.id));
    assert.equal(typeof shelf?.hiddenTagCount, "number", String(shelf?.id));
    // The headline arrows lead to the facet directory overview.
    assert.deepEqual(shelf?.browse, {
      view: "facets",
      params: { kind: shelf?.id },
    });
    assert.equal(shelf?.error, undefined, String(shelf?.id));
    assert.ok((shelf?.items?.length ?? 0) > 0, `${shelf?.id} carries items`);
  }
  // Projects each tile to the pinned wire fields and compares as an
  // id-sorted set, so provider-side enrichment (imageUrl/logoUrl) cannot
  // rotate the assertion and missing tiles cannot hide.
  const assertTileSet = (
    shelf: FixtureShelf | undefined,
    expected: {
      facet: string;
      provider: string;
      id: string;
      name: string;
      linked: { provider: string; id: string } | undefined;
    }[],
  ): void => {
    const actual = ((shelf?.items ?? []) as FacetTile[])
      .map(({ facet, provider, id, name, linked }) => ({
        facet,
        provider,
        id,
        name,
        linked,
      }))
      .sort((a, b) => (a.id ?? "").localeCompare(b.id ?? ""));
    assert.deepEqual(actual, expected);
  };
  // Studios: a studio published on BOTH providers appears ONCE. The StashDB
  // tile survives (its record publishes the TPDB uuid URL, so it carries
  // `linked` → the TPDB id) and the TPDB-origin tile for that published id
  // is dropped — dedupe keys on the published id, never the shared name.
  // The linkless Second Studio is a genuinely distinct studio: it must still
  // render, so a dedupe that ever dropped studios with no published link
  // fails this set.
  assertTileSet(studiosShelf, [
    {
      facet: "studio",
      provider: "tpdb",
      id: TPDB_STUDIO2,
      name: "Second Studio",
      linked: undefined,
    },
    {
      facet: "studio",
      provider: "stashdb",
      id: STASH_STUDIO,
      name: "Fixture Studio",
      linked: { provider: "tpdb", id: TPDB_STUDIO },
    },
  ]);
  // Genres: only exact normalized-name equality pairs a tag — TAG_A meets
  // its stash twin "fixture-tag-a", while TAG_C's lookup answers only
  // near-misses and TAG_B's finds nothing on TPDB; all still render.
  assertTileSet(genresShelf, [
    {
      facet: "tag",
      provider: "tpdb",
      id: TAG_A,
      name: "Fixture Tag A",
      linked: { provider: "stashdb", id: TAG_D },
    },
    {
      facet: "tag",
      provider: "stashdb",
      id: TAG_B,
      name: "Fixture Stash Tag",
      linked: undefined,
    },
    {
      facet: "tag",
      provider: "tpdb",
      id: TAG_C,
      name: "Fixture Tag C",
      linked: undefined,
    },
  ]);
  // ponytail: the wire contract pins tiles, not merge order or the cap
  // value — set equality is the honest assert; pin sequence only if the
  // contract ever does.

  // Jellyfin shelf: granted libraries only — member holds just Movies.
  assert.deepEqual((library?.items ?? []).map((item) => item.id).sort(), [
    ITEM_MOVIE,
  ]);
  assert.equal(JSON.stringify(library).includes(ITEM_SHOW), false);
  // The shelf's arrow lands on the library view pre-sorted by date added —
  // the same ordering the shelf itself shows.
  assert.deepEqual(library?.browse, {
    view: "library",
    params: { sort: "dateAdded" },
  });

  // Requests shelf: storage role-filters; member (requester) sees own only.
  assert.ok((requests?.items?.length ?? 0) > 0);
  for (const record of requests?.items ?? []) {
    assert.equal(record.accountId, MEMBER_ID);
  }

  // One source failing: the mixed rail keeps the survivor's titles beside a
  // visible per-source warning — a degraded page, never an error page and
  // never a quiet success. The outage holds for the whole phase (fail deep,
  // like the both-sides phase below): a degraded page is no longer cached,
  // so every shelf build re-runs it, and a counted failure would recover
  // mid-phase.
  clearDiscoverCache();
  resetMetaCache();
  tpdbFx.fail = 5;
  try {
    const outage = await call("GET", "/api/discover", { cookie: member });
    assert.equal(outage.status, 200, "shelf failure must not fail the page");
    const outById = new Map(
      (await shelvesOf(outage, member)).map((shelf) => [shelf.id, shelf]),
    );
    const outNew = outById.get("new-releases");
    assert.equal(outNew?.error, undefined, "partial failure is not an error");
    assert.ok((outNew?.items?.length ?? 0) > 0, "survivor side still renders");
    for (const item of outNew?.items ?? []) {
      assert.equal(refOf(item)?.provider, "stashdb", "survivor side only");
    }
    assert.equal(outNew?.errors?.length, 1);
    assert.equal(outNew?.errors?.[0]?.provider, "tpdb");
    assert.match(outNew?.errors?.[0]?.code ?? "", /unavailable/);
    for (const id of ["trending", "jellyfin-recent", "velvarr-requests"]) {
      const shelf = outById.get(id);
      assert.equal(shelf?.error, undefined, id);
      assert.ok((shelf?.items?.length ?? 0) > 0, id);
    }
    for (const id of ["studios", "genres"]) {
      const shelf = outById.get(id);
      assert.equal(shelf?.error, undefined, id);
      // With the TPDB side down, every surviving tile is stash-side.
      for (const tile of (shelf?.items ?? []) as FacetTile[]) {
        assert.equal(tile.provider, "stashdb", `${id}:${tile.id}`);
      }
    }
  } finally {
    tpdbFx.fail = 0;
  }

  // One source failing, mirrored: the StashDB side is down. The facet rails
  // keep the TPDB tiles but must name the dead side — a half-filled rail is
  // a degraded page, never a quiet success (the shelves used to drop the
  // page's per-source errors here).
  clearDiscoverCache();
  resetMetaCache();
  stashdbFx.fail = 9;
  try {
    for (const id of ["studios", "genres"]) {
      const res = await call("GET", `/api/discover/shelf?id=${id}`, {
        cookie: member,
      });
      assert.equal(res.status, 200, "shelf failure must not fail the page");
      // Named boundary cast: the suite's json() convention (no validator).
      const body = (await res.json()) as { shelf: FixtureShelf | null };
      const shelf = body.shelf;
      assert.equal(shelf?.error, undefined, `${id}: partial is not an error`);
      assert.ok(
        (shelf?.items?.length ?? 0) > 0,
        `${id}: survivor side still renders`,
      );
      for (const tile of (shelf?.items ?? []) as FacetTile[]) {
        assert.equal(tile.provider, "tpdb", `${id}:${tile.id}`);
      }
      assert.equal(shelf?.errors?.length, 1, `${id}: the dead side is named`);
      assert.equal(shelf?.errors?.[0]?.provider, "stashdb");
      assert.match(shelf?.errors?.[0]?.code ?? "", /unavailable/);
    }
  } finally {
    stashdbFx.fail = 0;
  }

  // Both sources failing: the mixed rail collapses to an error shelf, the
  // single-source trending shelf reports its own outage, and the facet
  // rails carry one error each with no items — never a half-filled rail
  // that could read as a quiet success. Fail deep rather than counting
  // calls: a page is truly source-less only when every read on both sides
  // dies, however many each side legitimately issues.
  clearDiscoverCache();
  resetMetaCache();
  tpdbFx.fail = 5;
  stashdbFx.fail = 5;
  try {
    const bothDown = await call("GET", "/api/discover", { cookie: member });
    assert.equal(bothDown.status, 200, "shelf failure must not fail the page");
    const bothById = new Map(
      (await shelvesOf(bothDown, member)).map((shelf) => [shelf.id, shelf]),
    );
    for (const id of ["new-releases", "trending", "studios", "genres"]) {
      const shelf = bothById.get(id);
      assert.ok(shelf?.error, id);
      assert.match(shelf?.error?.code ?? "", /unavailable/, id);
      assert.equal(shelf?.items, undefined, id);
    }
  } finally {
    tpdbFx.fail = 0;
    stashdbFx.fail = 0;
  }

  // Not-configured degrades like any snapshot failure: the surviving
  // provider fills the mixed rail (with a visible per-source note), and
  // counterpart lookups through the dead side resolve to nothing — unlinked
  // tiles, never invented links and never an empty list that could read as
  // a quiet success.
  const key = process.env.STASHDB_API_KEY;
  clearDiscoverCache();
  delete process.env.STASHDB_API_KEY;
  const unconfigured = await call("GET", "/api/discover", { cookie: member });
  // The list is stubs only: the shelf bodies — and their provider reads —
  // come from the per-shelf fetches, so the unconfigured window must stay
  // open until those have run.
  const unShelves = await shelvesOf(unconfigured, member);
  process.env.STASHDB_API_KEY = key;
  assert.equal(unconfigured.status, 200);
  const unById = new Map(unShelves.map((shelf) => [shelf.id, shelf]));
  const unTrending = unById.get("trending");
  assert.equal(unTrending?.error?.code, "provider_not_configured");
  assert.equal(unTrending?.items, undefined);
  const unNew = unById.get("new-releases");
  assert.equal(unNew?.error, undefined);
  assert.ok((unNew?.items?.length ?? 0) > 0);
  for (const item of unNew?.items ?? []) {
    assert.equal(refOf(item)?.provider, "tpdb");
  }
  assert.equal(unNew?.errors?.length, 1);
  assert.equal(unNew?.errors?.[0]?.provider, "stashdb");
  assert.equal(unNew?.errors?.[0]?.code, "provider_not_configured");
  for (const id of [
    "jellyfin-recent",
    "velvarr-requests",
    "studios",
    "genres",
  ]) {
    const shelf = unById.get(id);
    assert.equal(shelf?.error, undefined, id);
    assert.ok((shelf?.items?.length ?? 0) > 0, id);
    if (id === "studios" || id === "genres") {
      // StashDB lookups cannot run without the key: pairing degrades to
      // unlinked, and every rendered tile is TPDB-side.
      for (const tile of (shelf?.items ?? []) as FacetTile[]) {
        assert.equal(tile.provider, "tpdb", `${id}:${tile.id}`);
        assert.equal("linked" in tile, false, `${id}:${tile.id}`);
      }
    }
  }
});

test("discover rails hold three pages and preview the next four past the cap", async () => {
  // A pool past the rail cap: the rail keeps SHELF_ITEMS entries and the
  // See More card previews exactly the next four — while shelves whose
  // source has nothing past the rail omit `more` entirely (never an empty
  // array pretending a preview exists). Both cache layers start cold: the
  // injected pool must reach the shelves, not a cached candidate list.
  clearDiscoverCache();
  resetMetaCache();
  const extraId = (prefix: string, n: number) =>
    `${prefix}-0000-0000-0000-${String(n).padStart(12, "0")}`;
  extraTpdbMovies = Array.from({ length: 34 }, (_, i) => ({
    ...tpdbMovieRow(extraId("6e6f7071", 800 + i)),
    site: {
      name: `Fixture Movie Studio ${String(i).padStart(2, "0")}`,
      uuid: extraId("6e6f7071", 850 + i),
    },
  }));
  extraStashScenes = Array.from({ length: 34 }, (_, i) => ({
    id: extraId("7f708182", 900 + i),
    title: `Fixture Scene ${i}`,
    date: "2024-05-06",
    duration: 600,
    urls: [],
    images: [],
    studio: {
      id: extraId("7f708182", 950 + i),
      name: `Fixture Studio ${String(i).padStart(2, "0")}`,
    },
    tags: [
      {
        id: extraId("7f708182", 970 + i),
        name: `Fixture Genre ${String(i).padStart(2, "0")}`,
      },
    ],
    performers: [],
  }));
  try {
    const ok = await call("GET", "/api/discover", { cookie: member });
    assert.equal(ok.status, 200);
    const byId = new Map(
      (await shelvesOf(ok, member)).map((shelf) => [shelf.id, shelf]),
    );
    for (const id of ["new-releases", "trending"]) {
      const shelf = byId.get(id);
      assert.equal(shelf?.error, undefined, id);
      assert.equal(shelf?.items?.length, 28, `${id} fills the rail`);
      const more = shelf?.more ?? [];
      assert.equal(more.length, 4, `${id} previews the next four`);
      for (const preview of more) {
        assert.equal(typeof preview.name, "string", `${id} preview name`);
        assert.equal(
          preview.imageUrl === undefined ||
            typeof preview.imageUrl === "string",
          true,
          `${id} preview art`,
        );
        assert.equal(preview.media, undefined, `${id} preview kind`);
      }
    }
    // Sources without a tail stay silent: no `more` key at all. The facet
    // rails see the same deep pool as every other rail (their tiles derive
    // from the releases page), so they fill to the cap and carry previews
    // too; the dedupes legitimately shrink the tail (the published
    // studio pair collapses into one tile, TAG_A pairs its stash twin).
    for (const id of ["studios", "genres"]) {
      const shelf = byId.get(id);
      assert.equal(shelf?.error, undefined, id);
      assert.equal(shelf?.items?.length, 28, `${id} fills the rail`);
      assert.ok((shelf?.more?.length ?? 0) >= 1, `${id} previews its tail`);
      for (const preview of shelf?.more ?? []) {
        assert.equal(typeof preview.name, "string", `${id} preview name`);
      }
    }
    for (const id of ["jellyfin-recent", "velvarr-requests"]) {
      assert.equal(
        byId.get(id)?.more,
        undefined,
        `${id} has nothing past the rail`,
      );
    }
  } finally {
    extraTpdbMovies = [];
    extraStashScenes = [];
  }
});

test("a cold discover board sends a fixed few StashDB requests and a warm one sends none", async () => {
  // StashDB allows 60 requests per minute. A board with 34 StashDB studios
  // and 34 genres used to send one findStudio per studio tile, one
  // queryStudios per TPDB studio and one searchTag per genre, and it built
  // the facet shelves twice. The lookups now share aliased batch requests
  // and one cached facet build, so the count no longer grows with tiles.
  clearDiscoverCache();
  resetMetaCache();
  const extraId = (prefix: string, n: number) =>
    `${prefix}-0000-0000-0000-${String(n).padStart(12, "0")}`;
  extraTpdbMovies = Array.from({ length: 34 }, (_, i) => ({
    ...tpdbMovieRow(extraId("6e6f7071", 800 + i)),
    site: {
      name: `Fixture Movie Studio ${String(i).padStart(2, "0")}`,
      uuid: extraId("6e6f7071", 850 + i),
    },
  }));
  extraStashScenes = Array.from({ length: 34 }, (_, i) => ({
    id: extraId("7f708182", 900 + i),
    title: `Fixture Scene ${i}`,
    date: "2024-05-06",
    duration: 600,
    urls: [],
    images: [],
    studio: {
      id: extraId("7f708182", 950 + i),
      name: `Fixture Studio ${String(i).padStart(2, "0")}`,
    },
    tags: [
      {
        id: extraId("7f708182", 970 + i),
        name: `Fixture Genre ${String(i).padStart(2, "0")}`,
      },
    ],
    performers: [],
  }));
  const board = async () => {
    const res = await call("GET", "/api/discover", { cookie: member });
    assert.equal(res.status, 200);
    return shelvesOf(res, member);
  };
  try {
    const before = stashDispatches.count;
    const shelves = await board();
    const cold = stashDispatches.count - before;
    for (const id of ["studios", "genres"]) {
      const shelf = shelves.find((s) => s.id === id);
      assert.equal(shelf?.error, undefined, id);
      assert.equal(shelf?.errors, undefined, id);
      assert.equal(shelf?.items?.length, 28, `${id} fills the rail`);
    }
    // Measured on this fixture: 4 here, 34 before the batching.
    assert.ok(cold <= 8, `cold board sent ${cold} StashDB requests`);
    const warm = stashDispatches.count;
    await board();
    assert.equal(stashDispatches.count - warm, 0, "warm board");
  } finally {
    extraTpdbMovies = [];
    extraStashScenes = [];
  }
});

test("discover stubs carry no items and follow the presence rules", async () => {
  assert.equal((await call("GET", "/api/discover")).status, 401);
  const res = await call("GET", "/api/discover", { cookie: member });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { shelves: Record<string, unknown>[] };
  for (const stub of body.shelves) {
    assert.equal("items" in stub, false, String(stub.id));
    assert.equal("errors" in stub, false, String(stub.id));
    assert.equal("error" in stub, false, String(stub.id));
  }
  // Registry order; this account follows nobody, so no followed-titles
  // stub exists.
  assert.deepEqual(
    body.shelves.map((stub) => stub.id),
    [
      "new-releases",
      "trending",
      "jellyfin-recent",
      "velvarr-requests",
      "studios",
      "genres",
    ],
  );
});

test("the shelf endpoint 404s unknown, missing, and not-present ids as unknown_shelf", async () => {
  const nope = await call("GET", "/api/discover/shelf?id=nope", {
    cookie: member,
  });
  assert.equal(nope.status, 404);
  assert.equal((await errorShape(nope)).code, "unknown_shelf");
  const missing = await call("GET", "/api/discover/shelf", { cookie: member });
  assert.equal(missing.status, 404);
  await errorShape(missing);
  // No follows on this account: the followed rail is not present at all.
  const unfollowed = await call(
    "GET",
    "/api/discover/shelf?id=followed-titles",
    { cookie: member },
  );
  assert.equal(unfollowed.status, 404);
  assert.equal((await errorShape(unfollowed)).code, "unknown_shelf");
});

test("the discovery cache serves fresh hits warm and rebuilds stale entries", async () => {
  // Both layers must start cold: providers.ts's in-process metaCache sits
  // UNDER the discover cache, and a warm metaCache entry would skip the
  // upstream fixture entirely.
  clearDiscoverCache();
  resetMetaCache();
  const before = tpdbFx.calls;
  const first = await call("GET", "/api/discover/shelf?id=new-releases", {
    cookie: member,
  });
  assert.equal(first.status, 200);
  const afterFirst = tpdbFx.calls;
  assert.ok(afterFirst > before, "a cold build fetches upstream");
  const second = await call("GET", "/api/discover/shelf?id=new-releases", {
    cookie: member,
  });
  assert.equal(second.status, 200);
  assert.equal(tpdbFx.calls, afterFirst, "a fresh hit skips upstream");

  // Age the entry past the TTL; the next read rebuilds. The key uses the
  // documented fingerprint shape (hiddenTags + provider configured-ness).
  const prefs = await call("GET", "/api/me/preferences", { cookie: member });
  const prefsBody = (await prefs.json()) as { hiddenTags: unknown[] };
  const cacheKey = releasesCacheKey(
    new Date().toISOString().slice(0, 10),
    discoverFingerprint(prefsBody.hiddenTags),
  );
  const entry = getDiscoverCache(cacheKey);
  assert.ok(entry, "the shelf read populated the documented cache key");
  putDiscoverCache(
    cacheKey,
    entry!.payload,
    Date.now() - DISCOVER_CACHE_TTL_MS - 1000,
  );
  // The cold build re-warmed the metaCache; drop it again so the aged
  // entry's rebuild genuinely reaches the upstream fixture.
  resetMetaCache();
  const third = await call("GET", "/api/discover/shelf?id=new-releases", {
    cookie: member,
  });
  assert.equal(third.status, 200);
  assert.ok(tpdbFx.calls > afterFirst, "a stale entry rebuilds upstream");
  clearDiscoverCache();
});

test("a failed new-releases build is never cached: recovery serves without a clear", async () => {
  // Both layers cold: the metaCache sits under the discover cache and a
  // warm entry would skip the upstream fixture (see the TTL test above).
  clearDiscoverCache();
  resetMetaCache();
  // Fail deep rather than counting calls: the whole build must reject, so
  // every read on both sides dies (same discipline as the both-down test).
  tpdbFx.fail = 5;
  stashdbFx.fail = 5;
  try {
    const outage = await call("GET", "/api/discover/shelf?id=new-releases", {
      cookie: member,
    });
    assert.equal(outage.status, 200);
    const outageBody = (await outage.json()) as {
      shelf: { error?: { code: string }; items?: unknown[] };
    };
    assert.equal(
      outageBody.shelf.error?.code,
      "provider_unavailable",
      "the outage renders as the shelf's own error",
    );
    assert.equal(outageBody.shelf.items, undefined);
    // The failure must not be cached: once the fixture recovers, the very
    // next read rebuilds — no clearDiscoverCache() in between.
    tpdbFx.fail = 0;
    stashdbFx.fail = 0;
    const recovered = await call("GET", "/api/discover/shelf?id=new-releases", {
      cookie: member,
    });
    assert.equal(recovered.status, 200);
    const recoveredBody = (await recovered.json()) as {
      shelf: { error?: unknown; items?: unknown[] };
    };
    assert.equal(recoveredBody.shelf.error, undefined);
    assert.ok(
      (recoveredBody.shelf.items?.length ?? 0) > 0,
      "the recovered build serves items",
    );
  } finally {
    tpdbFx.fail = 0;
    stashdbFx.fail = 0;
    clearDiscoverCache();
  }
});

test("a followed rail whose filmography is fully hidden answers a null shelf", async () => {
  const hidden = await call("PATCH", "/api/me/preferences", {
    cookie: member,
    body: { hiddenTags: [{ name: "Fixture Tag A", tpdb: TAG_A }] },
  });
  assert.equal(hidden.status, 200);
  const follow = await call("POST", "/api/follows", {
    cookie: member,
    body: {
      performer: {
        provider: "tpdb",
        kind: "performer",
        id: TPDB_PERFORMER,
      },
      name: "Fixture Performer",
    },
  });
  assert.equal(follow.status, 201);
  try {
    // Every title the rail could carry is hidden: the stub stays, the shelf
    // itself is null.
    clearDiscoverCache();
    const res = await call("GET", "/api/discover/shelf?id=followed-titles", {
      cookie: member,
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { shelf: unknown };
    assert.equal(body.shelf, null);
  } finally {
    clearDiscoverCache();
    const unfollowed = await call(
      "DELETE",
      `/api/follows/tpdb/${TPDB_PERFORMER}`,
      { cookie: member },
    );
    assert.equal(unfollowed.status, 204);
    const restored = await call("PATCH", "/api/me/preferences", {
      cookie: member,
      body: { hiddenTags: [] },
    });
    assert.equal(restored.status, 200);
  }
});

test("the facet directory validates kind, lists both providers' genres, and derives studios uncapped", async () => {
  assert.equal(
    (await call("GET", "/api/discovery/facets?kind=genres")).status,
    401,
  );
  const bad = await call("GET", "/api/discovery/facets?kind=all", {
    cookie: member,
  });
  assert.equal(bad.status, 400);
  assert.equal((await errorShape(bad)).code, "invalid_query");

  const genres = await call("GET", "/api/discovery/facets?kind=genres", {
    cookie: member,
  });
  assert.equal(genres.status, 200);
  const genresBody = (await genres.json()) as {
    kind: string;
    tiles: { facet: string; provider: string; id: string; name: string }[];
    errors: unknown[];
  };
  assert.equal(genresBody.kind, "genres");
  // Each provider's real directory listing, alphabetized within its own
  // side, TPDB first — no snapshot cap, no cross-provider merge.
  assert.deepEqual(
    genresBody.tiles.map((t) => t.name),
    ["Fixture Tag A", "Fixture Tag B", "Fixture Stash Tag"],
  );
  assert.equal(
    genresBody.tiles.every((t) => t.facet === "tag"),
    true,
  );
  assert.deepEqual(genresBody.errors, []);

  const studios = await call("GET", "/api/discovery/facets?kind=studios", {
    cookie: member,
  });
  assert.equal(studios.status, 200);
  const studiosBody = (await studios.json()) as {
    kind: string;
    tiles: { facet: string; provider: string; id: string }[];
    errors: unknown[];
  };
  assert.equal(studiosBody.kind, "studios");
  // A healthy read reports no source errors — and, once a side fails, the
  // failing-provider test below proves the page's own errors ride through.
  assert.deepEqual(studiosBody.errors, []);
  // Derived from the new-releases page: every studio renders, but the TPDB
  // twin whose counterpart a StashDB tile published is deduped away — the
  // same published-link rule as the discover shelf, uncapped.
  const ids = new Set(studiosBody.tiles.map((t) => `${t.provider}:${t.id}`));
  assert.equal(ids.has(`stashdb:${STASH_STUDIO}`), true);
  assert.equal(ids.has(`tpdb:${TPDB_STUDIO2}`), true);
  assert.equal(ids.has(`tpdb:${TPDB_STUDIO}`), false);
  assert.equal(
    studiosBody.tiles.every((t) => t.facet === "studio"),
    true,
  );

  // Genres and studios are independent reads: the genre page still answers
  // after the studio page (no shared one-shot state).
  const again = await call("GET", "/api/discovery/facets?kind=genres", {
    cookie: member,
  });
  assert.equal(again.status, 200);
});

test("the studios directory reports a failed side instead of dropping it silently", async () => {
  // Forget the healthy directory read the previous test cached, so the
  // outage actually reaches the fixtures.
  resetMetaCache();
  stashdbFx.fail = 5;
  try {
    const failed = await call("GET", "/api/discovery/facets?kind=studios", {
      cookie: member,
    });
    assert.equal(failed.status, 200, "one dead side must not fail the page");
    const body = (await failed.json()) as {
      kind: string;
      tiles: { facet: string; provider: string; id: string }[];
      errors: { provider: string; code: string; message: string }[];
    };
    assert.equal(body.kind, "studios");
    // The browse page's own SourceError rides through: the dead side is
    // named, never folded into a tiles-only 200.
    assert.equal(body.errors.length, 1);
    assert.equal(body.errors[0]?.provider, "stashdb");
    assert.equal(body.errors[0]?.code, "upstream_unavailable");
    assert.equal(body.errors[0]!.message.length > 0, true);
    // The healthy side still lists — a partial outage is not an empty page.
    assert.equal(
      body.tiles.every((t) => t.provider === "tpdb"),
      true,
    );
    const ids = new Set(body.tiles.map((t) => t.id));
    assert.equal(ids.has(TPDB_STUDIO), true);
    assert.equal(ids.has(TPDB_STUDIO2), true);
  } finally {
    stashdbFx.fail = 0;
  }
});

test("the studios directory lists every studio past the shelf cap on both sides", async () => {
  // Fresh reads: the provider cache must not serve the previous test's
  // two-row snapshots over these injected ones.
  resetMetaCache();
  const extraId = (prefix: string, n: number) =>
    `${prefix}-0000-0000-0000-${String(n).padStart(12, "0")}`;
  extraTpdbMovies = Array.from({ length: 13 }, (_, i) => ({
    ...tpdbMovieRow(extraId("2a2b3c4d", 300 + i)),
    site: {
      name: `Extra TPDB Studio ${String(i).padStart(2, "0")}`,
      uuid: extraId("2a2b3c4d", 400 + i),
    },
  }));
  extraStashScenes = Array.from({ length: 13 }, (_, i) => ({
    id: extraId("3b3c4d5e", 500 + i),
    title: `Fixture Scene ${i}`,
    date: "2024-05-06",
    duration: 600,
    urls: [],
    images: [],
    studio: {
      id: extraId("3b3c4d5e", 600 + i),
      name: `Extra Stash Studio ${String(i).padStart(2, "0")}`,
    },
    tags: [],
    performers: [],
  }));
  try {
    const studios = await call("GET", "/api/discovery/facets?kind=studios", {
      cookie: member,
    });
    assert.equal(studios.status, 200);
    const body = (await studios.json()) as {
      tiles: { provider: string; id: string }[];
      errors: unknown[];
    };
    assert.deepEqual(body.errors, []);
    // The directory is uncapped: more than the 12-item shelf cap per
    // provider, every injected studio present.
    assert.ok(body.tiles.filter((t) => t.provider === "tpdb").length > 12);
    assert.ok(body.tiles.filter((t) => t.provider === "stashdb").length > 12);
    const ids = new Set(body.tiles.map((t) => `${t.provider}:${t.id}`));
    for (let i = 0; i < 13; i++) {
      assert.equal(
        ids.has(`tpdb:${extraId("2a2b3c4d", 400 + i)}`),
        true,
        `tpdb studio ${i} must be listed`,
      );
      assert.equal(
        ids.has(`stashdb:${extraId("3b3c4d5e", 600 + i)}`),
        true,
        `stashdb studio ${i} must be listed`,
      );
    }
  } finally {
    extraTpdbMovies = [];
    extraStashScenes = [];
  }
});

// Isolated pair for the slug-form identity: the shared snapshot only carries
// uuid-form links, so a slug-publishing StashDB studio gets its own
// providers, pointed at per test and restored after.
const SLUG_TPDB_STUDIO = "7d8e9f0a-1b2c-4d3e-8f90-a1b2c3d4e5f6";
const SLUG_STASH_STUDIO = "8e9f0a1b-2c3d-4e4f-9a01-b2c3d4e5f6a7";
const SLUG_STASH_ABSENT = "8e9f0a1b-2c3d-4e4f-9a01-b2c3d4e5f6a8";
const SLUG_MOVIE = "9f0a1b2c-3d4e-4f50-ab12-c3d4e5f6a7b8";
const SLUG_SCENE = "0a1b2c3d-4e5f-4a61-bc23-d4e5f6a7b8c9";

function slugTpdbHandler(req: IncomingMessage, res: ServerResponse): void {
  const p = new URL(req.url ?? "/", "http://fixture").pathname;
  if (p === "/movies") {
    return json(res, 200, {
      data: [
        {
          ...tpdbMovieRow(SLUG_MOVIE),
          site: { name: "Slug Studio", uuid: SLUG_TPDB_STUDIO },
        },
      ],
      meta: { total: 1 },
      links: {},
    });
  }
  if (p === "/scenes") {
    return json(res, 200, { data: [], meta: { total: 0 }, links: {} });
  }
  // uuid form (facet enrichment) and slug form (slug canonicalization) read
  // the same site row.
  if (p === `/sites/${SLUG_TPDB_STUDIO}` || p === "/sites/slug-studio") {
    return json(res, 200, {
      data: {
        uuid: SLUG_TPDB_STUDIO,
        name: "Slug Studio",
        short_name: "slug-studio",
      },
    });
  }
  json(res, 404, {});
}

async function slugStashHandler(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const body = await readBody(req);
  const query = typeof body.query === "string" ? body.query : "";
  if (query.includes("queryScenes")) {
    return json(res, 200, {
      data: {
        queryScenes: {
          count: 2,
          scenes: [
            {
              id: SLUG_SCENE,
              title: "Slug Scene",
              date: "2024-05-06",
              duration: 600,
              urls: [],
              images: [{ url: STASH_IMAGE }],
              studio: { id: SLUG_STASH_STUDIO, name: "Slug Studio" },
              tags: [],
              performers: [],
            },
            {
              id: `${SLUG_SCENE.slice(0, -1)}0`,
              title: "Ghost Slug Scene",
              date: "2024-05-06",
              duration: 600,
              urls: [],
              images: [{ url: STASH_IMAGE }],
              studio: { id: SLUG_STASH_ABSENT, name: "Ghost Slug Studio" },
              tags: [],
              performers: [],
            },
          ],
        },
      },
    });
  }
  if (query.includes("findStudio")) {
    const wanted = (body.variables as { id?: unknown } | undefined)?.id;
    // The linked studio publishes ONLY the /sites/<slug> TPDB URL form; the
    // unlinked one publishes a slug no site row answers.
    return json(res, 200, {
      data:
        wanted === SLUG_STASH_STUDIO
          ? {
              findStudio: {
                id: SLUG_STASH_STUDIO,
                name: "Slug Studio",
                deleted: false,
                urls: [
                  {
                    url: "https://theporndb.net/sites/slug-studio",
                    type: "STUDIO",
                  },
                ],
                images: [],
                parent: null,
                child_studios: [],
              },
            }
          : wanted === SLUG_STASH_ABSENT
            ? {
                findStudio: {
                  id: SLUG_STASH_ABSENT,
                  name: "Ghost Slug Studio",
                  deleted: false,
                  urls: [
                    {
                      url: "https://theporndb.net/sites/no-such-slug",
                      type: "STUDIO",
                    },
                  ],
                  images: [],
                  parent: null,
                  child_studios: [],
                },
              }
            : // Same absence signal as the shared fixture: a null dataKey
              // without errors, never a bare null data object.
              { findStudio: null },
    });
  }
  json(res, 200, { data: null });
}

test("discover: a studio linked only by TPDB site slug dedupes to one tile", async () => {
  const tpdbFixture = await listen(slugTpdbHandler);
  const stashFixture = await listen(unbatchStash(slugStashHandler));
  const prevTpdb = process.env.TPDB_BASE_URL;
  const prevStash = process.env.STASHDB_BASE_URL;
  process.env.TPDB_BASE_URL = tpdbFixture.url;
  process.env.STASHDB_BASE_URL = stashFixture.url;
  // The suite's member session: like the neighboring discover tests, this
  // test runs after the setup/admin phases established it.
  try {
    const res = await call("GET", "/api/discovery/facets?kind=studios", {
      cookie: member,
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      tiles: {
        facet: string;
        provider: string;
        id: string;
        name: string;
        linked?: { provider: string; id: string };
      }[];
      errors: unknown[];
    };
    // The slug-publishing StashDB studio survives as the one tile and its
    // linked carries the canonical site uuid, not the slug; the TPDB uuid
    // tile is deduped away. A studio whose slug resolves to nothing stays
    // unlinked rather than publishing the slug as an id.
    assert.deepEqual(body.tiles, [
      {
        facet: "studio",
        provider: "stashdb",
        id: SLUG_STASH_ABSENT,
        name: "Ghost Slug Studio",
      },
      {
        facet: "studio",
        provider: "stashdb",
        id: SLUG_STASH_STUDIO,
        name: "Slug Studio",
        linked: { provider: "tpdb", id: SLUG_TPDB_STUDIO },
      },
    ]);
    assert.deepEqual(body.errors, []);
  } finally {
    process.env.TPDB_BASE_URL = prevTpdb;
    process.env.STASHDB_BASE_URL = prevStash;
    // keep-alive sockets would hold server.close() open otherwise.
    tpdbFixture.server.closeAllConnections?.();
    tpdbFixture.server.close();
    stashFixture.server.closeAllConnections?.();
    stashFixture.server.close();
  }
});

// --- Wave A: follows, tag facet, bulk requests ---

// json() arrives untyped and no schema validator exists in this suite; these
// are the wire shapes the new routes return.
interface FollowShape {
  id: string;
  reference: { provider: string; kind: string; id: string };
  name: string;
  imageUrl: string | null;
  createdAt: number;
  linked: { provider: string; kind: string; id: string } | null;
}

interface BulkCounters {
  requested: number;
  skipped: number;
  autoApproved: number;
  failed: { id: string; code: string }[];
  scanned: number;
  /** Absent when a `request_limit` stop ends the pass: the body must not
   * invite another pass while the account cannot hold one more request. */
  capped?: boolean;
  error?: { code: string; message: string };
}

test("follows need a session, an accepted origin, and a performer reference", async () => {
  assert.equal((await call("GET", "/api/follows")).status, 401);
  assert.equal(
    (
      await call("POST", "/api/follows", {
        body: {
          performer: {
            provider: "tpdb",
            kind: "performer",
            id: TPDB_PERFORMER,
          },
          name: "Fixture Performer",
        },
      })
    ).status,
    401,
  );

  // member2's live session comes from the identity test above.
  // Mutations sit behind the same origin guard as every other route.
  await errorShape(
    await call("POST", "/api/follows", {
      origin: null,
      cookie: member2,
      body: {
        performer: { provider: "tpdb", kind: "performer", id: TPDB_PERFORMER },
        name: "Fixture Performer",
      },
    }),
    403,
  );

  // A movie is requestable media, never a followable performer.
  const notPerformer = await errorShape(
    await call("POST", "/api/follows", {
      cookie: member2,
      body: {
        performer: { provider: "tpdb", kind: "movie", id: TPDB_MOVIE },
        name: "Fixture Movie 1",
      },
    }),
  );
  assert.equal(notPerformer.code, "invalid_field");
});

test("a follow stores the performer snapshot, lists only for its owner, and repeats collide", async () => {
  const created = await call("POST", "/api/follows", {
    cookie: member2,
    body: {
      performer: { provider: "tpdb", kind: "performer", id: TPDB_PERFORMER },
      name: "Fixture Performer",
      imageUrl: "https://cdn.theporndb.net/fixture-poster.jpg",
    },
  });
  assert.equal(created.status, 201);
  const createdBody = (await created.json()) as { follow: FollowShape };
  const follow = createdBody.follow;
  assert.deepEqual(follow.reference, {
    provider: "tpdb",
    kind: "performer",
    id: TPDB_PERFORMER,
  });
  assert.equal(follow.name, "Fixture Performer");
  assert.equal(follow.imageUrl, "https://cdn.theporndb.net/fixture-poster.jpg");
  assert.ok(follow.id);
  assert.ok(follow.createdAt > 0);

  const mine = await call("GET", "/api/follows", { cookie: member2 });
  assert.equal(mine.status, 200);
  const mineBody = (await mine.json()) as { follows: FollowShape[] };
  assert.deepEqual(
    mineBody.follows.map((f) => f.id),
    [follow.id],
  );
  // Follows are personal: the owner's list stays empty.
  const ownerList = await call("GET", "/api/follows", { cookie: owner });
  assert.equal(ownerList.status, 200);
  const ownerListBody = (await ownerList.json()) as { follows: unknown[] };
  assert.deepEqual(ownerListBody.follows, []);

  const dup = await call("POST", "/api/follows", {
    cookie: member2,
    body: {
      performer: { provider: "tpdb", kind: "performer", id: TPDB_PERFORMER },
      name: "Fixture Performer",
    },
  });
  assert.equal(dup.status, 409);
  const dupBody = (await dup.json()) as { error: { code: string } };
  assert.equal(dupBody.error.code, "already_following");
});

test("a follow whose image URL is not provider artwork is accepted with a null snapshot", async () => {
  // Deliberate degradation: the snapshot is cosmetic, the follow is not lost.
  const created = await call("POST", "/api/follows", {
    cookie: member2,
    body: {
      performer: {
        provider: "stashdb",
        kind: "performer",
        id: STASH_PERFORMER,
      },
      name: "Fixture Stash Performer",
      imageUrl: "https://evil.example/poster.jpg",
    },
  });
  assert.equal(created.status, 201);
  const createdBody = (await created.json()) as { follow: FollowShape };
  assert.equal(createdBody.follow.imageUrl, null);
  assert.equal(createdBody.follow.reference.id, STASH_PERFORMER);
});

test("unfollowing removes the follow once and then reports follow_not_found", async () => {
  const created = await call("POST", "/api/follows", {
    cookie: member2,
    body: {
      performer: { provider: "tpdb", kind: "performer", id: TPDB_PERFORMER2 },
      name: "Second Fixture Performer",
    },
  });
  assert.equal(created.status, 201);

  await errorShape(
    await call("DELETE", `/api/follows/tpdb/${TPDB_PERFORMER2}`, {
      origin: null,
      cookie: member2,
    }),
    403,
  );
  const gone = await call("DELETE", `/api/follows/tpdb/${TPDB_PERFORMER2}`, {
    cookie: member2,
  });
  assert.equal(gone.status, 204);
  assert.equal(await gone.text(), "");

  // A repeat and a foreign delete are the same indistinguishable 404.
  const again = await call("DELETE", `/api/follows/tpdb/${TPDB_PERFORMER2}`, {
    cookie: member2,
  });
  assert.equal(again.status, 404);
  const againBody = (await again.json()) as { error: { code: string } };
  assert.equal(againBody.error.code, "follow_not_found");
  const foreign = await call("DELETE", `/api/follows/tpdb/${TPDB_PERFORMER}`, {
    cookie: owner,
  });
  assert.equal(foreign.status, 404);
  const foreignBody = (await foreign.json()) as { error: { code: string } };
  assert.equal(foreignBody.error.code, "follow_not_found");

  // The foreign delete touched nothing, and the id was never removed.
  const list = await call("GET", "/api/follows", { cookie: member2 });
  const listBody = (await list.json()) as { follows: FollowShape[] };
  assert.deepEqual(
    listBody.follows.map((f) => f.reference.id).sort(),
    [STASH_PERFORMER, TPDB_PERFORMER].sort(),
  );

  // A malformed id is refused before any deletion is attempted.
  const malformed = await errorShape(
    await call("DELETE", "/api/follows/tpdb/not-a-uuid", { cookie: member2 }),
  );
  assert.equal(malformed.code, "invalid_reference");
});

test("one follow covers both metadata sources, lists the performer once, and unfollows as one", async () => {
  const created = await call("POST", "/api/follows", {
    cookie: member2,
    body: {
      performer: { provider: "tpdb", kind: "performer", id: TPDB_PERFORMER4 },
      name: "Linked Fixture Performer",
    },
  });
  assert.equal(created.status, 201);
  const follow = ((await created.json()) as { follow: FollowShape }).follow;
  // The counterpart comes from the provider's own published URL, resolved on
  // the way in; the response says so.
  assert.deepEqual(follow.linked, {
    provider: "stashdb",
    kind: "performer",
    id: STASH_PERFORMER2,
  });

  // One person, one entry: the StashDB row exists but never doubles the list.
  const listed = async () => {
    const res = await call("GET", "/api/follows", { cookie: member2 });
    return ((await res.json()) as { follows: FollowShape[] }).follows;
  };
  const after = await listed();
  assert.equal(
    after.filter((f) => f.reference.id === TPDB_PERFORMER4).length,
    1,
  );
  assert.equal(
    after.some((f) => f.reference.id === STASH_PERFORMER2),
    false,
  );

  // Unfollowing from the StashDB side proves that row was really created,
  // and takes the pair with it.
  const dropped = await call(
    "DELETE",
    `/api/follows/stashdb/${STASH_PERFORMER2}`,
    { cookie: member2 },
  );
  assert.equal(dropped.status, 204);
  const remaining = await listed();
  assert.equal(
    remaining.some((f) => f.reference.id === TPDB_PERFORMER4),
    false,
  );
});

test("a counterpart already followed on its own still folds into one 201 follow", async () => {
  // The documented benign conflict: the StashDB side is followed standalone
  // first, so the counterpart insert hits the unique conflict and stays
  // swallowed — the pair still answers 201 and lists as one identity.
  const standalone = await call("POST", "/api/follows", {
    cookie: member2,
    body: {
      performer: {
        provider: "stashdb",
        kind: "performer",
        id: STASH_PERFORMER2,
      },
      name: "Linked Fixture Performer",
    },
  });
  assert.equal(standalone.status, 201);
  const paired = await call("POST", "/api/follows", {
    cookie: member2,
    body: {
      performer: { provider: "tpdb", kind: "performer", id: TPDB_PERFORMER4 },
      name: "Linked Fixture Performer",
    },
  });
  assert.equal(paired.status, 201);
  const listed = await call("GET", "/api/follows", { cookie: member2 });
  // Wire JSON boundary: the suite's FollowShape list, cast once by name.
  const listedBody = (await listed.json()) as { follows: FollowShape[] };
  assert.equal(
    listedBody.follows.filter(
      (f) =>
        f.reference.id === TPDB_PERFORMER4 ||
        f.reference.id === STASH_PERFORMER2,
    ).length,
    1,
  );
  // Unfollowing the pair restores the baseline for later tests.
  const dropped = await call(
    "DELETE",
    `/api/follows/stashdb/${STASH_PERFORMER2}`,
    { cookie: member2 },
  );
  assert.equal(dropped.status, 204);
});

test("a counterpart write failure surfaces a named error and commits nothing", async () => {
  // A real storage fault, not a provider outage: a trigger aborts only the
  // counterpart row's insert. That abort is not a unique conflict, so the
  // route must refuse with a named error rather than answer 201 with the
  // pair half-recorded — and because both rows share one transaction, the
  // refusal commits nothing.
  const db = new DatabaseSync(join(apiDataDir, "velvarr.sqlite"));
  db.exec(
    `CREATE TRIGGER velv54_counterpart_fault BEFORE INSERT ON performer_follows
     WHEN NEW.account_id = '${MEMBER2_ID}' AND NEW.provider = 'stashdb'
       AND NEW.external_id = '${STASH_PERFORMER2}'
     BEGIN SELECT RAISE(ABORT, 'sabotaged counterpart insert'); END`,
  );
  try {
    const created = await call("POST", "/api/follows", {
      cookie: member2,
      body: {
        performer: {
          provider: "tpdb",
          kind: "performer",
          id: TPDB_PERFORMER4,
        },
        name: "Linked Fixture Performer",
      },
    });
    assert.equal(created.status, 500);
    assert.equal((await errorShape(created, 500)).code, "internal");
  } finally {
    db.exec("DROP TRIGGER velv54_counterpart_fault");
    db.close();
  }
  // The rollback left no half-pair: neither side is followed, so the
  // client's "not following" state is truthful and a retry starts clean.
  const listed = await call("GET", "/api/follows", { cookie: member2 });
  // Wire JSON boundary: the suite's FollowShape list, cast once by name.
  const listedBody = (await listed.json()) as { follows: FollowShape[] };
  assert.equal(
    listedBody.follows.filter(
      (f) =>
        f.reference.id === TPDB_PERFORMER4 ||
        f.reference.id === STASH_PERFORMER2,
    ).length,
    0,
  );
});

test("a user merge folds two standalone follows into one identity", async () => {
  // No provider publishes a URL between these entries, so each follow goes
  // in standalone (the counterpart lookup resolves nothing to pair).
  const followStandalone = async (
    provider: "tpdb" | "stashdb",
    id: string,
    name: string,
  ) => {
    const res = await call("POST", "/api/follows", {
      cookie: member2,
      body: { performer: { provider, kind: "performer", id }, name },
    });
    assert.equal(res.status, 201);
    const body = (await res.json()) as { follow: FollowShape };
    assert.equal(body.follow.linked, null);
    return body.follow;
  };
  await followStandalone(
    "tpdb",
    TPDB_PERFORMER5,
    "User-Merged Fixture Performer",
  );
  await followStandalone(
    "stashdb",
    STASH_PERFORMER3,
    "User-Merged Fixture Performer",
  );

  const merged = await call("POST", "/api/follows/merge", {
    cookie: member2,
    body: {
      performer: { provider: "tpdb", kind: "performer", id: TPDB_PERFORMER5 },
      counterpart: {
        provider: "stashdb",
        kind: "performer",
        id: STASH_PERFORMER3,
      },
    },
  });
  assert.equal(merged.status, 200);
  const mergedBody = (await merged.json()) as { follow: FollowShape };
  // The survivor is the requested performer row, now naming the counterpart
  // exactly as a provider-published pair would.
  assert.equal(mergedBody.follow.reference.id, TPDB_PERFORMER5);
  assert.deepEqual(mergedBody.follow.linked, {
    provider: "stashdb",
    kind: "performer",
    id: STASH_PERFORMER3,
  });

  // One person, one entry: the StashDB row folds away like a published pair.
  const list = await call("GET", "/api/follows", { cookie: member2 });
  const follows = ((await list.json()) as { follows: FollowShape[] }).follows;
  const pair = follows.filter(
    (f) =>
      f.reference.id === TPDB_PERFORMER5 || f.reference.id === STASH_PERFORMER3,
  );
  assert.equal(pair.length, 1);
  assert.equal(pair[0]?.reference.id, TPDB_PERFORMER5);

  // Unfollowing the survivor drops both rows of the user-asserted pair.
  const dropped = await call("DELETE", `/api/follows/tpdb/${TPDB_PERFORMER5}`, {
    cookie: member2,
  });
  assert.equal(dropped.status, 204);
  const after = await call("GET", "/api/follows", { cookie: member2 });
  const afterIds = (
    (await after.json()) as { follows: FollowShape[] }
  ).follows.map((f) => f.reference.id);
  assert.equal(afterIds.includes(TPDB_PERFORMER5), false);
  assert.equal(afterIds.includes(STASH_PERFORMER3), false);
});

test("a merge auto-follows the current performer without partial writes on a provider failure", async () => {
  const performer = {
    provider: "tpdb",
    kind: "performer",
    id: TPDB_PERFORMER5,
  };
  const counterpart = {
    provider: "stashdb",
    kind: "performer",
    id: STASH_PERFORMER3,
  };
  const listed = async () => {
    const res = await call("GET", "/api/follows", { cookie: member2 });
    assert.equal(res.status, 200);
    const body: { follows: FollowShape[] } = await res.json();
    return body.follows;
  };
  const baseline = await listed();
  const followed = await call("POST", "/api/follows", {
    cookie: member2,
    body: { performer: counterpart, name: "Saved StashDB snapshot" },
  });
  assert.equal(followed.status, 201);
  const followedBody: { follow: FollowShape } = await followed.json();
  assert.equal(followedBody.follow.linked, null);
  const before = await listed();

  try {
    resetMetaCache();
    tpdbFx.failPaths = [`/performers/${TPDB_PERFORMER5}`];
    const failed = await call("POST", "/api/follows/merge", {
      cookie: member2,
      body: { performer, counterpart },
    });
    assert.equal((await errorShape(failed, 502)).code, "upstream_unavailable");
    assert.deepEqual(await listed(), before);

    tpdbFx.failPaths = [];
    resetMetaCache();
    const merged = await call("POST", "/api/follows/merge", {
      cookie: member2,
      body: { performer, counterpart },
    });
    assert.equal(merged.status, 200);
    const mergedBody: { follow: FollowShape } = await merged.json();
    const follow = mergedBody.follow;
    assert.deepEqual(follow.reference, performer);
    assert.equal(follow.name, "User-Merged Fixture Performer");
    assert.deepEqual(follow.linked, counterpart);
    assert.deepEqual(
      (await listed()).filter(
        (f) =>
          f.reference.id === TPDB_PERFORMER5 ||
          f.reference.id === STASH_PERFORMER3,
      ),
      [follow],
    );

    const detail = await call(
      "GET",
      `/api/catalog/tpdb/performer/${TPDB_PERFORMER5}`,
      { cookie: member2 },
    );
    assert.equal(detail.status, 200);
    const detailBody: { link: { linked: unknown } } = await detail.json();
    assert.deepEqual(detailBody.link.linked, counterpart);

    const dropped = await call(
      "DELETE",
      `/api/follows/stashdb/${STASH_PERFORMER3}`,
      { cookie: member2 },
    );
    assert.equal(dropped.status, 204);
    assert.deepEqual(await listed(), baseline);
  } finally {
    tpdbFx.failPaths = [];
    resetMetaCache();
    // Remove either standalone row if an assertion stopped before the merge.
    await call("DELETE", `/api/follows/tpdb/${TPDB_PERFORMER5}`, {
      cookie: member2,
    });
    await call("DELETE", `/api/follows/stashdb/${STASH_PERFORMER3}`, {
      cookie: member2,
    });
  }
});

test("a follow survives a counterpart-lookup outage and names the failure", async () => {
  const performer = {
    provider: "tpdb",
    kind: "performer",
    id: TPDB_PERFORMER3,
  };
  const listed = async () => {
    const res = await call("GET", "/api/follows", { cookie: member2 });
    assert.equal(res.status, 200);
    const body: { follows: FollowShape[] } = await res.json();
    return body.follows;
  };
  const baseline = await listed();
  try {
    resetMetaCache();
    tpdbFx.failPaths = [`/performers/${TPDB_PERFORMER3}`];
    const created = await call("POST", "/api/follows", {
      cookie: member2,
      body: { performer, name: "Bulk Fixture Performer" },
    });
    // The follow itself survives the outage: 201, unpaired — but the 201
    // names the pairing failure beside it, so the outage never reads as
    // "the providers published no link".
    assert.equal(created.status, 201);
    // The follow `errors` array is SourceError-shaped like every other
    // errors array, so this pin gained the provider.
    const createdBody = (await created.json()) as {
      follow: FollowShape;
      errors?: { provider: string; code: string; message: string }[];
    };
    assert.deepEqual(createdBody.follow.reference, performer);
    assert.equal(createdBody.follow.linked, null);
    assert.deepEqual(createdBody.errors, [
      {
        provider: "tpdb",
        code: "upstream_unavailable",
        message: "TPDB reported an unexpected error.",
      },
    ]);

    // The stored row is the unpaired follow the outage left behind: the
    // merge flow can still repair it once the provider answers again.
    const stored = (await listed()).find(
      (f) => f.reference.id === TPDB_PERFORMER3,
    );
    assert.ok(stored);
    assert.equal(stored.linked, null);
  } finally {
    tpdbFx.failPaths = [];
    resetMetaCache();
  }
  // Cleanup: unfollow the outage's row, so later tests keep the baseline.
  const dropped = await call("DELETE", `/api/follows/tpdb/${TPDB_PERFORMER3}`, {
    cookie: member2,
  });
  assert.equal(dropped.status, 204);
  assert.deepEqual(await listed(), baseline);
});

test("a counterpart search outage names the failed provider on the follow and the catalog link", async () => {
  const performer = {
    provider: "tpdb",
    kind: "performer",
    id: TPDB_PERFORMER7,
  };
  const listed = async () => {
    const res = await call("GET", "/api/follows", { cookie: member2 });
    assert.equal(res.status, 200);
    const body: { follows: FollowShape[] } = await res.json();
    return body.follows;
  };
  const baseline = await listed();
  try {
    resetMetaCache();
    stashdbFx.fail = 5;
    const created = await call("POST", "/api/follows", {
      cookie: member2,
      body: { performer, name: "Identity-Linked Fixture Performer" },
    });
    // The primary detail read succeeds; only the StashDB name search fails,
    // so this pin proves the { ...explicit, failure } branch in
    // linkedPerformerCounterpart — the branch the primary-detail outage test
    // cannot reach.
    assert.equal(created.status, 201);
    const createdBody = (await created.json()) as {
      follow: FollowShape;
      errors?: { provider: string; code: string; message: string }[];
    };
    assert.deepEqual(createdBody.follow.reference, performer);
    assert.equal(createdBody.follow.linked, null);
    assert.deepEqual(createdBody.errors, [
      {
        provider: "stashdb",
        code: "upstream_unavailable",
        message: "StashDB reported an unexpected error.",
      },
    ]);
    // GET /api/catalog carries the same named failure on the link: the
    // performer page can tell a failed lookup from an honest "no link".
    const detail = await call(
      "GET",
      `/api/catalog/tpdb/performer/${TPDB_PERFORMER7}`,
      { cookie: member2 },
    );
    assert.equal(detail.status, 200);
    const detailBody = (await detail.json()) as {
      link: {
        linked?: unknown;
        failure?: { provider: string; code: string; message: string };
      };
    };
    assert.equal(detailBody.link.linked, undefined);
    assert.deepEqual(detailBody.link.failure, {
      provider: "stashdb",
      code: "upstream_unavailable",
      message: "StashDB reported an unexpected error.",
    });
  } finally {
    stashdbFx.fail = 0;
    resetMetaCache();
    await call("DELETE", `/api/follows/tpdb/${TPDB_PERFORMER7}`, {
      cookie: member2,
    });
    assert.deepEqual(await listed(), baseline);
  }
});

test("a merge auto-follows the StashDB side without partial writes on a provider failure", async () => {
  const performer = {
    provider: "stashdb",
    kind: "performer",
    id: STASH_PERFORMER3,
  };
  const counterpart = {
    provider: "tpdb",
    kind: "performer",
    id: TPDB_PERFORMER5,
  };
  const listed = async () => {
    const res = await call("GET", "/api/follows", { cookie: member2 });
    assert.equal(res.status, 200);
    const body: { follows: FollowShape[] } = await res.json();
    return body.follows;
  };
  const baseline = await listed();
  const followed = await call("POST", "/api/follows", {
    cookie: member2,
    body: { performer: counterpart, name: "Saved TPDB snapshot" },
  });
  assert.equal(followed.status, 201);
  const before = await listed();

  try {
    resetMetaCache();
    stashdbFx.fail = 5;
    const failed = await call("POST", "/api/follows/merge", {
      cookie: member2,
      body: { performer, counterpart },
    });
    assert.equal((await errorShape(failed, 502)).code, "upstream_unavailable");
    assert.deepEqual(await listed(), before);

    stashdbFx.fail = 0;
    resetMetaCache();
    const merged = await call("POST", "/api/follows/merge", {
      cookie: member2,
      body: { performer, counterpart },
    });
    assert.equal(merged.status, 200);
    const mergedBody: { follow: FollowShape } = await merged.json();
    const follow = mergedBody.follow;
    // The StashDB survivor carries the snapshot taken from its own provider
    // detail, and names the explicitly selected TPDB counterpart.
    assert.deepEqual(follow.reference, performer);
    assert.equal(follow.name, "User-Merged Fixture Performer");
    assert.deepEqual(follow.linked, counterpart);
    assert.deepEqual(
      (await listed()).filter(
        (f) =>
          f.reference.id === TPDB_PERFORMER5 ||
          f.reference.id === STASH_PERFORMER3,
      ),
      [follow],
    );

    // The stored merge reads as the pair's link from the StashDB page too.
    const detail = await call(
      "GET",
      `/api/catalog/stashdb/performer/${STASH_PERFORMER3}`,
      { cookie: member2 },
    );
    assert.equal(detail.status, 200);
    const detailBody: { link: { linked: unknown } } = await detail.json();
    assert.deepEqual(detailBody.link.linked, counterpart);

    // Unfollowing the TPDB side drops both rows of the pair.
    const dropped = await call(
      "DELETE",
      `/api/follows/tpdb/${TPDB_PERFORMER5}`,
      { cookie: member2 },
    );
    assert.equal(dropped.status, 204);
    assert.deepEqual(await listed(), baseline);
  } finally {
    stashdbFx.fail = 0;
    resetMetaCache();
    // Remove either standalone row if an assertion stopped before the merge.
    await call("DELETE", `/api/follows/tpdb/${TPDB_PERFORMER5}`, {
      cookie: member2,
    });
    await call("DELETE", `/api/follows/stashdb/${STASH_PERFORMER3}`, {
      cookie: member2,
    });
  }
});

test("an already-followed merge preserves its snapshots during a provider outage", async () => {
  const listed = async () => {
    const res = await call("GET", "/api/follows", { cookie: member2 });
    assert.equal(res.status, 200);
    const body: { follows: FollowShape[] } = await res.json();
    return body.follows;
  };
  const followedStandalone = async (
    provider: "tpdb" | "stashdb",
    id: string,
    name: string,
  ) => {
    const res = await call("POST", "/api/follows", {
      cookie: member2,
      body: {
        performer: { provider, kind: "performer", id },
        name,
        imageUrl: "https://cdn.theporndb.net/saved-follow.jpg",
      },
    });
    assert.equal(res.status, 201);
  };
  await followedStandalone("tpdb", TPDB_PERFORMER5, "Kept TPDB snapshot");
  await followedStandalone(
    "stashdb",
    STASH_PERFORMER3,
    "Kept StashDB snapshot",
  );
  const before = await listed();
  const survivor = before.find((f) => f.reference.id === TPDB_PERFORMER5);
  assert.ok(survivor);

  try {
    // A provider outage must not block a merge of saved follows.
    resetMetaCache();
    tpdbFx.fail = 5;
    stashdbFx.fail = 5;
    const merged = await call("POST", "/api/follows/merge", {
      cookie: member2,
      body: {
        performer: {
          provider: "tpdb",
          kind: "performer",
          id: TPDB_PERFORMER5,
        },
        counterpart: {
          provider: "stashdb",
          kind: "performer",
          id: STASH_PERFORMER3,
        },
      },
    });
    assert.equal(merged.status, 200);
    const mergedBody: { follow: FollowShape } = await merged.json();
    assert.deepEqual(mergedBody.follow, {
      ...survivor,
      linked: {
        provider: "stashdb",
        kind: "performer",
        id: STASH_PERFORMER3,
      },
    });

    // The pair folds to one entry carrying the survivor's snapshot; every
    // other follow is untouched.
    const after = await listed();
    const isPair = (f: FollowShape) =>
      f.reference.id === TPDB_PERFORMER5 || f.reference.id === STASH_PERFORMER3;
    assert.deepEqual(after.filter(isPair), [mergedBody.follow]);
    assert.deepEqual(
      after.filter((f) => !isPair(f)),
      before.filter((f) => !isPair(f)),
    );

    // Unfollowing the absorbed side still drops the whole pair.
    const dropped = await call(
      "DELETE",
      `/api/follows/stashdb/${STASH_PERFORMER3}`,
      { cookie: member2 },
    );
    assert.equal(dropped.status, 204);
    assert.deepEqual((await listed()).filter(isPair), []);
  } finally {
    tpdbFx.fail = 0;
    stashdbFx.fail = 0;
    resetMetaCache();
    await call("DELETE", `/api/follows/tpdb/${TPDB_PERFORMER5}`, {
      cookie: member2,
    });
    await call("DELETE", `/api/follows/stashdb/${STASH_PERFORMER3}`, {
      cookie: member2,
    });
  }
});

test("a merge refusal never leaves the auto-followed survivor behind", async () => {
  const listedIds = async () => {
    const res = await call("GET", "/api/follows", { cookie: member2 });
    assert.equal(res.status, 200);
    const body: { follows: FollowShape[] } = await res.json();
    return body.follows.map((f) => f.reference.id);
  };
  const baseline = await listedIds();

  // Authoritative provider absence: the unfollowed survivor is not in the
  // catalog at all, so the merge refuses before storage and follows nothing.
  const absent = await call("POST", "/api/follows/merge", {
    cookie: member2,
    body: {
      performer: {
        provider: "tpdb",
        kind: "performer",
        id: TPDB_PERFORMER6,
      },
      counterpart: {
        provider: "stashdb",
        kind: "performer",
        id: STASH_PERFORMER3,
      },
    },
  });
  assert.equal(absent.status, 404);
  assert.equal((await errorShape(absent)).code, "catalog_not_found");
  assert.deepEqual(await listedIds(), baseline);

  // Conflict rollback: the survivor would be auto-followed, but the
  // counterpart is already merged with a third entry. The 409 rolls the new
  // survivor row back inside the merge transaction.
  const followStandalone = async (
    provider: "tpdb" | "stashdb",
    id: string,
    name: string,
  ) => {
    const res = await call("POST", "/api/follows", {
      cookie: member2,
      body: { performer: { provider, kind: "performer", id }, name },
    });
    assert.equal(res.status, 201);
  };
  await followStandalone(
    "tpdb",
    TPDB_PERFORMER5,
    "User-Merged Fixture Performer",
  );
  await followStandalone(
    "stashdb",
    STASH_PERFORMER3,
    "User-Merged Fixture Performer",
  );
  const paired = await call("POST", "/api/follows/merge", {
    cookie: member2,
    body: {
      performer: { provider: "tpdb", kind: "performer", id: TPDB_PERFORMER5 },
      counterpart: {
        provider: "stashdb",
        kind: "performer",
        id: STASH_PERFORMER3,
      },
    },
  });
  assert.equal(paired.status, 200);

  const conflict = await call("POST", "/api/follows/merge", {
    cookie: member2,
    body: {
      performer: {
        provider: "tpdb",
        kind: "performer",
        id: TPDB_PERFORMER3,
      },
      counterpart: {
        provider: "stashdb",
        kind: "performer",
        id: STASH_PERFORMER3,
      },
    },
  });
  assert.equal(conflict.status, 409);
  assert.equal((await errorShape(conflict)).code, "already_linked");
  // No partial follow: the auto-followed survivor is rolled back, and the
  // standing pair still folds to one entry.
  const after = await listedIds();
  assert.equal(after.includes(TPDB_PERFORMER3), false);
  assert.equal(
    after.filter((id) => id === TPDB_PERFORMER5 || id === STASH_PERFORMER3)
      .length,
    1,
  );

  // Cleanup: every fresh id unfollowed, so later tests see the unchanged
  // baseline (unfollowing the survivor drops its absorbed pair too).
  const dropped = await call("DELETE", `/api/follows/tpdb/${TPDB_PERFORMER5}`, {
    cookie: member2,
  });
  assert.equal(dropped.status, 204);
  assert.deepEqual(await listedIds(), baseline);
});

test("a follow whose image url exceeds the pinned limit is refused at the storage root", async () => {
  const sess = await loginAs("member2");
  const listedIds = async () => {
    const res = await call("GET", "/api/follows", { cookie: sess });
    assert.equal(res.status, 200);
    const body: { follows: FollowShape[] } = await res.json();
    return body.follows.map((f) => f.reference.id);
  };
  const baseline = await listedIds();
  // Shaped to pass the provider-artwork gate: the artwork check alone (the
  // deliberate null-snapshot degradation) must not absorb an overlong url.
  const long = `https://cdn.theporndb.net/${"a".repeat(FOLLOW_IMAGE_URL_MAX)}`;
  const created = await call("POST", "/api/follows", {
    cookie: sess,
    body: {
      performer: { provider: "tpdb", kind: "performer", id: randomUUID() },
      name: "Overlong Snapshot",
      imageUrl: long,
    },
  });
  assert.equal(created.status, 400);
  const createdBody = await errorShape(created);
  assert.equal(createdBody.code, "invalid_field");
  // The refusal stored nothing: the baseline is untouched.
  assert.deepEqual(await listedIds(), baseline);
});

test("follows are capped per account: the follow past the cap is refused and the list stays at the cap", async () => {
  const sess = await loginAs("member2");
  const listed = async () => {
    const res = await call("GET", "/api/follows", { cookie: sess });
    assert.equal(res.status, 200);
    const body: { follows: FollowShape[] } = await res.json();
    return body.follows;
  };
  const me = await call("GET", "/api/me", { cookie: sess });
  assert.equal(me.status, 200);
  const meBody = (await me.json()) as { account: { id: string } };
  const accountId = meBody.account.id;
  const baseline = await listed();
  // Seed through the storage root up to the cap: the cap is storage law for
  // every writer; the route refusal below is the wire contract under test.
  const ref = (i: number) => ({
    provider: "tpdb" as const,
    kind: "performer" as const,
    id: `e1a7c3d9-4f2b-4c8e-a5d6-${String(i).padStart(12, "0")}`,
  });
  const seeded: string[] = [];
  const room = FOLLOW_CAP_PER_ACCOUNT - baseline.length;
  try {
    for (let i = 0; i < room; i++) {
      followPerformer(accountId, ref(i), "Cap Filler", null);
      seeded.push(ref(i).id);
    }
    const refused = await call("POST", "/api/follows", {
      cookie: sess,
      body: {
        performer: ref(FOLLOW_CAP_PER_ACCOUNT),
        name: "One Too Many",
      },
    });
    assert.equal(refused.status, 409);
    const refusedBody = await errorShape(refused);
    assert.equal(refusedBody.code, "follow_cap_reached");
    // Rows can never exceed the cap, so the full-scan list answers at most
    // the cap.
    assert.equal((await listed()).length, FOLLOW_CAP_PER_ACCOUNT);
  } finally {
    // Restore the baseline every later test reads: unfollow exactly what
    // this test seeded (the refusals above stored nothing).
    for (const id of seeded) {
      unfollowPerformer(accountId, "tpdb", id);
    }
  }
  assert.deepEqual(
    (await listed()).map((f) => f.id).sort(),
    baseline.map((f) => f.id).sort(),
  );
});

test("a merge refuses same-provider, missing-catalog, and already-merged entries", async () => {
  assert.equal(
    (
      await call("POST", "/api/follows/merge", {
        body: {
          performer: {
            provider: "tpdb",
            kind: "performer",
            id: TPDB_PERFORMER5,
          },
          counterpart: {
            provider: "stashdb",
            kind: "performer",
            id: STASH_PERFORMER3,
          },
        },
      })
    ).status,
    401,
  );

  // Same provider is refused before any storage read: neither side is
  // followed here, and the 400 still wins.
  const sameProvider = await call("POST", "/api/follows/merge", {
    cookie: member2,
    body: {
      performer: { provider: "tpdb", kind: "performer", id: TPDB_PERFORMER3 },
      counterpart: {
        provider: "tpdb",
        kind: "performer",
        id: TPDB_PERFORMER2,
      },
    },
  });
  assert.equal(sameProvider.status, 400);
  assert.equal((await errorShape(sameProvider)).code, "invalid_field");

  const follow = async (
    provider: "tpdb" | "stashdb",
    id: string,
    name: string,
  ) => {
    const res = await call("POST", "/api/follows", {
      cookie: member2,
      body: { performer: { provider, kind: "performer", id }, name },
    });
    assert.equal(res.status, 201);
  };
  const merge = (
    performer: { provider: string; id: string },
    counterpart: { provider: string; id: string },
  ) =>
    call("POST", "/api/follows/merge", {
      cookie: member2,
      body: {
        performer: { ...performer, kind: "performer" },
        counterpart: { ...counterpart, kind: "performer" },
      },
    });
  const tpdb5 = { provider: "tpdb", id: TPDB_PERFORMER5 };
  const stash3 = { provider: "stashdb", id: STASH_PERFORMER3 };

  await follow("tpdb", TPDB_PERFORMER5, "User-Merged Fixture Performer");
  // A counterpart the provider does not have refuses with 404
  // catalog_not_found. The survivor is already followed here, so the only
  // provider read is the counterpart's snapshot.
  const gone = { provider: "stashdb", id: STASH_PERFORMER_GONE };
  const missingCounterpart = await merge(tpdb5, gone);
  assert.equal(missingCounterpart.status, 404);
  assert.equal(
    (await errorShape(missingCounterpart)).code,
    "catalog_not_found",
  );
  // Neither side followed: the merge follows the survivor from its provider
  // snapshot, the missing counterpart refuses, and the refusal rolls the new
  // survivor row back.
  const missingSurvivor = await merge(
    { provider: "tpdb", id: TPDB_PERFORMER3 },
    gone,
  );
  assert.equal(missingSurvivor.status, 404);
  assert.equal((await errorShape(missingSurvivor)).code, "catalog_not_found");
  // Neither refusal left a follow behind: the list still holds exactly the
  // three pre-existing entries.
  const refusalList = await call("GET", "/api/follows", { cookie: member2 });
  const refusalBody: { follows: FollowShape[] } = await refusalList.json();
  assert.deepEqual(
    refusalBody.follows.map((f) => f.reference.id).sort(),
    [STASH_PERFORMER, TPDB_PERFORMER, TPDB_PERFORMER5].sort(),
  );

  // Contract moved (docs/specs/performer-matches.md, "Merge"): this call
  // used to refuse with 404 follow_not_found because the StashDB
  // counterpart was not followed. A match suggestion's one-click Merge now
  // follows the counterpart from its provider snapshot, so the same merge
  // succeeds and links the pair.
  const merged = await merge(tpdb5, stash3);
  assert.equal(merged.status, 200);
  const mergedBody = (await merged.json()) as { follow: FollowShape };
  assert.equal(mergedBody.follow.reference.id, TPDB_PERFORMER5);
  assert.deepEqual(mergedBody.follow.linked, {
    provider: "stashdb",
    kind: "performer",
    id: STASH_PERFORMER3,
  });

  // The survivor is already merged: a third entry cannot join.
  await follow("stashdb", STASH_PERFORMER4, "Third Fixture Performer");
  const survivorLinked = await merge(tpdb5, {
    provider: "stashdb",
    id: STASH_PERFORMER4,
  });
  assert.equal(survivorLinked.status, 409);
  assert.equal((await errorShape(survivorLinked)).code, "already_linked");
  // The same refusal with an unfollowed counterpart: its auto-followed row
  // is rolled back with the 409.
  const survivorLinkedFresh = await merge(tpdb5, {
    provider: "stashdb",
    id: STASH_PERFORMER_DECOY,
  });
  assert.equal(survivorLinkedFresh.status, 409);
  assert.equal((await errorShape(survivorLinkedFresh)).code, "already_linked");
  const afterFresh = await call("GET", "/api/follows", { cookie: member2 });
  assert.equal(
    ((await afterFresh.json()) as { follows: FollowShape[] }).follows.some(
      (f) =>
        f.reference.id === STASH_PERFORMER_DECOY ||
        f.linked?.id === STASH_PERFORMER_DECOY,
    ),
    false,
  );
  // Reverse direction: merging from the absorbed side's page is the same 409.
  const absorbedSide = await merge(
    { provider: "stashdb", id: STASH_PERFORMER3 },
    tpdb5,
  );
  assert.equal(absorbedSide.status, 409);
  assert.equal((await errorShape(absorbedSide)).code, "already_linked");
  // An unlinked survivor cannot absorb an entry a third row already names.
  await follow("tpdb", TPDB_PERFORMER6, "Fourth Fixture Performer");
  const namedByThird = await merge(
    { provider: "tpdb", id: TPDB_PERFORMER6 },
    stash3,
  );
  assert.equal(namedByThird.status, 409);
  assert.equal((await errorShape(namedByThird)).code, "already_linked");

  // Cleanup: every fresh id unfollowed, so later tests see the unchanged
  // baseline (unfollowing the survivor drops its absorbed pair too).
  const drop = (provider: string, id: string) =>
    call("DELETE", `/api/follows/${provider}/${id}`, { cookie: member2 });
  assert.equal((await drop("tpdb", TPDB_PERFORMER5)).status, 204);
  assert.equal((await drop("stashdb", STASH_PERFORMER4)).status, 204);
  assert.equal((await drop("tpdb", TPDB_PERFORMER6)).status, 204);
  const baseline = await call("GET", "/api/follows", { cookie: member2 });
  const baselineIds = (
    (await baseline.json()) as { follows: FollowShape[] }
  ).follows
    .map((f) => f.reference.id)
    .sort();
  assert.deepEqual(baselineIds, [STASH_PERFORMER, TPDB_PERFORMER].sort());
});

test("performer match suggestions offer the other provider's probable record", async () => {
  const matches = (provider: string, kind: string, id: string) =>
    call("GET", `/api/catalog/${provider}/${kind}/${id}/matches`, {
      cookie: member2,
    });
  type MatchesBody = {
    suggestions: {
      reference: { provider: string; kind: string; id: string };
      title: string;
      score: number;
      confidence: string;
      signals: { key: string; verdict: string; points: number }[];
    }[];
    searched: string[];
    incomplete: string[];
    errors: unknown[];
  };
  assert.equal(
    (
      await call(
        "GET",
        `/api/catalog/tpdb/performer/${TPDB_PERFORMER_MATCH}/matches`,
      )
    ).status,
    401,
  );

  // TPDB side: the same-named StashDB record with the same birth date and
  // gender is offered; the same-named decoy of another gender is not.
  const fromTpdb = await matches("tpdb", "performer", TPDB_PERFORMER_MATCH);
  assert.equal(fromTpdb.status, 200);
  const tpdbBody = (await fromTpdb.json()) as MatchesBody;
  assert.deepEqual(tpdbBody.searched, [MATCH_NAME]);
  assert.deepEqual(tpdbBody.incomplete, []);
  assert.deepEqual(tpdbBody.errors, []);
  assert.deepEqual(
    tpdbBody.suggestions.map((s) => s.reference),
    [{ provider: "stashdb", kind: "performer", id: STASH_PERFORMER_MATCH }],
  );
  const stashHit = tpdbBody.suggestions[0]!;
  assert.equal(stashHit.title, MATCH_NAME);
  assert.ok(stashHit.score >= 55, `score ${stashHit.score}`);
  assert.deepEqual(
    stashHit.signals
      .filter((s) => s.key === "birthDate")
      .map((s) => [s.verdict, s.points]),
    [["match", 40]],
  );
  assert.equal(
    stashHit.signals.some((s) => s.verdict === "conflict"),
    false,
  );

  // The reverse: the StashDB record's page offers the TPDB record.
  const fromStash = await matches(
    "stashdb",
    "performer",
    STASH_PERFORMER_MATCH,
  );
  assert.equal(fromStash.status, 200);
  const stashBody = (await fromStash.json()) as MatchesBody;
  assert.deepEqual(stashBody.searched, [MATCH_NAME]);
  assert.deepEqual(stashBody.errors, []);
  assert.deepEqual(
    stashBody.suggestions.map((s) => s.reference),
    [{ provider: "tpdb", kind: "performer", id: TPDB_PERFORMER_MATCH }],
  );
  assert.ok(stashBody.suggestions[0]!.score >= 55);

  // Only performers have matches.
  const movie = await matches("tpdb", "movie", TPDB_MOVIE);
  assert.equal(movie.status, 400);
  assert.equal((await errorShape(movie)).code, "invalid_reference");

  // A performer whose record publishes its StashDB counterpart needs no
  // suggestion: the answer is empty and no StashDB search runs.
  const dispatchesBefore = stashDispatches.count;
  const linked = await matches("tpdb", "performer", TPDB_PERFORMER4);
  assert.equal(linked.status, 200);
  assert.deepEqual(await linked.json(), {
    suggestions: [],
    searched: [],
    incomplete: [],
    errors: [],
  });
  assert.equal(stashDispatches.count, dispatchesBefore);
});

test("match suggestions name an unconfigured other provider once and never search it", async () => {
  // boot() arms the fixture env so a --test-name-pattern run that filters to
  // only this test still has an initialized app to sign into; its own login
  // leaves the shared member2 session alone.
  await boot();
  const cookie = await loginAs("member2");
  // `searched` lists only queries that ran to an answer. With StashDB
  // unconfigured nothing runs, so the response carries one named error and
  // an empty `searched` — never a searched list of queries that all failed,
  // which the panel would read as a comparison Velvarr never made.
  const prevStash = process.env.STASHDB_API_KEY;
  delete process.env.STASHDB_API_KEY;
  try {
    const dispatchesBefore = stashDispatches.count;
    const res = await call(
      "GET",
      `/api/catalog/tpdb/performer/${TPDB_PERFORMER_MATCH}/matches`,
      { cookie },
    );
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      suggestions: [],
      searched: [],
      incomplete: [],
      errors: [
        {
          provider: "stashdb",
          code: "provider_not_configured",
          message: "StashDB credentials are not configured.",
        },
      ],
    });
    assert.equal(stashDispatches.count, dispatchesBefore);
  } finally {
    process.env.STASHDB_API_KEY = prevStash;
  }
});

test("a suggestion's merge follows both unfollowed sides and links them", async () => {
  const listed = async () => {
    const res = await call("GET", "/api/follows", { cookie: member2 });
    assert.equal(res.status, 200);
    return ((await res.json()) as { follows: FollowShape[] }).follows;
  };
  const baseline = await listed();
  const isPair = (f: FollowShape) =>
    f.reference.id === TPDB_PERFORMER_MATCH ||
    f.reference.id === STASH_PERFORMER_MATCH;
  assert.deepEqual(baseline.filter(isPair), []);
  const counterpart = {
    provider: "stashdb",
    kind: "performer",
    id: STASH_PERFORMER_MATCH,
  };
  try {
    const merged = await call("POST", "/api/follows/merge", {
      cookie: member2,
      body: {
        performer: {
          provider: "tpdb",
          kind: "performer",
          id: TPDB_PERFORMER_MATCH,
        },
        counterpart,
      },
    });
    assert.equal(merged.status, 200);
    const follow = ((await merged.json()) as { follow: FollowShape }).follow;
    assert.deepEqual(follow.reference, {
      provider: "tpdb",
      kind: "performer",
      id: TPDB_PERFORMER_MATCH,
    });
    assert.equal(follow.name, MATCH_NAME);
    assert.deepEqual(follow.linked, counterpart);
    // One entry for the person: the survivor, naming its counterpart.
    const after = await listed();
    assert.deepEqual(after.filter(isPair), [follow]);
    assert.deepEqual(
      after.filter((f) => !isPair(f)),
      baseline.filter((f) => !isPair(f)),
    );
    // The account's merge is a counterpart: both pages stop suggesting.
    for (const path of [
      `tpdb/performer/${TPDB_PERFORMER_MATCH}`,
      `stashdb/performer/${STASH_PERFORMER_MATCH}`,
    ]) {
      const res = await call("GET", `/api/catalog/${path}/matches`, {
        cookie: member2,
      });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), {
        suggestions: [],
        searched: [],
        incomplete: [],
        errors: [],
      });
    }
  } finally {
    // Unfollowing the survivor drops the whole pair.
    await call("DELETE", `/api/follows/tpdb/${TPDB_PERFORMER_MATCH}`, {
      cookie: member2,
    });
  }
  assert.deepEqual(await listed(), baseline);
});

test("catalog detail resolves a user-merged pair's link from the stored merge", async () => {
  const follow = async (
    provider: "tpdb" | "stashdb",
    id: string,
    name: string,
  ) => {
    const res = await call("POST", "/api/follows", {
      cookie: member2,
      body: { performer: { provider, kind: "performer", id }, name },
    });
    assert.equal(res.status, 201);
  };
  await follow("tpdb", TPDB_PERFORMER5, "User-Merged Fixture Performer");
  await follow("stashdb", STASH_PERFORMER3, "User-Merged Fixture Performer");
  const merged = await call("POST", "/api/follows/merge", {
    cookie: member2,
    body: {
      performer: { provider: "tpdb", kind: "performer", id: TPDB_PERFORMER5 },
      counterpart: {
        provider: "stashdb",
        kind: "performer",
        id: STASH_PERFORMER3,
      },
    },
  });
  assert.equal(merged.status, 200);

  // The provider publishes no link for this performer; the account's own
  // merge is the only source, and it must replace unlinkedReason entirely.
  const detail = await call(
    "GET",
    `/api/catalog/tpdb/performer/${TPDB_PERFORMER5}`,
    { cookie: member2 },
  );
  assert.equal(detail.status, 200);
  const detailBody = (await detail.json()) as {
    link: { linked?: unknown; unlinkedReason?: unknown };
  };
  assert.deepEqual(detailBody.link, {
    linked: { provider: "stashdb", kind: "performer", id: STASH_PERFORMER3 },
  });
  assert.equal("unlinkedReason" in detailBody.link, false);

  // The absorbed side resolves the pair in reverse, from its own page.
  const absorbed = await call(
    "GET",
    `/api/catalog/stashdb/performer/${STASH_PERFORMER3}`,
    { cookie: member2 },
  );
  assert.equal(absorbed.status, 200);
  const absorbedBody = (await absorbed.json()) as {
    link: { linked?: unknown; unlinkedReason?: unknown };
  };
  assert.deepEqual(absorbedBody.link, {
    linked: { provider: "tpdb", kind: "performer", id: TPDB_PERFORMER5 },
  });
  assert.equal("unlinkedReason" in absorbedBody.link, false);

  // A performer nobody merged and no provider linked keeps the published
  // unlinked shape untouched.
  const unlinked = await call(
    "GET",
    `/api/catalog/tpdb/performer/${TPDB_PERFORMER3}`,
    { cookie: member2 },
  );
  assert.equal(unlinked.status, 200);
  const unlinkedBody = (await unlinked.json()) as {
    link: { linked?: unknown; unlinkedReason?: unknown };
  };
  assert.equal(unlinkedBody.link.linked, undefined);
  assert.match(
    typeof unlinkedBody.link.unlinkedReason === "string"
      ? unlinkedBody.link.unlinkedReason
      : "",
    /no explicit/,
  );

  // Cleanup: the baseline follow state again for the tests below.
  const dropped = await call("DELETE", `/api/follows/tpdb/${TPDB_PERFORMER5}`, {
    cookie: member2,
  });
  assert.equal(dropped.status, 204);
  const baseline = await call("GET", "/api/follows", { cookie: member2 });
  const baselineIds = (
    (await baseline.json()) as { follows: FollowShape[] }
  ).follows
    .map((f) => f.reference.id)
    .sort();
  assert.deepEqual(baselineIds, [STASH_PERFORMER, TPDB_PERFORMER].sort());
});

test("bulk requests file one pending intent per provider item with honest counters", async () => {
  assert.equal(
    (await call("POST", "/api/requests/bulk", { body: {} })).status,
    401,
  );
  await errorShape(
    await call("POST", "/api/requests/bulk", {
      origin: null,
      cookie: member,
      body: {
        performer: {
          provider: "tpdb",
          kind: "performer",
          id: TPDB_PERFORMER,
        },
        kind: "movie",
      },
    }),
    403,
  );
  // StashDB has no movie entity: refused before any upstream paging.
  const noStashMovie = await errorShape(
    await call("POST", "/api/requests/bulk", {
      cookie: member,
      body: {
        performer: {
          provider: "stashdb",
          kind: "performer",
          id: STASH_PERFORMER,
        },
        kind: "movie",
      },
    }),
  );
  assert.equal(noStashMovie.code, "invalid_query");

  const body = {
    performer: { provider: "tpdb", kind: "performer", id: TPDB_PERFORMER },
    kind: "movie",
  } as const;
  const first = await call("POST", "/api/requests/bulk", {
    cookie: member,
    body,
  });
  assert.equal(first.status, 200);
  const firstCounters = (await first.json()) as BulkCounters;
  assert.deepEqual(firstCounters, {
    requested: 1,
    skipped: 0,
    autoApproved: 0,
    failed: [],
    scanned: 1,
    capped: false,
  });

  // A repeat run is skipped, never failed, and never duplicates the row.
  const second = await call("POST", "/api/requests/bulk", {
    cookie: member,
    body,
  });
  assert.equal(second.status, 200);
  const secondCounters = (await second.json()) as BulkCounters;
  assert.equal(secondCounters.requested, 0);
  assert.equal(secondCounters.skipped, 1);
  assert.deepEqual(secondCounters.failed, []);

  const listed = await call("GET", "/api/requests", { cookie: owner });
  const listedBody = (await listed.json()) as {
    requests: {
      media: { provider: string; kind: string; id: string };
      decision: string;
    }[];
  };
  const rows = listedBody.requests.filter(
    (r) =>
      r.media.provider === "tpdb" &&
      r.media.kind === "movie" &&
      r.media.id === TPDB_MOVIE5,
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.decision, "pending");
});

test("bulk requests stop at the page ceiling when rows repeat, and re-run without duplicating", async () => {
  const body = {
    performer: { provider: "tpdb", kind: "performer", id: TPDB_PERFORMER_FULL },
    kind: "movie",
  } as const;
  const path = `/performers/${TPDB_PERFORMER_FULL}/movies`;
  const fullPage = new Set(TPDB_FULL_PAGE_MOVIES);
  const pendingTitles = async (): Promise<number> => {
    const listed = await call("GET", "/api/requests", { cookie: owner });
    const listedBody = (await listed.json()) as {
      requests: {
        media: { provider: string; kind: string; id: string };
        decision: string;
      }[];
    };
    return listedBody.requests.filter(
      (r) =>
        r.media.provider === "tpdb" &&
        r.media.kind === "movie" &&
        fullPage.has(r.media.id) &&
        r.decision === "pending",
    ).length;
  };

  // Moved pin: this fixture used to serve one row per page, so the cap took
  // 100 page reads; the page ceiling (BULK_SCAN_PAGES) now ends such a walk
  // early. Full 24-row pages are what a real filmography returns.
  tpdbFx.pageReads.delete(path);
  const first = await call("POST", "/api/requests/bulk", {
    cookie: member,
    body,
  });
  assert.equal(first.status, 200);
  const firstCounters = (await first.json()) as BulkCounters;
  // The filmography never runs dry and repeats the same 24 titles every
  // page, so the pre-filter skips them toward the 10-page ceiling: 24
  // distinct titles filed from page 1, every later repeat skipped during
  // collection, and the named ceiling stop closes the pass.
  assert.equal(tpdbFx.pageReads.get(path), BULK_SCAN_PAGES);
  assert.equal(firstCounters.capped, true);
  assert.equal(firstCounters.error?.code, "scan_ceiling");
  assert.equal(firstCounters.scanned, BULK_SCAN_PAGES * 24);
  assert.equal(firstCounters.requested, 24);
  assert.equal(firstCounters.skipped, (BULK_SCAN_PAGES - 1) * 24);
  assert.deepEqual(firstCounters.failed, []);
  assert.equal(await pendingTitles(), 24);

  const second = await call("POST", "/api/requests/bulk", {
    cookie: member,
    body,
  });
  assert.equal(second.status, 200);
  const secondCounters = (await second.json()) as BulkCounters;
  // Re-running files nothing new and duplicates nothing: every page now
  // holds only active intents, so the pass ends at the ceiling again.
  assert.equal(secondCounters.requested, 0);
  assert.equal(secondCounters.skipped, BULK_SCAN_PAGES * 24);
  assert.equal(secondCounters.scanned, BULK_SCAN_PAGES * 24);
  assert.equal(secondCounters.error?.code, "scan_ceiling");
  assert.deepEqual(secondCounters.failed, []);
  assert.equal(await pendingTitles(), 24);
});

test("a bulk scan over endless sparse pages stops at the page ceiling with a named error", async () => {
  const path = `/performers/${TPDB_PERFORMER_SPARSE}/movies`;
  tpdbFx.pageReads.delete(path);
  const res = await call("POST", "/api/requests/bulk", {
    cookie: member,
    body: {
      performer: {
        provider: "tpdb",
        kind: "performer",
        id: TPDB_PERFORMER_SPARSE,
      },
      kind: "movie",
    },
  });
  assert.equal(res.status, 200);
  const counters = (await res.json()) as BulkCounters;
  // One readable row per page never fills the cap, and the provider's next
  // link never ends: the walk stops at the ceiling, not at the listing end.
  assert.equal(tpdbFx.pageReads.get(path), BULK_SCAN_PAGES);
  assert.equal(counters.scanned, BULK_SCAN_PAGES);
  // The titles it did read are still filed (one distinct row, repeats
  // skipped), and the response says the pass is incomplete and why.
  assert.equal(counters.requested, 1);
  assert.equal(counters.skipped, BULK_SCAN_PAGES - 1);
  assert.equal(counters.capped, true);
  assert.equal(counters.error?.code, "scan_ceiling");
  assert.match(counters.error?.message ?? "", /page scan limit/);
});

test("a browse scan ceiling carries the query facts in the error details", async () => {
  // The UNREADABLE filmography keeps a provider `next` link alive forever
  // and serves only rows the mapper drops. A local include forces the
  // stream past the native fast path, so the scan can never fill the page:
  // it must stop at the ceiling, and the JSON payload must name the query
  // that has to shrink (VELV-167).
  resetMetaCache();
  try {
    const ceilingQuery =
      `performers=${encodeURIComponent(JSON.stringify([{ name: "Unreadable", tpdb: TPDB_PERFORMER_UNREADABLE }]))}` +
      `&include=${encodeURIComponent(JSON.stringify([{ name: "Fixture Tag A" }]))}` +
      "&page=1&perPage=24";
    const ceiling = await call(
      "GET",
      `/api/browse?type=movie&${ceilingQuery}`,
      { cookie: member },
    );
    assert.equal(ceiling.status, 422);
    const body = (await ceiling.json()) as {
      error: {
        code: string;
        message: string;
        details?: Record<string, unknown>;
      };
    };
    assert.equal(body.error.code, "query_too_broad");
    assert.deepEqual(body.error.details, {
      provider: "tpdb",
      upstreamPagesScanned: 40,
      requestedPage: 1,
      perPage: 24,
      include: [{ name: "Fixture Tag A" }],
    });
    // The same browse against a performer the fixture can serve answers
    // 200: the ceiling is the broad query's outcome, not the route's state.
    const served = await call(
      "GET",
      `/api/browse?type=movie&performers=${encodeURIComponent(JSON.stringify([{ name: "Family", tpdb: TPDB_PERFORMER_FAMILY }]))}&page=1&perPage=24`,
      { cookie: member },
    );
    assert.equal(served.status, 200);
    const servedBody = (await served.json()) as { error?: unknown };
    assert.equal(servedBody.error, undefined);
  } finally {
    // The ceiling run cached the endless filmography page for the full
    // TTL; the bulk-ceiling phases after this one count their own upstream
    // reads, so they must start cold.
    resetMetaCache();
  }
});

test("a worst-case fan-out browse stays at the request-level scan cap", async () => {
  // VELV-240: 5 fan-out ids x 5 studio seeds once opened 25 TPDB streams,
  // each free to walk MAX_SCAN_PAGES (40) pages — 1000 upstream reads for
  // one browse charged a single rate token. The fan group rides native (5
  // ids fit FANOUT_GROUP_CAP, the combined criterion fits
  // TAG_FILTER_ID_CAP); the 6-id group misses the cap and re-checks
  // locally against labels no fixture row carries, so every mapped row
  // drops and each stream walks the provider `next` links. The browse's
  // per-provider page pool caps the whole request at MAX_SCAN_PAGES reads.
  resetMetaCache();
  const studios = Array.from({ length: 5 }, (_, i) => ({
    name: `Amplify Studio ${i + 1}`,
    tpdb: amplificationStudioId(i + 1),
  }));
  const include = [
    // The anchored id puts the plan on the fan-out branch (anchoredIds
    // non-empty): one all-of stream per fan-group id, so the five studio
    // seeds open 25 TPDB streams.
    { name: "Fixture Tag A", tpdb: TAG_A },
    Array.from({ length: 5 }, (_, i) => ({
      name: `Amplify Fan ${i + 1}`,
      tpdb: amplificationFanId(i + 1),
    })),
    Array.from({ length: 6 }, (_, i) => ({
      name: `Amplify Off ${i + 1}`,
      tpdb: amplificationOffId(i + 1),
    })),
  ];
  const query =
    `studios=${encodeURIComponent(JSON.stringify(studios))}` +
    `&include=${encodeURIComponent(JSON.stringify(include))}` +
    "&page=1&perPage=24";
  tpdbFx.pageReads.delete("/movies");
  tpdbFx.amplifyTags = true;
  try {
    const res = await call("GET", `/api/browse?type=movie&${query}`, {
      cookie: member,
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as BrowsePageBody;
    // Every stream ended on the spent pool, so the page is the named
    // partial answer, never an outage-shaped 502.
    assert.deepEqual(
      body.errors.map((e) => ({ provider: e.provider, code: e.code })),
      [{ provider: "tpdb", code: "scan_ceiling" }],
    );
    assert.deepEqual(body.items, []);
    assert.equal(body.hasMore, false);
    const reads = tpdbFx.pageReads.get("/movies") ?? 0;
    assert.ok(
      reads > 0 && reads <= 40,
      `worst-case browse read ${reads} TPDB pages; the request-level cap is 40 (MAX_SCAN_PAGES)`,
    );
  } finally {
    tpdbFx.amplifyTags = false;
    tpdbFx.pageReads.delete("/movies");
    // The run cached the endless band pages for the full TTL; the bulk
    // phases after this one count their own upstream reads, so they must
    // start cold.
    resetMetaCache();
  }
});

test("a bulk scan stops at a provider page with no readable titles", async () => {
  const path = `/performers/${TPDB_PERFORMER_UNREADABLE}/movies`;
  tpdbFx.pageReads.delete(path);
  const res = await call("POST", "/api/requests/bulk", {
    cookie: member,
    body: {
      performer: {
        provider: "tpdb",
        kind: "performer",
        id: TPDB_PERFORMER_UNREADABLE,
      },
      kind: "movie",
    },
  });
  assert.equal(res.status, 200);
  const counters = (await res.json()) as BulkCounters;
  // Endless unreadable pages: one read, never a walk of the whole listing.
  assert.equal(tpdbFx.pageReads.get(path), 1);
  assert.deepEqual(counters, {
    requested: 0,
    skipped: 0,
    autoApproved: 0,
    failed: [],
    scanned: 0,
    capped: true,
    error: {
      code: "unreadable_page",
      message:
        "Stopped at provider page 1: it held no readable titles, so later titles were not requested.",
    },
  });
});

test("a second bulk run files the titles past the first 100", async () => {
  const body = {
    performer: {
      provider: "tpdb",
      kind: "performer",
      id: TPDB_PERFORMER_PAGING,
    },
    kind: "movie",
  } as const;
  const first = await call("POST", "/api/requests/bulk", {
    cookie: member,
    body,
  });
  assert.equal(first.status, 200);
  const firstCounters = (await first.json()) as BulkCounters;
  // 120 distinct rows scanned: the first 100 file, the 20 beyond the cap
  // stay unfiled, and capped says so.
  assert.deepEqual(firstCounters, {
    requested: 100,
    skipped: 0,
    autoApproved: 0,
    failed: [],
    scanned: 120,
    capped: true,
  });

  const second = await call("POST", "/api/requests/bulk", {
    cookie: member,
    body,
  });
  assert.equal(second.status, 200);
  const secondCounters = (await second.json()) as BulkCounters;
  // The re-run walks past the first 100 active intents and files the 20
  // titles the first run could not reach; already-requested rows never
  // count toward the cap.
  assert.deepEqual(secondCounters, {
    requested: 20,
    skipped: 100,
    autoApproved: 0,
    failed: [],
    scanned: 120,
    capped: false,
  });

  // GET /api/requests answers one page (VELV-159), so walk every movie page.
  type Listed = {
    media: { provider: string; kind: string; id: string };
    decision: string;
  };
  const listedRows: Listed[] = [];
  let cursor: string | null = null;
  do {
    const query: string = `?type=movie&limit=200${cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`}`;
    const listed = await call("GET", `/api/requests${query}`, {
      cookie: owner,
    });
    const page = (await listed.json()) as {
      requests: Listed[];
      nextCursor: string | null;
    };
    listedRows.push(...page.requests);
    cursor = page.nextCursor;
  } while (cursor !== null);
  const rows = listedRows.filter(
    (r) =>
      r.media.provider === "tpdb" &&
      r.media.kind === "movie" &&
      r.media.id.startsWith("2a2b3c4d-0000-0000-b161-"),
  );
  // All 120 titles filed exactly once, all pending (the member holds no
  // grant), and one beyond the first cap proves the second run reached it.
  assert.equal(rows.length, 120);
  assert.ok(rows.every((r) => r.decision === "pending"));
  assert.ok(
    rows.some(
      (r) => r.media.id === bulkContinuationId(105) && r.decision === "pending",
    ),
  );
});

test("bulk requests pre-skip a mixed-case provider row and spend the cap on the backlog", async () => {
  await boot();
  member = await loginAs("member");
  // The single-request route stores the lowercase spelling; the filmography
  // row carries the uppercase one, so the pre-skip must fold case or the
  // already-filed title eats one of the 100 cap slots.
  const seeded = await call("POST", "/api/requests", {
    cookie: member,
    body: { media: { provider: "tpdb", kind: "movie", id: TPDB_MOVIE_MIXED } },
  });
  assert.equal(seeded.status, 201);

  const bulk = await call("POST", "/api/requests/bulk", {
    cookie: member,
    body: {
      performer: {
        provider: "tpdb",
        kind: "performer",
        id: TPDB_PERFORMER_MIXED,
      },
      kind: "movie",
    },
  });
  assert.equal(bulk.status, 200);
  const counters = (await bulk.json()) as BulkCounters;
  assert.deepEqual(counters, {
    requested: 100,
    skipped: 1,
    autoApproved: 0,
    failed: [],
    scanned: 101,
    capped: false,
  });

  // The backlog got reached past the mixed-case row, and that title still
  // holds exactly one intent. Read the rows directly: member's HTTP list is
  // paginated and the file's earlier tests push these rows past page one.
  const db = new DatabaseSync(join(apiDataDir, "velvarr.sqlite"));
  try {
    const mixed = db
      .prepare(
        "SELECT COUNT(*) AS n FROM requests WHERE provider = 'tpdb' AND kind = 'movie' AND lower(external_id) = ?",
      )
      .get(TPDB_MOVIE_MIXED) as { n: number };
    assert.equal(mixed.n, 1, "the mixed-case title holds exactly one intent");
    const backlog = db
      .prepare("SELECT COUNT(*) AS n FROM requests WHERE external_id = ?")
      .get(bulkMixedBacklogId(100)) as { n: number };
    assert.equal(
      backlog.n,
      1,
      "the last backlog title got filed, so the cap was not spent on the duplicate",
    );
  } finally {
    db.close();
  }
});

test("a bulk pass at the pending cap stops at the first refusal and says why", async () => {
  await boot();
  const db = new DatabaseSync(join(apiDataDir, "velvarr.sqlite"));
  const { pending } = db
    .prepare(
      "SELECT COUNT(*) AS pending FROM requests WHERE account_id = ? AND decision = 'pending'",
    )
    .get(MEMBER_ID) as { pending: number };
  db.close();
  const base = seedBase();
  // Fill member's pending balance to the cap with rows the scan never
  // touches; dropped again below so later phases keep their own budget.
  const ids = seedRequests(
    Array.from({ length: OPEN_REQUEST_CAP - pending }, (_, i) => ({
      accountId: MEMBER_ID,
      createdAt: base + i,
    })),
  );
  const path = `/performers/${TPDB_PERFORMER_CAPFILL}/movies`;
  tpdbFx.pageReads.delete(path);
  try {
    const res = await call("POST", "/api/requests/bulk", {
      cookie: member,
      body: {
        performer: {
          provider: "tpdb",
          kind: "performer",
          id: TPDB_PERFORMER_CAPFILL,
        },
        kind: "movie",
      },
    });
    assert.equal(res.status, 200);
    const counters = (await res.json()) as BulkCounters;
    // The first refused filing ends the pass with the cap's own words:
    // not a failed[] wall, and not a "press again" hint, because another
    // pass can hold nothing while the account sits at the cap.
    assert.equal(counters.error?.code, "request_limit");
    assert.match(counters.error?.message ?? "", /500 requests waiting/);
    assert.equal(counters.requested, 0);
    assert.deepEqual(counters.failed, []);
    assert.equal("capped" in counters, false);
    // Five pages fill the pass's own 100-title cap; the refusal then stops
    // everything, so not one further read happens after it.
    assert.equal(tpdbFx.pageReads.get(path), 5);
  } finally {
    dropRequests(ids);
  }
});

test("the autoApprove grant approves bulk requests and attaches the shared acquisition like the single path", async () => {
  const autoCookie = nogrants; // shared session.
  const bulk = await call("POST", "/api/requests/bulk", {
    cookie: autoCookie,
    body: {
      performer: {
        provider: "stashdb",
        kind: "performer",
        id: STASH_PERFORMER,
      },
      kind: "scene",
    },
  });
  assert.equal(bulk.status, 200);
  const bulkCounters = (await bulk.json()) as BulkCounters;
  assert.deepEqual(bulkCounters, {
    requested: 1,
    skipped: 0,
    autoApproved: 1,
    failed: [],
    scanned: 1,
    capped: false,
  });
  const bulkAcquisition = getAcquisitionByReference({
    provider: "stashdb",
    kind: "scene",
    id: STASH_SCENE,
  });
  assert.ok(bulkAcquisition);

  // The single-request path attaches the same shape of shared work.
  const single = await call("POST", "/api/requests", {
    cookie: autoCookie,
    body: { media: { provider: "tpdb", kind: "movie", id: TPDB_MOVIE4 } },
  });
  assert.equal(single.status, 201);
  const singleBody = (await single.json()) as {
    request: { decision: string };
    autoApproved: boolean;
  };
  assert.equal(singleBody.autoApproved, true);
  assert.equal(singleBody.request.decision, "approved");
  const singleAcquisition = getAcquisitionByReference({
    provider: "tpdb",
    kind: "movie",
    id: TPDB_MOVIE4,
  });
  assert.ok(singleAcquisition);
  assert.equal(singleAcquisition.state, bulkAcquisition.state);
  assert.notEqual(singleAcquisition.id, bulkAcquisition.id);
});

// Admission snapshots the account before the body is read. A grant revoked
// during that read must not auto-approve, also for a moderator, whose role
// alone still permits decideRequest.
test("a grant revoked while the request body is read leaves the new request pending", async () => {
  const media = {
    provider: "tpdb",
    kind: "movie",
    id: "2a2b3c4d-0000-0000-0000-0000000000a7",
  } as const;
  const setNogrants = async (role: string, autoApprove: boolean) => {
    const res = await call("PATCH", `/api/admin/users/${NOGRANT_ID}`, {
      cookie: owner,
      body: { enabled: true, role, libraryIds: [], autoApprove },
    });
    assert.equal(res.status, 200);
  };
  await setNogrants("moderator", true);
  const moderator = await loginAs("nogrants");
  let revoked = false;
  // highWaterMark 0: pull runs only when the route reads the body, which is
  // after admission has loaded the session's account.
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        await setNogrants("moderator", false);
        revoked = true;
        controller.enqueue(new TextEncoder().encode(JSON.stringify({ media })));
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  const res = await api.POST(
    new Request(`${ORIGIN}/api/requests`, {
      method: "POST",
      headers: {
        origin: ORIGIN,
        cookie: moderator,
        "content-type": "application/json",
      },
      body,
      duplex: "half",
    } as RequestInit),
    { params: Promise.resolve({ path: ["requests"] }) },
  );
  assert.ok(revoked, "the grant was revoked during the body read");
  assert.equal(res.status, 201);
  const created = (await res.json()) as {
    request: { id: string; decision: string };
    autoApproved?: boolean;
  };
  assert.equal(created.request.decision, "pending");
  assert.equal(created.autoApproved, undefined);
  assert.equal(getAcquisitionByReference(media), null);

  // Restore the grant state later tests share, then withdraw the intent so
  // no pending row leaks into other tests' request lists.
  await setNogrants("requester", true);
  nogrants = await loginAs("nogrants");
  const cancel = await call("PATCH", `/api/requests/${created.request.id}`, {
    cookie: nogrants,
    body: { decision: "cancelled" },
  });
  assert.equal(cancel.status, 200);
});

// VELV-190: admission snapshots the role before the body is read. An admin
// demoted while its own body is still in flight must not finish that admin
// write with the old role (and, on the user PATCH, restore its admin grant).
test("an admin demoted while its request body is read gets 403 on every admin body route", async () => {
  await boot();
  const admin = await loginAs("owner");
  const setNogrants = async (role: string) => {
    const res = await call("PATCH", `/api/admin/users/${NOGRANT_ID}`, {
      cookie: admin,
      body: { enabled: true, role, libraryIds: [], autoApprove: true },
    });
    assert.equal(res.status, 200);
  };
  const roleOf = async () => {
    const listed = await call("GET", "/api/admin/users", { cookie: admin });
    const { accounts } = (await listed.json()) as {
      accounts: { id: string; role: string; enabled: boolean }[];
    };
    return accounts.find((account) => account.id === NOGRANT_ID)!.role;
  };
  const integrations = async () =>
    (await call("GET", "/api/admin/integrations", { cookie: admin })).json();
  // Promote, sign in, start the request, demote during the body read, then
  // let the body finish. Returns the in-flight request's status.
  const demotedMidBody = async (
    method: "POST" | "PATCH",
    path: string,
    payload: Record<string, unknown>,
  ): Promise<number> => {
    await setNogrants("admin");
    const staleAdmin = await loginAs("nogrants");
    let demoted = false;
    // highWaterMark 0: pull runs only when the route reads the body, which
    // is after admission has loaded the session's account as an admin.
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          await setNogrants("requester");
          demoted = (await roleOf()) === "requester";
          controller.enqueue(new TextEncoder().encode(JSON.stringify(payload)));
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const res = await api[method](
      new Request(`${ORIGIN}${path}`, {
        method,
        headers: {
          origin: ORIGIN,
          cookie: staleAdmin,
          "content-type": "application/json",
        },
        body,
        duplex: "half",
      } as RequestInit),
      { params: Promise.resolve({ path: segments(path) }) },
    );
    assert.ok(demoted, `${path}: the admin was demoted during the body read`);
    return res.status;
  };
  try {
    // The confirmed case: a self-promotion must not restore the admin role.
    assert.deepEqual(
      {
        status: await demotedMidBody(
          "PATCH",
          `/api/admin/users/${NOGRANT_ID}`,
          { enabled: true, role: "admin", libraryIds: [], autoApprove: true },
        ),
        role: await roleOf(),
      },
      { status: 403, role: "requester" },
    );
    // Every other admin route that reads a body after admission.
    const before = await integrations();
    const routes: ["POST" | "PATCH", string, Record<string, unknown>][] = [
      ["PATCH", "/api/admin/integrations", { tpdbApiToken: "stale-admin" }],
      ["POST", "/api/admin/users/import", {}],
      ["POST", "/api/admin/providers/tpdb/test", {}],
      ["POST", "/api/admin/jellyfin/test", { url: jellyfinUrl }],
      ["POST", "/api/admin/whisparr/test", { url: whisparrUrl }],
    ];
    for (const [method, path, payload] of routes) {
      assert.equal(await demotedMidBody(method, path, payload), 403, path);
    }
    assert.deepEqual(await integrations(), before);
    assert.equal(await roleOf(), "requester");
  } finally {
    // Restore the grant state later tests share.
    await setNogrants("requester");
    nogrants = await loginAs("nogrants");
  }
});

// VELV-244: readAdminJson's live-admin check predates the Jellyfin probe in
// the integration save. An admin demoted while the probe holds must not land
// the write with the old role.
test("an admin demoted while the Jellyfin probe holds gets 403 and the save never lands", async () => {
  await boot();
  const admin = await loginAs("owner");
  const setNogrants = async (role: string) => {
    const res = await call("PATCH", `/api/admin/users/${NOGRANT_ID}`, {
      cookie: admin,
      body: { enabled: true, role, libraryIds: [] },
    });
    assert.equal(res.status, 200);
  };
  const storedUrl = async () => {
    const res = await call("GET", "/api/admin/integrations", { cookie: admin });
    assert.equal(res.status, 200);
    const shape = (await res.json()) as { jellyfin: { url: string } };
    return shape.jellyfin.url;
  };
  try {
    await setNogrants("admin");
    const staleAdmin = await loginAs("nogrants");
    const before = await storedUrl();
    const movedUrl = new URL("jf", `${jellyfinUrl}/`).toString();
    assert.notEqual(movedUrl, before);
    // The probe parks in the fixture; the actor loses admin while it waits.
    const arrivedGate = Promise.withResolvers<void>();
    fx.holdArrived = arrivedGate.resolve;
    fx.holdPath = "/System/Info/Public";
    const pending = call("PATCH", "/api/admin/integrations", {
      cookie: staleAdmin,
      body: { jellyfinUrl: movedUrl, jellyfinExternalUrl: movedUrl },
    });
    await arrivedGate.promise;
    assert.ok(fx.holdRelease, "the probe never parked in the fixture");
    await setNogrants("requester");
    fx.holdRelease?.();
    const res = await pending;
    assert.equal(res.status, 403);
    const err = await errorShape(res);
    assert.equal(err.code, "forbidden");
    assert.equal(await storedUrl(), before);
  } finally {
    fx.holdRelease?.();
    fx.holdPath = null;
    fx.holdArrived = null;
    fx.holdRelease = null;
    // Restore the grant state later tests share.
    await setNogrants("requester");
    nogrants = await loginAs("nogrants");
  }
});

test("discover appends ONE followed rail across providers and isolates a provider outage", async () => {
  await boot();
  const member2 = await loginAs("member2");
  // Own rows: the two follows this test reads are created (and removed at
  // the end) here, and the velvarr-requests shelf carries a row the test
  // files itself — nothing may depend on what earlier tests left behind.
  for (const [provider, id] of [
    ["tpdb", TPDB_PERFORMER],
    ["stashdb", STASH_PERFORMER],
  ] as const) {
    // Delete first: a suite run and a standalone run start from the same
    // state, so the creates below always file fresh 201s.
    await call("DELETE", `/api/follows/${provider}/${id}`, { cookie: member2 });
  }
  for (const [provider, id, name] of [
    ["tpdb", TPDB_PERFORMER, "Fixture Performer"],
    ["stashdb", STASH_PERFORMER, "Fixture Stash Performer"],
  ] as const) {
    const created = await call("POST", "/api/follows", {
      cookie: member2,
      body: { performer: { provider, kind: "performer", id }, name },
    });
    assert.equal(created.status, 201);
  }
  const railReq = await call("POST", "/api/requests", {
    cookie: member2,
    body: { media: { provider: "tpdb", kind: "movie", id: TPDB_MOVIE10 } },
  });
  assert.equal(railReq.status, 201);
  const ok = await call("GET", "/api/discover", { cookie: member2 });
  assert.equal(ok.status, 200);
  const shelves = await shelvesOf(ok, member2);
  assert.deepEqual(
    shelves.map((shelf) => shelf.id),
    [
      "new-releases",
      "trending",
      "jellyfin-recent",
      "velvarr-requests",
      "studios",
      "genres",
      "followed-titles",
    ],
  );
  const byId = new Map(shelves.map((shelf) => [shelf.id, shelf]));
  const followed = byId.get("followed-titles");
  assert.equal(followed?.error, undefined);
  assert.equal(followed?.source, "velvarr");
  assert.equal(followed?.browse?.view, "following");
  // ONE rail carries BOTH providers' titles; the obsolete per-provider
  // shelves are gone. Membership, not merge order, is the contract.
  const followedRefs = (followed?.items ?? []).map(refOf);
  assert.ok(
    followedRefs.some(
      (ref) => ref?.provider === "tpdb" && ref?.id === TPDB_MOVIE5,
    ),
    "rail carries the TPDB filmography title",
  );
  assert.ok(
    followedRefs.some(
      (ref) => ref?.provider === "stashdb" && ref?.id === STASH_SCENE,
    ),
    "rail carries the StashDB filmography title",
  );

  // A TPDB outage degrades the TPDB sides to visible per-source notes while
  // the StashDB sides keep rendering — the survivor is never silently
  // buried, and nothing fails the page.
  resetMetaCache();
  // Path-matched outage: fail the TPDB movie list and the followed
  // performer's filmography specifically. Discover legitimately issues extra
  // TPDB reads (studio site rows, tag counterpart lookups), so a raw count
  // no longer lands on the intended calls; these two paths pin the isolation
  // contract while facet counterpart reads ride unaffected paths.
  tpdbFx.failPaths = ["/movies", `/performers/${TPDB_PERFORMER}/movies`];
  clearDiscoverCache();
  try {
    const outage = await call("GET", "/api/discover", { cookie: member2 });
    assert.equal(outage.status, 200, "shelf failure must not fail the page");
    const outShelves = await shelvesOf(outage, member2);
    const byId = new Map(outShelves.map((shelf) => [shelf.id, shelf]));
    // Both mixed rails keep their surviving StashDB titles beside a
    // tpdb-tagged warning, with no shelf-level error.
    for (const id of ["new-releases", "followed-titles"]) {
      const shelf = byId.get(id);
      assert.equal(shelf?.error, undefined, id);
      assert.ok((shelf?.items?.length ?? 0) > 0, id);
      for (const item of shelf?.items ?? []) {
        assert.equal(refOf(item)?.provider, "stashdb", `${id} survivor`);
      }
      assert.equal(shelf?.errors?.length, 1, id);
      assert.equal(shelf?.errors?.[0]?.provider, "tpdb", id);
      assert.match(shelf?.errors?.[0]?.code ?? "", /unavailable/, id);
    }
    for (const id of [
      "trending",
      "jellyfin-recent",
      "velvarr-requests",
      "studios",
      "genres",
    ]) {
      const shelf = byId.get(id);
      assert.equal(shelf?.error, undefined, id);
      assert.ok((shelf?.items?.length ?? 0) > 0, id);
    }
  } finally {
    tpdbFx.failPaths = [];
  }

  // Leave the standard six shelves for everyone after this test.
  for (const [provider, id] of [
    ["tpdb", TPDB_PERFORMER],
    ["stashdb", STASH_PERFORMER],
  ] as const) {
    const removed = await call("DELETE", `/api/follows/${provider}/${id}`, {
      cookie: member2,
    });
    assert.equal(removed.status, 204);
  }
});

test("followed rail names the provider when one performer's filmography fails", async () => {
  // Two TPDB follows; one filmography 500s. The survivor's titles must
  // still render beside a tpdb-tagged warning — a partial success never
  // reads as complete.
  for (const [id, name] of [
    [TPDB_PERFORMER, "Fixture Performer"],
    [TPDB_PERFORMER3, "Bulk Fixture Performer"],
  ] as const) {
    const created = await call("POST", "/api/follows", {
      cookie: member2,
      body: { performer: { provider: "tpdb", kind: "performer", id }, name },
    });
    assert.equal(created.status, 201);
  }
  resetMetaCache();
  tpdbFx.failPaths = [`/performers/${TPDB_PERFORMER}/movies`];
  clearDiscoverCache();
  try {
    const page = await call("GET", "/api/discover", { cookie: member2 });
    assert.equal(page.status, 200, "shelf failure must not fail the page");
    const shelf = (await shelvesOf(page, member2)).find(
      (s) => s.id === "followed-titles",
    );
    assert.ok(shelf, "rail exists");
    assert.equal(shelf.error, undefined);
    assert.equal(shelf.errors?.length, 1, "the failed provider is named");
    assert.equal(shelf.errors?.[0]?.provider, "tpdb");
    assert.match(shelf.errors?.[0]?.code ?? "", /unavailable/);
    // The failing performer contributes nothing; the other one's title
    // survives.
    assert.deepEqual(
      (shelf.items ?? []).map((item) => refOf(item)?.id),
      [TPDB_MOVIE6],
    );

    // The survivor's only title carries a hidden tag: nothing visible
    // remains and no side rejected outright, yet the rail must still name
    // the failing provider — never a generic internal error.
    const hidden = await call("PATCH", "/api/me/preferences", {
      cookie: member2,
      body: { hiddenTags: [{ name: "Fixture Tag A", tpdb: TAG_A }] },
    });
    assert.equal(hidden.status, 200);
    try {
      clearDiscoverCache();
      resetMetaCache();
      const hiddenPage = await call("GET", "/api/discover", {
        cookie: member2,
      });
      assert.equal(hiddenPage.status, 200);
      const hiddenShelf = (await shelvesOf(hiddenPage, member2)).find(
        (s) => s.id === "followed-titles",
      );
      assert.ok(hiddenShelf, "the error-only rail still renders");
      assert.equal(hiddenShelf.items, undefined);
      assert.equal(hiddenShelf.errors, undefined);
      assert.match(hiddenShelf.error?.code ?? "", /unavailable/);
      assert.match(hiddenShelf.error?.message ?? "", /TPDB/);
    } finally {
      const restored = await call("PATCH", "/api/me/preferences", {
        cookie: member2,
        body: { hiddenTags: [] },
      });
      assert.equal(restored.status, 200);
    }
  } finally {
    tpdbFx.failPaths = [];
  }

  // All pages answer: no warning at all.
  clearDiscoverCache();
  resetMetaCache();
  const allOk = await call("GET", "/api/discover", { cookie: member2 });
  assert.equal(allOk.status, 200);
  const okShelf = (await shelvesOf(allOk, member2)).find(
    (s) => s.id === "followed-titles",
  );
  assert.equal(okShelf?.error, undefined);
  assert.equal(okShelf?.errors, undefined);
  assert.deepEqual(
    (okShelf?.items ?? []).map((item) => refOf(item)?.id).sort(),
    [TPDB_MOVIE5, TPDB_MOVIE6].sort(),
  );

  // Leave the standard six shelves for everyone after this test.
  for (const id of [TPDB_PERFORMER, TPDB_PERFORMER3]) {
    const removed = await call("DELETE", `/api/follows/tpdb/${id}`, {
      cookie: member2,
    });
    assert.equal(removed.status, 204);
  }
});

test("global search: six isolated categories, auth, blank q 400", async () => {
  assert.equal((await call("GET", "/api/search?q=Fixture")).status, 401);

  // Missing or too-short q is an explicit 400, never an empty result.
  for (const query of ["/api/search", "/api/search?q=", "/api/search?q=f"]) {
    const short = await call("GET", query, { cookie: member });
    assert.equal(short.status, 400, query);
    const errShape = (await short.json()) as { error?: { code?: string } };
    assert.equal(errShape.error?.code, "invalid_query", query);
  }

  const ok = await call("GET", "/api/search?q=Fixture", { cookie: member });
  assert.equal(ok.status, 200);
  const search = await searchOf(ok);
  assert.equal(search.query, "Fixture");
  assert.deepEqual(
    search.categories.map((category) => category.id),
    [
      "tpdb-movies",
      "stashdb-scenes",
      "tpdb-performers",
      "stashdb-performers",
      "tpdb-studios",
      "stashdb-studios",
    ],
  );
  const [
    moviesCat,
    stashScenesCat,
    performersCat,
    stashPerformersCat,
    studiosCat,
    stashStudiosCat,
  ] = search.categories;
  for (const category of search.categories) {
    assert.equal(category.error, undefined, category.id);
    assert.ok(category.items.length > 0, category.id);
    // Never merged: every item belongs to the category's own provider.
    for (const item of category.items) {
      assert.equal(item.reference.provider, category.provider, category.id);
    }
  }
  // The count travels with the category: the provider's attested exact
  // total, never the bare page length. StashDB's studio search is the
  // provider-capped shape: no total is known and none is invented.
  assert.deepEqual(
    search.categories.map((category) => [
      category.totalCountKnown,
      category.total,
      category.hasMore,
    ]),
    [
      [true, 1, false], // tpdb-movies
      [true, 1, false], // stashdb-scenes
      [true, 1, false], // tpdb-performers
      [true, 1, false], // stashdb-performers
      [true, 1, false], // tpdb-studios
      [false, undefined, false], // stashdb-studios
    ],
  );
  assert.deepEqual(moviesCat?.items[0]?.reference, {
    provider: "tpdb",
    kind: "movie",
    id: TPDB_MOVIE,
  });
  assert.deepEqual(performersCat?.items[0]?.reference, {
    provider: "tpdb",
    kind: "performer",
    id: TPDB_PERFORMER,
  });
  assert.deepEqual(stashScenesCat?.items[0]?.reference, {
    provider: "stashdb",
    kind: "scene",
    id: STASH_SCENE,
  });
  assert.deepEqual(stashPerformersCat?.items[0]?.reference, {
    provider: "stashdb",
    kind: "performer",
    id: STASH_PERFORMER,
  });
  assert.deepEqual(studiosCat?.items[0]?.reference, {
    provider: "tpdb",
    kind: "studio",
    id: TPDB_STUDIO,
  });
  assert.deepEqual(stashStudiosCat?.items[0]?.reference, {
    provider: "stashdb",
    kind: "studio",
    id: STASH_STUDIO,
  });

  // One provider's outage isolates to its own categories only. First-contact:
  // the earlier search cached these categories.
  resetMetaCache();
  stashdbFx.fail = 3;
  const outage = await call("GET", "/api/search?q=Fixture", { cookie: member });
  assert.equal(outage.status, 200, "category failure must not fail the page");
  const outageSearch = await searchOf(outage);
  const [
    outMovies,
    outStashScenes,
    outPerformers,
    outStashPerformers,
    outStudios,
    outStashStudios,
  ] = outageSearch.categories;
  for (const category of [
    outStashScenes,
    outStashPerformers,
    outStashStudios,
  ]) {
    assert.ok(category?.error, String(category?.id));
    assert.match(
      category?.error?.code ?? "",
      /unavailable/,
      String(category?.id),
    );
    assert.deepEqual(category?.items, [], String(category?.id));
  }
  for (const category of [outMovies, outPerformers, outStudios]) {
    assert.equal(category?.error, undefined, String(category?.id));
    assert.ok((category?.items.length ?? 0) > 0, String(category?.id));
  }
  // A failed source carries no count at all — no total, no attestation.
  for (const category of [
    outStashScenes,
    outStashPerformers,
    outStashStudios,
  ]) {
    assert.equal(category?.totalCountKnown, false, String(category?.id));
    assert.equal(category?.total, undefined, String(category?.id));
    assert.equal(category?.hasMore, false, String(category?.id));
  }
});

test("global search: a full first page reports hasMore, not the page length", async () => {
  const ok = await call("GET", "/api/search?q=Many", { cookie: member });
  assert.equal(ok.status, 200);
  const search = await searchOf(ok);
  const movies = search.categories.find((c) => c.id === "tpdb-movies");
  assert.equal(movies?.error, undefined, "tpdb-movies");
  // The fixture serves a full 6-row page under the fake 10000 cap with a
  // provider next link: more results exist, the count stays unknown, and
  // no total is invented.
  assert.equal(movies?.hasMore, true, "tpdb-movies");
  assert.equal(movies?.totalCountKnown, false, "tpdb-movies");
  assert.equal(movies?.total, undefined, "tpdb-movies");
  assert.ok(
    (movies?.items.length ?? 0) > 0 && (movies?.items.length ?? 0) <= 6,
    "tpdb-movies",
  );
});

// --- M3: studioMode — accepted only for StashDB scene + studio filter ---
test("studioMode: withChildren reaches provider; every other combo is a 400 before upstream", async () => {
  // StashDB env points at the fixture (boot arms it; nothing here may
  // depend on the studio-search test having run).
  await boot();
  const member = await loginAs("member");
  const ok = await call(
    "GET",
    `/api/catalog/search?provider=stashdb&kind=scene&studio=${STASH_STUDIO}&studioMode=withChildren`,
    { cookie: member },
  );
  assert.equal(ok.status, 200);
  const okBody = (await ok.json()) as {
    items: { reference: { id: string } }[];
  };
  assert.equal(okBody.items[0]?.reference.id, STASH_SCENE);
  // The provider layer actually issued the parentStudio criterion.
  assert.match(stashdbFx.lastVars, /parentStudio/);

  // Explicit rejections before any upstream call.
  const before = stashdbFx.calls;
  const rejected = [
    `provider=stashdb&kind=performer&q=x&studio=${STASH_STUDIO}&studioMode=exact`,
    `provider=stashdb&kind=studio&q=x&studio=${STASH_STUDIO}&studioMode=exact`,
    `provider=stashdb&kind=scene&studioMode=exact`,
    `provider=stashdb&kind=scene&studio=${STASH_STUDIO}&studioMode=sometimes`,
  ];
  for (const query of rejected) {
    const res = await call("GET", `/api/catalog/search?${query}`, {
      cookie: member,
    });
    assert.equal(res.status, 400, query);
    const errBody = (await res.json()) as { error: { code: string } };
    assert.equal(errBody.error.code, "invalid_query", query);
  }
  assert.equal(stashdbFx.calls, before, "no upstream call on rejection");
});

// --- M4 wire shapes. Named boundary casts per the suite convention: json()
// arrives untyped and no schema validator exists in this suite. ---
interface OutcomeBody {
  outcome: string;
  observationStale?: boolean;
}

interface AcquisitionDetailBody {
  acquisition: { state: string; observationStale: boolean } | null;
}

interface AccountsBody {
  accounts: { id: string }[];
}

async function outcomeOf(res: Response): Promise<OutcomeBody> {
  return (await res.json()) as OutcomeBody;
}

/** Collects the numeric TPDB tag-filter keys (tags[70]=1 style) from a query string. */
function tagKeys(query: string): string[] {
  const out: string[] = [];
  for (const key of new URLSearchParams(query).keys()) {
    const m = /^tags\[(\d+)\]$/.exec(key);
    const id = m?.[1];
    if (id) out.push(id);
  }
  return out.sort();
}

// --- M4: scan lag (hazard 9) — awaiting_scan is distinct from missing ---
test("scan lag: imported-but-unscanned is awaiting_scan; outage and denial stay truthful", async () => {
  await boot();
  const member = await loginAs("member");
  const owner = await loginAs("owner");
  const nogrants = await loginAs("nogrants");

  // An identity that was never acquired stays missing.
  const never = await call(
    "GET",
    "/api/availability/tpdb/movie/2a2b3c4d-0000-0000-0000-000000000005",
    { cookie: member },
  );
  assert.equal((await outcomeOf(never)).outcome, "missing");

  // This test's own acquisition: filed and approved here, on a movie id no
  // other test touches, so the observations below (which merge into the
  // row) are this test's alone.
  const req = await call("POST", "/api/requests", {
    cookie: member,
    body: { media: { provider: "tpdb", kind: "movie", id: TPDB_MOVIE_SCAN } },
  });
  assert.equal(req.status, 201);
  const reqBody = (await req.json()) as { request: { id: string } };
  await call("PATCH", `/api/requests/${reqBody.request.id}`, {
    cookie: owner,
    body: { decision: "approved" },
  });
  const acq = getAcquisitionByReference({
    provider: "tpdb",
    kind: "movie",
    id: TPDB_MOVIE_SCAN,
  });
  assert.ok(acq);
  const observation = {
    state: "monitoring" as const,
    item: {
      whisparrId: 91,
      path: "/data/whisparr/unscanned.mkv",
      title: "Unscanned Movie",
    },
  };

  // Monitoring (nothing imported yet) stays missing, never awaiting_scan.
  recordAcquisitionObservation(acq.id, observation);
  const monitoring = await call(
    "GET",
    `/api/availability/tpdb/movie/${TPDB_MOVIE_SCAN}`,
    { cookie: member },
  );
  assert.equal((await outcomeOf(monitoring)).outcome, "missing");

  // Imported but unscanned: the file exists, the library has not caught up.
  recordAcquisitionObservation(acq.id, { ...observation, state: "imported" });
  const lagging = await call(
    "GET",
    `/api/availability/tpdb/movie/${TPDB_MOVIE_SCAN}`,
    { cookie: member },
  );
  const lagBody = await outcomeOf(lagging);
  assert.equal(lagBody.outcome, "awaiting_scan");
  assert.equal(lagBody.observationStale, false);

  // Catalog detail surfaces THIS test's own record: imported with honest
  // freshness labeling. TPDB_MOVIE's monitoring state belongs to another
  // test and must not leak in here.
  const detail = await call(
    "GET",
    `/api/catalog/tpdb/movie/${TPDB_MOVIE_SCAN}`,
    {
      cookie: member,
    },
  );
  const detailBody = (await detail.json()) as AcquisitionDetailBody;
  assert.equal(detailBody.acquisition?.state, "imported");
  assert.equal(detailBody.acquisition?.observationStale, false);

  // A Jellyfin outage during scan lag stays unavailable, never awaiting_scan.
  // Forget any cached sweep so the armed fixture failure actually surfaces.
  resetSweepCache();
  fx.fail.items = 1;
  const outage = await call(
    "GET",
    `/api/availability/tpdb/movie/${TPDB_MOVIE_SCAN}`,
    { cookie: member },
  );
  assert.equal((await outcomeOf(outage)).outcome, "unavailable");

  // A library-denied caller stays denied even while the item is imported.
  const denied = await call(
    "GET",
    `/api/availability/tpdb/movie/${TPDB_MOVIE_SCAN}`,
    { cookie: nogrants },
  );
  assert.equal((await outcomeOf(denied)).outcome, "denied");

  // A proven Whisparr absence demotes back to missing — no false scan lag.
  recordAcquisitionObservation(acq.id, {
    absent: true,
    reason: "Removed from Whisparr.",
  });
  const gone = await call(
    "GET",
    `/api/availability/tpdb/movie/${TPDB_MOVIE_SCAN}`,
    { cookie: member },
  );
  assert.equal((await outcomeOf(gone)).outcome, "missing");
});

// Sweep cache: one scan per user per window; stale-index verdicts re-check
// at most once per forced-sweep floor window.
test("availability: cached sweep serves repeated calls; unsafe verdicts force at most one sweep per floor window; removed title reads missing, gained title reads available", async (t) => {
  // Each fixture change must follow the sweep timestamp; real millisecond
  // collisions otherwise make the cached entry correctly appear fresh.
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  // Cold cache so the fixture sweep counter measures only this test.
  resetSweepCache();
  const probeId = "2a2b3c4d-0000-0000-0000-0000000000c1";
  const probeItem = "3".repeat(32);

  // (a) A missing title: two calls by the same member hit the fixture's
  // sweep endpoint only for the first call.
  const missesBefore = fx.sweepHits;
  const miss1 = await call("GET", `/api/availability/tpdb/movie/${probeId}`, {
    cookie: member,
  });
  assert.equal((await outcomeOf(miss1)).outcome, "missing");
  assert.ok(fx.sweepHits > missesBefore, "first call sweeps the fixture");
  const afterFirst = fx.sweepHits;
  const miss2 = await call("GET", `/api/availability/tpdb/movie/${probeId}`, {
    cookie: member,
  });
  assert.equal((await outcomeOf(miss2)).outcome, "missing");
  assert.equal(fx.sweepHits, afterFirst, "second call reuses the cached sweep");

  // Acquire the probe title with path-only hints (no title, so the near-miss
  // judgment never runs) and add the matching library item.
  const req = await call("POST", "/api/requests", {
    cookie: member,
    body: {
      media: { provider: "tpdb", kind: "movie", id: probeId },
    },
  });
  assert.equal(req.status, 201);
  const reqId = ((await req.json()) as { request: { id: string } }).request.id;
  await call("PATCH", `/api/requests/${reqId}`, {
    cookie: owner,
    body: { decision: "approved" },
  });
  const acq = getAcquisitionByReference({
    provider: "tpdb",
    kind: "movie",
    id: probeId,
  });
  assert.ok(acq);
  recordAcquisitionObservation(acq.id, {
    state: "monitoring",
    item: { whisparrId: 501, path: `/data/whisparr/${probeItem}.mkv` },
  });
  fx.items.push({
    Id: probeItem,
    Name: "Cache Probe Movie",
    libraryId: MOVIES_LIB,
  });
  const removeProbe = () => {
    const at = fx.items.findIndex((item) => item.Id === probeItem);
    if (at !== -1) fx.items.splice(at, 1);
  };
  // The cached sweep predates the fixture item; start phase (b) cold.
  resetSweepCache();

  // (b) Available, then removed from the fixture library: within TTL and
  // without a reset the wire reads missing, never denied — once the sweep
  // is older than the 30 s forced-sweep floor, the stale-index denial forces
  // one fresh sweep that no longer finds the item.
  const availBefore = fx.sweepHits;
  const avail = await call("GET", `/api/availability/tpdb/movie/${probeId}`, {
    cookie: member,
  });
  assert.equal((await outcomeOf(avail)).outcome, "available");
  // Fixture pages one full sweep reads: every later count is a multiple.
  const perSweep = fx.sweepHits - availBefore;
  assert.ok(perSweep > 0, "the cold call sweeps the fixture");
  now += 30_001;
  removeProbe();
  const afterRemoval = await call(
    "GET",
    `/api/availability/tpdb/movie/${probeId}`,
    { cookie: member },
  );
  assert.equal((await outcomeOf(afterRemoval)).outcome, "missing");

  // (c) Imported while absent reads as scan lag — an unsafe verdict. Serial
  // scan-lag calls cost at most one forced sweep per 30 s floor window:
  // none inside the window of the sweep (b) just forced, exactly one in the
  // next window, never one per call.
  recordAcquisitionObservation(acq.id, {
    state: "imported",
    item: { whisparrId: 501, path: `/data/whisparr/${probeItem}.mkv` },
  });
  const lagRun = async () => {
    const before = fx.sweepHits;
    for (let i = 0; i < 5; i++) {
      const lagging = await call(
        "GET",
        `/api/availability/tpdb/movie/${probeId}`,
        { cookie: member },
      );
      assert.equal((await outcomeOf(lagging)).outcome, "awaiting_scan");
      now += 5_000;
    }
    return fx.sweepHits - before;
  };
  assert.equal(await lagRun(), 0, "no forced sweep inside the floor window");
  now += 5_001; // the (b) sweep is now 30_001 ms old
  assert.equal(await lagRun(), perSweep, "one forced sweep for the window");

  // Once the fixture library gains the item, the first call after the floor
  // (no reset) reads available — the cached miss is re-checked live.
  now += 5_001;
  fx.items.push({
    Id: probeItem,
    Name: "Cache Probe Movie",
    libraryId: MOVIES_LIB,
  });
  const recheckBefore = fx.sweepHits;
  const back = await call("GET", `/api/availability/tpdb/movie/${probeId}`, {
    cookie: member,
  });
  assert.equal((await outcomeOf(back)).outcome, "available");
  assert.equal(fx.sweepHits - recheckBefore, perSweep, "one live re-check");

  // Restore the fixture for later tests.
  removeProbe();
  resetSweepCache();
});

test("a Whisparr URL change keeps imported titles available", async () => {
  resetSweepCache();
  const probeId = "2a2b3c4d-0000-0000-0000-0000000000c4";
  const probeItem = "4".repeat(32);

  const req = await call("POST", "/api/requests", {
    cookie: member,
    body: { media: { provider: "tpdb", kind: "movie", id: probeId } },
  });
  assert.equal(req.status, 201);
  const created = (await req.json()) as { request: { id: string } };
  const reqId = created.request.id;
  await call("PATCH", `/api/requests/${reqId}`, {
    cookie: owner,
    body: { decision: "approved" },
  });
  const acq = getAcquisitionByReference({
    provider: "tpdb",
    kind: "movie",
    id: probeId,
  });
  assert.ok(acq);
  recordAcquisitionObservation(acq.id, {
    state: "imported",
    item: { whisparrId: 502, path: `/data/whisparr/${probeItem}.mkv` },
  });
  fx.items.push({
    Id: probeItem,
    Name: "URL Move Probe Movie",
    libraryId: MOVIES_LIB,
  });
  const removeProbe = () => {
    const at = fx.items.findIndex((item) => item.Id === probeItem);
    if (at !== -1) fx.items.splice(at, 1);
  };

  const before = await call("GET", `/api/availability/tpdb/movie/${probeId}`, {
    cookie: member,
  });
  assert.equal((await outcomeOf(before)).outcome, "available");

  // The settings card re-sends delivery and pathMappings on every save: the
  // route preserves only what the body carries. Mirror that contract here.
  const shape = (await (
    await call("GET", "/api/admin/integrations", { cookie: owner })
  ).json()) as {
    whisparr: { delivery: unknown; pathMappings: unknown };
  };
  const whisparrFields = {
    delivery: shape.whisparr.delivery,
    pathMappings: shape.whisparr.pathMappings,
  };

  // The same-origin URL move rotates the Whisparr identity; the imported
  // row's observed facts must ride along, or the title reads awaiting_scan.
  const move = await call("PATCH", "/api/admin/integrations", {
    cookie: owner,
    body: {
      jellyfinUrl,
      jellyfinExternalUrl: jellyfinUrl,
      whisparrUrl: `${whisparrUrl}/wh`,
      ...whisparrFields,
    },
  });
  assert.equal(move.status, 200);
  resetSweepCache();
  const after = await call("GET", `/api/availability/tpdb/movie/${probeId}`, {
    cookie: member,
  });
  assert.equal(
    (await outcomeOf(after)).outcome,
    "available",
    "an imported title stays available across a URL change",
  );

  // Restore the working config and the fixture for later tests.
  const restore = await call("PATCH", "/api/admin/integrations", {
    cookie: owner,
    body: {
      jellyfinUrl,
      jellyfinExternalUrl: jellyfinUrl,
      whisparrUrl,
      ...whisparrFields,
    },
  });
  assert.equal(restore.status, 200);
  removeProbe();
  resetSweepCache();
});

// --- M4: hazard 5 — foreign origin rejected on EVERY mutating route ---
// setup/inspect, setup, login (CSRF test), POST /api/requests and
// PATCH /api/requests/:id (request lifecycle test) are covered above; this
// test closes the remaining mutating surface and proves no state changed.
test("foreign origin is rejected on the remaining mutating routes before any mutation", async () => {
  const evil = "https://evil.example";

  // Foreign logout must not revoke the real session.
  await errorShape(
    await call("POST", "/api/logout", {
      origin: evil,
      cookie: member,
      body: {},
    }),
    403,
  );
  assert.equal((await call("GET", "/api/me", { cookie: member })).status, 200);

  await errorShape(
    await call("POST", "/api/admin/users/import", {
      origin: evil,
      cookie: owner,
      body: {},
    }),
    403,
  );

  // Grant mutation: rejected, and the target account is unchanged afterwards.
  const listed = await call("GET", "/api/admin/users", { cookie: owner });
  const beforeBody = (await listed.json()) as AccountsBody;
  const before = JSON.stringify(
    beforeBody.accounts.find((account) => account.id === MEMBER_ID),
  );
  await errorShape(
    await call("PATCH", `/api/admin/users/${MEMBER_ID}`, {
      origin: evil,
      cookie: owner,
      body: {
        enabled: true,
        role: "admin",
        libraryIds: [MOVIES_LIB, SHOWS_LIB],
      },
    }),
    403,
  );
  const relisted = await call("GET", "/api/admin/users", { cookie: owner });
  const afterBody = (await relisted.json()) as AccountsBody;
  assert.equal(
    JSON.stringify(
      afterBody.accounts.find((account) => account.id === MEMBER_ID),
    ),
    before,
  );

  await errorShape(
    await call("PATCH", "/api/admin/integrations", {
      origin: evil,
      cookie: owner,
      body: {},
    }),
    403,
  );

  // Personal preferences are a guarded mutation too, and the rejection must
  // precede any validation: the caller's stored tags are unchanged.
  await errorShape(
    await call("PATCH", "/api/me/preferences", {
      origin: evil,
      cookie: member,
      body: { hiddenTags: [] },
    }),
    403,
  );
});

test("same-site and form mutations are refused even with VELVARR_ORIGIN unset", async () => {
  const count = async () => {
    const res = await call("GET", "/api/requests", { cookie: owner });
    assert.equal(res.status, 200);
    const listed = (await res.json()) as { requests: unknown[] };
    return listed.requests.length;
  };
  const before = await count();

  delete process.env.VELVARR_ORIGIN;
  try {
    // A sibling app on the same host IP is same-site: its post carries the
    // victim's cookie and needs no CORS preflight.
    const sibling = await call("POST", "/api/requests", {
      origin: "http://192.168.50.246:8096",
      headers: { "sec-fetch-site": "same-site" },
      body: { provider: "tpdb", kind: "movie", id: TPDB_MOVIE4 },
      cookie: owner,
    });
    assert.equal(sibling.status, 403);
    const siblingBody = (await sibling.json()) as { error: { code: string } };
    assert.equal(siblingBody.error.code, "cross_site_request");

    // Without fetch metadata (old browser, header-stripping proxy) the form
    // content type refuses the post before any handler runs.
    const form = await call("POST", "/api/login", {
      origin: "http://192.168.50.246:8096",
      headers: { "content-type": "text/plain" },
      body: { username: "owner", password: "pass-owner" },
    });
    assert.equal(form.status, 403);
    const formBody = (await form.json()) as { error: { code: string } };
    assert.equal(formBody.error.code, "bad_content_type");
    assert.equal(form.headers.get("set-cookie"), null);

    // Plain-HTTP LAN browsers send no fetch metadata, and a sibling port's
    // bodyless no-cors POST has no content type either: only its Origin
    // tells it apart, so a foreign Origin cannot sign the owner out.
    const logout = await call("POST", "/api/logout", {
      origin: "http://192.168.50.246:8096",
      cookie: owner,
    });
    assert.equal(logout.status, 403);
    assert.equal((await errorShape(logout)).code, "origin_mismatch");
    assert.equal(logout.headers.get("set-cookie"), null);

    // A browser that sends neither fetch metadata nor Origin (legacy, or a
    // header-stripping proxy) gives no proof of origin: the bodyless POST is
    // refused like the pinned path refuses it, and the session survives.
    const bare = await call("POST", "/api/logout", {
      origin: null,
      cookie: owner,
    });
    assert.equal(bare.status, 403);
    assert.equal((await errorShape(bare)).code, "origin_missing");
    assert.equal(bare.headers.get("set-cookie"), null);

    // count() runs with the owner cookie: the session survived.
    assert.equal(await count(), before);

    // The app's own unpinned requests pass the same gates.
    const own = await call("POST", "/api/login", {
      origin: "http://192.168.50.246:6699",
      headers: { "sec-fetch-site": "same-origin" },
      body: { username: "owner", password: "pass-owner" },
    });
    assert.equal(own.status, 200);
    const ownCookie = cookieOf(own);
    assert.match(ownCookie, /^velvarr_session=/);

    // The app's own bodyless POST without fetch metadata names the request
    // host in its Origin and still signs out.
    const ownLogout = await call("POST", "/api/logout", {
      origin: ORIGIN,
      cookie: ownCookie,
    });
    assert.equal(ownLogout.status, 200);
    assert.match(ownLogout.headers.get("set-cookie") ?? "", /Max-Age=0/);
  } finally {
    process.env.VELVARR_ORIGIN = ORIGIN;
  }
});

// A pinned https origin upgrades the session cookie even without
// X-Forwarded-Proto (a proxy may omit it), and bodied mutations need the
// JSON content type even when fetch metadata would let them through.
test("pinned https origin secures the cookie; bodied mutations need a JSON content type", async () => {
  process.env.VELVARR_ORIGIN = "https://velvarr.example.com";
  try {
    // Plain-http request URL, no X-Forwarded-Proto: only the pin can
    // upgrade, so the login cookie must carry Secure.
    const login = await call("POST", "/api/login", {
      origin: "https://velvarr.example.com",
      headers: { "sec-fetch-site": "same-origin" },
      body: { username: "owner", password: "pass-owner" },
    });
    assert.equal(login.status, 200);
    assert.match(login.headers.get("set-cookie") ?? "", /; Secure/);

    // The sibling-app attack without fetch metadata: a typeless Blob body
    // (no Content-Type, no CORS preflight). The wire frames every body with
    // Content-Length or chunked encoding, so the Request models that
    // framing explicitly.
    const payload = JSON.stringify({
      username: "owner",
      password: "pass-owner",
    });
    const typeless = await api.POST(
      new Request(`${ORIGIN}/api/login`, {
        method: "POST",
        body: new Blob([payload]),
        headers: {
          origin: "https://velvarr.example.com",
          "content-length": String(payload.length),
        },
      }),
      {
        params: Promise.resolve({
          path: segments(new URL("/api/login", ORIGIN).pathname),
        }),
      },
    );
    assert.equal(typeless.status, 403);
    const typelessBody = (await typeless.json()) as {
      error: { code: string };
    };
    assert.equal(typelessBody.error.code, "bad_content_type");
    assert.equal(typeless.headers.get("set-cookie"), null);

    // A bodyless DELETE without fetch metadata still passes the gate: it
    // reaches the route and fails on the malformed id instead.
    const del = await call("DELETE", "/api/follows/tpdb/not-a-uuid", {
      origin: "https://velvarr.example.com",
      cookie: owner,
    });
    assert.equal(del.status, 400);
    const delBody = (await del.json()) as { error: { code: string } };
    assert.equal(delBody.error.code, "invalid_reference");
  } finally {
    process.env.VELVARR_ORIGIN = ORIGIN;
  }
});

// --- M4: hazard 2 — warmed artwork/detail stays protected for everyone else ---
test("warmed library artwork and detail refuse anonymous, library-denied and revoked callers", async () => {
  // An admitted, granted user fetches the bytes first ("warming").
  const warm = await call("GET", `/api/images/${ITEM_MOVIE}`, {
    cookie: member,
  });
  assert.equal(warm.status, 200);

  // Anonymous: no session, no bytes.
  const anon = await call("GET", `/api/images/${ITEM_MOVIE}`);
  assert.equal(anon.status, 401);
  await errorShape(await call("GET", `/api/library/${ITEM_MOVIE}`), 401);

  // Library-denied: admitted but granted no libraries; denied without
  // upstream contact (anti-enumeration 404).
  const denied = nogrants; // shared session.
  await errorShape(
    await call("GET", `/api/images/${ITEM_MOVIE}`, { cookie: denied }),
  );
  await errorShape(
    await call("GET", `/api/library/${ITEM_MOVIE}`, { cookie: denied }),
  );

  // Revoked: after logout the same cookie is dead for protected reads.
  const still = await call("GET", `/api/library/${ITEM_MOVIE}`, {
    cookie: member,
  });
  assert.equal(still.status, 200);
  await call("POST", "/api/logout", { cookie: member, body: {} });
  const revokedImage = await call("GET", `/api/images/${ITEM_MOVIE}`, {
    cookie: member,
  });
  assert.equal(revokedImage.status, 401);
  const revokedItem = await call("GET", `/api/library/${ITEM_MOVIE}`, {
    cookie: member,
  });
  assert.equal(revokedItem.status, 401);
  // The logout above killed the shared member session; later suites (avatar
  // proxies, content preferences) need it live again. The removed removals
  // suites used to re-login here as a side effect — now it is explicit. The
  // same suites promoted member to moderator for the staff-door avatar and
  // discover-rail proofs; a role change revokes sessions by design, so the
  // re-login comes after the promotion.
  const promoted = await call("PATCH", `/api/admin/users/${MEMBER_ID}`, {
    cookie: owner,
    body: { enabled: true, role: "moderator", libraryIds: [MOVIES_LIB] },
  });
  assert.equal(promoted.status, 200);
  member = await loginAs("member");
});

// The login limiter exists to stop credential guessing, not to hand any
// anonymous client a kill switch for the household's login. Charges land on
// failed authentications only: 30 failed guesses from one attacker must
// leave everyone else's correct login working, and a user's own successful
// logins must never consume the budget that guards their account.
test("30 failed logins from one attacker leave other users able to log in", async () => {
  // Five wrong passwords are tried against Jellyfin and charged; further
  // guesses are answered 429 without upstream contact.
  for (let i = 0; i < 5; i++) {
    const attempt = await call("POST", "/api/login", {
      body: { username: "outsider", password: `wrong-${i}` },
    });
    const error = await errorShape(attempt, 401);
    assert.equal(error.code, "upstream_auth");
  }
  fx.journal.length = 0;
  fx.journalOn = true;
  try {
    for (let i = 5; i < 30; i++) {
      const attempt = await call("POST", "/api/login", {
        body: { username: "outsider", password: `wrong-${i}` },
      });
      const error = await errorShape(attempt, 429);
      assert.equal(error.code, "too_many_attempts");
    }
    assert.equal(
      fx.journal.filter((r) => r.path === "/Users/AuthenticateByName").length,
      0,
      "locked account must not reach Jellyfin",
    );
  } finally {
    fx.journalOn = false;
  }

  // The attacker's 30 failures did not exhaust the global cap: a different
  // user's correct login still works.
  await loginAs("nogrants");
});

test("a user's own successful logins never lock them", async () => {
  for (let i = 0; i < 6; i++) await loginAs("nogrants");
});

type SeedRequest = {
  accountId: string;
  kind?: "movie" | "scene";
  decision?: "pending" | "approved" | "declined" | "cancelled";
  createdAt: number;
};

/** Raw request rows in ONE transaction: the paging and cap proofs need
 * volumes and decision mixes the request API cannot file quickly. Each row
 * gets a fresh media id, so no seed collides with an active intent. */
function seedRequests(rows: SeedRequest[]): string[] {
  const db = new DatabaseSync(join(apiDataDir, "velvarr.sqlite"));
  const ids: string[] = [];
  try {
    const insert = db.prepare(
      `INSERT INTO requests
         (id, account_id, provider, kind, external_id, decision, created_at, decided_at)
       VALUES (?, ?, 'tpdb', ?, ?, ?, ?, ?)`,
    );
    db.exec("BEGIN");
    for (const row of rows) {
      const id = randomUUID();
      const decision = row.decision ?? "pending";
      insert.run(
        id,
        row.accountId,
        row.kind ?? "scene",
        randomUUID(),
        decision,
        row.createdAt,
        decision === "pending" ? null : row.createdAt,
      );
      ids.push(id);
    }
    db.exec("COMMIT");
  } finally {
    db.close();
  }
  return ids;
}

function dropRequests(ids: string[]): void {
  const db = new DatabaseSync(join(apiDataDir, "velvarr.sqlite"));
  try {
    db.prepare(
      "DELETE FROM requests WHERE id IN (SELECT value FROM json_each(?))",
    ).run(JSON.stringify(ids));
  } finally {
    db.close();
  }
}

type RequestPageBody = {
  requests: {
    id: string;
    accountId: string;
    media: { kind: string };
    decision: string;
    createdAt: number;
  }[];
  nextCursor: string | null;
  pendingApprovals: number;
};

async function requestPage(
  cookie: string,
  query = "",
): Promise<RequestPageBody> {
  const res = await call("GET", `/api/requests${query}`, { cookie });
  assert.equal(res.status, 200, await res.clone().text());
  return (await res.json()) as RequestPageBody;
}

// Seeded rows sit in the future so they are the newest rows whatever earlier
// tests filed; every test drops its own seed again.
const seedBase = () => Date.now() + 1_000_000_000;

test("GET /api/requests answers one page of 50 000 requests and continues by cursor", async () => {
  await boot();
  const admin = await loginAs("owner");
  const base = seedBase();
  const ids = seedRequests(
    Array.from({ length: 50_000 }, (_, i) => ({
      accountId: MEMBER_ID,
      kind: i % 2 === 0 ? ("scene" as const) : ("movie" as const),
      createdAt: base + i,
    })),
  );
  try {
    const first = await requestPage(admin);
    assert.equal(first.requests.length, REQUEST_PAGE_SIZE);
    assert.deepEqual(
      first.requests.map((r) => r.id),
      ids.slice(-REQUEST_PAGE_SIZE).reverse(),
    );
    assert.ok(first.nextCursor);
    assert.ok(first.pendingApprovals >= 50_000);

    const second = await requestPage(
      admin,
      `?cursor=${encodeURIComponent(first.nextCursor)}`,
    );
    assert.deepEqual(
      second.requests.map((r) => r.id),
      ids.slice(-2 * REQUEST_PAGE_SIZE, -REQUEST_PAGE_SIZE).reverse(),
    );
    const oldestFirst = first.requests.at(-1)!.createdAt;
    assert.ok(second.requests.every((r) => r.createdAt < oldestFirst));
    assert.ok(second.nextCursor);

    // The limit parameter sizes the page, up to the maximum.
    const three = await requestPage(admin, "?limit=3");
    assert.deepEqual(
      three.requests.map((r) => r.id),
      ids.slice(-3).reverse(),
    );
    assert.ok(three.nextCursor);
    const widest = await requestPage(admin, `?limit=${REQUEST_PAGE_MAX}`);
    assert.equal(widest.requests.length, REQUEST_PAGE_MAX);
  } finally {
    dropRequests(ids);
  }
});

test("GET /api/requests refuses unknown filters, sorts, limits and cursors", async () => {
  await boot();
  const admin = await loginAs("owner");
  for (const query of [
    "limit=0",
    `limit=${REQUEST_PAGE_MAX + 1}`,
    "limit=abc",
    "limit=1.5",
    "status=bogus",
    "type=performer",
    "sort=x",
    "cursor=garbage",
  ]) {
    const res = await call("GET", `/api/requests?${query}`, { cookie: admin });
    assert.equal(res.status, 400, query);
    assert.equal((await errorShape(res)).code, "invalid_field", query);
  }
});

test("GET /api/requests filters by status and type on the server", async () => {
  await boot();
  const admin = await loginAs("owner");
  const requester = await loginAs("member2");
  const base = seedBase();
  const seed: SeedRequest[] = (
    [
      [MEMBER2_ID, "movie", "pending"],
      [MEMBER2_ID, "scene", "pending"],
      [MEMBER2_ID, "movie", "declined"],
      [MEMBER2_ID, "scene", "approved"],
      [MEMBER2_ID, "movie", "cancelled"],
      [MEMBER_ID, "movie", "pending"],
    ] as const
  ).map(([accountId, kind, decision], i) => ({
    accountId,
    kind,
    decision,
    createdAt: base + i,
  }));
  const ids = seedRequests(seed);
  // The seeded ids a filter must return, newest first.
  const seededWhere = (keep: (row: SeedRequest) => boolean) =>
    ids.filter((_, i) => keep(seed[i]!)).reverse();
  const seededIn = (page: RequestPageBody) =>
    page.requests.map((r) => r.id).filter((id) => ids.includes(id));
  try {
    const pending = await requestPage(admin, "?status=pending&limit=200");
    assert.ok(pending.requests.every((r) => r.decision === "pending"));
    assert.deepEqual(
      seededIn(pending),
      seededWhere((r) => r.decision === "pending"),
    );

    const movies = await requestPage(admin, "?type=movie&limit=200");
    assert.ok(movies.requests.every((r) => r.media.kind === "movie"));
    assert.deepEqual(
      seededIn(movies),
      seededWhere((r) => r.kind === "movie"),
    );

    const declinedMovies = await requestPage(
      admin,
      "?type=movie&status=declined&limit=200",
    );
    assert.ok(
      declinedMovies.requests.every(
        (r) => r.media.kind === "movie" && r.decision === "declined",
      ),
    );
    assert.deepEqual(
      seededIn(declinedMovies),
      seededWhere((r) => r.kind === "movie" && r.decision === "declined"),
    );

    // A requester's filtered page stays inside their own history.
    const ownPending = await requestPage(requester, "?status=pending");
    assert.ok(ownPending.requests.every((r) => r.accountId === MEMBER2_ID));
    assert.deepEqual(
      seededIn(ownPending),
      seededWhere(
        (r) => r.accountId === MEMBER2_ID && r.decision === "pending",
      ),
    );
  } finally {
    dropRequests(ids);
  }
});

test("POST /api/requests refuses a new request once the account holds the pending cap", async () => {
  await boot();
  const requester = await loginAs("member2");
  const db = new DatabaseSync(join(apiDataDir, "velvarr.sqlite"));
  const { pending } = db
    .prepare(
      "SELECT COUNT(*) AS pending FROM requests WHERE account_id = ? AND decision = 'pending'",
    )
    .get(MEMBER2_ID) as { pending: number };
  db.close();
  const base = seedBase();
  // One below the cap, plus decided rows that must not count toward it.
  const ids = seedRequests([
    ...Array.from({ length: OPEN_REQUEST_CAP - 1 - pending }, (_, i) => ({
      accountId: MEMBER2_ID,
      createdAt: base + i,
    })),
    ...(["approved", "declined", "cancelled"] as const).map((decision, i) => ({
      accountId: MEMBER2_ID,
      kind: "movie" as const,
      decision,
      createdAt: base + OPEN_REQUEST_CAP + i,
    })),
  ]);
  try {
    // The last free slot still files.
    const last = await call("POST", "/api/requests", {
      cookie: requester,
      body: { media: { provider: "tpdb", kind: "movie", id: randomUUID() } },
    });
    assert.equal(last.status, 201);
    const lastBody = (await last.json()) as {
      request: { id: string; decision: string };
    };
    ids.push(lastBody.request.id);
    assert.equal(lastBody.request.decision, "pending");

    const refused = await call("POST", "/api/requests", {
      cookie: requester,
      body: { media: { provider: "tpdb", kind: "movie", id: randomUUID() } },
    });
    assert.equal(refused.status, 429);
    const error = await errorShape(refused, 429);
    assert.equal(error.code, "request_limit");
    assert.match(error.message, new RegExp(String(OPEN_REQUEST_CAP)));
  } finally {
    dropRequests(ids);
  }
});

// The sidebar approval badge counts only work the account may really decide:
// staff see every pending request, an autoApprove holder only its own, and a
// plain requester never gets a number for someone else's queue.
test("pendingApprovals in the request list follows the same authority as the decision gate", async () => {
  await boot();
  const admin = await loginAs("owner");
  const plain = await loginAs("member2");
  // Pin the roles this proof needs; a grant change revokes the target's
  // sessions by design, so the shared cookies are renewed after each.
  const moderatorGrant = await call("PATCH", `/api/admin/users/${MEMBER_ID}`, {
    cookie: admin,
    body: { enabled: true, role: "moderator", libraryIds: [MOVIES_LIB] },
  });
  assert.equal(moderatorGrant.status, 200);
  member = await loginAs("member");
  const autoGrant = await call("PATCH", `/api/admin/users/${NOGRANT_ID}`, {
    cookie: admin,
    body: {
      enabled: true,
      role: "requester",
      libraryIds: [],
      autoApprove: true,
    },
  });
  assert.equal(autoGrant.status, 200);
  nogrants = await loginAs("nogrants");

  const counts = async () => ({
    admin: (await requestPage(admin, "?limit=1")).pendingApprovals,
    moderator: (await requestPage(member, "?limit=1")).pendingApprovals,
    auto: (await requestPage(nogrants, "?limit=1")).pendingApprovals,
    plain: (await requestPage(plain, "?limit=1")).pendingApprovals,
  });
  const before = await counts();
  assert.equal(before.plain, 0);
  const base = seedBase();
  const ids = seedRequests(
    (
      [
        [MEMBER2_ID, "pending"],
        [MEMBER2_ID, "pending"],
        [MEMBER2_ID, "declined"],
        [NOGRANT_ID, "pending"],
        [NOGRANT_ID, "approved"],
        [NOGRANT_ID, "cancelled"],
        [MEMBER_ID, "pending"],
      ] as const
    ).map(([accountId, decision], i) => ({
      accountId,
      decision,
      createdAt: base + i,
    })),
  );
  try {
    // Four new pending rows, three decided ones that never count.
    assert.deepEqual(await counts(), {
      admin: before.admin + 4,
      moderator: before.moderator + 4,
      // The autoApprove grant reaches its own pending row only.
      auto: before.auto + 1,
      // A plain requester decides nothing, even their own pending rows.
      plain: 0,
    });
  } finally {
    dropRequests(ids);
  }
  // Dropping the seed takes the count back down: no stale badge.
  assert.deepEqual(await counts(), before);
});

// The admin user table is one row per account: the stored account plus the
// two live facts only that surface needs — how many intents the account
// filed, and whether Jellyfin holds an avatar for it.
test("admin user rows carry live request counts and avatar tags only when upstream has one", async () => {
  const rowsOf = async () => {
    const res = await call("GET", "/api/admin/users", { cookie: owner });
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      accounts: {
        id: string;
        requestCount: number;
        joinedAt: number;
        avatarTag?: string;
      }[];
    };
    return body.accounts;
  };

  // The owner files no intents anywhere else in this suite: the count
  // starts at a true zero, not an accumulated unknown.
  assert.equal(
    (await rowsOf()).find((row) => row.id === OWNER_ID)?.requestCount,
    0,
  );

  // Two intents filed through the real request API move the owner's count
  // from 0 to exactly 2. The owner is an ADMIN: no autoApprove grant is
  // possible for that account (the UI locks it), and the role alone must
  // auto-approve its own requests — each POST is born approved. That
  // approval is the admin's own decision, not the grant policy, so the
  // response carries no `autoApproved` flag (the UI shows "Auto-approved"
  // only for policy approvals with no human involved).
  for (const id of [TPDB_MOVIE7, TPDB_MOVIE8]) {
    const filed = await call("POST", "/api/requests", {
      cookie: owner,
      body: { media: { provider: "tpdb", kind: "movie", id } },
    });
    assert.equal(filed.status, 201);
    const filedBody = (await filed.json()) as {
      autoApproved?: boolean;
      request: { decision: string };
    };
    assert.equal(filedBody.autoApproved, undefined);
    assert.equal(filedBody.request.decision, "approved");
  }
  const rows = await rowsOf();
  assert.equal(rows.find((row) => row.id === OWNER_ID)?.requestCount, 2);
  // An account that never filed stays at zero.
  assert.equal(rows.find((row) => row.id === DISABLED_ID)?.requestCount, 0);

  // Every row carries a real import timestamp.
  for (const row of rows) assert.ok(row.joinedAt > 0);

  // member2 has a PrimaryImageTag upstream; the owner does not. Absence is
  // a missing key, never an undefined value.
  assert.equal(
    typeof rows.find((row) => row.id === MEMBER2_ID)?.avatarTag,
    "string",
  );
  const ownerRow = rows.find((row) => row.id === OWNER_ID);
  assert.ok(ownerRow);
  assert.ok(!("avatarTag" in ownerRow));
});

// Two doors to one image proxy: admins read any user row's avatar; every
// account reads only its own through the session route (the id comes from the
// session, never the URL). Requesters are refused the admin door by authority
// before any upstream contact.
test("user avatar proxy serves admins any row and every account its own", async () => {
  const listed = await call("GET", "/api/admin/users", { cookie: owner });
  const listedBody = (await listed.json()) as {
    accounts: { id: string; avatarTag?: string }[];
  };
  const rows = listedBody.accounts;
  const tag = rows.find((row) => row.id === MEMBER2_ID)?.avatarTag;
  assert.equal(typeof tag, "string");

  const ok = await call(
    "GET",
    `/api/admin/users/${MEMBER2_ID}/avatar?tag=${tag}`,
    { cookie: owner },
  );
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get("content-type") ?? "", /^image\//);
  assert.equal(ok.headers.get("cross-origin-resource-policy"), "same-origin");
  assert.ok(Buffer.from(await ok.arrayBuffer()).equals(PNG_1PX));

  const refused = await call(
    "GET",
    `/api/admin/users/${MEMBER2_ID}/avatar?tag=${tag}`,
    { cookie: member },
  );
  assert.equal(refused.status, 403);
  const refusedBody = (await refused.json()) as {
    error: { code: unknown; message: unknown };
  };
  assert.equal(typeof refusedBody.error.code, "string");
  assert.equal(typeof refusedBody.error.message, "string");

  // A requester reads its own avatar; no upstream avatar is an honest 404
  // (the account menu then shows the initial), and no session is a 401.
  // One URL for every account, so the browser must never store it: the next
  // account on this browser would get this face without a request.
  const own = await call("GET", "/api/me/avatar", { cookie: member2 });
  assert.equal(own.status, 200);
  assert.equal(own.headers.get("cache-control"), "private, no-store");
  assert.equal(own.headers.get("cross-origin-resource-policy"), "same-origin");
  assert.ok(Buffer.from(await own.arrayBuffer()).equals(PNG_1PX));
  assert.equal(
    (await call("GET", "/api/me/avatar", { cookie: member })).status,
    404,
  );
  assert.equal((await call("GET", "/api/me/avatar")).status, 401);
});

// The staff door the discover rail uses for requester names' faces: staff
// (admin and moderator) read any account; a requester-role account reads only
// its own — no avatar enumeration — and no session is a 401.
test("staff avatar route serves staff any account and a requester only itself", async () => {
  const staff = await call("GET", `/api/users/${MEMBER2_ID}/avatar`, {
    cookie: owner,
  });
  assert.equal(staff.status, 200);
  assert.match(staff.headers.get("content-type") ?? "", /^image\//);
  // CORP: a same-site sibling's <img> must not learn the visitor is staff.
  assert.equal(
    staff.headers.get("cross-origin-resource-policy"),
    "same-origin",
  );
  assert.ok(Buffer.from(await staff.arrayBuffer()).equals(PNG_1PX));

  const moderator = await call("GET", `/api/users/${MEMBER2_ID}/avatar`, {
    cookie: member,
  });
  assert.equal(moderator.status, 200);

  const self = await call("GET", `/api/users/${MEMBER2_ID}/avatar`, {
    cookie: member2,
  });
  assert.equal(self.status, 200);

  // No upstream avatar is an honest 404 even through the staff door.
  assert.equal(
    (await call("GET", `/api/users/${OWNER_ID}/avatar`, { cookie: owner }))
      .status,
    404,
  );

  // A requester-role account learns nothing about other accounts.
  assert.equal(
    (await call("GET", `/api/users/${OWNER_ID}/avatar`, { cookie: member2 }))
      .status,
    404,
  );
  assert.equal(
    (await call("GET", `/api/users/${MEMBER2_ID}/avatar`)).status,
    401,
  );
});

// --- Wave 6: preferences, browse, related, hidden-tag filtering ---

interface TagSelectionBody {
  name: string;
  tpdb?: string;
  stashdb?: string;
}

interface PreferencesBody {
  hiddenTags: TagSelectionBody[];
  discoverOrder: string[];
}

interface BrowsePageBody {
  items: (FacetTile & { releaseDate?: string })[];
  page: number;
  perPage: number;
  hasMore: boolean;
  total?: number;
  totalCountKnown: boolean;
  errors: { provider: string; code: string; message: string }[];
  /** Why a source skipped or narrowed an entity filter: muted notes beside
   * the grid, never errors. */
  notices: {
    provider: string;
    kind: "performer" | "studio";
    code: "not_searched" | "not_included";
    entries: { name?: string; tpdb?: string; stashdb?: string }[];
  }[];
  hiddenTagCount: number;
}

interface RelatedBody {
  items: FacetTile[];
  ranking: string;
  canRank: boolean;
  errors: { provider: string; code: string; message: string }[];
}

// The discover registry order every fresh account resolves to; mirrors
// DISCOVER_SHELVES in contracts.ts.
const DEFAULT_ORDER = [
  "new-releases",
  "trending",
  "jellyfin-recent",
  "velvarr-requests",
  "studios",
  "genres",
  "followed-titles",
  "pornolab",
];

test("content preferences are session-only, self-owned, and atomic on malformed input", async () => {
  // Admission first: anonymous callers get nothing.
  assert.equal((await call("GET", "/api/me/preferences")).status, 401);
  assert.equal(
    (await call("PATCH", "/api/me/preferences", { body: { hiddenTags: [] } }))
      .status,
    401,
  );

  // Empty default for a fresh account.
  const initial = await call("GET", "/api/me/preferences", { cookie: member });
  assert.equal(initial.status, 200);
  const initialBody = (await initial.json()) as PreferencesBody;
  assert.deepEqual(initialBody.hiddenTags, []);
  assert.deepEqual(initialBody.discoverOrder, DEFAULT_ORDER);

  const hidden: TagSelectionBody[] = [{ name: "Fixture Tag A", tpdb: TAG_A }];
  const saved = await call("PATCH", "/api/me/preferences", {
    cookie: member,
    body: { hiddenTags: hidden },
  });
  assert.equal(saved.status, 200);
  const savedBody = (await saved.json()) as PreferencesBody;
  assert.deepEqual(savedBody, {
    hiddenTags: hidden,
    discoverOrder: DEFAULT_ORDER,
  });

  // Ownership: another account reads its own list, and cannot move mine by
  // smuggling an account id into the body — the envelope rejects unknown
  // keys outright, and my list survives untouched.
  const other = await call("GET", "/api/me/preferences", {
    cookie: member2,
  });
  const otherBody = (await other.json()) as PreferencesBody;
  assert.deepEqual(otherBody.hiddenTags, []);
  await errorShape(
    await call("PATCH", "/api/me/preferences", {
      cookie: member2,
      body: { accountId: MEMBER_ID, hiddenTags: [] },
    }),
  );
  const afterSmuggle = await call("GET", "/api/me/preferences", {
    cookie: member,
  });
  const afterSmuggleBody = (await afterSmuggle.json()) as PreferencesBody;
  assert.deepEqual(afterSmuggleBody, {
    hiddenTags: hidden,
    discoverOrder: DEFAULT_ORDER,
  });

  // Malformed payloads are atomic rejections: wrong envelope, wrong types,
  // empty names, missing provider references, bad uuids, oversize lists.
  // The previous list survives every one of them.
  const malformed: unknown[] = [
    {},
    { hiddenTags: "all" },
    { hiddenTags: { name: "Fixture Tag A" } },
    { hiddenTags: [{ name: "", tpdb: TAG_A }] },
    { hiddenTags: [{ name: "x".repeat(121), tpdb: TAG_A }] },
    { hiddenTags: [{ stashdb: TAG_D }] },
    { hiddenTags: [{ name: "Fixture Tag A", tpdb: "not-a-uuid" }] },
    { hiddenTags: [{ tpdb: TAG_A }] },
    { hiddenTags: [{ name: "Fixture Tag A", tpdb: TAG_A, junk: 1 }] },
    {
      hiddenTags: Array.from({ length: 26 }, (_, i) => ({
        name: `Tag ${i}`,
        tpdb: TAG_A,
      })),
    },
    { hiddenTags: [], extra: true },
  ];
  for (const body of malformed) {
    await errorShape(
      await call("PATCH", "/api/me/preferences", { cookie: member, body }),
    );
  }
  const afterMalformed = await call("GET", "/api/me/preferences", {
    cookie: member,
  });
  const afterMalformedBody = (await afterMalformed.json()) as PreferencesBody;
  assert.deepEqual(afterMalformedBody, {
    hiddenTags: hidden,
    discoverOrder: DEFAULT_ORDER,
  });

  // Both provider references on one tag is the normal cross-provider pick.
  const both = await call("PATCH", "/api/me/preferences", {
    cookie: member,
    body: {
      hiddenTags: [{ name: "Fixture Tag A", tpdb: TAG_A, stashdb: TAG_D }],
    },
  });
  assert.equal(both.status, 200);

  // A label-only hidden tag is legitimate: exclusions run the local family
  // matcher, so no provider id is required.
  const labelOnly = await call("PATCH", "/api/me/preferences", {
    cookie: member,
    body: { hiddenTags: [{ name: "Fixture Tag A" }] },
  });
  assert.equal(labelOnly.status, 200);

  // Restore: tests after this point see the default, unfiltered state.
  const restored = await call("PATCH", "/api/me/preferences", {
    cookie: member,
    body: { hiddenTags: [] },
  });
  assert.equal(restored.status, 200);
});

test("discover honors a personal shelf order; contents, errors, and other accounts stay untouched", async () => {
  await boot();
  const owner = await loginAs("owner");
  const member2 = await loginAs("member2");
  // The staff-view proof needs a pending row from another account: file it
  // here as member2, on this test's own movie id (the admin user-rows test
  // pins the owner's own count at a true zero before its filings).
  const filed = await call("POST", "/api/requests", {
    cookie: member2,
    body: { media: { provider: "tpdb", kind: "movie", id: TPDB_MOVIE_RAIL } },
  });
  assert.equal(filed.status, 201);
  // The staff door needs a moderator: promote member here (the same grant
  // the promotion suite sets) and re-login — a role change revokes sessions
  // by design — so the shared session stays live for the tests below.
  const promoted = await call("PATCH", `/api/admin/users/${MEMBER_ID}`, {
    cookie: owner,
    body: { enabled: true, role: "moderator", libraryIds: [MOVIES_LIB] },
  });
  assert.equal(promoted.status, 200);
  member = await loginAs("member");
  try {
    // Member2's untouched view, snapshotted before member's mutations: the
    // followed rail is conditional (present only with follows), so the
    // isolation proof compares against what this account actually has —
    // shelf ids and stored preference document alike.
    const otherBefore = await call("GET", "/api/discover", {
      cookie: member2,
    });
    assert.equal(otherBefore.status, 200);
    const otherShelvesBefore = (await shelvesOf(otherBefore, member2)).map(
      (shelf) => shelf.id,
    );
    const otherPrefsBefore = await call("GET", "/api/me/preferences", {
      cookie: member2,
    });
    assert.equal(otherPrefsBefore.status, 200);
    const otherPrefsBeforeBody =
      (await otherPrefsBefore.json()) as PreferencesBody;

    // The existing endpoint takes an order-only save and answers with the
    // full effective document.
    const custom: string[] = [
      "followed-titles",
      "velvarr-requests",
      "jellyfin-recent",
      "genres",
      "studios",
      "trending",
      "new-releases",
    ];
    const saved = await call("PATCH", "/api/me/preferences", {
      cookie: member,
      body: { discoverOrder: custom },
    });
    assert.equal(saved.status, 200);
    const savedBody = (await saved.json()) as PreferencesBody;
    // The effective order completes the saved subset: the registered shelf
    // the subset omits rides appended in default position.
    assert.deepEqual(savedBody.discoverOrder, [...custom, "pornolab"]);

    // Absent follow rail: the chosen order applies to the PRESENT shelves
    // only — no fake followed-titles shelf appears, and hiddenTags stays.
    const page = await call("GET", "/api/discover", { cookie: member });
    assert.equal(page.status, 200);
    const shelves = await shelvesOf(page, member);
    assert.deepEqual(
      shelves.map((shelf) => shelf.id),
      custom.filter((id) => id !== "followed-titles"),
    );

    // Reordering never rewrites contents: the mixed rail stays velvarr-
    // sourced and the requests rail keeps the caller's role-correct view.
    // Member was promoted to moderator above in this test, so staff
    // visibility shows rows from other accounts — member2's filing above —
    // not just this account's own.
    const byId = Object.fromEntries(shelves.map((s) => [s.id, s])) as Record<
      string,
      FixtureShelf
    >;
    assert.equal(byId["new-releases"]?.source, "velvarr");
    const staffView = byId["velvarr-requests"]?.items ?? [];
    assert.ok(
      staffView.some((record) => record.accountId === MEMBER2_ID),
      "moderator rail carries other accounts' filings",
    );

    // Another account keeps its own view: member's reorder leaks nothing —
    // member2's shelf ids and stored preference document are identical to
    // the pre-mutation snapshot, conditional rails included as-is.
    const other = await call("GET", "/api/discover", { cookie: member2 });
    assert.equal(other.status, 200);
    assert.deepEqual(
      (await shelvesOf(other, member2)).map((shelf) => shelf.id),
      otherShelvesBefore,
    );
    const otherPrefs = await call("GET", "/api/me/preferences", {
      cookie: member2,
    });
    const otherPrefsBody = (await otherPrefs.json()) as PreferencesBody;
    assert.deepEqual(otherPrefsBody, otherPrefsBeforeBody);

    // The absent rail appears at its chosen position once a follow exists.
    const follow = await call("POST", "/api/follows", {
      cookie: member,
      body: {
        performer: {
          provider: "tpdb",
          kind: "performer",
          id: TPDB_PERFORMER,
        },
        name: "Fixture Performer",
      },
    });
    assert.equal(follow.status, 201);
    try {
      const withRail = await call("GET", "/api/discover", { cookie: member });
      assert.deepEqual(
        (await shelvesOf(withRail, member)).map((shelf) => shelf.id),
        custom,
      );
    } finally {
      const unfollowed = await call(
        "DELETE",
        `/api/follows/tpdb/${TPDB_PERFORMER}`,
        { cookie: member },
      );
      assert.equal(unfollowed.status, 204);
    }

    // Hidden-tags-only save preserves the order; order-only save preserves
    // the tags.
    const tags: TagSelectionBody[] = [{ name: "Fixture Tag A", tpdb: TAG_A }];
    const tagSave = await call("PATCH", "/api/me/preferences", {
      cookie: member,
      body: { hiddenTags: tags },
    });
    assert.equal(tagSave.status, 200);
    const tagSaveBody = (await tagSave.json()) as PreferencesBody;
    assert.deepEqual(tagSaveBody.hiddenTags, tags);
    assert.deepEqual(tagSaveBody.discoverOrder, [...custom, "pornolab"]);
    const reorder: string[] = [
      "trending",
      "new-releases",
      "jellyfin-recent",
      "velvarr-requests",
      "studios",
      "genres",
      "followed-titles",
    ];
    const orderSave = await call("PATCH", "/api/me/preferences", {
      cookie: member,
      body: { discoverOrder: reorder },
    });
    assert.equal(orderSave.status, 200);
    const orderSaveBody = (await orderSave.json()) as PreferencesBody;
    assert.deepEqual(orderSaveBody.hiddenTags, tags);
    assert.deepEqual(orderSaveBody.discoverOrder, [...reorder, "pornolab"]);

    // The reorder save moves shelves without touching their contents: the
    // requests rail answers with the exact pre-change records (the rail is
    // not hidden-tag filtered, so the active tags cannot shift it either).
    const moved = await call("GET", "/api/discover", { cookie: member });
    assert.equal(moved.status, 200);
    const movedShelves = await shelvesOf(moved, member);
    assert.deepEqual(
      movedShelves.map((shelf) => shelf.id),
      reorder.filter((id) => id !== "followed-titles"),
    );
    assert.deepEqual(
      movedShelves.find((shelf) => shelf.id === "velvarr-requests")?.items,
      staffView,
    );

    // Invalid and foreign-account mutations are refused with the same
    // invalid_preferences code — and nothing at all changes.
    const rejected: unknown[] = [
      { discoverOrder: ["trending", "trending", ...reorder.slice(2)] },
      { discoverOrder: ["bogus-shelf"] },
      { discoverOrder: "trending" },
      { discoverOrder: [7] },
      { accountId: MEMBER2_ID, discoverOrder: reorder },
    ];
    for (const body of rejected) {
      const err = await errorShape(
        await call("PATCH", "/api/me/preferences", { cookie: member, body }),
      );
      assert.equal(err.code, "invalid_preferences");
    }
    const intact = await call("GET", "/api/me/preferences", { cookie: member });
    const intactBody = (await intact.json()) as PreferencesBody;
    assert.deepEqual(intactBody, {
      hiddenTags: tags,
      discoverOrder: [...reorder, "pornolab"],
    });

    // An errored shelf keeps its chosen placement: trending leads even with
    // its only source unconfigured, and the failure rides the shelf itself.
    const key = process.env.STASHDB_API_KEY;
    clearDiscoverCache();
    delete process.env.STASHDB_API_KEY;
    try {
      resetMetaCache();
      const outage = await call("GET", "/api/discover", { cookie: member });
      assert.equal(outage.status, 200);
      const outShelves = await shelvesOf(outage, member);
      assert.equal(outShelves[0]?.id, "trending");
      assert.equal(outShelves[0]?.error?.code, "provider_not_configured");
      assert.equal(outShelves[0]?.items, undefined);
      assert.deepEqual(
        outShelves.slice(1).map((shelf) => shelf.id),
        reorder.slice(1).filter((id) => id !== "followed-titles"),
      );
    } finally {
      process.env.STASHDB_API_KEY = key;
    }
  } finally {
    // Reset: empty order and empty tags restore the registry order, and
    // tests after this point see the untouched state.
    const reset = await call("PATCH", "/api/me/preferences", {
      cookie: member,
      body: { hiddenTags: [], discoverOrder: [] },
    });
    assert.equal(reset.status, 200);
    const resetBody = (await reset.json()) as PreferencesBody;
    assert.deepEqual(resetBody, {
      hiddenTags: [],
      discoverOrder: DEFAULT_ORDER,
    });
  }
});

test("browse is the unified visible-catalog surface and counts the caller's hidden tags", async () => {
  assert.equal((await call("GET", "/api/browse")).status, 401);
  assert.equal((await call("GET", "/api/browse/tags?q=Fixture")).status, 401);

  const saved = await call("PATCH", "/api/me/preferences", {
    cookie: member,
    body: { hiddenTags: [{ name: "Fixture Tag A", tpdb: TAG_A }] },
  });
  assert.equal(saved.status, 200);
  try {
    resetMetaCache();
    // Movie browse: the title carrying the hidden tag is gone; its untagged
    // sibling survives, and the caller's own list size rides the response.
    const movies = await call("GET", "/api/browse?type=movie", {
      cookie: member,
    });
    assert.equal(movies.status, 200);
    const moviePage = (await movies.json()) as BrowsePageBody;
    assert.equal(moviePage.hiddenTagCount, 1);
    assert.deepEqual(moviePage.errors, []);
    assert.ok(moviePage.items.length > 0, "untagged movies still render");
    for (const item of moviePage.items) {
      assert.notEqual(refOf(item)?.id, TPDB_MOVIE);
    }

    // Mixed browse: the stash side is untouched by a tpdb-scoped tag.
    const all = await call("GET", "/api/browse?type=all", { cookie: member });
    const allPage = (await all.json()) as BrowsePageBody;
    assert.equal(allPage.hiddenTagCount, 1);
    const refs = allPage.items.map(refOf);
    assert.ok(
      refs.some((ref) => ref?.provider === "stashdb" && ref?.kind === "scene"),
    );
    assert.ok(
      refs.every(
        (ref) => !(ref?.provider === "tpdb" && ref?.id === TPDB_MOVIE),
      ),
      "hidden movie never leaks into the mixed page",
    );

    // Explicit URL exclusion on top of the hidden list: excluding the
    // surviving sibling's tag empties the movie page honestly (no items,
    // no error, no fake totals).
    const exclude = encodeURIComponent(
      JSON.stringify([{ name: "Fixture Tag C", tpdb: TAG_C }]),
    );
    const excluded = await call(
      "GET",
      `/api/browse?type=movie&exclude=${exclude}`,
      { cookie: member },
    );
    assert.equal(excluded.status, 200);
    const excludedPage = (await excluded.json()) as BrowsePageBody;
    assert.deepEqual(excludedPage.items, []);
    assert.deepEqual(excludedPage.errors, []);

    // Tag search for the browse filter: provider-published tags with honest
    // per-source errors.
    const tags = await call("GET", "/api/browse/tags?q=Fixture", {
      cookie: member,
    });
    assert.equal(tags.status, 200);
    const tagBody = (await tags.json()) as {
      tags: TagSelectionBody[];
      errors: { provider: string }[];
    };
    assert.deepEqual(tagBody.errors, []);
    assert.ok(tagBody.tags.length > 0, "fixture tags are findable");
    for (const tag of tagBody.tags) {
      assert.equal(typeof tag.name, "string");
      assert.ok(
        tag.tpdb !== undefined || tag.stashdb !== undefined,
        "every picker label carries a provider-native reference",
      );
    }

    // Term length: the same 200-character cap the sibling member searches
    // apply (catalog q, library search), before any provider or AI call.
    const longTerm = await call(
      "GET",
      `/api/browse/tags?q=${"a".repeat(201)}`,
      { cookie: member },
    );
    assert.equal(longTerm.status, 400);
    const longShape = await errorShape(longTerm);
    assert.equal(longShape.code, "invalid_query");
    assert.equal(longShape.message, "Invalid q.");
  } finally {
    const restored = await call("PATCH", "/api/me/preferences", {
      cookie: member,
      body: { hiddenTags: [] },
    });
    assert.equal(restored.status, 200);
  }
});

for (const type of ["movie", "scene"] as const) {
  for (const range of [
    {
      name: "year window",
      query: "year=2010&yearTo=2012",
      years: [2012, 2011, 2010],
    },
    {
      name: "date window",
      query: "date=2011-01-01&date_operation=%3E%3D&dateTo=2011-12-31",
      years: [2011],
    },
    ...(type === "scene"
      ? [{ name: "lone year", query: "year=2011", years: [2011] }]
      : []),
  ]) {
    test(`historical browse ranges: ${type} ${range.name}`, async () => {
      await boot();
      if (!member) member = await loginAs("member");
      const previousMode = historicalBrowseMode;
      historicalBrowseMode = { reads: { movie: 0, scene: 0 } };
      const expected = range.years.flatMap((year) =>
        Array.from({ length: 40 }, (_, i) => ({
          id: historicalBrowseId(year, 39 - i),
          date: historicalBrowseDate(year, 39 - i),
        })),
      );
      try {
        for (const page of expected.length === 120 ? [1, 3] : [1]) {
          resetMetaCache();
          historicalBrowseMode.reads[type] = 0;
          const path =
            `/api/browse?type=${type}&q=${HISTORICAL_BROWSE_QUERY}` +
            `&${range.query}&page=${page}&perPage=50`;
          const response = await call("GET", path, { cookie: member });
          const text = await response.text();
          assert.equal(response.status, 200, `${path}: ${text}`);
          const body = JSON.parse(text) as BrowsePageBody;
          const provider = type === "movie" ? "tpdb" : "stashdb";
          assert.deepEqual(
            body.items.map((item) => ({
              reference: refOf(item),
              date: item.releaseDate,
            })),
            expected.slice((page - 1) * 50, page * 50).map((row) => ({
              reference: { provider, kind: type, id: row.id },
              date: row.date,
            })),
          );
          assert.equal(body.page, page);
          assert.equal(body.perPage, 50);
          assert.deepEqual(body.errors, []);
          assert.ok(
            historicalBrowseMode.reads[type] > 0 &&
              historicalBrowseMode.reads[type] < 40,
            `upstream reads: ${historicalBrowseMode.reads[type]}`,
          );
          if (expected.length === 120 && page === 1) {
            assert.equal(body.hasMore, true);
            assert.equal(body.totalCountKnown, false);
            assert.equal(body.total, undefined);
          } else {
            assert.equal(body.hasMore, false);
            assert.equal(body.totalCountKnown, true);
            assert.equal(body.total, expected.length);
          }
        }
      } finally {
        historicalBrowseMode = previousMode;
        resetMetaCache();
      }
    });
  }
}

test("free-text terms that can never match are refused with no upstream call", async () => {
  const tpdbBefore = tpdbFx.calls;
  const stashBefore = stashdbFx.calls;
  // A label-only selection whose folded label is empty can never match a
  // tag, so browse refuses includes and excludes, and preferences refuse
  // saves — all before contacting a provider.
  for (const term of ["日本", "++"]) {
    for (const param of ["include", "exclude"]) {
      const res = await call(
        "GET",
        `/api/browse?${param}=${encodeURIComponent(
          JSON.stringify([{ name: term }]),
        )}`,
        { cookie: member },
      );
      assert.equal(res.status, 400, `${param} ${term}`);
      assert.equal((await errorShape(res)).code, "invalid_preferences");
    }
    const saved = await call("PATCH", "/api/me/preferences", {
      cookie: member,
      body: { hiddenTags: [{ name: term }] },
    });
    assert.equal(saved.status, 400, `hiddenTags ${term}`);
    assert.equal((await errorShape(saved)).code, "invalid_preferences");
  }
  assert.equal(tpdbFx.calls, tpdbBefore, "no upstream call may fire");
  assert.equal(stashdbFx.calls, stashBefore, "no upstream call may fire");
  const prefs = await call("GET", "/api/me/preferences", { cookie: member });
  const prefsBody = (await prefs.json()) as PreferencesBody;
  assert.deepEqual(
    prefsBody.hiddenTags,
    [],
    "the stored list survives every refused save",
  );
});

test("impossible dates and foreign per-tab sorts refuse as 400 before upstream, hidden tags or not", async () => {
  const inputs: [string, string][] = [
    [
      "/api/browse?type=all&date=2025-02-30&date_operation=%3D",
      "invalid_query",
    ],
    [
      "/api/browse?type=movie&date=2025-02-30&date_operation=%3D",
      "invalid_query",
    ],
    ["/api/browse?type=movie&sort=trending", "invalid_search"],
    ["/api/browse?type=movie&sort=relevance&direction=asc", "invalid_search"],
    [
      // The release-review measurement: a non-UUID performer is refused
      // locally (invalid_reference); a hidden-tag stream buried it as a 502.
      "/api/catalog/search?provider=stashdb&kind=scene&performer=x",
      "invalid_reference",
    ],
    [
      // Same class on the date carrier: the route regex passes an impossible
      // calendar date; the provider pre-flight refuses it.
      "/api/catalog/search?provider=tpdb&kind=movie&date=2025-02-30&date_operation=%3D",
      "invalid_search",
    ],
  ];
  const hiddenStates: { name: string; tpdb: string }[][] = [
    [],
    [{ name: "Fixture Tag A", tpdb: TAG_A }],
  ];
  const upstreamCalls = () => tpdbFx.calls + stashdbFx.calls;
  try {
    for (const hiddenTags of hiddenStates) {
      const saved = await call("PATCH", "/api/me/preferences", {
        cookie: member,
        body: { hiddenTags },
      });
      assert.equal(saved.status, 200);
      const before = upstreamCalls();
      for (const [path, code] of inputs) {
        const body = await errorShape(
          await call("GET", path, { cookie: member }),
        );
        assert.equal(body.code, code, path);
      }
      assert.equal(
        upstreamCalls(),
        before,
        `no upstream call with ${hiddenTags.length} hidden tag(s)`,
      );
    }
  } finally {
    const restored = await call("PATCH", "/api/me/preferences", {
      cookie: member,
      body: { hiddenTags: [] },
    });
    assert.equal(restored.status, 200);
  }
});

test("browse caps entity entries, keeps the old one-id URL, and reports notices beside the grid", async () => {
  // Six performer entries: the one-browse cap refuses at parse time with
  // the suite's error shape, before any upstream call.
  const tpdbBefore = tpdbFx.calls;
  const stashBefore = stashdbFx.calls;
  const six = Array.from({ length: 6 }, (_, i) => ({
    tpdb: `2a2b3c4d-0000-0000-0000-${String(0x100 + i).padStart(12, "0")}`,
  }));
  const capped = await call(
    "GET",
    `/api/browse?performers=${encodeURIComponent(JSON.stringify(six))}`,
    { cookie: member },
  );
  assert.equal(capped.status, 400);
  const cappedShape = await errorShape(capped);
  assert.equal(cappedShape.code, "invalid_query");
  assert.match(cappedShape.message, /at most 5 entries/);
  assert.equal(tpdbFx.calls, tpdbBefore, "no upstream call may fire");
  assert.equal(stashdbFx.calls, stashBefore, "no upstream call may fire");

  // The old one-id URL still parses and serves the same items shape as
  // its new-key equivalent: the scalars consolidate into ONE unified
  // entry and both sides run.
  const newEntries = encodeURIComponent(
    JSON.stringify([{ tpdb: TPDB_PERFORMER, stashdb: STASH_PERFORMER }]),
  );
  const oldResponse = await call(
    "GET",
    `/api/browse?performerTpdb=${TPDB_PERFORMER}&performerStashdb=${STASH_PERFORMER}`,
    { cookie: member },
  );
  assert.equal(oldResponse.status, 200);
  const oldPage = (await oldResponse.json()) as BrowsePageBody;
  const newResponse = await call(
    "GET",
    `/api/browse?performers=${newEntries}`,
    {
      cookie: member,
    },
  );
  assert.equal(newResponse.status, 200);
  const newPage = (await newResponse.json()) as BrowsePageBody;
  // Same items shape: the consolidated entry runs the same sides, so the
  // reference ids (and totals) line up.
  const oldIds = oldPage.items.map((item) => refOf(item)?.id).sort();
  const newIds = newPage.items.map((item) => refOf(item)?.id).sort();
  assert.deepEqual(oldIds, newIds);
  assert.equal(oldPage.total, newPage.total);
  assert.equal(oldPage.totalCountKnown, newPage.totalCountKnown);
  assert.deepEqual(oldPage.notices, newPage.notices);
  assert.deepEqual(oldPage.errors, []);
  assert.equal(oldPage.items.length > 0, true, "the filmography returned rows");

  // A stashdb-only entry on All: TPDB cannot know her, so it runs nothing
  // and the page names the skip in a notice — {provider, kind, code,
  // entries} beside the grid, never inside errors.
  const stashOnly = await call(
    "GET",
    `/api/browse?performers=${encodeURIComponent(
      JSON.stringify([{ stashdb: STASH_PERFORMER }]),
    )}`,
    { cookie: member },
  );
  assert.equal(stashOnly.status, 200);
  const stashPage = (await stashOnly.json()) as BrowsePageBody;
  assert.deepEqual(stashPage.notices, [
    {
      provider: "tpdb",
      kind: "performer",
      code: "not_searched",
      entries: [{ stashdb: STASH_PERFORMER }],
    },
  ]);
  assert.deepEqual(stashPage.errors, []);
  assert.ok(
    stashPage.items.every((item) => refOf(item)?.provider === "stashdb"),
    "only the knowing source ran",
  );
});

test("movie duplicates: session boundary, translated pairs, vetoes, hash caps and hidden tags", async (t) => {
  await boot();
  const cookie = await loginAs("member");
  const path = `/api/catalog/tpdb/movie/${DUPLICATE_SOURCE}/duplicates`;
  const before = tpdbFx.calls;
  assert.equal((await call("GET", path)).status, 401);
  for (const reference of [
    `tpdb/scene/${DUPLICATE_SOURCE}`,
    `stashdb/movie/${DUPLICATE_SOURCE}`,
    `stashdb/scene/${DUPLICATE_SOURCE}`,
    "tpdb/movie/not-a-uuid",
  ]) {
    const res = await call("GET", `/api/catalog/${reference}/duplicates`, {
      cookie,
    });
    assert.equal(res.status, 400);
    await errorShape(res);
  }
  assert.equal(tpdbFx.calls, before);
  const realFetch = globalThis.fetch;
  t.mock.method(
    globalThis,
    "fetch",
    (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      return realFetch(
        url === "https://cdn.theporndb.net/duplicate-poster.png"
          ? `${tpdbUrl}/duplicate-poster.png`
          : input,
        init,
      );
    },
  );
  artworkSources.set(
    "/duplicate-poster.png",
    await sharp({
      create: { width: 32, height: 48, channels: 3, background: "#506070" },
    })
      .png()
      .toBuffer(),
  );
  const reset = () => {
    resetMetaCache();
    duplicateFixture = {
      source: duplicateMovieRow(DUPLICATE_SOURCE),
      candidates: [duplicateMovieRow(DUPLICATE_CANDIDATE)],
      failMetadata: false,
      hashReads: 0,
    };
    return duplicateFixture;
  };
  const check = async () => {
    const response = await call("GET", path, { cookie });
    assert.equal(response.status, 200);
    return (await response.json()) as DuplicateMoviesResponse;
  };
  try {
    await t.test(
      "different titles and studios match, but self and repeated rows do not repeat",
      async () => {
        const fx = reset();
        fx.candidates[0]!.site = {
          name: "English distributor",
          uuid: TPDB_STUDIO,
        };
        fx.candidates.push(fx.source, fx.candidates[0]!);
        const result = await check();
        assert.deepEqual(
          result.matches.map((m) => m.reference.id),
          [DUPLICATE_CANDIDATE],
        );
        assert.deepEqual(result.matches[0]!.rules, ["metadata"]);
        assert.equal(result.matches[0]!.evidence.posterDistance, 0);
        assert.equal(
          result.selfUrl,
          `https://theporndb.net/movies/${DUPLICATE_SOURCE}`,
        );
        assert.deepEqual(result.errors, []);
        assert.equal(tpdbFx.imageAuth, "", "image requests carry no API token");
      },
    );
    for (const [label, patch] of [
      ["empty cast", { performers: [] }],
      ["other cast", { performers: [{ id: TPDB_PERFORMER3, name: "Other" }] }],
      ["other year", { date: "2023-02-03" }],
      ["missing date", { date: null }],
      ["no tags", { tags: [] }],
      ["other tags", { tags: [{ id: 71, uuid: TAG_B, name: "Other tag" }] }],
      ["duration veto", { duration: 899 }],
      ["missing poster", { posters: {}, background: {} }],
    ] as const) {
      await t.test(label, async () => {
        const fx = reset();
        Object.assign(fx.candidates[0]!, patch);
        assert.deepEqual((await check()).matches, []);
      });
    }
    await t.test(
      "hash matches survive metadata source failure and five-hash cap",
      async () => {
        const fx = reset();
        const hashes = Array.from({ length: 6 }, (_, n) => ({
          type: "OSHASH",
          hash: (n + 10).toString(16).padStart(16, "0"),
        }));
        fx.source.hashes = hashes;
        fx.candidates[0]!.hashes = [
          { ...hashes[0], hash: hashes[0]!.hash.toUpperCase() },
        ];
        fx.failMetadata = true;
        const result = await check();
        assert.deepEqual(
          result.matches.map((m) => m.reference.id),
          [DUPLICATE_CANDIDATE],
        );
        assert.ok(result.matches[0]!.rules.includes("hash"));
        assert.equal(fx.hashReads, 5);
        assert.ok(
          result.incomplete.some((reason) => reason.includes("5 of 6")),
        );
        assert.ok(result.errors.some((error) => error.provider === "tpdb"));
      },
    );
    await t.test("hidden matches never reach the caller", async () => {
      reset();
      const save = await call("PATCH", "/api/me/preferences", {
        cookie,
        body: { hiddenTags: [{ name: "Fixture Tag A", tpdb: TAG_A }] },
      });
      assert.equal(save.status, 200);
      const result = await check();
      assert.deepEqual(result.matches, []);
      assert.ok(!JSON.stringify(result).includes(DUPLICATE_CANDIDATE));
    });
  } finally {
    duplicateFixture = undefined;
    resetMetaCache();
    const restored = await call("PATCH", "/api/me/preferences", {
      cookie,
      body: { hiddenTags: [] },
    });
    assert.equal(restored.status, 200);
  }
});

test("movie merge: admin-only TPDB website merge, direction, payload and named failures", async (t) => {
  await boot();
  const owner = await loginAs("owner");
  const member = await loginAs("member");
  const at = (reference: string) =>
    `/api/catalog/${reference}/duplicates/merge`;
  const path = at(`tpdb/movie/${DUPLICATE_SOURCE}`);
  const notes = `Duplicate of https://theporndb.net/movies/${DUPLICATE_CANDIDATE}`;
  const body: TpdbMergeRequest = { target: DUPLICATE_CANDIDATE, notes };
  const form = `/movies/${DUPLICATE_SOURCE}/merge`;
  const arm = (patch: Partial<MergeFixture> = {}): MergeFixture => {
    resetMetaCache();
    mergeFixture = {
      mode: "ok",
      sourceId: DUPLICATE_SOURCE,
      targetId: DUPLICATE_CANDIDATE,
      targetStatus: 200,
      targetRow: { ...tpdbMovieRow(DUPLICATE_CANDIDATE), _id: 5388830 },
      sessionStatus: 200,
      sessionCookies: [
        "XSRF-TOKEN=abc%3D%3D; path=/",
        "theporndb_session=sess1; path=/; httponly",
      ],
      requests: [],
      holdPath: null,
      holdArrived: null,
      holdRelease: null,
      ...patch,
    };
    // The target read must answer the pair's own record: its id has to
    // match the requested target, so a moved pair gets a matching row
    // (the numeric _id stays 5388830). An explicit targetRow patch wins.
    if (patch.targetRow === undefined) {
      mergeFixture.targetRow = {
        ...tpdbMovieRow(mergeFixture.targetId),
        _id: 5388830,
      };
    }
    return mergeFixture;
  };
  const submit = (payload: unknown = body, cookie = owner, route = path) =>
    call("POST", route, { cookie, body: payload });
  const posts = (fx: MergeFixture) =>
    fx.requests.filter((r) => r.method === "POST");
  const fails = async (
    status: number,
    code: string,
    payload: unknown = body,
    route = path,
  ) => {
    const res = await submit(payload, owner, route);
    assert.equal(res.status, status);
    const error = await errorShape(res);
    assert.equal(error.code, code);
    return error.message;
  };
  const previousSite = process.env.TPDB_SITE_URL;
  process.env.TPDB_SITE_URL = tpdbUrl;
  try {
    await t.test("admin only, validated before any upstream call", async () => {
      const fx = arm();
      const before = tpdbFx.calls;
      assert.equal((await call("POST", path, { body })).status, 401);
      assert.equal((await submit(body, member)).status, 403);
      for (const [route, payload, code] of [
        [at(`tpdb/scene/${DUPLICATE_SOURCE}`), body, "invalid_reference"],
        [at(`stashdb/movie/${DUPLICATE_SOURCE}`), body, "invalid_reference"],
        [at("tpdb/movie/not-a-uuid"), body, "invalid_reference"],
        [
          path,
          { target: DUPLICATE_SOURCE.toUpperCase(), notes },
          "invalid_reference",
        ],
        [path, { target: "not-a-uuid", notes }, "invalid_field"],
        [path, { notes }, "invalid_field"],
        [path, { target: DUPLICATE_CANDIDATE, notes: "" }, "invalid_field"],
        [path, { target: DUPLICATE_CANDIDATE, notes: 7 }, "invalid_field"],
        [
          path,
          { target: DUPLICATE_CANDIDATE, notes: "x".repeat(2001) },
          "invalid_field",
        ],
      ] as const) {
        await fails(400, code, payload, route);
      }
      assert.equal(tpdbFx.calls, before, "no upstream call first");
      assert.deepEqual(fx.requests, []);
    });

    await t.test(
      "a rejected submit stores nothing; an unknown submit stores the unknown marker",
      async () => {
        const source = mergePairId(10);
        const target = mergePairId(11);
        const route = at(`tpdb/movie/${source}`);
        arm({ mode: "invalid", sourceId: source, targetId: target });
        await fails(422, "tpdb_merge_rejected", { target, notes }, route);
        assert.equal(
          getTpdbMergeSubmission(source, target),
          null,
          "the duplicate check never claims a merge TPDB did not confirm",
        );
        arm({ mode: "down", sourceId: source, targetId: target });
        await fails(502, "tpdb_merge_unknown", { target, notes }, route);
        const stored = getTpdbMergeSubmission(source, target);
        assert.equal(stored?.sourceId, source.toLowerCase());
        assert.equal(stored?.message, null);
        assert.equal(stored?.state, "unknown");
        assert.equal(typeof stored?.submittedAt, "number");
        // VELV-410 send-back: the form POST left with the fixture's numeric
        // id, so a lost TPDB word must not lose the audit id on the lock row.
        assert.equal(mergeAuditScene(source), 5388830);
        // A lost-redirect sibling ends unknown the same way: the id stays.
        const noFlashSource = mergePairId(45);
        const noFlashTarget = mergePairId(46);
        arm({
          mode: "noFlash",
          sourceId: noFlashSource,
          targetId: noFlashTarget,
        });
        await fails(
          502,
          "tpdb_merge_unknown",
          { target: noFlashTarget, notes },
          at(`tpdb/movie/${noFlashSource}`),
        );
        assert.equal(
          getTpdbMergeSubmission(noFlashSource, noFlashTarget)?.state,
          "unknown",
        );
        assert.equal(mergeAuditScene(noFlashSource), 5388830);
      },
    );

    await t.test(
      "source merges into target: numeric target id, decoded XSRF, session cookies",
      async () => {
        const fx = arm();
        const res = await submit();
        assert.equal(res.status, 200);
        assert.deepEqual((await res.json()) as TpdbMergeResponse, {
          message: "Merge request submitted",
        });
        const sent = posts(fx);
        assert.equal(sent.length, 1);
        const post = sent[0]!;
        assert.equal(post.path, form, "posted to the viewed (source) record");
        assert.deepEqual(post.body, { scene_id: 5388830, notes });
        assert.equal(post.xsrf, "abc==");
        const cookie = post.cookie ?? "";
        assert.ok(cookie.includes("XSRF-TOKEN=abc%3D%3D"), cookie);
        assert.ok(cookie.includes("theporndb_session=sess1"), cookie);
        assert.equal(post.auth, `Bearer ${tpdbToken}`);
        const session = fx.requests.find(
          (r) => r.method === "GET" && r.path === form,
        );
        assert.equal(session?.auth, `Bearer ${tpdbToken}`);
        // The redirect page read after the POST carries the site session.
        const page = fx.requests.at(-1);
        assert.equal(page?.path, `/movies/${DUPLICATE_CANDIDATE}`);
        assert.ok(page?.cookie?.includes("theporndb_session=sess1"));
        // The confirmed submission is stored for the pair, so a reload of
        // either record's duplicate check shows it instead of the form.
        const stored = getTpdbMergeSubmission(
          DUPLICATE_CANDIDATE,
          DUPLICATE_SOURCE,
        );
        assert.equal(stored?.sourceId, DUPLICATE_SOURCE.toLowerCase());
        assert.equal(stored?.message, "Merge request submitted");
        assert.equal(stored?.state, "confirmed");
        // VELV-410: the row records the numeric id the form received.
        assert.equal(mergeAuditScene(DUPLICATE_SOURCE), 5388830);
      },
    );

    await t.test("2xx JSON answers carry TPDB's message or null", async () => {
      arm({
        mode: "json200",
        sourceId: mergePairId(12),
        targetId: mergePairId(13),
      });
      const queued = await submit(
        { target: mergePairId(13), notes: "x".repeat(2000) },
        owner,
        at(`tpdb/movie/${mergePairId(12)}`),
      );
      assert.equal(queued.status, 200);
      assert.deepEqual(await queued.json(), { message: "Merge queued" });
      arm({
        mode: "empty200",
        sourceId: mergePairId(14),
        targetId: mergePairId(15),
      });
      const empty = await submit(
        { target: mergePairId(15), notes },
        owner,
        at(`tpdb/movie/${mergePairId(14)}`),
      );
      assert.equal(empty.status, 200);
      assert.deepEqual(await empty.json(), { message: null });
    });

    await t.test(
      "lost or refused site session names tpdb_merge_session",
      async () => {
        const source = mergePairId(16);
        const target = mergePairId(17);
        const route = at(`tpdb/movie/${source}`);
        for (const mode of ["csrf", "login"] as const) {
          const fx = arm({ mode, sourceId: source, targetId: target });
          await fails(502, "tpdb_merge_session", { target, notes }, route);
          assert.equal(posts(fx).length, 1, mode);
        }
        const noSession: Partial<MergeFixture>[] = [
          { sessionStatus: 403 },
          { sessionCookies: [] },
        ];
        for (const patch of noSession) {
          const fx = arm({ sourceId: source, targetId: target, ...patch });
          await fails(502, "tpdb_merge_session", { target, notes }, route);
          assert.equal(posts(fx).length, 0, "no POST without a site session");
        }
        const gone = arm({
          sessionStatus: 404,
          sourceId: source,
          targetId: target,
        });
        await fails(404, "catalog_not_found", { target, notes }, route);
        assert.equal(posts(gone).length, 0);
      },
    );

    await t.test("TPDB rejections name TPDB's reason", async () => {
      const source = mergePairId(18);
      const target = mergePairId(19);
      const route = at(`tpdb/movie/${source}`);
      arm({ mode: "invalid", sourceId: source, targetId: target });
      const invalid = await fails(
        422,
        "tpdb_merge_rejected",
        { target, notes },
        route,
      );
      assert.ok(invalid.startsWith("TPDB rejected the merge: "), invalid);
      assert.ok(invalid.includes("The scene id field is required."), invalid);
      for (const mode of ["flashError", "errorAfterSuccess"] as const) {
        arm({ mode, sourceId: source, targetId: target });
        const flash = await fails(
          422,
          "tpdb_merge_rejected",
          { target, notes },
          route,
        );
        assert.ok(flash.startsWith("TPDB rejected the merge: "), flash);
        assert.ok(flash.includes("Already merged"), `${mode}: ${flash}`);
      }
    });

    await t.test(
      "an outage before the form POST is upstream_unavailable",
      async () => {
        const source = mergePairId(20);
        const target = mergePairId(21);
        const fx = arm({
          targetStatus: 500,
          sourceId: source,
          targetId: target,
        });
        await fails(
          502,
          "upstream_unavailable",
          { target, notes },
          at(`tpdb/movie/${source}`),
        );
        assert.equal(posts(fx).length, 0);
        assert.equal(
          getTpdbMergeSubmission(source, target),
          null,
          "a failure before the form POST left releases the reservation",
        );
      },
    );

    // Once the form POST left, TPDB may hold the merge even without an
    // answer. A 5xx, a lost POST answer, a lost or failed confirmation
    // page, an off-origin redirect and a page without a flash are all
    // tpdb_merge_unknown: never "submitted" without TPDB's word, and never
    // a "not submitted" the UI would offer to retry (this pin was
    // upstream_unavailable for the 5xx, and success for the last three).
    await t.test(
      "failures after the form POST leave the outcome unknown",
      async () => {
        for (const [mode, sourceId, targetId] of [
          ["down", mergePairId(22), mergePairId(23)],
          ["lost", mergePairId(24), mergePairId(25)],
          ["confirmLost", mergePairId(26), mergePairId(27)],
          ["confirm503", mergePairId(28), mergePairId(29)],
          ["offOrigin", mergePairId(30), mergePairId(31)],
          ["noFlash", mergePairId(32), mergePairId(33)],
        ] as const) {
          const fx = arm({ mode, sourceId, targetId });
          const fetched: string[] = [];
          const realFetch = globalThis.fetch;
          globalThis.fetch = ((
            input: RequestInfo | URL,
            init?: RequestInit,
          ) => {
            fetched.push(input instanceof Request ? input.url : String(input));
            return realFetch(input, init);
          }) as typeof fetch;
          let message: string;
          try {
            message = await fails(
              502,
              "tpdb_merge_unknown",
              { target: targetId, notes },
              at(`tpdb/movie/${sourceId}`),
            );
          } finally {
            globalThis.fetch = realFetch;
          }
          assert.match(message, /It may already be submitted\.$/);
          assert.equal(posts(fx).length, 1, mode);
          // The key and the session cookie never follow an off-origin hop.
          for (const url of fetched) {
            assert.equal(new URL(url).origin, new URL(tpdbUrl).origin, mode);
          }
          const stored = getTpdbMergeSubmission(sourceId, targetId);
          assert.equal(stored?.state, "unknown", mode);
          assert.equal(stored?.sourceId, sourceId.toLowerCase(), mode);
        }
      },
    );

    await t.test(
      "target record read decides before any site call",
      async () => {
        const source = mergePairId(34);
        const target = mergePairId(35);
        const route = at(`tpdb/movie/${source}`);
        const missing = arm({
          targetStatus: 404,
          sourceId: source,
          targetId: target,
        });
        await fails(404, "catalog_not_found", { target, notes }, route);
        assert.equal(posts(missing).length, 0);
        assert.ok(
          !missing.requests.some((r) => r.path === `/movies/${source}/merge`),
        );
        const noId = arm({
          targetRow: tpdbMovieRow(DUPLICATE_CANDIDATE),
          sourceId: source,
          targetId: target,
        });
        await fails(502, "upstream_bad_response", { target, notes }, route);
        assert.equal(posts(noId).length, 0);
        const other = arm({
          targetRow: {
            ...tpdbMovieRow(DUPLICATE_CANDIDATE),
            id: TPDB_MOVIE,
            _id: 5388830,
          },
          sourceId: source,
          targetId: target,
        });
        await fails(502, "upstream_bad_response", { target, notes }, route);
        assert.equal(posts(other).length, 0);
      },
    );

    await t.test(
      "a cookie decoding to an invalid header byte is a no-write: fetch's own validation is pre-wire",
      async () => {
        const source = mergePairId(49);
        const target = mergePairId(50);
        const route = at(`tpdb/movie/${source}`);
        // abc%0Ad decodes to a value carrying a line break: fetch validates
        // header charset synchronously and rejects the request before any
        // socket opens, so the POST never left and no audit may record it.
        const fx = arm({
          sessionCookies: ["XSRF-TOKEN=abc%0Ad; path=/"],
          sourceId: source,
          targetId: target,
        });
        await fails(502, "upstream_unavailable", { target, notes }, route);
        assert.equal(
          posts(fx).length,
          0,
          "no form POST may leave a request fetch itself rejects",
        );
        assert.equal(
          getTpdbMergeSubmission(source, target),
          null,
          "the pair releases: a request fetch rejects is not a sent POST",
        );
        assert.equal(mergeAuditScene(source), null);
      },
    );

    await t.test(
      "a malformed CSRF cookie is a no-write: nothing records a POST that never left",
      async () => {
        const source = mergePairId(47);
        const target = mergePairId(48);
        const route = at(`tpdb/movie/${source}`);
        // abc%zz throws URIError in decodeURIComponent: the header builder
        // rejects the cookie before any request can go to the wire.
        const fx = arm({
          sessionCookies: ["XSRF-TOKEN=abc%zz; path=/"],
          sourceId: source,
          targetId: target,
        });
        await fails(502, "upstream_unavailable", { target, notes }, route);
        assert.equal(
          posts(fx).length,
          0,
          "no form POST left for a cookie the header builder rejected",
        );
        assert.equal(
          getTpdbMergeSubmission(source, target),
          null,
          "the pair releases: the audit never records a POST that did not leave",
        );
        assert.equal(mergeAuditScene(source), null);
      },
    );

    await t.test(
      "a stored submission locks the pair: repeat and reverse submit are 409 before any upstream call",
      async () => {
        const a = mergePairId(36);
        const b = mergePairId(37);
        const fx = arm({ sourceId: a, targetId: b });
        assert.equal(
          (await submit({ target: b, notes }, owner, at(`tpdb/movie/${a}`)))
            .status,
          200,
        );
        assert.equal(getTpdbMergeSubmission(a, b)?.state, "confirmed");
        const calls = tpdbFx.calls;
        const requestCount = fx.requests.length;
        await fails(
          409,
          "merge_already_submitted",
          { target: b, notes },
          at(`tpdb/movie/${a}`),
        );
        await fails(
          409,
          "merge_already_submitted",
          { target: a, notes },
          at(`tpdb/movie/${b}`),
        );
        assert.equal(tpdbFx.calls, calls, "no upstream call on a 409");
        assert.equal(
          fx.requests.length,
          requestCount,
          "no fixture request after the first submit",
        );
        assert.equal(posts(fx).length, 1);
      },
    );

    await t.test(
      "two concurrent submits of one pair fire one form POST and store one row",
      async () => {
        const a = mergePairId(39);
        const b = mergePairId(40);
        const fx = arm({ sourceId: a, targetId: b });
        const route = at(`tpdb/movie/${a}`);
        const [left, right] = await Promise.all([
          submit({ target: b, notes }, owner, route),
          submit({ target: b, notes }, owner, route),
        ]);
        const statuses = [left.status, right.status].sort();
        assert.deepEqual(
          statuses,
          [200, 409],
          "one submit wins the pair, the other refuses before any upstream call",
        );
        const refused = left.status === 409 ? left : right;
        assert.equal(
          (await errorShape(refused)).code,
          "merge_already_submitted",
        );
        assert.equal(
          posts(fx).length,
          1,
          "exactly one form POST reaches TPDB for the pair",
        );
        const stored = getTpdbMergeSubmission(a, b);
        assert.equal(stored?.state, "confirmed");
        assert.equal(stored?.sourceId, a.toLowerCase());
        assert.equal(stored?.message, "Merge request submitted");
      },
    );

    await t.test(
      "concurrent submits in reversed roles end at one row for the pair",
      async () => {
        const a = mergePairId(41);
        const b = mergePairId(42);
        const fx = arm({ sourceId: a, targetId: b, mirror: true });
        const [forward, backward] = await Promise.all([
          submit({ target: b, notes }, owner, at(`tpdb/movie/${a}`)),
          submit({ target: a, notes }, owner, at(`tpdb/movie/${b}`)),
        ]);
        const statuses = [forward.status, backward.status].sort();
        assert.deepEqual(statuses, [200, 409]);
        assert.equal(
          posts(fx).length,
          1,
          "the reversed race also posts TPDB's form once",
        );
        const stored = getTpdbMergeSubmission(a, b);
        assert.ok(stored, "one row exists for the pair");
        assert.deepEqual(
          getTpdbMergeSubmission(b, a),
          stored,
          "either direction key reads that same single row",
        );
        assert.equal(stored.state, "confirmed");
        // The row's source is whichever submit won the reservation race,
        // and the fixture recorded exactly that submit's form POST.
        assert.ok(
          stored.sourceId === a.toLowerCase() ||
            stored.sourceId === b.toLowerCase(),
        );
        assert.equal(
          fx.requests.filter(
            (r) =>
              r.method === "POST" &&
              r.path === `/movies/${stored.sourceId}/merge`,
          ).length,
          1,
        );
      },
    );

    await t.test(
      "a local outcome write fault after TPDB's word keeps the pair locked",
      async () => {
        const a = mergePairId(43);
        const b = mergePairId(44);
        const gate = {
          arrived: Promise.withResolvers<void>(),
          release: Promise.withResolvers<void>(),
        };
        const fx = arm({ sourceId: a, targetId: b, targetGate: gate });
        const pending = submit(
          { target: b, notes },
          owner,
          at(`tpdb/movie/${a}`),
        );
        await gate.arrived.promise;
        // Hold SQLite's write lock in a side connection while the route
        // waits for the target read: its confirmed-outcome write then
        // fails with "database is locked" after TPDB's form POST already
        // succeeded. The expiry rides storage's own busy timeout, so the
        // fault is the production one and no fake timer can stand in.
        const side = new DatabaseSync(join(apiDataDir, "velvarr.sqlite"));
        side.exec("BEGIN IMMEDIATE");
        gate.release.resolve();
        const faulted = await pending;
        assert.equal(faulted.status, 500);
        assert.equal((await errorShape(faulted)).code, "internal");
        assert.equal(posts(fx).length, 1, "TPDB received one form POST");
        // The reservation survives the failed outcome write: the pair
        // reads locked, as unknown, whichever key the check asks with.
        const kept = getTpdbMergeSubmission(a, b);
        assert.equal(kept?.state, "unknown");
        assert.equal(kept?.sourceId, a.toLowerCase());
        assert.equal(kept?.message, null);
        side.exec("ROLLBACK");
        side.close();
        // A retry refuses with the held row's 409 and never re-posts the
        // form for a merge TPDB already holds.
        await fails(
          409,
          "merge_already_submitted",
          { target: b, notes },
          at(`tpdb/movie/${a}`),
        );
        assert.equal(posts(fx).length, 1, "the retry posts nothing");
      },
    );

    await t.test(
      "an unknown submit locks the pair and both duplicate checks carry the unknown marker",
      async (t) => {
        const source = TPDB_MERGE_B;
        const target = mergePairId(38);
        // The poster-distance evidence downloads the candidate's artwork;
        // the same fixture redirect the duplicates suite uses.
        const realFetch = globalThis.fetch;
        t.mock.method(
          globalThis,
          "fetch",
          (input: RequestInfo | URL, init?: RequestInit) => {
            const url = input instanceof Request ? input.url : String(input);
            return realFetch(
              url === "https://cdn.theporndb.net/duplicate-poster.png"
                ? `${tpdbUrl}/duplicate-poster.png`
                : input,
              init,
            );
          },
        );
        artworkSources.set(
          "/duplicate-poster.png",
          await sharp({
            create: {
              width: 32,
              height: 48,
              channels: 3,
              background: "#506070",
            },
          })
            .png()
            .toBuffer(),
        );
        duplicateFixture = {
          source: duplicateMovieRow(source),
          candidates: [duplicateMovieRow(target)],
          failMetadata: false,
          hashReads: 0,
        };
        try {
          arm({ mode: "down", sourceId: source, targetId: target });
          await fails(
            502,
            "tpdb_merge_unknown",
            { target, notes },
            at(`tpdb/movie/${source}`),
          );
          // The merge fixture's target read would answer `/movies/<target>`
          // ahead of the duplicate fixture, so drop it after the submit;
          // the 409 resubmit below fires before any upstream call.
          mergeFixture = undefined;
          resetMetaCache();
          const page = (await (
            await call("GET", `/api/catalog/tpdb/movie/${source}/duplicates`, {
              cookie: owner,
            })
          ).json()) as DuplicateMoviesResponse;
          const match = page.matches.find((m) => m.reference.id === target);
          assert.ok(match, "the submitted pair stays listed");
          assert.equal(match.tpdbMerge?.sourceId, source.toLowerCase());
          assert.equal(match.tpdbMerge?.state, "unknown");
          assert.equal(match.tpdbMerge?.message, null);
          assert.equal(typeof match.tpdbMerge?.submittedAt, "number");
          // The same row reaches the other record's page, flipped.
          duplicateFixture = {
            source: duplicateMovieRow(target),
            candidates: [duplicateMovieRow(source)],
            failMetadata: false,
            hashReads: 0,
          };
          resetMetaCache();
          const flipped = (await (
            await call("GET", `/api/catalog/tpdb/movie/${target}/duplicates`, {
              cookie: owner,
            })
          ).json()) as DuplicateMoviesResponse;
          const mirror = flipped.matches.find((m) => m.reference.id === source);
          assert.ok(mirror, "the pair stays listed from the target page");
          assert.equal(mirror.tpdbMerge?.sourceId, source.toLowerCase());
          assert.equal(mirror.tpdbMerge?.state, "unknown");
          assert.equal(mirror.tpdbMerge?.message, null);
          assert.equal(typeof mirror.tpdbMerge?.submittedAt, "number");
          await fails(
            409,
            "merge_already_submitted",
            { target, notes },
            at(`tpdb/movie/${source}`),
          );
        } finally {
          // The poster download above hit the tpdb fixture's image branch
          // and left its auth probe set; the artwork test below pins
          // "unset".
          tpdbFx.imageAuth = "unset";
          duplicateFixture = undefined;
          resetMetaCache();
        }
      },
    );
  } finally {
    if (previousSite === undefined) delete process.env.TPDB_SITE_URL;
    else process.env.TPDB_SITE_URL = previousSite;
    mergeFixture = undefined;
    resetMetaCache();
  }
});

test("a session revoked between admission and the handler gets 403 and posts nothing", async () => {
  await boot();
  const owner = await loginAs("owner");
  const previousSite = process.env.TPDB_SITE_URL;
  process.env.TPDB_SITE_URL = tpdbUrl;
  resetMetaCache();
  mergeFixture = {
    mode: "ok",
    sourceId: DUPLICATE_SOURCE,
    targetId: DUPLICATE_CANDIDATE,
    targetStatus: 200,
    targetRow: { ...tpdbMovieRow(DUPLICATE_CANDIDATE), _id: 5388830 },
    sessionStatus: 200,
    sessionCookies: [
      "XSRF-TOKEN=abc%3D%3D; path=/",
      "theporndb_session=sess1; path=/; httponly",
    ],
    requests: [],
    holdPath: null,
    holdArrived: null,
    holdRelease: null,
  };
  // Admission reads the live Jellyfin user after its session snapshot;
  // parking that read parks the request between admission and the handler,
  // where the revocation lands — the same mid-flight pattern as the
  // VELV-244 held integration probe.
  resetSessionCache();
  const arrived = Promise.withResolvers<void>();
  fx.holdPath = "/Users/Me";
  fx.holdArrived = arrived.resolve;
  let pending: Promise<Response> | undefined;
  try {
    pending = call(
      "POST",
      `/api/catalog/tpdb/movie/${DUPLICATE_SOURCE}/duplicates/merge`,
      {
        cookie: owner,
        body: {
          target: DUPLICATE_CANDIDATE,
          notes: `Duplicate of https://theporndb.net/movies/${DUPLICATE_CANDIDATE}`,
        },
      },
    );
    await arrived.promise;
    assert.ok(fx.holdRelease, "admission parks in the fixture /Users/Me");
    const raw = /velvarr_session=([^;]+)/.exec(owner)?.[1];
    assert.ok(raw, "the owner cookie carries the raw session token");
    // The same storage call logout makes, on the raw cookie token.
    revokeSession(raw);
    fx.holdRelease?.();
    const res = await pending;
    pending = undefined;
    assert.equal(res.status, 403);
    assert.equal((await errorShape(res)).code, "forbidden");
    assert.deepEqual(
      mergeFixture?.requests,
      [],
      "the TPDB stub received no request",
    );
  } finally {
    fx.holdRelease?.();
    // A regression would have submitted and stored a row for this pair;
    // drop it so later pins keep their exact merge state.
    const db = new DatabaseSync(join(apiDataDir, "velvarr.sqlite"));
    db.prepare(
      "DELETE FROM tpdb_merge_submissions WHERE source_id = ? OR target_id = ?",
    ).run(DUPLICATE_SOURCE, DUPLICATE_SOURCE);
    db.close();
    if (pending) await pending.catch(() => {});
    fx.holdPath = null;
    fx.holdArrived = null;
    fx.holdRelease = null;
    if (previousSite === undefined) delete process.env.TPDB_SITE_URL;
    else process.env.TPDB_SITE_URL = previousSite;
    mergeFixture = undefined;
    resetMetaCache();
  }
});

test("a session revoked during TPDB's reads gets 403 before the form POST", async () => {
  await boot();
  const owner = await loginAs("owner");
  const previousSite = process.env.TPDB_SITE_URL;
  process.env.TPDB_SITE_URL = tpdbUrl;
  resetMetaCache();
  mergeFixture = {
    mode: "ok",
    sourceId: DUPLICATE_SOURCE,
    targetId: DUPLICATE_CANDIDATE,
    targetStatus: 200,
    targetRow: { ...tpdbMovieRow(DUPLICATE_CANDIDATE), _id: 5388830 },
    sessionStatus: 200,
    sessionCookies: [
      "XSRF-TOKEN=abc%3D%3D; path=/",
      "theporndb_session=sess1; path=/; httponly",
    ],
    requests: [],
    holdPath: null,
    holdArrived: null,
    holdRelease: null,
  };
  // The submit parks in the form-page read, the last upstream read before
  // the irreversible POST; the revocation lands while it holds.
  const arrived = Promise.withResolvers<void>();
  mergeFixture.holdPath = `/movies/${DUPLICATE_SOURCE}/merge`;
  mergeFixture.holdArrived = arrived.resolve;
  let pending: Promise<Response> | undefined;
  try {
    pending = call(
      "POST",
      `/api/catalog/tpdb/movie/${DUPLICATE_SOURCE}/duplicates/merge`,
      {
        cookie: owner,
        body: {
          target: DUPLICATE_CANDIDATE,
          notes: `Duplicate of https://theporndb.net/movies/${DUPLICATE_CANDIDATE}`,
        },
      },
    );
    await arrived.promise;
    assert.ok(
      mergeFixture.holdRelease,
      "the submit parks in the fixture form read",
    );
    const raw = /velvarr_session=([^;]+)/.exec(owner)?.[1];
    assert.ok(raw, "the owner cookie carries the raw session token");
    // The same storage call logout makes, on the raw cookie token.
    revokeSession(raw);
    mergeFixture.holdRelease?.();
    const res = await pending;
    pending = undefined;
    assert.equal(res.status, 403);
    assert.equal((await errorShape(res)).code, "forbidden");
    // The two reads ran; the irreversible POST never left, and the pair
    // stays unsubmitted.
    assert.equal(
      mergeFixture?.requests.some((r) => r.method === "POST"),
      false,
      "the TPDB stub received no merge POST",
    );
    assert.equal(
      getTpdbMergeSubmission(DUPLICATE_SOURCE, DUPLICATE_CANDIDATE),
      null,
      "a stopped submit stores nothing",
    );
  } finally {
    mergeFixture?.holdRelease?.();
    // A regression would have submitted and stored a row for this pair;
    // drop it so later pins keep their exact merge state.
    const db = new DatabaseSync(join(apiDataDir, "velvarr.sqlite"));
    db.prepare(
      "DELETE FROM tpdb_merge_submissions WHERE source_id = ? OR target_id = ?",
    ).run(DUPLICATE_SOURCE, DUPLICATE_SOURCE);
    db.close();
    if (pending) await pending.catch(() => {});
    if (mergeFixture) {
      mergeFixture.holdPath = null;
      mergeFixture.holdArrived = null;
      mergeFixture.holdRelease = null;
    }
    if (previousSite === undefined) delete process.env.TPDB_SITE_URL;
    else process.env.TPDB_SITE_URL = previousSite;
    mergeFixture = undefined;
    resetMetaCache();
  }
});

test("related titles: admission, reference validation before upstream, rank vocabulary", async () => {
  assert.equal(
    (await call("GET", `/api/catalog/tpdb/movie/${TPDB_MOVIE}/related`)).status,
    401,
  );

  // Bad uuid, unknown rank: all refused with no upstream contact at all.
  const before = tpdbFx.calls;
  await errorShape(
    await call("GET", "/api/catalog/tpdb/movie/not-a-uuid/related", {
      cookie: member,
    }),
  );
  await errorShape(
    await call(
      "GET",
      `/api/catalog/tpdb/movie/${TPDB_MOVIE}/related?rank=bogus`,
      { cookie: member },
    ),
  );
  assert.equal(tpdbFx.calls, before, "validation precedes upstream contact");

  // Happy path: tags ranking answers without a TypeSafe key, the source
  // itself never appears in its own list, and per-source errors are honest
  // (none here).
  resetMetaCache();
  const ok = await call(
    "GET",
    `/api/catalog/tpdb/movie/${TPDB_MOVIE}/related`,
    { cookie: member },
  );
  assert.equal(ok.status, 200);
  const related = (await ok.json()) as RelatedBody;
  assert.equal(related.ranking, "tags");
  assert.equal(related.canRank, false);
  assert.deepEqual(related.errors, []);
  assert.ok(Array.isArray(related.items));
  for (const item of related.items) {
    assert.notEqual(refOf(item)?.id, TPDB_MOVIE);
  }

  // jev is a valid explicit choice; with no configured key the response
  // still answers and reports the ranking actually applied.
  const jev = await call(
    "GET",
    `/api/catalog/tpdb/movie/${TPDB_MOVIE}/related?rank=jev`,
    { cookie: member },
  );
  assert.equal(jev.status, 200);
  const jevBody = (await jev.json()) as RelatedBody;
  assert.equal(jevBody.canRank, false);
  assert.equal(jevBody.ranking, "tags");
});

test("performer related answers co-appearances, never the requestability refusal", async () => {
  resetMetaCache();
  const ok = await call(
    "GET",
    `/api/catalog/tpdb/performer/${TPDB_PERFORMER}/related`,
    { cookie: member },
  );
  assert.equal(ok.status, 200);
  const body = (await ok.json()) as {
    items: { title: string; reference: { provider: string; id: string } }[];
    errors: unknown[];
  };
  assert.deepEqual(body.errors, []);
  assert.equal(body.items.length, 1);
  const partner = body.items[0]!;
  assert.equal(partner.title, "Dee Vine");
  assert.equal(partner.reference.id, TPDB_PERFORMER4);
  // The performer herself never appears in her own rail.
  assert.notEqual(partner.reference.id, TPDB_PERFORMER);

  // A hidden tag on the partner's credit row removes the co-appearance
  // rather than rendering the hidden title's evidence.
  const saved = await call("PATCH", "/api/me/preferences", {
    cookie: member,
    body: {
      hiddenTags: [{ name: "Fixture Tag A", tpdb: TAG_A }],
    },
  });
  assert.equal(saved.status, 200);
  try {
    resetMetaCache();
    const filtered = await call(
      "GET",
      `/api/catalog/tpdb/performer/${TPDB_PERFORMER}/related`,
      { cookie: member },
    );
    assert.equal(filtered.status, 200);
    const filteredBody = (await filtered.json()) as typeof body;
    assert.deepEqual(filteredBody.items, []);
  } finally {
    const restore = await call("PATCH", "/api/me/preferences", {
      cookie: member,
      body: { hiddenTags: [] },
    });
    assert.equal(restore.status, 200);
  }
});

test("hidden tags filter discover, global search, and filmography — never entities or owned history", async () => {
  const saved = await call("PATCH", "/api/me/preferences", {
    cookie: member,
    body: { hiddenTags: [{ name: "Fixture Tag A", tpdb: TAG_A }] },
  });
  assert.equal(saved.status, 200);
  // Follow the performer whose whole fixture filmography carries the hidden
  // tag: the followed rail has nothing left to show, so it must disappear
  // rather than render blocked titles.
  const follow = await call("POST", "/api/follows", {
    cookie: member,
    body: {
      performer: {
        provider: "tpdb",
        kind: "performer",
        id: TPDB_PERFORMER,
      },
      name: "Fixture Performer",
    },
  });
  assert.equal(follow.status, 201);
  try {
    resetMetaCache();

    // Discover: the mixed rail drops the hidden title, and the genre facet
    // loses its tile — blocked artwork cannot reappear as facet art. The
    // sibling tiles and the trending rail still render. The followed rail
    // vanishes entirely: every title it could carry is hidden.
    const page = await call("GET", "/api/discover", { cookie: member });
    assert.equal(page.status, 200);
    const shelves = await shelvesOf(page, member);
    const byId = new Map(shelves.map((shelf) => [shelf.id, shelf]));
    for (const item of byId.get("new-releases")?.items ?? []) {
      assert.notEqual(refOf(item)?.id, TPDB_MOVIE);
    }
    const genreTiles = (byId.get("genres")?.items ?? []) as FacetTile[];
    for (const tile of genreTiles) {
      assert.notEqual(tile.id, TAG_A, "hidden tag cannot resurface as art");
    }
    assert.ok(genreTiles.some((tile) => tile.id === TAG_C));
    assert.ok((byId.get("trending")?.items?.length ?? 0) > 0);
    assert.equal(
      shelves.some((shelf) => shelf.id === "followed-titles"),
      false,
      "a fully hidden filmography renders no followed rail",
    );

    // Preference is a filter, not authorization: the hidden title's detail
    // stays accessible and owned request history keeps flowing.
    const detail = await call("GET", `/api/catalog/tpdb/movie/${TPDB_MOVIE}`, {
      cookie: member,
    });
    assert.equal(detail.status, 200);
    assert.ok((byId.get("velvarr-requests")?.items?.length ?? 0) > 0);

    // Global search: the movie category filters; entity categories stay raw.
    const search = await call("GET", "/api/search?q=Fixture", {
      cookie: member,
    });
    const body = await searchOf(search);
    const moviesCat = body.categories.find(
      (category) => category.id === "tpdb-movies",
    );
    for (const item of moviesCat?.items ?? []) {
      assert.notEqual(item.reference.id, TPDB_MOVIE);
    }
    const performersCat = body.categories.find(
      (category) => category.id === "tpdb-performers",
    );
    assert.ok(
      (performersCat?.items.length ?? 0) > 0,
      "performer search stays raw",
    );
    const studiosCat = body.categories.find(
      (category) => category.id === "tpdb-studios",
    );
    assert.ok((studiosCat?.items.length ?? 0) > 0, "studio search stays raw");

    // Performer filmography through the media catalog search: the hidden
    // title disappears for THIS account…
    const filmography = await call(
      "GET",
      `/api/catalog/search?provider=tpdb&kind=movie&performer=${TPDB_PERFORMER}`,
      { cookie: member },
    );
    assert.equal(filmography.status, 200);
    const film = (await filmography.json()) as { items: FacetTile[] };
    for (const item of film.items) {
      assert.notEqual(refOf(item)?.id, TPDB_MOVIE5);
    }

    // …and only for this account: the same filmography still carries the
    // title for an account without the hidden tag. Fresh metadata cache so
    // the sibling read cannot ride this account's filtered page.
    resetMetaCache();
    const otherFilmography = await call(
      "GET",
      `/api/catalog/search?provider=tpdb&kind=movie&performer=${TPDB_PERFORMER}`,
      { cookie: member2 },
    );
    assert.equal(otherFilmography.status, 200);
    const otherFilm = (await otherFilmography.json()) as {
      items: FacetTile[];
    };
    assert.ok(
      otherFilm.items.some((item) => refOf(item)?.id === TPDB_MOVIE5),
      "the hidden-tag filter is personal, never global",
    );
  } finally {
    clearDiscoverCache();
    const unfollowed = await call(
      "DELETE",
      `/api/follows/tpdb/${TPDB_PERFORMER}`,
      { cookie: member },
    );
    assert.equal(unfollowed.status, 204);
    const restored = await call("PATCH", "/api/me/preferences", {
      cookie: member,
      body: { hiddenTags: [] },
    });
    assert.equal(restored.status, 200);
  }
});

test("hidden tag families: a whole-word label hides longer-tagged titles on every personal surface", async () => {
  // Phase 1 reuses the shared snapshot rows: the saved label "Fixture Tag"
  // is a whole-word prefix of "Fixture Tag A" and "Fixture Tag C" but NOT
  // of "Fixture Stash Tag" ([fixture, tag] is not a contiguous word
  // sequence inside [fixture, stash, tag]) — so discover and global search
  // prove family hiding against data every other test already relies on.
  const saved = await call("PATCH", "/api/me/preferences", {
    cookie: member,
    body: { hiddenTags: [{ name: "Fixture Tag", tpdb: TAG_A }] },
  });
  assert.equal(saved.status, 200);
  try {
    resetMetaCache();
    clearDiscoverCache();

    // Discover: every TPDB movie leaves the mixed rail — under exact-only
    // matching the "Fixture Tag C" row would survive — and the StashDB
    // side still renders.
    const discover = await call("GET", "/api/discover", { cookie: member });
    assert.equal(discover.status, 200);
    const shelves = await shelvesOf(discover, member);
    const releaseRefs = (
      shelves.find((shelf) => shelf.id === "new-releases")?.items ?? []
    ).map(refOf);
    assert.ok(
      releaseRefs.every(
        (ref) => !(ref?.provider === "tpdb" && ref?.kind === "movie"),
      ),
      "a whole-word label hides the longer-tagged title on discover",
    );
    assert.ok(
      releaseRefs.some(
        (ref) => ref?.provider === "stashdb" && ref?.kind === "scene",
      ),
      "a tpdb-scoped hidden label never touches the stash side",
    );

    // Global search: the movie category loses the family rows, the scene
    // category keeps its non-contiguous label.
    const search = await call("GET", "/api/search?q=Fixture", {
      cookie: member,
    });
    const searchBody = await searchOf(search);
    const moviesCat = searchBody.categories.find(
      (category) => category.id === "tpdb-movies",
    );
    assert.ok(
      (moviesCat?.items ?? []).every(
        (item) => item.reference.id !== TPDB_MOVIE9,
      ),
      "a whole-word label hides the longer-tagged title in global search",
    );
    const scenesCat = searchBody.categories.find(
      (category) => category.id === "stashdb-scenes",
    );
    assert.ok(
      (scenesCat?.items ?? []).some(
        (item) => item.reference.id === STASH_SCENE,
      ),
      "a label that is not a contiguous word sequence never matches",
    );

    // …and only for this account: the family-hidden title renders again
    // for an account without the hidden tag.
    resetMetaCache();
    const otherDiscover = await call("GET", "/api/discover", {
      cookie: member2,
    });
    assert.equal(otherDiscover.status, 200);
    const otherRefs = (
      (await shelvesOf(otherDiscover, member2)).find(
        (shelf) => shelf.id === "new-releases",
      )?.items ?? []
    ).map(refOf);
    assert.ok(
      otherRefs.some((ref) => ref?.id === TPDB_MOVIE9),
      "family hiding is personal, never global",
    );
  } finally {
    const restored = await call("PATCH", "/api/me/preferences", {
      cookie: member,
      body: { hiddenTags: [] },
    });
    assert.equal(restored.status, 200);
  }

  // Phase 2 uses the dedicated family rows: exact parent "Anal", whole-word
  // child "Anal Creampie", and "Analingus" — a letter overlap with no word
  // boundary. Served only for q=Family and the family filmography route.
  const savedAnal = await call("PATCH", "/api/me/preferences", {
    cookie: member,
    body: { hiddenTags: [{ name: "Anal", tpdb: TAG_FAMILY_PARENT }] },
  });
  assert.equal(savedAnal.status, 200);
  try {
    resetMetaCache();

    // Browse: the child-tagged title leaves the page beside its parent, the
    // boundary-tagged title stays, the count still reports exactly one
    // saved hidden selection, and the stash side is untouched.
    const browse = await call("GET", "/api/browse?q=Family", {
      cookie: member,
    });
    assert.equal(browse.status, 200);
    const browsePage = (await browse.json()) as BrowsePageBody;
    assert.equal(browsePage.hiddenTagCount, 1);
    assert.deepEqual(browsePage.errors, []);
    const browseRefs = browsePage.items.map(refOf);
    assert.ok(
      browseRefs.every(
        (ref) =>
          ref?.id !== TPDB_MOVIE_FAMILY_EXACT &&
          ref?.id !== TPDB_MOVIE_FAMILY_CHILD,
      ),
      "a whole-word label hides the longer-tagged title on browse",
    );
    assert.ok(
      browseRefs.some(
        (ref) => ref?.provider === "tpdb" && ref?.id === TPDB_MOVIE_FAMILY_WIDE,
      ),
      "a letter overlap with no word boundary never matches",
    );
    assert.ok(
      browseRefs.some(
        (ref) => ref?.provider === "stashdb" && ref?.kind === "scene",
      ),
      "the stash side is untouched by a tpdb-scoped family label",
    );

    // Global search on the same q marker: same split.
    const familySearch = await call("GET", "/api/search?q=Family", {
      cookie: member,
    });
    const familySearchBody = await searchOf(familySearch);
    const familyMovies = familySearchBody.categories.find(
      (category) => category.id === "tpdb-movies",
    );
    assert.ok(
      (familyMovies?.items ?? []).every(
        (item) =>
          item.reference.id !== TPDB_MOVIE_FAMILY_EXACT &&
          item.reference.id !== TPDB_MOVIE_FAMILY_CHILD,
      ),
      "a whole-word label hides the longer-tagged title in global search",
    );
    assert.ok(
      (familyMovies?.items ?? []).some(
        (item) => item.reference.id === TPDB_MOVIE_FAMILY_WIDE,
      ),
      "the boundary-tagged title stays visible in global search",
    );

    // Filmography through the media catalog search: same family rule.
    const filmography = await call(
      "GET",
      `/api/catalog/search?provider=tpdb&kind=movie&performer=${TPDB_PERFORMER_FAMILY}`,
      { cookie: member },
    );
    assert.equal(filmography.status, 200);
    const film = (await filmography.json()) as { items: FacetTile[] };
    const filmRefs = film.items.map(refOf);
    assert.ok(
      filmRefs.every(
        (ref) =>
          ref?.id !== TPDB_MOVIE_FAMILY_EXACT &&
          ref?.id !== TPDB_MOVIE_FAMILY_CHILD,
      ),
      "a whole-word label hides the longer-tagged filmography row",
    );
    assert.ok(
      filmRefs.some((ref) => ref?.id === TPDB_MOVIE_FAMILY_WIDE),
      "the boundary-tagged filmography row stays visible",
    );

    // …and only for this account.
    resetMetaCache();
    const otherBrowse = await call("GET", "/api/browse?q=Family", {
      cookie: member2,
    });
    assert.equal(otherBrowse.status, 200);
    const otherPage = (await otherBrowse.json()) as BrowsePageBody;
    assert.equal(otherPage.hiddenTagCount, 0);
    const otherIds = otherPage.items.map((item) => refOf(item)?.id);
    for (const id of [
      TPDB_MOVIE_FAMILY_EXACT,
      TPDB_MOVIE_FAMILY_CHILD,
      TPDB_MOVIE_FAMILY_WIDE,
    ]) {
      assert.ok(otherIds.includes(id), `visible without the hidden tag: ${id}`);
    }
  } finally {
    const restored = await call("PATCH", "/api/me/preferences", {
      cookie: member,
      body: { hiddenTags: [] },
    });
    assert.equal(restored.status, 200);
  }

  // Phase 3: explicit URL filters against the same rows, no hidden list.
  resetMetaCache();

  // exclude=[parent] drops the child-tagged rows through the same family
  // rule, and is honest that the personal hidden list played no part.
  const exclude = encodeURIComponent(
    JSON.stringify([{ name: "Anal", tpdb: TAG_FAMILY_PARENT }]),
  );
  const excluded = await call(
    "GET",
    `/api/browse?q=Family&type=movie&exclude=${exclude}`,
    { cookie: member },
  );
  assert.equal(excluded.status, 200);
  const excludedPage = (await excluded.json()) as BrowsePageBody;
  assert.equal(excludedPage.hiddenTagCount, 0);
  const excludedRefs = excludedPage.items.map(refOf);
  assert.ok(
    excludedRefs.every(
      (ref) =>
        ref?.id !== TPDB_MOVIE_FAMILY_EXACT &&
        ref?.id !== TPDB_MOVIE_FAMILY_CHILD,
    ),
    "an explicit exclude drops the whole-word family rows",
  );
  assert.ok(
    excludedRefs.some((ref) => ref?.id === TPDB_MOVIE_FAMILY_WIDE),
    "an explicit exclude still never matches a letter overlap",
  );

  // include=[parent] stays exact: the filmography path applies includes
  // locally, so a widened predicate would invent child-only rows here.
  const include = encodeURIComponent(
    JSON.stringify([{ name: "Anal", tpdb: TAG_FAMILY_PARENT }]),
  );
  const included = await call(
    "GET",
    `/api/browse?performerTpdb=${TPDB_PERFORMER_FAMILY}&include=${include}`,
    { cookie: member },
  );
  assert.equal(included.status, 200);
  const includedPage = (await included.json()) as BrowsePageBody;
  assert.deepEqual(
    includedPage.items.map((item) => refOf(item)?.id),
    [TPDB_MOVIE_FAMILY_EXACT],
    "an include never invents rows tagged only with a family child",
  );
});

test("login spray cap: rotating strangers fill it, the admitted owner still signs in", async () => {
  // Rotate unknown names with wrong passwords; every credential rejection
  // charges the global spray bucket until the gate refuses pre-auth.
  for (let i = 0; ; i++) {
    const res = await call("POST", "/api/login", {
      body: { username: `spray-${i}`, password: "wrong" },
    });
    if (res.status === 429) break;
    // Wrong passwords leave as 502 upstream_auth: wire 401s are reserved for
    // dead sessions (route.ts), and this rejection is what charges the cap.
    assert.equal(res.status, 502);
    assert.ok(i < 400, "spray cap must trip within its window");
  }
  // With the cap full, unknown names are refused before upstream auth...
  const stranger = await call("POST", "/api/login", {
    body: { username: "never-admitted", password: "wrong" },
  });
  assert.equal(stranger.status, 429);
  // ...but the admitted owner still signs in: the spray cap no longer locks
  // the household out of new sign-ins.
  const ownerLogin = await call("POST", "/api/login", {
    body: { username: "owner", password: "pass-owner" },
  });
  assert.equal(ownerLogin.status, 200);
  assert.match(cookieOf(ownerLogin), /^velvarr_session=/);
  // A failed guess against the admitted name never gets a free pass.
  const guess = await call("POST", "/api/login", {
    body: { username: "owner", password: "pass-member" },
  });
  assert.notEqual(guess.status, 200);
});

// A plain-Error def folded into the real dispatch: pushed at module scope,
// before any test runs, so the lazy fold in registry.ts (the first
// routeTable() call, inside the shadow test) includes it. Session auth —
// the open-surface assertion at the top of this file pins the exact open
// list. At the file's end: the owner account exists only after setup ran.
catalogRoutes.push({
  method: "GET",
  segments: ["boom"],
  auth: "session",
  run: () => {
    throw new Error("boom");
  },
});

test("unexpected route errors log once with the path and answer the stock 500; malformed path escapes answer 400", async () => {
  const cookie = await loginAs("owner");
  const logged: unknown[][] = [];
  const realConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args);
  };
  try {
    const failing = await call("GET", "/api/boom", { cookie });
    assert.equal(failing.status, 500);
    assert.deepEqual(await failing.json(), {
      error: { code: "internal", message: "Internal server error." },
    });
    assert.equal(logged.length, 1);
    assert.match(String(logged[0]?.[0]), /^GET \/api\/boom/);
    assert.ok(logged[0]?.[1] instanceof Error);

    // A malformed percent-escape is the client's mistake: 400 invalid_path,
    // and never a logged fault. Direct api.GET: call()'s segments() helper
    // decodes eagerly and would throw before dispatch sees the path.
    const malformed = await api.GET(
      new Request(`${ORIGIN}/api/catalog/%E0%A4%A`, {
        headers: { origin: ORIGIN, cookie },
      }),
      { params: Promise.resolve({ path: ["catalog", "%E0%A4%A"] }) },
    );
    assert.equal(malformed.status, 400);
    assert.deepEqual(await malformed.json(), {
      error: { code: "invalid_path", message: "Invalid request path." },
    });
    assert.equal(logged.length, 1);
  } finally {
    console.error = realConsoleError;
  }
});

test("oversized POST bodies are rejected without buffering them", async () => {
  // A non-browser client can POST application/json to open routes without a
  // session, so the 32KiB limit must fire on the stream, not after a full
  // read into memory.
  const CHUNK = 1024;
  const TOTAL = 256 * CHUNK; // 256 KiB available, 8x over the limit
  let produced = 0;
  let cancelled = false;
  const counting = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (produced >= TOTAL) {
        controller.close();
        return;
      }
      produced += CHUNK;
      controller.enqueue(new Uint8Array(CHUNK).fill(0x20));
    },
    cancel() {
      cancelled = true;
    },
  });
  const res = await api.POST(
    new Request(`${ORIGIN}/api/login`, {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      body: counting,
      duplex: "half",
    } as RequestInit),
    { params: Promise.resolve({ path: ["login"] }) },
  );
  assert.equal(res.status, 413);
  assert.equal((await errorShape(res)).code, "payload_too_large");
  // The producer was cut off near the limit, never drained.
  assert.ok(produced <= 32 * 1024 + 4 * CHUNK, `pulled ${produced} bytes`);
  assert.ok(cancelled, "stream was not cancelled");
});

test("a declared Content-Length over the limit is refused without reading", async () => {
  let produced = 0;
  const never = new ReadableStream<Uint8Array>({
    pull() {
      produced += 1;
      throw new Error("body must not be read");
    },
  });
  const res = await api.POST(
    new Request(`${ORIGIN}/api/login`, {
      method: "POST",
      headers: {
        origin: ORIGIN,
        "content-type": "application/json",
        "content-length": String(64 * 1024),
      },
      body: never,
      duplex: "half",
    } as RequestInit),
    { params: Promise.resolve({ path: ["login"] }) },
  );
  assert.equal(res.status, 413);
  assert.equal((await errorShape(res)).code, "payload_too_large");
  // The one pull below is the Request constructor's body inspection, not the
  // handler's: it errors the stream, so any handler read would reject into a
  // 500 — the 413 above proves the body was never read.
  assert.ok(produced <= 1, `handler read the body (${produced} pulls)`);
});
test("concurrent wrong-password logins for one name: at most ACCOUNT_LIMIT reach Jellyfin", async () => {
  // The account bucket must bound a burst, not just a sequence: a charge
  // that only lands after the upstream round-trip lets every parallel
  // guess pass the read-only gate before any of them is counted.
  resetLoginBuckets();
  fx.journalOn = true;
  fx.journal.length = 0;
  try {
    const responses = await Promise.all(
      Array.from({ length: 40 }, () =>
        call("POST", "/api/login", {
          body: { username: "owner", password: "pass-member" },
        }),
      ),
    );
    const reached = fx.journal.filter(
      (entry) =>
        entry.method === "POST" && entry.path === "/Users/AuthenticateByName",
    ).length;
    assert.ok(
      reached >= 1,
      "the burst must be real: at least one guess reaches Jellyfin",
    );
    assert.ok(
      reached <= 5,
      `at most ACCOUNT_LIMIT guesses may reach Jellyfin, saw ${reached}`,
    );
    assert.ok(
      responses.some((res) => res.status === 429),
      "the surplus guesses must be refused at the gate",
    );
    for (const res of responses) {
      assert.ok(
        res.status === 429 || res.status === 502,
        `unexpected status ${res.status}`,
      );
    }
  } finally {
    fx.journalOn = false;
  }
});

// VELV-137: the account bucket is keyed by the name, so anonymous wrong
// passwords used to block every correct sign-in for it (observed: 429).
// A device that signed in before carries a known-device cookie and pays
// its own bucket instead.
async function deviceCookieFor(name: string): Promise<string> {
  const res = await call("POST", "/api/login", {
    body: { username: name, password: `pass-${name}` },
  });
  assert.equal(res.status, 200);
  const device = res.headers
    .getSetCookie()
    .find((c) => c.startsWith("velvarr_device="));
  assert.ok(device, "a correct sign-in sets the known-device cookie");
  assert.match(device, /; Path=\/api\/login; HttpOnly; SameSite=Strict;/);
  return device.split(";")[0]!;
}

async function lockName(name: string): Promise<void> {
  for (let i = 0; i < 5; i++) {
    const guess = await call("POST", "/api/login", {
      headers: { "x-forwarded-for": "203.0.113.66" },
      body: { username: name, password: `wrong-${i}` },
    });
    assert.equal(guess.status, 502);
  }
}

test("wrong passwords from one client do not block a known device's correct sign-in", async () => {
  resetLoginBuckets();
  try {
    const device = await deviceCookieFor("owner");
    await lockName("owner");
    // A new device still shares the locked name bucket.
    const fresh = await call("POST", "/api/login", {
      headers: { "x-forwarded-for": "198.51.100.20" },
      body: { username: "owner", password: "pass-owner" },
    });
    await errorShape(fresh, 429);
    const known = await call("POST", "/api/login", {
      cookie: device,
      headers: { "x-forwarded-for": "198.51.100.20" },
      body: { username: "owner", password: "pass-owner" },
    });
    assert.equal(known.status, 200);
    // The cookie is bound to its name and to its signature.
    await lockName("member");
    const otherName = await call("POST", "/api/login", {
      cookie: device,
      body: { username: "member", password: "pass-member" },
    });
    await errorShape(otherName, 429);
    const tampered = await call("POST", "/api/login", {
      cookie: `${device.slice(0, -2)}${device.endsWith("AA") ? "BB" : "AA"}`,
      body: { username: "owner", password: "pass-owner" },
    });
    await errorShape(tampered, 429);
  } finally {
    resetLoginBuckets();
  }
});

test("a known device's own wrong passwords stay capped per window", async () => {
  resetLoginBuckets();
  try {
    const device = await deviceCookieFor("owner");
    for (let i = 0; i < 5; i++) {
      const guess = await call("POST", "/api/login", {
        cookie: device,
        body: { username: "owner", password: `wrong-${i}` },
      });
      assert.equal(guess.status, 502);
    }
    const sixth = await call("POST", "/api/login", {
      cookie: device,
      body: { username: "owner", password: "pass-owner" },
    });
    await errorShape(sixth, 429);
    // Its guesses did not touch the shared name bucket.
    const fresh = await call("POST", "/api/login", {
      body: { username: "owner", password: "pass-owner" },
    });
    assert.equal(fresh.status, 200);
  } finally {
    resetLoginBuckets();
  }
});

test("the known-device cookie stops counting after 30 days", async () => {
  resetLoginBuckets();
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    const device = await deviceCookieFor("owner");
    const login = () =>
      call("POST", "/api/login", {
        cookie: device,
        body: { username: "owner", password: "pass-owner" },
      });
    now += 30 * 24 * 60 * 60_000 - 60_000;
    await lockName("owner");
    assert.equal((await login()).status, 200);
    now += 120_000;
    await errorShape(await login(), 429);
  } finally {
    Date.now = realNow;
    resetLoginBuckets();
    // The +30d jump above makes the next issueSession's expiry sweep delete
    // every real-clock session row: they are expired per the app's absolute
    // timestamps. Re-establish the shared cookies the later suites read.
    member = await loginAs("member");
    member2 = await loginAs("member2");
    owner = await loginAs("owner");
  }
});

test("failed sign-in attempts leave an audit line with the reported client ip", async () => {
  // Seerr-parity detection: every credential rejection logs the attempted
  // name and the client address the hop in front reported — never the
  // password.
  resetLoginBuckets();
  const lines: string[] = [];
  const originalWarn = console.warn;
  console.warn = (line?: unknown) => {
    lines.push(String(line));
  };
  try {
    const res = await call("POST", "/api/login", {
      headers: { "x-forwarded-for": "203.0.113.7, 10.0.0.1" },
      body: { username: "member", password: "pass-guess-9" },
    });
    assert.equal(res.status, 502);
  } finally {
    console.warn = originalWarn;
  }
  const line = lines.find((entry) => entry.includes("failed sign-in attempt"));
  assert.ok(line, "a credential rejection must leave an audit line");
  // The ip moved to the account field's encoding: JSON.stringify keeps a
  // proxy-appended or client-forged value on one line and inside one field.
  assert.ok(
    line.includes(`ip=${JSON.stringify("203.0.113.7")}`),
    "first forwarded hop wins, JSON-encoded",
  );
  assert.ok(
    line.includes(`account=${JSON.stringify("member")}`),
    "the attempted name is logged injection-safe",
  );
  assert.ok(
    !line.includes("pass-guess-9"),
    "the password stays out of the log",
  );
});

test("audit line encodes a hostile X-Forwarded-For value", async () => {
  // CWE-117: appending proxies (nginx $proxy_add_x_forwarded_for) keep the
  // client's value first, so a raw ip field let
  // `X-Forwarded-For: 10.0.0.5 account="owner"` forge fields into the line.
  // The ip is JSON-encoded exactly like the account field.
  resetLoginBuckets();
  const lines: string[] = [];
  const originalWarn = console.warn;
  console.warn = (line?: unknown) => {
    lines.push(String(line));
  };
  const forwarded = '10.0.0.5 account="owner"';
  try {
    const res = await call("POST", "/api/login", {
      headers: { "x-forwarded-for": forwarded },
      body: { username: "member", password: "pass-guess-9" },
    });
    assert.equal(res.status, 502);
  } finally {
    console.warn = originalWarn;
  }
  const line = lines.find((entry) => entry.includes("failed sign-in attempt"));
  assert.ok(line, "a credential rejection must leave an audit line");
  assert.ok(
    line.includes(`ip=${JSON.stringify(forwarded)}`),
    "the forwarded value must be JSON-encoded on the line",
  );
  assert.ok(
    !line.includes("ip=10.0.0.5 account="),
    "a forwarded value must not add raw fields to the line",
  );
});

// --- per-account rate budget (charged in dispatch, admission.ts) ---

beforeEach(() => {
  resetRateBuckets();
});

test("rate budget: a same-account flood of provider reads trips 429 rate_limited", async (t) => {
  // Fake clock: the boundary is exact because no refill can land mid-flood.
  // The shelf read is a dispatch-lane route that reads the providers — the
  // audited lane. Card preloads (catalog detail, availability) moved to
  // their own lane and have their own test below.
  t.mock.timers.enable({ apis: ["Date"] });
  const path = "/api/discover/shelf?id=new-releases";
  for (let i = 0; i < RATE_BURST; i++) {
    const res = await call("GET", path, { cookie: member });
    assert.equal(res.status, 200, `burst request ${i + 1} must pass`);
  }
  const flooded = await call("GET", path, { cookie: member });
  const error = await errorShape(flooded, 429);
  assert.equal(error.code, "rate_limited");
  // The budget is per account: the member's drained bucket never blocks
  // another account's provider reads.
  const other = await call("GET", path, { cookie: owner });
  assert.equal(other.status, 200);
});

test("rate budget: the bucket refills with elapsed time, not only on restart", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const path = "/api/discover/shelf?id=new-releases";
  for (let i = 0; i <= RATE_BURST; i++) {
    await call("GET", path, { cookie: member2 });
  }
  // Half a refill window grants exactly RATE_REFILL_PER_MINUTE / 2 tokens;
  // the next request after them must find the bucket empty again.
  t.mock.timers.tick(30_000);
  for (let i = 0; i < RATE_REFILL_PER_MINUTE / 2; i++) {
    const res = await call("GET", path, { cookie: member2 });
    assert.equal(res.status, 200, `refilled request ${i + 1} must pass`);
  }
  const drained = await call("GET", path, { cookie: member2 });
  await errorShape(drained, 429);
});

test("rate budget: artwork never charges the bucket; local reads still do", async (t) => {
  // One discover page load fires a poster or avatar request per tile —
  // dozens of artwork bytes that never touch the shared provider APIs.
  // They must not spend the bucket, or a few F5s answer 429 rate_limited.
  // Every other session request still charges the one shared bucket: the
  // flood and refill tests above pin the audited boundary on provider
  // reads, this one pins it on local reads too.
  t.mock.timers.enable({ apis: ["Date"] });
  for (let i = 0; i <= RATE_BURST; i += 1) {
    const art = await call("GET", `/api/images/${ITEM_MOVIE}`, {
      cookie: member,
    });
    assert.equal(art.status, 200, `artwork request ${i + 1} must pass`);
  }
  const first = await call("GET", "/api/me", { cookie: member });
  assert.equal(first.status, 200);
  for (let i = 1; i < RATE_BURST; i += 1) {
    const res = await call("GET", "/api/me", { cookie: member });
    assert.equal(res.status, 200, `charged request ${i + 1} must pass`);
  }
  const floodedLocal = await call("GET", "/api/me", { cookie: member });
  const localError = await errorShape(floodedLocal, 429);
  assert.equal(localError.code, "rate_limited");
  // The bucket is per account and spans dispatch routes: the drained local
  // read refuses the discover stubs too, at the same boundary. Card
  // preloads and artwork live on their own lanes and stay usable (their
  // tests pin that direction).
  const across = await call("GET", "/api/discover", { cookie: member });
  await errorShape(across, 429);
});

// The merged walk reads its chunks serially, so one deep request used to
// walk ~start/60 upstream reads on the single dispatch token (VELV-243).
// Charging per chunk was tried first and rejected: the grid's endless scroll
// (library.tsx load(items.length, "more")) then paid a growing share of the
// walk again on every page and drained the bucket around page 28. The bound
// is a per-request walk cap instead: past it a page refuses before its
// first read, and normal scrolling keeps its one token per page.
function useDeepLibraries(): () => void {
  const movies = Array.from({ length: 5000 }, (_, i) => ({
    Id: `${"3".repeat(28)}${i.toString(16).padStart(4, "0")}`,
    Name: `Deep Movie ${String(i).padStart(5, "0")}`,
    libraryId: MOVIES_LIB,
  }));
  const shows = Array.from({ length: 5000 }, (_, i) => ({
    Id: `${"7".repeat(28)}${i.toString(16).padStart(4, "0")}`,
    Name: `Deep Show ${String(i).padStart(5, "0")}`,
    libraryId: SHOWS_LIB,
  }));
  const originalItems = fx.items;
  const originalGrants = fx.grants.get(OWNER_ID);
  fx.items = [...movies, ...shows];
  fx.grants.set(OWNER_ID, [MOVIES_LIB, SHOWS_LIB]);
  return () => {
    fx.items = originalItems;
    if (originalGrants === undefined) fx.grants.delete(OWNER_ID);
    else fx.grants.set(OWNER_ID, originalGrants);
  };
}

test("rate budget: a merged page past the walk cap refuses before its first refill", async (t) => {
  // Frozen clock: no refill can land mid-test, so the bucket stays exact.
  t.mock.timers.enable({ apis: ["Date"] });
  const restore = useDeepLibraries();
  try {
    const readsBefore = fx.sweepHits;
    const deep = await call("GET", "/api/library?start=9900&limit=24", {
      cookie: owner,
    });
    assert.equal(deep.status, 400);
    const refused = (await deep.json()) as { error: { code: string } };
    assert.equal(refused.error.code, "pagination_too_deep");
    // Fail fast: the refusal stops before the refill loop, so the walk
    // costs only the per-library first chunks (the validated amplification
    // of ~167 serial reads is gone) and the bucket only lost the one
    // dispatch token the request itself costs.
    assert.ok(
      fx.sweepHits - readsBefore <= 2,
      `expected at most the initial chunks, saw ${fx.sweepHits - readsBefore}`,
    );
    const after = await call("GET", "/api/library?start=0&limit=24", {
      cookie: owner,
    });
    assert.equal(after.status, 200);
  } finally {
    restore();
  }
});

test("rate budget: the walk cap boundary is exact; a scoped library keeps deep pages", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const restore = useDeepLibraries();
  try {
    const readsBefore = fx.sweepHits;
    // Last window inside the cap: ceil(7080/60) + 2 libraries = 120.
    const inside = await call("GET", "/api/library?start=7056&limit=24", {
      cookie: owner,
    });
    assert.equal(inside.status, 200);
    const insideBody = (await inside.json()) as {
      items: unknown[];
      total: number;
    };
    assert.equal(insideBody.total, 10000);
    assert.equal(insideBody.items.length, 24);
    const walked = fx.sweepHits - readsBefore;
    assert.ok(walked > 50, `expected the real walk, saw ${walked} reads`);
    assert.ok(walked <= 120, `expected <= 120 chunk reads, saw ${walked}`);
    // One row deeper the cap refuses before any refill: initial chunks
    // only, never the walk.
    const before = fx.sweepHits;
    const past = await call("GET", "/api/library?start=7057&limit=24", {
      cookie: owner,
    });
    assert.equal(past.status, 400);
    const pastBody = (await past.json()) as { error: { code: string } };
    assert.equal(pastBody.error.code, "pagination_too_deep");
    assert.ok(
      fx.sweepHits - before <= 2,
      `expected at most the initial chunks, saw ${fx.sweepHits - before}`,
    );
    // The scoped single-library path seeks straight into the library, so
    // depth stays unlimited there: the remedy the error names is real.
    const scoped = await call(
      "GET",
      `/api/library?libraryId=${SHOWS_LIB}&start=9000&limit=24`,
      { cookie: owner },
    );
    assert.equal(scoped.status, 200);
    const scopedBody = (await scoped.json()) as {
      items: unknown[];
      total: number;
    };
    assert.equal(scopedBody.total, 5000);
    assert.equal(scopedBody.items.length, 0);
  } finally {
    restore();
  }
});

test("rate budget: endless grid scroll pays one token a page, not one per chunk", async (t) => {
  // The grid's scroll pattern (library.tsx load(items.length, "more")):
  // sequential 24-row pages. Per-chunk charging made the accumulated cost
  // quadratic and 429'd a member around page 28; the walk cap keeps every
  // page at its one dispatch token.
  t.mock.timers.enable({ apis: ["Date"] });
  const restore = useDeepLibraries();
  try {
    const readsBefore = fx.sweepHits;
    for (let page = 0; page < 30; page++) {
      const res = await call(
        "GET",
        `/api/library?start=${page * 24}&limit=24`,
        { cookie: owner },
      );
      assert.equal(res.status, 200, `scroll page ${page + 1} must pass`);
    }
    // The scroll stays cheap in total: 30 pages read a few thousand rows in
    // 60-row chunks, never libraries' worth per page.
    const reads = fx.sweepHits - readsBefore;
    assert.ok(reads <= 240, `expected bounded scroll reads, saw ${reads}`);
    // The bucket survived the scroll: one more page still passes.
    const extra = await call("GET", "/api/library?start=720&limit=24", {
      cookie: owner,
    });
    assert.equal(extra.status, 200);
  } finally {
    restore();
  }
});

test("rate budget: the cap evicts the one refilled slot for a newcomer and deletes it", (t) => {
  // One slot idles a refill window into a full RATE_BURST (idle-0) while
  // the other 255 stay live at RATE_BURST - 1, so the newcomer's scan has
  // exactly one evictable candidate. The newcomer receives exactly a fresh
  // RATE_BURST, and the eviction must also DELETE the stolen slot:
  // idle-0's next charge must then be refused (no refilled slot is left to
  // evict) instead of riding the full bucket the scan failed to remove.
  t.mock.timers.enable({ apis: ["Date"] });
  const throwsRateLimited = (error: unknown) =>
    error instanceof AppError &&
    error.status === 429 &&
    error.code === "rate_limited" &&
    error.message === "Too many requests; slow down and try again shortly.";
  for (let i = 0; i < RATE_BUCKETS_CAP; i++) chargeRateBudget(`idle-${i}`);
  t.mock.timers.tick(1_000);
  for (let i = 1; i < RATE_BUCKETS_CAP; i++) chargeRateBudget(`idle-${i}`);
  chargeRateBudget("newcomer");
  for (let i = 1; i < RATE_BURST; i++) chargeRateBudget("newcomer");
  assert.throws(() => chargeRateBudget("idle-0"), throwsRateLimited);
});

test("rate budget: the drained-bucket refusal pins its exact message", (t) => {
  // Frozen clock: one account drains to exactly zero and the next charge
  // is refused with the same AppError copy the cap refusal carries.
  t.mock.timers.enable({ apis: ["Date"] });
  for (let i = 0; i < RATE_BURST; i++) chargeRateBudget("drained-copy");
  assert.throws(
    () => chargeRateBudget("drained-copy"),
    (error: unknown) =>
      error instanceof AppError &&
      error.status === 429 &&
      error.code === "rate_limited" &&
      error.message === "Too many requests; slow down and try again shortly.",
  );
});

test("rate budget: the FIFO cap evicts only refilled buckets, never a drained one", (t) => {
  // Frozen clock: no refill can land mid-flood, so every live bucket holds
  // exactly RATE_BURST - 1 and the drained one holds 0. The map is
  // module-global and the fixture store has three accounts, so the 256-id
  // flood calls chargeRateBudget directly with synthetic ids.
  t.mock.timers.enable({ apis: ["Date"] });
  const throwsRateLimited = (error: unknown) =>
    error instanceof AppError &&
    error.status === 429 &&
    error.code === "rate_limited";
  for (let i = 0; i < RATE_BURST; i++) chargeRateBudget("victim");
  assert.throws(() => chargeRateBudget("victim"), throwsRateLimited);
  // Fill the map to its cap: the victim's drained bucket plus 255 live ones.
  for (let i = 0; i < 255; i++) chargeRateBudget(`live-${i}`);
  // The 257th account finds no refilled bucket to evict and is refused
  // instead of stealing the victim's slot.
  assert.throws(() => chargeRateBudget("newcomer"), throwsRateLimited);
  // The victim's drained bucket survived the flood: it still refuses with
  // 429 instead of coming back as a fresh RATE_BURST.
  assert.throws(() => chargeRateBudget("victim"), throwsRateLimited);
});

test("rate budget: the cap refuses a new key while every slot holds a live preload bucket", (t) => {
  // Frozen clock: no refill can land, so each preload bucket holds exactly
  // PRELOAD_BURST - 100 — live on its own lane and far from evictable.
  // The v0.39.0 scan compared refilled tokens against the dispatch burst
  // instead of the candidate's own lane: it called a preload bucket at
  // 500/600 tokens "full" against RATE_BURST = 60, evicted it and handed
  // the newcomer a fresh PRELOAD_BURST — the dispatch-only fill of the
  // test above could not see that. This pins the cross-lane comparison.
  t.mock.timers.enable({ apis: ["Date"] });
  for (let i = 0; i < RATE_BUCKETS_CAP; i++) {
    for (let j = 0; j < 100; j++) {
      chargeRateBudget(`preload-${i}`, "preload");
    }
  }
  // Every slot is live on the preload lane, so the next allocation finds
  // nothing refilled to evict and is refused instead of stealing a slot.
  assert.throws(
    () => chargeRateBudget("newcomer"),
    (error: unknown) =>
      error instanceof AppError &&
      error.status === 429 &&
      error.code === "rate_limited",
  );
  // The refusal consumed nothing: preload-0 keeps its slot and budget, so
  // its 101st charge passes instead of coming back as a fresh burst.
  chargeRateBudget("preload-0", "preload");
});

test("rate budget: the cap hands an idled slot to a new key instead of refusing", (t) => {
  // Inverse of the two refusals above: a scan that never evicts would lock
  // every new account out once RATE_BUCKETS_CAP ids have been seen. Frozen
  // clock: 255 slots stay live at PRELOAD_BURST - 100 while preload-0
  // idles a full refill window and refills to PRELOAD_BURST — the scan's
  // only evictable slot.
  t.mock.timers.enable({ apis: ["Date"] });
  for (let i = 0; i < RATE_BUCKETS_CAP; i++) {
    for (let j = 0; j < 100; j++) {
      chargeRateBudget(`preload-${i}`, "preload");
    }
  }
  t.mock.timers.tick(60_000);
  // The newcomer takes the idled slot: no 429, and a working dispatch
  // budget came with it — exactly RATE_BURST charges, then the refusal.
  chargeRateBudget("newcomer");
  for (let i = 0; i < RATE_BURST - 1; i++) {
    chargeRateBudget("newcomer");
  }
  assert.throws(
    () => chargeRateBudget("newcomer"),
    (error: unknown) =>
      error instanceof AppError &&
      error.status === 429 &&
      error.code === "rate_limited",
  );
});

test("rate budget: the artwork lane is bounded on its own and never touches dispatch", (t) => {
  // Frozen clock: no refill can land, so every boundary is exact. The
  // artwork lane exists so a cold page's tile flood cannot drain (or be
  // starved by) the dispatch bucket that meters the provider APIs — and it
  // still bounds enumeration of the artwork proxy at its own burst.
  t.mock.timers.enable({ apis: ["Date"] });
  const throwsRateLimited = (error: unknown) =>
    error instanceof AppError &&
    error.status === 429 &&
    error.code === "rate_limited";
  for (let i = 0; i < ARTWORK_BURST; i++) {
    chargeRateBudget("surfer", "artwork");
  }
  assert.throws(() => chargeRateBudget("surfer", "artwork"), throwsRateLimited);
  // The drained artwork lane leaves the same account's dispatch budget full.
  chargeRateBudget("surfer");
  // And a drained dispatch bucket leaves the artwork lane untouched.
  for (let i = 0; i < RATE_BURST; i++) chargeRateBudget("drained");
  assert.throws(() => chargeRateBudget("drained"), throwsRateLimited);
  chargeRateBudget("drained", "artwork");
});

test("rate budget: the preload lane refills on its own clock and never touches dispatch", (t) => {
  // The preload lane carries every card's detail and availability call, so
  // its refill — not just its burst — is user-visible: after one big page
  // drains it, later pages keep working at the lane's own pace while
  // dispatch keeps its full audited budget.
  t.mock.timers.enable({ apis: ["Date"] });
  const throwsRateLimited = (error: unknown) =>
    error instanceof AppError &&
    error.status === 429 &&
    error.code === "rate_limited";
  for (let i = 0; i < PRELOAD_BURST; i++) {
    chargeRateBudget("surfer", "preload");
  }
  assert.throws(() => chargeRateBudget("surfer", "preload"), throwsRateLimited);
  // Dispatch never felt the flood.
  chargeRateBudget("surfer");
  // Half a refill window grants exactly PRELOAD_REFILL_PER_MINUTE / 2
  // preload tokens; the next request after them finds the lane empty again.
  t.mock.timers.tick(30_000);
  for (let i = 0; i < PRELOAD_REFILL_PER_MINUTE / 2; i++) {
    chargeRateBudget("surfer", "preload");
  }
  assert.throws(() => chargeRateBudget("surfer", "preload"), throwsRateLimited);
  // And a drained dispatch bucket leaves the preload lane untouched.
  for (let i = 0; i < RATE_BURST; i++) chargeRateBudget("drained");
  assert.throws(() => chargeRateBudget("drained"), throwsRateLimited);
  chargeRateBudget("drained", "preload");
});

test("rate budget: card preloads charge the preload lane, never dispatch", async (t) => {
  // Every RequestableCard fires /api/catalog/:p/:k/:id and
  // /api/availability/:p/:k/:id for its own reference after page load, so a
  // discover page sends hundreds of both. They must pass far past the
  // dispatch burst with the dispatch lane intact, and still answer 429 at
  // their own boundary so a member session cannot loop distinct ids
  // through either route for unbounded provider reads.
  t.mock.timers.enable({ apis: ["Date"] });
  const detailPath = `/api/catalog/tpdb/movie/${TPDB_MOVIE}`;
  const availPath = `/api/availability/tpdb/movie/${TPDB_MOVIE}`;
  for (let i = 0; i < RATE_BURST + 5; i++) {
    const detail = await call("GET", detailPath, { cookie: member });
    assert.equal(detail.status, 200, `detail ${i + 1} must pass`);
    const avail = await call("GET", availPath, { cookie: member });
    assert.equal(avail.status, 200, `availability ${i + 1} must pass`);
  }
  const apiDuring = await call("GET", "/api/me", { cookie: member });
  assert.equal(apiDuring.status, 200, "preloads must not drain dispatch");
  // i counts charges: the pairs phase spent (RATE_BURST + 5) * 2, and the
  // loop fills the lane to exactly PRELOAD_BURST before the probe.
  for (let i = (RATE_BURST + 5) * 2; i < PRELOAD_BURST; i++) {
    const detail = await call("GET", detailPath, { cookie: member });
    assert.equal(detail.status, 200, `detail ${i + 1} must pass`);
  }
  const drained = await call("GET", detailPath, { cookie: member });
  assert.equal((await errorShape(drained, 429)).code, "rate_limited");
  // A drained preload lane leaves the dispatch lane working.
  const apiAfter = await call("GET", "/api/me", { cookie: member });
  assert.equal(apiAfter.status, 200);
});

test("rate budget: performer and studio detail stay on the dispatch lane", async (t) => {
  // The catalog detail route also serves performer and studio detail, and
  // no card preloads those. One performer detail can fan out to a
  // counterpart search plus up to ten reads, so it must be bounded by the
  // audited dispatch budget (RATE_BURST, 30/min), not by the preload
  // lane's page-sized 600 burst / 120 per minute.
  t.mock.timers.enable({ apis: ["Date"] });
  // One studio call spends a dispatch token beside the performer flood:
  // both non-media kinds charge dispatch, so together they drain the
  // bucket to exactly RATE_BURST before the boundary probe.
  const studio = await call("GET", `/api/catalog/tpdb/studio/${TPDB_STUDIO}`, {
    cookie: member,
  });
  assert.equal(studio.status, 200, "studio detail 1 must pass");
  for (let i = 0; i < RATE_BURST - 1; i++) {
    const detail = await call(
      "GET",
      `/api/catalog/tpdb/performer/${TPDB_PERFORMER3}`,
      { cookie: member },
    );
    assert.equal(detail.status, 200, `performer detail ${i + 1} must pass`);
  }
  const drained = await call(
    "GET",
    `/api/catalog/tpdb/performer/${TPDB_PERFORMER3}`,
    { cookie: member },
  );
  assert.equal((await errorShape(drained, 429)).code, "rate_limited");
  // Dispatch is empty now, so RATE_BURST + 5 media details passing here
  // proves movie detail still charges the preload lane, not dispatch.
  for (let i = 0; i < RATE_BURST + 5; i++) {
    const detail = await call("GET", `/api/catalog/tpdb/movie/${TPDB_MOVIE}`, {
      cookie: member,
    });
    assert.equal(detail.status, 200, `movie detail ${i + 1} must pass`);
  }
});

test("rate budget: a cold discover and detail page load answers without 429", async (t) => {
  // The traffic a cold browser session sends, at page scale: the shell
  // stubs, the scrolled rails' shelf reads, then every tile's card
  // preloads (detail + availability) and artwork bytes — then a movie
  // detail with a rail of 32 related cards. Fixture references repeat
  // across tiles on purpose and stay movie-only: the lanes charge per
  // call, not per id, so repetition exercises the same arithmetic as 160
  // distinct tiles.
  t.mock.timers.enable({ apis: ["Date"] });
  const tiles = [
    `tpdb/movie/${TPDB_MOVIE}`,
    `tpdb/movie/${TPDB_MOVIE4}`,
    `tpdb/movie/${TPDB_MOVIE_YEAR}`,
  ];
  const status = async (path: string, label: string) => {
    const res = await call("GET", path, { cookie: member });
    assert.equal(res.status, 200, label);
  };
  await status("/api/discover", "shell stubs");
  for (const id of ["new-releases", "trending", "studios", "genres"]) {
    await status(`/api/discover/shelf?id=${id}`, `shelf ${id}`);
  }
  for (let i = 0; i < 128; i++) {
    const p = tiles[i % tiles.length]!;
    await status(`/api/catalog/${p}`, `tile ${i + 1} detail`);
    await status(`/api/availability/${p}`, `tile ${i + 1} availability`);
    await status(
      `/api/catalog/image?url=${encodeURIComponent(
        `${tpdbUrl}/page-art-${i % 6}.png`,
      )}`,
      `tile ${i + 1} artwork`,
    );
  }
  // Open one movie: its rail payload plus 32 related cards, each with the
  // same preload pair and artwork bytes.
  await status(
    `/api/catalog/tpdb/movie/${TPDB_MOVIE}/related?rank=jev`,
    "related rail payload",
  );
  for (let i = 0; i < 32; i++) {
    const p = tiles[i % tiles.length]!;
    await status(`/api/catalog/${p}`, `related card ${i + 1} detail`);
    await status(
      `/api/availability/${p}`,
      `related card ${i + 1} availability`,
    );
    await status(
      `/api/catalog/image?url=${encodeURIComponent(
        `${tpdbUrl}/page-art-${(i + 3) % 6}.png`,
      )}`,
      `related card ${i + 1} artwork`,
    );
  }
  // No lane tripped: dispatch, preloads and artwork all finished — the
  // page-load 429 storm the card reports stays gone.
  await status("/api/me", "dispatch survives the whole session");
});

// --- natural-language search: POST /api/browse/prose and its settings ---
//
// A loopback stand-in for the admin-configured OpenAI-compatible chat server
// (plain HTTP to 127.0.0.1 needs no VELVARR_ALLOW_HTTP). The tests share it
// in file order; every test arms the state it needs itself, and the last one
// restores the stored settings, the grant and the fixtures.

// The draft for the prose "summer": title words only, so the map needs no
// provider lookup and the final Browse check sees a plain search.
const PROSE_SUMMER_DRAFT = {
  type: null,
  titleWords: { value: "summer", source: "summer" },
  include: [],
  exclude: [],
  performers: { mode: "all", names: [] },
  studios: { names: [], withChildren: null },
  followedPerformers: null,
  year: null,
  date: null,
  sort: null,
  skipped: [],
};
const PROSE_KEY = "sk-test-key-123";
const PROSE_MODEL = "test-model";

type ProseChatHit = {
  method: string;
  path: string;
  headers: IncomingMessage["headers"];
  body: Record<string, unknown>;
};
type ProseChatFixture = {
  server: Server;
  url: string;
  reply:
    | "draft"
    | "refusal"
    | "bad_json"
    | "redirect"
    | "hold"
    | "echo_error"
    | "echo_draft"
    | "no_temperature";
  hits: ProseChatHit[];
  /** Resolved when a request arrives; armed by the test that waits. */
  arrived?: PromiseWithResolvers<void>;
  /** A "hold" reply answers only after the test resolves this. */
  release?: PromiseWithResolvers<void>;
};
type ProseAccount = {
  id: string;
  enabled: boolean;
  role: string;
  libraryIds: string[];
  autoApprove: boolean;
  proseSearch: boolean;
};
type ProseStoredFields = Pick<
  NonNullable<IntegrationConfig["providers"]>,
  "proseChatEnabled" | "proseChatUrl" | "proseChatModel" | "proseChatApiKey"
>;

async function startProseChat(): Promise<ProseChatFixture> {
  const state: Omit<ProseChatFixture, "server" | "url"> = {
    reply: "draft",
    hits: [],
  };
  const { server, url } = await listen(async (req, res) => {
    const body = await readBody(req);
    state.hits.push({
      method: req.method ?? "",
      path: req.url ?? "",
      headers: req.headers,
      body,
    });
    state.arrived?.resolve();
    if (state.reply === "redirect") {
      res.writeHead(302, { location: "/elsewhere" }).end();
      return;
    }
    // The echo modes stand for a server that writes the Authorization value
    // back: into its error text (whole, then cut short), or into the reply.
    const auth = req.headers.authorization ?? "";
    const key = auth.replace(/^Bearer /, "");
    if (state.reply === "echo_error") {
      json(res, 401, {
        error: {
          message: `Incorrect API key provided: ${auth}. It starts with ${key.slice(0, 9)}…`,
        },
      });
      return;
    }
    // A model that refuses `temperature` names it in a 400, like Anthropic.
    if (state.reply === "no_temperature" && "temperature" in body) {
      json(res, 400, {
        error: { message: "`temperature` is deprecated for this model." },
      });
      return;
    }
    // The model list route (the free connection check reads it too): the
    // configured model, ids with a duplicate, and one that no model name
    // may carry (a control character), unsorted.
    if ((req.url ?? "").endsWith("/models")) {
      json(res, 200, {
        data: [
          { id: "zeta-model" },
          { id: PROSE_MODEL },
          { id: "alpha-model" },
          { id: "zeta-model" },
          { id: "bad\u0001model" },
        ],
      });
      return;
    }
    if (state.reply === "hold") await state.release?.promise;
    const draft =
      state.reply === "echo_draft"
        ? {
            ...PROSE_SUMMER_DRAFT,
            titleWords: { value: key, source: "summer" },
          }
        : PROSE_SUMMER_DRAFT;
    const message =
      state.reply === "refusal"
        ? {
            role: "assistant",
            content: null,
            refusal: "I can't help with that.",
          }
        : {
            role: "assistant",
            content:
              state.reply === "bad_json" ? "not json" : JSON.stringify(draft),
            refusal: null,
          };
    json(res, 200, {
      id: "chatcmpl-fixture",
      object: "chat.completion",
      choices: [{ index: 0, message, finish_reason: "stop" }],
    });
  });
  return Object.assign(state, { server, url });
}

let proseChat: ProseChatFixture | undefined;
let proseChatOther: ProseChatFixture | undefined;
// What the block found before it changed anything: the stored chat fields
// and the nogrants account's grant. The last test puts both back.
let proseRestore: { stored: ProseStoredFields; grant: boolean } | undefined;

async function proseAccount(admin: string, id: string): Promise<ProseAccount> {
  const listed = await call("GET", "/api/admin/users", { cookie: admin });
  assert.equal(listed.status, 200, await listed.clone().text());
  const { accounts } = (await listed.json()) as { accounts: ProseAccount[] };
  const account = accounts.find((a) => a.id === id);
  assert.ok(account, `account ${id} is listed`);
  return account;
}

async function proseSetup(): Promise<{
  admin: string;
  chat: ProseChatFixture;
  other: ProseChatFixture;
}> {
  await boot();
  const admin = await loginAs("owner");
  if (!proseRestore) {
    const stored: NonNullable<IntegrationConfig["providers"]> =
      getConfig()?.providers ?? {};
    proseRestore = {
      stored: {
        proseChatEnabled: stored.proseChatEnabled,
        proseChatUrl: stored.proseChatUrl,
        proseChatModel: stored.proseChatModel,
        proseChatApiKey: stored.proseChatApiKey,
      },
      grant: (await proseAccount(admin, NOGRANT_ID)).proseSearch,
    };
  }
  proseChat ??= await startProseChat();
  proseChatOther ??= await startProseChat();
  proseChat.reply = "draft";
  proseChatOther.reply = "draft";
  return { admin, chat: proseChat, other: proseChatOther };
}

/** Turns the card On against `chat` with the test key; answers the shape. */
async function proseOn(
  admin: string,
  chat: ProseChatFixture,
): Promise<{ proseChat: Record<string, unknown> }> {
  const saved = await call("PATCH", "/api/admin/integrations", {
    cookie: admin,
    body: {
      proseChatEnabled: true,
      proseChatUrl: chat.url,
      proseChatModel: PROSE_MODEL,
      proseChatApiKey: PROSE_KEY,
    },
  });
  assert.equal(saved.status, 200, await saved.clone().text());
  return (await saved.json()) as { proseChat: Record<string, unknown> };
}

/** Sets the nogrants account's prose grant, keeping its other fields. A real
 * change revokes that account's sessions, so the shared cookie is renewed. */
async function setNograntsProseGrant(
  admin: string,
  proseSearch: boolean,
): Promise<ProseAccount> {
  const current = await proseAccount(admin, NOGRANT_ID);
  const res = await call("PATCH", `/api/admin/users/${NOGRANT_ID}`, {
    cookie: admin,
    body: {
      enabled: current.enabled,
      role: current.role,
      libraryIds: current.libraryIds,
      autoApprove: current.autoApprove,
      proseSearch,
    },
  });
  assert.equal(res.status, 200, await res.clone().text());
  const { account } = (await res.json()) as { account: ProseAccount };
  nogrants = await loginAs("nogrants");
  return account;
}

function proseSearchCall(
  cookie: string,
  text: string,
  type = "all",
): Promise<Response> {
  return call("POST", "/api/browse/prose", { cookie, body: { text, type } });
}

async function proseStatusOf(cookie: string): Promise<unknown> {
  const me = await call("GET", "/api/me", { cookie });
  assert.equal(me.status, 200, await me.clone().text());
  const body = (await me.json()) as { proseSearchStatus?: unknown };
  return body.proseSearchStatus;
}

async function proseSummerApplied(res: Response): Promise<void> {
  assert.equal(res.status, 200, await res.clone().text());
  const body = (await res.json()) as {
    params: Record<string, string | null> | null;
    notes: unknown[];
  };
  assert.equal(body.params?.q, "summer");
  assert.ok(Array.isArray(body.notes));
}

test("prose search: the browse route and the admin check answer 503 while the card is Off", async () => {
  const { admin, chat } = await proseSetup();
  const off = await call("PATCH", "/api/admin/integrations", {
    cookie: admin,
    body: { proseChatEnabled: false },
  });
  assert.equal(off.status, 200, await off.clone().text());
  const offShape = (await off.json()) as {
    proseChat: { configured: boolean };
  };
  assert.equal(offShape.proseChat.configured, false);
  const hits = chat.hits.length;
  assert.equal(await proseStatusOf(admin), "not_configured");

  const search = await proseSearchCall(admin, "summer");
  assert.equal(search.status, 503);
  assert.equal(
    (await errorShape(search, 503)).code,
    "prose_search_not_configured",
  );
  // The configuration answer comes before the grant check.
  const requester = await proseSearchCall(await loginAs("nogrants"), "summer");
  assert.equal(requester.status, 503);
  assert.equal(
    (await errorShape(requester, 503)).code,
    "prose_search_not_configured",
  );
  const check = await call("POST", "/api/admin/prose/check", {
    cookie: admin,
    body: {},
  });
  assert.equal(check.status, 503);
  assert.equal(
    (await errorShape(check, 503)).code,
    "prose_search_not_configured",
  );
  assert.equal(chat.hits.length, hits, "an Off card sends nothing");
});

test("prose search: an admin saves the chat settings and the key never leaves the server", async () => {
  const { admin, chat } = await proseSetup();
  const shape = await proseOn(admin, chat);
  assert.equal(shape.proseChat.enabled, true);
  assert.equal(shape.proseChat.configured, true);
  assert.equal(shape.proseChat.keyStored, true);
  assert.equal(shape.proseChat.model, PROSE_MODEL);
  assert.ok(String(shape.proseChat.url).startsWith(chat.url));
  assert.equal(JSON.stringify(shape).includes(PROSE_KEY), false);

  const read = await call("GET", "/api/admin/integrations", { cookie: admin });
  assert.equal(read.status, 200);
  const text = await read.text();
  assert.equal(text.includes(PROSE_KEY), false, "the key never goes out");
  const readShape = JSON.parse(text) as {
    proseChat: { configured: boolean; keyStored: boolean };
  };
  assert.equal(readShape.proseChat.configured, true);
  assert.equal(readShape.proseChat.keyStored, true);
});

test("prose search: GET /api/me reports ready for an admin and not_granted for a requester without the grant", async () => {
  const { admin, chat } = await proseSetup();
  await proseOn(admin, chat);
  await setNograntsProseGrant(admin, false);
  assert.equal(
    (await proseAccount(admin, OWNER_ID)).proseSearch,
    false,
    "the owner holds no explicit grant",
  );
  assert.equal(await proseStatusOf(admin), "ready");
  assert.equal(await proseStatusOf(nogrants), "not_granted");
});

test("prose search: 403 forbidden for a requester without the grant, 200 for the admin owner without one", async () => {
  const { admin, chat } = await proseSetup();
  await proseOn(admin, chat);
  await setNograntsProseGrant(admin, false);
  const hits = chat.hits.length;
  const denied = await proseSearchCall(nogrants, "summer");
  assert.equal(denied.status, 403);
  assert.equal((await errorShape(denied, 403)).code, "forbidden");
  // The grant check comes before input validation.
  const deniedEmpty = await proseSearchCall(nogrants, "");
  assert.equal(deniedEmpty.status, 403);
  assert.equal((await errorShape(deniedEmpty, 403)).code, "forbidden");
  assert.equal(chat.hits.length, hits, "a refused caller sends nothing");

  await proseSummerApplied(await proseSearchCall(admin, "summer"));
});

test("prose search: PATCH /api/admin/users/:id stores the grant and the requester can search", async () => {
  const { admin, chat } = await proseSetup();
  await proseOn(admin, chat);
  await setNograntsProseGrant(admin, false);
  const stale = nogrants;
  const account = await setNograntsProseGrant(admin, true);
  assert.equal(account.proseSearch, true);
  assert.equal(
    (await call("GET", "/api/me", { cookie: stale })).status,
    401,
    "a grant change revokes the account's sessions",
  );
  assert.equal(await proseStatusOf(nogrants), "ready");
  await proseSummerApplied(await proseSearchCall(nogrants, "summer"));
});

test("prose search: 400 invalid_query for empty, too short and over-long text or a bad tab", async () => {
  const { admin, chat } = await proseSetup();
  await proseOn(admin, chat);
  const hits = chat.hits.length;
  for (const [text, type] of [
    ["", "all"],
    ["  x  ", "all"],
    ["a".repeat(301), "all"],
    ["summer", "tv"],
  ] as const) {
    const res = await proseSearchCall(admin, text, type);
    assert.equal(res.status, 400, `${text.length} chars, type ${type}`);
    assert.equal((await errorShape(res)).code, "invalid_query");
  }
  assert.equal(chat.hits.length, hits, "a refused query sends nothing");
  // 300 characters is still a valid query.
  const longest = `summer ${"x".repeat(293)}`;
  assert.equal(longest.length, 300);
  await proseSummerApplied(await proseSearchCall(admin, longest, "scene"));
});

test("prose search: the chat request carries the prose and today's date, never account data", async () => {
  const { admin, chat } = await proseSetup();
  await proseOn(admin, chat);
  await setNograntsProseGrant(admin, true);
  const prefs = await call("GET", "/api/me/preferences", { cookie: nogrants });
  assert.equal(prefs.status, 200);
  const { hiddenTags: hiddenBefore } = (await prefs.json()) as {
    hiddenTags: unknown[];
  };
  const hidden = await call("PATCH", "/api/me/preferences", {
    cookie: nogrants,
    body: { hiddenTags: [{ name: "Fixture Tag A", tpdb: TAG_A }] },
  });
  assert.equal(hidden.status, 200, await hidden.clone().text());
  try {
    const hits = chat.hits.length;
    await proseSummerApplied(await proseSearchCall(nogrants, "summer"));
    assert.equal(chat.hits.length, hits + 1, "one attempt, no retry");
    const hit = chat.hits.at(-1) as ProseChatHit;
    assert.equal(hit.method, "POST");
    assert.equal(hit.path, "/chat/completions");
    const body = hit.body as {
      model?: unknown;
      messages?: { role: string; content: string }[];
      response_format?: { type?: unknown };
    };
    assert.equal(body.model, PROSE_MODEL);
    assert.equal(body.response_format?.type, "json_schema");
    assert.equal(body.messages?.length, 2);
    const [system, user] = body.messages ?? [];
    const now = new Date();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    assert.equal(system?.role, "system");
    assert.ok(system?.content.includes(today), "the system message has today");
    assert.deepEqual(user, { role: "user", content: "summer" });
    const wire = JSON.stringify(hit.body);
    for (const secret of ["nogrants", NOGRANT_ID, "Fixture Tag A"]) {
      assert.equal(wire.includes(secret), false, `${secret} stays local`);
    }
  } finally {
    const restored = await call("PATCH", "/api/me/preferences", {
      cookie: nogrants,
      body: { hiddenTags: hiddenBefore },
    });
    assert.equal(restored.status, 200);
  }
});

test("prose search: a stored key goes out as a Bearer header and stops after clearing", async () => {
  const { admin, chat } = await proseSetup();
  await proseOn(admin, chat);
  await proseSummerApplied(await proseSearchCall(admin, "summer"));
  assert.equal(chat.hits.at(-1)?.headers.authorization, `Bearer ${PROSE_KEY}`);

  const cleared = await call("PATCH", "/api/admin/integrations", {
    cookie: admin,
    body: { proseChatApiKey: "" },
  });
  assert.equal(cleared.status, 200, await cleared.clone().text());
  const shape = (await cleared.json()) as {
    proseChat: { configured: boolean; keyStored: boolean };
  };
  assert.equal(shape.proseChat.keyStored, false);
  assert.equal(shape.proseChat.configured, true, "the key is optional");
  const hits = chat.hits.length;
  await proseSummerApplied(await proseSearchCall(admin, "summer"));
  assert.equal(chat.hits.length, hits + 1);
  assert.equal(chat.hits.at(-1)?.headers.authorization, undefined);
});

test("prose search: 429 prose_search_busy while the same account has a search running", async () => {
  const { admin, chat } = await proseSetup();
  await proseOn(admin, chat);
  await setNograntsProseGrant(admin, true);
  chat.reply = "hold";
  chat.arrived = Promise.withResolvers<void>();
  chat.release = Promise.withResolvers<void>();
  try {
    const first = proseSearchCall(nogrants, "summer");
    await chat.arrived.promise;
    const hits = chat.hits.length;
    const second = await proseSearchCall(nogrants, "summer");
    assert.equal(second.status, 429);
    assert.equal((await errorShape(second, 429)).code, "prose_search_busy");
    assert.equal(chat.hits.length, hits, "the busy answer sends nothing");
    chat.release.resolve();
    await proseSummerApplied(await first);
  } finally {
    chat.release?.resolve();
    chat.reply = "draft";
    chat.arrived = undefined;
    chat.release = undefined;
  }
  // The finished search frees the account's slot.
  await proseSummerApplied(await proseSearchCall(nogrants, "summer"));
});

test("prose search: chat server failures answer 502 with named codes", async () => {
  const { admin, chat } = await proseSetup();
  await proseOn(admin, chat);
  const cases = [
    ["redirect", "prose_search_failed"],
    ["refusal", "prose_search_refused"],
    ["bad_json", "prose_search_bad_reply"],
  ] as const;
  try {
    for (const [reply, code] of cases) {
      chat.reply = reply;
      const res = await proseSearchCall(admin, "summer");
      assert.equal(res.status, 502, reply);
      const error = await errorShape(res, 502);
      assert.equal(error.code, code, reply);
      assert.equal(error.message.includes(PROSE_KEY), false);
      assert.equal(error.message.includes("summer"), false);
    }
  } finally {
    chat.reply = "draft";
  }
});

test("prose search: a URL move to another origin without the key is refused and the new host sees nothing", async () => {
  const { admin, chat, other } = await proseSetup();
  await proseOn(admin, chat);
  const otherHits = other.hits.length;
  const moved = await call("PATCH", "/api/admin/integrations", {
    cookie: admin,
    body: { proseChatUrl: other.url },
  });
  assert.equal(moved.status, 400);
  assert.equal((await errorShape(moved)).code, "invalid_field");

  const read = await call("GET", "/api/admin/integrations", { cookie: admin });
  const shape = (await read.json()) as {
    proseChat: { url: string; keyStored: boolean };
  };
  assert.ok(shape.proseChat.url.startsWith(chat.url), "nothing was saved");
  assert.equal(shape.proseChat.keyStored, true);
  const check = await call("POST", "/api/admin/prose/check", {
    cookie: admin,
    body: {},
  });
  assert.equal(check.status, 200, await check.clone().text());
  await proseSummerApplied(await proseSearchCall(admin, "summer"));
  assert.equal(other.hits.length, otherHits, "the stored key never moved");
});

// Contract move: the connection check used to send a real chat request with
// a sample sentence, which a hosted server bills. It now reads the free
// model list: connected means the key is accepted and the model is listed.
test("prose search: the admin connection check is free: it reads the model list and sends no chat request", async () => {
  const { admin, chat } = await proseSetup();
  await proseOn(admin, chat);
  await setNograntsProseGrant(admin, true);
  const denied = await call("POST", "/api/admin/prose/check", {
    cookie: nogrants,
    body: {},
  });
  assert.equal(denied.status, 403);

  const hits = chat.hits.length;
  const check = await call("POST", "/api/admin/prose/check", {
    cookie: admin,
    body: {},
  });
  assert.equal(check.status, 200, await check.clone().text());
  assert.deepEqual(await check.json(), { connected: true });
  const sent = chat.hits.slice(hits);
  assert.deepEqual(
    sent.map((h) => `${h.method} ${h.path.replace(/^.*(\/[a-z]+)$/, "$1")}`),
    ["GET /models"],
  );
  assert.equal(sent[0]?.headers.authorization, `Bearer ${PROSE_KEY}`);
});

test("prose search: a model the server does not list fails the check", async () => {
  const { admin, chat } = await proseSetup();
  await proseOn(admin, chat);
  const check = await call("POST", "/api/admin/prose/test", {
    cookie: admin,
    body: { url: chat.url, model: "missing-model" },
  });
  assert.equal(check.status, 200, await check.clone().text());
  assert.deepEqual(await check.json(), {
    connected: false,
    error: 'The server does not list the model "missing-model".',
  });
});

test("prose search: a model that refuses temperature gets the same request once more without it", async () => {
  const { admin, chat } = await proseSetup();
  await proseOn(admin, chat);
  chat.reply = "no_temperature";
  try {
    const hits = chat.hits.length;
    await proseSummerApplied(await proseSearchCall(admin, "summer"));
    const sent = chat.hits.slice(hits).map((h) => "temperature" in h.body);
    assert.deepEqual(sent, [true, false]);
  } finally {
    chat.reply = "draft";
  }
});

test("prose search: the editor test uses the typed values, stores nothing, and keeps the stored key on its own origin", async () => {
  const { admin, chat, other } = await proseSetup();
  await proseOn(admin, chat);
  const before = getConfig()?.providers;

  // Typed values on another host, no key typed: that host gets no key.
  const otherHits = other.hits.length;
  const moved = await call("POST", "/api/admin/prose/test", {
    cookie: admin,
    body: { url: other.url, model: PROSE_MODEL },
  });
  assert.equal(moved.status, 200, await moved.clone().text());
  assert.deepEqual(await moved.json(), { connected: true });
  assert.equal(other.hits.length, otherHits + 1);
  assert.equal(other.hits.at(-1)?.headers.authorization, undefined);
  assert.ok(other.hits.at(-1)?.path.endsWith("/models"));

  // The stored host, no key typed: the stored key is reused there.
  const same = await call("POST", "/api/admin/prose/test", {
    cookie: admin,
    body: { url: chat.url, model: PROSE_MODEL },
  });
  assert.equal(same.status, 200, await same.clone().text());
  assert.equal(chat.hits.at(-1)?.headers.authorization, `Bearer ${PROSE_KEY}`);

  // A typed key wins.
  await call("POST", "/api/admin/prose/test", {
    cookie: admin,
    body: { url: other.url, model: PROSE_MODEL, apiKey: "sk-typed" },
  });
  assert.equal(other.hits.at(-1)?.headers.authorization, "Bearer sk-typed");

  // Nothing of the draft was stored.
  assert.deepEqual(getConfig()?.providers, before);
});

test("prose search: the editor test and model list refuse bad input and non-admins", async () => {
  const { admin, chat } = await proseSetup();
  const cases: [string, Record<string, unknown>, string][] = [
    ["/api/admin/prose/test", { url: "not a url", model: "m" }, "invalid_url"],
    ["/api/admin/prose/test", { url: chat.url, model: "" }, "invalid_field"],
    [
      "/api/admin/prose/test",
      { url: chat.url, model: "m", apiKey: "has space" },
      "invalid_field",
    ],
    ["/api/admin/prose/models", { url: "not a url" }, "invalid_url"],
  ];
  for (const [path, body, code] of cases) {
    const res = await call("POST", path, { cookie: admin, body });
    assert.equal(res.status, 400, `${path} ${JSON.stringify(body)}`);
    assert.equal((await errorShape(res)).code, code);
  }
  for (const path of ["/api/admin/prose/test", "/api/admin/prose/models"]) {
    const denied = await call("POST", path, {
      cookie: nogrants,
      body: { url: chat.url, model: "m" },
    });
    assert.equal(denied.status, 403);
  }
});

test("prose search: the model list is the server's ids, valid names only, deduplicated and sorted", async () => {
  const { admin, chat } = await proseSetup();
  const listed = await call("POST", "/api/admin/prose/models", {
    cookie: admin,
    body: { url: chat.url, apiKey: "sk-typed" },
  });
  assert.equal(listed.status, 200, await listed.clone().text());
  assert.deepEqual(await listed.json(), {
    models: ["alpha-model", PROSE_MODEL, "zeta-model"],
  });
  const hit = chat.hits.at(-1);
  assert.equal(hit?.method, "GET");
  assert.ok(hit?.path.endsWith("/models"));
  assert.equal(hit?.headers.authorization, "Bearer sk-typed");

  // A rejected key is an empty list with the server's words, key redacted.
  chat.reply = "echo_error";
  try {
    const refused = await call("POST", "/api/admin/prose/models", {
      cookie: admin,
      body: { url: chat.url, apiKey: "sk-typed" },
    });
    assert.equal(refused.status, 200, await refused.clone().text());
    const wire = await refused.text();
    const shape = JSON.parse(wire) as { models: string[]; error: string };
    assert.deepEqual(shape.models, []);
    assert.match(shape.error, /^The server answered HTTP 401/);
    assert.equal(wire.includes("sk-typed"), false);
  } finally {
    chat.reply = "draft";
  }
});

test("prose search: the connection check hides the stored key when the chat server repeats it", async () => {
  const { admin, chat } = await proseSetup();
  await proseOn(admin, chat);
  chat.reply = "echo_error";
  try {
    const check = await call("POST", "/api/admin/prose/check", {
      cookie: admin,
      body: {},
    });
    assert.equal(check.status, 200, await check.clone().text());
    const wire = await check.text();
    // The server's own words stay; the whole key and its cut copy do not.
    assert.deepEqual(JSON.parse(wire), {
      connected: false,
      error:
        "The server answered HTTP 401: Incorrect API key provided: Bearer [redacted]. It starts with [redacted]…",
    });
    assert.equal(wire.includes(PROSE_KEY.slice(0, 8)), false);
  } finally {
    chat.reply = "draft";
  }
});

test("prose search: a reply that repeats the stored key fails, and nothing from it reaches the member", async () => {
  const { admin, chat } = await proseSetup();
  await proseOn(admin, chat);
  chat.reply = "echo_draft";
  try {
    const res = await proseSearchCall(admin, "summer");
    assert.equal(res.status, 502, await res.clone().text());
    assert.equal((await res.clone().text()).includes(PROSE_KEY), false);
    const error = await errorShape(res, 502);
    assert.equal(error.code, "prose_search_bad_reply");
    // The connection check sends no chat request any more (the free model
    // list), so only member searches meet this reply rule.
    // Text the member typed is theirs: the reply repeats it, nothing more.
    const typed = await proseSearchCall(admin, `summer ${PROSE_KEY}`);
    assert.equal(typed.status, 200, await typed.clone().text());
    const body = (await typed.json()) as {
      params: Record<string, string | null> | null;
    };
    assert.equal(body.params?.q, PROSE_KEY);
  } finally {
    chat.reply = "draft";
  }
});

test("prose search: the block restores the chat settings, the grant and the fixtures", async () => {
  const restore = proseRestore;
  try {
    if (!restore) return;
    const admin = await loginAs("owner");
    const off = await call("PATCH", "/api/admin/integrations", {
      cookie: admin,
      body: { proseChatEnabled: false, proseChatApiKey: "" },
    });
    assert.equal(off.status, 200, await off.clone().text());
    // An Off card keeps its URL and model through the API by design, so
    // the stored fields go back to what the block found directly.
    const current = getConfig();
    assert.ok(current);
    const providers: NonNullable<IntegrationConfig["providers"]> = {
      ...current.providers,
    };
    delete providers.proseChatEnabled;
    delete providers.proseChatUrl;
    delete providers.proseChatModel;
    delete providers.proseChatApiKey;
    for (const [field, value] of Object.entries(restore.stored)) {
      if (value !== undefined) Object.assign(providers, { [field]: value });
    }
    saveConfig({
      ...current,
      providers: Object.keys(providers).length > 0 ? providers : undefined,
    });
    const stored = getConfig()?.providers;
    assert.equal(stored?.proseChatEnabled, restore.stored.proseChatEnabled);
    assert.equal(stored?.proseChatUrl, restore.stored.proseChatUrl);
    assert.equal(stored?.proseChatModel, restore.stored.proseChatModel);
    assert.equal(stored?.proseChatApiKey, restore.stored.proseChatApiKey);
    const account = await setNograntsProseGrant(admin, restore.grant);
    assert.equal(account.proseSearch, restore.grant);
  } finally {
    for (const fixture of [proseChat, proseChatOther]) {
      fixture?.release?.resolve();
      fixture?.server.closeAllConnections?.();
      fixture?.server.close();
    }
    proseChat = undefined;
    proseChatOther = undefined;
    proseRestore = undefined;
  }
});

// VELV-300: the Requested/Received browse filters read Velvarr's own records
// on the exact provider reference. Three injected movies with ids no other
// test touches keep the state this test's alone.
test("browse Requested/Received filters follow the account's requests and imported acquisitions", async () => {
  await boot();
  const owner = await loginAs("owner");
  const member2 = await loginAs("member2");
  const velvId = (n: number) =>
    `3e3f4041-0000-0000-0000-${String(n).padStart(12, "0")}`;
  const REQUESTED = velvId(301);
  const IMPORTED = velvId(302);
  const PLAIN = velvId(303);
  extraTpdbMovies = [REQUESTED, IMPORTED, PLAIN].map((id) => ({
    ...tpdbMovieRow(id),
    // No tags: an earlier test's hidden list can never hide these rows.
    tags: [],
  }));
  resetMetaCache();
  try {
    // member2's own request (pending, or approved by a standing grant —
    // either counts as requested).
    const filed = await call("POST", "/api/requests", {
      cookie: member2,
      body: { media: { provider: "tpdb", kind: "movie", id: REQUESTED } },
    });
    assert.equal(filed.status, 201);
    // Another account's request, approved by role, imported by Whisparr:
    // the shared acquisition makes it requested AND received for member2.
    const ownerFiled = await call("POST", "/api/requests", {
      cookie: owner,
      body: { media: { provider: "tpdb", kind: "movie", id: IMPORTED } },
    });
    assert.equal(ownerFiled.status, 201);
    const acq = getAcquisitionByReference({
      provider: "tpdb",
      kind: "movie",
      id: IMPORTED,
    });
    assert.ok(acq, "the approved request opened an acquisition");
    recordAcquisitionObservation(acq.id, {
      state: "imported",
      item: {
        whisparrId: 300,
        path: "/data/whisparr/velv300.mkv",
        title: "Imported Movie",
      },
    });

    const idsFor = async (qs: string): Promise<Set<string>> => {
      const res = await call("GET", `/api/browse?type=movie&${qs}`, {
        cookie: member2,
      });
      assert.equal(res.status, 200, qs);
      const page = (await res.json()) as BrowsePageBody;
      assert.deepEqual(page.errors, [], qs);
      const mine = new Set([REQUESTED, IMPORTED, PLAIN]);
      return new Set(
        page.items
          .map((item) => refOf(item)?.id)
          .filter((id): id is string => id !== undefined && mine.has(id)),
      );
    };
    assert.deepEqual(
      await idsFor("requested=yes"),
      new Set([REQUESTED, IMPORTED]),
    );
    assert.deepEqual(await idsFor("requested=no"), new Set([PLAIN]));
    assert.deepEqual(await idsFor("received=yes"), new Set([IMPORTED]));
    assert.deepEqual(await idsFor("received=no"), new Set([REQUESTED, PLAIN]));
    assert.deepEqual(
      await idsFor("requested=yes&received=no"),
      new Set([REQUESTED]),
    );
    // No filter: all three, unchanged.
    assert.deepEqual(await idsFor(""), new Set([REQUESTED, IMPORTED, PLAIN]));

    const bogus = await call("GET", "/api/browse?requested=bogus", {
      cookie: member2,
    });
    assert.equal(bogus.status, 400);
    const err = await errorShape(bogus);
    assert.equal(err.code, "invalid_query");
    assert.match(err.message, /requested must be one of: yes, no\./);
  } finally {
    extraTpdbMovies = [];
    resetMetaCache();
  }
});

// VELV-318: the filters must walk the movie merge group. A request filed
// and imported under B reads as requested/received for the primary A the
// browse grid shows after B merges into A, so the grids can no longer
// contradict the detail page's "Request approved". Fresh ids — the 3e3f4041
// band carries no other test's rows.
test("browse Requested/Received filters resolve a merged pair through its primary", async () => {
  await boot();
  const owner = await loginAs("owner");
  const PRIMARY = VELV318_PRIMARY;
  const MERGED_AWAY = VELV318_MERGED;
  extraTpdbMovies = [PRIMARY, MERGED_AWAY].map((id) => ({
    ...tpdbMovieRow(id),
    tags: [],
  }));
  resetMetaCache();
  let merged = false;
  try {
    // The request and its acquisition are stored under the merged-away id:
    // the user asked for B, Whisparr imported B, then B merged into A.
    const filed = await call("POST", "/api/requests", {
      cookie: owner,
      body: { media: { provider: "tpdb", kind: "movie", id: MERGED_AWAY } },
    });
    assert.equal(filed.status, 201, await filed.clone().text());
    const acq = getAcquisitionByReference({
      provider: "tpdb",
      kind: "movie",
      id: MERGED_AWAY,
    });
    assert.ok(acq, "the approved request opened an acquisition");
    recordAcquisitionObservation(acq.id, {
      state: "imported",
      item: {
        whisparrId: 301,
        path: "/data/whisparr/velv301.mkv",
        title: "Merged Import",
      },
    });
    assert.equal(
      (
        await call(
          "POST",
          `/api/catalog/tpdb/movie/${MERGED_AWAY}/velvarr-merge`,
          {
            cookie: owner,
            body: { primary: { provider: "tpdb", kind: "movie", id: PRIMARY } },
          },
        )
      ).status,
      201,
    );
    merged = true;
    resetMetaCache();

    const idsFor = async (qs: string): Promise<Set<string>> => {
      const res = await call("GET", `/api/browse?type=movie&${qs}`, {
        cookie: owner,
      });
      assert.equal(res.status, 200, qs);
      const page = (await res.json()) as BrowsePageBody;
      assert.deepEqual(page.errors, [], qs);
      const mine = new Set([PRIMARY, MERGED_AWAY]);
      return new Set(
        page.items
          .map((item) => refOf(item)?.id)
          .filter((id): id is string => id !== undefined && mine.has(id)),
      );
    };
    // The grid shows only the primary, and the stored-under-B state
    // answers for it.
    assert.deepEqual(await idsFor("requested=yes"), new Set([PRIMARY]));
    assert.deepEqual(await idsFor("received=yes"), new Set([PRIMARY]));
    assert.deepEqual(await idsFor("requested=no"), new Set());
    assert.deepEqual(await idsFor("received=no"), new Set());
    // No filter: A alone — the merged-away row never lists.
    assert.deepEqual(await idsFor(""), new Set([PRIMARY]));
  } finally {
    if (merged) {
      await call(
        "DELETE",
        `/api/catalog/tpdb/movie/${MERGED_AWAY}/velvarr-merge`,
        {
          cookie: owner,
        },
      );
    }
    extraTpdbMovies = [];
    resetMetaCache();
  }
});

// VELV-318 send-back: conflicting acquisitions under both group members.
// Each case files one request per member BEFORE the merge, so the group
// holds two separate acquisitions, imports one member, and leaves the other
// in a live non-imported state. The crafted states are observed before the
// merge: VELV-336's merge write withdraws every never-sent row but one, so
// only rows that already dispatched survive the merge as a disagreeing
// pair. In every pair the imported member's id sorts before the plain
// member's, and the un-ORDERED statement returns rows in that id order
// (observed in this suite): a last-write-wins read of the shared primary
// key would overwrite the import with the plain member's state and fail
// the case.
async function mergedPairFilterCase(
  owner: string,
  primary: string,
  merged: string,
  imported: "primary" | "merged",
  whisparrId: number,
): Promise<void> {
  const importedId = imported === "primary" ? primary : merged;
  const plainId = imported === "primary" ? merged : primary;
  const file = async (id: string): Promise<string> => {
    const res = await call("POST", "/api/requests", {
      cookie: owner,
      body: { media: { provider: "tpdb", kind: "movie", id } },
    });
    assert.equal(res.status, 201, await res.clone().text());
    const acq = getAcquisitionByReference({
      provider: "tpdb",
      kind: "movie",
      id,
    });
    assert.ok(acq, "the approved request opened an acquisition");
    return acq.id;
  };
  const importedAcqId = await file(importedId);
  const plainAcqId = await file(plainId);
  let mergedLink = false;
  try {
    recordAcquisitionObservation(importedAcqId, {
      state: "imported",
      item: {
        whisparrId,
        path: `/data/whisparr/velv${whisparrId}.mkv`,
        title: "Merged Pair Import",
      },
    });
    recordAcquisitionObservation(plainAcqId, {
      state: "downloading",
      item: {
        whisparrId: whisparrId + 1,
        path: `/data/whisparr/velv${whisparrId + 1}.mkv`,
        title: "Merged Pair Download",
      },
    });
    assert.equal(
      (
        await call("POST", `/api/catalog/tpdb/movie/${merged}/velvarr-merge`, {
          cookie: owner,
          body: { primary: { provider: "tpdb", kind: "movie", id: primary } },
        })
      ).status,
      201,
    );
    mergedLink = true;

    const idsFor = async (qs: string): Promise<Set<string>> => {
      const res = await call("GET", `/api/browse?type=movie&${qs}`, {
        cookie: owner,
      });
      assert.equal(res.status, 200, qs);
      const page = (await res.json()) as BrowsePageBody;
      assert.deepEqual(page.errors, [], qs);
      const mine = new Set([primary, merged]);
      return new Set(
        page.items
          .map((item) => refOf(item)?.id)
          .filter((id): id is string => id !== undefined && mine.has(id)),
      );
    };
    // The import of either member is requested and received for the
    // primary, and the primary alone lists.
    assert.deepEqual(await idsFor("requested=yes"), new Set([primary]));
    assert.deepEqual(await idsFor("received=yes"), new Set([primary]));
    assert.deepEqual(await idsFor("requested=no"), new Set());
    assert.deepEqual(await idsFor("received=no"), new Set());
  } finally {
    if (mergedLink) {
      await call("DELETE", `/api/catalog/tpdb/movie/${merged}/velvarr-merge`, {
        cookie: owner,
      });
    }
  }
}

test("browse Received prefers an imported merged-away member over the primary's own row", async () => {
  await boot();
  const owner = await loginAs("owner");
  const PRIMARY = VELV318_PAIR1_PRIMARY;
  const MERGED = VELV318_PAIR1_MERGED;
  extraTpdbMovies = [PRIMARY, MERGED].map((id) => ({
    ...tpdbMovieRow(id),
    tags: [],
  }));
  resetMetaCache();
  try {
    await mergedPairFilterCase(owner, PRIMARY, MERGED, "merged", 302);
  } finally {
    extraTpdbMovies = [];
    resetMetaCache();
  }
});

test("browse Received prefers an imported primary over the merged-away member's own row", async () => {
  await boot();
  const owner = await loginAs("owner");
  const PRIMARY = VELV318_PAIR2_PRIMARY;
  const MERGED = VELV318_PAIR2_MERGED;
  extraTpdbMovies = [PRIMARY, MERGED].map((id) => ({
    ...tpdbMovieRow(id),
    tags: [],
  }));
  resetMetaCache();
  try {
    await mergedPairFilterCase(owner, PRIMARY, MERGED, "primary", 304);
  } finally {
    extraTpdbMovies = [];
    resetMetaCache();
  }
});

// These URLs and tokens are synthetic. The fetch fixture matches them exactly.
const DISCORD_SAVED =
  "https://discord.com/api/webhooks/123456789/fixture_saved_token";
const DISCORD_ENV =
  "https://discordapp.com/api/webhooks/987654321/fixture_env_token";
const DISCORD_DRAFT =
  "https://discord.com/api/webhooks/456789123/fixture_draft_token";

test("Discord settings require admin admission and same-origin mutations", async () => {
  await boot();
  const admin = await loginAs("owner");
  const requester = await loginAs("member");
  const original = getConfig()!;
  try {
    for (const [method, path, body] of [
      ["GET", "/api/admin/discord", undefined],
      ["POST", "/api/admin/discord/test", {}],
      ["PATCH", "/api/admin/integrations", { discordIncludeTitles: false }],
    ] as const) {
      for (const [cookie, status] of [
        [undefined, 401],
        [requester, 403],
      ] as const) {
        const response = await call(method, path, { cookie, body });
        assert.equal(response.status, status);
        await errorShape(response);
      }
      if (method !== "GET") {
        for (const origin of [null, "https://foreign.example.test"]) {
          const response = await call(method, path, {
            cookie: admin,
            origin,
            body,
          });
          assert.equal(response.status, 403);
          await errorShape(response);
        }
      }
    }
    assert.deepEqual(getConfig(), original);
  } finally {
    saveConfig(original);
  }
});

test("Discord settings validate strict URLs and types without secret echoes", async () => {
  await boot();
  const admin = await loginAs("owner");
  const original = getConfig()!;
  const invalidUrls: unknown[] = [
    null,
    false,
    12,
    {},
    [],
    "http://discord.com/api/webhooks/123/fixture_secret",
    "https://discord.com.evil.test/api/webhooks/123/fixture_secret",
    "https://user:fixture_secret@discord.com/api/webhooks/123/token",
    "https://discord.com:444/api/webhooks/123/fixture_secret",
    `${DISCORD_SAVED}?fixture_secret=1`,
    `${DISCORD_SAVED}#fixture_secret`,
    `${DISCORD_SAVED}/extra`,
    "https://discord.com/api/webhooks/notnumeric/fixture_secret",
    "https://discord.com/api/webhooks/123/fixture%2Fsecret",
    `https://discord.com/api/webhooks/123/${"x".repeat(2048)}`,
  ];
  try {
    for (const value of invalidUrls) {
      resetRateBuckets();
      for (const [method, path, field] of [
        ["PATCH", "/api/admin/integrations", "discordWebhookUrl"],
        ["POST", "/api/admin/discord/test", "webhookUrl"],
      ] as const) {
        const response = await call(method, path, {
          cookie: admin,
          body: { [field]: value },
        });
        assert.equal(response.status, 400);
        const error = await errorShape(response);
        assert.equal(error.code, "invalid_field");
        assert.equal(JSON.stringify(error).includes("fixture_secret"), false);
        assert.equal(
          JSON.stringify(error).includes("fixture_saved_token"),
          false,
        );
      }
    }
    for (const value of [0, 1, "false", [], {}]) {
      const response = await call("PATCH", "/api/admin/integrations", {
        cookie: admin,
        body: { discordIncludeTitles: value },
      });
      assert.equal(response.status, 400);
      assert.equal((await errorShape(response)).code, "invalid_field");
    }
    await fc.assert(
      fc.asyncProperty(fc.stringMatching(/^[a-z]{1,16}$/), async (suffix) => {
        resetRateBuckets();
        const response = await call("PATCH", "/api/admin/integrations", {
          cookie: admin,
          body: {
            discordWebhookUrl: `https://discord.com.${suffix}/api/webhooks/123/fixture_secret`,
          },
        });
        assert.equal(response.status, 400);
        assert.equal((await errorShape(response)).code, "invalid_field");
      }),
      { seed: 248, numRuns: 100 },
    );
    assert.deepEqual(getConfig(), original);
  } finally {
    saveConfig(original);
  }
});

test("Discord independent overrides, GET-only draft checks, redaction and other service saves", async () => {
  await boot();
  const admin = await loginAs("owner");
  const original = getConfig()!;
  const previousUrl = process.env.VELVARR_DISCORD_WEBHOOK_URL;
  const previousDetail = process.env.VELVARR_DISCORD_DETAIL;
  const originalFetch = globalThis.fetch;
  const hits: {
    url: string;
    method: string;
    redirect: RequestRedirect | undefined;
  }[] = [];
  let failure: "http" | "network" | "malformed" | undefined;
  globalThis.fetch = (async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (![DISCORD_SAVED, DISCORD_ENV, DISCORD_DRAFT].includes(url))
      return originalFetch(input, init);
    hits.push({ url, method: init?.method ?? "GET", redirect: init?.redirect });
    if (failure === "network") throw new Error(`private fetch failure ${url}`);
    if (failure === "http")
      return new Response(`private upstream ${url}`, { status: 401 });
    if (failure === "malformed") return Response.json({ privateMetadata: url });
    return Response.json({
      id: new URL(url).pathname.split("/")[3],
      type: 1,
      token: new URL(url).pathname.split("/")[4],
      channel_id: "123456789",
      name: "private_name",
    });
  }) as typeof fetch;
  const patch = (body: Record<string, unknown>) =>
    call("PATCH", "/api/admin/integrations", { cookie: admin, body });
  const summary = async (response: Response) => {
    assert.equal(response.status, 200);
    const text = await response.text();
    for (const secret of [
      DISCORD_SAVED,
      DISCORD_ENV,
      DISCORD_DRAFT,
      "fixture_saved_token",
      "fixture_env_token",
      "fixture_draft_token",
    ])
      assert.equal(text.includes(secret), false);
    const body = JSON.parse(text) as { discord: DiscordSettingsInfo };
    return body.discord;
  };
  const check = async (
    path = "/api/admin/discord",
    body?: Record<string, unknown>,
  ) => {
    const response = await call(body ? "POST" : "GET", path, {
      cookie: admin,
      body,
    });
    assert.equal(response.status, 200);
    const text = await response.text();
    for (const secret of [
      "fixture_saved_token",
      "fixture_env_token",
      "fixture_draft_token",
      "private_channel",
      "private_name",
      "private fetch",
    ])
      assert.equal(text.includes(secret), false);
    return JSON.parse(text) as DiscordCheck;
  };
  try {
    process.env.VELVARR_DISCORD_WEBHOOK_URL = DISCORD_ENV;
    process.env.VELVARR_DISCORD_DETAIL = "1";
    saveConfig({ ...original, discord: undefined });
    assert.deepEqual(
      await summary(
        await call("GET", "/api/admin/integrations", { cookie: admin }),
      ),
      {
        configured: true,
        source: "environment",
        stored: false,
        includeTitles: true,
        includeTitlesSource: "environment",
      },
    );
    fx.journal.length = 0;
    fx.journalOn = true;
    const titleOnly = await summary(
      await patch({ discordIncludeTitles: false }),
    );
    fx.journalOn = false;
    assert.equal(titleOnly.includeTitles, false);
    assert.equal(titleOnly.includeTitlesSource, "stored");
    assert.equal(titleOnly.source, "environment");
    assert.deepEqual(getConfig()!.discord, { includeTitles: false });
    assert.deepEqual(
      fx.journal.filter(
        (r) =>
          r.path === "/Users" ||
          r.path.startsWith("/System/Info") ||
          r.path.startsWith("/api/v3/"),
      ),
      [],
    );
    assert.equal(hits.length, 0, "a save does not probe any Discord endpoint");

    const stored = await summary(
      await patch({ discordWebhookUrl: DISCORD_SAVED }),
    );
    assert.equal(stored.source, "stored");
    assert.equal(stored.includeTitles, false);
    const savedDiscord = getConfig()!.discord;
    for (const body of [
      { tpdbApiToken: "fixture_provider_value" },
      { whisparrUrl, whisparrApiKey: whisparrKey },
      { jellyfinUrl, jellyfinExternalUrl: jellyfinUrl },
      {
        jellyfinUrl,
        jellyfinExternalUrl: jellyfinUrl,
        whisparrUrl,
        whisparrApiKey: whisparrKey,
        tpdbApiToken: "fixture_provider_value",
      },
    ]) {
      await summary(await patch(body));
      assert.deepEqual(getConfig()!.discord, savedDiscord);
    }
    assert.deepEqual(await check(), { configured: true });
    assert.equal(hits.at(-1)?.url, DISCORD_SAVED);
    const beforeDraft = getConfig();
    assert.deepEqual(
      await check("/api/admin/discord/test", { webhookUrl: DISCORD_DRAFT }),
      { configured: true },
    );
    assert.equal(hits.at(-1)?.url, DISCORD_DRAFT);
    assert.deepEqual(getConfig(), beforeDraft);
    for (const body of [{}, { webhookUrl: "" }]) {
      assert.deepEqual(await check("/api/admin/discord/test", body), {
        configured: true,
      });
      assert.equal(hits.at(-1)?.url, DISCORD_SAVED);
    }
    for (const mode of ["http", "network", "malformed"] as const) {
      failure = mode;
      const result = await check();
      assert.ok(result.error?.code);
      assert.ok(result.error?.message);
      assert.deepEqual(getConfig(), beforeDraft);
    }
    failure = undefined;
    const titleReset = await summary(
      await patch({ discordIncludeTitles: null }),
    );
    assert.equal(titleReset.source, "stored");
    assert.equal(titleReset.includeTitlesSource, "environment");
    assert.equal(titleReset.includeTitles, true);
    assert.deepEqual(getConfig()!.discord, { webhookUrl: DISCORD_SAVED });
    const titleOn = await summary(await patch({ discordIncludeTitles: true }));
    assert.equal(titleOn.includeTitlesSource, "stored");
    assert.equal(titleOn.includeTitles, true);
    await summary(await patch({ discordIncludeTitles: false }));
    const cleared = await summary(await patch({ discordWebhookUrl: "" }));
    assert.equal(cleared.source, "environment");
    assert.equal(cleared.includeTitles, false);
    assert.equal(cleared.includeTitlesSource, "stored");
    assert.deepEqual(getConfig()!.discord, { includeTitles: false });
    await check();
    assert.equal(hits.at(-1)?.url, DISCORD_ENV);
    await patch({ discordWebhookUrl: DISCORD_SAVED });
    const reset = await summary(
      await patch({ discordWebhookUrl: "", discordIncludeTitles: null }),
    );
    assert.equal(reset.source, "environment");
    assert.equal(reset.includeTitles, true);
    assert.equal(reset.includeTitlesSource, "environment");
    assert.equal(reset.stored, false);
    assert.equal(getConfig()!.discord, undefined);
    delete process.env.VELVARR_DISCORD_WEBHOOK_URL;
    const absent = await check();
    assert.deepEqual(absent, { configured: false });
    assert.ok(hits.length > 0);
    assert.ok(
      hits.every((hit) => hit.method === "GET" && hit.redirect === "error"),
    );
  } finally {
    fx.journalOn = false;
    globalThis.fetch = originalFetch;
    if (previousUrl === undefined)
      delete process.env.VELVARR_DISCORD_WEBHOOK_URL;
    else process.env.VELVARR_DISCORD_WEBHOOK_URL = previousUrl;
    if (previousDetail === undefined) delete process.env.VELVARR_DISCORD_DETAIL;
    else process.env.VELVARR_DISCORD_DETAIL = previousDetail;
    saveConfig(original);
  }
});

for (const scenario of [
  {
    name: "title Off",
    initialTitles: true,
    patch: { discordIncludeTitles: false },
    stored: { webhookUrl: DISCORD_SAVED, includeTitles: false },
    effective: {
      configured: true,
      source: "stored",
      stored: true,
      includeTitles: false,
      includeTitlesSource: "stored",
    },
  },
  {
    name: "webhook clear retains the title override",
    initialTitles: false,
    patch: { discordWebhookUrl: "" },
    stored: { includeTitles: false },
    effective: {
      configured: true,
      source: "environment",
      stored: true,
      includeTitles: false,
      includeTitlesSource: "stored",
    },
  },
  {
    name: "environment reset clears both overrides",
    initialTitles: false,
    patch: { discordWebhookUrl: "", discordIncludeTitles: null },
    stored: undefined,
    effective: {
      configured: true,
      source: "environment",
      stored: false,
      includeTitles: true,
      includeTitlesSource: "environment",
    },
  },
] as const) {
  test(`a held Jellyfin PATCH preserves a later Discord change: ${scenario.name}`, async () => {
    await boot();
    const admin = await loginAs("owner");
    const original = getConfig()!;
    const previousUrl = process.env.VELVARR_DISCORD_WEBHOOK_URL;
    const previousDetail = process.env.VELVARR_DISCORD_DETAIL;
    let pending: Promise<Response> | undefined;
    try {
      process.env.VELVARR_DISCORD_WEBHOOK_URL = DISCORD_ENV;
      process.env.VELVARR_DISCORD_DETAIL = "1";
      saveConfig({
        ...original,
        discord: {
          webhookUrl: DISCORD_SAVED,
          includeTitles: scenario.initialTitles,
        },
      });
      const movedUrl = new URL("jf", `${jellyfinUrl}/`).toString();
      assert.notEqual(movedUrl, getConfig()!.jellyfin.url);
      const arrived = Promise.withResolvers<void>();
      fx.holdPath = "/System/Info/Public";
      fx.holdArrived = arrived.resolve;
      pending = call("PATCH", "/api/admin/integrations", {
        cookie: admin,
        body: { jellyfinUrl: movedUrl, jellyfinExternalUrl: movedUrl },
      });
      await arrived.promise;
      assert.ok(
        fx.holdRelease,
        "the Jellyfin probe holds before the Discord save",
      );
      const later = await call("PATCH", "/api/admin/integrations", {
        cookie: admin,
        body: scenario.patch,
      });
      assert.equal(later.status, 200);
      assert.deepEqual(getConfig()!.discord, scenario.stored);
      const laterBody = (await later.json()) as {
        discord: DiscordSettingsInfo;
      };
      assert.deepEqual(laterBody.discord, scenario.effective);

      fx.holdRelease();
      const response = await pending;
      assert.equal(response.status, 200);
      assert.deepEqual(
        getConfig()!.discord,
        scenario.stored,
        `the later Discord change survives the held Jellyfin PATCH: ${scenario.name}`,
      );
      const body = (await response.json()) as {
        discord: DiscordSettingsInfo;
        jellyfin: { url: string; externalUrl: string };
      };
      assert.deepEqual(body.discord, scenario.effective);
      assert.equal(getConfig()!.jellyfin.url, movedUrl);
      assert.equal(getConfig()!.jellyfin.externalUrl, movedUrl);
      assert.equal(body.jellyfin.url, movedUrl);
      assert.equal(body.jellyfin.externalUrl, movedUrl);
    } finally {
      fx.holdRelease?.();
      try {
        if (pending) await pending;
      } finally {
        fx.holdPath = null;
        fx.holdArrived = null;
        fx.holdRelease = null;
        if (previousUrl === undefined)
          delete process.env.VELVARR_DISCORD_WEBHOOK_URL;
        else process.env.VELVARR_DISCORD_WEBHOOK_URL = previousUrl;
        if (previousDetail === undefined)
          delete process.env.VELVARR_DISCORD_DETAIL;
        else process.env.VELVARR_DISCORD_DETAIL = previousDetail;
        saveConfig(original);
      }
    }
  });
}

// --- release screenshot bytes: /api/releases/image/:ref (VELV-430) ----------
// The topic cache is primed through the release-images test seams, so every
// byte this route serves in these tests came from this process, never the
// network. The module import stays inside the tests: the env block above the
// fixture servers must exist before any release-images src module loads.

test("release image route: malformed refs and widths are 400s, unknown refs 404", async () => {
  await boot();
  resetRateBuckets();
  const owner = await loginAs("owner");
  // Refs that fail ^[1-9]\d{0,8}-\d$ are invalid fields. "../2" rides as one
  // percent-encoded segment: dispatch splits the path before decoding, so
  // the handler's ref guard sees it, not the URL normalizer.
  for (const ref of ["abc", "1-99", "0123456789-0", "%2E%2E%2F2"]) {
    const bad = await errorShape(
      await call("GET", `/api/releases/image/${ref}`, { cookie: owner }),
    );
    assert.equal(bad.code, "invalid_field", ref);
  }
  // An empty ref cannot ride a URL path (dispatch filters empty segments),
  // so it goes straight to the handler: same guard, same 400.
  const releasesRoutes =
    (await import("../src/app/api/[...path]/routes/releases.ts")) as {
      releaseImageRoute: (
        ctx: AuthContext,
        request: Request,
        params: Record<string, string>,
      ) => Promise<Response>;
    };
  const storage = await import("../src/server/storage.ts");
  const config = await getConfig();
  assert.ok(config !== null, "the fixture server leaves a config behind");
  const ctx: AuthContext = {
    config,
    account: storage.getAccount(OWNER_ID) as Account,
    token: "jf-owner",
    rawSessionToken: "session-owner",
  };
  await assert.rejects(
    releasesRoutes.releaseImageRoute(
      ctx,
      new Request(`${ORIGIN}/api/releases/image/?w=200`),
      { ref: "" },
    ),
    appError(400, "invalid_field"),
  );

  // A well-formed ref with a width off the 200|400|600 ladder is a bad query.
  const badWidth = await errorShape(
    await call("GET", "/api/releases/image/77-0?w=1337", { cookie: owner }),
  );
  assert.equal(badWidth.code, "invalid_query");

  // A ref the server never handed out is the stock not-found shape.
  const unknown = await errorShape(
    await call("GET", "/api/releases/image/999999999-0", { cookie: owner }),
  );
  assert.equal(unknown.code, "not_found");
  assert.ok(unknown.message.length > 0);
});

test("release image route: a cached screenshot serves variant bytes once, sandboxed and immutable", async () => {
  await boot();
  resetRateBuckets();
  const owner = await loginAs("owner");
  const images = await import("../src/server/release-images.ts");
  const png = new Uint8Array(
    await sharp({
      create: {
        width: 600,
        height: 400,
        channels: 3,
        background: { r: 40, g: 90, b: 20 },
      },
    })
      .png()
      .toBuffer(),
  );
  const pageBytes = new TextEncoder().encode(
    `<html><body>` +
      `<div class="post_body"><var class="postImg" title="https://img.example/s/shot.png"></var></div>` +
      `<div class="post_body">a reply keeps <var class="postImg" title="https://img.example/reply.jpg"></var></div>` +
      `</body></html>`,
  );
  let imageFetches = 0;
  images.setTransportForTest(async (url) => {
    if (url === "https://pornolab.net/forum/viewtopic.php?t=555") {
      return { bytes: pageBytes, contentType: "text/html" };
    }
    imageFetches += 1;
    return { bytes: png, contentType: "image/png" };
  });
  images.resetImageCaches();
  try {
    await images.loadTopicImages(
      "https://pornolab.net/forum/viewtopic.php?t=555",
    );
    const ok = await call("GET", "/api/releases/image/555-0?w=200", {
      cookie: owner,
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("content-type"), "image/webp");
    assert.equal(
      ok.headers.get("content-security-policy"),
      "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    );
    assert.equal(ok.headers.get("content-disposition"), "attachment");
    assert.equal(
      ok.headers.get("cache-control"),
      "private, max-age=31536000, immutable",
    );
    const etag = ok.headers.get("etag");
    assert.match(etag ?? "", /^"[0-9a-f]{64}-200c"$/);
    const body = new Uint8Array(await ok.arrayBuffer());
    assert.ok(body.length > 0);
    assert.notDeepEqual(
      body,
      png,
      "the variant is a resized copy, not the source",
    );

    // The second identical ask answers from the stored variant: the upstream
    // image was fetched once across both asks.
    const again = await call("GET", "/api/releases/image/555-0?w=200", {
      cookie: owner,
    });
    assert.equal(again.status, 200);
    assert.equal(imageFetches, 1, "one upstream image fetch across both asks");
  } finally {
    images.setTransportForTest(undefined);
    images.resetImageCaches();
  }
});
