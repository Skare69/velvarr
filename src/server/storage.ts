import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  randomUUID,
} from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  statSync,
} from "node:fs";
import path from "node:path";
import {
  DatabaseSync,
  type SQLInputValue,
  type StatementSync,
} from "node:sqlite";
import type {
  Account,
  AttemptOutcome,
  AcquisitionObservation,
  AcquisitionRecord,
  AcquisitionState,
  CatalogCredit,
  CatalogDetail,
  CatalogKind,
  CatalogProvider,
  CatalogRecord,
  CatalogReference,
  CatalogTagSelection,
  ContentPreferences,
  DiscoverShelfId,
  ExternalLink,
  ExternalUser,
  IntegrationConfig,
  MediaKind,
  MediaReference,
  PerformerFollow,
  RequestAcquisition,
  RequestDecision,
  RequestRecord,
  Role,
  Session,
  SessionGrant,
} from "../lib/contracts.ts";
import { AppError } from "./http.ts";
import {
  isJudgmentProvider,
  isOllamaModel,
  isProseChatModel,
} from "../lib/contracts.ts";
import { DISCOVER_SHELVES, normalizeFacetName } from "../lib/contracts.ts";
import type {
  RequestSort,
  RequestStatusFilter,
  RequestTypeFilter,
} from "../lib/decisions.ts";
import { parseDiscordWebhook } from "../lib/discord-settings.ts";

// Schema identity: application_id spells 'VLVR', user_version is the schema version.
const APP_ID = 0x564c5652;
const SCHEMA_VERSION = 23;
// ponytail: fixed 7-day session TTL; make it an env knob only if an operator asks.
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const BUSY_TIMEOUT_MS = 5000;
const ROLES: readonly Role[] = ["admin", "moderator", "requester"];
// ponytail: fixed 60s recheck delay after failed/unknown outcomes; a backoff
// policy is worth adding only when the reconciliation loop exists to tune.
const RECHECK_DELAY_MS = 60_000;
// ponytail: fixed 10-minute staleness ceiling — ten missed 60s recheck passes
// before a fact counts as aged; retune only alongside RECHECK_DELAY_MS.
const STALE_OBSERVATION_MS = 10 * 60_000;
const PROVIDERS: readonly CatalogProvider[] = ["tpdb", "stashdb"];
const MEDIA_KINDS: readonly MediaKind[] = ["movie", "scene"];
const CATALOG_KINDS: readonly CatalogKind[] = [
  "movie",
  "scene",
  "performer",
  "studio",
];
const OBSERVED_STATES = ["monitoring", "downloading", "imported"] as const;
const SCHEDULABLE_STATES = [
  "unsent",
  "uncertain",
  "monitoring",
  "downloading",
  "failed",
] as const;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type AccountRow = {
  id: string;
  name: string;
  role: string;
  enabled: number;
  library_ids: string;
  is_owner: number;
  auto_approve: number;
  prose_search: number;
  merge_duplicates: number;
  hidden_tags: string;
  discover_order: string;
  created_at: number;
};
type SessionJoinRow = AccountRow & {
  jellyfin_token: Buffer;
  expires_at: number;
};
type CatalogRow = {
  id: string;
  provider: string;
  kind: string;
  external_id: string;
  title: string;
  created_at: number;
  updated_at: number;
};
type RequestRow = {
  id: string;
  account_id: string;
  provider: string;
  kind: string;
  external_id: string;
  decision: string;
  created_at: number;
  decided_at: number | null;
};
type PerformerFollowRow = {
  id: string;
  account_id: string;
  provider: string;
  external_id: string;
  name: string;
  image_url: string | null;
  created_at: number;
  linked_provider: string | null;
  linked_external_id: string | null;
};
type AcquisitionRow = {
  id: string;
  instance_id: string;
  provider: string;
  kind: string;
  external_id: string;
  state: string;
  claim_token: string | null;
  attempt_token: string | null;
  claimed_at: number | null;
  attempt_at: number | null;
  due_at: number | null;
  submitted_at: number | null;
  last_observed_at: number | null;
  last_error_at: number | null;
  last_error: string | null;
  whisparr_id: number | null;
  whisparr_path: string | null;
  whisparr_title: string | null;
  whisparr_monitored: number | null;
  whisparr_progress: number | null;
  whisparr_timeleft: string | null;
  created_at: number;
  updated_at: number;
};
type Statements = {
  hasConfig: StatementSync;
  ownerExists: StatementSync;
  getConfig: StatementSync;
  insertConfig: StatementSync;
  updateConfig: StatementSync;
  insertAccount: StatementSync;
  updateAccountName: StatementSync;
  updateAccountGrants: StatementSync;
  getAccount: StatementSync;
  listAccounts: StatementSync;
  listAccountNames: StatementSync;
  insertSession: StatementSync;
  getSession: StatementSync;
  deleteSession: StatementSync;
  deleteAccountSessions: StatementSync;
  deleteExpiredSessions: StatementSync;
  insertCatalog: StatementSync;
  updateCatalogTitle: StatementSync;
  getCatalogById: StatementSync;
  getCatalogByRef: StatementSync;
  insertRequest: StatementSync;
  getRequest: StatementSync;
  listAllRequests: StatementSync;
  // Request pages are built from fixed fragments; one prepared statement per shape.
  requestPages: Map<string, StatementSync>;
  getActiveRequest: StatementSync;
  listActiveIntents: StatementSync;
  countPending: StatementSync;
  countAccountPending: StatementSync;
  decideRequest: StatementSync;
  cancelOwnRequest: StatementSync;
  countActiveRequestsExcept: StatementSync;
  listActiveRequestsForIdentity: StatementSync;
  countRequestsByAccount: StatementSync;
  hasEligibleRequester: StatementSync;
  hasApprovedRequest: StatementSync;
  insertAcquisition: StatementSync;
  insertCarriedImported: StatementSync;
  repairImportedFacts: StatementSync;
  getAcquisition: StatementSync;
  getAcquisitionByIdentity: StatementSync;
  listAcquisitionStates: StatementSync;
  latestAcquisitionForReference: StatementSync;
  listDueAcquisitions: StatementSync;
  claimAcquisition: StatementSync;
  beginSubmission: StatementSync;
  completeSubmissionAccepted: StatementSync;
  completeSubmissionUncertain: StatementSync;
  completeSubmissionFailed: StatementSync;
  completeSubmissionFailedPermanent: StatementSync;
  requeueBlocked: StatementSync;
  reactivateFailedPermanent: StatementSync;
  recordObservation: StatementSync;
  recordObservationError: StatementSync;
  recordAbsence: StatementSync;
  withdrawUndispatched: StatementSync;
  releaseClaim: StatementSync;
  recoverSubmitting: StatementSync;
  releaseAllClaims: StatementSync;
  insertPerformerFollow: StatementSync;
  getPerformerFollow: StatementSync;
  listPerformerFollows: StatementSync;
  countPerformerFollows: StatementSync;
  listPerformerFollowsByProvider: StatementSync;
  getPerformerFollowByRef: StatementSync;
  updatePerformerFollowLink: StatementSync;
  getPerformerFollowLinkedTo: StatementSync;
  deletePerformerFollow: StatementSync;
  deletePerformerFollowsLinkedTo: StatementSync;
  getPreferences: StatementSync;
  updatePreferences: StatementSync;
  getDiscoverCache: StatementSync;
  putDiscoverCache: StatementSync;
  pruneDiscoverCache: StatementSync;
  capDiscoverCache: StatementSync;
  clearDiscoverCache: StatementSync;
  insertMovieMerge: StatementSync;
  deleteMovieMerge: StatementSync;
  getMovieMerge: StatementSync;
  listMovieMergesForPrimary: StatementSync;
  listAllMovieMerges: StatementSync;
  putTpdbMergeSubmission: StatementSync;
  getTpdbMergeSubmission: StatementSync;
  reserveTpdbMergeSubmission: StatementSync;
  releaseTpdbMergeSubmission: StatementSync;
  stampTpdbMergeSubmissionScene: StatementSync;
};

const MIGRATIONS: Record<number, string> = {
  1: `
    CREATE TABLE config (
      id INTEGER PRIMARY KEY CHECK (id = 0),
      data BLOB NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE accounts (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('admin', 'moderator', 'requester')),
      enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
      library_ids TEXT NOT NULL CHECK (json_valid(library_ids)),
      is_owner INTEGER NOT NULL CHECK (is_owner IN (0, 1)),
      created_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX accounts_single_owner ON accounts (is_owner) WHERE is_owner = 1;
    CREATE TABLE sessions (
      token_hash TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
      jellyfin_token BLOB NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL CHECK (expires_at > 0)
    );
    CREATE INDEX sessions_account ON sessions (account_id);
  `,
  2: `
    ALTER TABLE accounts ADD COLUMN auto_approve INTEGER NOT NULL DEFAULT 0
      CHECK (auto_approve IN (0, 1));
    CREATE TABLE catalog_identities (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL CHECK (provider IN ('tpdb', 'stashdb')),
      kind TEXT NOT NULL CHECK (kind IN ('movie', 'scene', 'performer')),
      external_id TEXT NOT NULL,
      title TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX catalog_identities_ref
      ON catalog_identities (provider, kind, external_id);
    CREATE TABLE requests (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
      provider TEXT NOT NULL CHECK (provider IN ('tpdb', 'stashdb')),
      kind TEXT NOT NULL CHECK (kind IN ('movie', 'scene')),
      external_id TEXT NOT NULL,
      decision TEXT NOT NULL
        CHECK (decision IN ('pending', 'approved', 'declined', 'cancelled')),
      created_at INTEGER NOT NULL,
      decided_at INTEGER
    );
    CREATE UNIQUE INDEX requests_active_intent
      ON requests (account_id, provider, kind, external_id)
      WHERE decision IN ('pending', 'approved');
    CREATE TABLE acquisitions (
      id TEXT PRIMARY KEY,
      instance_id TEXT NOT NULL,
      provider TEXT NOT NULL CHECK (provider IN ('tpdb', 'stashdb')),
      kind TEXT NOT NULL CHECK (kind IN ('movie', 'scene')),
      external_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK (
        state IN (
          'unsent', 'submitting', 'uncertain', 'monitoring',
          'downloading', 'imported', 'failed', 'blocked'
        )
      ),
      claim_token TEXT,
      attempt_token TEXT,
      claimed_at INTEGER,
      attempt_at INTEGER,
      due_at INTEGER,
      submitted_at INTEGER,
      last_observed_at INTEGER,
      last_error_at INTEGER,
      last_error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX acquisitions_identity
      ON acquisitions (instance_id, provider, kind, external_id);
    CREATE INDEX acquisitions_due ON acquisitions (due_at);
  `,
  3: `
    ALTER TABLE acquisitions ADD COLUMN whisparr_id INTEGER;
    ALTER TABLE acquisitions ADD COLUMN whisparr_path TEXT;
    ALTER TABLE acquisitions ADD COLUMN whisparr_title TEXT;
  `,
  4: `
    -- SQLite cannot alter a CHECK constraint: rebuild the table with the
    -- studio kind admitted, preserving every row and the unique identity index.
    CREATE TABLE catalog_identities_new (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL CHECK (provider IN ('tpdb', 'stashdb')),
      kind TEXT NOT NULL CHECK (kind IN ('movie', 'scene', 'performer', 'studio')),
      external_id TEXT NOT NULL,
      title TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    INSERT INTO catalog_identities_new
      SELECT id, provider, kind, external_id, title, created_at, updated_at
      FROM catalog_identities;
    DROP TABLE catalog_identities;
    ALTER TABLE catalog_identities_new RENAME TO catalog_identities;
    CREATE UNIQUE INDEX catalog_identities_ref
      ON catalog_identities (provider, kind, external_id);
  `,
  5: `
    ALTER TABLE accounts ADD COLUMN can_remove INTEGER NOT NULL DEFAULT 0
      CHECK (can_remove IN (0, 1));
  `,
  6: `
    CREATE TABLE performer_follows (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
      provider TEXT NOT NULL CHECK (provider IN ('tpdb', 'stashdb')),
      external_id TEXT NOT NULL,
      name TEXT NOT NULL,
      image_url TEXT,
      created_at INTEGER NOT NULL
    );
    -- One follow per account per performer.
    CREATE UNIQUE INDEX performer_follows_account
      ON performer_follows (account_id, provider, external_id);
    CREATE INDEX performer_follows_newest
      ON performer_follows (account_id, created_at DESC);
  `,
  7: `
    ALTER TABLE acquisitions ADD COLUMN whisparr_monitored INTEGER;
    ALTER TABLE acquisitions ADD COLUMN whisparr_progress INTEGER;
    ALTER TABLE acquisitions ADD COLUMN whisparr_timeleft TEXT;
  `,
  8: `
    -- A followed performer is one identity across both metadata sources; the
    -- pair is stored, not re-derived, so unfollowing never needs a provider
    -- read. Nullable: a performer with no published counterpart link, and
    -- every row followed before this migration, has none.
    ALTER TABLE performer_follows ADD COLUMN linked_provider TEXT;
    ALTER TABLE performer_follows ADD COLUMN linked_external_id TEXT;
  `,
  9: `
    -- Personal hidden tags: one JSON column per account, empty by default.
    -- ponytail: a column, not a per-row table; a tag-table join only pays
    -- for itself if SQL-side filtering ever beats filtering in the service.
    ALTER TABLE accounts ADD COLUMN hidden_tags TEXT NOT NULL DEFAULT '[]'
      CHECK (json_valid(hidden_tags));
  `,
  10: `
    -- Personal discover carousel order: one JSON column per account, empty
    -- by default. Empty means the default order; the app validates that
    -- entries are distinct registered shelf ids, so the CHECK stays at the
    -- json_valid level like hidden_tags.
    ALTER TABLE accounts ADD COLUMN discover_order TEXT NOT NULL DEFAULT '[]'
      CHECK (json_valid(discover_order));
  `,
  11: `
    DROP TABLE IF EXISTS removal_audit;
    DROP TABLE IF EXISTS removal_executions;
    DROP TABLE IF EXISTS removal_requests;
  `,
  12: `
    CREATE TABLE discover_cache (
      key TEXT PRIMARY KEY,
      payload TEXT NOT NULL,
      fetched_at INTEGER NOT NULL
    );
  `,
  13: `
    -- Additive: SQLite cannot alter a CHECK constraint, so rebuild the table
    -- with the terminal failed_permanent state admitted. Existing 'failed'
    -- rows keep their state and recheck cadence; nothing is rewritten.
    CREATE TABLE acquisitions_new (
      id TEXT PRIMARY KEY,
      instance_id TEXT NOT NULL,
      provider TEXT NOT NULL CHECK (provider IN ('tpdb', 'stashdb')),
      kind TEXT NOT NULL CHECK (kind IN ('movie', 'scene')),
      external_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK (
        state IN (
          'unsent', 'submitting', 'uncertain', 'monitoring',
          'downloading', 'imported', 'failed', 'failed_permanent', 'blocked'
        )
      ),
      claim_token TEXT,
      attempt_token TEXT,
      claimed_at INTEGER,
      attempt_at INTEGER,
      due_at INTEGER,
      submitted_at INTEGER,
      last_observed_at INTEGER,
      last_error_at INTEGER,
      last_error TEXT,
      whisparr_id INTEGER,
      whisparr_path TEXT,
      whisparr_title TEXT,
      whisparr_monitored INTEGER,
      whisparr_progress INTEGER,
      whisparr_timeleft TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    INSERT INTO acquisitions_new
      SELECT id, instance_id, provider, kind, external_id, state, claim_token,
             attempt_token, claimed_at, attempt_at, due_at, submitted_at,
             last_observed_at, last_error_at, last_error, whisparr_id,
             whisparr_path, whisparr_title, whisparr_monitored,
             whisparr_progress, whisparr_timeleft, created_at, updated_at
      FROM acquisitions;
    DROP TABLE acquisitions;
    ALTER TABLE acquisitions_new RENAME TO acquisitions;
    CREATE UNIQUE INDEX acquisitions_identity
      ON acquisitions (instance_id, provider, kind, external_id);
    CREATE INDEX acquisitions_due ON acquisitions (due_at);
  `,
  14: `
    -- Additive: indexes for keyset request pages (both sort keys, all rows
    -- and per account) and for the per-account pending count. The sort-key
    -- expressions match listRequestPage's text exactly, or SQLite skips them.
    CREATE INDEX requests_created ON requests (created_at, id);
    CREATE INDEX requests_account_created ON requests (account_id, created_at, id);
    CREATE INDEX requests_modified
      ON requests (MAX(created_at, COALESCE(decided_at, 0)), id);
    CREATE INDEX requests_account_modified
      ON requests (account_id, MAX(created_at, COALESCE(decided_at, 0)), id);
    CREATE INDEX requests_pending ON requests (account_id) WHERE decision = 'pending';
  `,
  15: `
    -- Additive: the natural-language search grant. Existing accounts start
    -- without it; administrators use the search without a grant.
    ALTER TABLE accounts ADD COLUMN prose_search INTEGER NOT NULL DEFAULT 0
      CHECK (prose_search IN (0, 1));
  `,
  16: `
    -- Fold provider ids to lowercase at rest, deleting nothing. Ids are
    -- hex UUIDs and before the write path normalized them, one title could
    -- hold two rows differing only in case: requests_active_intent and
    -- acquisitions_identity compare case-sensitively, so both spellings
    -- cannot fold at once. Cancellation and the eligibility checks match
    -- ids exactly across accounts and instances, so a partial fold would
    -- break the links: the fold decides per identity
    -- (provider, kind, lower(external_id)) over both tables together.
    -- One spelling across every request and acquisition row of the
    -- identity: every row folds. Two or more spellings: every row keeps
    -- its spelling for a manual repair, and the migration logs them at
    -- startup (warnLeftMixedIds). The snapshot below fixes the pre-fold
    -- picture so both updates read the same spellings. The operator chose
    -- this over cancelling requests and deleting acquisition rows
    -- (VELV-233, 2026-11-20): an upgrade must not lose history.
    CREATE TEMP TABLE migration16_spellings AS
      SELECT provider, kind, external_id FROM requests
      UNION ALL
      SELECT provider, kind, external_id FROM acquisitions;
    UPDATE requests SET external_id = lower(external_id)
    WHERE external_id != lower(external_id)
      AND NOT EXISTS (
        SELECT 1 FROM migration16_spellings m
        WHERE m.provider = requests.provider
          AND m.kind = requests.kind
          AND lower(m.external_id) = lower(requests.external_id)
          AND m.external_id != requests.external_id
      );
    UPDATE acquisitions SET external_id = lower(external_id)
    WHERE external_id != lower(external_id)
      AND NOT EXISTS (
        SELECT 1 FROM migration16_spellings m
        WHERE m.provider = acquisitions.provider
          AND m.kind = acquisitions.kind
          AND lower(m.external_id) = lower(acquisitions.external_id)
          AND m.external_id != acquisitions.external_id
      );
    DROP TABLE migration16_spellings;
  `,
  17: `
    -- Additive: the per-account "merge duplicates" grant and the
    -- Velvarr-wide movie merge links. Ids are stored lowercase (migration
    -- 16's fold rule). primary_id is never itself a merged_id (no chains):
    -- recordMovieMerge enforces that invariant before it inserts.
    ALTER TABLE accounts ADD COLUMN merge_duplicates INTEGER NOT NULL DEFAULT 0
      CHECK (merge_duplicates IN (0, 1));
    CREATE TABLE movie_merges (
      merged_id TEXT PRIMARY KEY,
      primary_id TEXT NOT NULL,
      created_by TEXT NOT NULL REFERENCES accounts (id),
      created_at INTEGER NOT NULL
    );
    CREATE INDEX movie_merges_primary ON movie_merges (primary_id);
  `,
  18: `
    -- Additive: TPDB merge submissions that TPDB confirmed, so the
    -- duplicate check shows "submitted" after a reload instead of the form.
    -- Ids are lowercase; one row per direction, and a resubmit replaces it.
    CREATE TABLE tpdb_merge_submissions (
      source_id TEXT NOT NULL,
      target_id TEXT NOT NULL,
      submitted_by TEXT NOT NULL REFERENCES accounts (id),
      submitted_at INTEGER NOT NULL,
      message TEXT,
      PRIMARY KEY (source_id, target_id)
    );
  `,
  19: `
    -- Additive: the submission's exit state at write time. 'confirmed'
    -- rows are merges TPDB acknowledged; 'unknown' rows are submits whose
    -- form POST left without TPDB's word, so the duplicate check keeps the
    -- form locked instead of offering a blind resubmit. Rows written by
    -- migration 18 and earlier were stored only after TPDB confirmed, so
    -- 'confirmed' is the honest default.
    ALTER TABLE tpdb_merge_submissions
      ADD COLUMN state TEXT NOT NULL DEFAULT 'confirmed';
  `,
  20: `
    -- Additive: the canonical pair key that closes the concurrent-submit
    -- race. New rows carry the sorted id pair in pair_key, and the UNIQUE
    -- index turns the insert itself into the reservation: of two
    -- simultaneous submits for one pair — same or opposite direction —
    -- exactly one reaches TPDB's form. Rows written before migration 20
    -- keep pair_key NULL (UNIQUE ignores NULL), and the either-direction
    -- read still locks those pairs. A pair the old race doubled (one row
    -- per direction) backfills nothing: dropping or rewriting a row is a
    -- destructive migration, so the twin rows stay frozen and readable.
    ALTER TABLE tpdb_merge_submissions ADD COLUMN pair_key TEXT;
    UPDATE tpdb_merge_submissions SET pair_key =
      CASE WHEN source_id < target_id
        THEN source_id || '|' || target_id
        ELSE target_id || '|' || source_id
      END
    WHERE NOT EXISTS (
      SELECT 1 FROM tpdb_merge_submissions twin
      WHERE twin.source_id = tpdb_merge_submissions.target_id
        AND twin.target_id = tpdb_merge_submissions.source_id
    );
    CREATE UNIQUE INDEX tpdb_merge_submissions_pair
      ON tpdb_merge_submissions (pair_key);
  `,
  21: `
    -- Additive: indexer releases get their own table, never catalog
    -- identity — a release has no TPDB/StashDB id, only an opaque key.
    -- The intent row is written before any network call, so a hold exists
    -- before Whisparr sees anything. A grabbing row a crash leaves behind
    -- is recovered to 'unknown' at boot, never re-sent blindly. The hold
    -- indexes make the database the arbiter of exactly-one-send: one
    -- active intent per account per release, and one hold of a release in
    -- grabbing/grabbed/unknown across every account.
    CREATE TABLE release_requests (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
      release_key TEXT NOT NULL,
      guid TEXT NOT NULL,
      indexer_id INTEGER,
      indexer TEXT NOT NULL,
      title TEXT NOT NULL,
      size INTEGER,
      status TEXT NOT NULL CHECK (
        status IN (
          'pending', 'approved', 'grabbing', 'grabbed', 'rejected',
          'failed', 'unknown', 'declined', 'cancelled'
        )
      ),
      detail TEXT,
      auto_approved INTEGER NOT NULL DEFAULT 0 CHECK (auto_approved IN (0, 1)),
      decided_by TEXT REFERENCES accounts (id) ON DELETE SET NULL,
      created_at INTEGER NOT NULL,
      decided_at INTEGER,
      attempt_at INTEGER,
      updated_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX release_requests_active_intent
      ON release_requests (account_id, release_key)
      WHERE status IN ('pending', 'approved', 'grabbing', 'grabbed', 'unknown');
    CREATE UNIQUE INDEX release_requests_one_grab
      ON release_requests (release_key)
      WHERE status IN ('grabbing', 'grabbed', 'unknown');
    CREATE INDEX release_requests_account_created
      ON release_requests (account_id, created_at);
    CREATE INDEX release_requests_status_created
      ON release_requests (status, created_at);
  `,
  22: `
    -- Additive: release-grab facts for the Transmission target (VELV-413).
    -- info_hash is the torrent's identity, recorded before the add is sent,
    -- so an add whose outcome Transmission did not prove settles by asking
    -- about the hash alone, and a cancelled row never records one. target
    -- names the send's grab target ('whisparr' | 'transmission') so wording
    -- and unknown resolution follow it; rows decided before this change
    -- keep null and their Whisparr meaning. transfer_state/percent/error
    -- carry the live transfer state last observed on a listing — the last
    -- recorded state stands whenever Transmission stops answering. All
    -- nullable: no table rebuild, no data rewrite, no hard stop.
    ALTER TABLE release_requests ADD COLUMN info_hash TEXT;
    ALTER TABLE release_requests ADD COLUMN target TEXT;
    ALTER TABLE release_requests ADD COLUMN transfer_state TEXT;
    ALTER TABLE release_requests ADD COLUMN transfer_percent INTEGER;
    ALTER TABLE release_requests ADD COLUMN transfer_error TEXT;
  `,
  23: `
    -- Additive: the numeric TPDB id the merge form actually received,
    -- recorded beside the UUID pair so an operator can audit what was
    -- sent. The merge target lookup no longer accepts a
    -- FlareSolverr-fetched body (VELV-410). A submit that ends on a row —
    -- a confirmed outcome or an unknown lock — carries the id when its
    -- form POST left; a submit TPDB refused releases its row entirely,
    -- and rows decided before this change keep NULL.
    ALTER TABLE tpdb_merge_submissions
      ADD COLUMN resolved_scene_id INTEGER;
  `,
};

