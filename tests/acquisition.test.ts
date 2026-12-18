// Acquisition worker tests: durable delivery/reconciliation loop against a
// local HTTP Whisparr fixture and a temp SQLite data dir. No real Whisparr,
// no external network — every write lands on the fixture server only.

import assert from "node:assert/strict";
import { after, test } from "node:test";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { testTempDir } from "./setup.ts";
// No top-level side effects: hoisting this above the env setup is safe.
import { register } from "../src/instrumentation.ts";
import type {
  Account,
  AcquisitionRecord,
  ExternalUser,
  IntegrationConfig,
  MediaReference,
} from "../src/lib/contracts.ts";
import { acquisitionText } from "../src/lib/status.ts";
// Imported after env setup because storage reads VELVARR_* at open time —
// the same module-load boundary storage.test.ts exercises.
process.env.VELVARR_SECRET_KEY = "33".repeat(32);
// storage opens lazily but reads VELVARR_DATA_DIR at each open: pin even the
// pre-freshDb window to a throwaway dir so no code path can fall back to the
// repo's ./data default while tests run in parallel with other files.
const bootDir = testTempDir("velvarr-acq-boot-");
process.env.VELVARR_DATA_DIR = bootDir;

const storage = await import("../src/server/storage.ts");
const acquisition = await import("../src/server/acquisition.ts");

// --- fixture Whisparr -------------------------------------------------

const KEY = "fixture-key";
const EXT_A = "0f0f0f0f-1111-4222-8333-444455556666";
const EXT_B = "11111111-2222-4333-8444-555566667777";
const EXT_C = "22222222-3333-4777-8888-9999aaaabbbb";
const MOVIE_A: MediaReference = { provider: "tpdb", kind: "movie", id: EXT_A };
const MOVIE_B: MediaReference = { provider: "tpdb", kind: "movie", id: EXT_B };
const MOVIE_C: MediaReference = { provider: "tpdb", kind: "movie", id: EXT_C };

let knobs = {
  hasFile: false,
  inQueue: false,
  lookupOk: true,
  downAll: false,
  queueStatus: 0,
  addStatus: 201,
  failFindAfterAdd: false,
  failFindOnce: 0,
  holdAdd: null as Promise<void> | null,
  pathOverride: null as string | null,
  findStatus: 0,
  tpdbUnknown: null as string | null,
  tpdbLookupStatus: 500,
  termDown: false,
};
let onAdd: (() => void) | null = null;
let storedItems = new Map<string, number>();
let nextId = 1;
let calls: { method: string; path: string }[] = [];

function dtoFor(ext: string, id: number) {
  return {
    id,
    itemType: "movie",
    title: "Fixture Movie",
    monitored: true,
    hasFile: knobs.hasFile && ext === EXT_A,
    path: knobs.pathOverride ?? `/data/whisparr/${ext.slice(0, 8)}`,
    foreignId: `tpdbId:${ext}`,

    tpdbId: ext,
  };
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const path = req.url ?? "";
  calls.push({ method: req.method ?? "", path });
  const json = (status: number, body: unknown): void => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (req.headers["x-api-key"] !== KEY)
    return json(401, { message: "bad key" });
  if (knobs.downAll) return json(503, { message: "down" });
  if (req.method === "GET" && path.startsWith("/api/v3/movie?")) {
    if (knobs.findStatus > 0)
      return json(knobs.findStatus, { message: "routing fault" });
    if (knobs.failFindOnce > 0) {
      knobs.failFindOnce--;
      return json(503, { message: "find down" });
    }
    return json(
      200,
      [...storedItems].map(([ext, id]) => dtoFor(ext, id)),
    );
  }
  if (req.method === "GET" && path.startsWith("/api/v3/movie/lookup/")) {
    if (!knobs.lookupOk) return json(200, []);
    const m = /[?&]tpdbId=([0-9a-f-]+)/.exec(path);
    // eros: an id the metadata source does not know 500s on the typed form
    // (MovieNotFoundException is unmapped by WhisparrErrorPipeline) and
    // answers [] on the term form, which catches the same exception.
    if (m && m[1] === knobs.tpdbUnknown)
      return json(knobs.tpdbLookupStatus, {
        message: `Movie with IMDBId ${m[1]} was not found, it may have been removed from TMDb.`,
        description: "NzbDrone.Core.Exceptions.MovieNotFoundException: miss",
      });
    return json(200, m ? [dtoFor(m[1]!, 0)] : []);
  }
  if (req.method === "GET" && path.startsWith("/api/v3/movie/lookup?")) {
    if (knobs.termDown) return json(503, { message: "term down" });
    const term = decodeURIComponent(/[?&]term=([^&]+)/.exec(path)?.[1] ?? "");
    const id = term.startsWith("tpdb:")
      ? term.slice("tpdb:".length)
      : term.startsWith("tpdbid:")
        ? term.slice("tpdbid:".length)
        : null;
    if (id !== null && id === knobs.tpdbUnknown) return json(200, []);
    return json(200, id !== null ? [dtoFor(id, 0)] : []);
  }
  if (req.method === "GET" && path.startsWith("/api/v3/queue")) {
    if (knobs.queueStatus > 0)
      return json(knobs.queueStatus, { message: "queue down" });
    return json(200, { records: knobs.inQueue ? [{ movieId: 1 }] : [] });
  }
  if (req.method === "POST" && path === "/api/v3/movie") {
    let raw = "";
    req.setEncoding("utf8");
    for await (const chunk of req) raw += chunk;
    const payload = JSON.parse(raw) as { tpdbId?: string };
    const ext = payload.tpdbId ?? EXT_A;
    const wid = nextId++;
    if (knobs.failFindAfterAdd) knobs.failFindOnce = 1;
    if (knobs.addStatus < 400) storedItems.set(ext, wid);
    onAdd?.();
    onAdd = null;
    if (knobs.holdAdd) await knobs.holdAdd;
    json(
      knobs.addStatus,
      knobs.addStatus < 400 ? dtoFor(ext, wid) : { message: "rejected" },
    );
    return;
  }
  json(404, { message: "not found" });
}

const server: Server = createServer((req, res) => {
  void handle(req, res);
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
// The default 5s server-side idle close races undici's pooled keep-alive
// sockets under suite load, surfacing as a transient "could not be
// reached"; keep the loopback fixture's sockets open for the whole run.
server.keepAliveTimeout = 300_000;
const FIXTURE_URL = `http://127.0.0.1:${
  (server.address() as AddressInfo).port
}`;

// --- storage setup ----------------------------------------------------

const OWNER: ExternalUser = {
  id: "a".repeat(32),
  name: "Owner",
  isDisabled: false,
  enableRemoteAccess: true,
  enableMediaPlayback: true,
  isAdministrator: true,
};
const FRIEND_ID = "b".repeat(32);
const LOSER_ID = "c".repeat(32);

let dir = "";
let probeDb: DatabaseSync | null = null;

function freshDb(): void {
  acquisition.stopAcquisitionLoop();
  storage.closeStorage();
  probeDb?.close();
  probeDb = null;
  if (dir)
    rmSync(dir, {
      recursive: true,
      maxRetries: 10,
      retryDelay: 50,
    });
  dir = testTempDir("velvarr-acquisition-");
  process.env.VELVARR_DATA_DIR = dir;
  knobs = {
    hasFile: false,
    inQueue: false,
    lookupOk: true,
    downAll: false,
    queueStatus: 0,
    addStatus: 201,
    failFindAfterAdd: false,
    failFindOnce: 0,
    pathOverride: null,
    holdAdd: null,
    findStatus: 0,
    tpdbUnknown: null,
    tpdbLookupStatus: 500,
    termDown: false,
  };
  storedItems = new Map();
  nextId = 1;
  calls = [];
  onAdd = null;
}

function config(delivery: boolean): IntegrationConfig {
  return {
    jellyfin: {
      url: "http://127.0.0.1:8096/jellyfin",
      externalUrl: "https://media.example.org/jellyfin",
      apiKey: "jf-key",
      serverId: "0123456789abcdef0123456789abcdef",
      libraryIds: [],
    },
    whisparr: {
      url: FIXTURE_URL,
      apiKey: KEY,
      ...(delivery
        ? {
            delivery: {
              enabled: true,
              rootFolderPath: "/data/whisparr",
              qualityProfileId: 1,
              searchOnAdd: true,
            },
          }
        : {}),
    },
  };
}

function boot(): Account {
  freshDb();
  storage.bootstrap(config(true), OWNER, "jf-owner-token");
  storage.importAccounts([
    { ...OWNER, id: FRIEND_ID, name: "Friend", isAdministrator: false },
    { ...OWNER, id: LOSER_ID, name: "Loser", isAdministrator: false },
  ]);
  admit(FRIEND_ID);
  admit(LOSER_ID);
  return storage.getAccount(OWNER.id) as Account;
}

function admit(id: string): Account {
  return storage.updateAccount(id, {
    enabled: true,
    role: "requester",
    libraryIds: [],
  });
}

function approve(accountId: string, media: MediaReference): void {
  const owner = storage.getAccount(OWNER.id) as Account;
  storage.decideRequest(
    owner,
    storage.createRequest(accountId, media).id,
    "approved",
  );
}

const later = (): number => Date.now() + 61_000;

function workId(media: MediaReference): string {
  const found = storage
    .listDueAcquisitions(later(), 100)
    .find((a) => a.media.id === media.id);
  assert.ok(found, `no due acquisition for ${media.id}`);
  return found.id;
}

function probe(id: string): AcquisitionRecord {
  const rec = storage.getAcquisition(id);
  assert.ok(rec, `no acquisition ${id}`);
  return rec;
}

function postCount(): number {
  return calls.filter((c) => c.method === "POST").length;
}

async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !cond(); i++) {
    const { promise, resolve } = Promise.withResolvers<void>();
    setImmediate(resolve);
    await promise;
  }
}

after(() => {
  acquisition.stopAcquisitionLoop();
  storage.closeStorage();
  probeDb?.close();
  server.close();
  if (dir)
    rmSync(dir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 50,
    });
  rmSync(bootDir, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 50,
  });
});

// --- tests ------------------------------------------------------------

test("attempt is persisted before the POST and a fresh add lands", async () => {
  const owner = boot();
  approve(owner.id, MOVIE_A);
  const id = workId(MOVIE_A);

  onAdd = () => {
    const row = probe(id);
    assert.equal(
      row.state,
      "submitting",
      "attempt must be durable at POST time",
    );
    assert.ok(row.attemptToken, "attempt token persisted before the POST");
  };
  const summary = await acquisition.runDueWork();
  assert.equal(summary.delivered, 1);
  assert.equal(summary.errors, 0);
  assert.equal(postCount(), 1);

  // Reads preceded the write: adoption lookup, then the add.
  const post = calls.findIndex((c) => c.method === "POST");
  assert.ok(
    calls.slice(0, post).some((c) => c.path.startsWith("/api/v3/movie?")),
  );

  const rec = probe(id);
  assert.equal(rec.state, "monitoring");
  assert.ok(rec.submittedAt);
  // Stored item facts persisted with the delivery, not a pass later.
  assert.equal(rec.whisparrId, 1);
  assert.equal(rec.whisparrPath, "/data/whisparr/0f0f0f0f");
  assert.equal(rec.whisparrTitle, "Fixture Movie");
});

test("adoption takes over an existing identity without a duplicate add", async () => {
  const owner = boot();
  storedItems.set(EXT_A, 1);
  approve(owner.id, MOVIE_A);
  const id = workId(MOVIE_A);

  const summary = await acquisition.runDueWork();
  assert.equal(summary.adopted, 1);
  assert.equal(summary.delivered, 0);
  assert.equal(postCount(), 0, "adoption never POSTs");

  const rec = probe(id);
  assert.equal(rec.state, "monitoring");
  assert.equal(rec.whisparrId, 1);
});

test("uncertain outcome is reconciled by identity without a second POST", async () => {
  const owner = boot();
  approve(owner.id, MOVIE_A);
  const id = workId(MOVIE_A);

  // Add accepted upstream but the POST errors and the immediate re-read
  // fails too: the worker must record uncertainty, not retry blind.
  knobs.addStatus = 500;
  knobs.failFindAfterAdd = true;
  const first = await acquisition.runDueWork();
  assert.equal(first.uncertain, 1);
  assert.equal(postCount(), 1);
  const uncertain = probe(id);
  assert.equal(uncertain.state, "uncertain");
  assert.ok(uncertain.lastError);

  // The identity actually landed upstream. Reconciliation must find it by
  // exact identity and never re-POST.
  storedItems.set(EXT_A, 1);
  const second = await acquisition.runDueWork();
  assert.equal(second.reconciled, 1);
  assert.equal(postCount(), 1, "reconciliation is read-only");

  const rec = probe(id);
  assert.equal(rec.state, "monitoring");
  assert.equal(rec.lastError, null);
  assert.equal(rec.whisparrId, 1);
  assert.equal(rec.whisparrPath, "/data/whisparr/0f0f0f0f");
});

test("a rejected add is failed once and never blind-retried", async () => {
  const owner = boot();
  approve(owner.id, MOVIE_A);
  const id = workId(MOVIE_A);

  // Proven 400 with proven absence: a failure, never "already exists".
  knobs.addStatus = 400;
  const first = await acquisition.runDueWork();
  assert.equal(first.failed, 1);
  assert.equal(postCount(), 1);
  assert.equal(probe(id).state, "failed");
  const reason = probe(id).lastError;

  // A later pass observes; it does not re-POST the rejected add.
  const second = await acquisition.runDueWork(later());
  assert.equal(second.delivered, 0);
  assert.equal(second.absent, 1);
  assert.equal(postCount(), 1, "no blind retry of a failed add");
  // VELV-18: the proven absence from that final recheck is terminal, and
  // the recordAbsence CASE keeps the dispatch reason.
  assert.equal(probe(id).state, "failed_permanent");
  assert.equal(
    probe(id).lastError,
    reason,
    "the absence recheck does not clobber the dispatch reason",
  );
  assert.equal(probe(id).dueAt, null, "terminal rows are never scheduled");

  // And after that the row is never listed again.
  const third = await acquisition.runDueWork(later());
  assert.equal(third.considered, 0);
});