let db: DatabaseSync | null = null;
let stmts: Statements | null = null;

// The database holds encrypted credentials and sessions, so keep it owner-only;
// SQLite gives the -wal/-shm files the same mode as the main file.
function restrictDatabaseFiles(file: string): void {
  closeSync(openSync(file, "a", 0o600));
  if (process.platform === "win32") return;
  for (const f of [file, `${file}-wal`, `${file}-shm`]) {
    try {
      if (existsSync(f) && statSync(f).mode & 0o077) chmodSync(f, 0o600);
    } catch (e) {
      console.warn(
        `velvarr: could not restrict permissions on ${f}: ${(e as Error).message}`,
      );
    }
  }
}

function open(): DatabaseSync {
  if (db) return db;
  const dir = process.env.VELVARR_DATA_DIR || "./data";
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, "velvarr.sqlite");
  restrictDatabaseFiles(file);
  const d = new DatabaseSync(file);
  try {
    d.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    d.exec("PRAGMA journal_mode = WAL");
    d.exec("PRAGMA foreign_keys = ON");
    d.exec("PRAGMA synchronous = NORMAL");
    validateAndMigrate(d);
  } catch (e) {
    // Refuse foreign/future databases without holding the file handle open.
    try {
      d.close();
    } catch {
      // already closed
    }
    throw e;
  }
  db = d;
  return d;
}

// Shared handle for sibling modules (release requests): one open, migrated
// database per process.
export function database(): DatabaseSync {
  return open();
}