test("approving again recovers a terminal failed row and resubmits it", async () => {
  const owner = boot();

  // One delivery-settings mistake: every add is rejected with a proven 400.
  const first = storage.createRequest(owner.id, MOVIE_A);
  storage.decideRequest(owner, first.id, "approved");
  const id = workId(MOVIE_A);
  knobs.addStatus = 400;
  const pass1 = await acquisition.runDueWork();
  assert.equal(pass1.failed, 1);
  assert.equal(postCount(), 1);
  // The next pass observes the rejected identity away: terminal, due NULL.
  const pass2 = await acquisition.runDueWork(later());
  assert.equal(pass2.absent, 1);
  const wedged = probe(id);
  assert.equal(wedged.state, "failed_permanent");
  assert.equal(wedged.dueAt, null);

  // A cancel does not recover the row: withdrawUndispatched only removes
  // undispatched states, and this one never left the building only in the
  // sense that Whisparr refused it.
  storage.cancelRequest(owner, first.id);
  assert.equal(probe(id).state, "failed_permanent");

  // The settings are fixed; the operator approves the title again. That
  // fresh approval is the recovery: the wedged row reschedules as unsent.
  const second = storage.createRequest(owner.id, MOVIE_A);
  storage.decideRequest(owner, second.id, "approved");
  const recovered = probe(id);
  assert.equal(recovered.state, "unsent");
  assert.equal(recovered.lastError, null);
  assert.ok(recovered.dueAt !== null, "a recovered row is due again");
  const due = storage
    .listDueAcquisitions(later(), 100)
    .filter((a) => a.media.id === MOVIE_A.id);
  assert.equal(due.length, 1, "re-approval reschedules the one shared row");

  // And the next pass submits the add again.
  knobs.addStatus = 201;
  const pass3 = await acquisition.runDueWork();
  assert.equal(pass3.delivered, 1);
  assert.equal(postCount(), 2, "the recovered identity is POSTed once more");
  assert.equal(probe(id).state, "monitoring");
});

test("re-approving a proven absence lets the last cancel withdraw the row", async () => {
  const owner = boot();

  // Delivered once: Whisparr accepted the add, so the row records a
  // submission (submittedAt).
  const first = storage.createRequest(owner.id, MOVIE_A);
  storage.decideRequest(owner, first.id, "approved");
  const id = workId(MOVIE_A);
  const delivered = await acquisition.runDueWork();
  assert.equal(delivered.delivered, 1);
  assert.ok(
    probe(id).submittedAt,
    "an accepted submission records submittedAt",
  );

  // The item then disappears upstream: a proven absence is terminal.
  storedItems.delete(EXT_A);
  const absent = await acquisition.runDueWork(later());
  assert.equal(absent.absent, 1);
  assert.equal(probe(id).state, "failed_permanent");

  // The cancel of a terminal row survives: it is not undispatched state.
  storage.cancelRequest(owner, first.id);
  assert.equal(probe(id).state, "failed_permanent");

  // Re-approval is the recovery (VELV-210): the row reschedules as unsent.
  // A proven absence means Whisparr no longer holds the item, so the
  // reactivated row is undispatched work again. reactivateFailedPermanent
  // must therefore clear the stale submittedAt (and attemptToken) with the
  // rest of the dispatch residue — withdrawUndispatched requires
  // submitted_at IS NULL, so a surviving timestamp makes the last cancel
  // below a no-op and the row stays unsent forever, reporting "no eligible
  // requester" on every worker pass.
  const second = storage.createRequest(owner.id, MOVIE_A);
  storage.decideRequest(owner, second.id, "approved");
  const recovered = probe(id);
  assert.equal(recovered.state, "unsent", "re-approval reschedules the row");
  assert.equal(recovered.attemptToken, null);

  storage.cancelRequest(owner, second.id);
  assert.equal(
    storage.getAcquisition(id),
    null,
    "the last cancel removes the reactivated row",
  );
});

test("an identity the lookup cannot resolve fails with a reason instead of looping as uncertain", async () => {
  const owner = boot();
  approve(owner.id, MOVIE_A);
  const id = workId(MOVIE_A);

  // A successful lookup that does not contain the identity is proof of
  // absence, not an inconclusive check: Whisparr has no metadata source for
  // it (a TPDB scene in production), so no number of retries can change it.
  knobs.lookupOk = false;
  const first = await acquisition.runDueWork();
  assert.equal(first.failed, 1);
  assert.equal(first.uncertain, 0);
  assert.equal(postCount(), 0, "an unresolvable identity is never POSTed");
  // VELV-18: a permanent outcome is terminal (failed_permanent, due_at
  // NULL), so the row never re-enters the scheduler.
  const failed = probe(id);
  assert.equal(failed.state, "failed_permanent");
  assert.ok(failed.lastError);

  // Terminal pin: pass 2 lists nothing, reads nothing, and the row keeps
  // its reason with no due date.
  const second = await acquisition.runDueWork(later());
  assert.equal(second.uncertain, 0);
  assert.equal(second.considered, 0);
  assert.equal(second.absent, 0);
  assert.equal(postCount(), 0);
  assert.equal(probe(id).state, "failed_permanent");
  assert.equal(
    probe(id).lastError,
    failed.lastError,
    "the terminal state keeps the dispatch reason",
  );
  assert.equal(probe(id).dueAt, null, "terminal rows are never scheduled");
});

test("a TPDB id the metadata source cannot resolve fails instead of looping as uncertain", async () => {
  const owner = boot();
  approve(owner.id, MOVIE_A);
  const id = workId(MOVIE_A);

  // eros answers the typed lookup with 500 for an id its metadata source
  // does not know (MovieNotFoundException is unmapped) and [] on the term
  // form, which catches the same exception. The stored read works, so the
  // two reads together are a definitive answer, not an outage.
  knobs.tpdbUnknown = EXT_A;
  const first = await acquisition.runDueWork();
  assert.equal(first.failed, 1);
  assert.equal(first.uncertain, 0);
  assert.equal(first.errors, 0);
  assert.equal(postCount(), 0, "an unresolvable identity is never POSTed");
  // VELV-18: the permanent outcome is terminal, not a re-armed failed row.
  const failed = probe(id);
  assert.equal(failed.state, "failed_permanent");
  assert.ok(failed.lastError);

  // VELV-18: the loop is over entirely — pass 2 considers nothing at all,
  // so neither the metadata lookup nor a stored read ever runs again.
  const second = await acquisition.runDueWork(later());
  assert.equal(second.considered, 0);
  assert.equal(second.absent, 0);
  assert.equal(postCount(), 0);
  assert.equal(probe(id).state, "failed_permanent");
  assert.equal(
    probe(id).lastError,
    failed.lastError,
    "the terminal state keeps the dispatch reason",
  );
  assert.equal(probe(id).dueAt, null, "terminal rows are never scheduled");
});

test("a lookup 404 right after a working stored read fails as unresolvable", async () => {
  const owner = boot();
  approve(owner.id, MOVIE_A);
  const id = workId(MOVIE_A);

  knobs.tpdbUnknown = EXT_A;
  knobs.tpdbLookupStatus = 404;
  const summary = await acquisition.runDueWork();
  assert.equal(summary.failed, 1);
  assert.equal(summary.uncertain, 0);
  assert.equal(postCount(), 0);
  const failed = probe(id);
  // VELV-18: an unresolvable lookup is a permanent outcome, so terminal.
  assert.equal(failed.state, "failed_permanent");
  assert.ok(failed.lastError);
});

test("an outage across both lookups stays uncertain instead of failing", async () => {
  const owner = boot();
  approve(owner.id, MOVIE_A);
  const id = workId(MOVIE_A);

  // The stored read works but the term form errors too: no proven answer,
  // so the row must stay uncertain and keep retrying.
  knobs.tpdbUnknown = EXT_A;
  knobs.termDown = true;
  const summary = await acquisition.runDueWork();
  assert.equal(summary.uncertain, 1);
  assert.equal(summary.failed, 0);
  assert.equal(postCount(), 0);
  assert.equal(probe(id).state, "uncertain");
  assert.ok(probe(id).lastError);
});

test("a stored-read outage stays uncertain and never reaches the lookup", async () => {
  const owner = boot();
  approve(owner.id, MOVIE_A);
  const id = workId(MOVIE_A);

  knobs.tpdbUnknown = EXT_A;
  knobs.findStatus = 503;
  const summary = await acquisition.runDueWork();
  assert.equal(summary.uncertain, 1);
  assert.equal(summary.failed, 0);
  assert.equal(postCount(), 0);
  const rec = probe(id);
  assert.equal(rec.state, "uncertain");
  assert.ok(rec.lastError);
  assert.equal(
    calls.some((c) => c.path.includes("/movie/lookup")),
    false,
    "the metadata lookup never runs while the stored read is down",
  );
});

test("a proven absence clears the monitored flag", async () => {
  const owner = boot();
  approve(owner.id, MOVIE_A);
  const id = workId(MOVIE_A);

  const first = await acquisition.runDueWork();
  assert.equal(first.delivered, 1);

  // First recheck: Whisparr still has the identity, monitored is recorded.
  const observed = await acquisition.runDueWork(later());
  assert.equal(observed.observed, 1);
  assert.equal(probe(id).state, "monitoring");
  assert.equal(probe(id).whisparrMonitored, true);

  // The identity disappears: the next pass records a proven absence, which
  // clears the recorded facts (including monitored). VELV-18: absence is
  // terminal — the row becomes failed_permanent and is never scheduled again.
  storedItems.delete(EXT_A);
  const absent = await acquisition.runDueWork(later());
  assert.equal(absent.absent, 1);
  const rec = probe(id);
  assert.equal(rec.whisparrMonitored, null);
  assert.equal(rec.state, "failed_permanent");
  assert.equal(rec.lastError, "whisparr no longer has this identity");
  assert.equal(rec.dueAt, null, "terminal rows are never scheduled");
  const after = await acquisition.runDueWork(later());
  assert.equal(after.considered, 0, "an absent identity costs no more reads");
});

test("an adopted item that already has a file is imported at once", async () => {
  const owner = boot();
  storedItems.set(EXT_A, 1);
  knobs.hasFile = true;
  approve(owner.id, MOVIE_A);
  const id = workId(MOVIE_A);

  const summary = await acquisition.runDueWork();
  assert.equal(summary.adopted, 1);
  assert.equal(probe(id).state, "imported");

  // Imported is terminal: the later pass schedules nothing for it.
  const laterPass = await acquisition.runDueWork(later());
  assert.equal(laterPass.considered, 0);
});

test("an adopted-with-file item notifies available exactly once", async () => {
  const owner = boot();
  const webhookBodies: string[] = [];
  const originalFetch = globalThis.fetch;
  const originalWebhook = process.env.VELVARR_DISCORD_WEBHOOK_URL;
  const webhookUrl =
    "https://discord.com/api/webhooks/1/synthetic-acquisition-token";
  process.env.VELVARR_DISCORD_WEBHOOK_URL = webhookUrl;
  globalThis.fetch = async (input, init) => {
    if (String(input) !== webhookUrl) return originalFetch(input, init);
    assert.equal(init?.method, "POST");
    assert.equal(init.redirect, "error");
    webhookBodies.push(String(init.body));
    return new Response(null, { status: 204 });
  };
  try {
    storedItems.set(EXT_A, 1);
    knobs.hasFile = true;
    approve(owner.id, MOVIE_A);
    await acquisition.runDueWork();
    // The intercept records each POST before the asynchronous fetch resolves.
    assert.equal(webhookBodies.length, 1);
    assert.ok(webhookBodies[0]!.includes("available"));

    await acquisition.runDueWork(later());
    assert.equal(webhookBodies.length, 1, "no second available notification");
  } finally {
    globalThis.fetch = originalFetch;
    if (originalWebhook === undefined)
      delete process.env.VELVARR_DISCORD_WEBHOOK_URL;
    else process.env.VELVARR_DISCORD_WEBHOOK_URL = originalWebhook;
  }
});

test("observations track monitoring, downloading, and imported", async () => {
  const owner = boot();
  approve(owner.id, MOVIE_A);
  const id = workId(MOVIE_A);
  await acquisition.runDueWork();
  assert.equal(postCount(), 1);

  const observed = await acquisition.runDueWork(later());
  assert.equal(observed.observed, 1);
  assert.equal(probe(id).state, "monitoring");

  knobs.inQueue = true;
  await acquisition.runDueWork(later());
  assert.equal(probe(id).state, "downloading");

  knobs.hasFile = true;
  await acquisition.runDueWork(later());
  assert.equal(probe(id).state, "imported");
  // Imported is terminal: no longer schedulable.
  assert.equal(
    storage.listDueAcquisitions(later(), 100).some((a) => a.id === id),
    false,
  );
});

test("an outage records a failed check without touching recorded state", async () => {
  const owner = boot();
  approve(owner.id, MOVIE_A);
  const id = workId(MOVIE_A);
  await acquisition.runDueWork();
  const before = probe(id);
  assert.ok(before.lastObservedAt);

  knobs.downAll = true;
  const summary = await acquisition.runDueWork(later());
  assert.equal(summary.unavailable, 1);
  const during = probe(id);
  assert.equal(during.state, "monitoring", "outage never rewrites state");
  assert.equal(
    during.lastObservedAt,
    before.lastObservedAt,
    "outage never overwrites the last successful observation",
  );
  assert.ok(during.lastError);

  knobs.downAll = false;
  await acquisition.runDueWork(later());
  const healed = probe(id);
  assert.equal(healed.state, "monitoring");
  assert.equal(healed.lastError, null);
  assert.ok(healed.lastObservedAt);
});

test("a queue-only outage keeps the in-flight state and names the failure", async () => {
  const owner = boot();
  approve(owner.id, MOVIE_A);
  const id = workId(MOVIE_A);
  await acquisition.runDueWork();
  knobs.inQueue = true;
  await acquisition.runDueWork(later());
  const before = probe(id);
  assert.equal(before.state, "downloading");

  // The movie lookup answers while the queue read 500s: a named failed
  // check — the row never silently reads as clean monitoring (VELV-379).
  knobs.queueStatus = 500;
  const summary = await acquisition.runDueWork(later());
  assert.equal(summary.unavailable, 1);
  const during = probe(id);
  assert.equal(
    during.state,
    "downloading",
    "queue outage never rewrites state",
  );
  assert.ok(during.lastError?.includes("Whisparr queue read failed"));
  assert.equal(
    during.lastObservedAt,
    before.lastObservedAt,
    "queue outage never overwrites the last successful observation",
  );
  assert.deepEqual(during.progress, before.progress);
  assert.ok(during.dueAt, "the row stays scheduled for a recheck");
  // The rendered acquisition line is degraded, never the "not a failure"
  // monitoring copy.
  assert.equal(
    acquisitionText(during),
    `Downloading — last check: ${during.lastError}`,
  );

  knobs.queueStatus = 0;
  await acquisition.runDueWork(later());
  const healed = probe(id);
  assert.equal(healed.state, "downloading");
  assert.equal(healed.lastError, null);
});