function hasUserTables(d: DatabaseSync): boolean {
  const row = d
    .prepare(
      "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    )
    .get() as { n: number };
  return row.n > 0;
}

/** Migration 16 keeps rows whose folded id collides with another row, so a
 * legacy database can hold one title under two spellings. Name them at
 * migration time: those identities are degraded until repaired by hand. */
function warnLeftMixedIds(d: DatabaseSync): void {
  const rows = d
    .prepare(
      `SELECT 'request' AS origin, provider, kind, external_id
         FROM requests WHERE external_id != lower(external_id)
       UNION ALL
       SELECT 'acquisition' AS origin, provider, kind, external_id
         FROM acquisitions WHERE external_id != lower(external_id)`,
    )
    .all() as {
    origin: string;
    provider: string;
    kind: string;
    external_id: string;
  }[];
  if (rows.length === 0) return;
  const listed = rows
    .map((r) => `${r.origin} ${r.provider}/${r.kind} ${r.external_id}`)
    .join(", ");
  console.warn(
    `velvarr: migration 16 left ${rows.length} row(s) with a case-duplicate provider id untouched for manual repair: ${listed}`,
  );
}

function validateAndMigrate(d: DatabaseSync): void {
  const appId = (
    d.prepare("PRAGMA application_id").get() as { application_id: number }
  ).application_id;
  const version = (
    d.prepare("PRAGMA user_version").get() as { user_version: number }
  ).user_version;
  if (appId === APP_ID) {
    if (version > SCHEMA_VERSION) {
      throw new AppError(
        500,
        "future_database",
        "database was created by a newer Velvarr version",
      );
    }
  } else if (appId === 0) {
    if (hasUserTables(d)) {
      throw new AppError(
        500,
        "foreign_database",
        "database file is not a Velvarr database",
      );
    }
    d.exec(`PRAGMA application_id = ${APP_ID}`);
  } else {
    throw new AppError(
      500,
      "foreign_database",
      "database file is not a Velvarr database",
    );
  }
  for (let v = version + 1; v <= SCHEMA_VERSION; v++) {
    const migration = MIGRATIONS[v];
    if (migration === undefined) {
      throw new AppError(
        500,
        "missing_migration",
        `no migration for schema version ${v}`,
      );
    }
    d.exec("BEGIN IMMEDIATE");
    try {
      d.exec(migration);
      d.exec(`PRAGMA user_version = ${v}`);
      d.exec("COMMIT");
    } catch (e) {
      // DDL is transactional in SQLite: roll back every statement of this
      // migration, then surface one explicit error instead of a raw driver
      // error that could echo arbitrary SQL around.
      try {
        d.exec("ROLLBACK");
      } catch {
        // already rolled back / no transaction
      }
      const failure = new AppError(
        500,
        "migration_failed",
        `schema migration to version ${v} failed; the database is left unchanged at version ${v - 1}`,
      );
      failure.cause = e;
      throw failure;
    }
    if (v === 16) warnLeftMixedIds(d);
  }
}

function S(): Statements {
  if (!stmts) {
    const d = open();
    stmts = {
      hasConfig: d.prepare("SELECT id FROM config WHERE id = 0"),
      ownerExists: d.prepare("SELECT id FROM accounts WHERE is_owner = 1"),
      getConfig: d.prepare("SELECT data FROM config WHERE id = 0"),
      insertConfig: d.prepare(
        "INSERT INTO config (id, data, updated_at) VALUES (0, ?, ?)",
      ),
      updateConfig: d.prepare(
        "UPDATE config SET data = ?, updated_at = ? WHERE id = 0",
      ),
      insertAccount: d.prepare(
        "INSERT INTO accounts (id, name, role, enabled, library_ids, is_owner, auto_approve, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?)",
      ),
      updateAccountName: d.prepare("UPDATE accounts SET name = ? WHERE id = ?"),
      updateAccountGrants: d.prepare(
        "UPDATE accounts SET enabled = ?, role = ?, library_ids = ?, auto_approve = ?, prose_search = ?, merge_duplicates = ? WHERE id = ?",
      ),
      getAccount: d.prepare("SELECT * FROM accounts WHERE id = ?"),
      listAccounts: d.prepare(
        "SELECT * FROM accounts ORDER BY created_at ASC, id ASC",
      ),
      listAccountNames: d.prepare("SELECT name FROM accounts"),
      insertSession: d.prepare(
        "INSERT INTO sessions (token_hash, account_id, jellyfin_token, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
      ),
      getSession: d.prepare(
        "SELECT a.*, s.jellyfin_token, s.expires_at FROM sessions s JOIN accounts a ON a.id = s.account_id WHERE s.token_hash = ?",
      ),
      deleteSession: d.prepare("DELETE FROM sessions WHERE token_hash = ?"),
      deleteAccountSessions: d.prepare(
        "DELETE FROM sessions WHERE account_id = ?",
      ),
      deleteExpiredSessions: d.prepare(
        "DELETE FROM sessions WHERE expires_at <= ?",
      ),
      insertCatalog: d.prepare(
        "INSERT INTO catalog_identities (id, provider, kind, external_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ),
      updateCatalogTitle: d.prepare(
        "UPDATE catalog_identities SET title = ?, updated_at = ? WHERE id = ?",
      ),
      getCatalogById: d.prepare(
        "SELECT * FROM catalog_identities WHERE id = ?",
      ),
      getCatalogByRef: d.prepare(
        "SELECT * FROM catalog_identities WHERE provider = ? AND kind = ? AND external_id = ?",
      ),
      insertRequest: d.prepare(
        "INSERT INTO requests (id, account_id, provider, kind, external_id, decision, created_at, decided_at) VALUES (?, ?, ?, ?, ?, 'pending', ?, NULL)",
      ),
      getRequest: d.prepare("SELECT * FROM requests WHERE id = ?"),
      listAllRequests: d.prepare(
        "SELECT * FROM requests ORDER BY created_at DESC, id DESC",
      ),
      requestPages: new Map(),
      // Ids compare case-insensitively, as the catalog lookup always did: the
      // bulk route stores provider ids unchanged, and some are uppercase.
      getActiveRequest: d.prepare(
        "SELECT * FROM requests WHERE account_id = ? AND provider = ? AND kind = ? AND external_id = ? COLLATE NOCASE AND decision IN ('pending', 'approved') ORDER BY created_at DESC, id DESC LIMIT 1",
      ),
      listActiveIntents: d.prepare(
        "SELECT provider, kind, external_id FROM requests WHERE account_id = ? AND decision IN ('pending', 'approved')",
      ),
      countPending: d.prepare(
        "SELECT COUNT(*) AS n FROM requests WHERE decision = 'pending'",
      ),
      countAccountPending: d.prepare(
        "SELECT COUNT(*) AS n FROM requests WHERE account_id = ? AND decision = 'pending'",
      ),
      decideRequest: d.prepare(
        "UPDATE requests SET decision = ?, decided_at = ? WHERE id = ? AND decision = 'pending'",
      ),
      cancelOwnRequest: d.prepare(
        "UPDATE requests SET decision = 'cancelled', decided_at = ? WHERE id = ? AND decision IN ('pending', 'approved')",
      ),
      countActiveRequestsExcept: d.prepare(
        "SELECT COUNT(*) AS n FROM requests WHERE provider = ? AND kind = ? AND external_id = ? AND decision IN ('pending', 'approved') AND id != ?",
      ),
      listActiveRequestsForIdentity: d.prepare(
        "SELECT id, external_id, created_at FROM requests WHERE provider = ? AND kind = ? AND external_id = ? AND decision IN ('pending', 'approved') AND id != ?",
      ),
      countRequestsByAccount: d.prepare(
        "SELECT account_id, COUNT(*) AS n FROM requests GROUP BY account_id",
      ),
      hasEligibleRequester: d.prepare(
        "SELECT EXISTS (SELECT 1 FROM requests r JOIN accounts a ON a.id = r.account_id AND a.enabled = 1 WHERE r.provider = ? AND r.kind = ? AND r.external_id = ? AND r.decision = 'approved') AS eligible",
      ),
      // Approved intent regardless of account state: eligibility is a
      // dispatch-time gate, so a fork must not depend on it.
      hasApprovedRequest: d.prepare(
        "SELECT EXISTS (SELECT 1 FROM requests WHERE provider = ? AND kind = ? AND external_id = ? AND decision = 'approved') AS approved",
      ),
      insertAcquisition: d.prepare(
        "INSERT OR IGNORE INTO acquisitions (id, instance_id, provider, kind, external_id, state, due_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ),
      // An imported row carried to a new identity keeps its observed facts;
      // due_at stays NULL so the row is never scheduled again.
      insertCarriedImported: d.prepare(
        `INSERT OR IGNORE INTO acquisitions
           (id, instance_id, provider, kind, external_id, state, due_at,
            created_at, updated_at, last_observed_at, whisparr_id, whisparr_path,
            whisparr_title, whisparr_monitored, whisparr_progress, whisparr_timeleft)
         VALUES (?, ?, ?, ?, ?, 'imported', NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ),
      // Heals imported rows carried without their observed facts: only rows
      // with no last observation are touched, so the run is idempotent.
      // Scoped to the current identity: healing a retired row would stamp it
      // with the boot time, making it latestAcquisitionForReference and
      // hijacking the next URL change's carry with stale facts. The facts
      // come from the newest observed imported row of a retired identity for
      // the same media.
      repairImportedFacts: d.prepare(
        `UPDATE acquisitions SET
           last_observed_at = src.last_observed_at,
           whisparr_id = src.whisparr_id,
           whisparr_path = src.whisparr_path,
           whisparr_title = src.whisparr_title,
           whisparr_monitored = src.whisparr_monitored,
           whisparr_progress = src.whisparr_progress,
           whisparr_timeleft = src.whisparr_timeleft,
           updated_at = ?
         FROM (
           SELECT instance_id, provider, kind, external_id,
                  last_observed_at, whisparr_id, whisparr_path, whisparr_title,
                  whisparr_monitored, whisparr_progress, whisparr_timeleft,
                  ROW_NUMBER() OVER (
                    PARTITION BY provider, kind, external_id
                    ORDER BY updated_at DESC, id DESC
                  ) AS rn
           FROM acquisitions
           WHERE state = 'imported' AND last_observed_at IS NOT NULL
         ) AS src
         WHERE acquisitions.state = 'imported'
           AND acquisitions.last_observed_at IS NULL
           AND acquisitions.instance_id = ?
           AND acquisitions.provider = src.provider
           AND acquisitions.kind = src.kind
           AND acquisitions.external_id = src.external_id
           AND acquisitions.instance_id <> src.instance_id
           AND src.rn = 1`,
      ),
      getAcquisition: d.prepare("SELECT * FROM acquisitions WHERE id = ?"),
      getAcquisitionByIdentity: d.prepare(
        "SELECT * FROM acquisitions WHERE instance_id = ? AND provider = ? AND kind = ? AND external_id = ?",
      ),
      listAcquisitionStates: d.prepare(
        "SELECT provider, kind, external_id, state FROM acquisitions WHERE instance_id = ?",
      ),
      latestAcquisitionForReference: d.prepare(
        "SELECT * FROM acquisitions WHERE provider = ? AND kind = ? AND external_id = ? ORDER BY updated_at DESC, id DESC LIMIT 1",
      ),
      listDueAcquisitions: d.prepare(
        `SELECT * FROM acquisitions
         WHERE instance_id = ?
           AND state IN (${SCHEDULABLE_STATES.map(() => "?").join(", ")})
           AND due_at IS NOT NULL AND due_at <= ? AND claim_token IS NULL
         ORDER BY due_at ASC, id ASC LIMIT ?`,
      ),
      claimAcquisition: d.prepare(
        "UPDATE acquisitions SET claim_token = ?, claimed_at = ?, updated_at = ? WHERE id = ? AND claim_token IS NULL",
      ),
      beginSubmission: d.prepare(
        "UPDATE acquisitions SET state = 'submitting', attempt_token = ?, attempt_at = ?, updated_at = ? WHERE id = ? AND claim_token = ? AND state IN ('unsent', 'uncertain')",
      ),
      completeSubmissionAccepted: d.prepare(
        "UPDATE acquisitions SET state = 'monitoring', submitted_at = ?, due_at = ?, attempt_token = NULL, last_error = NULL, last_error_at = NULL, updated_at = ? WHERE id = ? AND claim_token = ? AND attempt_token = ?",
      ),
      completeSubmissionUncertain: d.prepare(
        "UPDATE acquisitions SET state = 'uncertain', attempt_token = NULL, due_at = ?, last_error = ?, last_error_at = ?, updated_at = ? WHERE id = ? AND claim_token = ? AND attempt_token = ?",
      ),
      completeSubmissionFailed: d.prepare(
        "UPDATE acquisitions SET state = 'failed', attempt_token = NULL, due_at = ?, last_error = ?, last_error_at = ?, updated_at = ? WHERE id = ? AND claim_token = ? AND attempt_token = ?",
      ),
      // Terminal: due_at stays NULL, so listDueAcquisitions never re-lists
      // the row and observe() never costs another Whisparr read.
      completeSubmissionFailedPermanent: d.prepare(
        "UPDATE acquisitions SET state = 'failed_permanent', attempt_token = NULL, due_at = NULL, last_error = ?, last_error_at = ?, updated_at = ? WHERE id = ? AND claim_token = ? AND attempt_token = ?",
      ),
      requeueBlocked: d.prepare(
        "UPDATE acquisitions SET state = 'unsent', due_at = ?, updated_at = ? WHERE instance_id = ? AND state = 'blocked' AND claim_token IS NULL",
      ),
      // VELV-210: a terminal failed row is never revisited by a pass (due_at
      // NULL), so a fresh approval of the same identity is the recovery. Only
      // the terminal state is rescheduled; live work is never touched.
      // VELV-234: a row that reached failed_permanent via recordAbsence may
      // still carry submitted_at from an earlier accepted submission. A
      // proven absence means Whisparr no longer holds the item, so the
      // reactivated row is undispatched work again: the stale submission
      // must be cleared with the dispatch residue, or withdrawUndispatched
      // (which requires submitted_at IS NULL) can never remove it and the
      // row wedges as unsent forever.
      reactivateFailedPermanent: d.prepare(
        "UPDATE acquisitions SET state = ?, due_at = ?, submitted_at = NULL, attempt_token = NULL, last_error = NULL, last_error_at = NULL, updated_at = ? WHERE id = ? AND state = 'failed_permanent' AND claim_token IS NULL",
      ),
      recordObservation: d.prepare(
        `UPDATE acquisitions SET state = ?, last_observed_at = ?, due_at = ?,
           whisparr_id = COALESCE(?, whisparr_id),
           whisparr_path = COALESCE(?, whisparr_path),
           whisparr_title = COALESCE(?, whisparr_title),
           whisparr_monitored = COALESCE(?, whisparr_monitored),
           whisparr_progress = ?, whisparr_timeleft = ?,
           last_error = NULL, last_error_at = NULL, updated_at = ?
         WHERE id = ? AND (? IS NULL OR claim_token = ?)`,
      ),
      recordObservationError: d.prepare(
        "UPDATE acquisitions SET last_error = ?, last_error_at = ?, due_at = ?, updated_at = ? WHERE id = ? AND (? IS NULL OR claim_token = ?)",
      ),
      recordAbsence: d.prepare(
        `UPDATE acquisitions SET
           state = 'failed_permanent',
           last_error = CASE WHEN state = 'failed' THEN last_error ELSE ? END,
           last_error_at = CASE WHEN state = 'failed' THEN last_error_at ELSE ? END,
           due_at = NULL,
           whisparr_id = NULL, whisparr_path = NULL, whisparr_title = NULL,
           whisparr_monitored = NULL,
           whisparr_progress = NULL, whisparr_timeleft = NULL, updated_at = ?
         WHERE id = ? AND (? IS NULL OR claim_token = ?)`,
      ),
      withdrawUndispatched: d.prepare(
        "DELETE FROM acquisitions WHERE id = ? AND state IN ('unsent', 'blocked') AND claim_token IS NULL AND attempt_token IS NULL AND submitted_at IS NULL",
      ),
      releaseClaim: d.prepare(
        "UPDATE acquisitions SET claim_token = NULL, claimed_at = NULL, updated_at = ? WHERE id = ? AND claim_token = ?",
      ),
      recoverSubmitting: d.prepare(
        "UPDATE acquisitions SET state = 'uncertain', due_at = ?, last_error = COALESCE(last_error, 'submission outcome unknown after restart'), last_error_at = ?, updated_at = ? WHERE state = 'submitting'",
      ),
      releaseAllClaims: d.prepare(
        "UPDATE acquisitions SET claim_token = NULL, claimed_at = NULL, updated_at = ? WHERE claim_token IS NOT NULL",
      ),
      insertPerformerFollow: d.prepare(
        "INSERT INTO performer_follows (id, account_id, provider, external_id, name, image_url, created_at, linked_provider, linked_external_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ),
      getPerformerFollow: d.prepare(
        "SELECT * FROM performer_follows WHERE id = ?",
      ),
      listPerformerFollows: d.prepare(
        "SELECT * FROM performer_follows WHERE account_id = ? ORDER BY created_at DESC, id DESC",
      ),
      countPerformerFollows: d.prepare(
        "SELECT COUNT(*) AS n FROM performer_follows WHERE account_id = ?",
      ),
      listPerformerFollowsByProvider: d.prepare(
        "SELECT * FROM performer_follows WHERE account_id = ? AND provider = ? ORDER BY created_at DESC, id DESC LIMIT ?",
      ),
      getPerformerFollowByRef: d.prepare(
        "SELECT * FROM performer_follows WHERE account_id = ? AND provider = ? AND external_id = ?",
      ),
      updatePerformerFollowLink: d.prepare(
        "UPDATE performer_follows SET linked_provider = ?, linked_external_id = ? WHERE account_id = ? AND provider = ? AND external_id = ?",
      ),
      getPerformerFollowLinkedTo: d.prepare(
        "SELECT * FROM performer_follows WHERE account_id = ? AND linked_provider = ? AND linked_external_id = ?",
      ),
      deletePerformerFollow: d.prepare(
        "DELETE FROM performer_follows WHERE account_id = ? AND provider = ? AND external_id = ?",
      ),
      deletePerformerFollowsLinkedTo: d.prepare(
        "DELETE FROM performer_follows WHERE account_id = ? AND linked_provider = ? AND linked_external_id = ?",
      ),
      getPreferences: d.prepare(
        "SELECT hidden_tags, discover_order FROM accounts WHERE id = ?",
      ),
      updatePreferences: d.prepare(
        "UPDATE accounts SET hidden_tags = ?, discover_order = ? WHERE id = ?",
      ),
      getDiscoverCache: d.prepare(
        "SELECT payload, fetched_at FROM discover_cache WHERE key = ?",
      ),
      putDiscoverCache: d.prepare(
        "INSERT OR REPLACE INTO discover_cache (key, payload, fetched_at) VALUES (?, ?, ?)",
      ),
      pruneDiscoverCache: d.prepare(
        "DELETE FROM discover_cache WHERE fetched_at < ?",
      ),
      capDiscoverCache: d.prepare(
        "DELETE FROM discover_cache WHERE key NOT IN (SELECT key FROM discover_cache ORDER BY fetched_at DESC, key DESC LIMIT ?)",
      ),
      clearDiscoverCache: d.prepare("DELETE FROM discover_cache"),
      insertMovieMerge: d.prepare(
        "INSERT INTO movie_merges (merged_id, primary_id, created_by, created_at) VALUES (?, ?, ?, ?)",
      ),
      deleteMovieMerge: d.prepare(
        "DELETE FROM movie_merges WHERE merged_id = ?",
      ),
      getMovieMerge: d.prepare(
        "SELECT merged_id, primary_id, created_by, created_at FROM movie_merges WHERE merged_id = ?",
      ),
      listMovieMergesForPrimary: d.prepare(
        "SELECT merged_id FROM movie_merges WHERE primary_id = ? ORDER BY merged_id",
      ),
      listAllMovieMerges: d.prepare("SELECT merged_id FROM movie_merges"),
      putTpdbMergeSubmission: d.prepare(
        "INSERT INTO tpdb_merge_submissions (source_id, target_id, submitted_by, submitted_at, message, state, resolved_scene_id, pair_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (source_id, target_id) DO UPDATE SET submitted_by = excluded.submitted_by, submitted_at = excluded.submitted_at, message = excluded.message, state = excluded.state, resolved_scene_id = excluded.resolved_scene_id, pair_key = excluded.pair_key",
      ),
      getTpdbMergeSubmission: d.prepare(
        "SELECT source_id, submitted_at, message, state FROM tpdb_merge_submissions WHERE (source_id = ? AND target_id = ?) OR (source_id = ? AND target_id = ?) ORDER BY submitted_at DESC LIMIT 1",
      ),
      reserveTpdbMergeSubmission: d.prepare(
        "INSERT INTO tpdb_merge_submissions (source_id, target_id, submitted_by, submitted_at, message, state, pair_key) VALUES (?, ?, ?, ?, NULL, 'unknown', ?)",
      ),
      releaseTpdbMergeSubmission: d.prepare(
        "DELETE FROM tpdb_merge_submissions WHERE (source_id = ? AND target_id = ?) OR (source_id = ? AND target_id = ?)",
      ),
      stampTpdbMergeSubmissionScene: d.prepare(
        "UPDATE tpdb_merge_submissions SET resolved_scene_id = ? WHERE (source_id = ? AND target_id = ?) OR (source_id = ? AND target_id = ?)",
      ),
    };
  }
  return stmts;
}

function inTransaction<T>(d: DatabaseSync, fn: () => T): T {
  d.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    d.exec("COMMIT");
    return result;
  } catch (e) {
    try {
      d.exec("ROLLBACK");
    } catch {
      // already rolled back / no transaction
    }
    throw e;
  }
}

// Transaction wrapper for sibling modules that hold no DatabaseSync of
// their own.
export function transaction<T>(fn: () => T): T {
  return inTransaction(open(), fn);
}

export function loadKey(): Buffer {
  const raw = process.env.VELVARR_SECRET_KEY;
  if (!raw || !/^[0-9a-fA-F]{64}$/.test(raw)) {
    throw new AppError(
      500,
      "secret_key_invalid",
      "VELVARR_SECRET_KEY must be exactly 64 hex characters",
    );
  }
  return Buffer.from(raw, "hex");
}

function encryptString(key: Buffer, plaintext: string): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ct]);
}

function decryptString(key: Buffer, blob: Buffer): string {
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, blob.subarray(0, 12));
    decipher.setAuthTag(blob.subarray(12, 28));
    return Buffer.concat([
      decipher.update(blob.subarray(28)),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    throw new AppError(
      500,
      "secret_key_mismatch",
      "stored secrets cannot be decrypted with the configured VELVARR_SECRET_KEY",
    );
  }
}

// Keyed with VELVARR_SECRET_KEY (CodeQL js/insufficient-password-hash): the
// raw token is 256 bits of randomBytes output, so a salt would add nothing;
// the key instead removes the offline-verify path for a database-only leak.
// Rotating the key therefore invalidates every issued session (re-login).
function hashToken(raw: string): string {
  return createHmac("sha256", loadKey()).update(raw, "utf8").digest("hex");
}

function rowToAccount(row: AccountRow): Account {
  return {
    id: row.id,
    name: row.name,
    role: row.role as Role,
    enabled: row.enabled === 1,
    libraryIds: JSON.parse(row.library_ids) as string[],
    isOwner: row.is_owner === 1,
    autoApprove: row.auto_approve === 1,
    proseSearch: row.prose_search === 1,
    mergeDuplicates: row.merge_duplicates === 1,
    joinedAt: row.created_at,
  };
}

function nonemptyString(v: unknown, max: number): v is string {
  return typeof v === "string" && v.length > 0 && v.length <= max;
}

function isHttpUrl(v: unknown): v is string {
  if (!nonemptyString(v, 2048)) return false;
  try {
    const u = new URL(v);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

// Catalog payloads come from providers, so the compile-time shapes are
// re-checked at runtime with real typeof/isArray predicates before persisting.
function validCatalogRef(
  r: CatalogReference | undefined,
  kinds: readonly CatalogKind[],
): boolean {
  return (
    !!r &&
    PROVIDERS.includes(r.provider) &&
    kinds.includes(r.kind) &&
    typeof r.id === "string" &&
    UUID_RE.test(r.id)
  );
}

function validLink(l: ExternalLink): boolean {
  return (
    !!l &&
    isHttpUrl(l.url) &&
    (l.label === undefined || nonemptyString(l.label, 200))
  );
}

function validLinks(links: ExternalLink[] | undefined): boolean {
  return (
    links === undefined || (Array.isArray(links) && links.every(validLink))
  );
}

function validCredit(c: CatalogCredit): boolean {
  return (
    !!c &&
    validCatalogRef(c.reference, CATALOG_KINDS) &&
    nonemptyString(c.name, 500) &&
    (c.imageUrl === undefined || isHttpUrl(c.imageUrl)) &&
    validLinks(c.links)
  );
}
// Provider payloads are re-validated at runtime before anything persists.
function assertCatalogDetail(detail: CatalogDetail): void {
  const d: CatalogDetail | undefined = detail;
  if (
    !d ||
    !validCatalogRef(d.reference, CATALOG_KINDS) ||
    !nonemptyString(d.title, 1000) ||
    (d.description !== undefined && !nonemptyString(d.description, 10_000)) ||
    (d.releaseDate !== undefined &&
      (!nonemptyString(d.releaseDate, 10) ||
        !/^\d{4}-\d{2}-\d{2}$/.test(d.releaseDate))) ||
    (d.durationSeconds !== undefined &&
      (!Number.isInteger(d.durationSeconds) || d.durationSeconds < 1)) ||
    (d.imageUrl !== undefined && !isHttpUrl(d.imageUrl)) ||
    (d.sourceUrl !== undefined && !isHttpUrl(d.sourceUrl)) ||
    (d.studio !== undefined &&
      (!d.studio ||
        !nonemptyString(d.studio.name, 500) ||
        (d.studio.reference !== undefined &&
          !validCatalogRef(d.studio.reference, CATALOG_KINDS)))) ||
    !Array.isArray(d.credits) ||
    !d.credits.every(validCredit) ||
    !Array.isArray(d.tags) ||
    !d.tags.every(
      (t) => !!t && nonemptyString(t.id, 500) && nonemptyString(t.name, 500),
    ) ||
    !Array.isArray(d.related) ||
    !d.related.every((r) => validCatalogRef(r, CATALOG_KINDS)) ||
    !validLinks(d.links) ||
    !Array.isArray(d.aliases) ||
    !d.aliases.every((a) => nonemptyString(a, 500))
  ) {
    throw new AppError(
      400,
      "invalid_catalog_detail",
      "catalog detail is incomplete or malformed",
    );
  }
}

function assertMediaReference(ref: MediaReference): void {
  if (!validCatalogRef(ref, MEDIA_KINDS)) {
    throw new AppError(400, "invalid_reference", "media reference is invalid");
  }
}

function assertConfigShape(config: IntegrationConfig): void {
  const j = config?.jellyfin;
  if (
    !j ||
    typeof j.url !== "string" ||
    !j.url ||
    typeof j.externalUrl !== "string" ||
    typeof j.apiKey !== "string" ||
    !j.apiKey ||
    typeof j.serverId !== "string" ||
    !/^[0-9a-f]{32}$/.test(j.serverId) ||
    !Array.isArray(j.libraryIds) ||
    j.libraryIds.some((l) => typeof l !== "string" || !/^[0-9a-f]{32}$/.test(l))
  ) {
    throw new AppError(
      400,
      "invalid_config",
      "integration configuration is incomplete",
    );
  }
  if (config.whisparr !== undefined) {
    const w = config.whisparr;
    if (
      typeof w.url !== "string" ||
      !w.url ||
      typeof w.apiKey !== "string" ||
      !w.apiKey ||
      (w.instanceId !== undefined && !UUID_RE.test(w.instanceId))
    ) {
      throw new AppError(
        400,
        "invalid_config",
        "Whisparr configuration is incomplete",
      );
    }
    const d = w.delivery;
    if (
      d !== undefined &&
      (typeof d.enabled !== "boolean" ||
        typeof d.rootFolderPath !== "string" ||
        !Number.isInteger(d.qualityProfileId) ||
        d.qualityProfileId < 1 ||
        typeof d.searchOnAdd !== "boolean" ||
        (d.enabled && !d.rootFolderPath))
    ) {
      throw new AppError(
        400,
        "invalid_config",
        "Whisparr delivery settings are incomplete",
      );
    }
    const m = w.pathMappings;
    if (
      m !== undefined &&
      (!Array.isArray(m) ||
        m.some(
          (p) =>
            !p ||
            typeof p.whisparrPrefix !== "string" ||
            !p.whisparrPrefix ||
            typeof p.jellyfinPrefix !== "string" ||
            !p.jellyfinPrefix,
        ))
    ) {
      throw new AppError(
        400,
        "invalid_config",
        "Whisparr path mappings are incomplete",
      );
    }
  }
  if (config.prowlarr !== undefined) {
    const p = config.prowlarr;
    if (
      typeof p.url !== "string" ||
      !p.url ||
      typeof p.apiKey !== "string" ||
      !p.apiKey
    ) {
      throw new AppError(
        400,
        "invalid_config",
        "Prowlarr configuration is incomplete",
      );
    }
  }
  if (config.transmission !== undefined) {
    const t = config.transmission;
    // The URL is validated as a base URL when it is saved (routes/admin.ts);
    // storage checks only the stored shape. Credentials are printable ASCII
    // without spaces, like every stored secret.
    if (
      typeof t !== "object" ||
      t === null ||
      Array.isArray(t) ||
      typeof t.url !== "string" ||
      !t.url ||
      typeof t.downloadDir !== "string" ||
      !t.downloadDir ||
      t.downloadDir.length > 1024 ||
      /[\u0000-\u001f\u007f]/.test(t.downloadDir) ||
      (t.username !== undefined &&
        (typeof t.username !== "string" ||
          t.username.length > 128 ||
          !/^[\x21-\x7E]*$/.test(t.username))) ||
      (t.password !== undefined &&
        (typeof t.password !== "string" ||
          t.password.length > 512 ||
          !/^[\x21-\x7E]*$/.test(t.password)))
    ) {
      throw new AppError(
        400,
        "invalid_config",
        "Transmission configuration is incomplete",
      );
    }
  }
  if (config.discord !== undefined) {
    const d = config.discord;
    if (
      typeof d !== "object" ||
      d === null ||
      Array.isArray(d) ||
      (d.webhookUrl !== undefined &&
        (typeof d.webhookUrl !== "string" ||
          !parseDiscordWebhook(d.webhookUrl))) ||
      (d.includeTitles !== undefined && typeof d.includeTitles !== "boolean")
    ) {
      throw new AppError(
        400,
        "invalid_config",
        "Discord configuration is invalid",
      );
    }
  }
  if (config.providers !== undefined) {
    const p = config.providers;
    const credentialOk = (v: unknown, max: number) =>
      v === undefined ||
      (typeof v === "string" &&
        v !== "" &&
        v.length <= max &&
        /^[\x21-\x7E]+$/.test(v));
    if (
      typeof p !== "object" ||
      p === null ||
      !credentialOk(p.tpdbApiToken, 1024) ||
      !credentialOk(p.stashdbApiKey, 512) ||
      (p.judgmentProvider !== undefined &&
        !isJudgmentProvider(p.judgmentProvider)) ||
      (p.ollamaUrl !== undefined &&
        (typeof p.ollamaUrl !== "string" ||
          !p.ollamaUrl ||
          p.ollamaUrl.length > 2048)) ||
      (p.ollamaModel !== undefined && !isOllamaModel(p.ollamaModel)) ||
      (p.proseChatEnabled !== undefined &&
        typeof p.proseChatEnabled !== "boolean") ||
      (p.proseChatUrl !== undefined &&
        (typeof p.proseChatUrl !== "string" ||
          !p.proseChatUrl ||
          p.proseChatUrl.length > 2048)) ||
      (p.proseChatModel !== undefined && !isProseChatModel(p.proseChatModel)) ||
      !credentialOk(p.proseChatApiKey, 512)
    ) {
      throw new AppError(
        400,
        "invalid_config",
        "Metadata provider credentials are incomplete",
      );
    }
  }
}

/** The Whisparr instance identity is storage-owned: preserved across key
 * rotation and unchanged endpoints, freshly generated when the endpoint is new
 * or changed so old acquisition work is never silently reused. */
function resolveWhisparrIdentity(
  current: IntegrationConfig | null,
  next: IntegrationConfig,
): IntegrationConfig {
  if (!next.whisparr) return next;
  const cur = current?.whisparr;
  let instanceId = next.whisparr.instanceId;
  if (cur && cur.url === next.whisparr.url && cur.instanceId) {
    if (instanceId !== undefined && instanceId !== cur.instanceId) {
      throw new AppError(
        409,
        "instance_mismatch",
        "refusing to reassign the identity of an unchanged Whisparr endpoint",
      );
    }
    instanceId = cur.instanceId;
  } else if (instanceId === undefined) {
    instanceId = randomUUID();
  }
  return { ...next, whisparr: { ...next.whisparr, instanceId } };
}

function issueSession(account: Account, jellyfinToken: string): SessionGrant {
  open();
  const raw = randomBytes(32).toString("base64url");
  const now = Date.now();
  // Sweep before the insert so lost-device rows die without their token ever
  // coming back; the new row's expires_at is always in the future.
  S().deleteExpiredSessions.run(now);
  const expiresAt = now + SESSION_TTL_MS;
  S().insertSession.run(
    hashToken(raw),
    account.id,
    encryptString(loadKey(), jellyfinToken),
    now,
    expiresAt,
  );
  return { token: raw, expiresAt, account };
}

export function isInitialized(): boolean {
  return S().hasConfig.get() !== undefined;
}

export function getConfig(): IntegrationConfig | null {
  const row = S().getConfig.get() as { data: Buffer } | undefined;
  if (!row) return null;
  return JSON.parse(decryptString(loadKey(), row.data)) as IntegrationConfig;
}

/** Backfills the shared acquisition rows `instanceId` is missing for approvals
 * recorded before the identity existed (first setup, URL change, boot repair).
 * An approval whose latest prior row under any identity is `imported` carries
 * that terminal observed outcome forward instead of being re-enqueued:
 * requests stay approved after import, so defaulting every approval to unsent
 * would replay the whole approval history against the new endpoint —
 * re-POSTing titles Whisparr no longer holds and searching them again. The
 * carried row is a new row of the new identity; rows of retired identities
 * are never reused or scheduled. The carried row keeps the prior row's
 * observed facts (path, title, id, last observation): without them every
 * availability check reads "awaiting scan" forever, because 'imported' is
 * never scheduled for re-observation. The backfill runs in two passes so a
 * URL change cannot lose that history inside a merge group (VELV-325): the
 * carry pass runs before any insert, because an unsent row enqueued for one
 * alias must not make the group check skip another alias's imported carry —
 * the newer approval enqueues first, and the imported alias lost its state
 * and facts when the carry ran after it. The enqueue pass then adds
 * never-tracked work, one row per release per instance: the group shares
 * one acquisition whatever id the row lives under (VELV-317), so enqueuing
 * past that check forked the group on restart — the shared row lived under
 * alias A, the approved alias B found nothing under its own id, and one
 * pass added the release to Whisparr twice. decideRequest attaches through
 * the same walk. */
function backfillApprovals(
  instanceId: string,
  state: "unsent" | "blocked",
  now: number,
): void {
  const requests = (S().listAllRequests.all() as RequestRow[]).filter(
    (row) => row.decision === "approved",
  );
  for (const row of requests) {
    if (
      getAcquisitionInMergeGroup(
        instanceId,
        row.provider,
        row.kind,
        row.external_id,
      ) !== undefined
    ) {
      continue;
    }
    const prior = S().latestAcquisitionForReference.get(
      row.provider,
      row.kind,
      row.external_id,
    ) as AcquisitionRow | undefined;
    if (prior?.state !== "imported") continue;
    S().insertCarriedImported.run(
      randomUUID(),
      instanceId,
      row.provider,
      row.kind,
      row.external_id,
      now,
      now,
      prior.last_observed_at,
      prior.whisparr_id,
      prior.whisparr_path,
      prior.whisparr_title,
      prior.whisparr_monitored,
      prior.whisparr_progress,
      prior.whisparr_timeleft,
    );
  }
  for (const row of requests) {
    if (
      getAcquisitionInMergeGroup(
        instanceId,
        row.provider,
        row.kind,
        row.external_id,
      ) !== undefined
    ) {
      continue;
    }
    // Nothing here carries: a request with an imported prior either carried
    // in the pass above or sits behind a row this instance already holds.
    S().insertAcquisition.run(
      randomUUID(),
      instanceId,
      row.provider,
      row.kind,
      row.external_id,
      state,
      state === "unsent" ? now : null,
      now,
      now,
    );
  }
}

export function saveConfig(config: IntegrationConfig): void {
  assertConfigShape(config);
  const d = open();
  inTransaction(d, () => {
    const existing = S().getConfig.get() as { data: Buffer } | undefined;
    let current: IntegrationConfig | null = null;
    if (existing) {
      current = JSON.parse(
        decryptString(loadKey(), existing.data),
      ) as IntegrationConfig;
      if (current.jellyfin.serverId !== config.jellyfin.serverId) {
        throw new AppError(
          409,
          "server_mismatch",
          "refusing to change the configured Jellyfin server identity",
        );
      }
    }
    // Enabling delivery must revive work that was approved while it was off:
    // 'blocked' is deliberately not schedulable, so nothing else would ever
    // pick these rows up again. Scoped to this identity: rows of a retired
    // identity are never silently reused against the new endpoint.
    const resolved = resolveWhisparrIdentity(current, config);
    const whisparr = resolved.whisparr;
    const instanceId = whisparr?.instanceId;
    if (whisparr && instanceId) {
      const now = Date.now();
      if (
        whisparr.delivery?.enabled === true &&
        current?.whisparr?.delivery?.enabled !== true
      ) {
        S().requeueBlocked.run(now, now, instanceId);
      }
      // A newly configured or moved identity enqueues nothing on its own, so
      // approvals recorded before it existed (first setup, URL change) are
      // backfilled here — the same INSERT OR IGNORE the boot backfill uses.
      if (instanceId !== current?.whisparr?.instanceId) {
        backfillApprovals(
          instanceId,
          whisparr.delivery?.enabled ? "unsent" : "blocked",
          now,
        );
      }
    }
    S().updateConfig.run(
      encryptString(loadKey(), JSON.stringify(resolved)),
      Date.now(),
    );
  });
}

export function bootstrap(
  config: IntegrationConfig,
  user: ExternalUser,
  userToken: string,
): SessionGrant {
  assertConfigShape(config);
  const resolved = resolveWhisparrIdentity(null, config);
  if (
    !user ||
    typeof user.id !== "string" ||
    !user.id ||
    typeof user.name !== "string" ||
    !user.name
  ) {
    throw new AppError(400, "invalid_identity", "owner identity is invalid");
  }
  if (typeof userToken !== "string" || !userToken) {
    throw new AppError(
      400,
      "invalid_identity",
      "owner Jellyfin token is required",
    );
  }
  const d = open();
  return inTransaction(d, () => {
    // BEGIN IMMEDIATE serializes concurrent bootstraps; the single-owner unique
    // index is the second line of defense.
    if (S().hasConfig.get() || S().ownerExists.get()) {
      throw new AppError(
        409,
        "already_initialized",
        "Velvarr is already initialized",
      );
    }
    const account: Account = {
      id: user.id,
      name: user.name,
      role: "admin",
      enabled: true,
      libraryIds: [...resolved.jellyfin.libraryIds],
      isOwner: true,
      autoApprove: false,
      proseSearch: false,
      mergeDuplicates: false,
      joinedAt: Date.now(),
    };
    S().insertAccount.run(
      account.id,
      account.name,
      account.role,
      account.enabled ? 1 : 0,
      JSON.stringify(account.libraryIds),
      1,
      account.joinedAt,
    );
    S().insertConfig.run(
      encryptString(loadKey(), JSON.stringify(resolved)),
      Date.now(),
    );
    return issueSession(account, userToken);
  });
}

export function importAccounts(users: ExternalUser[]): Account[] {
  const d = open();
  return inTransaction(d, () => {
    const out: Account[] = [];
    for (const user of users) {
      if (!user || typeof user.id !== "string" || !user.id) {
        throw new AppError(
          400,
          "invalid_identity",
          "imported user identity is invalid",
        );
      }
      const existing = S().getAccount.get(user.id) as AccountRow | undefined;
      if (existing) {
        // No username merge, no re-enable, no grant/role/owner change: name only.
        S().updateAccountName.run(
          typeof user.name === "string" && user.name
            ? user.name
            : existing.name,
          user.id,
        );
      } else {
        S().insertAccount.run(
          user.id,
          user.name ?? "",
          "requester",
          0,
          "[]",
          0,
          Date.now(),
        );
      }
      out.push(rowToAccount(S().getAccount.get(user.id) as AccountRow));
    }
    return out;
  });
}

export function listAccounts(): Account[] {
  return (S().listAccounts.all() as AccountRow[]).map(rowToAccount);
}

/** Request intents per account id, all decisions included. One grouped query. */
export function countRequestsByAccount(): Map<string, number> {
  const rows = S().countRequestsByAccount.all() as {
    account_id: string;
    n: number;
  }[];
  return new Map(rows.map((row) => [row.account_id, row.n]));
}

export function getAccount(id: string): Account | null {
  const row = S().getAccount.get(id) as AccountRow | undefined;
  return row ? rowToAccount(row) : null;
}

/** The stored name is a snapshot taken at import; Jellyfin owns the display
 *  name. A successful login refreshes it, so an upstream rename shows up at
 *  the next sign-in instead of waiting for an admin import. */
export function refreshAccountName(id: string, name: string): void {
  S().updateAccountName.run(name, id);
}

/** Login-gate admission test: is this sign-in name an admitted Velvarr
 *  account? Compares case- and trim-insensitively in JS — the same
 *  normalization as the limiter's account keys, and exact for non-ASCII
 *  names where SQLite lower() is not. */
export function hasAccountNamed(name: string): boolean {
  const needle = name.trim().toLowerCase();
  const rows = S().listAccountNames.all() as { name: string }[];
  return rows.some((row) => row.name.trim().toLowerCase() === needle);
}

export function updateAccount(
  id: string,
  changes: {
    enabled: boolean;
    role: Role;
    libraryIds: string[];
    autoApprove?: boolean;
    proseSearch?: boolean;
    mergeDuplicates?: boolean;
  },
): Account {
  if (
    typeof changes?.enabled !== "boolean" ||
    !ROLES.includes(changes.role) ||
    !Array.isArray(changes.libraryIds) ||
    (changes.autoApprove !== undefined &&
      typeof changes.autoApprove !== "boolean") ||
    (changes.proseSearch !== undefined &&
      typeof changes.proseSearch !== "boolean") ||
    (changes.mergeDuplicates !== undefined &&
      typeof changes.mergeDuplicates !== "boolean")
  ) {
    throw new AppError(
      400,
      "invalid_account_update",
      "account update is invalid",
    );
  }
  const existing = getAccount(id);
  if (!existing)
    throw new AppError(404, "account_not_found", "account not found");
  if (existing.isOwner) {
    if (!changes.enabled) {
      throw new AppError(
        403,
        "owner_protected",
        "the owner account cannot be disabled",
      );
    }
    if (changes.role !== "admin") {
      throw new AppError(
        403,
        "owner_protected",
        "the owner account cannot be demoted",
      );
    }
  }
  const configured = getConfig()?.jellyfin.libraryIds ?? [];
  const unknown = changes.libraryIds.filter((l) => !configured.includes(l));
  if (unknown.length > 0) {
    throw new AppError(
      400,
      "unknown_library",
      "library grants must be a subset of configured libraries",
    );
  }
  // Preserve-on-omission PATCH: an absent autoApprove, proseSearch or
  // mergeDuplicates keeps the stored grant.
  const autoApprove = changes.autoApprove ?? existing.autoApprove;
  const proseSearch = changes.proseSearch ?? existing.proseSearch;
  const mergeDuplicates = changes.mergeDuplicates ?? existing.mergeDuplicates;
  const d = open();
  inTransaction(d, () => {
    S().updateAccountGrants.run(
      changes.enabled ? 1 : 0,
      changes.role,
      JSON.stringify(changes.libraryIds),
      autoApprove ? 1 : 0,
      proseSearch ? 1 : 0,
      mergeDuplicates ? 1 : 0,
      id,
    );
    const changed =
      existing.enabled !== changes.enabled ||
      existing.role !== changes.role ||
      existing.autoApprove !== autoApprove ||
      existing.proseSearch !== proseSearch ||
      existing.mergeDuplicates !== mergeDuplicates ||
      existing.libraryIds.length !== changes.libraryIds.length ||
      existing.libraryIds.some((l, i) => l !== changes.libraryIds[i]);
    if (changed) S().deleteAccountSessions.run(id);
  });
  return getAccount(id) as Account;
}

export function createSession(
  accountId: string,
  jellyfinToken: string,
): SessionGrant {
  if (typeof jellyfinToken !== "string" || !jellyfinToken) {
    throw new AppError(400, "invalid_identity", "Jellyfin token is required");
  }
  const account = getAccount(accountId);
  if (!account)
    throw new AppError(404, "account_not_found", "account not found");
  if (!account.enabled)
    throw new AppError(403, "account_disabled", "account is not admitted");
  return issueSession(account, jellyfinToken);
}

export function getSession(rawToken: string): Session | null {
  if (typeof rawToken !== "string" || !rawToken) return null;
  const row = S().getSession.get(hashToken(rawToken)) as
    SessionJoinRow | undefined;
  if (!row) return null;
  if (row.expires_at <= Date.now()) {
    S().deleteSession.run(hashToken(rawToken));
    return null;
  }
  if (row.enabled !== 1) return null;
  return {
    account: rowToAccount(row),
    jellyfinToken: decryptString(loadKey(), row.jellyfin_token),
  };
}

export function revokeSession(rawToken: string): void {
  if (typeof rawToken !== "string" || !rawToken) return;
  S().deleteSession.run(hashToken(rawToken));
}

// --- M2: catalog identities, requests, shared acquisitions ---

function rowToCatalog(row: CatalogRow): CatalogRecord {
  return {
    id: row.id,
    reference: {
      provider: row.provider as CatalogProvider,
      kind: row.kind as CatalogKind,
      id: row.external_id,
    },
    title: row.title,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToRequest(row: RequestRow): RequestRecord {
  return {
    id: row.id,
    accountId: row.account_id,
    media: {
      provider: row.provider as CatalogProvider,
      kind: row.kind as MediaKind,
      id: row.external_id,
    },
    decision: row.decision as RequestDecision,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
  };
}

function rowToPerformerFollow(row: PerformerFollowRow): PerformerFollow {
  return {
    id: row.id,
    reference: {
      provider: row.provider as CatalogProvider,
      kind: "performer",
      id: row.external_id,
    },
    name: row.name,
    imageUrl: row.image_url,
    createdAt: row.created_at,
    linked:
      row.linked_provider === null || row.linked_external_id === null
        ? null
        : {
            provider: row.linked_provider as CatalogProvider,
            kind: "performer",
            id: row.linked_external_id,
          },
  };
}

function rowToAcquisition(row: AcquisitionRow): AcquisitionRecord {
  return {
    id: row.id,
    instanceId: row.instance_id,
    media: {
      provider: row.provider as CatalogProvider,
      kind: row.kind as MediaKind,
      id: row.external_id,
    },
    state: row.state as AcquisitionRecord["state"],
    claimToken: row.claim_token,
    attemptToken: row.attempt_token,
    claimedAt: row.claimed_at,
    attemptAt: row.attempt_at,
    dueAt: row.due_at,
    submittedAt: row.submitted_at,
    lastObservedAt: row.last_observed_at,
    lastErrorAt: row.last_error_at,
    lastError: row.last_error,
    whisparrId: row.whisparr_id ?? null,
    whisparrPath: row.whisparr_path ?? null,
    whisparrTitle: row.whisparr_title ?? null,
    whisparrMonitored:
      row.whisparr_monitored === null || row.whisparr_monitored === undefined
        ? null
        : row.whisparr_monitored === 1,
    progress:
      row.whisparr_progress === null && row.whisparr_timeleft === null
        ? null
        : {
            percent: row.whisparr_progress ?? null,
            timeleft: row.whisparr_timeleft ?? null,
          },
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// node:sqlite reports code 'ERR_SQLITE_ERROR' with errcode 2067/1555 for a
// unique/primary-key violation and names the conflicting columns, not the
// index: matching a code prefix or an index name never fired.
const SQLITE_UNIQUE_ERRCODES: Record<number, true> = { 1555: true, 2067: true };

export function isUniqueConflict(
  e: unknown,
  columns: readonly string[],
): boolean {
  return (
    e instanceof Error &&
    "errcode" in e &&
    typeof e.errcode === "number" &&
    SQLITE_UNIQUE_ERRCODES[e.errcode] === true &&
    columns.every((column) => e.message.includes(column))
  );
}

/** Opens (and migrates) the database eagerly, then repairs an upgraded
 * configuration that predates the stored Whisparr instance identity. Without
 * this, approvals on such an installation succeed while silently enqueueing no
 * shared work. Call from the server-start hook, never from a request path. */
export function initializeStorage(): void {
  const d = open();
  // Runs before the config early-returns: expired rows must not outlive a
  // boot that touches no Whisparr or approval repair work.
  S().deleteExpiredSessions.run(Date.now());
  const config = getConfig();
  const whisparr = config?.whisparr;
  if (!config || !whisparr) return;
  if (!whisparr.instanceId) saveConfig(config);
  const instanceId = getConfig()?.whisparr?.instanceId;
  if (!instanceId) return;
  // Approvals recorded before this instance identity existed enqueued nothing.
  // INSERT OR IGNORE leaves already-tracked identities untouched.
  inTransaction(d, () => {
    backfillApprovals(
      instanceId,
      whisparr.delivery?.enabled ? "unsent" : "blocked",
      Date.now(),
    );
    // Heals rows an earlier build carried as imported without their observed
    // facts, on this identity only. Idempotent: only fact-less rows are
    // touched.
    S().repairImportedFacts.run(Date.now(), instanceId);
  });
}

export function upsertCatalogRecord(detail: CatalogDetail): CatalogRecord {
  assertCatalogDetail(detail);
  const d = open();
  return inTransaction(d, () => {
    const now = Date.now();
    const existing = S().getCatalogByRef.get(
      detail.reference.provider,
      detail.reference.kind,
      detail.reference.id,
    ) as CatalogRow | undefined;
    if (existing) {
      S().updateCatalogTitle.run(detail.title, now, existing.id);
      return rowToCatalog(S().getCatalogById.get(existing.id) as CatalogRow);
    }
    const id = randomUUID();
    S().insertCatalog.run(
      id,
      detail.reference.provider,
      detail.reference.kind,
      detail.reference.id,
      detail.title,
      now,
      now,
    );
    return rowToCatalog(S().getCatalogById.get(id) as CatalogRow);
  });
}

export function getCatalogRecord(id: string): CatalogRecord | null {
  const row = S().getCatalogById.get(id) as CatalogRow | undefined;
  return row ? rowToCatalog(row) : null;
}

export function getCatalogRecordByReference(
  reference: CatalogReference,
): CatalogRecord | null {
  const row = S().getCatalogByRef.get(
    reference.provider,
    reference.kind,
    reference.id,
  ) as CatalogRow | undefined;
  return row ? rowToCatalog(row) : null;
}

/** Pending requests one account may hold at a time. ponytail: fixed cap. */
export const OPEN_REQUEST_CAP = 500;

/** Records one user's intent. Admission is read from the current stored
 * account, never from a caller-supplied stale Account. */
export function createRequest(
  accountId: string,
  media: MediaReference,
): RequestRecord {
  assertMediaReference(media);
  // Provider ids are hex UUIDs and arrive in either case (the bulk route
  // passes provider rows unchanged): fold once here so the case-sensitive
  // active-intent and acquisition identity keys see one spelling.
  const externalId = media.id.toLowerCase();
  const d = open();
  return inTransaction(d, () => {
    const account = S().getAccount.get(accountId) as AccountRow | undefined;
    if (!account || account.enabled !== 1) {
      throw new AppError(
        403,
        "account_not_admitted",
        "only admitted accounts may request",
      );
    }
    const pending = S().countAccountPending.get(accountId) as { n: number };
    if (pending.n >= OPEN_REQUEST_CAP) {
      throw new AppError(
        429,
        "request_limit",
        `You have ${OPEN_REQUEST_CAP} requests waiting for a decision. Wait until some are decided, then request more.`,
      );
    }
    // One active intent per movie merge group: a request stored under any
    // group id counts, so the 409 fires whichever spelling the caller uses.
    // The unique-index catch below stays as the backstop.
    for (const groupId of movieMergeGroupIds(
      media.provider,
      media.kind,
      externalId,
    )) {
      if (
        S().getActiveRequest.get(accountId, media.provider, media.kind, groupId)
      ) {
        throw new AppError(
          409,
          "request_exists",
          "an active request for this item already exists",
        );
      }
    }
    const id = randomUUID();
    const now = Date.now();
    try {
      S().insertRequest.run(
        id,
        accountId,
        media.provider,
        media.kind,
        externalId,
        now,
      );
    } catch (e) {
      if (
        isUniqueConflict(e, ["requests.account_id", "requests.external_id"])
      ) {
        throw new AppError(
          409,
          "request_exists",
          "an active request for this item already exists",
        );
      }
      throw e;
    }
    return rowToRequest(S().getRequest.get(id) as RequestRow);
  });
}

/** The active-intent key: "<provider>:<kind>:<external_id>", ids folded to
 * lowercase. One builder for listActiveIntentKeys and the bulk route's
 * pre-skip, so a mixed-case provider row matches the lowercase spelling
 * createRequest stores. */
export function intentKey(provider: string, kind: string, id: string): string {
  return `${provider}:${kind}:${id.toLowerCase()}`;
}

/** Identity-lookup keys for one stored row: its own intentKey plus, for a
 * tpdb movie merged away, its primary's. Stored rows keep the id live at
 * write time while listings show only the primary (docs/specs/
 * movie-merge.md), so lookups keyed by the exact stored id miss the primary
 * — resolveMovieReference's one hop, read here through getMovieMerge so
 * storage needs no movie-merge import (movie-merge imports storage). */
function identityLookupKeys(
  provider: string,
  kind: string,
  id: string,
): string[] {
  const own = intentKey(provider, kind, id);
  if (provider !== "tpdb" || kind !== "movie") return [own];
  const link = getMovieMerge(id.toLowerCase());
  return link ? [own, intentKey(provider, kind, link.primaryId)] : [own];
}

/** The account's own active intents — the requests_active_intent predicate
 * (decision 'pending' or 'approved') — as intentKey keys, so a caller can
 * pre-skip exactly what createRequest would refuse without re-deriving the
 * index's rule. */
export function listActiveIntentKeys(accountId: string): Set<string> {
  // Reads only the active rows, through the requests_active_intent index.
  const rows = S().listActiveIntents.all(accountId) as Pick<
    RequestRow,
    "provider" | "kind" | "external_id"
  >[];
  const keys = new Set<string>();
  for (const row of rows) {
    for (const key of identityLookupKeys(
      row.provider,
      row.kind,
      row.external_id,
    )) {
      keys.add(key);
    }
  }
  return keys;
}

// --- performer follows ---

/** One account may hold at most this many performer-follow rows. A linked
 * pair is two rows, so a pair press refuses whole when either side would
 * pass the cap — the transaction rolls both back, never a half-recorded
 * pair. ponytail: a real household never needs more; the upgrade path is a
 * raised constant plus a cursor page on the list. */
export const FOLLOW_CAP_PER_ACCOUNT = 500;
/** Snapshot image urls never exceed this. The provider row parsers already
 * slice artwork to 2048 (httpsUrl), so only a request body can offer more;
 * the storage guard is the shared root every writer answers to. */
export const FOLLOW_IMAGE_URL_MAX = 2048;

/** Inserts a validated follow row inside the caller's transaction. */
function insertFollowRow(
  accountId: string,
  reference: CatalogReference,
  name: string,
  imageUrl: string | null,
  linked: CatalogReference | null,
): PerformerFollowRow {
  const trimmed = name.trim();
  if (!nonemptyString(trimmed, 500)) {
    throw new AppError(400, "invalid_field", "performer name is required");
  }
  const account = S().getAccount.get(accountId) as AccountRow | undefined;
  if (!account || account.enabled !== 1) {
    throw new AppError(
      403,
      "account_not_admitted",
      "only admitted accounts may follow performers",
    );
  }
  // Shared write root: the follow route, its pair press, and the merge
  // auto-follow all funnel through here, so the bound holds for all of them.
  if (imageUrl !== null && imageUrl.length > FOLLOW_IMAGE_URL_MAX) {
    throw new AppError(400, "invalid_field", "image url is too long");
  }
  // A row that already exists adds nothing, so the cap must not refuse a
  // re-follow: the insert's unique conflict answers already_following
  // instead. This is the precedence the pair press relies on — its
  // counterpart may already be followed, and the press must land.
  const duplicate =
    S().getPerformerFollowByRef.get(
      accountId,
      reference.provider,
      reference.id,
    ) !== undefined;
  if (!duplicate) {
    // The cap reads the live row count inside the caller's transaction, so
    // a pair press refuses whole when its genuinely-new counterpart row
    // would pass the cap: the rollback leaves no half-recorded pair.
    const counted = S().countPerformerFollows.get(accountId) as { n: number };
    if (Number(counted.n) >= FOLLOW_CAP_PER_ACCOUNT) {
      throw new AppError(
        409,
        "follow_cap_reached",
        "follow cap reached: unfollow one to follow another",
      );
    }
  }
  const id = randomUUID();
  try {
    S().insertPerformerFollow.run(
      id,
      accountId,
      reference.provider,
      reference.id,
      trimmed,
      imageUrl ?? null,
      Date.now(),
      linked?.provider ?? null,
      linked?.id ?? null,
    );
  } catch (e) {
    if (
      isUniqueConflict(e, [
        "performer_follows.account_id",
        "performer_follows.external_id",
      ])
    ) {
      throw new AppError(
        409,
        "already_following",
        "this performer is already followed",
      );
    }
    throw e;
  }
  return S().getPerformerFollow.get(id) as PerformerFollowRow;
}

/** One performer is one identity: her own row must not already name a
 * counterpart, and no second row may already name her. The shared guard
 * the link writers answer to — the merge writer and the pair press call
 * it inside their transaction, so a refusal rolls the whole press
 * back and leaves no half-recorded pair. `except` names the row the
 * caller is itself writing with this link (the pair press's primary row,
 * inserted before the guard): that hit is the press's own link, not a
 * second identity, so it does not fire the guard. */
function assertPerformerUnlinked(
  accountId: string,
  reference: CatalogReference,
  except?: CatalogReference,
): void {
  const row = S().getPerformerFollowByRef.get(
    accountId,
    reference.provider,
    reference.id,
  ) as PerformerFollowRow | undefined;
  // The linked-to statement has no ORDER BY, and the plan serves the newest
  // row first — on a pair press that is the row the press itself just
  // wrote, never an older one. Read every naming row and exempt only the
  // caller's own, so an older row naming the same performer is never
  // missed.
  const named = S().getPerformerFollowLinkedTo.all(
    accountId,
    reference.provider,
    reference.id,
  ) as PerformerFollowRow[];
  if (
    row?.linked_provider != null ||
    named.some(
      (n) =>
        except == null ||
        n.provider !== except.provider ||
        n.external_id !== except.id,
    )
  ) {
    throw new AppError(
      409,
      "already_linked",
      "one of these entries is already merged with another performer",
    );
  }
}

/** Records one account's performer follow. Admission is read from the current
 * stored account, never from a caller-supplied stale Account. This writer
 * never stores a link: followPerformerPair and mergePerformerFollows record
 * links, and both run the one-identity guard inside their transaction. */
export function followPerformer(
  accountId: string,
  reference: CatalogReference,
  name: string,
  imageUrl: string | null,
): PerformerFollow {
  if (!validCatalogRef(reference, ["performer"])) {
    throw new AppError(
      400,
      "invalid_reference",
      "performer reference is invalid",
    );
  }
  const trimmed = name.trim();
  if (!nonemptyString(trimmed, 500)) {
    throw new AppError(400, "invalid_field", "performer name is required");
  }
  const d = open();
  return inTransaction(d, () =>
    rowToPerformerFollow(
      insertFollowRow(accountId, reference, trimmed, imageUrl, null),
    ),
  );
}

/** One Follow press records the pair: the asked-for row naming its
 * counterpart, plus the counterpart row the per-provider follow shelves
 * read (the list folds that one away). Both inserts share one transaction
 * (`insertFollowRow` expects the caller's), so a fault on the counterpart
 * write rolls the asked-for follow back too: the route's error is honest
 * and a retry starts clean, never a half-recorded pair. Only an
 * already-followed conflict on the counterpart is benign — the row exists,
 * so nothing else needs recording. */
export function followPerformerPair(
  accountId: string,
  reference: CatalogReference,
  name: string,
  imageUrl: string | null,
  counterpart: {
    reference: CatalogReference;
    name: string;
    imageUrl: string | null;
  } | null,
): PerformerFollow {
  if (!validCatalogRef(reference, ["performer"])) {
    throw new AppError(
      400,
      "invalid_reference",
      "performer reference is invalid",
    );
  }
  const trimmed = name.trim();
  if (!nonemptyString(trimmed, 500)) {
    throw new AppError(400, "invalid_field", "performer name is required");
  }
  const d = open();
  return inTransaction(d, () => {
    const follow = rowToPerformerFollow(
      insertFollowRow(
        accountId,
        reference,
        trimmed,
        imageUrl,
        counterpart?.reference ?? null,
      ),
    );
    if (counterpart) {
      // One identity, one link: a counterpart already named by another row,
      // or already naming one, must not take this press's link too. The
      // refusal rolls the row written above back inside this transaction,
      // so the route's error is honest and a retry starts clean. It sits
      // after the primary insert, so a re-press on the followed performer
      // keeps its already_following answer.
      assertPerformerUnlinked(accountId, counterpart.reference, reference);
      try {
        insertFollowRow(
          accountId,
          counterpart.reference,
          counterpart.name,
          counterpart.imageUrl,
          null,
        );
      } catch (e) {
        // Only the already-followed conflict is benign here; any other
        // fault rethrows and the transaction rolls both rows back.
        if (
          !(e instanceof AppError) ||
          e.status !== 409 ||
          e.code !== "already_following"
        ) {
          throw e;
        }
      }
    }
    return follow;
  });
}

/** Follows are personal: own rows only, newest first. There is deliberately
 * no elevated sees-everything variant here, unlike listRequestPage.
 *
 * A linked pair is one performer, so it is one entry. The link is written on
 * one side only — the row the user actually followed names its counterpart —
 * so the counterpart is the row to fold away, with no dependence on insert
 * timestamps that can tie. Rows followed before pairing existed name nobody
 * and stand alone. */
export function listFollows(accountId: string): PerformerFollow[] {
  const follows = (
    S().listPerformerFollows.all(accountId) as PerformerFollowRow[]
  ).map(rowToPerformerFollow);
  const key = (r: CatalogReference) => `${r.provider}:${r.id}`;
  const byRef = new Map(follows.map((f) => [key(f.reference), f]));
  const counterparts = new Set<string>();
  for (const f of follows) if (f.linked) counterparts.add(key(f.linked));
  return follows
    .filter((f) => f.linked !== null || !counterparts.has(key(f.reference)))
    .map((f) => {
      // A linked pair is one person with one photo: the TPDB row's, the
      // same side the performer page's merged hero shows first, whichever
      // side was followed.
      const tpdb =
        f.reference.provider === "tpdb"
          ? f
          : f.linked
            ? byRef.get(key(f.linked))
            : undefined;
      return tpdb?.imageUrl && tpdb !== f
        ? { ...f, imageUrl: tpdb.imageUrl }
        : f;
    });
}

/** Seerr-style shared upstream cache for provider-derived discover shelves
 * (src/server/discovery.ts owns keys and TTL; storage only stores rows). */
export function getDiscoverCache(
  key: string,
): { payload: string; fetchedAt: number } | undefined {
  const row = S().getDiscoverCache.get(key) as
    { payload: string; fetched_at: number } | undefined;
  return row === undefined
    ? undefined
    : { payload: row.payload, fetchedAt: row.fetched_at };
}

export function putDiscoverCache(
  key: string,
  payload: string,
  fetchedAt: number,
): void {
  S().putDiscoverCache.run(key, payload, fetchedAt);
}

/** Age-prunes, then caps the table at the newest `maxRows` rows (default
 * 500): age alone never bounds cardinality — every distinct hidden-tag set
 * builds its own rows. Ties on fetched_at break by key, so the kept set is
 * deterministic. Returns total deleted rows. */
export function pruneDiscoverCache(maxAgeMs: number, maxRows = 500): number {
  const aged = Number(
    S().pruneDiscoverCache.run(Date.now() - maxAgeMs).changes,
  );
  const capped = Number(S().capDiscoverCache.run(maxRows).changes);
  return aged + capped;
}

export function clearDiscoverCache(): void {
  S().clearDiscoverCache.run();
}

export function listFollowsByProvider(
  accountId: string,
  provider: CatalogProvider,
  limit: number,
): PerformerFollow[] {
  // ponytail: hard 1..500 clamp — a shelf never needs more; upgrade path is a
  // cursor page if a follower count ever justifies it.
  const capped = Math.min(Math.max(Math.trunc(limit) || 0, 1), 500);
  return (
    S().listPerformerFollowsByProvider.all(
      accountId,
      provider,
      capped,
    ) as PerformerFollowRow[]
  ).map(rowToPerformerFollow);
}

export function unfollowPerformer(
  accountId: string,
  provider: string,
  externalId: string,
): void {
  const d = open();
  inTransaction(d, () => {
    // The account is part of every WHERE: one account can never delete
    // another's follow, and a missing or foreign row is indistinguishable 404.
    const row = S().getPerformerFollowByRef.get(
      accountId,
      provider,
      externalId,
    ) as PerformerFollowRow | undefined;
    // node:sqlite reports `changes` as number | bigint; only "did anything
    // go" matters here.
    const drop = (p: string, ext: string) =>
      Number(S().deletePerformerFollow.run(accountId, p, ext).changes) > 0;
    let dropped = drop(provider, externalId);
    // The pair is one identity: unfollowing either side drops both, from
    // whichever side carries the link. A performer followed only through her
    // counterpart (the second insert failed) unfollows from her own page too,
    // which is why the reverse direction counts as a delete.
    if (row?.linked_provider != null && row.linked_external_id != null) {
      dropped = drop(row.linked_provider, row.linked_external_id) || dropped;
    }
    const reverse = S().deletePerformerFollowsLinkedTo.run(
      accountId,
      provider,
      externalId,
    ).changes;
    if (!dropped && Number(reverse) === 0) {
      throw new AppError(404, "follow_not_found", "follow not found");
    }
  });
}

/** The cross-provider identity for one followed performer, from whatever the
 * account itself stored: the row's own link (the survivor side of a pair),
 * else the reverse direction — a row linking TO this reference (the absorbed
 * side reads the pair through its survivor). Null when neither side carries a
 * link. Provider-published links are resolved by the caller first; this never
 * consults the providers. */
export function getPerformerLink(
  accountId: string,
  reference: CatalogReference,
): CatalogReference | null {
  open();
  const row = S().getPerformerFollowByRef.get(
    accountId,
    reference.provider,
    reference.id,
  ) as PerformerFollowRow | undefined;
  if (row?.linked_provider != null && row.linked_external_id != null) {
    return {
      provider: row.linked_provider as CatalogProvider,
      kind: "performer",
      id: row.linked_external_id,
    };
  }
  const reverse = S().getPerformerFollowLinkedTo.get(
    accountId,
    reference.provider,
    reference.id,
  ) as PerformerFollowRow | undefined;
  if (reverse) {
    return {
      provider: reverse.provider as CatalogProvider,
      kind: "performer",
      id: reverse.external_id,
    };
  }
  return null;
}

const PROVIDER_LABELS: Record<CatalogProvider, string> = {
  tpdb: "TPDB",
  stashdb: "StashDB",
};

/** Merges two performer entries into one identity: the survivor row names the
 * absorbed one, exactly as a provider-published pair would, so the list folds
 * to one entry and unfollowing either side drops both. The merge is the
 * user's assertion that these are the same person — this name-matches
 * nothing and never touches a pair the providers published. `autoFollow`
 * and `autoFollowAbsorbed` carry the provider-taken snapshots for the
 * one-click merge that also follows either side: a missing row is then
 * inserted inside this transaction, so every refusal below rolls both new
 * rows back and leaves no partial follow. Undefined keeps the
 * side-already-followed contract. */
export function mergePerformerFollows(
  accountId: string,
  survivor: CatalogReference,
  absorbed: CatalogReference,
  autoFollow: { name: string; imageUrl: string | null } | undefined,
  autoFollowAbsorbed?: { name: string; imageUrl: string | null },
): PerformerFollow {
  if (
    !validCatalogRef(survivor, ["performer"]) ||
    !validCatalogRef(absorbed, ["performer"])
  ) {
    throw new AppError(400, "invalid_field", "performer reference is invalid");
  }
  const d = open();
  return inTransaction(d, () => {
    let survivorRow = S().getPerformerFollowByRef.get(
      accountId,
      survivor.provider,
      survivor.id,
    ) as PerformerFollowRow | undefined;
    if (!survivorRow && autoFollow) {
      // One Merge click also follows the survivor. The insert (with its
      // admission and unique checks) sits inside this transaction, so a
      // missing counterpart or an already-linked refusal below rolls the
      // new row back — errors leave no partial follow.
      survivorRow = insertFollowRow(
        accountId,
        survivor,
        autoFollow.name,
        autoFollow.imageUrl,
        null,
      );
    }
    if (!survivorRow) {
      throw new AppError(
        404,
        "follow_not_found",
        `follow the ${PROVIDER_LABELS[survivor.provider]} entry first`,
      );
    }
    let absorbedRow = S().getPerformerFollowByRef.get(
      accountId,
      absorbed.provider,
      absorbed.id,
    ) as PerformerFollowRow | undefined;
    if (!absorbedRow && autoFollowAbsorbed) {
      absorbedRow = insertFollowRow(
        accountId,
        absorbed,
        autoFollowAbsorbed.name,
        autoFollowAbsorbed.imageUrl,
        null,
      );
    }
    if (!absorbedRow) {
      throw new AppError(
        404,
        "follow_not_found",
        `follow the ${PROVIDER_LABELS[absorbed.provider]} entry first`,
      );
    }
    // One row, one identity: a side already merged away, or already named by
    // a third row, must not be silently rewritten into a second identity.
    // The shared guard fires on either side; the auto-followed rows above
    // roll back with the 409.
    assertPerformerUnlinked(accountId, survivor);
    assertPerformerUnlinked(accountId, absorbed);
    S().updatePerformerFollowLink.run(
      absorbed.provider,
      absorbed.id,
      accountId,
      survivor.provider,
      survivor.id,
    );
    return rowToPerformerFollow(
      S().getPerformerFollowByRef.get(
        accountId,
        survivor.provider,
        survivor.id,
      ) as PerformerFollowRow,
    );
  });
}

// --- content preferences (personal hidden tags and carousel order) ---

const MAX_HIDDEN_TAGS = 25;
const DISCOVER_IDS: readonly DiscoverShelfId[] = DISCOVER_SHELVES.map(
  (s) => s.id,
);
const IS_DISCOVER_ID = new Set<string>(DISCOVER_IDS);

/** Trust-boundary check for one tag selection: a real published label of
 * 1..120 characters and no unknown fields. Provider UUIDs are optional —
 * an include label is a free-text term the browse planner expands on each
 * provider's published tags, while excludes and hidden tags run the local
 * family matcher. A
 * label-only selection whose label has no letters or digits after
 * normalization ("日本", "++") can never match anything — tagMatches
 * returns false for an empty folded label in every mode — so it is refused
 * here too, at the one boundary every consumer routes through; anchored
 * selections are unaffected because their UUID matches natively. */
function validTagSelection(s: unknown): s is CatalogTagSelection {
  if (!s || typeof s !== "object" || Array.isArray(s)) return false;
  const t = s as Record<string, unknown>;
  return (
    nonemptyString(t.name, 120) &&
    t.name.trim().length > 0 &&
    Object.keys(t).every((k) => ["name", "tpdb", "stashdb"].includes(k)) &&
    (t.tpdb === undefined ||
      (typeof t.tpdb === "string" && UUID_RE.test(t.tpdb))) &&
    (t.stashdb === undefined ||
      (typeof t.stashdb === "string" && UUID_RE.test(t.stashdb))) &&
    (t.tpdb !== undefined ||
      t.stashdb !== undefined ||
      normalizeFacetName(t.name) !== "")
  );
}

/** One selection per exact folded label, sharing the catalog's tag identity
 * rule. First published spelling wins; both provider ids survive. */
function consolidateTagSelections(
  items: CatalogTagSelection[],
): CatalogTagSelection[] {
  const byLabel = new Map<string, CatalogTagSelection>();
  for (const s of items) {
    const key = normalizeFacetName(s.name) || s.name.trim().toLowerCase();
    const prior = byLabel.get(key);
    byLabel.set(
      key,
      prior
        ? {
            name: prior.name,
            tpdb: prior.tpdb ?? s.tpdb,
            stashdb: prior.stashdb ?? s.stashdb,
          }
        : s,
    );
  }
  return [...byLabel.values()];
}

/** Shared trust boundary for picker-supplied tag lists: the browse API's
 * include/exclude arrays and saved hidden tags are the same shape. Pure —
 * no database access, safe before storage is initialized. Any wrong type,
 * unknown field, or a label-only selection whose label normalizes to
 * nothing (it can never match a tag) is invalid_preferences; valid
 * duplicates consolidate and the consolidated list is capped at 25. */
export function parseTagSelections(input: unknown): CatalogTagSelection[] {
  if (!Array.isArray(input)) {
    throw new AppError(
      400,
      "invalid_preferences",
      "tag selections must be an array",
    );
  }
  const items: CatalogTagSelection[] = [];
  for (const raw of input) {
    if (!validTagSelection(raw)) {
      // The unmatchable-label rule gets its own wording: the 400 names the
      // term so the caller learns which chip to drop.
      const unmatchable =
        typeof raw === "object" &&
        raw !== null &&
        !Array.isArray(raw) &&
        "name" in raw &&
        typeof raw.name === "string" &&
        raw.tpdb === undefined &&
        raw.stashdb === undefined &&
        normalizeFacetName(raw.name) === "";
      throw new AppError(
        400,
        "invalid_preferences",
        unmatchable
          ? `"${raw.name}" has no letters or digits after normalization, so it can never match a tag`
          : "each tag selection needs a label of 1..120 characters",
      );
    }
    // Plain copies: only name/tpdb/stashdb survive the boundary.
    items.push({
      name: raw.name.trim(),
      tpdb: raw.tpdb?.toLowerCase(),
      stashdb: raw.stashdb?.toLowerCase(),
    });
  }
  const consolidated = consolidateTagSelections(items);
  if (consolidated.length > MAX_HIDDEN_TAGS) {
    throw new AppError(
      400,
      "invalid_preferences",
      `at most ${MAX_HIDDEN_TAGS} tags may be selected`,
    );
  }
  return consolidated;
}

/** Trust boundary for the browse include list, where one element may also be
 * an "or" group: a JSON array of selections matches when ANY member matches.
 * Plain elements collect and run through parseTagSelections (same member
 * validation, same by-label consolidation as today); a group parses as its
 * own parseTagSelections call, a one-member survivor unwraps to the plain
 * shape, and two groups whose member labels normalize to the same set
 * collapse into the first (an "or" of the same set is the same filter). A
 * plain selection and a group sharing a label both stay: the AND of a term
 * and its own or-group is still well-defined. The cap counts every group
 * member, because every member filters every page. parseTagSelections stays
 * strict (arrays are invalid there), so exclude and hidden tags keep the
 * flat shape. Pure — no database access. */
export function parseIncludeSelections(
  input: unknown,
): (CatalogTagSelection | CatalogTagSelection[])[] {
  if (!Array.isArray(input)) {
    throw new AppError(
      400,
      "invalid_preferences",
      "tag selections must be an array",
    );
  }
  const plains: unknown[] = [];
  const groups: CatalogTagSelection[][] = [];
  for (const raw of input) {
    if (Array.isArray(raw)) {
      if (raw.length === 0) {
        throw new AppError(
          400,
          "invalid_preferences",
          "a tag group needs at least one selection",
        );
      }
      groups.push(parseTagSelections(raw));
    } else {
      plains.push(raw);
    }
  }
  const consolidated = parseTagSelections(plains);
  const out: (CatalogTagSelection | CatalogTagSelection[])[] = [
    ...consolidated,
  ];
  const seenGroupLabels = new Set<string>();
  let count = consolidated.length;
  for (const group of groups) {
    count += group.length;
    if (group.length === 1) {
      out.push(group[0]!);
      continue;
    }
    const key = JSON.stringify(
      group
        .map((m) => normalizeFacetName(m.name) || m.name.trim().toLowerCase())
        .sort(),
    );
    if (!seenGroupLabels.has(key)) {
      seenGroupLabels.add(key);
      out.push(group);
    }
  }
  if (count > MAX_HIDDEN_TAGS) {
    throw new AppError(
      400,
      "invalid_preferences",
      `at most ${MAX_HIDDEN_TAGS} tags may be selected`,
    );
  }
  return out;
}

/** Shared trust boundary for a saved carousel order: an array of distinct
 * registered shelf ids, at most one entry per shelf (so it can never exceed
 * the registry length). [] restores the default order. Pure — no database
 * access, safe before storage is initialized. */
export function parseDiscoverOrder(input: unknown): DiscoverShelfId[] {
  if (!Array.isArray(input)) {
    throw new AppError(
      400,
      "invalid_preferences",
      "discoverOrder must be an array of registered shelf ids",
    );
  }
  const seen = new Set<string>();
  for (const id of input) {
    if (typeof id !== "string" || !IS_DISCOVER_ID.has(id)) {
      throw new AppError(
        400,
        "invalid_preferences",
        "discoverOrder must contain only registered shelf ids",
      );
    }
    if (seen.has(id)) {
      throw new AppError(
        400,
        "invalid_preferences",
        "discoverOrder must not repeat a shelf",
      );
    }
    seen.add(id);
  }
  return input as DiscoverShelfId[];
}

/** Full effective order for a stored (or raw caller-supplied) order: saved
 * valid ids first, each once and unforeseen ids dropped, then every
 * registered id the saved order omits, in default position. Resolves old
 * and partial orders so later-added carousels are never lost. */
function effectiveDiscoverOrder(saved: unknown): DiscoverShelfId[] {
  const picked: DiscoverShelfId[] = [];
  for (const id of Array.isArray(saved) ? saved : []) {
    if (
      typeof id === "string" &&
      IS_DISCOVER_ID.has(id) &&
      !picked.includes(id as DiscoverShelfId)
    ) {
      picked.push(id as DiscoverShelfId);
    }
  }
  return [...picked, ...DISCOVER_IDS.filter((id) => !picked.includes(id))];
}

/** Stored hidden tags whose folded label is empty ("日本", "++") match
 * nothing in any mode — tagMatches returns false for "" — so reads drop
 * them instead of handing the UI a chip that would 400 every later save
 * that echoes its own list back. The column self-heals on the next write;
 * no migration touches existing rows (decision recorded for b831af4). */
function parseStoredHiddenTags(json: string): CatalogTagSelection[] {
  return (JSON.parse(json) as CatalogTagSelection[]).filter(
    (s) =>
      s.tpdb !== undefined ||
      s.stashdb !== undefined ||
      normalizeFacetName(s.name) !== "",
  );
}

/** One account's stored preferences. Personal data: callers pass the id of
 * the session's own account; there is deliberately no list-everyone variant. */
export function getContentPreferences(accountId: string): ContentPreferences {
  const row = S().getPreferences.get(accountId) as
    { hidden_tags: string; discover_order: string } | undefined;
  if (!row) {
    throw new AppError(404, "account_not_found", "account not found");
  }
  // Rows only ever come from saveContentPreferences or the migration default.
  return {
    hiddenTags: parseStoredHiddenTags(row.hidden_tags),
    discoverOrder: effectiveDiscoverOrder(JSON.parse(row.discover_order)),
  };
}

/** Validates, then persists, one account's preference patch. The only
 * accepted envelope is a nonempty object of hiddenTags and/or discoverOrder
 * — never an account id — and both fields validate before the single
 * two-column write, so a malformed update changes neither. Omitted fields
 * re-persist their stored value; sessions, grants, and Jellyfin sync touch
 * other columns and are unaffected. */
export function saveContentPreferences(
  accountId: string,
  input: unknown,
): ContentPreferences {
  const account = S().getAccount.get(accountId) as AccountRow | undefined;
  if (!account) {
    throw new AppError(404, "account_not_found", "account not found");
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new AppError(
      400,
      "invalid_preferences",
      "preferences must be an object with hiddenTags and/or discoverOrder",
    );
  }
  const doc = input as Record<string, unknown>;
  const hasTags = "hiddenTags" in doc;
  const hasOrder = "discoverOrder" in doc;
  if (
    (!hasTags && !hasOrder) ||
    Object.keys(doc).some((k) => k !== "hiddenTags" && k !== "discoverOrder")
  ) {
    throw new AppError(
      400,
      "invalid_preferences",
      "preferences must be an object with hiddenTags and/or discoverOrder",
    );
  }
  const hiddenTags = hasTags
    ? parseTagSelections(doc.hiddenTags)
    : parseStoredHiddenTags(account.hidden_tags);
  const discoverOrder = hasOrder
    ? parseDiscoverOrder(doc.discoverOrder)
    : (JSON.parse(account.discover_order) as DiscoverShelfId[]);
  S().updatePreferences.run(
    JSON.stringify(hiddenTags),
    JSON.stringify(discoverOrder),
    accountId,
  );
  return { hiddenTags, discoverOrder: effectiveDiscoverOrder(discoverOrder) };
}

export type RequestPageQuery = {
  type: RequestTypeFilter;
  status: RequestStatusFilter;
  sort: RequestSort;
  cursor: string | null;
  limit: number;
};

// Sort-key text must equal the migration 14 index expressions.
const REQUEST_SORT_KEYS: Record<RequestSort, string> = {
  recent: "created_at",
  modified: "MAX(created_at, COALESCE(decided_at, 0))",
};

// SQL mirror of acquisitionPhase (src/lib/status.ts) over the acquisition row
// `a`: imported is library, then unmonitored is paused, then downloading,
// then failed. A test pins this against acquisitionPhase.
const REQUEST_PHASE_CONDITIONS: Record<
  "processing" | "failed" | "library" | "paused",
  string
> = {
  library: "a.state = 'imported'",
  paused: "a.state <> 'imported' AND a.whisparr_monitored = 0",
  processing: "a.state = 'downloading' AND a.whisparr_monitored IS NOT 0",
  failed:
    "a.state IN ('failed', 'failed_permanent') AND a.whisparr_monitored IS NOT 0",
};

const REQUEST_CURSOR = /^(\d{1,16}):([0-9A-Za-z-]{1,64})$/;

function decodeRequestCursor(cursor: string): { key: number; id: string } {
  const match = REQUEST_CURSOR.exec(cursor);
  if (!match?.[1] || !match[2]) {
    throw new AppError(400, "invalid_field", "Invalid cursor.");
  }
  return { key: Number(match[1]), id: match[2] };
}

/** One keyset page of the request view, newest first by the sort key, ties by
 * id. Requesters see only their own history; moderators and administrators
 * see all. Phase statuses match approved requests by their acquisition on the
 * configured instance, so with no instance they match nothing. */
export function listRequestPage(
  viewer: Account,
  q: RequestPageQuery,
): { requests: RequestRecord[]; nextCursor: string | null } {
  const key = REQUEST_SORT_KEYS[q.sort];
  const where: string[] = [];
  const params: SQLInputValue[] = [];
  if (viewer.role === "requester") {
    where.push("account_id = ?");
    params.push(viewer.id);
  }
  if (q.type !== "all") {
    where.push("kind = ?");
    params.push(q.type);
  }
  const cursor = q.cursor === null ? null : decodeRequestCursor(q.cursor);
  if (q.status !== "all") {
    if (
      q.status === "pending" ||
      q.status === "approved" ||
      q.status === "declined" ||
      q.status === "cancelled"
    ) {
      where.push("decision = ?");
      params.push(q.status);
    } else {
      const instance = getConfig()?.whisparr?.instanceId;
      if (!instance) return { requests: [], nextCursor: null };
      where.push(
        `decision = 'approved' AND EXISTS (SELECT 1 FROM acquisitions a WHERE a.instance_id = ? AND a.provider = requests.provider AND a.kind = requests.kind AND a.external_id = requests.external_id AND ${REQUEST_PHASE_CONDITIONS[q.status]})`,
      );
      params.push(instance);
    }
  }
  if (cursor !== null) {
    // The redundant `key <= ?` lets SQLite seek the index instead of
    // scanning every newer row; row values do not match expression indexes.
    where.push(`${key} <= ? AND (${key} < ? OR (${key} = ? AND id < ?))`);
    params.push(cursor.key, cursor.key, cursor.key, cursor.id);
  }
  // ponytail: a filter that matches few rows walks the sort index in SQLite
  // (~13 ms for 50 000 non-matching rows, measured); add per-filter indexes
  // only if that grows.
  const sql = `SELECT * FROM requests${where.length > 0 ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY ${key} DESC, id DESC LIMIT ?`;
  params.push(q.limit + 1);
  const pages = S().requestPages;
  let stmt = pages.get(sql);
  if (stmt === undefined) {
    stmt = open().prepare(sql);
    pages.set(sql, stmt);
  }
  const rows = stmt.all(...params) as RequestRow[];
  const next = rows.length > q.limit ? rows[q.limit - 1] : undefined;
  const page = rows.slice(0, q.limit).map(rowToRequest);
  if (next === undefined) return { requests: page, nextCursor: null };
  const nextKey =
    q.sort === "recent"
      ? next.created_at
      : Math.max(next.created_at, next.decided_at ?? 0);
  return { requests: page, nextCursor: `${nextKey}:${next.id}` };
}

/** Pending requests the viewer may decide: every pending row for moderators
 * and administrators, own pending rows under the autoApprove grant, else 0. */
export function countDecidablePending(viewer: Account): number {
  let count: { n: number } | undefined;
  if (viewer.role === "admin" || viewer.role === "moderator") {
    count = S().countPending.get() as { n: number };
  } else if (viewer.autoApprove) {
    count = S().countAccountPending.get(viewer.id) as { n: number };
  }
  return count?.n ?? 0;
}

/** The account's own active (pending or approved) request for this media, or
 * null. Requests live under whichever merge-group id was stored, so the
 * lookup walks the group, own id first; requests_active_intent is unique,
 * so each id holds at most one. */
export function getActiveRequest(
  accountId: string,
  media: MediaReference,
): RequestRecord | null {
  assertMediaReference(media);
  const own = media.id.toLowerCase();
  let row = S().getActiveRequest.get(
    accountId,
    media.provider,
    media.kind,
    own,
  ) as RequestRow | undefined;
  if (!row) {
    for (const groupId of movieMergeGroupIds(media.provider, media.kind, own)) {
      if (groupId === own) continue;
      row = S().getActiveRequest.get(
        accountId,
        media.provider,
        media.kind,
        groupId,
      ) as RequestRow | undefined;
      if (row) break;
    }
  }
  return row ? rowToRequest(row) : null;
}

export function getRequest(id: string, viewer: Account): RequestRecord {
  const row = S().getRequest.get(id) as RequestRow | undefined;
  if (!row || (viewer.role === "requester" && row.account_id !== viewer.id)) {
    // A requester learns nothing about another user's requests.
    throw new AppError(404, "request_not_found", "request not found");
  }
  return rowToRequest(row);
}

/** Admission re-read for the delivery loop: an approved request only
 * dispatches while at least one requester account is still present and
 * enabled. Indexed queries over the movie merge group (a group of one for
 * every provider and kind except tpdb movies) instead of a full history
 * scan. */
export function hasEligibleRequester(media: MediaReference): boolean {
  // The exact stored spelling joins the merge-group walk (VELV-317): an
  // approved request under any group id keeps the shared acquisition
  // dispatchable. Its own case variants do not (migration 16 keeps
  // same-identity spellings as distinct identities).
  const spelling = media.id.toLowerCase();
  const ids = [
    media.id,
    ...movieMergeGroupIds(media.provider, media.kind, media.id),
  ].filter((id) => id === media.id || id.toLowerCase() !== spelling);
  for (const groupId of new Set(ids)) {
    const row = S().hasEligibleRequester.get(
      media.provider,
      media.kind,
      groupId,
    ) as { eligible: number };
    if (row.eligible === 1) return true;
  }
  return false;
}

/** The instance's acquisition row for one identity's merge group: the
 * request's exact stored spelling first, then the group walk — rows live
 * under whichever group id was live when they were filed, so approval
 * attachment and withdrawal resolve through the same walk as
 * getAcquisitionByReference (VELV-317). Folding before the exact read
 * would strand migration 16's case-collision rows: a cancellation matches
 * ids exactly or finds nothing to withdraw. */
function getAcquisitionInMergeGroup(
  instanceId: string,
  provider: string,
  kind: string,
  externalId: string,
): AcquisitionRow | undefined {
  const ownRow = S().getAcquisitionByIdentity.get(
    instanceId,
    provider,
    kind,
    externalId,
  ) as AcquisitionRow | undefined;
  if (ownRow !== undefined) return ownRow;
  // Same-identity case variants are distinct legacy identities (migration
  // 16): the walk covers only genuinely different merge aliases.
  const spelling = externalId.toLowerCase();
  for (const groupId of movieMergeGroupIds(provider, kind, externalId)) {
    if (groupId.toLowerCase() === spelling) continue;
    const row = S().getAcquisitionByIdentity.get(
      instanceId,
      provider,
      kind,
      groupId,
    ) as AcquisitionRow | undefined;
    if (row !== undefined) return row;
  }
  return undefined;
}

/** withdrawUndispatched's row predicate: never sent, never claimed, never
 * attempted — work a relocation or fork can still re-point safely. */
function isUndispatched(row: AcquisitionRow): boolean {
  return (
    (row.state === "unsent" || row.state === "blocked") &&
    row.claim_token === null &&
    row.attempt_token === null &&
    row.submitted_at === null
  );
}

/** Last-withdrawal suppression, shared by cancelRequest and the decline
 * branch of decideRequest: only undispatched work — state 'unsent' or
 * 'blocked', no claim, no attempt, no submission — and only when no other
 * active intent remains for this identity's merge group (VELV-317: a
 * request stored under any group id counts, so cancelling one user's
 * request never withdraws the row another group member still wants).
 * Withdrawal never re-points rows (moving one onto another's identity key
 * can only collide). It does delete the request's own undispatched row when
 * another group id's row already covers the release and no intent on the
 * own id remains — a group can hold several rows (filed before the merge
 * linked the ids), and two dispatchable rows of one release would add it
 * twice. When a split leaves an approval without work, removeMovieMerge's
 * repair forks it a row. Runs inside the caller's transaction; a later
 * approval re-inserts the row through INSERT OR IGNORE. */
function withdrawIfLastIntent(row: RequestRow): void {
  const instance = getConfig()?.whisparr?.instanceId;
  if (instance === undefined) return;
  // The exact stored spelling joins the walk; its own case variants do not
  // (migration 16 keeps same-identity spellings as distinct identities).
  // Merge aliases — genuinely different ids of one release — count.
  const spelling = row.external_id.toLowerCase();
  const ids = [
    row.external_id,
    ...movieMergeGroupIds(row.provider, row.kind, row.external_id),
  ].filter((id) => id === row.external_id || id.toLowerCase() !== spelling);
  let active = 0;
  for (const groupId of new Set(ids)) {
    const count = S().countActiveRequestsExcept.get(
      row.provider,
      row.kind,
      groupId,
      row.id,
    ) as { n: number };
    active += count.n;
    if (active > 0) break;
  }
  if (active === 0) {
    const shared = getAcquisitionInMergeGroup(
      instance,
      row.provider,
      row.kind,
      row.external_id,
    );
    if (shared !== undefined) S().withdrawUndispatched.run(shared.id);
    return;
  }
  // Redundant duplicate (VELV-317): the request's own id holds no further
  // intent, and another group id's row already covers the release — any row
  // except a terminal failed_permanent one dispatches or already did, and
  // the group-wide eligible check makes both rows dispatchable, so keeping
  // this one would add the release twice. Delete it if it has provably
  // never been sent, like base did on cancellation; live rows keep their
  // history. A group can hold several rows when its ids were approved
  // before the merge linked them.
  const ownRow = S().getAcquisitionByIdentity.get(
    instance,
    row.provider,
    row.kind,
    row.external_id,
  ) as AcquisitionRow | undefined;
  if (ownRow === undefined || !isUndispatched(ownRow)) return;
  for (const groupId of movieMergeGroupIds(
    row.provider,
    row.kind,
    row.external_id,
  )) {
    if (groupId.toLowerCase() === spelling) continue;
    const other = S().getAcquisitionByIdentity.get(
      instance,
      row.provider,
      row.kind,
      groupId,
    ) as AcquisitionRow | undefined;
    if (other !== undefined && other.state !== "failed_permanent") {
      S().withdrawUndispatched.run(ownRow.id);
      return;
    }
  }
}

/** Approval is transactional with the shared-acquisition attachment: two
 * approvers converge on one acquisition row per instance+identity. The actor
 * is re-read inside the transaction: the session snapshot can predate a
 * demotion, a disable or a revoked autoApprove grant while the request was in
 * flight (body read, provider pages of a bulk scan). */
export function decideRequest(
  actor: Account,
  requestId: string,
  decision: "approved" | "declined",
): RequestRecord {
  const d = open();
  return inTransaction(d, () => {
    const current = getAccount(actor.id);
    if (!current?.enabled) {
      throw new AppError(
        403,
        "forbidden",
        "decisions require an enabled account",
      );
    }
    const elevated = current.role === "admin" || current.role === "moderator";
    // The autoApprove grant is exactly permission to approve one's own request.
    // Declining someone's request still requires an elevated role.
    const selfApproving =
      decision === "approved" && current.autoApprove === true && !elevated;
    if (!elevated && !selfApproving) {
      throw new AppError(403, "forbidden", "decisions require elevated role");
    }
    const row = S().getRequest.get(requestId) as RequestRow | undefined;
    if (!row) {
      throw new AppError(404, "request_not_found", "request not found");
    }
    if (row.decision !== "pending") {
      throw new AppError(
        409,
        "request_not_pending",
        "only pending requests can be decided",
      );
    }
    if (selfApproving && row.account_id !== actor.id) {
      throw new AppError(
        403,
        "forbidden",
        "the auto-approve grant only covers your own requests",
      );
    }
    const now = Date.now();
    S().decideRequest.run(decision, now, requestId);
    if (decision === "declined") withdrawIfLastIntent(row);
    if (decision === "approved") {
      const whisparr = getConfig()?.whisparr;
      if (whisparr && !whisparr.instanceId) {
        // An approval that enqueues nothing is a silent no-op; refuse instead.
        // initializeStorage backfills this identity for upgraded installs.
        throw new AppError(
          500,
          "instance_identity_missing",
          "the configured Whisparr connection has no stored instance identity",
        );
      }
      if (whisparr?.instanceId) {
        // Delivery disabled or unset leaves actionable blocked work, never a
        // pretend success. No Whisparr at all means nothing to deliver to yet.
        const state = whisparr.delivery?.enabled ? "unsent" : "blocked";
        // The movie merge group shares one acquisition (VELV-317): attach
        // to the row the group already has — filed under whichever id was
        // live when the first request was approved — instead of filing a
        // second row for the same release. A walk hit with live work is a
        // no-op, so the worker never adds the release twice.
        let existing = getAcquisitionInMergeGroup(
          whisparr.instanceId,
          row.provider,
          row.kind,
          row.external_id,
        );
        if (existing === undefined) {
          const inserted = S().insertAcquisition.run(
            randomUUID(),
            whisparr.instanceId,
            row.provider,
            row.kind,
            row.external_id,
            state,
            state === "unsent" ? now : null,
            now,
            now,
          );
          if (inserted.changes === 0) {
            // Unique-index backstop (createRequest keeps the same shape):
            // the identity gained a row between the walk and the insert,
            // so resolve it through the same walk.
            existing = getAcquisitionInMergeGroup(
              whisparr.instanceId,
              row.provider,
              row.kind,
              row.external_id,
            );
          }
        }
        if (existing?.state === "failed_permanent") {
          // The identity already has the shared row. A terminal failed row
          // wedges it — no pass revisits it and no cancel withdraws it — so
          // a fresh approval is the deliberate recovery: reschedule the same
          // row like new work (VELV-210). Any live state stays untouched.
          S().reactivateFailedPermanent.run(
            state,
            state === "unsent" ? now : null,
            now,
            existing.id,
          );
        }
      }
    }
    return rowToRequest(S().getRequest.get(requestId) as RequestRow);
  });
}

/** Cancels only the actor's own intent; never another user's request and
 * never any external media. Withdrawal decision: when the cancelled request
 * was the LAST active intent for the identity, shared work that provably
 * never left the building — state 'unsent' or 'blocked', no claim, no
 * attempt, no submission — is withdrawn by REMOVING the shared acquisition
 * row. Nothing external ever received it, so removal deletes no media and no
 * history (request rows are untouched); removal rather than a terminal state
 * is what lets a later re-request create fresh work instead of resurrecting
 * a half-cancelled row, and a removed row can never be scheduled.
 * 'submitting', 'uncertain' and everything already observed always survives,
 * because the external system may already hold it. */
export function cancelRequest(
  actor: Account,
  requestId: string,
): RequestRecord {
  const d = open();
  return inTransaction(d, () => {
    const row = S().getRequest.get(requestId) as RequestRow | undefined;
    if (!row || row.account_id !== actor.id) {
      throw new AppError(404, "request_not_found", "request not found");
    }
    if (row.decision !== "pending" && row.decision !== "approved") {
      throw new AppError(
        409,
        "request_not_cancellable",
        "only pending or approved requests can be cancelled",
      );
    }
    S().cancelOwnRequest.run(Date.now(), requestId);
    withdrawIfLastIntent(row);
    return rowToRequest(S().getRequest.get(requestId) as RequestRow);
  });
}

/** Shared acquisition for one identity on the configured instance, or null.
 * Carries no per-user request history. Acquisitions live under whichever
 * merge-group id was stored, so the lookup walks the group, own id first. */
export function getAcquisitionByReference(
  media: MediaReference,
  instanceId?: string,
): AcquisitionRecord | null {
  assertMediaReference(media);
  const instance = instanceId ?? getConfig()?.whisparr?.instanceId;
  if (!instance) return null;
  // Active ids are lowercase (createRequest folds; migration 16 folded old
  // rows, except an active case-collision pair): fold the lookup so a
  // mixed-case reference still resolves the row, and walk the movie merge
  // group so an acquisition stored under any group id answers.
  const own = media.id.toLowerCase();
  let row = S().getAcquisitionByIdentity.get(
    instance,
    media.provider,
    media.kind,
    own,
  ) as AcquisitionRow | undefined;
  if (!row) {
    for (const groupId of movieMergeGroupIds(media.provider, media.kind, own)) {
      if (groupId === own) continue;
      row = S().getAcquisitionByIdentity.get(
        instance,
        media.provider,
        media.kind,
        groupId,
      ) as AcquisitionRow | undefined;
      if (row) break;
    }
  }
  return row ? rowToAcquisition(row) : null;
}

/** Every acquisition state on the configured instance, keyed by intentKey —
 * one read per browse, so the request-state filter never queries per row.
 * No configured instance → empty map (no acquisition can exist). */
export function listAcquisitionStates(
  instanceId?: string,
): Map<string, AcquisitionState> {
  const instance = instanceId ?? getConfig()?.whisparr?.instanceId;
  if (!instance) return new Map();
  const rows = S().listAcquisitionStates.all(instance) as Pick<
    AcquisitionRow,
    "provider" | "kind" | "external_id" | "state"
  >[];
  const states = new Map<string, AcquisitionState>();
  for (const row of rows) {
    const state = row.state as AcquisitionState;
    for (const key of identityLookupKeys(
      row.provider,
      row.kind,
      row.external_id,
    )) {
      const prev = states.get(key);
      // Group members can disagree after a merge (one imported, one not):
      // an import of any member is received for the whole group.
      states.set(
        key,
        prev === "imported" || state === "imported" ? "imported" : state,
      );
    }
  }
  return states;
}

/** One acquisition by id, or null. */
export function getAcquisition(id: string): AcquisitionRecord | null {
  const row = S().getAcquisition.get(id) as AcquisitionRow | undefined;
  return row ? rowToAcquisition(row) : null;
}

/** Schedulable work: due, unclaimed acquisitions of the configured instance,
 * ordered oldest-due first. Rows of retired identities are never returned: a
 * moved endpoint must not replay old work against the new one. */
export function listDueAcquisitions(
  now: number,
  limit = 20,
): AcquisitionRecord[] {
  const instanceId = getConfig()?.whisparr?.instanceId;
  if (!instanceId) return [];
  return (
    S().listDueAcquisitions.all(
      instanceId,
      ...SCHEDULABLE_STATES,
      now,
      limit,
    ) as AcquisitionRow[]
  ).map(rowToAcquisition);
}

/** Transactionally claims one acquisition; concurrent claims lose with 409. */
export function claimAcquisition(id: string): {
  record: AcquisitionRecord;
  claimToken: string;
} {
  const d = open();
  return inTransaction(d, () => {
    const claimToken = randomUUID();
    const now = Date.now();
    S().claimAcquisition.run(claimToken, now, now, id);
    const row = S().getAcquisition.get(id) as AcquisitionRow | undefined;
    if (!row || row.claim_token !== claimToken) {
      throw new AppError(409, "already_claimed", "acquisition already claimed");
    }
    return { record: rowToAcquisition(row), claimToken };
  });
}

/** Persists the attempt (state submitting) BEFORE any network submission.
 * A crash after this point leaves recoverable evidence instead of a blind retry. */
export function beginSubmission(
  id: string,
  claimToken: string,
): { attemptToken: string } {
  open();
  const attemptToken = randomUUID();
  const res = S().beginSubmission.run(
    attemptToken,
    Date.now(),
    Date.now(),
    id,
    claimToken,
  );
  if (res.changes === 0) {
    throw new AppError(
      409,
      "claim_lost",
      "claim or state changed; this worker is stale",
    );
  }
  return { attemptToken };
}

export function completeSubmission(
  id: string,
  claimToken: string,
  attemptToken: string,
  outcome: AttemptOutcome,
  error?: string,
): AcquisitionRecord {
  open();
  const now = Date.now();
  let res: { changes: number | bigint };
  switch (outcome) {
    case "accepted":
      res = S().completeSubmissionAccepted.run(
        now,
        now + RECHECK_DELAY_MS,
        now,
        id,
        claimToken,
        attemptToken,
      );
      break;
    case "uncertain":
      res = S().completeSubmissionUncertain.run(
        now,
        error ?? "submission outcome unknown",
        now,
        now,
        id,
        claimToken,
        attemptToken,
      );
      break;
    case "failed":
      res = S().completeSubmissionFailed.run(
        now + RECHECK_DELAY_MS,
        error ?? "submission failed",
        now,
        now,
        id,
        claimToken,
        attemptToken,
      );
      break;
    case "failed_permanent":
      res = S().completeSubmissionFailedPermanent.run(
        error ?? "submission failed permanently",
        now,
        now,
        id,
        claimToken,
        attemptToken,
      );
      break;
    default:
      throw new AppError(
        400,
        "invalid_outcome",
        "submission outcome is invalid",
      );
  }
  if (res.changes === 0) {
    throw new AppError(
      409,
      "attempt_lost",
      "claim or attempt changed; this worker is stale",
    );
  }
  return rowToAcquisition(S().getAcquisition.get(id) as AcquisitionRow);
}

/** A successful observation updates recorded state and the last-observed
 * fact; a proven absence clears the recorded facts while keeping state and
 * the last observation; an unavailable/error check never touches state, the
 * last observation, or the facts. Returns null when no row matched: the
 * row was withdrawn between listing and gating, and the caller skips it
 * instead of failing. */
export function recordAcquisitionObservation(
  id: string,
  observation: AcquisitionObservation,
  claimToken?: string,
): AcquisitionRecord | null {
  open();
  const now = Date.now();
  const claim = claimToken ?? null;
  let res: { changes: number | bigint };
  if ("state" in observation) {
    if (!OBSERVED_STATES.includes(observation.state)) {
      throw new AppError(400, "invalid_observation", "observation is invalid");
    }
    // Imported work is terminal for scheduling; other states recheck.
    const due =
      observation.state === "imported" ? null : now + RECHECK_DELAY_MS;
    // Validated, bounded item facts; a missing field keeps the stored value.
    const item = observation.item;
    const whisparrId =
      typeof item?.whisparrId === "number" && Number.isInteger(item.whisparrId)
        ? item.whisparrId
        : null;
    const whisparrPath = nonemptyString(item?.path, 4096)
      ? (item?.path as string)
      : null;
    const whisparrTitle = nonemptyString(item?.title, 300)
      ? (item?.title as string)
      : null;
    const monitored =
      typeof item?.monitored === "boolean" ? (item.monitored ? 1 : 0) : null;
    // Progress belongs to an in-flight grab only: any other observed state
    // writes NULL, so a percentage can never outlive its download. Invalid
    // values are dropped rather than stored.
    const p = observation.state === "downloading" ? observation.progress : null;
    const percent =
      typeof p?.percent === "number" &&
      Number.isInteger(p.percent) &&
      p.percent >= 0 &&
      p.percent <= 100
        ? p.percent
        : null;
    const timeleft = nonemptyString(p?.timeleft, 64)
      ? (p?.timeleft as string)
      : null;
    res = S().recordObservation.run(
      observation.state,
      now,
      due,
      whisparrId,
      whisparrPath,
      whisparrTitle,
      monitored,
      percent,
      timeleft,
      now,
      id,
      claim,
      claim,
    );
  } else if ("absent" in observation) {
    if (!nonemptyString(observation.reason, 2000)) {
      throw new AppError(400, "invalid_observation", "observation is invalid");
    }
    // Proven absence from a successful lookup is terminal: the recorded
    // facts are known false, so they are cleared; the row becomes
    // failed_permanent and is never scheduled again.
    res = S().recordAbsence.run(observation.reason, now, now, id, claim, claim);
  } else {
    if (!nonemptyString(observation.reason, 2000)) {
      throw new AppError(400, "invalid_observation", "observation is invalid");
    }
    res = S().recordObservationError.run(
      observation.reason,
      now,
      now + RECHECK_DELAY_MS,
      now,
      id,
      claim,
      claim,
    );
  }
  const row = S().getAcquisition.get(id) as AcquisitionRow | undefined;
  if (row === undefined) {
    // Withdrawn between listing and gating: no row matched, so there is
    // nothing left to observe.
    return null;
  }
  if (claim !== null && res.changes === 0) {
    throw new AppError(
      409,
      "claim_lost",
      "claim changed; this worker is stale",
    );
  }
  return rowToAcquisition(row);
}

/** True when the recorded item facts have aged past the staleness ceiling
 * while a later check failed (lastErrorAt after lastObservedAt): the caller
 * is looking at old facts, honestly labeled. Purely derived; never mutates. */
export function isObservationStale(
  record: AcquisitionRecord,
  now: number = Date.now(),
): boolean {
  return (
    record.lastObservedAt !== null &&
    record.lastErrorAt !== null &&
    record.lastErrorAt >= record.lastObservedAt &&
    now - record.lastObservedAt > STALE_OBSERVATION_MS
  );
}

/** The wire view of one identity's shared acquisition state: the projection
 * both the requests list and the catalog detail serve. null stays null. */
export function acquisitionView(
  record: AcquisitionRecord | null,
): RequestAcquisition | null {
  if (record === null) return null;
  return {
    state: record.state,
    lastError: record.lastError,
    updatedAt: record.updatedAt,
    observationStale: isObservationStale(record),
    monitored: record.whisparrMonitored,
    progress: record.progress,
  };
}

/** True only for a proven Whisparr absence recorded after a real
 * observation: the item facts were cleared because a successful lookup
 * showed the identity gone. An outage/unknown check keeps the facts and
 * never sets this. */
export function hasAuthoritativeAbsence(record: AcquisitionRecord): boolean {
  return (
    record.lastObservedAt !== null &&
    record.lastErrorAt !== null &&
    record.whisparrId === null &&
    record.whisparrPath === null &&
    record.whisparrTitle === null
  );
}

export function releaseAcquisitionClaim(id: string, claimToken: string): void {
  S().releaseClaim.run(Date.now(), id, claimToken);
}

/** Startup recovery: in-flight submissions become uncertain (reconcile by
 * identity before any re-POST); all claims die with the previous process. */
export function recoverAbandonedWork(): void {
  const d = open();
  inTransaction(d, () => {
    const now = Date.now();
    S().recoverSubmitting.run(now, now, now);
    S().releaseAllClaims.run(now);
  });
}

// --- Movie merges ---------------------------------------------------------
//
// Velvarr-wide links that fold one TPDB movie record into another at read
// time. Stored rows keep their stored ids, so an undo restores them. Ids
// are stored lowercase (migration 16's fold rule) and every lookup folds
// its input the same way. primary_id is never itself a merged_id: one hop,
// one indexed lookup per read, no cycle guard.

/** Links `mergedId` into `primaryId` Velvarr-wide. Refuses a self merge, a
 *  record that is already merged away, a target that is itself merged away
 *  (no chains), and a dependent merge: when the merged-away id is itself the
 *  primary of existing links, those links would be left pointing at a
 *  merged-away record, so the call fails with 400 `dependent_merge` until
 *  they are unmerged. The write also reconciles the group's acquisitions
 *  (VELV-336): ids approved before the link filed one row per id, so every
 *  never-sent row but one is withdrawn. */
/** Merge and split rank of one acquisition state (VELV-336). Proven
 *  Whisparr presence (an observed state) ranks first: the release lives
 *  under that row's id, and a never-sent sibling would add it a second
 *  time. Pending states (uncertain, submitting, unsent, blocked) can still
 *  produce the first add or its resolution. A failed add ranks last — it
 *  only observes itself to terminal and never re-adds, so it must not
 *  suppress viable work. failed_permanent is terminal and never ranks:
 *  both call sites filter it or fork past it. Fail-safe direction: an
 *  approved merge-group member never ends up without work or proven
 *  presence. */
function acquisitionStateRank(state: string): number {
  if (
    state === "monitoring" ||
    state === "downloading" ||
    state === "imported"
  ) {
    return 0;
  }
  if (state === "uncertain" || state === "submitting") return 1;
  if (state === "failed") return 3;
  return 2; // unsent, blocked
}

/** The merge write's acquisition reconciliation (VELV-336): ids approved
 *  before the merge linked them filed one row per id, and every such row
 *  dispatches, so one release would be added to Whisparr twice — the defect
 *  bd62e1e fixed only for approvals made after the merge. The group keeps
 *  its best-ranked row (acquisitionStateRank; equal ranks keep the group
 *  walk's order, so the primary's own row wins equal work) and every other
 *  never-sent row is withdrawn, exactly like the cancel path's
 *  redundant-duplicate withdrawal. Sent rows keep their history;
 *  failed_permanent covers nothing, so a lone unsent row beside terminal
 *  rows is never withdrawn. Runs inside the caller's transaction. */
function reconcileMergeGroupAcquisitions(
  provider: string,
  kind: string,
  primaryId: string,
): void {
  const instance = getConfig()?.whisparr?.instanceId;
  if (instance === undefined) return;
  const rows = movieMergeGroupIds(provider, kind, primaryId)
    .map(
      (id) =>
        S().getAcquisitionByIdentity.get(instance, provider, kind, id) as
          AcquisitionRow | undefined,
    )
    .filter((row): row is AcquisitionRow => row !== undefined);
  const coverage = rows.filter((row) => row.state !== "failed_permanent");
  if (coverage.length === 0) return;
  const keep = coverage.reduce((best, row) =>
    acquisitionStateRank(row.state) < acquisitionStateRank(best.state)
      ? row
      : best,
  );
  for (const row of coverage) {
    if (row.id !== keep.id && isUndispatched(row)) {
      S().withdrawUndispatched.run(row.id);
    }
  }
}

export function recordMovieMerge(
  mergedId: string,
  primaryId: string,
  createdBy: string,
): void {
  const merged = mergedId.toLowerCase();
  const primary = primaryId.toLowerCase();
  if (merged === primary) {
    throw new AppError(400, "self_merge", "A record cannot merge into itself.");
  }
  const d = open();
  inTransaction(d, () => {
    if (S().getMovieMerge.get(merged)) {
      throw new AppError(
        400,
        "already_merged",
        "This record is already merged away.",
      );
    }
    if (S().getMovieMerge.get(primary)) {
      throw new AppError(
        400,
        "primary_merged",
        "The target record is itself merged away; undo that merge first.",
      );
    }
    if (listMovieMergesFor(merged).length > 0) {
      throw new AppError(
        400,
        "dependent_merge",
        "Other records are merged into this one; unmerge them first.",
      );
    }
    S().insertMovieMerge.run(merged, primary, createdBy, Date.now());
    // One dispatchable row per merge group (VELV-336): rows the group's ids
    // filed before this link are reconciled here, so a due pass can never
    // add the release twice.
    reconcileMergeGroupAcquisitions("tpdb", "movie", primary);
  });
}

/** Deletes the one link row; every stored reference reads the old way
 * again. Returns false when no link exists. The split repairs shared
 * acquisition work in the same transaction (VELV-317): while the link
 * held, one undispatched row could serve every alias's active approval,
 * and after the delete the two sides are separate releases again — so each
 * split side that still holds an active approved request and no row of its
 * own gets one fork of the group's work, or its approval could never
 * dispatch. A never-sent source keeps its state; after the merge's
 * withdrawal (VELV-336) any survivor outcome forks as fresh unsent
 * delivery — the survivor's terminal state never strands the split side.
 * One fork per side, never per alias: aliases that remain
 * linked after this unmerge are still one release. */
export function removeMovieMerge(mergedId: string): boolean {
  const folded = mergedId.toLowerCase();
  const d = open();
  return inTransaction(d, () => {
    // The split sides must be resolved before the delete: afterwards the
    // merged-away id's group is itself alone.
    const link = S().getMovieMerge.get(folded) as
      { merged_id: string; primary_id: string } | undefined;
    const removed = Number(S().deleteMovieMerge.run(folded).changes) > 0;
    if (removed && link !== undefined) {
      repairSplitAcquisitions([
        [folded],
        [
          link.primary_id,
          ...listMovieMergesFor(link.primary_id).filter((id) => id !== folded),
        ],
      ]);
    }
    return removed;
  });
}

/** The unmerge half of VELV-317. Each side keeps the rows it already
 * holds; a side without a row gets one fork of the group's undispatched
 * row, filed under its first id with an approved request. The fork keys on
 * the request's decision alone, never on requester eligibility: a disabled
 * account's approval stays approved and resumes when the account is
 * re-enabled, and the delivery loop is what gates dispatch on eligibility
 * (VELV-326). A side whose
 * intents are all gone loses its undispatched rows — they provably have no
 * requester left, and nothing external ever received them. Dispatched or
 * observed rows never move or fork: Whisparr already holds that add under
 * the holding id, and a copy would only decay to a proven absence. Merges
 * exist only for tpdb movies, so provider and kind are fixed here. Runs
 * inside removeMovieMerge's transaction. */
function repairSplitAcquisitions(sides: string[][]): void {
  const instance = getConfig()?.whisparr?.instanceId;
  if (instance === undefined) return;
  const sidesWithRows = sides.map((side) => ({
    side,
    rows: side
      .map((id) =>
        S().getAcquisitionByIdentity.get(instance, "tpdb", "movie", id),
      )
      .filter((row): row is AcquisitionRow => row !== undefined),
  }));
  const allRows = sidesWithRows.flatMap(({ rows }) => rows);
  // VELV-336: a never-sent source keeps its state and schedule; any other
  // state forks as fresh unsent delivery — the split side is its own
  // release again, and the survivor's outcome (sent, failed, even a
  // terminal absence observed under the survivor's id) never proves this
  // side's release absent. Fail-safe: the side's approval keeps work.
  const source = allRows.find((row) => isUndispatched(row)) ?? allRows[0];
  if (source !== undefined) {
    const now = Date.now();
    // An undispatched source keeps its own state and schedule; a sent
    // source forks as fresh unsent work due now.
    const forkedState = isUndispatched(source) ? source.state : "unsent";
    const forkedDue = isUndispatched(source) ? source.due_at : now;
    for (const { side, rows } of sidesWithRows) {
      if (rows.length > 0) continue;
      const target = side.find(
        (id) =>
          (
            S().hasApprovedRequest.get("tpdb", "movie", id) as {
              approved: number;
            }
          ).approved === 1,
      );
      if (target === undefined) continue;
      S().insertAcquisition.run(
        randomUUID(),
        instance,
        "tpdb",
        "movie",
        target,
        forkedState,
        forkedDue,
        source.created_at,
        now,
      );
    }
  }
  for (const { side, rows } of sidesWithRows) {
    const activeLeft = side.some(
      (id) =>
        (
          S().listActiveRequestsForIdentity.all(
            "tpdb",
            "movie",
            id,
            "",
          ) as unknown[]
        ).length > 0,
    );
    if (activeLeft) continue;
    for (const row of rows) {
      if (isUndispatched(row)) S().withdrawUndispatched.run(row.id);
    }
  }
}

/** The one merge link whose merged-away id is `mergedId`, or null. */
export function getMovieMerge(mergedId: string): {
  mergedId: string;
  primaryId: string;
  createdAt: number;
  createdBy: string;
} | null {
  const row = S().getMovieMerge.get(mergedId.toLowerCase()) as
    | {
        merged_id: string;
        primary_id: string;
        created_by: string;
        created_at: number;
      }
    | undefined;
  return row
    ? {
        mergedId: row.merged_id,
        primaryId: row.primary_id,
        createdAt: row.created_at,
        createdBy: row.created_by,
      }
    : null;
}

/** Merged-away ids pointing at `primaryId`, sorted. */
export function listMovieMergesFor(primaryId: string): string[] {
  return (
    S().listMovieMergesForPrimary.all(primaryId.toLowerCase()) as {
      merged_id: string;
    }[]
  ).map((row) => row.merged_id);
}

/** The sorted lowercase pair that keys one TPDB merge submission no
 *  matter which record was the viewed source. */
function tpdbMergePairKey(a: string, b: string): string {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x < y ? `${x}|${y}` : `${y}|${x}`;
}

/** Stores a TPDB merge submission row: `sourceId` merges into `targetId`
 *  on TPDB. `state` says what the row knows: "confirmed" after TPDB's own
 *  word, "unknown" when the form POST left without TPDB's answer.
 *  `resolvedSceneId` records the numeric TPDB id the form received once
 *  the POST left; null only before it. One row exists per canonical pair;
 *  a rewrite replaces it. */
export function recordTpdbMergeSubmission(
  sourceId: string,
  targetId: string,
  submittedBy: string,
  message: string | null,
  state: "confirmed" | "unknown" = "confirmed",
  resolvedSceneId: number | null = null,
): void {
  S().putTpdbMergeSubmission.run(
    sourceId.toLowerCase(),
    targetId.toLowerCase(),
    submittedBy,
    Date.now(),
    message,
    state,
    resolvedSceneId,
    tpdbMergePairKey(sourceId, targetId),
  );
}

/** Atomically locks one pair against a second submission: inserts the
 *  unknown-state row before any upstream call, and the pair key's UNIQUE
 *  index makes a simultaneous reserve of the same pair fail, whichever
 *  direction each caller came from. False means the pair is already
 *  held. The caller must land the outcome through
 *  recordTpdbMergeSubmission or free the pair through
 *  releaseTpdbMergeSubmission. */
export function reserveTpdbMergeSubmission(
  sourceId: string,
  targetId: string,
  submittedBy: string,
): boolean {
  try {
    S().reserveTpdbMergeSubmission.run(
      sourceId.toLowerCase(),
      targetId.toLowerCase(),
      submittedBy,
      Date.now(),
      tpdbMergePairKey(sourceId, targetId),
    );
    return true;
  } catch (error) {
    // node:sqlite reports both the pair key's and the primary key's
    // refusal as "UNIQUE constraint failed"; any other error is a fault.
    if (
      error instanceof Error &&
      /UNIQUE constraint failed/.test(error.message)
    )
      return false;
    throw error;
  }
}

/** Removes one pair's submission row after a known no-write answer (a
 *  failure before the form POST left, TPDB's own refusal), so the pair
 *  stays submittable. */
export function releaseTpdbMergeSubmission(
  sourceId: string,
  targetId: string,
): void {
  const x = sourceId.toLowerCase();
  const y = targetId.toLowerCase();
  S().releaseTpdbMergeSubmission.run(x, y, y, x);
}

/** Stamps the pair's submission row with the numeric TPDB id the merge
 *  form carried, whatever the submit's outcome: a confirmed submit
 *  records it with the outcome row, and a submit whose word TPDB never
 *  gave keeps it on the unknown lock row, so an operator can audit what
 *  was sent (VELV-410 send-back, audit-id-loss). */
export function stampTpdbMergeSubmissionScene(
  sourceId: string,
  targetId: string,
  resolvedSceneId: number,
): void {
  const x = sourceId.toLowerCase();
  const y = targetId.toLowerCase();
  S().stampTpdbMergeSubmissionScene.run(resolvedSceneId, x, y, y, x);
}

/** The newest TPDB merge submission for the pair, in either direction, or
 *  null. `state` distinguishes a TPDB-confirmed merge from a submit whose
 *  result TPDB never stated; both lock the pair against a resubmit. */
export function getTpdbMergeSubmission(
  a: string,
  b: string,
): {
  sourceId: string;
  submittedAt: number;
  message: string | null;
  state: "confirmed" | "unknown";
} | null {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  const row = S().getTpdbMergeSubmission.get(x, y, y, x) as
    | {
        source_id: string;
        submitted_at: number;
        message: string | null;
        state: "confirmed" | "unknown";
      }
    | undefined;
  return row
    ? {
        sourceId: row.source_id,
        submittedAt: row.submitted_at,
        message: row.message,
        state: row.state,
      }
    : null;
}

/** The folded ids of one identity's full merge group, including the input
 *  id. For a tpdb movie the group is the record's primary plus everything
 *  merged into that primary (a merged-away input is covered through its
 *  link); every other provider and kind is a group of one. Requests and
 *  acquisitions are stored under whichever group id was live at write
 *  time, so identity lookups walk this list. */
export function movieMergeGroupIds(
  provider: string,
  kind: string,
  id: string,
): string[] {
  const folded = id.toLowerCase();
  if (provider !== "tpdb" || kind !== "movie") return [folded];
  const link = getMovieMerge(folded);
  if (link) {
    const group = [link.primaryId, ...listMovieMergesFor(link.primaryId)];
    return [...new Set(group)];
  }
  return [folded, ...listMovieMergesFor(folded)];
}

/** Every merged-away id, lowercase. The table holds one row per user merge,
 *  so a full scan is the cheap shape. */
export function mergedMovieIdSet(): Set<string> {
  return new Set(
    (S().listAllMovieMerges.all() as { merged_id: string }[]).map(
      (row) => row.merged_id,
    ),
  );
}

export function closeStorage(): void {
  stmts = null;
  if (db) {
    try {
      db.close();
    } catch {
      // already closed
    }
    db = null;
  }
}