test("a revoked requester blocks dispatch; an eligible one proceeds", async () => {
  boot();
  approve(FRIEND_ID, MOVIE_A);
  approve(LOSER_ID, MOVIE_A);
  approve(LOSER_ID, MOVIE_B);
  assert.equal(storage.listDueAcquisitions(later(), 100).length, 2);

  storage.updateAccount(LOSER_ID, {
    enabled: false,
    role: "requester",
    libraryIds: [],
  });
  const summary = await acquisition.runDueWork();
  assert.equal(summary.delivered, 1, "eligible requester's approval proceeds");
  assert.equal(summary.blocked, 1, "revoked-only work does not dispatch");
  assert.equal(postCount(), 1);
  const blocked = probe(workId(MOVIE_B));
  assert.equal(blocked.state, "unsent");
  assert.ok(blocked.lastError?.includes("eligible requester"));

  storage.updateAccount(LOSER_ID, {
    enabled: true,
    role: "requester",
    libraryIds: [],
  });
  const healed = await acquisition.runDueWork(later());
  assert.equal(healed.delivered, 1, "re-admitted requester unblocks the work");
  assert.equal(postCount(), 2);
});

test("an uncertain row whose last requester withdraws never re-POSTs", async () => {
  boot();
  const request = storage.createRequest(FRIEND_ID, MOVIE_A);
  storage.decideRequest(
    storage.getAccount(OWNER.id) as Account,
    request.id,
    "approved",
  );
  const id = workId(MOVIE_A);

  // Outage before the POST: the row goes uncertain with nothing sent.
  knobs.downAll = true;
  const first = await acquisition.runDueWork();
  assert.equal(first.uncertain, 1);
  assert.equal(postCount(), 0);
  assert.equal(probe(id).state, "uncertain");

  // The last requester withdraws during the outage. Uncertain work is not
  // undispatched, so the shared row survives the cancellation.
  storage.cancelRequest(storage.getAccount(FRIEND_ID) as Account, request.id);
  assert.ok(probe(id), "uncertain work survives a cancellation");

  // Whisparr recovers: with no eligible requester left, reconciliation must
  // stay read-only — a fresh add would deliver media nobody asked for.
  knobs.downAll = false;
  const healed = await acquisition.runDueWork(later());
  assert.equal(healed.blocked, 1);
  assert.equal(postCount(), 0, "no POST after the last requester withdrew");
  const blocked = probe(id);
  assert.equal(blocked.state, "uncertain");
  assert.ok(blocked.lastError?.includes("eligible requester"));

  // A later approval for the identity re-arms the row: delivery resumes.
  approve(FRIEND_ID, MOVIE_A);
  const resumed = await acquisition.runDueWork(later());
  assert.equal(resumed.delivered, 1);
  assert.equal(postCount(), 1);
  assert.equal(probe(id).state, "monitoring");
});

test("a 401 from a rotated key stays uncertain; the fixed key delivers", async () => {
  const owner = boot();
  approve(owner.id, MOVIE_B);
  const id = workId(MOVIE_B);

  const good = config(true);
  storage.saveConfig({
    ...good,
    whisparr: { ...good.whisparr!, apiKey: "rotated-key" },
  });
  const first = await acquisition.runDueWork();
  assert.equal(first.failed, 0, "an auth fault is not a terminal failure");
  assert.equal(first.uncertain, 1);
  assert.equal(postCount(), 0);
  assert.equal(probe(id).state, "uncertain");

  storage.saveConfig(config(true));
  const healed = await acquisition.runDueWork(later());
  assert.equal(healed.delivered, 1, "the fixed key delivers the held work");
  assert.equal(postCount(), 1);
  assert.equal(probe(id).state, "monitoring");
});

test("a 404 from the pre-POST lookup stays uncertain; a healthy pass delivers", async () => {
  const owner = boot();
  approve(owner.id, MOVIE_C);
  const id = workId(MOVIE_C);

  // A reverse proxy whose backend is restarting answers 404 for the whole
  // API — including the stored-item lookup that precedes any POST. A
  // healthy Whisparr answers that lookup with a list, never 404, so the 404
  // is a routing fault, not proof the identity can never be delivered.
  knobs.findStatus = 404;
  const first = await acquisition.runDueWork();
  assert.equal(first.failed, 0, "a routing 404 is not a terminal failure");
  assert.equal(first.uncertain, 1);
  assert.equal(postCount(), 0, "no POST when the lookup cannot be read");
  assert.equal(probe(id).state, "uncertain");

  knobs.findStatus = 0;
  const healed = await acquisition.runDueWork(later());
  assert.equal(
    healed.delivered,
    1,
    "the recovered proxy delivers the held work",
  );
  assert.equal(postCount(), 1);
  assert.equal(probe(id).state, "monitoring");
});

test("delivery disabled stays honestly blocked, then resumes when enabled", async () => {
  const owner = boot();
  approve(owner.id, MOVIE_A);
  const id = workId(MOVIE_A);

  storage.saveConfig(config(false));
  const summary = await acquisition.runDueWork();
  assert.equal(summary.blocked, 1);
  assert.equal(summary.considered, 1);
  assert.equal(postCount(), 0, "disabled delivery never calls Whisparr");
  const blocked = probe(id);
  assert.equal(blocked.state, "unsent");
  assert.ok(blocked.lastError?.includes("delivery"));

  storage.saveConfig(config(true));
  const resumed = await acquisition.runDueWork(later());
  assert.equal(resumed.delivered, 1);
  assert.equal(postCount(), 1);
});

test("delivery disabled still observes sent work: downloading reaches imported", async () => {
  const owner = boot();
  approve(owner.id, MOVIE_A);
  const id = workId(MOVIE_A);

  // Sent while delivery was on; the work is downloading in the queue.
  await acquisition.runDueWork();
  knobs.inQueue = true;
  await acquisition.runDueWork(later());
  assert.equal(probe(id).state, "downloading");

  // Delivery off: no new adds, but observation of the sent work continues.
  storage.saveConfig(config(false));
  knobs.hasFile = true;
  const summary = await acquisition.runDueWork(later());
  assert.equal(summary.observed, 1);
  assert.equal(
    postCount(),
    1,
    "disabled delivery never adds, but observation ran",
  );
  assert.equal(probe(id).state, "imported");
});

test("delivery disabled still reconciles an uncertain row stored upstream", async () => {
  const owner = boot();
  approve(owner.id, MOVIE_A);
  const id = workId(MOVIE_A);

  // The add outcome was unknown and the row is uncertain; the identity
  // actually landed upstream.
  knobs.addStatus = 500;
  knobs.failFindAfterAdd = true;
  await acquisition.runDueWork();
  assert.equal(probe(id).state, "uncertain");
  knobs.addStatus = 201;
  knobs.failFindAfterAdd = false;
  storedItems.set(EXT_A, 1);

  // Delivery off: the exact-identity read reconciles the row, no POST.
  storage.saveConfig(config(false));
  const summary = await acquisition.runDueWork(later());
  assert.equal(summary.reconciled, 1);
  assert.equal(postCount(), 1, "reconciliation is a read, never an add");
  assert.equal(probe(id).state, "monitoring");
});

test("delivery disabled blocks an uncertain row that would need a fresh add", async () => {
  const owner = boot();
  approve(owner.id, MOVIE_A);
  const id = workId(MOVIE_A);

  // The pre-POST lookup 404s: nothing stored upstream, row uncertain.
  knobs.findStatus = 404;
  await acquisition.runDueWork();
  assert.equal(probe(id).state, "uncertain");
  assert.equal(postCount(), 0);
  knobs.findStatus = 0;

  // Delivery off and the identity is absent: reconciliation would dispatch,
  // so the row blocks on delivery instead of adding behind a disabled gate.
  storage.saveConfig(config(false));
  const summary = await acquisition.runDueWork(later());
  assert.equal(summary.blocked, 1);
  assert.equal(postCount(), 0, "disabled delivery never adds");
  const held = probe(id);
  assert.equal(held.state, "uncertain");
  assert.ok(held.lastError?.includes("delivery"));
});

test("no configuration at all performs zero external calls, state untouched", async () => {
  const owner = boot();
  approve(owner.id, MOVIE_A);
  const id = workId(MOVIE_A);

  // Remove the config row entirely: getConfig() now returns null.
  probeDb ??= new DatabaseSync(join(dir, "velvarr.sqlite"));
  probeDb.prepare("DELETE FROM config").run();

  const before = probe(id);
  const summary = await acquisition.runDueWork();
  // Due work is scoped to the configured instance; with no configured
  // instance there is no scope to list for and the worker considers nothing.
  // (Pre-scoping it enumerated rows of any identity and blocked each one.)
  assert.equal(summary.considered, 0);
  assert.equal(summary.blocked, 0);
  assert.equal(calls.length, 0, "unconfigured pass never touches Whisparr");
  const afterRow = probe(id);
  assert.equal(afterRow.state, before.state, "state untouched");
});

test("claim contention skips the item instead of double-sending", async () => {
  boot();
  approve(OWNER.id, MOVIE_A);
  approve(OWNER.id, MOVIE_B);
  const idA = workId(MOVIE_A);
  const idB = workId(MOVIE_B);

  // Deterministic dispatch order: due_at ties break by random UUID id, so
  // pin A as strictly the oldest due work. The first POST is always A's,
  // and the simulated concurrent claim of B lands while the worker has not
  // reached B — never against the worker's own live claim.
  probeDb ??= new DatabaseSync(join(dir, "velvarr.sqlite"));
  probeDb
    .prepare("UPDATE acquisitions SET due_at = due_at - 1000 WHERE id = ?")
    .run(idA);

  // A concurrent worker claims B the moment A's add is in flight. The
  // claim is taken once and its token kept, so a late second add can never
  // re-claim or throw inside the fixture handler.
  const concurrent: { claimToken: string | null } = { claimToken: null };
  onAdd = () => {
    if (concurrent.claimToken === null) {
      concurrent.claimToken = storage.claimAcquisition(idB).claimToken;
    }
  };
  const summary = await acquisition.runDueWork();
  assert.equal(summary.contention, 1);
  assert.equal(summary.delivered, 1);
  assert.equal(postCount(), 1, "contended work is not double-sent");
  assert.equal(probe(idA).state, "monitoring");
  // B was skipped untouched and is still held by the concurrent worker.
  assert.throws(
    () => storage.claimAcquisition(idB),
    (e: { code: string }) => e.code === "already_claimed",
  );
  if (concurrent.claimToken !== null) {
    storage.releaseAcquisitionClaim(idB, concurrent.claimToken);
  }
});

test("passes never overlap and the loop start/stop is exact", async (t) => {
  const owner = boot();
  approve(owner.id, MOVIE_A);

  // Hold the first POST open while a second pass is requested.
  const { promise, resolve } = Promise.withResolvers<void>();
  knobs.holdAdd = promise;
  const first = acquisition.runDueWork();
  const second = await acquisition.runDueWork();
  assert.equal(second.overlap, true, "overlapped pass is skipped, not queued");
  assert.equal(second.considered, 0);
  resolve();
  const done = await first;
  assert.equal(done.delivered, 1);
  assert.equal(postCount(), 1);

  // Periodic loop: one pass per tick, start is idempotent, stop is final.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  approve(owner.id, MOVIE_C);
  acquisition.startAcquisitionLoop();
  acquisition.startAcquisitionLoop();
  await t.mock.timers.tick(10_000);
  await until(() => postCount() === 2);
  assert.equal(
    postCount(),
    2,
    "loop ran exactly one pass despite double start",
  );

  acquisition.stopAcquisitionLoop();
  acquisition.stopAcquisitionLoop();
  await t.mock.timers.tick(300_000);
  await until(() => false);
  assert.equal(postCount(), 2, "stopped loop never passes again");
});

test("restart after an upstream-accepted add reconciles by identity without a second POST", async () => {
  const owner = boot();
  approve(owner.id, MOVIE_A);
  const id = workId(MOVIE_A);

  // Whisparr accepts the add, then the process dies before acknowledgement:
  // the durable attempt row is the last local evidence.
  const claim = storage.claimAcquisition(id);
  storage.beginSubmission(id, claim.claimToken);
  storedItems.set(EXT_A, 1);

  storage.recoverAbandonedWork();
  assert.equal(probe(id).state, "uncertain");

  const summary = await acquisition.runDueWork();
  assert.equal(summary.reconciled, 1);
  assert.equal(postCount(), 0, "reconciliation after a death never re-POSTs");
  const rec = probe(id);
  assert.equal(rec.state, "monitoring");
  assert.equal(rec.whisparrId, 1);
  assert.equal(rec.whisparrPath, "/data/whisparr/0f0f0f0f");
});

test("cancellation suppresses only undispatched work; sent and in-flight work survive", async () => {
  const owner = boot();

  // Accepted work: delivered, then its only request withdrawn.
  approve(owner.id, MOVIE_A);
  const idA = workId(MOVIE_A);
  await acquisition.runDueWork();
  assert.equal(probe(idA).state, "monitoring");

  // In-flight work: attempt persisted (submitting), no acknowledgement.
  approve(owner.id, MOVIE_B);
  const idB = workId(MOVIE_B);
  const claim = storage.claimAcquisition(idB);
  storage.beginSubmission(idB, claim.claimToken);
  assert.equal(probe(idB).state, "submitting");

  // Undispatched work: approved but never claimed or sent.
  approve(owner.id, MOVIE_C);
  const idC = workId(MOVIE_C);

  // Withdraw every request; each is the last active intent for its identity.
  for (const request of storage.listRequestPage(owner, {
    type: "all",
    status: "approved",
    sort: "recent",
    cursor: null,
    limit: 200,
  }).requests) {
    storage.cancelRequest(owner, request.id);
  }
  assert.equal(
    storage.getAcquisitionByReference(MOVIE_A)?.state,
    "monitoring",
    "accepted work is never deleted by a withdrawal",
  );
  assert.equal(
    storage.getAcquisitionByReference(MOVIE_B)?.state,
    "submitting",
    "in-flight work survives a withdrawal",
  );
  assert.equal(
    storage.getAcquisitionByReference(MOVIE_C),
    null,
    "the last withdrawal suppresses undispatched work",
  );
  assert.equal(
    storage.listDueAcquisitions(later(), 100).some((a) => a.id === idC),
    false,
  );

  // A re-request creates fresh work that dispatches like new.
  approve(owner.id, MOVIE_C);
  const freshId = workId(MOVIE_C);
  assert.notEqual(freshId, idC, "re-requested work is a fresh row");
  const before = postCount();
  const summary = await acquisition.runDueWork();
  assert.equal(summary.delivered, 1);
  assert.equal(postCount(), before + 1, "fresh work POSTs after suppression");
  assert.equal(probe(freshId).state, "monitoring");
});

test("declining the last pending request withdraws the undispatched row", async () => {
  const owner = boot();

  // A's request is approved: the shared acquisition row exists, undispatched.
  const requestA = storage.createRequest(owner.id, MOVIE_A);
  storage.decideRequest(owner, requestA.id, "approved");
  const idA = workId(MOVIE_A);

  // B's pending request keeps the row when A withdraws: B's intent is active.
  const requestB = storage.createRequest(FRIEND_ID, MOVIE_A);
  storage.cancelRequest(owner, requestA.id);
  assert.equal(
    storage.getAcquisitionByReference(MOVIE_A)?.state,
    "unsent",
    "B's pending intent keeps the undispatched row",
  );

  // Declining B leaves no active intent: the row must go, or every pass
  // retries it with "no eligible requester remains".
  storage.decideRequest(owner, requestB.id, "declined");
  assert.equal(
    storage.getAcquisitionByReference(MOVIE_A),
    null,
    "declining the last pending intent withdraws the undispatched row",
  );
  assert.equal(
    storage.listDueAcquisitions(later(), 100).some((a) => a.id === idA),
    false,
    "the withdrawn row is never scheduled again",
  );
});

test("a cancel landing between listing and gating skips the row instead of erroring", async (t) => {
  const owner = boot();
  approve(owner.id, MOVIE_A);
  const requestB = storage.createRequest(owner.id, MOVIE_B);
  storage.decideRequest(owner, requestB.id, "approved");
  const idA = workId(MOVIE_A);
  const idB = workId(MOVIE_B);

  // Deterministic dispatch order: A is strictly the oldest due work, so its
  // add POST is always first (see the contention test).
  probeDb ??= new DatabaseSync(join(dir, "velvarr.sqlite"));
  probeDb
    .prepare("UPDATE acquisitions SET due_at = due_at - 1000 WHERE id = ?")
    .run(idA);

  // The cancel lands while A's add is in flight: B's request is withdrawn
  // and its unsent row is deleted before the pass reaches B.
  const logged: string[] = [];
  const logError = t.mock.method(console, "error", (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  });
  onAdd = () => {
    storage.cancelRequest(owner, requestB.id);
  };

  const summary = await acquisition.runDueWork();
  assert.deepEqual(logged, [], "the pass logs nothing for a withdrawn row");
  assert.equal(summary.errors, 0, "a withdrawn row is a skip, not an error");
  assert.equal(summary.blocked, 0, "a withdrawn row is not counted blocked");
  assert.equal(summary.delivered, 1);
  assert.equal(storage.getAcquisition(idB), null, "the row stays withdrawn");
  assert.equal(probe(idA).state, "monitoring");
  logError.mock.restore();
});

test("changed facts persist; a proven absence is authoritative while an outage is not", async () => {
  const owner = boot();
  approve(owner.id, MOVIE_A);
  const id = workId(MOVIE_A);
  await acquisition.runDueWork();

  // Upstream path changed: the next observation must persist the new facts.
  knobs.pathOverride = "/data/whisparr/moved";
  let summary = await acquisition.runDueWork(later());
  assert.equal(summary.observed, 1);
  let rec = probe(id);
  assert.equal(
    rec.whisparrPath,
    "/data/whisparr/moved",
    "a changed path is persisted, never kept stale",
  );

  // Outage: an unknown check keeps facts and the last observation intact.
  const observedAt = rec.lastObservedAt;
  knobs.downAll = true;
  summary = await acquisition.runDueWork(later());
  assert.equal(summary.unavailable, 1);
  rec = probe(id);
  assert.equal(rec.whisparrPath, "/data/whisparr/moved");
  assert.equal(rec.lastObservedAt, observedAt);
  assert.equal(
    storage.hasAuthoritativeAbsence(rec),
    false,
    "an outage is never an authoritative absence",
  );

  // Proven absence: a successful lookup says the identity is gone.
  knobs.downAll = false;
  storedItems.delete(EXT_A);
  summary = await acquisition.runDueWork(later());
  assert.equal(summary.absent, 1);
  rec = probe(id);
  assert.equal(
    storage.hasAuthoritativeAbsence(rec),
    true,
    "a proven absence is authoritative",
  );
  assert.equal(rec.whisparrPath, null);
  assert.equal(rec.whisparrId, null);
  // VELV-18: absence is terminal — failed_permanent, history (the last real
  // observation) intact, never scheduled again.
  assert.equal(rec.state, "failed_permanent", "absence is terminal");
  assert.equal(rec.dueAt, null, "terminal rows are never scheduled");
  assert.equal(
    rec.lastObservedAt,
    observedAt,
    "absence never overwrites the last real observation",
  );
  const after = await acquisition.runDueWork(later());
  assert.equal(after.considered, 0, "an absent identity costs no more reads");
});

// --- shutdown ---------------------------------------------------------

test("shutdown past the grace window releases the claim, recovers the attempt, and stale writes land nowhere", async () => {
  const owner = boot();
  approve(owner.id, MOVIE_A);
  const id = workId(MOVIE_A);

  const { promise, resolve } = Promise.withResolvers<void>();
  knobs.holdAdd = promise;
  const pass = acquisition.runDueWork();
  await until(() => probe(id).attemptToken !== null);

  // Concurrent shutdown calls coalesce into one run.
  const s1 = acquisition.shutdownAcquisition(150);
  const s2 = acquisition.shutdownAcquisition(150);
  assert.equal(s1, s2, "concurrent shutdown calls share one run");
  assert.equal((await s1).forced, true, "grace expiry abandons the stuck pass");
  assert.equal(
    probe(id).claimToken,
    null,
    "claim released, never left for the next process to age out",
  );
  assert.equal(
    probe(id).state,
    "uncertain",
    "the half-written submitting attempt is boot-reconcilable",
  );
  // Unstick the pass: it now holds stale tokens and must write nothing.
  resolve();
  const summary = await pass;
  assert.equal(summary.errors, 1, "the stale write surfaces as a caught error");
  assert.equal(postCount(), 1, "no re-POST after recovery");
  assert.equal(probe(id).claimToken, null);
  assert.equal(probe(id).state, "uncertain");
  // A sequential second shutdown after the pass settled is safe and
  // reports nothing forced.
  assert.equal((await acquisition.shutdownAcquisition(50)).forced, false);
});

test("shutdown lets an in-flight pass finish inside the grace window", async () => {
  const owner = boot();
  approve(owner.id, MOVIE_B);
  const id = workId(MOVIE_B);

  const { promise, resolve } = Promise.withResolvers<void>();
  knobs.holdAdd = promise;
  const pass = acquisition.runDueWork();
  await until(() => postCount() === 1);
  const shutdown = acquisition.shutdownAcquisition(5_000);
  resolve();
  assert.equal((await shutdown).forced, false);
  assert.equal((await pass).delivered, 1);
  assert.equal(
    probe(id).state,
    "monitoring",
    "completed pass resolves its own attempt; nothing stranded",
  );
  assert.equal(postCount(), 1);
});

test("after shutdown the loop schedules no further passes until restarted", async (t) => {
  const owner = boot();
  approve(owner.id, MOVIE_C);

  t.mock.timers.enable({ apis: ["setTimeout"] });
  acquisition.startAcquisitionLoop();
  await t.mock.timers.tick(5);
  await until(() => postCount() === 1);

  assert.equal((await acquisition.shutdownAcquisition(1_000)).forced, false);
  await t.mock.timers.tick(600_000);
  await until(() => false);
  assert.equal(postCount(), 1, "shutdown stopped all scheduling");

  // A fresh cycle after shutdown works (dev hot reload, next boot).
  approve(owner.id, MOVIE_A);
  acquisition.startAcquisitionLoop();
  await t.mock.timers.tick(5);
  await until(() => postCount() === 2);
  assert.equal(postCount(), 2, "the restarted loop posts again");
  // Settle the pass before mock timers are torn down: its response handling
  // needs real I/O turns, and an unsettled pass wedges passInFlight.
  await until(() => false);
  acquisition.stopAcquisitionLoop();
});

test("server-start hook registers idempotent SIGTERM/SIGINT handlers", async () => {
  freshDb(); // nothing due: the hook's immediate pass is a no-op
  // register() is Node-runtime gated; the test process pretends to be the
  // server runtime for this call and restores the env after.
  process.env.NEXT_RUNTIME = "nodejs";
  const beforeTerm = process.listenerCount("SIGTERM");
  const beforeInt = process.listenerCount("SIGINT");
  await register();
  assert.equal(process.listenerCount("SIGTERM"), beforeTerm + 1);
  assert.equal(process.listenerCount("SIGINT"), beforeInt + 1);
  await register(); // once-per-process guard: no double handlers
  assert.equal(process.listenerCount("SIGTERM"), beforeTerm + 1);
  assert.equal(process.listenerCount("SIGINT"), beforeInt + 1);
  delete process.env.NEXT_RUNTIME;
});

test("the installed SIGTERM handler shuts the loop down and exits 0", async (t) => {
  freshDb(); // nothing due: shutdown has no in-flight pass to wait for
  // Self-sufficient under --test-name-pattern: the once-per-process guard
  // makes this register() a no-op when the test above already registered.
  process.env.NEXT_RUNTIME = "nodejs";
  await register();
  delete process.env.NEXT_RUNTIME;
  const handler = process.listeners("SIGTERM").at(-1);
  assert.ok(handler, "register() installed the SIGTERM handler");
  const exit = t.mock.method(process, "exit", () => undefined as never);
  const logged: unknown[][] = [];
  const realConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args);
  };
  try {
    handler("SIGTERM");
    // shutdownAcquisition resolves before the handler exits; the recorded
    // exit(0) plus no grace-expiry line is the graceful path, not the
    // forced one (both exit 0, so only the log tells them apart).
    await until(() => exit.mock.calls.length > 0);
    assert.deepEqual(exit.mock.calls[0]?.arguments, [0]);
    assert.ok(
      !logged.some((a) => String(a[0]).includes("shutdown grace expired")),
      "shutdown completed inside the grace window",
    );
  } finally {
    console.error = realConsoleError;
  }
});

// --- notifier ---------------------------------------------------------

test("notifier fires exactly once per real transition and carries no credential", async () => {
  const owner = boot();
  const webhookBodies: string[] = [];
  const originalFetch = globalThis.fetch;
  const originalWebhook = process.env.VELVARR_DISCORD_WEBHOOK_URL;
  const webhookUrl =
    "https://discord.com/api/webhooks/1/synthetic-acquisition-token";
  process.env.VELVARR_DISCORD_WEBHOOK_URL = webhookUrl;
  globalThis.fetch = async (input, init) => {
    if (String(input) !== webhookUrl) return originalFetch(input, init);
    assert.equal(init?.method, "POST");
    assert.equal(init.redirect, "error");
    webhookBodies.push(String(init.body));
    return new Response(null, { status: 204 });
  };
  try {
    approve(owner.id, MOVIE_A);
    const delivered = await acquisition.runDueWork();
    assert.equal(delivered.delivered, 1);
    // The intercept records each POST before the asynchronous fetch resolves.
    assert.equal(webhookBodies.length, 1, "one notification for the add");

    const steady = await acquisition.runDueWork(later());
    assert.equal(steady.observed, 1, "steady monitoring recheck");

    knobs.inQueue = true;
    await acquisition.runDueWork(later());

    knobs.hasFile = true;
    await acquisition.runDueWork(later());
    assert.equal(
      webhookBodies.length,
      2,
      "exactly one notification per real transition",
    );

    const all = webhookBodies.join("\n");
    assert.ok(all.includes(EXT_A), "identity-only message names the media");
    assert.ok(!all.includes(KEY), "webhook body carries no Whisparr key");
    assert.ok(
      !all.includes("jf-owner-token"),
      "webhook body carries no session token",
    );
  } finally {
    globalThis.fetch = originalFetch;
    if (originalWebhook === undefined)
      delete process.env.VELVARR_DISCORD_WEBHOOK_URL;
    else process.env.VELVARR_DISCORD_WEBHOOK_URL = originalWebhook;
  }
});

test("a hanging or rejecting notifier neither fails nor delays the pass", async () => {
  const owner = boot();
  let mode: "hang" | "reject" = "hang";
  const originalFetch = globalThis.fetch;
  const originalWebhook = process.env.VELVARR_DISCORD_WEBHOOK_URL;
  const webhookUrl =
    "https://discord.com/api/webhooks/1/synthetic-acquisition-token";
  const attempts: ("hang" | "reject")[] = [];
  const hanging = Promise.withResolvers<Response>();
  process.env.VELVARR_DISCORD_WEBHOOK_URL = webhookUrl;
  globalThis.fetch = async (input, init) => {
    if (String(input) !== webhookUrl) return originalFetch(input, init);
    assert.equal(init?.method, "POST");
    assert.equal(init.redirect, "error");
    attempts.push(mode);
    if (mode === "hang") return hanging.promise;
    return new Response("{}", { status: 500 });
  };
  try {
    approve(owner.id, MOVIE_A);
    const start = Date.now();
    const first = await acquisition.runDueWork();
    const elapsed = Date.now() - start;
    assert.equal(first.delivered, 1, "hung notifier never fails the work");
    assert.ok(
      elapsed < 2_000,
      `hung notifier must not delay the pass (${elapsed}ms)`,
    );
    assert.deepEqual(
      attempts,
      ["hang"],
      "the hung webhook receives a real attempt",
    );

    mode = "reject";
    approve(owner.id, MOVIE_B);
    const second = await acquisition.runDueWork();
    assert.equal(
      second.delivered,
      1,
      "rejecting notifier never fails the work",
    );
    assert.deepEqual(
      attempts,
      ["hang", "reject"],
      "both webhook paths receive an attempt",
    );
  } finally {
    hanging.resolve(new Response(null, { status: 204 }));
    globalThis.fetch = originalFetch;
    if (originalWebhook === undefined)
      delete process.env.VELVARR_DISCORD_WEBHOOK_URL;
    else process.env.VELVARR_DISCORD_WEBHOOK_URL = originalWebhook;
  }
});
