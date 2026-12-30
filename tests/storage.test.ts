import assert from "node:assert/strict";
import test, { after } from "node:test";
import * as fc from "fast-check";
import {
  createCipheriv,
  createHmac,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { rmTempDir, testTempDir } from "./setup.ts";
import { AppError } from "../src/server/http.ts";
import type {
  Account,
  AcquisitionRecord,
  CatalogDetail,
  CatalogReference,
  CatalogTagSelection,
  ExternalUser,
  IntegrationConfig,
  MediaKind,
  MediaReference,
  RequestRecord,
} from "../src/lib/contracts.ts";
import { DISCOVER_SHELVES } from "../src/lib/contracts.ts";
import { acquisitionPhase } from "../src/lib/status.ts";
import type { RequestPageQuery } from "../src/server/storage.ts";

process.env.VELVARR_ORIGIN = "http://127.0.0.1:5577";
process.env.VELVARR_SETUP_SECRET = "setup-secret-for-tests-0123456789abcdef";
const KEY_A = "11".repeat(32);
const KEY_B = "22".repeat(32);
process.env.VELVARR_SECRET_KEY = KEY_A;

const storage = await import("../src/server/storage.ts");
const security = await import("../src/server/security.ts");
const { DatabaseSync } = await import("node:sqlite");

let currentDir = "";
function freshDir(): string {
  storage.closeStorage();
  rmTempDir(currentDir);
  currentDir = testTempDir("velvarr-storage-");
  process.env.VELVARR_DATA_DIR = currentDir;
  return currentDir;
}

after(() => {
  storage.closeStorage();
  rmTempDir(currentDir);
  currentDir = "";
});

function ownerUser(): ExternalUser {
  return {
    id: "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6",
    name: "Owner",
    isDisabled: false,
    enableRemoteAccess: true,
    enableMediaPlayback: true,
    isAdministrator: true,
  };
}

function otherUser(): ExternalUser {
  return {
    ...ownerUser(),
    id: "ffffffffffffffffffffffffffffffff",
    name: "Requester",
  };
}

function accountFixture(): Account {
  return {
    id: ownerUser().id,
    name: "Owner",
    role: "admin",
    enabled: true,
    libraryIds: [],
    isOwner: true,
    autoApprove: false,
    proseSearch: false,
    mergeDuplicates: false,
    joinedAt: 0,
  };
}

function testConfig(): IntegrationConfig {
  return {
    jellyfin: {
      url: "http://127.0.0.1:8096/jellyfin",
      externalUrl: "https://media.example.org/jellyfin",
      apiKey: "jf-admin-key",
      serverId: "0123456789abcdef0123456789abcdef",
      libraryIds: [
        "11111111111111111111111111111111",
        "22222222222222222222222222222222",
      ],
    },
    whisparr: { url: "http://127.0.0.1:6969", apiKey: "whisparr-key" },
  };
}

function dbFiles(dir: string): string {
  return readdirSync(dir)
    .map((f) => readFileSync(join(dir, f), "latin1"))
    .join("\n");
}

// A rewind below version 14 must shed migration 14's indexes: they never
// existed at that version, and replaying their CREATE INDEX must succeed.
const MIGRATION_14_INDEXES = [
  "requests_created",
  "requests_account_created",
  "requests_modified",
  "requests_account_modified",
  "requests_pending",
];
const DROP_MIGRATION_14 = MIGRATION_14_INDEXES.map(
  (name) => `DROP INDEX IF EXISTS ${name};`,
).join("\n");
// A rewind below version 15 must shed migration 15's column, or replaying its
// ADD COLUMN fails as a duplicate.
const DROP_MIGRATION_15 = "ALTER TABLE accounts DROP COLUMN prose_search;";
// A rewind below version 18 must shed migration 18's submissions table, or
// replaying it fails as a duplicate.
const DROP_MIGRATION_18 = "DROP TABLE IF EXISTS tpdb_merge_submissions;";
// A rewind below version 20 must shed migration 20's pair key index and
// column, or replaying them fails as duplicates.
const DROP_MIGRATION_20 = `
  DROP INDEX IF EXISTS tpdb_merge_submissions_pair;
  ALTER TABLE tpdb_merge_submissions DROP COLUMN pair_key;
`;
// A rewind below version 21 must shed migration 21's release requests
// table (its indexes ride on the table), or replaying the migration fails
// as a duplicate.
const DROP_MIGRATION_21 = "DROP TABLE IF EXISTS release_requests;";
// A rewind below version 23 must shed migration 23's numeric-id audit
// column, or replaying its ADD COLUMN fails as a duplicate.
const DROP_MIGRATION_23 =
  "ALTER TABLE tpdb_merge_submissions DROP COLUMN resolved_scene_id;";
// A rewind below version 19 must shed migration 19's state column and,
// through migration 20's drop above, its pair key index and column, or
// replaying them fails as duplicates.
const DROP_MIGRATION_19 = `
  ${DROP_MIGRATION_20}
  ALTER TABLE tpdb_merge_submissions DROP COLUMN state;
`;
// A rewind below version 17 must shed migration 17's merge link table and
// grant column, or replaying them fails as duplicates. Every such rewind is
// also below 18, so it sheds migration 18 first.
const DROP_MIGRATION_17 = `
  ${DROP_MIGRATION_18}
  DROP INDEX IF EXISTS movie_merges_primary;
  DROP TABLE IF EXISTS movie_merges;
  ALTER TABLE accounts DROP COLUMN merge_duplicates;
`;

test("import is lazy: no data dir or sqlite file is created", () => {
  const dir = freshDir();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  // Module already imported; without a storage call nothing may exist on disk.
  assert.ok(
    !existsSync(dir),
    "importing storage must not create the data directory",
  );
  assert.equal(storage.isInitialized(), false);
  assert.ok(
    existsSync(join(dir, "velvarr.sqlite")),
    "first storage call opens the database",
  );
});

test("bootstrap creates exactly one owner with a valid grant; second bootstrap is rejected without overwriting", () => {
  freshDir();
  const cfg = testConfig();
  const grant = storage.bootstrap(cfg, ownerUser(), "jf-owner-token");
  assert.equal(grant.account.isOwner, true);
  assert.equal(grant.account.role, "admin");
  assert.equal(grant.account.enabled, true);
  assert.deepEqual(grant.account.libraryIds, cfg.jellyfin.libraryIds);
  assert.ok(grant.expiresAt > Date.now());

  assert.throws(
    () =>
      storage.bootstrap(
        { ...cfg, jellyfin: { ...cfg.jellyfin, apiKey: "attacker-key" } },
        otherUser(),
        "t",
      ),
    (e: { code: string }) => e.code === "already_initialized",
  );
  // Config untouched by the losing race.
  assert.equal(storage.getConfig()?.jellyfin.apiKey, "jf-admin-key");
  const accounts = storage.listAccounts();
  assert.equal(accounts.length, 1);
  const first = accounts[0];
  assert.ok(first, "owner row must exist");
  assert.equal(first.isOwner, true);
  assert.equal(storage.getSession(grant.token)?.account.id, ownerUser().id);
});

test("bootstrap rejects invalid identity instead of creating an arbitrary owner", () => {
  freshDir();
  assert.throws(() =>
    storage.bootstrap(testConfig(), { ...ownerUser(), id: "" }, "t"),
  );
  assert.throws(() => storage.bootstrap(testConfig(), ownerUser(), ""));
  assert.equal(storage.isInitialized(), false);
});

test("import admits nothing: new users disabled requesters without libraries; existing keep grants and owner", () => {
  freshDir();
  storage.bootstrap(testConfig(), ownerUser(), "jf-owner-token");
  const imported = storage.importAccounts([otherUser(), ownerUser()]);
  assert.equal(imported.length, 2);
  const req = imported.find((a) => a.id === otherUser().id) as {
    enabled: boolean;
    role: string;
    libraryIds: string[];
  };
  assert.equal(req.enabled, false);
  assert.equal(req.role, "requester");
  assert.deepEqual(req.libraryIds, []);
  const owner = imported.find((a) => a.id === ownerUser().id) as {
    isOwner: boolean;
    role: string;
    enabled: boolean;
  };
  assert.equal(owner.isOwner, true);
  assert.equal(owner.enabled, true);
  assert.equal(storage.listAccounts().length, 2);
  // Disabled import cannot log in.
  assert.throws(
    () => storage.createSession(otherUser().id, "jf-token"),
    (e: { code: string }) => e.code === "account_disabled",
  );
});

test("sessions survive restart encrypted; wrong key refuses without data loss; right key restores access", () => {
  const dir = freshDir();
  const cfg = testConfig();
  const grant = storage.bootstrap(cfg, ownerUser(), "jf-owner-token");
  const [acct] = storage.importAccounts([otherUser()]);
  assert.ok(acct, "imported account must exist");
  storage.updateAccount(acct.id, {
    enabled: true,
    role: "requester",
    libraryIds: ["11111111111111111111111111111111"],
  });
  const userGrant = storage.createSession(acct.id, "jf-user-token");

  storage.closeStorage();
  process.env.VELVARR_SECRET_KEY = KEY_B;
  assert.throws(
    () => storage.getConfig(),
    (e: { code: string }) => e.code === "secret_key_mismatch",
  );
  // The token hash is keyed, so under another key the row itself no longer
  // resolves: the session reads as gone instead of failing at decrypt.
  assert.equal(
    storage.getSession(userGrant.token),
    null,
    "a session issued under another key must not resolve after a key change",
  );

  process.env.VELVARR_SECRET_KEY = KEY_A;
  assert.equal(
    storage.getSession(userGrant.token)?.jellyfinToken,
    "jf-user-token",
  );
  assert.equal(storage.getSession(grant.token)?.account.isOwner, true);
  assert.equal(storage.getConfig()?.jellyfin.serverId, cfg.jellyfin.serverId);
  // Restarted database is still ours and schema-valid.
  assert.equal(storage.isInitialized(), true);

  storage.closeStorage();
  const raw = dbFiles(dir);
  assert.ok(
    !raw.includes("jf-user-token"),
    "user token must not be stored in plaintext",
  );
  assert.ok(
    !raw.includes("jf-admin-key"),
    "config secrets must not be stored in plaintext",
  );
  assert.ok(!raw.includes(KEY_A), "the encryption key must never be persisted");
  assert.ok(
    !raw.includes(userGrant.token),
    "session tokens must be stored hashed only",
  );
});

test("revocation is immediate: explicit revoke, expiry path, and grant change kill sessions", () => {
  const dir = freshDir();
  storage.bootstrap(testConfig(), ownerUser(), "jf-owner-token");
  const [acct] = storage.importAccounts([otherUser()]);
  assert.ok(acct, "imported account must exist");
  storage.updateAccount(acct.id, {
    enabled: true,
    role: "requester",
    libraryIds: ["11111111111111111111111111111111"],
  });
  const grant = storage.createSession(acct.id, "jf-token-1");

  storage.revokeSession(grant.token);
  assert.equal(storage.getSession(grant.token), null);
  // Revoking again is a no-op.
  storage.revokeSession(grant.token);

  // Expiry path: a session whose expires_at is already past must read as
  // no session AND delete the row — not merely hide it.
  const expired = storage.createSession(acct.id, "jf-token-expired");
  const rawExpired = new DatabaseSync(join(dir, "velvarr.sqlite"));
  rawExpired
    .prepare("UPDATE sessions SET expires_at = ? WHERE token_hash = ?")
    .run(Date.now() - 1000, tokenHash(expired.token));
  rawExpired.close();
  assert.equal(storage.getSession(expired.token), null);
  const rawAfter = new DatabaseSync(join(dir, "velvarr.sqlite"));
  const left = rawAfter
    .prepare("SELECT count(*) AS n FROM sessions WHERE token_hash = ?")
    .get(tokenHash(expired.token)) as { n: number };
  rawAfter.close();
  assert.equal(left.n, 0, "expired session row must be deleted on read");

  const grant2 = storage.createSession(acct.id, "jf-token-2");
  storage.updateAccount(acct.id, {
    enabled: true,
    role: "requester",
    libraryIds: ["22222222222222222222222222222222"],
  });
  assert.equal(
    storage.getSession(grant2.token),
    null,
    "library grant change must revoke existing sessions",
  );

  const grant3 = storage.createSession(acct.id, "jf-token-3");
  storage.updateAccount(acct.id, {
    enabled: false,
    role: "requester",
    libraryIds: ["22222222222222222222222222222222"],
  });
  assert.equal(
    storage.getSession(grant3.token),
    null,
    "disabled account must invalidate sessions",
  );
});

test("expired sessions are swept: on issue and at boot, not only on presentation", () => {
  const dir = freshDir();
  storage.bootstrap(testConfig(), ownerUser(), "jf-owner-token");
  const grant = storage.createSession(ownerUser().id, "jf-token-live");
  const raw = new DatabaseSync(join(dir, "velvarr.sqlite"));
  raw
    .prepare("UPDATE sessions SET expires_at = ? WHERE token_hash = ?")
    .run(Date.now() - 1000, tokenHash(grant.token));
  raw.close();

  // Issuing another session sweeps the expired row.
  storage.createSession(ownerUser().id, "jf-token-next");
  const afterIssue = new DatabaseSync(join(dir, "velvarr.sqlite"));
  const leftAfterIssue = afterIssue
    .prepare("SELECT count(*) AS n FROM sessions WHERE token_hash = ?")
    .get(tokenHash(grant.token)) as { n: number };
  afterIssue.close();
  assert.equal(leftAfterIssue.n, 0, "issueSession must sweep expired rows");

  // A second expired row survives until boot: initializeStorage sweeps it.
  const second = storage.createSession(ownerUser().id, "jf-token-second");
  const raw2 = new DatabaseSync(join(dir, "velvarr.sqlite"));
  raw2
    .prepare("UPDATE sessions SET expires_at = ? WHERE token_hash = ?")
    .run(Date.now() - 1000, tokenHash(second.token));
  raw2.close();
  storage.closeStorage();
  storage.initializeStorage();
  const afterBoot = new DatabaseSync(join(dir, "velvarr.sqlite"));
  const leftAfterBoot = afterBoot
    .prepare("SELECT count(*) AS n FROM sessions WHERE token_hash = ?")
    .get(tokenHash(second.token)) as { n: number };
  afterBoot.close();
  assert.equal(leftAfterBoot.n, 0, "boot must sweep expired rows");
});

test("library grants stay conservative: escalation rejected, valid subset accepted, owner protected", () => {
  freshDir();
  const grant = storage.bootstrap(testConfig(), ownerUser(), "jf-owner-token");
  const [acct] = storage.importAccounts([otherUser()]);
  assert.ok(acct, "imported account must exist");

  assert.throws(
    () =>
      storage.updateAccount(acct.id, {
        enabled: true,
        role: "admin",
        libraryIds: ["33333333333333333333333333333333"],
      }),
    (e: { code: string }) => e.code === "unknown_library",
  );
  assert.deepEqual(storage.getAccount(acct.id)?.libraryIds, []);
  assert.equal(storage.getAccount(acct.id)?.role, "requester");

  const updated = storage.updateAccount(acct.id, {
    enabled: true,
    role: "moderator",
    libraryIds: [
      "11111111111111111111111111111111",
      "22222222222222222222222222222222",
    ],
  });
  assert.equal(updated.role, "moderator");

  assert.throws(
    () =>
      storage.updateAccount(grant.account.id, {
        enabled: false,
        role: "admin",
        libraryIds: [],
      }),
    (e: { code: string }) => e.code === "owner_protected",
  );
  assert.throws(
    () =>
      storage.updateAccount(grant.account.id, {
        enabled: true,
        role: "requester",
        libraryIds: [],
      }),
    (e: { code: string }) => e.code === "owner_protected",
  );
  assert.equal(storage.getAccount(grant.account.id)?.enabled, true);
  assert.equal(storage.getAccount(grant.account.id)?.role, "admin");
});

test("saveConfig pins the Jellyfin server identity", () => {
  freshDir();
  storage.bootstrap(testConfig(), ownerUser(), "jf-owner-token");
  const cfg = testConfig();
  cfg.jellyfin.serverId = "fffffffffffffffffffffffffffffffe";
  assert.throws(
    () => storage.saveConfig(cfg),
    (e: { code: string }) => e.code === "server_mismatch",
  );
  assert.throws(
    () =>
      storage.saveConfig({
        jellyfin: { ...testConfig().jellyfin, serverId: "nothex" },
      }),
    (e: { code: string }) => e.code === "invalid_config",
  );
});

test("malformed whisparr block is rejected and never persisted; valid one round-trips", () => {
  freshDir();
  storage.bootstrap(testConfig(), ownerUser(), "jf-owner-token");
  const bad = testConfig();
  bad.whisparr = { url: "http://127.0.0.1:6969", apiKey: "" };
  assert.throws(
    () => storage.saveConfig(bad),
    (e: { code: string }) => e.code === "invalid_config",
  );
  // Rejected config must not replace the persisted one.
  const kept = storage.getConfig()?.whisparr;
  assert.equal(kept?.url, "http://127.0.0.1:6969");
  assert.equal(kept?.apiKey, "whisparr-key");
  assert.ok(kept?.instanceId, "bootstrap assigns a Whisparr instance identity");
  assert.equal(kept?.delivery, undefined);

  const good = testConfig();
  good.whisparr = { url: "http://127.0.0.1:7000", apiKey: "new-key" };
  storage.saveConfig(good);
  const saved = storage.getConfig()?.whisparr;
  assert.equal(saved?.url, "http://127.0.0.1:7000");
  assert.equal(saved?.apiKey, "new-key");
});

test("Discord settings extend an old config and survive restart encrypted", () => {
  const dir = freshDir();
  storage.bootstrap(
    { ...testConfig(), providers: { tpdbApiToken: "synthetic-tpdb-token" } },
    ownerUser(),
    "jf-owner-token",
  );
  storage.closeStorage();
  const original = storage.getConfig();
  assert.ok(original);
  assert.equal(original.discord, undefined);

  const token = "synthetic-storage-webhook-token";
  const discord = {
    webhookUrl: `https://discord.com/api/webhooks/123456789012345678/${token}`,
    includeTitles: false,
  };
  storage.saveConfig({ ...original, discord });
  assert.deepEqual(storage.getConfig(), { ...original, discord });

  // Inspect the live WAL before closeStorage checkpoints it.
  for (const name of ["velvarr.sqlite", "velvarr.sqlite-wal"]) {
    const bytes = readFileSync(join(dir, name));
    assert.ok(
      !bytes.includes(discord.webhookUrl),
      `${name} exposes the webhook`,
    );
    assert.ok(!bytes.includes(token), `${name} exposes the webhook token`);
  }
  storage.closeStorage();
  assert.deepEqual(storage.getConfig(), { ...original, discord });
  const raw = dbFiles(dir);
  assert.ok(!raw.includes(discord.webhookUrl));
  assert.ok(!raw.includes(token));
});

test("invalid Discord settings fail without changes to stored config", () => {
  freshDir();
  storage.bootstrap(testConfig(), ownerUser(), "jf-owner-token");
  const original = storage.getConfig();
  assert.ok(original);
  const webhookUrl =
    "https://discord.com/api/webhooks/123456789012345678/synthetic-validation-token";
  storage.saveConfig({
    ...original,
    discord: { webhookUrl, includeTitles: true },
  });
  const saved = storage.getConfig();
  const invalid: unknown[] = [
    null,
    [],
    "",
    1,
    false,
    { webhookUrl: "" },
    { webhookUrl: null },
    { webhookUrl: 123 },
    { webhookUrl: false },
    { webhookUrl: [] },
    { webhookUrl: "not a URL" },
    { webhookUrl: webhookUrl.replace("https:", "http:") },
    { webhookUrl: webhookUrl.replace("discord.com", "example.org") },
    {
      webhookUrl: webhookUrl.replace("discord.com", "discord.com.example.org"),
    },
    { webhookUrl: webhookUrl.replace("discord.com", "discord.com:8443") },
    { webhookUrl: webhookUrl.replace("discord.com", "user@discord.com") },
    { webhookUrl: `${webhookUrl}?wait=true` },
    { webhookUrl: `${webhookUrl}#fragment` },
    { webhookUrl: `${webhookUrl}/extra` },
    { webhookUrl: webhookUrl.replace("123456789012345678", "not-numeric") },
    { webhookUrl: `${webhookUrl}${"x".repeat(2048)}` },
    { includeTitles: null },
    { includeTitles: "false" },
    { includeTitles: 0 },
    { includeTitles: [] },
    { includeTitles: {} },
  ];
  for (const discord of invalid) {
    assert.throws(
      () => storage.saveConfig({ ...original, discord } as IntegrationConfig),
      (e: AppError) => e.status === 400 && e.code === "invalid_config",
    );
    assert.deepEqual(storage.getConfig(), saved);
  }
  storage.closeStorage();
  assert.deepEqual(storage.getConfig(), saved);
});

test("Discord fields save independently and preserve unrelated configuration", () => {
  freshDir();
  storage.bootstrap(testConfig(), ownerUser(), "jf-owner-token");
  const original = storage.getConfig();
  assert.ok(original);
  const webhookUrl =
    "https://discordapp.com/api/webhooks/123456789012345678/synthetic-optional-token/";
  for (const discord of [
    {},
    { includeTitles: false },
    { includeTitles: true },
    { webhookUrl },
  ]) {
    storage.saveConfig({ ...original, discord });
    assert.deepEqual(storage.getConfig(), { ...original, discord });
  }
  storage.saveConfig(original);
  assert.deepEqual(storage.getConfig(), original);
});

test("Discord title overrides accept booleans only", () => {
  freshDir();
  storage.bootstrap(testConfig(), ownerUser(), "jf-owner-token");
  const original = storage.getConfig();
  assert.ok(original);
  fc.assert(
    fc.property(fc.jsonValue(), (includeTitles) => {
      const config = {
        ...original,
        discord: { includeTitles },
      } as IntegrationConfig;
      if (typeof includeTitles === "boolean") {
        storage.saveConfig(config);
        assert.deepEqual(storage.getConfig(), config);
      } else {
        const saved = storage.getConfig();
        assert.throws(
          () => storage.saveConfig(config),
          (e: AppError) => e.status === 400 && e.code === "invalid_config",
        );
        assert.deepEqual(storage.getConfig(), saved);
      }
    }),
    { seed: 248, numRuns: 100, examples: [[false], [true], [null]] },
  );
});

test("natural-language search settings are validated; a valid set round-trips", () => {
  freshDir();
  storage.bootstrap(testConfig(), ownerUser(), "jf-owner-token");
  const prose = {
    proseChatEnabled: true,
    proseChatUrl: "http://127.0.0.1:11434/v1",
    proseChatModel: "llama3.1:8b",
    proseChatApiKey: "chat-key",
  };
  storage.saveConfig({ ...testConfig(), providers: prose });
  assert.deepEqual(storage.getConfig()?.providers, prose);

  const rejects = (providers: Record<string, unknown>) =>
    assert.throws(
      () =>
        storage.saveConfig({
          ...testConfig(),
          providers: { ...prose, ...providers },
        } as IntegrationConfig),
      (e: AppError) => e.status === 400 && e.code === "invalid_config",
    );
  rejects({ proseChatModel: "bad\u0007" });
  rejects({ proseChatEnabled: "yes" });
  rejects({ proseChatUrl: "" });
  rejects({ proseChatUrl: `http://127.0.0.1/${"a".repeat(2048)}` });
  rejects({ proseChatApiKey: "has space" });
  rejects({ proseChatApiKey: "k".repeat(513) });
  // Rejected settings never replace the stored ones.
  assert.deepEqual(storage.getConfig()?.providers, prose);
});

test("missing encryption key blocks storage operations but not lazy status", () => {
  freshDir();
  delete process.env.VELVARR_SECRET_KEY;
  assert.equal(storage.isInitialized(), false);
  assert.throws(
    () => storage.bootstrap(testConfig(), ownerUser(), "jf-owner-token"),
    (e: { code: string }) => e.code === "secret_key_invalid",
  );
  process.env.VELVARR_SECRET_KEY = KEY_A;
  storage.bootstrap(testConfig(), ownerUser(), "jf-owner-token");
  delete process.env.VELVARR_SECRET_KEY;
  assert.throws(
    () => storage.getConfig(),
    (e: { code: string }) => e.code === "secret_key_invalid",
  );
  process.env.VELVARR_SECRET_KEY = KEY_A;
});

test("foreign and future databases are refused without data loss", async () => {
  let dir = freshDir();
  const foreign = new DatabaseSync(join(dir, "velvarr.sqlite"));
  foreign.exec("PRAGMA application_id = 1094862650");
  foreign.exec("CREATE TABLE someones_data (a INTEGER)");
  foreign.close();
  assert.throws(
    () => storage.isInitialized(),
    (e: { code: string }) => e.code === "foreign_database",
  );

  dir = freshDir();
  const future = new DatabaseSync(join(dir, "velvarr.sqlite"));
  future.exec("PRAGMA application_id = 0x564c5652");
  future.exec("PRAGMA user_version = 99");
  future.close();
  assert.throws(
    () => storage.isInitialized(),
    (e: { code: string }) => e.code === "future_database",
  );
});

test(
  "the database and its WAL are owner-only, and a loose existing database is tightened at open",
  { skip: process.platform === "win32" },
  () => {
    const previousUmask = process.umask(0o022);
    try {
      const dir = freshDir();
      const file = join(dir, "velvarr.sqlite");
      const mode = (f: string) => statSync(f).mode & 0o777;
      storage.bootstrap(testConfig(), ownerUser(), "jf-owner-token");
      assert.equal(mode(file), 0o600);
      assert.equal(mode(`${file}-wal`), 0o600);

      storage.closeStorage();
      chmodSync(file, 0o644);
      assert.equal(storage.isInitialized(), true);
      assert.equal(mode(file), 0o600);
    } finally {
      process.umask(previousUmask);
    }
  },
);

test("guardMutation enforces exact configured origin and safe transport", () => {
  process.env.VELVARR_ORIGIN = "http://127.0.0.1:5577";
  delete process.env.VELVARR_ALLOW_HTTP;
  const req = (origin?: string) =>
    new Request("http://127.0.0.1:5577/api/login", {
      method: "POST",
      headers: origin ? { origin } : {},
    });

  security.guardMutation(req("http://127.0.0.1:5577"));
  assert.throws(
    () => security.guardMutation(req()),
    (e: { code: string }) => e.code === "origin_missing",
  );
  assert.throws(
    () => security.guardMutation(req("http://evil.example")),
    (e: { code: string }) => e.code === "origin_mismatch",
  );
  assert.throws(
    () => security.guardMutation(req("http://127.0.0.1:5578")),
    (e: { code: string }) => e.code === "origin_mismatch",
  );

  // Non-loopback HTTP origin config is refused unless explicitly allowed.
  process.env.VELVARR_ORIGIN = "http://192.168.1.10:5577";
  assert.throws(
    () => security.guardMutation(req("http://192.168.1.10:5577")),
    (e: { code: string }) => e.code === "unsafe_origin",
  );
  process.env.VELVARR_ALLOW_HTTP = "1";
  security.guardMutation(req("http://192.168.1.10:5577"));
  // The flag unlocks private addresses only, never a public HTTP origin.
  process.env.VELVARR_ORIGIN = "http://velvarr.example.com";
  assert.throws(
    () => security.guardMutation(req("http://velvarr.example.com")),
    (e: { code: string }) => e.code === "unsafe_origin",
  );

  // Unpinned: the fetch-metadata and content-type gates still run.
  delete process.env.VELVARR_ORIGIN;
  const unguarded = (headers: Record<string, string>) =>
    new Request("http://127.0.0.1:5577/api/login", {
      method: "POST",
      headers,
      body: "{}",
    });
  assert.throws(
    () =>
      security.guardMutation(
        unguarded({
          "sec-fetch-site": "same-site",
          "content-type": "application/json",
        }),
      ),
    (e: { code: string }) => e.code === "cross_site_request",
  );
  assert.throws(
    () => security.guardMutation(unguarded({ "content-type": "text/plain" })),
    (e: { code: string }) => e.code === "bad_content_type",
  );
  security.guardMutation(
    unguarded({
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
    }),
  );
  // Bodyless POST without fetch metadata: the Origin decides. This pin
  // moved: a POST with neither header used to pass unpinned, so a browser
  // that omits both could carry a sibling port's cookie-bearing sign-out.
  const bodyless = (headers: Record<string, string>) =>
    new Request("http://127.0.0.1:5577/api/logout", {
      method: "POST",
      headers,
    });
  assert.throws(
    () => security.guardMutation(bodyless({})),
    (e: { code: string }) => e.code === "origin_missing",
  );
  assert.throws(
    () => security.guardMutation(bodyless({ origin: "http://127.0.0.1:8096" })),
    (e: { code: string }) => e.code === "origin_mismatch",
  );
  security.guardMutation(bodyless({ origin: "http://127.0.0.1:5577" }));
  // Fetch metadata vouches for the origin on its own.
  security.guardMutation(bodyless({ "sec-fetch-site": "same-origin" }));
  delete process.env.VELVARR_ALLOW_HTTP;
  process.env.VELVARR_ORIGIN = "http://127.0.0.1:5577";
});

// One failed login, the way routes/auth.ts runs it: the attempt reserves
// its slots before the upstream call. A non-admitted guess holds its global
// spray slot from the reservation; an admitted name is exempt from the
// reservation and charges the cap on the rejection instead. A credential
// rejection never refunds.
function failedLogin(name: string, admitted = false): void {
  security.reserveLoginAttempt(name, admitted); // refund dropped: this was a guess
  if (admitted) {
    try {
      security.recordLoginFailure();
    } catch {
      // global spray cap full — nothing left to record
    }
  }
}

test("setup secret compare is constant-time-correct; login limiter is bounded per account and globally", () => {
  assert.throws(
    () => security.verifySetupSecret("wrong-secret"),
    (e: { code: string }) => e.code === "setup_secret_invalid",
  );
  assert.throws(
    () => security.verifySetupSecret(42),
    (e: { code: string }) => e.code === "setup_secret_invalid",
  );
  security.verifySetupSecret("setup-secret-for-tests-0123456789abcdef");

  let last: unknown;
  for (let i = 0; i < 5; i++) {
    try {
      failedLogin("alice");
    } catch (e) {
      last = e;
    }
  }
  assert.equal(last, undefined, "five failures must pass");
  assert.throws(
    () => failedLogin("alice"),
    (e: { code: string }) => e.code === "too_many_attempts",
  );
  // The gate is read-only and account-scoped: alice is locked out, bob is
  // not, and the gate never consumed anything on bob's behalf.
  assert.throws(
    () => security.assertLoginAllowed("alice"),
    (e: { code: string }) => e.code === "too_many_attempts",
  );
  security.assertLoginAllowed("bob");
  failedLogin("bob");
  security.assertLoginAllowed("bob");
  // A login that never fails refunds its slot: six successful logins in a
  // row leave bob's account bucket untouched.
  for (let i = 0; i < 6; i++) {
    const refund = security.reserveLoginAttempt("bob");
    refund();
  }
  security.assertLoginAllowed("bob");

  // The global spray cap: failures that each stay far under their own
  // account limit must still trip the process-global bucket. Reaching it
  // here is what makes this test fail if the global charge ever disappears.
  let tripped: unknown;
  for (let i = 0; i < 300 && tripped === undefined; i++) {
    try {
      security.recordLoginFailure();
    } catch (e) {
      tripped = e;
    }
  }
  assert.ok(tripped, "global cap must trip within 300 distinct names");
  assert.ok(
    tripped instanceof AppError && tripped.code === "too_many_attempts",
    "the global cap must be what trips, not an account cap",
  );
  // A name that never failed locally is now blocked by the global bucket.
  assert.throws(
    () => security.assertLoginAllowed("never-seen-before"),
    (e: { code: string }) => e.code === "too_many_attempts",
  );
});

test("login limiter: the spray cap binds strangers, admitted names ride past it", () => {
  // The limiter test above deliberately ends with the global bucket full;
  // start from a known-empty state so the charge sequence below is exact.
  security.resetLoginBuckets();
  // The per-account bucket still binds an admitted name even with admitted
  // set: brute force on a real account stays throttled.
  for (let i = 0; i < 5; i++) failedLogin("locked-owner", true);
  assert.throws(
    () => security.assertLoginAllowed("locked-owner", true),
    (e: { code: string }) => e.code === "too_many_attempts",
  );
  // Fill the global bucket with whatever earlier tests left in it.
  let sprayed = 0;
  for (;;) {
    try {
      security.recordLoginFailure();
      sprayed += 1;
    } catch (e) {
      assert.ok(
        typeof e === "object" &&
          e !== null &&
          "code" in e &&
          e.code === "too_many_attempts",
        "spray fill must end in too_many_attempts",
      );
      break;
    }
  }
  // A stranger with an untouched account bucket is still refused: the spray
  // cap binds names without an admitted account.
  assert.throws(
    () => security.assertLoginAllowed("never-seen"),
    (e: { code: string }) => e.code === "too_many_attempts",
  );
  // The default caller (setup paths) stays capped...
  assert.throws(
    () => security.assertLoginAllowed("fresh-admitted"),
    (e: { code: string }) => e.code === "too_many_attempts",
  );
  // ...while an admitted name rides past the spray cap: the owner can sign
  // in while a sprayer hammers the box.
  security.assertLoginAllowed("fresh-admitted", true);
  // The regression this pair must prevent: with the global bucket full,
  // guessing an admitted name is still bounded by its own account bucket.
  // The old global-first charge skipped the account charge once the spray
  // cap was full, leaving admitted names unbounded.
  security.assertLoginAllowed("brute-target", true);
  // These guesses go through login with hasAccountNamed=true, so the helper
  // must state admitted: the reservation skips the full global bucket and
  // the rejection feeds it, exactly as the route runs it.
  for (let i = 0; i < 5; i++) failedLogin("brute-target", true);
  // The sixth guess is refused by its own account bucket, not the spray
  // cap: global full no longer means unlimited guesses.
  assert.throws(
    () => failedLogin("brute-target", true),
    (e: { code: string }) => e.code === "too_many_attempts",
  );
  assert.throws(
    () => security.assertLoginAllowed("brute-target", true),
    (e: { code: string }) => e.code === "too_many_attempts",
  );
  // An untouched admitted name is exempt from the spray cap only, not
  // unlocked: a full global bucket locks no admitted name by itself.
  security.assertLoginAllowed("brute-bystander", true);
});

test("login limiter: reserve→refund cycles on distinct names leave the bucket map bounded", () => {
  // Regression guard for the f29b9d2 leak: a non-credential outcome refunded
  // the count but left an account:<name> bucket in the map forever, and
  // consumeBucket's insert path skipped the MAX_BUCKETS sweep. A cheap
  // invalid-credentials path (a 201..512-character password rejected before
  // any upstream call) drove the map ~309 bytes per attempt with no cap
  // charge; the refund must delete a bucket that reaches zero.
  security.resetLoginBuckets();
  const before = security.loginBucketCount();
  for (let i = 0; i < 2000; i++) {
    security.reserveLoginAttempt(`spray-${i}`)();
  }
  assert.equal(
    security.loginBucketCount(),
    before,
    "a reserve→refund cycle must not leave a bucket behind",
  );
});

test("login limiter: a rotating-name concurrent burst stops at GLOBAL_LIMIT (300)", async () => {
  // The spray cap must bind a burst of rotating names, not just a sequence:
  // the global slot lands in the same synchronous step as the reservation,
  // before any upstream round-trip, so one burst cannot slip past the
  // read-only gate's check-then-await.
  security.resetLoginBuckets();
  const results = await Promise.allSettled(
    Array.from({ length: 320 }, async (_, i) => {
      security.reserveLoginAttempt(`rot-${i}`);
      return true;
    }),
  );
  const passed = results.filter((r) => r.status === "fulfilled");
  const refused = results.filter(
    (r) =>
      r.status === "rejected" &&
      r.reason instanceof AppError &&
      r.reason.code === "too_many_attempts",
  );
  assert.equal(
    passed.length,
    300,
    `the burst must stop at GLOBAL_LIMIT (300), got ${passed.length}`,
  );
  assert.equal(refused.length, 20, "the surplus guesses must be refused");
  assert.throws(
    () => security.assertLoginAllowed("rot-unserved"),
    (e: { code: string }) => e.code === "too_many_attempts",
    "the global bucket must be what stopped the burst",
  );
});

test("session cookie flags follow request transport and clear correctly", () => {
  const grant = {
    token: "tok123",
    expiresAt: Date.now() + 60_000,
    account: accountFixture(),
  };
  const secureSet = security.sessionCookie(grant, true);
  assert.ok(secureSet.startsWith("velvarr_session=tok123;"));
  assert.ok(
    secureSet.includes("HttpOnly") &&
      secureSet.includes("SameSite=Strict") &&
      secureSet.includes("Path=/") &&
      secureSet.includes("Secure"),
  );
  // Parse the real number: substring matching accepts a cookie 1000x too
  // long ("Max-Age=60000" contains "Max-Age=6").
  const maxAge = /Max-Age=(\d+)/.exec(secureSet)?.[1];
  assert.ok(
    maxAge !== undefined && Number(maxAge) >= 59 && Number(maxAge) <= 60,
    `Max-Age must be the real ~60s TTL, got ${maxAge ?? "none"}`,
  );

  const plain = security.sessionCookie(grant);
  assert.ok(!plain.includes("Secure"));
  assert.ok(plain.includes("HttpOnly") && plain.includes("SameSite=Strict"));

  const clear = security.sessionCookie(undefined, true);
  assert.ok(clear.startsWith("velvarr_session=;"));
  assert.ok(clear.includes("Max-Age=0") && clear.includes("Secure"));
});

test("session cookie values preserve all nonempty matches and exclude other names", () => {
  fc.assert(
    fc.property(
      fc.array(
        fc.record({
          name: fc.constantFrom(
            "velvarr_session",
            "other",
            "velvarr_session_extra",
          ),
          value: fc.stringMatching(/^[A-Za-z0-9_=-]{0,32}$/),
        }),
        { maxLength: 20 },
      ),
      (cookies) => {
        const request = new Request("http://127.0.0.1/api/logout", {
          headers: {
            cookie: cookies
              .map(({ name, value }) => ` ${name} = ${value} `)
              .join(";"),
          },
        });
        const expected = cookies
          .filter(
            ({ name, value }) => name === "velvarr_session" && value !== "",
          )
          .map(({ value }) => value)
          .toSorted();
        assert.deepEqual(
          security.readSessionTokens(request).toSorted(),
          expected,
        );
      },
    ),
  );
});

test("origin pin is optional: unset VELVARR_ORIGIN skips the configured pin", () => {
  // content-type is pinned because guardMutation now also refuses non-JSON
  // bodies on mutations (the form-CSRF gate); this test is about the pin.
  const req = (headers: Record<string, string>) =>
    new Request("http://192.168.1.50:5577/api/login", {
      method: "POST",
      headers: {
        origin: "http://other-host:5577",
        "content-type": "application/json",
        ...headers,
      },
      body: "{}",
    });
  const previous = process.env.VELVARR_ORIGIN;
  delete process.env.VELVARR_ORIGIN;
  try {
    // Fetch metadata vouches for the origin, so a proxy that rewrites Host
    // still works unpinned.
    assert.doesNotThrow(() =>
      security.guardMutation(req({ "sec-fetch-site": "same-origin" })),
    );
    // Without fetch metadata (plain-HTTP LAN), the Origin must name the
    // request host. This pin moved: it used to pass unpinned, which let a
    // sibling port's bodyless POST through (logout CSRF).
    assert.throws(
      () => security.guardMutation(req({})),
      (e: { code: string }) => e.code === "origin_mismatch",
    );
    assert.doesNotThrow(() =>
      security.guardMutation(req({ host: "other-host:5577" })),
    );
    assert.doesNotThrow(() =>
      security.guardMutation(req({ "x-forwarded-host": "other-host:5577" })),
    );
    assert.throws(
      () => security.guardMutation(req({ origin: "null" })),
      (e: { code: string }) => e.code === "origin_mismatch",
    );
    // Host values are authorities read under the Origin's scheme: an
    // explicit default port and letter case name the same host, while a
    // different port is still a different origin.
    const proxied = (origin: string, forwardedHost: string) =>
      new Request("http://velvarr:6699/api/logout", {
        method: "POST",
        headers: { origin, "x-forwarded-host": forwardedHost },
      });
    assert.doesNotThrow(() =>
      security.guardMutation(proxied("http://velvarr.lan", "velvarr.lan:80")),
    );
    assert.doesNotThrow(() =>
      security.guardMutation(proxied("https://velvarr.lan", "Velvarr.LAN:443")),
    );
    assert.doesNotThrow(() =>
      security.guardMutation(proxied("http://velvarr.lan:80", "velvarr.lan")),
    );
    for (const [origin, forwardedHost] of [
      ["http://velvarr.lan:8080", "velvarr.lan:8081"],
      ["http://velvarr.lan", "velvarr.lan:8080"],
      ["http://velvarr.lan:8080", "velvarr.lan"],
      ["http://velvarr.lan", "velvarr.lan:443"],
    ] as const) {
      assert.throws(
        () => security.guardMutation(proxied(origin, forwardedHost)),
        (e: { code: string }) => e.code === "origin_mismatch",
        `${origin} vs ${forwardedHost}`,
      );
    }
    process.env.VELVARR_ORIGIN = "http://127.0.0.1:5577";
    assert.throws(
      () => security.guardMutation(req({ "sec-fetch-site": "same-origin" })),
      (e: { code: string }) => e.code === "origin_mismatch",
    );
  } finally {
    if (previous !== undefined) process.env.VELVARR_ORIGIN = previous;
    else delete process.env.VELVARR_ORIGIN;
  }
});

test("unpinned origin_mismatch names the proxy host fix", () => {
  // The documented VELVARR_ORIGIN answer is refused for a dotted plain-HTTP
  // name (unsafe_origin), so the 403 must also name the real fix: the proxy
  // forwarding the original host.
  const previous = process.env.VELVARR_ORIGIN;
  delete process.env.VELVARR_ORIGIN;
  try {
    // Plain-HTTP LAN: no Sec-Fetch-Site, no content type, no body.
    const req = new Request("http://192.168.1.5:6699/api/login", {
      method: "POST",
      headers: { origin: "http://velvarr.lan" },
    });
    let message = "";
    assert.throws(
      () => security.guardMutation(req),
      (e: { code: string; message: string }) => {
        message = e.message;
        return e.code === "origin_mismatch";
      },
    );
    assert.match(message, /forward the original host/);
    assert.match(message, /X-Forwarded-Host/);
    assert.match(message, /\(got velvarr\.lan\)/);
  } finally {
    if (previous !== undefined) process.env.VELVARR_ORIGIN = previous;
    else delete process.env.VELVARR_ORIGIN;
  }
});

// --- M2 foundations ---

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MOVIE: MediaReference = {
  provider: "tpdb",
  kind: "movie",
  id: "b6fd4f84-8961-4b8a-9194-e357628dea20",
};
const SCENE: MediaReference = {
  provider: "stashdb",
  kind: "scene",
  id: "01a060a7-0644-7afd-8071-25752e1a45b7",
};

function admit(id: string, libraryIds: string[] = []): Account {
  return storage.updateAccount(id, {
    enabled: true,
    role: "requester",
    libraryIds,
  });
}

/** Every request the viewer may see; these tests stay under one page. */
function visibleRequests(viewer: Account): RequestRecord[] {
  return storage.listRequestPage(viewer, {
    type: "all",
    status: "all",
    sort: "recent",
    cursor: null,
    limit: 200,
  }).requests;
}

/** Encrypts like storage does, to fabricate readable rows in a v1 database. */
function encryptForTest(plaintext: string): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(KEY_A, "hex"), iv);
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ct]);
}

/** Mirrors storage's hashToken (keyed), to fabricate and inspect session rows. */
function tokenHash(raw: string): string {
  return createHmac(
    "sha256",
    Buffer.from(process.env.VELVARR_SECRET_KEY ?? "", "hex"),
  )
    .update(raw, "utf8")
    .digest("hex");
}

function movieDetail(overrides?: Partial<CatalogDetail>): CatalogDetail {
  return {
    reference: { provider: "tpdb", kind: "movie", id: MOVIE.id },
    title: "Pirates II: Stagnetti's Revenge",
    credits: [],
    tags: [{ id: "t1", name: "Adventure" }],
    related: [],
    links: [{ url: "https://theporndb.net/movies/x", label: "TPDB" }],
    aliases: ["Pirates 2"],
    ...overrides,
  };
}

function deliveryConfig(enabled: boolean): IntegrationConfig {
  return {
    ...testConfig(),
    whisparr: {
      url: "http://127.0.0.1:6969",
      apiKey: "whisparr-key",
      ...(enabled
        ? {
            delivery: {
              enabled: true,
              rootFolderPath: "/data/xxx",
              qualityProfileId: 1,
              searchOnAdd: false,
            },
          }
        : {}),
    },
  };
}

test("whisparr instance identity is storage-owned: preserved per endpoint, rotated on change", () => {
  freshDir();
  storage.bootstrap(testConfig(), ownerUser(), "jf-owner-token");
  const first = storage.getConfig()?.whisparr?.instanceId;
  assert.ok(first && UUID_RE.test(first));

  // Same endpoint across repeated saves (key rotation flow): identity kept.
  storage.saveConfig(testConfig());
  assert.equal(storage.getConfig()?.whisparr?.instanceId, first);
  assert.throws(
    () =>
      storage.saveConfig({
        ...testConfig(),
        whisparr: {
          url: "http://127.0.0.1:6969",
          apiKey: "k",
          instanceId: "00000000-0000-4000-8000-000000000000",
        },
      }),
    (e: { code: string }) => e.code === "instance_mismatch",
  );

  // Changed endpoint: a fresh identity so old acquisition work is not reused.
  storage.saveConfig({
    ...testConfig(),
    whisparr: { url: "http://127.0.0.1:7000", apiKey: "k2" },
  });
  const second = storage.getConfig()?.whisparr?.instanceId;
  assert.ok(second && UUID_RE.test(second));
  assert.notEqual(second, first);
  // Removing whisparr and re-adding the same endpoint later still rotates.
  storage.saveConfig({ ...testConfig(), whisparr: undefined });
  storage.saveConfig({
    ...testConfig(),
    whisparr: { url: "http://127.0.0.1:6969", apiKey: "k" },
  });
  const third = storage.getConfig()?.whisparr?.instanceId;
  assert.ok(third && UUID_RE.test(third));
  assert.notEqual(third, first);
});

test("delivery settings are validated; absent delivery stays disabled", () => {
  freshDir();
  storage.bootstrap(deliveryConfig(false), ownerUser(), "jf-owner-token");
  assert.equal(storage.getConfig()?.whisparr?.delivery, undefined);

  assert.throws(
    () =>
      storage.saveConfig({
        ...testConfig(),
        whisparr: {
          url: "http://127.0.0.1:6969",
          apiKey: "k",
          delivery: {
            enabled: true,
            rootFolderPath: "",
            qualityProfileId: 1,
            searchOnAdd: true,
          },
        },
      }),
    (e: { code: string }) => e.code === "invalid_config",
  );
  assert.throws(
    () =>
      storage.saveConfig({
        ...testConfig(),
        whisparr: {
          url: "http://127.0.0.1:6969",
          apiKey: "k",
          delivery: {
            enabled: true,
            rootFolderPath: "/data/xxx",
            qualityProfileId: 0,
            searchOnAdd: true,
          },
        },
      }),
    (e: { code: string }) => e.code === "invalid_config",
  );
  assert.throws(
    () =>
      storage.saveConfig({
        ...testConfig(),
        whisparr: {
          url: "http://127.0.0.1:6969",
          apiKey: "k",
          pathMappings: [{ whisparrPrefix: "", jellyfinPrefix: "/m" }],
        },
      }),
    (e: { code: string }) => e.code === "invalid_config",
  );

  storage.saveConfig(deliveryConfig(true));
  const cfg = storage.getConfig()?.whisparr;
  assert.equal(cfg?.delivery?.enabled, true);
  assert.equal(cfg?.delivery?.rootFolderPath, "/data/xxx");
  assert.equal(cfg?.delivery?.qualityProfileId, 1);
  assert.equal(cfg?.delivery?.searchOnAdd, false);
});

test("v1 database migrates in place preserving config, accounts, sessions, and grants", () => {
  const dir = freshDir();
  storage.closeStorage();
  rmSync(join(dir, "velvarr.sqlite"), { force: true });
  rmSync(join(dir, "velvarr.sqlite-wal"), { force: true });
  rmSync(join(dir, "velvarr.sqlite-shm"), { force: true });

  // Fabricate an exact v1 database (schema, app id, user_version).
  const v1 = new DatabaseSync(join(dir, "velvarr.sqlite"));
  v1.exec("PRAGMA application_id = 0x564c5652");
  v1.exec("PRAGMA user_version = 1");
  v1.exec(`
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
  `);
  v1.prepare(
    "INSERT INTO accounts (id, name, role, enabled, library_ids, is_owner, created_at) VALUES (?, ?, 'admin', 1, ?, 1, ?)",
  ).run(
    ownerUser().id,
    "Owner",
    JSON.stringify(testConfig().jellyfin.libraryIds),
    Date.now(),
  );
  v1.prepare("INSERT INTO config (id, data, updated_at) VALUES (0, ?, ?)").run(
    encryptForTest(JSON.stringify(testConfig())),
    Date.now(),
  );
  v1.prepare(
    "INSERT INTO sessions (token_hash, account_id, jellyfin_token, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
  ).run(
    tokenHash("v1-session-token"),
    ownerUser().id,
    encryptForTest("jf-v1-token"),
    Date.now(),
    Date.now() + 60_000,
  );
  v1.close();

  assert.equal(storage.isInitialized(), true);
  const owner = storage.getAccount(ownerUser().id);
  assert.ok(owner);
  assert.equal(owner.role, "admin");
  assert.equal(owner.isOwner, true);
  assert.equal(
    owner.autoApprove,
    false,
    "migrated accounts default to no auto-approve",
  );
  assert.deepEqual(
    storage.getContentPreferences(owner.id),
    { hiddenTags: [], discoverOrder: DEFAULT_ORDER },
    "migrated accounts default to empty hidden tags and the default order",
  );
  assert.deepEqual(
    storage.getConfig()?.jellyfin.libraryIds,
    testConfig().jellyfin.libraryIds,
  );
  const migratedSession = storage.getSession("v1-session-token");
  assert.ok(
    migratedSession,
    "seeded v1 session row must survive the migration",
  );
  assert.equal(migratedSession.account.id, ownerUser().id);
  assert.equal(migratedSession.jellyfinToken, "jf-v1-token");

  const grant = storage.createSession(owner.id, "jf-owner-token");
  assert.equal(storage.getSession(grant.token)?.account.id, owner.id);

  const raw = new DatabaseSync(join(dir, "velvarr.sqlite"));
  const version = (
    raw.prepare("PRAGMA user_version").get() as { user_version: number }
  ).user_version;
  raw.close();
  // Schema 21 joins release requests (Prowlarr releases); schema 16 folded
  // stored provider ids to lowercase.
  // VELV-413: migration 22 adds the release-transfer columns.
  assert.equal(version, 23, "v1 database must migrate to the current schema");
  assert.equal(owner.proseSearch, false, "migrated accounts start ungranted");
  // A v1 database never contained the removal tables (current migration 5
  // creates none), so nothing here can assert about them; the schema-10 test
  // below owns the claim that migration 11 drops them. Migration 12 is a
  // plain additive table (discover_cache), covered by the cache test below.
});

test("migration 12 adds the discover cache; put/get/prune/clear round-trip", () => {
  // freshDir() re-points VELVARR_DATA_DIR; the path itself is unused here.
  freshDir();
  storage.bootstrap(testConfig(), ownerUser(), "jf-owner-token");

  // Absent key reads as undefined, never as a row-shaped object.
  assert.equal(storage.getDiscoverCache("discover:releases:none"), undefined);

  const now = Date.now();
  storage.putDiscoverCache("discover:releases:a", '{"v":1}', now);
  storage.putDiscoverCache("discover:trending:a", '{"v":2}', now);
  const hit = storage.getDiscoverCache("discover:releases:a");
  assert.deepEqual(hit, { payload: '{"v":1}', fetchedAt: now });

  // INSERT OR REPLACE: same key overwrites, no duplicate rows.
  storage.putDiscoverCache("discover:releases:a", '{"v":3}', now + 5);
  assert.deepEqual(storage.getDiscoverCache("discover:releases:a"), {
    payload: '{"v":3}',
    fetchedAt: now + 5,
  });

  // prune deletes only rows older than the window; fresh rows survive.
  storage.putDiscoverCache("discover:releases:old", "{}", now - 60_000);
  assert.equal(storage.pruneDiscoverCache(30_000), 1);
  assert.equal(storage.getDiscoverCache("discover:releases:old"), undefined);
  assert.ok(storage.getDiscoverCache("discover:releases:a"));
  assert.ok(storage.getDiscoverCache("discover:trending:a"));
  // An at least full sweep clears everything.
  storage.clearDiscoverCache();
  assert.equal(storage.getDiscoverCache("discover:trending:a"), undefined);
});

test("pruneDiscoverCache caps the table at the newest maxRows rows", () => {
  freshDir();
  storage.bootstrap(testConfig(), ownerUser(), "jf-owner-token");
  const now = Date.now();
  for (let i = 0; i < 4; i++) {
    storage.putDiscoverCache(`discover:cap:${i}`, "{}", now + i);
  }
  // The window deletes nothing (every row is fresh); the cap keeps only
  // the newest 2 — age alone never bounds row cardinality.
  assert.equal(storage.pruneDiscoverCache(60_000, 2), 2);
  assert.equal(storage.getDiscoverCache("discover:cap:0"), undefined);
  assert.equal(storage.getDiscoverCache("discover:cap:1"), undefined);
  assert.ok(storage.getDiscoverCache("discover:cap:2"));
  assert.ok(storage.getDiscoverCache("discover:cap:3"));
});

test("a schema-10 database migrates to 11: every removal object is dropped, rows are kept", () => {
  const dir = freshDir();
  storage.bootstrap(testConfig(), ownerUser(), "jf-owner-token");
  const request = storage.createRequest(ownerUser().id, MOVIE);

  // Rewind a real database to the exact schema-10 shape a v0.35.0 install
  // has: the removal tables, indexes and triggers that old migration 5
  // created (26785c3b), one row in each, and user_version 10. Everything
  // else HEAD's migrations built already matches schema 10, because the
  // current migration 11 only drops objects. With the objects present, an
  // empty migration 11 fails the assertions below — which is the point.
  const now = Date.now();
  const raw = new DatabaseSync(join(dir, "velvarr.sqlite"));
  raw.exec("UPDATE accounts SET can_remove = 1");
  raw.exec(`
    CREATE TABLE removal_executions (
      id TEXT PRIMARY KEY,
      instance_id TEXT NOT NULL,
      provider TEXT NOT NULL CHECK (provider IN ('tpdb', 'stashdb')),
      kind TEXT NOT NULL CHECK (kind IN ('movie', 'scene')),
      external_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK (
        state IN (
          'unsent', 'executing', 'uncertain', 'done', 'failed', 'blocked'
        )
      ),
      level TEXT NOT NULL CHECK (
        level IN (
          'unmonitor', 'drop', 'exclude', 'delete_files', 'delete_jellyfin_item'
        )
      ),
      claim_token TEXT,
      claimed_at INTEGER,
      attempt_token TEXT,
      attempt_at INTEGER,
      due_at INTEGER,
      whisparr_item_id INTEGER,
      whisparr_path TEXT,
      whisparr_file_count INTEGER,
      whisparr_size INTEGER,
      whisparr_added TEXT,
      requester_id TEXT NOT NULL,
      approver_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE removal_requests (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
      provider TEXT NOT NULL CHECK (provider IN ('tpdb', 'stashdb')),
      kind TEXT NOT NULL CHECK (kind IN ('movie', 'scene')),
      external_id TEXT NOT NULL,
      reason TEXT NOT NULL CHECK (length(reason) <= 2000),
      decision TEXT NOT NULL
        CHECK (decision IN ('pending', 'approved', 'declined', 'cancelled')),
      level TEXT CHECK (
        level IN (
          'unmonitor', 'drop', 'exclude', 'delete_files', 'delete_jellyfin_item'
        )
      ),
      created_at INTEGER NOT NULL,
      decided_at INTEGER,
      CHECK (
        (decision = 'approved' AND level IS NOT NULL)
        OR (decision != 'approved' AND level IS NULL)
      )
    );
    CREATE UNIQUE INDEX removal_requests_active_intent
      ON removal_requests (account_id, provider, kind, external_id)
      WHERE decision IN ('pending', 'approved');
    CREATE UNIQUE INDEX removal_executions_identity
      ON removal_executions (instance_id, provider, kind, external_id);
    CREATE INDEX removal_executions_due ON removal_executions (due_at);
    CREATE TABLE removal_audit (
      id TEXT PRIMARY KEY,
      execution_id TEXT NOT NULL,
      requester_id TEXT NOT NULL,
      approver_id TEXT NOT NULL,
      provider TEXT NOT NULL CHECK (provider IN ('tpdb', 'stashdb')),
      kind TEXT NOT NULL CHECK (kind IN ('movie', 'scene')),
      external_id TEXT NOT NULL,
      level TEXT NOT NULL CHECK (
        level IN (
          'unmonitor', 'drop', 'exclude', 'delete_files', 'delete_jellyfin_item'
        )
      ),
      attempt_token TEXT,
      outcome TEXT NOT NULL CHECK (outcome IN ('done', 'failed', 'uncertain')),
      detail TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE TRIGGER removal_audit_immutable_update
      BEFORE UPDATE ON removal_audit BEGIN
      SELECT RAISE(ABORT, 'removal_audit is append-only');
    END;
    CREATE TRIGGER removal_audit_immutable_delete
      BEFORE DELETE ON removal_audit BEGIN
      SELECT RAISE(ABORT, 'removal_audit is append-only');
    END;
    CREATE TRIGGER removal_executions_need_approval
      BEFORE INSERT ON removal_executions BEGIN
      SELECT RAISE(
        ABORT,
        'removal execution requires an approved removal request'
      )
      WHERE NOT EXISTS (
        SELECT 1
        FROM removal_requests r
        WHERE r.provider = NEW.provider
          AND r.kind = NEW.kind
          AND r.external_id = NEW.external_id
          AND r.decision = 'approved'
      );
    END;
  `);
  raw
    .prepare(
      "INSERT INTO removal_requests (id, account_id, provider, kind, external_id, reason, decision, level, created_at, decided_at) VALUES ('rr1', ?, 'tpdb', 'movie', ?, 'gone', 'approved', 'drop', ?, ?)",
    )
    .run(ownerUser().id, MOVIE.id, now, now);
  raw
    .prepare(
      "INSERT INTO removal_executions (id, instance_id, provider, kind, external_id, state, level, requester_id, approver_id, created_at, updated_at) VALUES ('re1', 'inst', 'tpdb', 'movie', ?, 'unsent', 'drop', ?, ?, ?, ?)",
    )
    .run(MOVIE.id, ownerUser().id, ownerUser().id, now, now);
  raw
    .prepare(
      "INSERT INTO removal_audit (id, execution_id, requester_id, approver_id, provider, kind, external_id, level, attempt_token, outcome, created_at) VALUES ('ra1', 're1', ?, ?, 'tpdb', 'movie', ?, 'drop', 'att1', 'done', ?)",
    )
    .run(ownerUser().id, ownerUser().id, MOVIE.id, now);
  // The rewind must shed what migrations after 10 add: migration 12's
  // discover_cache, migration 14's indexes, migration 15's grant column and
  // migration 17's merge links exist in the bootstrapped database but never
  // existed at version 10, and replaying them must succeed.
  raw.exec("DROP TABLE IF EXISTS discover_cache;");
  raw.exec(DROP_MIGRATION_14);
  raw.exec(DROP_MIGRATION_15);
  raw.exec(DROP_MIGRATION_17);
  raw.exec(DROP_MIGRATION_21);
  raw.exec("PRAGMA user_version = 10");
  raw.close();
  storage.closeStorage();

  // Reopening runs migration 11 in place.
  assert.equal(storage.isInitialized(), true);
  const owner = storage.getAccount(ownerUser().id);
  assert.ok(owner, "the account row survives the upgrade");
  assert.equal(owner.role, "admin");
  assert.equal(
    storage.getRequest(request.id, owner).decision,
    "pending",
    "the request row survives the upgrade",
  );

  const check = new DatabaseSync(join(dir, "velvarr.sqlite"));
  const leftovers = check
    .prepare("SELECT name FROM sqlite_master WHERE name LIKE 'removal_%'")
    .all();
  const versionRow = check.prepare("PRAGMA user_version").get();
  const grantRow = check
    .prepare("SELECT can_remove FROM accounts WHERE id = ?")
    .get(ownerUser().id);
  check.close();

  // node:sqlite rows are null-prototype objects: narrow, then read the field.
  assert.ok(
    versionRow !== null &&
      typeof versionRow === "object" &&
      "user_version" in versionRow,
  );
  assert.equal(
    versionRow.user_version,
    // VELV-413: migration 22 adds the release-transfer columns; migration
    // 23 (VELV-410) is current.
    23,
    "schema 10 database must migrate to the current schema",
  );
  assert.ok(
    grantRow !== null &&
      typeof grantRow === "object" &&
      "can_remove" in grantRow,
  );
  assert.equal(
    grantRow.can_remove,
    1,
    "accounts.can_remove keeps its grant across the upgrade",
  );
  assert.deepEqual(
    leftovers,
    [],
    "every removal table, index and trigger must be dropped by migration 11",
  );
});

test("catalog records carry an application-owned id distinct from the external UUID", () => {
  freshDir();
  storage.bootstrap(testConfig(), ownerUser(), "jf-owner-token");
  const record = storage.upsertCatalogRecord(movieDetail());
  assert.notEqual(record.id, MOVIE.id);
  assert.ok(UUID_RE.test(record.id));
  assert.deepEqual(record.reference, movieDetail().reference);

  const again = storage.upsertCatalogRecord(movieDetail({ title: "Renamed" }));
  assert.equal(again.id, record.id);
  assert.equal(again.title, "Renamed");
  assert.ok(again.updatedAt >= again.createdAt);
  assert.equal(storage.getCatalogRecord(record.id)?.title, "Renamed");
  assert.equal(
    storage.getCatalogRecordByReference(movieDetail().reference)?.id,
    record.id,
  );
  assert.equal(
    storage.getCatalogRecordByReference({
      ...movieDetail().reference,
      id: "99999999-9999-4999-8999-999999999999",
    }),
    null,
  );

  assert.throws(
    () => storage.upsertCatalogRecord(movieDetail({ title: "" })),
    (e: { code: string }) => e.code === "invalid_catalog_detail",
  );
  assert.throws(
    () =>
      storage.upsertCatalogRecord(
        movieDetail({
          reference: { ...movieDetail().reference, id: "not-a-uuid" },
        }),
      ),
    (e: { code: string }) => e.code === "invalid_catalog_detail",
  );
});

test("studio catalog records persist, while performer and studio references stay unrequestable", () => {
  freshDir();
  storage.bootstrap(testConfig(), ownerUser(), "jf-owner-token");
  const studioRef: CatalogReference = {
    provider: "stashdb",
    kind: "studio",
    id: "c2f1a4d3-8b67-4c5e-9a01-776655443322",
  };
  const record = storage.upsertCatalogRecord({
    reference: studioRef,
    title: "Vixen",
    credits: [],
    tags: [],
    related: [],
    links: [],
    aliases: [],
  });
  assert.equal(record.reference.kind, "studio");
  assert.deepEqual(storage.getCatalogRecord(record.id)?.reference, studioRef);
  assert.equal(storage.getCatalogRecordByReference(studioRef)?.title, "Vixen");
  const [imported] = storage.importAccounts([otherUser()]);
  assert.ok(imported);
  const requester = admit(imported.id);
  // MediaReference narrowing is compile-time only; this mirrors the caller a
  // non-media reference must be refused by, exercising the runtime guard.
  const asMedia = (r: CatalogReference): MediaReference => ({
    provider: r.provider,
    kind: r.kind as MediaKind,
    id: r.id,
  });
  const performerRef: CatalogReference = {
    provider: "tpdb",
    kind: "performer",
    id: "d4e5f6a7-b8c9-4d0e-9223-887766554433",
  };
  for (const ref of [performerRef, studioRef]) {
    assert.throws(
      () => storage.createRequest(requester.id, asMedia(ref)),
      (e: { code: string }) => e.code === "invalid_reference",
    );
    assert.throws(
      () => storage.getAcquisitionByReference(asMedia(ref)),
      (e: { code: string }) => e.code === "invalid_reference",
    );
  }
});

test("two admitted users share one acquisition per identity; active intent is unique", () => {
  freshDir();
  storage.bootstrap(deliveryConfig(true), ownerUser(), "jf-owner-token");
  const [imported] = storage.importAccounts([otherUser()]);
  assert.ok(imported);
  const other = admit(imported.id);
  const owner = storage.getAccount(ownerUser().id) as Account;

  const r1 = storage.createRequest(owner.id, MOVIE);
  const r2 = storage.createRequest(other.id, MOVIE);
  const a1 = storage.decideRequest(owner, r1.id, "approved");
  const a2 = storage.decideRequest(owner, r2.id, "approved");
  assert.equal(a1.decision, "approved");
  assert.equal(a2.decision, "approved");
  assert.notEqual(r1.id, r2.id);

  const due = storage.listDueAcquisitions(Date.now() + 60_000);
  const shared = due.filter((a) => a.media.id === MOVIE.id);
  assert.equal(shared.length, 1, "one shared acquisition for both requesters");
  assert.equal(shared[0]?.state, "unsent");
  assert.equal(
    shared[0]?.instanceId,
    storage.getConfig()?.whisparr?.instanceId,
  );
  // Shared work stays private per user: neither requester sees the other's
  // request history for the same target.
  assert.ok(
    visibleRequests(other).every((r) => r.accountId === other.id),
    "a requester's history view never includes the other approver's request",
  );
  assert.throws(
    () => storage.getRequest(r1.id, other),
    (e: { code: string }) => e.code === "request_not_found",
  );

  assert.throws(
    () => storage.createRequest(owner.id, MOVIE),
    (e: { code: string }) => e.code === "request_exists",
  );
  // A different identity is a separate acquisition.
  const r3 = storage.createRequest(owner.id, SCENE);
  storage.decideRequest(owner, r3.id, "declined");
  assert.equal(
    storage
      .listDueAcquisitions(Date.now() + 60_000)
      .filter((a) => a.media.id === SCENE.id).length,
    0,
    "declined requests never enqueue work",
  );
});

test("mixed-case provider ids fold at the storage boundary: one active intent, one acquisition", () => {
  freshDir();
  storage.bootstrap(deliveryConfig(true), ownerUser(), "jf-owner-token");
  const owner = storage.getAccount(ownerUser().id) as Account;

  const upper: MediaReference = {
    provider: "stashdb",
    kind: "scene",
    id: SCENE.id.toUpperCase(),
  };
  const first = storage.createRequest(owner.id, upper);
  // The case-variant spelling is the same intent: refused, not duplicated.
  assert.throws(
    () => storage.createRequest(owner.id, SCENE),
    (e: { code: string }) => e.code === "request_exists",
  );
  assert.throws(
    () => storage.createRequest(owner.id, upper),
    (e: { code: string }) => e.code === "request_exists",
  );
  assert.equal(
    first.media.id,
    SCENE.id,
    "the stored request folds the id to lowercase",
  );
  assert.equal(
    storage.getActiveRequest(owner.id, upper)?.id,
    first.id,
    "a mixed-case lookup still resolves the stored intent",
  );

  storage.decideRequest(owner, first.id, "approved");
  const due = storage.listDueAcquisitions(Date.now() + 60_000);
  const shared = due.filter((a) => a.media.id === SCENE.id);
  assert.equal(shared.length, 1, "one acquisition row for the title");
  const byUpper = storage.getAcquisitionByReference(upper);
  assert.ok(byUpper, "a mixed-case acquisition lookup still resolves the row");
  assert.equal(byUpper.media.id, SCENE.id);
});

test("migration 16 folds lone ids and keeps case-duplicate rows untouched for manual repair", () => {
  const dir = freshDir();
  storage.bootstrap(deliveryConfig(true), ownerUser(), "jf-owner-token");
  const owner = storage.getAccount(ownerUser().id) as Account;

  // Real rows through the write path: one lowercase request, approved, with
  // its acquisition. The injected rows below recreate the bug's shape from
  // before the write path normalized ids: an OLDER pending duplicate in
  // uppercase, an OLDER uppercase acquisition for the same identity, an
  // uppercase cancelled history row no active row collides with, and a
  // lone uppercase pair for a different identity.
  const kept = storage.createRequest(owner.id, SCENE);
  storage.decideRequest(owner, kept.id, "approved");
  const now = Date.now();

  // Migration 16 only rewrites data, so a bootstrapped database rewound to
  // 15 already holds the exact schema a version-15 install has.
  const instanceId = storage.getConfig()?.whisparr?.instanceId;
  assert.ok(instanceId, "bootstrap stores the whisparr instance identity");
  const raw = new DatabaseSync(join(dir, "velvarr.sqlite"));
  raw.exec(DROP_MIGRATION_17);
  raw.exec(DROP_MIGRATION_21);
  raw.exec("PRAGMA user_version = 15");
  raw
    .prepare(
      "INSERT INTO requests (id, account_id, provider, kind, external_id, decision, created_at, decided_at) VALUES (?, ?, 'stashdb', 'scene', ?, 'pending', ?, NULL)",
    )
    .run(randomUUID(), owner.id, SCENE.id.toUpperCase(), now - 60_000);
  // The unique index only spans pending and approved rows, so a cancelled
  // history row in the same spelling is no collision: migration 16 folds it.
  raw
    .prepare(
      "INSERT INTO requests (id, account_id, provider, kind, external_id, decision, created_at, decided_at) VALUES (?, ?, 'stashdb', 'scene', ?, 'cancelled', ?, ?)",
    )
    .run(
      randomUUID(),
      owner.id,
      SCENE.id.toUpperCase(),
      now - 120_000,
      now - 90_000,
    );
  // due_at set: the legacy row must stay schedulable, not stranded.
  raw
    .prepare(
      "INSERT INTO acquisitions (id, instance_id, provider, kind, external_id, state, due_at, created_at, updated_at) VALUES (?, ?, 'stashdb', 'scene', ?, 'unsent', ?, ?, ?)",
    )
    .run(
      randomUUID(),
      instanceId,
      SCENE.id.toUpperCase(),
      now - 1000,
      now - 60_000,
      now - 60_000,
    );
  const loneId = "ffffffff-ffff-ffff-ffff-ffffffffffff";
  raw
    .prepare(
      "INSERT INTO requests (id, account_id, provider, kind, external_id, decision, created_at, decided_at) VALUES (?, ?, 'stashdb', 'scene', ?, 'pending', ?, NULL)",
    )
    .run(randomUUID(), owner.id, loneId.toUpperCase(), now - 30_000);
  raw
    .prepare(
      "INSERT INTO acquisitions (id, instance_id, provider, kind, external_id, state, created_at, updated_at) VALUES (?, ?, 'stashdb', 'scene', ?, 'unsent', ?, ?)",
    )
    .run(
      randomUUID(),
      instanceId,
      loneId.toUpperCase(),
      now - 30_000,
      now - 30_000,
    );
  raw.close();
  storage.closeStorage();

  // Reopening runs migration 16 in place: the lone identity folds to
  // lowercase, and the colliding identity keeps every row exactly as it
  // is — nothing is cancelled or deleted; the operator repairs it by
  // hand.
  assert.equal(storage.isInitialized(), true);
  const active = storage.getActiveRequest(owner.id, SCENE);
  assert.ok(active, "the stored lowercase intent still resolves");
  assert.equal(active.id, kept.id);
  assert.equal(active.decision, "approved");

  const check = new DatabaseSync(join(dir, "velvarr.sqlite"));
  const identityRequests = check
    .prepare("SELECT COUNT(*) AS n FROM requests WHERE lower(external_id) = ?")
    .get(SCENE.id) as { n: number };
  assert.equal(
    identityRequests.n,
    3,
    "kept, duplicate and history request rows all survive",
  );
  const duplicate = check
    .prepare("SELECT decision, decided_at FROM requests WHERE external_id = ?")
    .get(SCENE.id.toUpperCase()) as {
    decision: string;
    decided_at: number | null;
  };
  assert.ok(duplicate, "the case-duplicate request row is not deleted");
  assert.equal(
    duplicate.decision,
    "pending",
    "the duplicate keeps its decision",
  );
  assert.equal(duplicate.decided_at, null, "the duplicate keeps its history");
  const keptHistory = check
    .prepare(
      "SELECT COUNT(*) AS n FROM requests WHERE external_id = ? AND decision = 'cancelled'",
    )
    .get(SCENE.id.toUpperCase()) as { n: number };
  assert.equal(
    keptHistory.n,
    1,
    "the pin moved with the identity-level fold: a case collision keeps every row's spelling, even an inert history row's",
  );
  const identityAcquisitions = check
    .prepare(
      "SELECT COUNT(*) AS n FROM acquisitions WHERE lower(external_id) = ?",
    )
    .get(SCENE.id) as { n: number };
  assert.equal(identityAcquisitions.n, 2, "both acquisition rows survive");
  const mixed = check
    .prepare(
      "SELECT (SELECT COUNT(*) FROM requests WHERE external_id != lower(external_id)) + (SELECT COUNT(*) FROM acquisitions WHERE external_id != lower(external_id)) AS n",
    )
    .get() as { n: number };
  const lone = check
    .prepare(
      "SELECT (SELECT COUNT(*) FROM requests WHERE external_id = ?) + (SELECT COUNT(*) FROM acquisitions WHERE external_id = ?) AS n",
    )
    .get(loneId, loneId) as { n: number };
  check.close();
  assert.equal(
    mixed.n,
    3,
    "the colliding identity keeps every row's spelling: both duplicate rows and the history row",
  );
  assert.equal(lone.n, 2, "lone rows fold to lowercase");
  const due = storage.listDueAcquisitions(Date.now() + 60_000);
  assert.equal(
    due.filter((a) => a.media.id.toLowerCase() === SCENE.id).length,
    2,
    "both kept acquisition rows stay readable and due",
  );
});

test("active intent keys fold ids, so a mixed-case provider row matches the stored spelling", () => {
  freshDir();
  storage.bootstrap(deliveryConfig(true), ownerUser(), "jf-owner-token");
  const owner = storage.getAccount(ownerUser().id) as Account;
  storage.createRequest(owner.id, SCENE);
  const keys = storage.listActiveIntentKeys(owner.id);
  assert.ok(keys.has(storage.intentKey("stashdb", "scene", SCENE.id)));
  assert.ok(
    keys.has(storage.intentKey("stashdb", "scene", SCENE.id.toUpperCase())),
    "a mixed-case provider row matches the stored lowercase intent",
  );
  assert.equal(keys.size, 1, "both spellings fold to the one stored intent");
});

test("migration 16 keeps every row: the contacted acquisition and both shadows survive", () => {
  const dir = freshDir();
  storage.bootstrap(deliveryConfig(true), ownerUser(), "jf-owner-token");
  const owner = storage.getAccount(ownerUser().id) as Account;

  // The realistic duplicate order: the single route files lowercase and an
  // admin approves (the acquisition reaches Whisparr and is observed), then
  // a bulk run files an uppercase pending duplicate. Migration 16 used to
  // rank the rows, cancel the losing intent and delete the losing
  // acquisition; the operator chose the non-destructive fold (VELV-233):
  // every row keeps its state and the identity waits for a manual repair.
  const approved = storage.createRequest(owner.id, SCENE);
  storage.decideRequest(owner, approved.id, "approved");
  const due = storage.listDueAcquisitions(Date.now() + 60_000);
  assert.equal(due.length, 1);
  const work = due[0];
  assert.ok(work);
  const claim = storage.claimAcquisition(work.id);
  storage.beginSubmission(work.id, claim.claimToken);
  storage.recordAcquisitionObservation(
    work.id,
    {
      state: "monitoring",
      item: { whisparrId: 42, path: "/data/xxx", title: "Pirates II" },
    },
    claim.claimToken,
  );
  storage.releaseAcquisitionClaim(work.id, claim.claimToken);

  const now = Date.now();
  const instanceId = storage.getConfig()?.whisparr?.instanceId;
  assert.ok(instanceId, "bootstrap stores the whisparr instance identity");
  const raw = new DatabaseSync(join(dir, "velvarr.sqlite"));
  raw.exec(DROP_MIGRATION_17);
  raw.exec(DROP_MIGRATION_21);
  raw.exec("PRAGMA user_version = 15");
  // A NEWER uppercase pending duplicate...
  const dupRequestId = randomUUID();
  raw
    .prepare(
      "INSERT INTO requests (id, account_id, provider, kind, external_id, decision, created_at, decided_at) VALUES (?, ?, 'stashdb', 'scene', ?, 'pending', ?, NULL)",
    )
    .run(dupRequestId, owner.id, SCENE.id.toUpperCase(), now + 60_000);
  // ...and a NEWER uppercase acquisition that never contacted Whisparr.
  raw
    .prepare(
      "INSERT INTO acquisitions (id, instance_id, provider, kind, external_id, state, created_at, updated_at) VALUES (?, ?, 'stashdb', 'scene', ?, 'unsent', ?, ?)",
    )
    .run(
      randomUUID(),
      instanceId,
      SCENE.id.toUpperCase(),
      now + 60_000,
      now + 60_000,
    );
  raw.close();
  storage.closeStorage();

  assert.equal(storage.isInitialized(), true);
  // Both intents stay live, so the folded NOCASE lookup resolves one row of
  // the pair; the migration must not pick which — nothing is cancelled.
  const active = storage.getActiveRequest(owner.id, SCENE);
  assert.ok(active, "the folded lookup still resolves a live intent");
  assert.ok(
    active.id === approved.id || active.id === dupRequestId,
    "the resolved intent is one of the two kept rows",
  );
  assert.ok(
    active.decision === "approved" || active.decision === "pending",
    "the resolved intent keeps its decision",
  );

  const check = new DatabaseSync(join(dir, "velvarr.sqlite"));
  const approvedRow = check
    .prepare("SELECT decision FROM requests WHERE external_id = ?")
    .get(SCENE.id) as { decision: string };
  assert.equal(
    approvedRow.decision,
    "approved",
    "the approved row keeps its decision",
  );
  const duplicate = check
    .prepare("SELECT decision, decided_at FROM requests WHERE external_id = ?")
    .get(SCENE.id.toUpperCase()) as {
    decision: string;
    decided_at: number | null;
  };
  assert.ok(duplicate, "the newer pending duplicate is not deleted");
  // The pin moved with the operator's decision: nothing is cancelled, so
  // both intents stay live until the identity is repaired by hand.
  assert.equal(duplicate.decision, "pending");
  assert.equal(duplicate.decided_at, null);
  const identityAcquisitions = check
    .prepare(
      "SELECT COUNT(*) AS n FROM acquisitions WHERE lower(external_id) = ?",
    )
    .get(SCENE.id) as { n: number };
  assert.equal(
    identityAcquisitions.n,
    2,
    "the contacted acquisition and the shadow both survive",
  );
  const shadow = check
    .prepare("SELECT state FROM acquisitions WHERE external_id = ?")
    .get(SCENE.id.toUpperCase()) as { state: string };
  assert.ok(shadow, "the uppercase shadow row keeps its spelling");
  assert.equal(shadow.state, "unsent");
  const mixed = check
    .prepare(
      "SELECT (SELECT COUNT(*) FROM requests WHERE external_id != lower(external_id)) + (SELECT COUNT(*) FROM acquisitions WHERE external_id != lower(external_id)) AS n",
    )
    .get() as { n: number };
  const versionRow = check.prepare("PRAGMA user_version").get() as {
    user_version: number;
  };
  check.close();
  assert.equal(versionRow.user_version, 23); // VELV-413: migration 22 adds the release-transfer columns; 23 is current.
  assert.equal(
    mixed.n,
    2,
    "the colliding rows keep their case for manual repair",
  );

  const acq = storage.getAcquisitionByReference(SCENE);
  assert.ok(acq, "the folded lookup still resolves the contacted row");
  assert.equal(acq.state, "monitoring");
  assert.equal(acq.media.id, SCENE.id);
});

test("migration 19 adds the submission state: pre-existing rows read confirmed", () => {
  const dir = freshDir();
  storage.bootstrap(deliveryConfig(true), ownerUser(), "jf-owner-token");
  const owner = storage.getAccount(ownerUser().id) as Account;
  const a = "2a2b3c4d-0000-0000-0e57-000000000101";
  const b = "2a2b3c4d-0000-0000-0e57-000000000102";
  storage.recordTpdbMergeSubmission(a, b, owner.id, "Merge request submitted");
  storage.closeStorage();

  // Rewind to the pre-state schema; migration 19 replays on the next open.
  const rewind = new DatabaseSync(join(dir, "velvarr.sqlite"));
  rewind.exec(DROP_MIGRATION_19);
  rewind.exec(DROP_MIGRATION_21);
  rewind.exec(DROP_MIGRATION_23);
  rewind.exec("PRAGMA user_version = 18");
  rewind.close();

  assert.equal(storage.isInitialized(), true);
  const submitted = storage.getTpdbMergeSubmission(a, b);
  assert.ok(submitted, "the submission row survives the migration");
  assert.equal(submitted.message, "Merge request submitted");
  assert.equal(
    submitted.state,
    "confirmed",
    "rows that predate the state column were stored only after TPDB confirmed",
  );
  // VELV-410: rows that predate the numeric-id audit column keep NULL.
  const audit = new DatabaseSync(join(dir, "velvarr.sqlite"));
  const predated = audit
    .prepare("SELECT resolved_scene_id FROM tpdb_merge_submissions")
    .get() as { resolved_scene_id: number | null };
  audit.close();
  assert.equal(predated.resolved_scene_id, null);
  // Both states write on the migrated schema.
  storage.recordTpdbMergeSubmission(
    "2a2b3c4d-0000-0000-0e57-000000000103",
    "2a2b3c4d-0000-0000-0e57-000000000104",
    owner.id,
    null,
    "unknown",
  );
  assert.equal(
    storage.getTpdbMergeSubmission(
      "2a2b3c4d-0000-0000-0e57-000000000103",
      "2a2b3c4d-0000-0000-0e57-000000000104",
    )?.state,
    "unknown",
  );
});

test("migration 20 reserves one canonical pair: a second reserve loses, the outcome replaces the row, a release frees it", () => {
  const dir = freshDir();
  storage.bootstrap(testConfig(), ownerUser(), "jf-owner-token");
  const owner = storage.getAccount(ownerUser().id) as Account;
  const a = "2a2b3c4d-0000-0000-0e57-000000000211";
  const b = "2a2b3c4d-0000-0000-0e57-000000000212";
  assert.equal(storage.getTpdbMergeSubmission(a, b), null);

  // The reservation lands before any upstream call would, as the
  // unknown-state row under the caller's own direction. A repeat loses,
  // and so does a reversed reserve: one canonical pair key holds the
  // pair whichever roles the two callers carry.
  assert.equal(storage.reserveTpdbMergeSubmission(a, b, owner.id), true);
  const reserved = storage.getTpdbMergeSubmission(a, b);
  assert.equal(reserved?.state, "unknown");
  assert.equal(reserved?.message, null);
  assert.equal(reserved?.sourceId, a.toLowerCase());
  assert.equal(storage.reserveTpdbMergeSubmission(a, b, owner.id), false);
  assert.equal(
    storage.reserveTpdbMergeSubmission(b, a, owner.id),
    false,
    "the reversed reserve loses to the same canonical pair key",
  );

  // The outcome replaces the reservation in place: the confirmed row
  // keeps the submitting direction's source.
  storage.recordTpdbMergeSubmission(a, b, owner.id, "Merge request submitted");
  const stored = storage.getTpdbMergeSubmission(a, b);
  assert.equal(stored?.state, "confirmed");
  assert.equal(stored?.sourceId, a.toLowerCase());
  assert.equal(stored?.message, "Merge request submitted");

  // VELV-410: an outcome recorded without a numeric id keeps NULL (the
  // pre-migration default), and one recorded with it stores exactly what
  // the merge form received, so an operator can audit the POSTed scene_id.
  const audit = new DatabaseSync(join(dir, "velvarr.sqlite"));
  const sceneId = audit.prepare(
    "SELECT resolved_scene_id FROM tpdb_merge_submissions WHERE source_id = ?",
  );
  const before = sceneId.get(a.toLowerCase()) as {
    resolved_scene_id: number | null;
  };
  assert.equal(before.resolved_scene_id, null);
  storage.recordTpdbMergeSubmission(
    a,
    b,
    owner.id,
    "Merge request submitted",
    "confirmed",
    5388830,
  );
  const after = sceneId.get(a.toLowerCase()) as {
    resolved_scene_id: number | null;
  };
  assert.equal(after.resolved_scene_id, 5388830);
  audit.close();

  // A known no-write answer frees the pair for a later submit.
  storage.releaseTpdbMergeSubmission(a, b);
  assert.equal(storage.getTpdbMergeSubmission(a, b), null);
  assert.equal(storage.getTpdbMergeSubmission(b, a), null);
  assert.equal(storage.reserveTpdbMergeSubmission(a, b, owner.id), true);
  assert.equal(storage.reserveTpdbMergeSubmission(b, a, owner.id), false);
});

test("migration 20 adds the canonical pair key: single rows backfill, a raced twin pair stays frozen", () => {
  const dir = freshDir();
  storage.bootstrap(testConfig(), ownerUser(), "jf-owner-token");
  const owner = storage.getAccount(ownerUser().id) as Account;
  const a = "2a2b3c4d-0000-0000-0e57-000000000221";
  const b = "2a2b3c4d-0000-0000-0e57-000000000222";
  const c = "2a2b3c4d-0000-0000-0e57-000000000223";
  const d = "2a2b3c4d-0000-0000-0e57-000000000224";
  storage.closeStorage();

  // Pre-20 state, written raw: today's record writes a pair key, so the
  // legacy rows — including the twin pair, the old race's damage — can
  // only exist as pre-migration data.
  const rewind = new DatabaseSync(join(dir, "velvarr.sqlite"));
  rewind.exec(DROP_MIGRATION_20);
  rewind.exec(DROP_MIGRATION_21);
  rewind.exec(DROP_MIGRATION_23);
  rewind.exec("PRAGMA user_version = 19");
  const seed = rewind.prepare(
    "INSERT INTO tpdb_merge_submissions (source_id, target_id, submitted_by, submitted_at, message, state) VALUES (?, ?, ?, ?, ?, 'confirmed')",
  );
  const seededAt = Date.now();
  seed.run(
    a.toLowerCase(),
    b.toLowerCase(),
    owner.id,
    seededAt,
    "Merge request submitted",
  );
  // The twin rows carry distinct timestamps: the either-direction read's
  // newest-wins pick is only pinned under a strict order. Equal
  // timestamps resolved per query plan — one key answered one twin, the
  // other key the other (CI run 46665782957).
  seed.run(c.toLowerCase(), d.toLowerCase(), owner.id, seededAt, "raced");
  seed.run(d.toLowerCase(), c.toLowerCase(), owner.id, seededAt + 1, "raced");
  rewind.close();

  assert.equal(storage.isInitialized(), true);
  // The single row survives the migration and reads from either key.
  assert.ok(storage.getTpdbMergeSubmission(a, b));
  // The raced pair still locks through the either-direction read, and
  // both keys answer with the same newest row: the later twin.
  const raced = storage.getTpdbMergeSubmission(c, d);
  assert.ok(raced);
  assert.equal(
    raced.sourceId,
    d.toLowerCase(),
    "the later twin is the newest row the either-direction read answers with",
  );
  assert.deepEqual(storage.getTpdbMergeSubmission(d, c), raced);

  const check = new DatabaseSync(join(dir, "velvarr.sqlite"));
  try {
    const version = check.prepare("PRAGMA user_version").get() as {
      user_version: number;
    };
    assert.equal(version.user_version, 23); // VELV-413: migration 22 adds the release-transfer columns; 23 is current.
    // A pair with one row backfills its pair key; a pair the old race
    // doubled backfills nothing, so the UNIQUE index still builds and the
    // frozen rows keep the either-direction read as their only lock.
    const keys = check
      .prepare(
        "SELECT source_id, target_id, pair_key FROM tpdb_merge_submissions ORDER BY source_id",
      )
      .all() as {
      source_id: string;
      target_id: string;
      pair_key: string | null;
    }[];
    assert.deepEqual(
      keys.map((r) => [r.source_id, r.target_id, r.pair_key]),
      [
        [
          a.toLowerCase(),
          b.toLowerCase(),
          `${a.toLowerCase()}|${b.toLowerCase()}`,
        ],
        [c.toLowerCase(), d.toLowerCase(), null],
        [d.toLowerCase(), c.toLowerCase(), null],
      ],
    );
  } finally {
    check.close();
  }
});

test("migration 16 keeps an uppercase request spelling its acquisition still carries", () => {
  const dir = freshDir();
  storage.bootstrap(deliveryConfig(true), ownerUser(), "jf-owner-token");
  const owner = storage.getAccount(ownerUser().id) as Account;
  const [imported] = storage.importAccounts([otherUser()]);
  assert.ok(imported, "the second account imports");

  // Two accounts hold one identity in two spellings, each with its own
  // acquisition. Cancellation and the eligibility checks match ids
  // exactly, so folding the uppercase request away from its uppercase
  // acquisition would strand that row: no lookup could reach or withdraw
  // it, and it would stay scheduled with no intent behind it.
  const now = Date.now();
  const instanceId = storage.getConfig()?.whisparr?.instanceId;
  assert.ok(instanceId, "bootstrap stores the whisparr instance identity");
  const ownerRequestId = randomUUID();
  const raw = new DatabaseSync(join(dir, "velvarr.sqlite"));
  raw.exec(DROP_MIGRATION_17);
  raw.exec(DROP_MIGRATION_21);
  raw.exec("PRAGMA user_version = 15");
  raw
    .prepare(
      "INSERT INTO requests (id, account_id, provider, kind, external_id, decision, created_at, decided_at) VALUES (?, ?, 'stashdb', 'scene', ?, 'approved', ?, ?)",
    )
    .run(
      ownerRequestId,
      owner.id,
      SCENE.id.toUpperCase(),
      now - 120_000,
      now - 90_000,
    );
  raw
    .prepare(
      "INSERT INTO requests (id, account_id, provider, kind, external_id, decision, created_at, decided_at) VALUES (?, ?, 'stashdb', 'scene', ?, 'approved', ?, ?)",
    )
    .run(randomUUID(), imported.id, SCENE.id, now - 60_000, now - 30_000);
  raw
    .prepare(
      "INSERT INTO acquisitions (id, instance_id, provider, kind, external_id, state, due_at, created_at, updated_at) VALUES (?, ?, 'stashdb', 'scene', ?, 'unsent', ?, ?, ?)",
    )
    .run(
      randomUUID(),
      instanceId,
      SCENE.id.toUpperCase(),
      now - 1000,
      now - 120_000,
      now - 120_000,
    );
  raw
    .prepare(
      "INSERT INTO acquisitions (id, instance_id, provider, kind, external_id, state, due_at, created_at, updated_at) VALUES (?, ?, 'stashdb', 'scene', ?, 'unsent', ?, ?, ?)",
    )
    .run(
      randomUUID(),
      instanceId,
      SCENE.id,
      now - 1000,
      now - 60_000,
      now - 60_000,
    );
  raw.close();
  storage.closeStorage();

  assert.equal(storage.isInitialized(), true);
  const check = new DatabaseSync(join(dir, "velvarr.sqlite"));
  const keptSpelling = check
    .prepare("SELECT decision FROM requests WHERE external_id = ?")
    .get(SCENE.id.toUpperCase()) as { decision: string };
  assert.ok(keptSpelling, "the uppercase request row survives");
  assert.equal(
    keptSpelling.decision,
    "approved",
    "the uppercase request keeps its decision",
  );
  const spellings = check
    .prepare("SELECT COUNT(*) AS n FROM acquisitions")
    .get() as { n: number };
  assert.equal(spellings.n, 2, "both acquisition rows survive");
  check.close();

  // The pre-migration withdrawal path still works end to end: cancelling
  // the uppercase request reaches and withdraws its own acquisition, and
  // the other account's lowercase row is untouched.
  storage.cancelRequest(owner, ownerRequestId);
  const after = new DatabaseSync(join(dir, "velvarr.sqlite"));
  const left = after.prepare("SELECT external_id FROM acquisitions").all() as {
    external_id: string;
  }[];
  after.close();
  assert.deepEqual(
    left.map((r) => r.external_id).sort(),
    [SCENE.id],
    "cancelling the uppercase request withdraws its own acquisition",
  );
});

test("migration 16 keeps an acquisition whose spelling a kept active request carries", () => {
  const dir = freshDir();
  storage.bootstrap(deliveryConfig(true), ownerUser(), "jf-owner-token");
  const owner = storage.getAccount(ownerUser().id) as Account;

  // One account approved the uppercase spelling, then a lowercase
  // duplicate intent arrived: both active rows keep each other in place,
  // so the singleton uppercase acquisition must not fold either. Folding
  // it would put the approved intent's work under the pending spelling,
  // and cancelling that pending duplicate would withdraw the work the
  // approval still wants.
  const now = Date.now();
  const instanceId = storage.getConfig()?.whisparr?.instanceId;
  assert.ok(instanceId, "bootstrap stores the whisparr instance identity");
  const approvedRequestId = randomUUID();
  const pendingRequestId = randomUUID();
  const raw = new DatabaseSync(join(dir, "velvarr.sqlite"));
  raw.exec(DROP_MIGRATION_17);
  raw.exec(DROP_MIGRATION_21);
  raw.exec("PRAGMA user_version = 15");
  raw
    .prepare(
      "INSERT INTO requests (id, account_id, provider, kind, external_id, decision, created_at, decided_at) VALUES (?, ?, 'stashdb', 'scene', ?, 'approved', ?, ?)",
    )
    .run(
      approvedRequestId,
      owner.id,
      SCENE.id.toUpperCase(),
      now - 120_000,
      now - 90_000,
    );
  raw
    .prepare(
      "INSERT INTO requests (id, account_id, provider, kind, external_id, decision, created_at, decided_at) VALUES (?, ?, 'stashdb', 'scene', ?, 'pending', ?, NULL)",
    )
    .run(pendingRequestId, owner.id, SCENE.id, now - 60_000);
  raw
    .prepare(
      "INSERT INTO acquisitions (id, instance_id, provider, kind, external_id, state, due_at, created_at, updated_at) VALUES (?, ?, 'stashdb', 'scene', ?, 'unsent', ?, ?, ?)",
    )
    .run(
      randomUUID(),
      instanceId,
      SCENE.id.toUpperCase(),
      now - 1000,
      now - 120_000,
      now - 120_000,
    );
  raw.close();
  storage.closeStorage();

  assert.equal(storage.isInitialized(), true);
  const check = new DatabaseSync(join(dir, "velvarr.sqlite"));
  const spellings = check
    .prepare("SELECT state FROM acquisitions WHERE external_id = ?")
    .get(SCENE.id.toUpperCase()) as { state: string };
  check.close();
  assert.ok(spellings, "the uppercase acquisition survives");
  assert.equal(spellings.state, "unsent", "the acquisition keeps its state");

  // Cancelling the lowercase duplicate must not reach the uppercase
  // acquisition: the exact-match lookup finds nothing to withdraw.
  storage.cancelRequest(owner, pendingRequestId);
  const after = new DatabaseSync(join(dir, "velvarr.sqlite"));
  const left = after
    .prepare("SELECT COUNT(*) AS n FROM acquisitions")
    .get() as { n: number };
  after.close();
  assert.equal(left.n, 1, "the lowercase cancellation withdraws nothing");

  // Cancelling the uppercase approval withdraws its own acquisition, as
  // it did before the migration.
  storage.cancelRequest(owner, approvedRequestId);
  const last = new DatabaseSync(join(dir, "velvarr.sqlite"));
  const gone = last.prepare("SELECT COUNT(*) AS n FROM acquisitions").get() as {
    n: number;
  };
  last.close();
  assert.equal(
    gone.n,
    0,
    "the uppercase cancellation withdraws the acquisition",
  );
});

test("migration 16 keeps a whole colliding identity, so another account's cancellation cannot strand an approval", () => {
  const dir = freshDir();
  storage.bootstrap(deliveryConfig(true), ownerUser(), "jf-owner-token");
  const owner = storage.getAccount(ownerUser().id) as Account;
  const [imported] = storage.importAccounts([otherUser()]);
  assert.ok(imported, "the second account imports");

  // Account A approved the uppercase spelling and its approval created
  // the only acquisition. Account B holds two pending intents, one per
  // spelling. A local check folds A's request: its account holds one
  // active intent and the acquisition partition is single. But B's
  // colliding pair keeps the acquisition's spelling alive on the request
  // side, so folding A's request would let B's exact-match cancellation
  // withdraw the acquisition A's approval still wants.
  const now = Date.now();
  const instanceId = storage.getConfig()?.whisparr?.instanceId;
  assert.ok(instanceId, "bootstrap stores the whisparr instance identity");
  const approvedRequestId = randomUUID();
  const bUpperRequestId = randomUUID();
  const raw = new DatabaseSync(join(dir, "velvarr.sqlite"));
  raw.exec(DROP_MIGRATION_17);
  raw.exec(DROP_MIGRATION_21);
  raw.exec("PRAGMA user_version = 15");
  raw
    .prepare(
      "INSERT INTO requests (id, account_id, provider, kind, external_id, decision, created_at, decided_at) VALUES (?, ?, 'stashdb', 'scene', ?, 'approved', ?, ?)",
    )
    .run(
      approvedRequestId,
      owner.id,
      SCENE.id.toUpperCase(),
      now - 120_000,
      now - 90_000,
    );
  raw
    .prepare(
      "INSERT INTO requests (id, account_id, provider, kind, external_id, decision, created_at, decided_at) VALUES (?, ?, 'stashdb', 'scene', ?, 'pending', ?, NULL)",
    )
    .run(bUpperRequestId, imported.id, SCENE.id.toUpperCase(), now - 60_000);
  raw
    .prepare(
      "INSERT INTO requests (id, account_id, provider, kind, external_id, decision, created_at, decided_at) VALUES (?, ?, 'stashdb', 'scene', ?, 'pending', ?, NULL)",
    )
    .run(randomUUID(), imported.id, SCENE.id, now - 30_000);
  raw
    .prepare(
      "INSERT INTO acquisitions (id, instance_id, provider, kind, external_id, state, due_at, created_at, updated_at) VALUES (?, ?, 'stashdb', 'scene', ?, 'unsent', ?, ?, ?)",
    )
    .run(
      randomUUID(),
      instanceId,
      SCENE.id.toUpperCase(),
      now - 1000,
      now - 120_000,
      now - 120_000,
    );
  raw.close();
  storage.closeStorage();

  assert.equal(storage.isInitialized(), true);
  const check = new DatabaseSync(join(dir, "velvarr.sqlite"));
  const approvedRow = check
    .prepare("SELECT decision FROM requests WHERE external_id = ?")
    .get(SCENE.id.toUpperCase()) as { decision: string };
  assert.ok(approvedRow, "the uppercase approved request survives");
  assert.equal(
    approvedRow.decision,
    "approved",
    "the whole identity keeps its spellings",
  );
  check.close();

  // B cancels its uppercase duplicate: the exact-match pending count sees
  // A's approved intent and blocks the withdrawal, so A's acquisition
  // stays exactly as before the migration.
  storage.cancelRequest(imported, bUpperRequestId);
  const after = new DatabaseSync(join(dir, "velvarr.sqlite"));
  const acquisitions = after
    .prepare("SELECT COUNT(*) AS n FROM acquisitions WHERE external_id = ?")
    .get(SCENE.id.toUpperCase()) as { n: number };
  after.close();
  assert.equal(
    acquisitions.n,
    1,
    "the other account's cancellation does not withdraw A's acquisition",
  );
});

test("migration 16 keeps a current-instance acquisition whose spelling survives through another instance", () => {
  const dir = freshDir();
  storage.bootstrap(deliveryConfig(true), ownerUser(), "jf-owner-token");
  const owner = storage.getAccount(ownerUser().id) as Account;

  // A retired Whisparr instance holds the identity in two spellings; the
  // current instance holds only the uppercase acquisition. A local
  // instance-partition check folds the current acquisition, but its
  // spelling is kept alive by the retired instance's collision. Folding
  // it would strand scheduled work: a cancellation matches ids exactly
  // and would find nothing to withdraw.
  const now = Date.now();
  const instanceId = storage.getConfig()?.whisparr?.instanceId;
  assert.ok(instanceId, "bootstrap stores the whisparr instance identity");
  const requestId = randomUUID();
  const raw = new DatabaseSync(join(dir, "velvarr.sqlite"));
  raw.exec(DROP_MIGRATION_17);
  raw.exec(DROP_MIGRATION_21);
  raw.exec("PRAGMA user_version = 15");
  raw
    .prepare(
      "INSERT INTO requests (id, account_id, provider, kind, external_id, decision, created_at, decided_at) VALUES (?, ?, 'stashdb', 'scene', ?, 'approved', ?, ?)",
    )
    .run(
      requestId,
      owner.id,
      SCENE.id.toUpperCase(),
      now - 120_000,
      now - 90_000,
    );
  raw
    .prepare(
      "INSERT INTO acquisitions (id, instance_id, provider, kind, external_id, state, due_at, created_at, updated_at) VALUES (?, ?, 'stashdb', 'scene', ?, 'unsent', ?, ?, ?)",
    )
    .run(
      randomUUID(),
      instanceId,
      SCENE.id.toUpperCase(),
      now - 1000,
      now - 120_000,
      now - 120_000,
    );
  raw
    .prepare(
      "INSERT INTO acquisitions (id, instance_id, provider, kind, external_id, state, created_at, updated_at) VALUES (?, ?, 'stashdb', 'scene', ?, 'unsent', ?, ?)",
    )
    .run(
      randomUUID(),
      "retired-whisparr",
      SCENE.id.toUpperCase(),
      now - 200_000,
      now - 200_000,
    );
  raw
    .prepare(
      "INSERT INTO acquisitions (id, instance_id, provider, kind, external_id, state, created_at, updated_at) VALUES (?, ?, 'stashdb', 'scene', ?, 'unsent', ?, ?)",
    )
    .run(
      randomUUID(),
      "retired-whisparr",
      SCENE.id,
      now - 200_000,
      now - 200_000,
    );
  raw.close();
  storage.closeStorage();

  assert.equal(storage.isInitialized(), true);
  const check = new DatabaseSync(join(dir, "velvarr.sqlite"));
  const current = check
    .prepare(
      "SELECT external_id, state FROM acquisitions WHERE instance_id = ?",
    )
    .get(instanceId) as { external_id: string; state: string };
  assert.ok(current, "the current-instance acquisition survives");
  assert.equal(
    current.external_id,
    SCENE.id.toUpperCase(),
    "its spelling survives the retired instance's collision",
  );
  check.close();

  // Cancelling the request withdraws the current-instance acquisition by
  // its exact spelling, as it did before the migration.
  storage.cancelRequest(owner, requestId);
  const after = new DatabaseSync(join(dir, "velvarr.sqlite"));
  const leftOnCurrent = after
    .prepare("SELECT COUNT(*) AS n FROM acquisitions WHERE instance_id = ?")
    .get(instanceId) as { n: number };
  const retired = after
    .prepare("SELECT COUNT(*) AS n FROM acquisitions WHERE instance_id != ?")
    .get(instanceId) as { n: number };
  after.close();
  assert.equal(
    leftOnCurrent.n,
    0,
    "the cancellation withdraws the current-instance acquisition",
  );
  assert.equal(retired.n, 2, "the retired instance's rows are untouched");
});

test("request lifecycle authorization: role checks, privacy, own-cancellation isolation", () => {
  freshDir();
  storage.bootstrap(deliveryConfig(false), ownerUser(), "jf-owner-token");
  const [imported] = storage.importAccounts([otherUser()]);
  assert.ok(imported);
  const other = admit(imported.id);
  const owner = storage.getAccount(ownerUser().id) as Account;

  // Admission is read from the stored account, not from any stale caller data.
  const [disabled] = storage.importAccounts([
    { ...otherUser(), id: "e".repeat(32), name: "Disabled" },
  ]);
  assert.ok(disabled);
  assert.throws(
    () => storage.createRequest(disabled.id, MOVIE),
    (e: { code: string }) => e.code === "account_not_admitted",
  );

  const mine = storage.createRequest(other.id, MOVIE);
  const owners = storage.createRequest(owner.id, SCENE);

  assert.throws(
    () => storage.decideRequest(other, mine.id, "approved"),
    (e: { code: string }) => e.code === "forbidden",
  );
  assert.throws(
    () => storage.getRequest(owners.id, other),
    (e: { code: string }) => e.code === "request_not_found",
  );
  assert.ok(
    visibleRequests(other).every((r) => r.accountId === other.id),
    "a requester's durable view never includes another user's history",
  );
  assert.equal(visibleRequests(owner).length >= 2, true);

  // Only the owning user can cancel, even though an admin approved nothing yet.
  assert.throws(
    () => storage.cancelRequest(owner, mine.id),
    (e: { code: string }) => e.code === "request_not_found",
  );
  const cancelled = storage.cancelRequest(other, mine.id);
  assert.equal(cancelled.decision, "cancelled");
  assert.ok(cancelled.decidedAt);
  assert.throws(
    () => storage.cancelRequest(other, mine.id),
    (e: { code: string }) => e.code === "request_not_cancellable",
  );

  // Cancellation suppresses nothing else: owner's request is untouched and a
  // cancelled intent may be re-raised.
  assert.equal(storage.getRequest(owners.id, owner).decision, "pending");
  assert.equal(storage.createRequest(other.id, MOVIE).decision, "pending");

  // Approval path: with delivery absent the shared work is honestly blocked.
  const pending = storage.createRequest(other.id, SCENE);
  assert.throws(
    () => storage.decideRequest(other, pending.id, "approved"),
    (e: { code: string }) => e.code === "forbidden",
  );
  storage.decideRequest(owner, pending.id, "approved");
  assert.equal(
    storage.listDueAcquisitions(Date.now() + 60_000).length,
    0,
    "blocked work is not schedulable",
  );
  assert.throws(
    () => storage.decideRequest(owner, pending.id, "declined"),
    (e: { code: string }) => e.code === "request_not_pending",
  );
});

test("submission attempts are CAS-safe and recover to uncertain after restart", () => {
  freshDir();
  storage.bootstrap(deliveryConfig(true), ownerUser(), "jf-owner-token");
  const owner = storage.getAccount(ownerUser().id) as Account;
  const request = storage.createRequest(owner.id, MOVIE);
  storage.decideRequest(owner, request.id, "approved");

  const due = storage.listDueAcquisitions(Date.now() + 60_000);
  assert.equal(due.length, 1);
  const workId = due[0]?.id as string;

  const first = storage.claimAcquisition(workId);
  assert.equal(first.record.state, "unsent");
  assert.throws(
    () => storage.claimAcquisition(workId),
    (e: { code: string }) => e.code === "already_claimed",
  );
  const attempt = storage.beginSubmission(workId, first.claimToken);
  assert.throws(
    () => storage.beginSubmission(workId, "stale-claim"),
    (e: { code: string }) => e.code === "claim_lost",
  );
  assert.throws(
    () =>
      storage.completeSubmission(
        workId,
        first.claimToken,
        "stale-attempt",
        "accepted",
      ),
    (e: { code: string }) => e.code === "attempt_lost",
  );

  // Process dies after the persisted attempt, before the result: restart and
  // recover. The old worker's tokens are dead; nothing may blindly re-POST.
  storage.closeStorage();
  assert.equal(storage.isInitialized(), true);
  storage.recoverAbandonedWork();
  assert.throws(
    () =>
      storage.completeSubmission(
        workId,
        first.claimToken,
        attempt.attemptToken,
        "accepted",
      ),
    (e: { code: string }) => e.code === "attempt_lost",
  );
  const recovered = storage.listDueAcquisitions(Date.now() + 60_000);
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0]?.state, "uncertain");
  assert.ok(recovered[0]?.lastError);
  assert.equal(recovered[0]?.claimToken, null);
  assert.ok(recovered[0]?.attemptAt, "attempt evidence survives recovery");

  // Reconciled resubmission accepted; the claim token gates further writes.
  const second = storage.claimAcquisition(recovered[0]?.id as string);
  const attempt2 = storage.beginSubmission(
    recovered[0]?.id as string,
    second.claimToken,
  );
  const done = storage.completeSubmission(
    recovered[0]?.id as string,
    second.claimToken,
    attempt2.attemptToken,
    "accepted",
  );
  assert.equal(done.state, "monitoring");
  assert.ok(done.submittedAt);
  assert.equal(done.attemptToken, null);

  // An unavailable check never touches state or the last successful observation.
  const outage = storage.recordAcquisitionObservation(
    done.id,
    { unavailable: true, reason: "whisparr timeout" },
    second.claimToken,
  ) as AcquisitionRecord;
  assert.equal(outage.state, "monitoring");
  assert.equal(outage.lastError, "whisparr timeout");
  assert.equal(outage.lastObservedAt, null);
  const observed = storage.recordAcquisitionObservation(
    done.id,
    { state: "downloading" },
    second.claimToken,
  ) as AcquisitionRecord;
  assert.equal(observed.state, "downloading");
  assert.ok(observed.lastObservedAt);
  assert.equal(observed.lastError, null);
  storage.releaseAcquisitionClaim(done.id, second.claimToken);
  assert.throws(
    () =>
      storage.recordAcquisitionObservation(
        done.id,
        { state: "imported" },
        second.claimToken,
      ),
    (e: { code: string }) => e.code === "claim_lost",
  );
});

test("autoApprove is an explicit grant: omitted means preserved, changes revoke sessions", () => {
  freshDir();
  storage.bootstrap(testConfig(), ownerUser(), "jf-owner-token");
  const acct = storage.importAccounts([otherUser()])[0];
  assert.ok(acct);
  admit(acct.id);
  const grant = storage.createSession(acct.id, "jf-token");
  assert.equal(storage.getAccount(acct.id)?.autoApprove, false);

  // Omission preserves and does not revoke.
  storage.updateAccount(acct.id, {
    enabled: true,
    role: "requester",
    libraryIds: [],
  });
  assert.equal(storage.getAccount(acct.id)?.autoApprove, false);
  assert.ok(storage.getSession(grant.token), "unchanged grants keep sessions");

  // Explicit change revokes the session immediately.
  const updated = storage.updateAccount(acct.id, {
    enabled: true,
    role: "requester",
    libraryIds: [],
    autoApprove: true,
  });
  assert.equal(updated.autoApprove, true);
  assert.equal(storage.getSession(grant.token), null);

  // Later omission keeps the granted value.
  storage.updateAccount(acct.id, {
    enabled: true,
    role: "requester",
    libraryIds: ["11111111111111111111111111111111"],
  });
  assert.equal(storage.getAccount(acct.id)?.autoApprove, true);
});

test("proseSearch is an explicit grant: omitted means preserved, changes revoke sessions", () => {
  freshDir();
  storage.bootstrap(testConfig(), ownerUser(), "jf-owner-token");
  const acct = storage.importAccounts([otherUser()])[0];
  assert.ok(acct);
  admit(acct.id);
  assert.equal(storage.getAccount(acct.id)?.proseSearch, false);
  const first = storage.createSession(acct.id, "jf-token");

  // Granting revokes the session immediately.
  const updated = storage.updateAccount(acct.id, {
    enabled: true,
    role: "requester",
    libraryIds: [],
    proseSearch: true,
  });
  assert.equal(updated.proseSearch, true);
  assert.equal(updated.autoApprove, false, "the grants are independent");
  assert.equal(storage.getSession(first.token), null);

  // Later omission keeps the grant and the new session.
  const second = storage.createSession(acct.id, "jf-token");
  storage.updateAccount(acct.id, {
    enabled: true,
    role: "requester",
    libraryIds: [],
  });
  assert.equal(storage.getAccount(acct.id)?.proseSearch, true);
  assert.ok(storage.getSession(second.token), "unchanged grants keep sessions");

  // Revoking also revokes the session.
  storage.updateAccount(acct.id, {
    enabled: true,
    role: "requester",
    libraryIds: [],
    proseSearch: false,
  });
  assert.equal(storage.getAccount(acct.id)?.proseSearch, false);
  assert.equal(storage.getSession(second.token), null);

  assert.throws(
    () =>
      storage.updateAccount(acct.id, {
        enabled: true,
        role: "requester",
        libraryIds: [],
        proseSearch: "yes" as unknown as boolean,
      }),
    (e: AppError) => e.status === 400 && e.code === "invalid_account_update",
  );
  assert.equal(storage.getAccount(acct.id)?.proseSearch, false);
});

test("the autoApprove grant approves only the granted user's own request", () => {
  freshDir();
  storage.bootstrap(deliveryConfig(true), ownerUser(), "jf-owner-token");
  const [imported] = storage.importAccounts([otherUser()]);
  assert.ok(imported);
  const plain = admit(imported.id);
  const owner = storage.getAccount(ownerUser().id) as Account;

  // Without the grant a requester cannot decide at all. Checked before the
  // grant exists: decideRequest reads the stored account, not the snapshot.
  const own = storage.createRequest(plain.id, MOVIE);
  assert.throws(
    () => storage.decideRequest(plain, own.id, "approved"),
    (e: { code: string }) => e.code === "forbidden",
  );
  const granted = storage.updateAccount(imported.id, {
    enabled: true,
    role: "requester",
    libraryIds: [],
    autoApprove: true,
  });

  // With it, self-approval works and enqueues the shared work.
  assert.equal(
    storage.decideRequest(granted, own.id, "approved").decision,
    "approved",
  );
  assert.equal(
    storage
      .listDueAcquisitions(Date.now() + 60_000)
      .filter((a) => a.media.id === MOVIE.id).length,
    1,
  );

  // The grant is not a moderation role: it cannot touch another user's
  // request, and it cannot decline anything.
  const ownersRequest = storage.createRequest(owner.id, SCENE);
  assert.throws(
    () => storage.decideRequest(granted, ownersRequest.id, "approved"),
    (e: { code: string }) => e.code === "forbidden",
  );
  const second = storage.createRequest(granted.id, SCENE);
  assert.throws(
    () => storage.decideRequest(granted, second.id, "declined"),
    (e: { code: string }) => e.code === "forbidden",
  );
});

test("decisions re-read the actor: a stale session snapshot cannot approve after a demotion, disable or revoked grant", () => {
  freshDir();
  storage.bootstrap(deliveryConfig(true), ownerUser(), "jf-owner-token");
  const [imported] = storage.importAccounts([otherUser()]);
  assert.ok(imported);
  const owner = storage.getAccount(ownerUser().id) as Account;
  const update = (
    role: Account["role"],
    enabled: boolean,
    autoApprove: boolean,
  ) =>
    storage.updateAccount(imported.id, {
      enabled,
      role,
      libraryIds: [],
      autoApprove,
    });
  const forbidden = (e: { code: string }) => e.code === "forbidden";

  // Snapshot taken at dispatch as a moderator, demoted before the decision.
  const moderator = update("moderator", true, false);
  const ownersRequest = storage.createRequest(owner.id, MOVIE);
  update("requester", true, false);
  assert.throws(
    () => storage.decideRequest(moderator, ownersRequest.id, "approved"),
    forbidden,
  );

  // Snapshot taken as an enabled moderator, disabled before the decision.
  const enabledModerator = update("moderator", true, false);
  update("moderator", false, false);
  assert.throws(
    () => storage.decideRequest(enabledModerator, ownersRequest.id, "declined"),
    forbidden,
  );
  assert.equal(storage.getRequest(ownersRequest.id, owner).decision, "pending");

  // Snapshot carrying the autoApprove grant, revoked before the decision.
  const granted = update("requester", true, true);
  const own = storage.createRequest(granted.id, SCENE);
  update("requester", true, false);
  assert.throws(
    () => storage.decideRequest(granted, own.id, "approved"),
    forbidden,
  );
  assert.equal(storage.getRequest(own.id, owner).decision, "pending");
  assert.equal(storage.listDueAcquisitions(Date.now() + 60_000).length, 0);

  // A stale snapshot from before a promotion decides with the stored role.
  const requester = update("requester", true, false);
  update("moderator", true, false);
  assert.equal(
    storage.decideRequest(requester, ownersRequest.id, "declined").decision,
    "declined",
  );
});

test("enabling delivery revives work approved while it was disabled", () => {
  freshDir();
  storage.bootstrap(deliveryConfig(false), ownerUser(), "jf-owner-token");
  const owner = storage.getAccount(ownerUser().id) as Account;
  const request = storage.createRequest(owner.id, MOVIE);
  storage.decideRequest(owner, request.id, "approved");
  assert.equal(
    storage.listDueAcquisitions(Date.now() + 60_000).length,
    0,
    "blocked work is not schedulable while delivery is off",
  );
  const blocked = storage.getAcquisitionByReference(MOVIE);
  assert.equal(blocked?.state, "blocked");

  storage.saveConfig(deliveryConfig(true));
  const due = storage.listDueAcquisitions(Date.now() + 60_000);
  assert.equal(due.length, 1, "enabling delivery must requeue blocked work");
  assert.equal(due[0]?.state, "unsent");
  assert.equal(due[0]?.id, blocked?.id, "the same shared row is revived");
});

test("an upgraded config without an instance identity is repaired at startup", () => {
  freshDir();
  const config = deliveryConfig(true);
  storage.bootstrap(config, ownerUser(), "jf-owner-token");
  const owner = storage.getAccount(ownerUser().id) as Account;

  // Simulate a pre-instanceId installation: same server, identity stripped.
  const legacy = storage.getConfig() as IntegrationConfig;
  const whisparr = legacy.whisparr as NonNullable<
    IntegrationConfig["whisparr"]
  >;
  delete whisparr.instanceId;
  storage.closeStorage();
  const raw = new DatabaseSync(join(currentDir, "velvarr.sqlite"));
  raw
    .prepare("UPDATE config SET data = ?, updated_at = ? WHERE id = 0")
    .run(encryptForTest(JSON.stringify(legacy)), Date.now());
  raw.close();
  assert.equal(storage.getConfig()?.whisparr?.instanceId, undefined);

  // Approving before repair must refuse rather than silently enqueue nothing.
  const early = storage.createRequest(owner.id, MOVIE);
  assert.throws(
    () => storage.decideRequest(owner, early.id, "approved"),
    (e: { code: string }) => e.code === "instance_identity_missing",
  );

  storage.initializeStorage();
  assert.ok(storage.getConfig()?.whisparr?.instanceId, "identity backfilled");
  storage.decideRequest(owner, early.id, "approved");
  assert.equal(
    storage.listDueAcquisitions(Date.now() + 60_000).length,
    1,
    "approval after repair enqueues real shared work",
  );
});

test("configuring Whisparr after approvals backfills the approved work", () => {
  freshDir();
  storage.bootstrap(
    { ...testConfig(), whisparr: undefined },
    ownerUser(),
    "jf-owner-token",
  );
  const owner = storage.getAccount(ownerUser().id) as Account;

  // Approved before any Whisparr existed: nothing to deliver to, no rows.
  const request = storage.createRequest(owner.id, MOVIE);
  storage.decideRequest(owner, request.id, "approved");
  assert.equal(storage.getAcquisitionByReference(MOVIE), null);
  assert.equal(storage.listDueAcquisitions(Date.now() + 60_000).length, 0);

  // First-time configuration enqueues the existing approvals in the same
  // save, without waiting for a restart.
  storage.saveConfig(deliveryConfig(true));
  const due = storage.listDueAcquisitions(Date.now() + 60_000);
  assert.equal(due.length, 1, "existing approvals are enqueued on setup");
  assert.equal(due[0]?.state, "unsent");
  assert.equal(due[0]?.media.id, MOVIE.id);
});

test("a Whisparr URL change re-enqueues work on the new identity and retires the old rows", () => {
  freshDir();
  storage.bootstrap(deliveryConfig(true), ownerUser(), "jf-owner-token");
  const owner = storage.getAccount(ownerUser().id) as Account;
  const before = storage.getConfig()?.whisparr?.instanceId;

  const request = storage.createRequest(owner.id, MOVIE);
  storage.decideRequest(owner, request.id, "approved");
  assert.equal(storage.listDueAcquisitions(Date.now() + 60_000).length, 1);

  const moved = deliveryConfig(true);
  moved.whisparr = { ...moved.whisparr!, url: "http://127.0.0.1:6970" };
  storage.saveConfig(moved);
  assert.notEqual(
    storage.getConfig()?.whisparr?.instanceId,
    before,
    "a moved endpoint mints a new identity",
  );

  // The save itself enqueues the approval for the new identity; no restart.
  // Rows of the retired identity are never schedulable again.
  const due = storage.listDueAcquisitions(Date.now() + 60_000);
  assert.equal(due.length, 1, "old and new rows never run in one cycle");
  assert.equal(due[0]?.media.id, MOVIE.id);
  assert.equal(
    due[0]?.id,
    storage.getAcquisitionByReference(MOVIE)?.id,
    "the due row belongs to the current instance, not the retired one",
  );

  // A restart backfills again for the same identity: no duplicates.
  storage.closeStorage();
  storage.initializeStorage();
  assert.equal(
    storage
      .listDueAcquisitions(Date.now() + 60_000)
      .filter((a) => a.media.id === MOVIE.id).length,
    1,
    "restarting does not duplicate the enqueued work",
  );
});

test("a restart backfill never forks the merge group's shared acquisition", () => {
  freshDir();
  storage.bootstrap(deliveryConfig(true), ownerUser(), "jf-owner-token");
  const owner = storage.getAccount(ownerUser().id) as Account;
  const MERGED: MediaReference = {
    provider: "tpdb",
    kind: "movie",
    id: "c1d2e3f4-a5b6-4c7d-8e9f-0a1b2c3d4e5f",
  };

  // One shared row under A. The merge redirects B's approval to it and the
  // cancellation keeps it (B still wants the release), so exactly one row
  // covers the group before the restart.
  const requestA = storage.createRequest(owner.id, MOVIE);
  storage.decideRequest(owner, requestA.id, "approved");
  storage.recordMovieMerge(MOVIE.id, MERGED.id, owner.id);
  // One active intent per account: the second side of the pair belongs to
  // another user (the 409 keeps one account off both aliases).
  const requester = admit(
    (storage.importAccounts([otherUser()])[0] as Account).id,
  );
  const requestB = storage.createRequest(requester.id, MERGED);
  storage.decideRequest(owner, requestB.id, "approved");
  storage.cancelRequest(owner, requestA.id);
  const shared = storage.getAcquisitionByReference(MOVIE);
  assert.ok(shared, "the group keeps its shared row across the cancellation");
  assert.equal(
    storage.listDueAcquisitions(Date.now() + 60_000).length,
    1,
    "one dispatchable row before the restart",
  );

  // The boot repair must recognize the group's row through the shared
  // lookup: B's approval holds no row under its own id, and enqueuing one
  // anyway would add the release to Whisparr twice (VELV-317 blocker 7).
  storage.closeStorage();
  storage.initializeStorage();
  assert.equal(
    storage.listDueAcquisitions(Date.now() + 60_000).length,
    1,
    "restarting does not fork the group into two dispatchable rows",
  );
  const forB = storage.getAcquisitionByReference(MERGED);
  assert.ok(forB, "B still resolves the group's work after the restart");
  assert.equal(
    forB.id,
    shared.id,
    "the restart keeps one acquisition row per release",
  );
});

test("a URL change carries the group's imported row though a newer alias enqueues first", () => {
  freshDir();
  storage.bootstrap(deliveryConfig(true), ownerUser(), "jf-owner-token");
  const owner = storage.getAccount(ownerUser().id) as Account;
  const MERGED: MediaReference = {
    provider: "tpdb",
    kind: "movie",
    id: "c1d2e3f4-a5b6-4c7d-8e9f-0a1b2c3d4e5f",
  };

  // A approved, delivered, observed imported with its file facts.
  const requestA = storage.createRequest(owner.id, MOVIE);
  storage.decideRequest(owner, requestA.id, "approved");
  const rowA = storage.getAcquisitionByReference(MOVIE);
  assert.ok(rowA);
  storage.recordAcquisitionObservation(rowA.id, {
    state: "imported",
    item: {
      whisparrId: 42,
      path: "/data/whisparr/movie.mkv",
      title: "Carried Movie",
      monitored: true,
    },
  });

  // The merge redirects B's newer approval to the group's imported row;
  // decideRequest attaches it as a no-op, so B carries no work of its own.
  storage.recordMovieMerge(MOVIE.id, MERGED.id, owner.id);
  const requester = admit(
    (storage.importAccounts([otherUser()])[0] as Account).id,
  );
  const requestB = storage.createRequest(requester.id, MERGED);
  storage.decideRequest(owner, requestB.id, "approved");

  // Backfilling the new identity must carry A's imported outcome with its
  // facts even though B (the newer request) enqueues first: an unsent row
  // inserted for B must not suppress A's carry (VELV-325 send-back).
  const moved = deliveryConfig(true);
  moved.whisparr = { ...moved.whisparr!, url: "http://127.0.0.1:6970" };
  storage.saveConfig(moved);

  const carried = storage.getAcquisitionByReference(MOVIE);
  assert.ok(carried, "the imported alias still resolves after the change");
  assert.equal(carried.state, "imported", "the imported state survives");
  assert.equal(carried.whisparrId, 42, "whisparrId survives");
  assert.equal(
    carried.whisparrPath,
    "/data/whisparr/movie.mkv",
    "the path survives",
  );
  assert.ok(carried.lastObservedAt, "lastObservedAt survives");
  assert.equal(
    carried.dueAt,
    null,
    "a carried imported row is never scheduled",
  );
  const forB = storage.getAcquisitionByReference(MERGED);
  assert.ok(forB, "B still resolves the group's work after the change");
  assert.equal(forB.id, carried.id, "one row still serves the whole group");
  assert.equal(
    storage.listDueAcquisitions(Date.now() + 60_000).length,
    0,
    "nothing re-dispatches: the group's outcome is imported",
  );
});

test("a URL change carries imported approvals forward and still delivers never-dispatched ones", () => {
  freshDir();
  storage.bootstrap(deliveryConfig(true), ownerUser(), "jf-owner-token");
  const owner = storage.getAccount(ownerUser().id) as Account;

  // Imported before the move: the terminal observed outcome must survive the
  // URL change, never replay as unsent work against the new endpoint.
  const done = storage.createRequest(owner.id, MOVIE);
  storage.decideRequest(owner, done.id, "approved");
  const importedRow = storage.getAcquisitionByReference(MOVIE);
  assert.ok(importedRow);
  storage.recordAcquisitionObservation(importedRow.id, {
    state: "imported",
    item: {
      whisparrId: 42,
      path: "/data/whisparr/movie.mkv",
      title: "Carried Movie",
      monitored: true,
    },
  });

  // Approved but never dispatched: delivery must still happen after the move.
  const pending = storage.createRequest(owner.id, SCENE);
  storage.decideRequest(owner, pending.id, "approved");

  const moved = deliveryConfig(true);
  moved.whisparr = { ...moved.whisparr!, url: "http://127.0.0.1:6970" };
  storage.saveConfig(moved);

  const carried = storage.getAcquisitionByReference(MOVIE);
  assert.ok(carried);
  assert.equal(carried.state, "imported", "imported survives the URL change");
  assert.equal(carried.whisparrId, 42, "whisparrId survives the URL change");
  assert.equal(
    carried.whisparrPath,
    "/data/whisparr/movie.mkv",
    "the path survives the URL change",
  );
  assert.equal(
    carried.whisparrTitle,
    "Carried Movie",
    "the title survives the URL change",
  );
  assert.equal(
    carried.whisparrMonitored,
    true,
    "monitored survives the URL change",
  );
  assert.ok(carried.lastObservedAt, "lastObservedAt survives the URL change");
  assert.equal(
    carried.dueAt,
    null,
    "a carried imported row is never rescheduled",
  );

  const due = storage.listDueAcquisitions(Date.now() + 60_000);
  assert.deepEqual(
    due.map((a) => [a.media.id, a.state]),
    [[SCENE.id, "unsent"]],
    "only the never-dispatched approval is due after the change",
  );
});

test("boot repair restores facts a URL change dropped from a carried imported row", () => {
  freshDir();
  storage.bootstrap(deliveryConfig(true), ownerUser(), "jf-owner-token");
  const owner = storage.getAccount(ownerUser().id) as Account;

  const done = storage.createRequest(owner.id, MOVIE);
  storage.decideRequest(owner, done.id, "approved");
  const observed = storage.getAcquisitionByReference(MOVIE);
  assert.ok(observed);
  storage.recordAcquisitionObservation(observed.id, {
    state: "imported",
    item: {
      whisparrId: 42,
      path: "/data/whisparr/movie.mkv",
      title: "Carried Movie",
      monitored: true,
    },
  });

  const moved = deliveryConfig(true);
  moved.whisparr = { ...moved.whisparr!, url: "http://127.0.0.1:6970" };
  storage.saveConfig(moved);
  const carried = storage.getAcquisitionByReference(MOVIE);
  assert.ok(carried);

  // Simulate a build that carried the state without the observed facts.
  storage.closeStorage();
  const raw = new DatabaseSync(join(currentDir, "velvarr.sqlite"));
  raw
    .prepare(
      "UPDATE acquisitions SET last_observed_at = NULL, whisparr_id = NULL, whisparr_path = NULL, whisparr_title = NULL, whisparr_monitored = NULL WHERE id = ?",
    )
    .run(carried.id);
  raw.close();

  storage.initializeStorage();
  const repaired = storage.getAcquisitionByReference(MOVIE);
  assert.ok(repaired);
  assert.equal(repaired.state, "imported");
  assert.equal(repaired.whisparrId, 42, "repair restores whisparrId");
  assert.equal(
    repaired.whisparrPath,
    "/data/whisparr/movie.mkv",
    "repair restores the path",
  );
  assert.equal(
    repaired.whisparrTitle,
    "Carried Movie",
    "repair restores the title",
  );
  assert.equal(repaired.whisparrMonitored, true, "repair restores monitored");
  assert.ok(repaired.lastObservedAt, "repair restores lastObservedAt");
  assert.equal(
    repaired.dueAt,
    null,
    "repair never reschedules an imported row",
  );

  // Idempotent: a second boot leaves the repaired row untouched.
  const updatedAt = repaired.updatedAt;
  storage.initializeStorage();
  assert.equal(
    storage.getAcquisitionByReference(MOVIE)?.updatedAt,
    updatedAt,
    "a second boot must not touch the repaired row",
  );
});

test("boot repair only heals the current identity so a retired row never hijacks the next carry", () => {
  freshDir();
  storage.bootstrap(deliveryConfig(true), ownerUser(), "jf-owner-token");
  const owner = storage.getAccount(ownerUser().id) as Account;

  // In flight on the current identity: delivered, observed, monitoring.
  const request = storage.createRequest(owner.id, MOVIE);
  storage.decideRequest(owner, request.id, "approved");
  const current = storage.getAcquisitionByReference(MOVIE);
  assert.ok(current);
  storage.recordAcquisitionObservation(current.id, {
    state: "monitoring",
    item: {
      whisparrId: 7,
      path: "/data/whisparr/new/M.mkv",
      title: "M",
      monitored: true,
    },
  });

  // Retired rows only the untagged 193ea58..7a6939b builds can leave behind:
  // identity A imported with observed facts, identity B the same import
  // carried without its facts. Their updated_at predates the current row.
  storage.closeStorage();
  const raw = new DatabaseSync(join(currentDir, "velvarr.sqlite"));
  const retired = 1_000_000_000_000;
  const insert = raw.prepare(
    `INSERT INTO acquisitions
       (id, instance_id, provider, kind, external_id, state,
        created_at, updated_at, last_observed_at,
        whisparr_id, whisparr_path, whisparr_title, whisparr_monitored)
     VALUES (?, ?, 'tpdb', 'movie', ?, 'imported', ?, ?, ?, ?, ?, ?, ?)`,
  );
  insert.run(
    "retired-a",
    "retired-a-instance",
    MOVIE.id,
    retired,
    retired,
    retired,
    42,
    "/data/whisparr/old/M.mkv",
    "M",
    1,
  );
  insert.run(
    "retired-b",
    "retired-b-instance",
    MOVIE.id,
    retired,
    retired,
    null,
    null,
    null,
    null,
  );
  raw.close();

  // Boot: the repair must leave retired rows alone. Unscoped, it healed B
  // and stamped it with the boot time, so B became the
  // latestAcquisitionForReference the next URL change carries from.
  storage.initializeStorage();
  storage.closeStorage();
  const after = new DatabaseSync(join(currentDir, "velvarr.sqlite"));
  const healed = after
    .prepare(
      "SELECT updated_at, whisparr_path FROM acquisitions WHERE id = 'retired-b'",
    )
    .get() as { updated_at: number; whisparr_path: string | null };
  after.close();
  assert.equal(
    healed.updated_at,
    retired,
    "a retired row is never touched by boot repair",
  );
  assert.equal(
    healed.whisparr_path,
    null,
    "a retired row gains no facts from boot repair",
  );

  // The next URL change must re-enqueue the in-flight title on the new
  // identity, not replay identity A's stale import as a finished one.
  const moved = deliveryConfig(true);
  moved.whisparr = { ...moved.whisparr!, url: "http://127.0.0.1:6970" };
  storage.saveConfig(moved);
  const carried = storage.getAcquisitionByReference(MOVIE);
  assert.ok(carried);
  assert.equal(
    carried.state,
    "unsent",
    "the in-flight title is re-enqueued, not carried as a stale import",
  );
  assert.ok(carried.dueAt, "the re-enqueued row is due");
  assert.deepEqual(
    storage.listDueAcquisitions(Date.now() + 60_000).map((a) => a.state),
    ["unsent"],
    "only the re-enqueued work is due on the new identity",
  );

  // A second boot changes nothing.
  const updatedAt = carried.updatedAt;
  storage.initializeStorage();
  assert.equal(
    storage.getAcquisitionByReference(MOVIE)?.updatedAt,
    updatedAt,
    "a second boot must not touch the re-enqueued row",
  );
});

test("the last withdrawal suppresses only undispatched work; sent work survives", () => {
  freshDir();
  storage.bootstrap(deliveryConfig(true), ownerUser(), "jf-owner-token");
  const owner = storage.getAccount(ownerUser().id) as Account;

  // Last withdrawal of undispatched work removes the shared row only.
  const r1 = storage.createRequest(owner.id, MOVIE);
  storage.decideRequest(owner, r1.id, "approved");
  const unsent = storage.getAcquisitionByReference(MOVIE);
  assert.ok(unsent);
  assert.equal(unsent.state, "unsent");
  storage.cancelRequest(owner, r1.id);
  assert.equal(
    storage.getAcquisitionByReference(MOVIE),
    null,
    "the last withdrawal suppresses undispatched work",
  );
  assert.equal(
    storage
      .listDueAcquisitions(Date.now() + 60_000)
      .filter((a) => a.media.id === MOVIE.id).length,
    0,
  );
  // History is preserved and a re-request creates fresh work, never a
  // resurrection of the half-cancelled row.
  assert.equal(storage.getRequest(r1.id, owner).decision, "cancelled");
  const r1b = storage.createRequest(owner.id, MOVIE);
  storage.decideRequest(owner, r1b.id, "approved");
  const fresh = storage.getAcquisitionByReference(MOVIE);
  assert.ok(fresh);
  assert.notEqual(fresh.id, unsent.id, "re-requested work is a fresh row");
  assert.equal(fresh.state, "unsent");

  // A non-last withdrawal suppresses nothing: another intent remains.
  const [imported] = storage.importAccounts([otherUser()]);
  assert.ok(imported);
  const other = admit(imported.id);
  const r2 = storage.createRequest(other.id, MOVIE);
  storage.decideRequest(owner, r2.id, "approved");
  storage.cancelRequest(owner, r1b.id);
  const still = storage.getAcquisitionByReference(MOVIE);
  assert.ok(still, "a non-last withdrawal suppresses nothing");
  assert.equal(still.id, fresh.id);

  // Accepted work survives even the last withdrawal.
  const claim = storage.claimAcquisition(still.id);
  const attempt = storage.beginSubmission(still.id, claim.claimToken);
  storage.completeSubmission(
    still.id,
    claim.claimToken,
    attempt.attemptToken,
    "accepted",
  );
  storage.releaseAcquisitionClaim(still.id, claim.claimToken);
  storage.cancelRequest(other, r2.id);
  const kept = storage.getAcquisitionByReference(MOVIE);
  assert.ok(kept, "accepted work is never deleted by a withdrawal");
  assert.equal(kept.state, "monitoring");
  // In-flight (submitting) work survives too: the external system may
  // already hold the add.
  const inflightRef: MediaReference = {
    provider: "tpdb",
    kind: "movie",
    id: "33333333-3333-4333-8333-333333333333",
  };
  const r5 = storage.createRequest(owner.id, inflightRef);
  storage.decideRequest(owner, r5.id, "approved");
  const inflight = storage.getAcquisitionByReference(inflightRef);
  assert.ok(inflight);
  const claim2 = storage.claimAcquisition(inflight.id);
  storage.beginSubmission(inflight.id, claim2.claimToken);
  storage.cancelRequest(owner, r5.id);
  assert.equal(
    storage.getAcquisitionByReference(inflightRef)?.state,
    "submitting",
    "in-flight work survives a withdrawal",
  );

  // Undispatched blocked work is withdrawn by the last withdrawal as well.
  storage.saveConfig(deliveryConfig(false));
  const r3 = storage.createRequest(owner.id, SCENE);
  storage.decideRequest(owner, r3.id, "approved");
  const blocked = storage.getAcquisitionByReference(SCENE);
  assert.ok(blocked);
  assert.equal(blocked.state, "blocked");
  storage.cancelRequest(owner, r3.id);
  assert.equal(
    storage.getAcquisitionByReference(SCENE),
    null,
    "undispatched blocked work is withdrawn too",
  );
});

test("observations update changed facts; a proven absence is distinct from an outage", () => {
  freshDir();
  storage.bootstrap(deliveryConfig(true), ownerUser(), "jf-owner-token");
  const owner = storage.getAccount(ownerUser().id) as Account;
  const request = storage.createRequest(owner.id, MOVIE);
  storage.decideRequest(owner, request.id, "approved");
  const work = storage.getAcquisitionByReference(MOVIE);
  assert.ok(work);

  // A changed path must overwrite the stored facts, never stick stale.
  const first = storage.recordAcquisitionObservation(work.id, {
    state: "monitoring",
    item: { whisparrId: 5, path: "/data/old", title: "Old" },
  }) as AcquisitionRecord;
  assert.equal(first.whisparrPath, "/data/old");
  const moved = storage.recordAcquisitionObservation(work.id, {
    state: "monitoring",
    item: { whisparrId: 6, path: "/data/new", title: "New" },
  }) as AcquisitionRecord;
  assert.equal(moved.whisparrPath, "/data/new", "a changed path is persisted");
  assert.ok(moved.lastObservedAt);

  // An outage is an unknown check: facts and the observation survive.
  const outage = storage.recordAcquisitionObservation(work.id, {
    unavailable: true,
    reason: "whisparr timeout",
  }) as AcquisitionRecord;
  assert.equal(outage.whisparrPath, "/data/new");
  assert.equal(outage.lastObservedAt, moved.lastObservedAt);
  assert.ok(outage.lastErrorAt);
  assert.equal(
    storage.hasAuthoritativeAbsence(outage),
    false,
    "an outage is never an authoritative absence",
  );
  assert.equal(
    storage.isObservationStale(outage, (outage.lastErrorAt ?? 0) + 1),
    false,
    "inside the threshold the fact is not yet stale",
  );
  assert.equal(
    storage.isObservationStale(
      outage,
      (outage.lastErrorAt ?? 0) + 10 * 60_000 + 1,
    ),
    true,
    "aged past the threshold with a later failed check is stale",
  );

  // A fresh success heals staleness.
  const healed = storage.recordAcquisitionObservation(work.id, {
    state: "downloading",
    item: { whisparrId: 6, path: "/data/new" },
  }) as AcquisitionRecord;
  assert.equal(
    storage.isObservationStale(
      healed,
      (healed.lastObservedAt ?? 0) + 10 * 60_000 + 1,
    ),
    false,
    "a newer successful observation is never stale",
  );

  // Proven absence from a successful lookup: facts cleared, state and the
  // last real observation intact — distinguishable from any outage.
  const absent = storage.recordAcquisitionObservation(work.id, {
    absent: true,
    reason: "whisparr no longer has this identity",
  }) as AcquisitionRecord;
  assert.equal(
    storage.hasAuthoritativeAbsence(absent),
    true,
    "a proven absence is authoritative",
  );
  assert.equal(absent.whisparrId, null);
  assert.equal(absent.whisparrPath, null);
  assert.equal(absent.whisparrTitle, null);
  // VELV-18: a proven absence is terminal — the row becomes failed_permanent
  // whatever it was, so an identity Whisparr dropped costs no more reads.
  assert.equal(absent.state, "failed_permanent", "absence is terminal");
  assert.equal(absent.dueAt, null, "terminal rows are never scheduled");
  assert.equal(
    absent.lastObservedAt,
    healed.lastObservedAt,
    "absence never overwrites the last real observation",
  );
  const outage2 = storage.recordAcquisitionObservation(work.id, {
    unavailable: true,
    reason: "down again",
  }) as AcquisitionRecord;
  assert.equal(
    storage.hasAuthoritativeAbsence(outage2),
    true,
    "an outage after a proven absence keeps the authoritative absence",
  );
});

test("observations persist monitored and progress facts without inventing or leaking them", () => {
  freshDir();
  storage.bootstrap(deliveryConfig(true), ownerUser(), "jf-owner-token");
  const owner = storage.getAccount(ownerUser().id) as Account;
  const request = storage.createRequest(owner.id, MOVIE);
  storage.decideRequest(owner, request.id, "approved");
  const work = storage.getAcquisitionByReference(MOVIE);
  assert.ok(work);
  assert.equal(
    work.whisparrMonitored,
    null,
    "an unobserved item has never been seen monitored",
  );
  assert.equal(work.progress, null, "no download, no progress");

  const started = storage.recordAcquisitionObservation(work.id, {
    state: "downloading",
    item: { whisparrId: 7, path: "/data/dl", monitored: true },
    progress: { percent: 42, timeleft: "00:10:00" },
  }) as AcquisitionRecord;
  assert.deepEqual(started.progress, { percent: 42, timeleft: "00:10:00" });
  assert.equal(started.whisparrMonitored, true);
  assert.equal(started.whisparrPath, "/data/dl");

  // An outage is an unknown check: it must not reset progress to 0% or
  // touch any stored fact.
  const outage = storage.recordAcquisitionObservation(work.id, {
    unavailable: true,
    reason: "whisparr timeout",
  }) as AcquisitionRecord;
  assert.equal(outage.state, "downloading");
  assert.deepEqual(outage.progress, { percent: 42, timeleft: "00:10:00" });
  assert.equal(outage.whisparrMonitored, true);
  assert.equal(outage.whisparrPath, "/data/dl");

  // An omitted monitored fact keeps the stored value (COALESCE, like the
  // other item facts), while progress moves with the newest download.
  const later = storage.recordAcquisitionObservation(work.id, {
    state: "downloading",
    item: { whisparrId: 7, path: "/data/dl" },
    progress: { percent: 90, timeleft: "00:02:00" },
  }) as AcquisitionRecord;
  assert.equal(later.whisparrMonitored, true, "omitted monitored is preserved");
  assert.deepEqual(later.progress, { percent: 90, timeleft: "00:02:00" });

  // An explicit false is a real fact, distinct from null (never observed).
  const unmonitored = storage.recordAcquisitionObservation(work.id, {
    state: "downloading",
    item: { whisparrId: 7, path: "/data/dl", monitored: false },
    progress: { percent: 95, timeleft: "00:01:00" },
  }) as AcquisitionRecord;
  assert.equal(unmonitored.whisparrMonitored, false);

  // Progress never outlives its download.
  const done = storage.recordAcquisitionObservation(work.id, {
    state: "imported",
    item: { whisparrId: 7, path: "/data/dl", monitored: false },
  }) as AcquisitionRecord;
  assert.equal(done.state, "imported");
  assert.equal(done.progress, null, "a finished download leaves no progress");
  assert.equal(done.whisparrMonitored, false);

  // Each progress field is validated on its own: an unusable percentage is
  // dropped to null rather than faked, and it never discards a remaining-time
  // string that is perfectly good on its own.
  for (const progress of [
    { percent: 130, timeleft: "00:01:00" },
    { percent: -1, timeleft: "00:01:00" },
    { percent: 12.5, timeleft: "00:01:00" },
  ]) {
    const bad = storage.recordAcquisitionObservation(work.id, {
      state: "downloading",
      item: { whisparrId: 7, path: "/data/dl" },
      progress,
    }) as AcquisitionRecord;
    assert.deepEqual(
      bad.progress,
      { percent: null, timeleft: "00:01:00" },
      `rejected percent: ${JSON.stringify(progress)}`,
    );
  }
  const badTimeleft = storage.recordAcquisitionObservation(work.id, {
    state: "downloading",
    item: { whisparrId: 7, path: "/data/dl" },
    progress: { percent: 50, timeleft: 7 as unknown as string },
  }) as AcquisitionRecord;
  assert.deepEqual(badTimeleft.progress, { percent: 50, timeleft: null });
  const monitoring = storage.recordAcquisitionObservation(work.id, {
    state: "monitoring",
    item: { whisparrId: 7, path: "/data/dl" },
    progress: { percent: 50, timeleft: "00:01:00" },
  }) as AcquisitionRecord;
  assert.equal(
    monitoring.progress,
    null,
    "progress is a downloading-only fact",
  );
});

// --- M5 durability: failed migrations, backup/restore, restart reconciliation ---

const BACKUP_SCRIPT = fileURLToPath(
  new URL("../scripts/backup.mjs", import.meta.url),
);

/** Runs the real backup script against a data directory. */
function runBackup(dataDir: string, destination: string): void {
  const res = spawnSync(process.execPath, [BACKUP_SCRIPT, destination], {
    env: {
      ...process.env,
      VELVARR_DATA_DIR: dataDir,
      VELVARR_SECRET_KEY: KEY_A,
    },
    encoding: "utf8",
  });
  assert.equal(res.status, 0, `backup script failed: ${res.stderr}`);
}

/** Fabricates a schema-v3 database whose data rejects migration 4: the
 * unique identity index is missing and two catalog rows share one identity,
 * so migration 4's LAST statement (CREATE UNIQUE INDEX) fails only after
 * CREATE TABLE / INSERT / DROP TABLE / RENAME all succeeded in-transaction. */
function fabricateV3(dir: string): void {
  const v3 = new DatabaseSync(join(dir, "velvarr.sqlite"));
  v3.exec("PRAGMA application_id = 0x564c5652");
  v3.exec(`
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
    ALTER TABLE acquisitions ADD COLUMN whisparr_id INTEGER;
    ALTER TABLE acquisitions ADD COLUMN whisparr_path TEXT;
    ALTER TABLE acquisitions ADD COLUMN whisparr_title TEXT;
  `);
  v3.exec("PRAGMA user_version = 3");
  const now = Date.now();
  v3.prepare(
    "INSERT INTO accounts (id, name, role, enabled, library_ids, is_owner, created_at) VALUES (?, 'Owner', 'admin', 1, ?, 1, ?)",
  ).run(ownerUser().id, JSON.stringify(testConfig().jellyfin.libraryIds), now);
  v3.prepare("INSERT INTO config (id, data, updated_at) VALUES (0, ?, ?)").run(
    encryptForTest(JSON.stringify(testConfig())),
    now,
  );
  v3.prepare(
    "INSERT INTO catalog_identities (id, provider, kind, external_id, title, created_at, updated_at) VALUES ('cat-v3-1', 'tpdb', 'movie', ?, 'Restore Target', ?, ?)",
  ).run(MOVIE.id, now, now);
  v3.prepare(
    "INSERT INTO catalog_identities (id, provider, kind, external_id, title, created_at, updated_at) VALUES ('cat-v3-2', 'tpdb', 'movie', ?, 'Restore Duplicate', ?, ?)",
  ).run(MOVIE.id, now, now);
  v3.prepare(
    "INSERT INTO requests (id, account_id, provider, kind, external_id, decision, created_at, decided_at) VALUES ('req-v3-1', ?, 'tpdb', 'movie', ?, 'approved', ?, ?)",
  ).run(ownerUser().id, MOVIE.id, now, now);
  v3.prepare(
    "INSERT INTO acquisitions (id, instance_id, provider, kind, external_id, state, attempt_token, attempt_at, due_at, created_at, updated_at) VALUES ('acq-v3-1', 'instance-v3', 'tpdb', 'movie', ?, 'submitting', 'attempt-v3', ?, ?, ?, ?)",
  ).run(MOVIE.id, now, now, now, now);
  v3.close();
}

/** Logical dump: identity, version, schema objects, and every row of every
 * table — journal-mode and byte-level churn from failed open attempts ignored. */
function logicalState(file: string): {
  applicationId: number;
  userVersion: number;
  objects: string[];
  rows: Record<string, unknown[]>;
} {
  const d = new DatabaseSync(file);
  try {
    // Trusted shape: the module's own PRAGMA result rows.
    const appIdRow = d.prepare("PRAGMA application_id").get() as {
      application_id: number;
    };
    const verRow = d.prepare("PRAGMA user_version").get() as {
      user_version: number;
    };
    const masterRows = d
      .prepare("SELECT type || ':' || name AS o FROM sqlite_master ORDER BY o")
      .all() as { o: string }[];
    const tableRows = d
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as { name: string }[];
    const rows: Record<string, unknown[]> = {};
    for (const t of tableRows) {
      rows[t.name] = d
        .prepare(`SELECT * FROM "${t.name}" ORDER BY rowid`)
        .all();
    }
    return {
      applicationId: appIdRow.application_id,
      userVersion: verRow.user_version,
      objects: masterRows.map((r) => r.o),
      rows,
    };
  } finally {
    d.close();
  }
}

function rawConfigBlob(dir: string): Buffer {
  const d = new DatabaseSync(join(dir, "velvarr.sqlite"));
  try {
    const row = d.prepare("SELECT data FROM config WHERE id = 0").get() as {
      data: Buffer;
    };
    return row.data;
  } finally {
    d.close();
  }
}

test("a failed migration rolls back completely: version, schema, and every row survive; the error names the version without leaking paths or keys", () => {
  const dir = freshDir();
  storage.closeStorage();
  for (const suffix of ["", "-wal", "-shm"])
    rmSync(join(dir, `velvarr.sqlite${suffix}`), { force: true });

  fabricateV3(dir);
  const before = logicalState(join(dir, "velvarr.sqlite"));
  assert.equal(before.userVersion, 3);

  let failure: unknown;
  try {
    storage.isInitialized();
  } catch (e) {
    failure = e;
  }
  // Storage contract: open/migration failures surface as AppError with a code.
  assert.ok(
    failure instanceof AppError,
    "failure must surface as an explicit error",
  );
  assert.equal(failure.code, "migration_failed");
  assert.match(failure.message, /version 4/);
  assert.ok(!failure.message.includes(dir), "must not leak the data dir path");
  assert.ok(!failure.message.includes(KEY_A), "must not leak key material");

  // Nothing moved: same version, same schema objects, same rows — including
  // the duplicate rows. No catalog_identities_new may survive.
  const after = logicalState(join(dir, "velvarr.sqlite"));
  assert.equal(after.userVersion, 3, "user_version must be unchanged");
  assert.deepEqual(after.objects, before.objects, "no partial schema survives");
  assert.deepEqual(after.rows, before.rows, "every pre-existing row intact");
  assert.ok(after.objects.includes("table:catalog_identities"));
  assert.ok(!after.objects.includes("table:catalog_identities_new"));

  // Conflict resolved, the same database migrates and pre-existing rows are
  // readable with the same key.
  const repair = new DatabaseSync(join(dir, "velvarr.sqlite"));
  repair.prepare("DELETE FROM catalog_identities WHERE id = 'cat-v3-2'").run();
  repair.close();
  assert.equal(storage.isInitialized(), true);
  const raw = new DatabaseSync(join(dir, "velvarr.sqlite"));
  const versionRow = raw.prepare("PRAGMA user_version").get() as {
    user_version: number;
  };
  raw.close();
  assert.ok(
    versionRow.user_version > 3,
    "repaired database migrates forward, not pinned to a literal",
  );
  assert.deepEqual(storage.getConfig(), testConfig());
  const owner = storage.getAccount(ownerUser().id);
  assert.ok(owner);
  assert.equal(owner.isOwner, true);
  assert.equal(storage.getRequest("req-v3-1", owner)?.decision, "approved");
  const acq = storage.getAcquisitionByReference(MOVIE, "instance-v3");
  assert.equal(acq?.state, "submitting");
  assert.equal(acq?.attemptToken, "attempt-v3");
  const catalog = storage.getCatalogRecordByReference({
    provider: "tpdb",
    kind: "movie",
    id: MOVIE.id,
  });
  assert.equal(catalog?.title, "Restore Target");
});

test("migration 13 admits failed_permanent and preserves acquisition rows", () => {
  const dir = freshDir();
  storage.closeStorage();
  for (const suffix of ["", "-wal", "-shm"])
    rmSync(join(dir, `velvarr.sqlite${suffix}`), { force: true });

  fabricateV3(dir);
  // fabricateV3 seeds a duplicate identity on purpose (it powers the
  // rollback test above); resolve it so migrations run through to the end.
  const repair = new DatabaseSync(join(dir, "velvarr.sqlite"));
  repair.prepare("DELETE FROM catalog_identities WHERE id = 'cat-v3-2'").run();
  repair.close();
  assert.equal(storage.isInitialized(), true);

  const raw = new DatabaseSync(join(dir, "velvarr.sqlite"));
  try {
    const versionRow = raw.prepare("PRAGMA user_version").get() as {
      user_version: number;
    };
    assert.equal(versionRow.user_version, 23); // VELV-413: migration 22 adds the release-transfer columns; 23 is current.
    // The fabricated row survives the rebuild intact.
    const row = raw
      .prepare(
        "SELECT state, attempt_token FROM acquisitions WHERE id = 'acq-v3-1'",
      )
      .get() as { state: string; attempt_token: string };
    assert.equal(row.state, "submitting");
    assert.equal(row.attempt_token, "attempt-v3");
    // The rebuilt CHECK admits the terminal state (distinct external_id:
    // acq-v3-1 owns this instance's MOVIE identity).
    raw
      .prepare(
        "INSERT INTO acquisitions (id, instance_id, provider, kind, external_id, state, created_at, updated_at) VALUES ('acq-v3-perm', 'instance-v3', 'tpdb', 'movie', ?, 'failed_permanent', 1, 1)",
      )
      .run("33333333-3333-4333-8833-333333333333");
    // And still guards against nonsense.
    assert.throws(() =>
      raw
        .prepare(
          "INSERT INTO acquisitions (id, instance_id, provider, kind, external_id, state, created_at, updated_at) VALUES ('acq-v3-bad', 'instance-v3', 'tpdb', 'movie', ?, 'nonsense', 1, 1)",
        )
        .run("44444444-4444-4333-8833-444444444444"),
    );
  } finally {
    raw.close();
  }
});

test("backup restores into a fresh data directory with everything intact; a wrong key fails safely", () => {
  const dir = freshDir();
  storage.bootstrap(deliveryConfig(true), ownerUser(), "jf-owner-token");
  // getConfig includes the storage-owned whisparr instanceId; compare against
  // the stored form, not the input shape.
  const savedConfig = storage.getConfig();
  assert.ok(savedConfig);
  const owner = storage.getAccount(ownerUser().id) as Account;
  const [imported] = storage.importAccounts([otherUser()]);
  assert.ok(imported);
  const admitted = admit(imported.id);
  const catalog = storage.upsertCatalogRecord(movieDetail());
  const request = storage.createRequest(admitted.id, MOVIE);
  const decided = storage.decideRequest(owner, request.id, "approved");
  const due = storage.listDueAcquisitions(Date.now() + 60_000);
  assert.equal(due.length, 1);
  const work = due[0];
  assert.ok(work);
  const workId = work.id;
  const claimed = storage.claimAcquisition(workId);
  storage.recordAcquisitionObservation(
    workId,
    {
      state: "monitoring",
      item: { whisparrId: 42, path: "/data/xxx", title: "Pirates II" },
    },
    claimed.claimToken,
  );
  storage.releaseAcquisitionClaim(workId, claimed.claimToken);
  const grant = storage.createSession(admitted.id, "jf-restore-session");
  const before = storage.getAcquisitionByReference(MOVIE);
  assert.ok(before);

  // Snapshot while the database is in use: this handle and its live WAL stay open.
  const snapshot = join(dir, "snapshot.sqlite");
  runBackup(dir, snapshot);
  assert.ok(existsSync(snapshot));
  assert.ok(
    storage.getSession(grant.token),
    "live db keeps working after snapshot",
  );

  // Restore = copy the snapshot in as velvarr.sqlite of a NEW data directory.
  const restored = testTempDir("velvarr-restore-");
  copyFileSync(snapshot, join(restored, "velvarr.sqlite"));
  storage.closeStorage();
  process.env.VELVARR_DATA_DIR = restored;
  assert.equal(storage.isInitialized(), true);
  assert.deepEqual(storage.getConfig(), savedConfig);
  assert.deepEqual(storage.getAccount(ownerUser().id), owner);
  assert.deepEqual(storage.getAccount(admitted.id), admitted);
  assert.equal(storage.getSession(grant.token)?.account.id, admitted.id);
  assert.deepEqual(storage.getCatalogRecord(catalog.id), catalog);
  assert.deepEqual(storage.getRequest(request.id, owner), decided);
  assert.deepEqual(storage.getAcquisitionByReference(MOVIE), before);

  // A wrong key fails loudly and corrupts nothing on the restored copy.
  storage.closeStorage();
  const wrongKey = testTempDir("velvarr-wrongkey-");
  copyFileSync(snapshot, join(wrongKey, "velvarr.sqlite"));
  process.env.VELVARR_DATA_DIR = wrongKey;
  process.env.VELVARR_SECRET_KEY = KEY_B;
  assert.equal(storage.isInitialized(), true);
  const blobBefore = rawConfigBlob(wrongKey);
  assert.throws(
    () => storage.getConfig(),
    (e: { code: string }) => e.code === "secret_key_mismatch",
  );
  assert.deepEqual(rawConfigBlob(wrongKey), blobBefore);
  storage.closeStorage();

  // The right key still opens the untouched copy.
  process.env.VELVARR_SECRET_KEY = KEY_A;
  assert.deepEqual(storage.getConfig(), savedConfig);
  storage.closeStorage();
  rmSync(restored, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 50,
  });
  rmSync(wrongKey, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 50,
  });
});

test("restored in-flight submissions reconcile to uncertain, never unsent; identity and audit evidence survive", () => {
  const dir = freshDir();
  storage.bootstrap(deliveryConfig(true), ownerUser(), "jf-owner-token");
  const savedConfig = storage.getConfig();
  assert.ok(savedConfig);
  const owner = storage.getAccount(ownerUser().id) as Account;
  const request = storage.createRequest(owner.id, MOVIE);
  storage.decideRequest(owner, request.id, "approved");
  const due = storage.listDueAcquisitions(Date.now() + 60_000);
  assert.equal(due.length, 1);
  const work = due[0];
  assert.ok(work);
  const workId = work.id;
  const claimed = storage.claimAcquisition(workId);
  const attempt = storage.beginSubmission(workId, claimed.claimToken);
  const submitting = storage.getAcquisitionByReference(MOVIE);
  assert.equal(submitting?.state, "submitting");
  const beforeRequest = storage.getRequest(request.id, owner);

  // Crash-equivalent: snapshot mid-submission, restore elsewhere.
  const snapshot = join(dir, "snapshot.sqlite");
  runBackup(dir, snapshot);
  const restored = testTempDir("velvarr-reconcile-");
  copyFileSync(snapshot, join(restored, "velvarr.sqlite"));
  storage.closeStorage();
  process.env.VELVARR_DATA_DIR = restored;
  assert.equal(storage.isInitialized(), true);

  // Opening alone must not touch the work; recovery is an explicit step.
  const untouched = storage.getAcquisitionByReference(MOVIE);
  assert.equal(untouched?.state, "submitting");
  assert.equal(untouched?.attemptToken, attempt.attemptToken);

  storage.recoverAbandonedWork();
  const reconciled = storage.getAcquisitionByReference(MOVIE);
  assert.ok(reconciled);
  assert.equal(reconciled.state, "uncertain", "uncertain, not unsent");
  assert.equal(reconciled.submittedAt, null);
  assert.equal(reconciled.attemptAt, submitting?.attemptAt);
  assert.equal(
    reconciled.attemptToken,
    attempt.attemptToken,
    "attempt evidence survives recovery",
  );
  assert.equal(reconciled.claimToken, null);
  assert.match(reconciled.lastError ?? "", /unknown/i);
  assert.equal(reconciled.instanceId, submitting?.instanceId);
  assert.deepEqual(reconciled.media, MOVIE);
  assert.equal(reconciled.createdAt, submitting?.createdAt);
  assert.deepEqual(storage.getRequest(request.id, owner), beforeRequest);
  assert.deepEqual(storage.getConfig(), savedConfig);
  storage.closeStorage();
  rmSync(restored, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 50,
  });
});
// --- performer follows (per-account follow graph) ---

const FOLLOW_TPDB_A: CatalogReference = {
  provider: "tpdb",
  kind: "performer",
  id: "e1a7c3d9-4f2b-4c8e-a5d6-1b2c3d4e5f01",
};
const FOLLOW_TPDB_B: CatalogReference = {
  provider: "tpdb",
  kind: "performer",
  id: "e1a7c3d9-4f2b-4c8e-a5d6-1b2c3d4e5f02",
};
const FOLLOW_TPDB_C: CatalogReference = {
  provider: "tpdb",
  kind: "performer",
  id: "e1a7c3d9-4f2b-4c8e-a5d6-1b2c3d4e5f03",
};
const FOLLOW_STASH_A: CatalogReference = {
  provider: "stashdb",
  kind: "performer",
  id: "f2b8d4e0-5a3c-4d9f-b6e7-2c3d4e5f6a01",
};

test("a performer follow round-trips with its snapshot and a second unfollow reports follow_not_found", () => {
  freshDir();
  const grant = storage.bootstrap(testConfig(), ownerUser(), "jf-owner-token");
  const follow = storage.followPerformer(
    grant.account.id,
    FOLLOW_TPDB_A,
    "Fixture Performer",
    "https://cdn.theporndb.net/fixture-poster.jpg",
  );
  assert.deepEqual(follow.reference, {
    provider: "tpdb",
    kind: "performer",
    id: FOLLOW_TPDB_A.id,
  });
  assert.equal(follow.name, "Fixture Performer");
  assert.equal(follow.imageUrl, "https://cdn.theporndb.net/fixture-poster.jpg");
  assert.ok(follow.id);
  assert.ok(follow.createdAt > 0);

  assert.deepEqual(storage.listFollows(grant.account.id), [follow]);

  storage.unfollowPerformer(grant.account.id, "tpdb", FOLLOW_TPDB_A.id);
  assert.deepEqual(storage.listFollows(grant.account.id), []);
  assert.throws(
    () => storage.unfollowPerformer(grant.account.id, "tpdb", FOLLOW_TPDB_A.id),
    (e: { code: string }) => e.code === "follow_not_found",
  );
});

test("following the same performer twice is already_following while two accounts follow it independently", () => {
  freshDir();
  const grant = storage.bootstrap(testConfig(), ownerUser(), "jf-owner-token");
  const [imported] = storage.importAccounts([otherUser()]);
  assert.ok(imported);
  const other = admit(imported.id);
  const follow = storage.followPerformer(
    grant.account.id,
    FOLLOW_STASH_A,
    "Fixture Performer",
    null,
  );
  assert.throws(
    () =>
      storage.followPerformer(
        grant.account.id,
        FOLLOW_STASH_A,
        "Fixture Performer",
        null,
      ),
    (e: { code: string }) => e.code === "already_following",
  );
  // The unique index is per account: another account follows the same
  // performer side by side.
  const theirs = storage.followPerformer(
    other.id,
    FOLLOW_STASH_A,
    "Fixture Performer",
    null,
  );
  assert.notEqual(follow.id, theirs.id);
  assert.deepEqual(storage.listFollows(other.id), [theirs]);
});

test("follows are private: another account neither lists nor deletes them", () => {
  freshDir();
  const grant = storage.bootstrap(testConfig(), ownerUser(), "jf-owner-token");
  const [imported] = storage.importAccounts([otherUser()]);
  assert.ok(imported);
  const other = admit(imported.id);
  const follow = storage.followPerformer(
    grant.account.id,
    FOLLOW_TPDB_A,
    "Fixture Performer",
    null,
  );

  assert.deepEqual(storage.listFollows(other.id), []);
  // A cross-account delete is the same 404 as a missing row — and the row
  // survives it.
  assert.throws(
    () => storage.unfollowPerformer(other.id, "tpdb", FOLLOW_TPDB_A.id),
    (e: { code: string }) => e.code === "follow_not_found",
  );
  assert.deepEqual(storage.listFollows(grant.account.id), [follow]);
});

test("follow validation refuses non-performer references, unknown providers, non-UUID ids, blank names, and un-admitted accounts", () => {
  freshDir();
  const grant = storage.bootstrap(testConfig(), ownerUser(), "jf-owner-token");
  const [imported] = storage.importAccounts([otherUser()]);
  assert.ok(imported);
  const refusesReference = (reference: CatalogReference) =>
    assert.throws(
      () =>
        storage.followPerformer(
          grant.account.id,
          reference,
          "Fixture Performer",
          null,
        ),
      (e: { code: string }) => e.code === "invalid_reference",
    );
  // Not a performer kind.
  refusesReference({ provider: "tpdb", kind: "movie", id: MOVIE.id });
  // Unknown provider.
  refusesReference({
    provider: "junk",
    kind: "performer",
    id: FOLLOW_TPDB_A.id,
  } as unknown as CatalogReference);
  // Non-UUID id.
  refusesReference({ provider: "tpdb", kind: "performer", id: "not-a-uuid" });

  // Blank (whitespace-only) name.
  assert.throws(
    () => storage.followPerformer(grant.account.id, FOLLOW_TPDB_A, "   ", null),
    (e: { code: string }) => e.code === "invalid_field",
  );
  // The imported account is still disabled: import admits nothing.
  assert.throws(
    () =>
      storage.followPerformer(
        imported.id,
        FOLLOW_TPDB_A,
        "Fixture Performer",
        null,
      ),
    (e: { code: string }) => e.code === "account_not_admitted",
  );
  // No refused call wrote anything.
  assert.deepEqual(storage.listFollows(grant.account.id), []);
});

test("follow image urls are bounded: 2048 characters store, longer ones are refused", () => {
  freshDir();
  const grant = storage.bootstrap(testConfig(), ownerUser(), "jf-owner-token");
  const prefix = "https://cdn.theporndb.net/";
  const atLimit = `${prefix}${"a".repeat(storage.FOLLOW_IMAGE_URL_MAX - prefix.length)}`;
  assert.equal(atLimit.length, storage.FOLLOW_IMAGE_URL_MAX);
  const follow = storage.followPerformer(
    grant.account.id,
    FOLLOW_TPDB_A,
    "Fixture Performer",
    atLimit,
  );
  assert.equal(follow.imageUrl, atLimit);
  // One character over the pin is refused, whatever the artwork shape.
  assert.throws(
    () =>
      storage.followPerformer(
        grant.account.id,
        FOLLOW_TPDB_B,
        "Fixture Performer",
        `${atLimit}a`,
      ),
    (e: { code: string }) => e.code === "invalid_field",
  );
  // The refusal stored nothing.
  assert.deepEqual(storage.listFollows(grant.account.id), [follow]);
});

test("an account holds at most FOLLOW_CAP_PER_ACCOUNT follow rows, and unfollowing frees the cap", () => {
  freshDir();
  const grant = storage.bootstrap(testConfig(), ownerUser(), "jf-owner-token");
  const ref = (i: number): CatalogReference => ({
    provider: "tpdb",
    kind: "performer",
    id: `e1a7c3d9-4f2b-4c8e-a5d6-${String(i).padStart(12, "0")}`,
  });
  for (let i = 0; i < storage.FOLLOW_CAP_PER_ACCOUNT; i++) {
    storage.followPerformer(
      grant.account.id,
      ref(i),
      "Fixture Performer",
      null,
    );
  }
  assert.equal(
    storage.listFollows(grant.account.id).length,
    storage.FOLLOW_CAP_PER_ACCOUNT,
  );
  assert.throws(
    () =>
      storage.followPerformer(
        grant.account.id,
        ref(storage.FOLLOW_CAP_PER_ACCOUNT),
        "Fixture Performer",
        null,
      ),
    (e: { status: number; code: string }) =>
      e.status === 409 && e.code === "follow_cap_reached",
  );
  // The cap is live: freeing one row admits exactly one more.
  storage.unfollowPerformer(grant.account.id, "tpdb", ref(0).id);
  storage.followPerformer(
    grant.account.id,
    ref(storage.FOLLOW_CAP_PER_ACCOUNT),
    "Fixture Performer",
    null,
  );
  assert.equal(
    storage.listFollows(grant.account.id).length,
    storage.FOLLOW_CAP_PER_ACCOUNT,
  );
  // A pair press at cap - 1 refuses whole: the counterpart row would pass
  // the cap, so the transaction rolls the asked-for row back too — never a
  // half-recorded pair.
  storage.unfollowPerformer(grant.account.id, "tpdb", ref(1).id);
  assert.throws(
    () =>
      storage.followPerformerPair(
        grant.account.id,
        ref(0),
        "Fixture Performer",
        null,
        { reference: ref(1), name: "Fixture Performer", imageUrl: null },
      ),
    (e: { code: string }) => e.code === "follow_cap_reached",
  );
  assert.equal(
    storage.listFollows(grant.account.id).length,
    storage.FOLLOW_CAP_PER_ACCOUNT - 1,
  );
  // The freed row admits a plain follow again.
  storage.followPerformer(grant.account.id, ref(1), "Fixture Performer", null);
  assert.equal(
    storage.listFollows(grant.account.id).length,
    storage.FOLLOW_CAP_PER_ACCOUNT,
  );
});

test("an already-followed counterpart adds no row, so the duplicate check wins over the cap", () => {
  freshDir();
  const grant = storage.bootstrap(testConfig(), ownerUser(), "jf-owner-token");
  const ref = (i: number): CatalogReference => ({
    provider: "tpdb",
    kind: "performer",
    id: `e1a7c3d9-4f2b-4c8e-a5d6-${String(i).padStart(12, "0")}`,
  });
  // Filler rows to cap - 1, with the stash side followed standalone: the
  // counterpart row the boundary press names already exists.
  for (let i = 0; i < storage.FOLLOW_CAP_PER_ACCOUNT - 2; i++) {
    storage.followPerformer(
      grant.account.id,
      ref(i),
      "Fixture Performer",
      null,
    );
  }
  storage.followPerformer(
    grant.account.id,
    FOLLOW_STASH_A,
    "Fixture Performer",
    null,
  );
  assert.equal(
    storage.listFollows(grant.account.id).length,
    storage.FOLLOW_CAP_PER_ACCOUNT - 1,
  );
  // The press takes the account to the cap exactly: the TPDB row is new
  // (cap - 1 -> cap), and the already-followed counterpart adds no row,
  // so the press must land, never roll back.
  const follow = storage.followPerformerPair(
    grant.account.id,
    FOLLOW_TPDB_A,
    "Fixture Performer",
    null,
    { reference: FOLLOW_STASH_A, name: "Fixture Performer", imageUrl: null },
  );
  assert.deepEqual(follow.linked, {
    provider: "stashdb",
    kind: "performer",
    id: FOLLOW_STASH_A.id,
  });
  // Both rows exist: the pair answers as one listed entry (folded), so the
  // row count reads off the provider-scoped lists — cap - 1 tpdb rows plus
  // the stash row, exactly the row cap. A rolled-back press would leave
  // cap - 2 tpdb rows.
  assert.equal(
    storage.listFollowsByProvider(
      grant.account.id,
      "tpdb",
      storage.FOLLOW_CAP_PER_ACCOUNT,
    ).length,
    storage.FOLLOW_CAP_PER_ACCOUNT - 1,
  );
  assert.equal(
    storage.listFollowsByProvider(
      grant.account.id,
      "stashdb",
      storage.FOLLOW_CAP_PER_ACCOUNT,
    ).length,
    1,
  );
  // The same precedence on a full account: a re-follow answers
  // already_following, never follow_cap_reached.
  assert.throws(
    () =>
      storage.followPerformer(
        grant.account.id,
        FOLLOW_STASH_A,
        "Fixture Performer",
        null,
      ),
    (e: { code: string }) => e.code === "already_following",
  );
  // A genuinely new row on a full account is still the cap's refusal.
  assert.throws(
    () =>
      storage.followPerformer(
        grant.account.id,
        FOLLOW_TPDB_B,
        "Fixture Performer",
        null,
      ),
    (e: { code: string }) => e.code === "follow_cap_reached",
  );
});

test("a counterpart already named by another follow refuses the pair as already_linked", async () => {
  freshDir();
  const grant = storage.bootstrap(testConfig(), ownerUser(), "jf-owner-token");
  // The published pair C→stashA, exactly as one Follow press stores it: the
  // asked-for row names its counterpart, the counterpart row stands plain.
  storage.followPerformerPair(
    grant.account.id,
    FOLLOW_TPDB_C,
    "Fixture Performer",
    null,
    { reference: FOLLOW_STASH_A, name: "Fixture Performer", imageUrl: null },
  );
  // The stamp is read inside storage from the real clock — no seam for fake
  // timers — so a genuine spacing is the only way to order the inserts: the
  // refused press's own fresh row must be strictly newer than C's naming
  // row, and the guard must not lean on same-millisecond tie order.
  const spaced = Promise.withResolvers<void>();
  setTimeout(spaced.resolve, 20);
  await spaced.promise;
  // A second press whose published counterpart is the same stashA must
  // refuse: one performer is one identity, so no second row may name her.
  assert.throws(
    () =>
      storage.followPerformerPair(
        grant.account.id,
        FOLLOW_TPDB_A,
        "Fixture Performer",
        null,
        {
          reference: FOLLOW_STASH_A,
          name: "Fixture Performer",
          imageUrl: null,
        },
      ),
    (e: { code: string }) => e.code === "already_linked",
  );
  // The refusal rolls the whole press back: no A row, and exactly one row
  // (C's) still names stashA.
  const tpdb = storage.listFollowsByProvider(grant.account.id, "tpdb", 10);
  assert.deepEqual(
    tpdb.map((f) => f.reference.id),
    [FOLLOW_TPDB_C.id],
  );
  assert.deepEqual(
    tpdb
      .filter((f) => f.linked?.id === FOLLOW_STASH_A.id)
      .map((f) => f.reference.id),
    [FOLLOW_TPDB_C.id],
  );
});

test("a counterpart that itself names another follow refuses the pair as already_linked", async () => {
  freshDir();
  const grant = storage.bootstrap(testConfig(), ownerUser(), "jf-owner-token");
  // B already names C through a user merge, so B is taken: a Follow press
  // whose published counterpart is B must refuse instead of chaining
  // A→B→C.
  storage.followPerformer(
    grant.account.id,
    FOLLOW_TPDB_B,
    "Fixture Performer",
    null,
  );
  storage.followPerformer(
    grant.account.id,
    FOLLOW_TPDB_C,
    "Fixture Performer",
    null,
  );
  storage.mergePerformerFollows(
    grant.account.id,
    FOLLOW_TPDB_B,
    FOLLOW_TPDB_C,
    undefined,
  );
  assert.deepEqual(
    storage
      .listFollowsByProvider(grant.account.id, "tpdb", 10)
      .find((f) => f.reference.id === FOLLOW_TPDB_B.id)?.linked,
    { provider: "tpdb", kind: "performer", id: FOLLOW_TPDB_C.id },
  );
  // The stamp is read inside storage from the real clock — no seam for fake
  // timers — so a genuine spacing is the only way to order the inserts; the
  // refused press never leans on same-millisecond tie order.
  const spaced = Promise.withResolvers<void>();
  setTimeout(spaced.resolve, 20);
  await spaced.promise;
  assert.throws(
    () =>
      storage.followPerformerPair(
        grant.account.id,
        FOLLOW_TPDB_A,
        "Fixture Performer",
        null,
        { reference: FOLLOW_TPDB_B, name: "Fixture Performer", imageUrl: null },
      ),
    (e: { code: string }) => e.code === "already_linked",
  );
  // The refusal changes nothing: no A row, and B still names C.
  assert.equal(
    storage
      .listFollowsByProvider(grant.account.id, "tpdb", 10)
      .some((f) => f.reference.id === FOLLOW_TPDB_A.id),
    false,
  );
  assert.deepEqual(
    storage
      .listFollowsByProvider(grant.account.id, "tpdb", 10)
      .find((f) => f.reference.id === FOLLOW_TPDB_B.id)?.linked,
    { provider: "tpdb", kind: "performer", id: FOLLOW_TPDB_C.id },
  );
  // The row's own already-followed answer keeps precedence: a re-press on
  // the followed A answers already_following, never already_linked.
  storage.followPerformer(
    grant.account.id,
    FOLLOW_TPDB_A,
    "Fixture Performer",
    null,
  );
  assert.throws(
    () =>
      storage.followPerformerPair(
        grant.account.id,
        FOLLOW_TPDB_A,
        "Fixture Performer",
        null,
        { reference: FOLLOW_TPDB_B, name: "Fixture Performer", imageUrl: null },
      ),
    (e: { code: string }) => e.code === "already_following",
  );
});

test("listFollowsByProvider is provider-scoped, newest-first, and honours its limit", async () => {
  freshDir();
  const grant = storage.bootstrap(testConfig(), ownerUser(), "jf-owner-token");
  // Separate the rows in time so newest-first is deterministic (the list
  // breaks created_at ties by id, which is random). The stamp is read inside
  // storage from the real clock — no seam for fake timers — so a genuine
  // few-ms spacing is the only way to order the inserts.
  const followLater = async (reference: CatalogReference) => {
    const follow = storage.followPerformer(
      grant.account.id,
      reference,
      reference.id,
      null,
    );
    const spaced = Promise.withResolvers<void>();
    setTimeout(spaced.resolve, 5);
    await spaced.promise;
    return follow;
  };
  await followLater(FOLLOW_TPDB_A);
  await followLater(FOLLOW_STASH_A);
  const second = await followLater(FOLLOW_TPDB_B);
  const third = await followLater(FOLLOW_TPDB_C);

  const tpdb = storage.listFollowsByProvider(grant.account.id, "tpdb", 10);
  assert.deepEqual(
    tpdb.map((f) => f.reference.id),
    [FOLLOW_TPDB_C.id, FOLLOW_TPDB_B.id, FOLLOW_TPDB_A.id],
  );
  assert.ok(tpdb.every((f) => f.reference.provider === "tpdb"));
  assert.deepEqual(
    storage.listFollowsByProvider(grant.account.id, "tpdb", 2).map((f) => f.id),
    [third.id, second.id],
  );
  assert.deepEqual(
    storage
      .listFollowsByProvider(grant.account.id, "stashdb", 10)
      .map((f) => f.reference.id),
    [FOLLOW_STASH_A.id],
  );
  // The unscoped list is newest-first across providers too.
  assert.deepEqual(
    storage.listFollows(grant.account.id).map((f) => f.reference.id),
    [FOLLOW_TPDB_C.id, FOLLOW_TPDB_B.id, FOLLOW_STASH_A.id, FOLLOW_TPDB_A.id],
  );
});

test("a linked pair is one entry in the list, both rows for the shelves, and one unfollow from either side", () => {
  freshDir();
  const grant = storage.bootstrap(testConfig(), ownerUser(), "jf-owner-token");
  // What the route does for one Follow press: the asked-for performer names
  // her published counterpart, and the counterpart is stored plainly.
  const primary = storage.followPerformerPair(
    grant.account.id,
    FOLLOW_TPDB_A,
    "Fixture Performer",
    null,
    { reference: FOLLOW_STASH_A, name: "Fixture Performer", imageUrl: null },
  );

  // One person, one tile: the row the user actually followed survives.
  assert.deepEqual(storage.listFollows(grant.account.id), [primary]);
  // Both rows still exist, or the per-provider follow shelves would only
  // ever read one metadata source.
  assert.deepEqual(
    storage
      .listFollowsByProvider(grant.account.id, "stashdb", 10)
      .map((f) => f.reference.id),
    [FOLLOW_STASH_A.id],
  );

  // Unfollowing the counterpart's side drops the pair, not half of it.
  storage.unfollowPerformer(grant.account.id, "stashdb", FOLLOW_STASH_A.id);
  assert.deepEqual(storage.listFollows(grant.account.id), []);
});

test("a linked pair's tile shows the TPDB photo whichever side was followed", () => {
  freshDir();
  const grant = storage.bootstrap(testConfig(), ownerUser(), "jf-owner-token");
  // She was followed from StashDB; the counterpart row is TPDB's.
  const followed = storage.followPerformerPair(
    grant.account.id,
    FOLLOW_STASH_A,
    "Fixture Performer",
    "https://stashdb.example/cosplay.jpg",
    {
      reference: FOLLOW_TPDB_A,
      name: "Fixture Performer",
      imageUrl: "https://tpdb.example/portrait.jpg",
    },
  );
  const [tile] = storage.listFollows(grant.account.id);
  assert.deepEqual(tile?.reference, followed.reference);
  assert.equal(tile?.imageUrl, "https://tpdb.example/portrait.jpg");
});

// --- content preferences (personal hidden tags) ---

const TAG_TPDB = "c3d4e5f6-a7b8-4c9d-8e1f-3a4b5c6d7e01";
const TAG_STASH = "d4e5f6a7-b8c9-4d0e-9f2a-4b5c6d7e8f02";
const DEFAULT_ORDER = DISCOVER_SHELVES.map((s) => s.id);
const invalidPrefs = (e: { code: string }) => e.code === "invalid_preferences";

function prefSetup(): { owner: string; other: string } {
  freshDir();
  const grant = storage.bootstrap(testConfig(), ownerUser(), "jf-owner-token");
  const imported = storage.importAccounts([otherUser()]);
  return { owner: grant.account.id, other: imported[0]!.id };
}

test("content preferences persist per account, survive reopen, and never leak between accounts", () => {
  const { owner, other } = prefSetup();
  assert.deepEqual(
    storage.getContentPreferences(owner),
    { hiddenTags: [], discoverOrder: DEFAULT_ORDER },
    "fresh accounts start empty",
  );
  assert.deepEqual(storage.getContentPreferences(other), {
    hiddenTags: [],
    discoverOrder: DEFAULT_ORDER,
  });

  const saved = storage.saveContentPreferences(owner, {
    hiddenTags: [
      { name: "Rómance", tpdb: TAG_TPDB },
      { name: "ro-mance", stashdb: TAG_STASH },
    ],
  });
  // The same label from both providers consolidates into one selection.
  assert.deepEqual(saved, {
    hiddenTags: [{ name: "Rómance", tpdb: TAG_TPDB, stashdb: TAG_STASH }],
    discoverOrder: DEFAULT_ORDER,
  });
  assert.deepEqual(storage.getContentPreferences(owner), saved);
  assert.deepEqual(
    storage.getContentPreferences(other),
    { hiddenTags: [], discoverOrder: DEFAULT_ORDER },
    "another account is unaffected",
  );

  storage.closeStorage();
  assert.deepEqual(
    storage.getContentPreferences(owner),
    saved,
    "preferences survive close/reopen",
  );
  assert.deepEqual(storage.getContentPreferences(other), {
    hiddenTags: [],
    discoverOrder: DEFAULT_ORDER,
  });
});

test("malformed preferences are rejected atomically; unknown accounts are 404", () => {
  const { owner, other } = prefSetup();
  const good = {
    hiddenTags: [{ name: "Romance", tpdb: TAG_TPDB, stashdb: TAG_STASH }],
  };
  storage.saveContentPreferences(owner, good);

  const badInputs: [string, unknown][] = [
    ["not an object", "nope"],
    ["null", null],
    ["array envelope", [{ name: "Romance", tpdb: TAG_TPDB }]],
    ["unknown envelope key", { hiddenTags: [], extra: 1 }],
    ["empty patch", {}],
    ["hiddenTags not an array", { hiddenTags: "Romance" }],
    ["selection not an object", { hiddenTags: ["Romance"] }],
    ["empty name", { hiddenTags: [{ name: "", tpdb: TAG_TPDB }] }],
    ["blank name", { hiddenTags: [{ name: "   ", tpdb: TAG_TPDB }] }],
    [
      "name over 120 characters",
      { hiddenTags: [{ name: "x".repeat(121), tpdb: TAG_TPDB }] },
    ],
    [
      "unknown selection key",
      { hiddenTags: [{ name: "Romance", tpdb: TAG_TPDB, kind: "movie" }] },
    ],
    [
      "malformed provider uuid",
      { hiddenTags: [{ name: "Romance", tpdb: "not-a-uuid" }] },
    ],
    ["no name", { hiddenTags: [{ stashdb: TAG_STASH }] }],
    [
      "26 unique tags",
      {
        hiddenTags: Array.from({ length: 26 }, (_, i) => ({
          name: `Tag ${i}`,
          tpdb: TAG_TPDB,
        })),
      },
    ],
    ["unmatchable free-text label", { hiddenTags: [{ name: "日本" }] }],
  ];
  for (const [label, input] of badInputs) {
    assert.throws(
      () => storage.saveContentPreferences(owner, input),
      invalidPrefs,
      label,
    );
  }
  // Every rejection above changed nothing.
  assert.deepEqual(storage.getContentPreferences(owner), {
    hiddenTags: good.hiddenTags,
    discoverOrder: DEFAULT_ORDER,
  });

  // A label-only hidden tag is legitimate: exclusions run the local family
  // matcher, so no provider id is required.
  const labelOnly = storage.saveContentPreferences(owner, {
    hiddenTags: [{ name: "Romance" }],
  }).hiddenTags;
  assert.equal(labelOnly.length, 1);
  assert.equal(labelOnly[0]!.name, "Romance");
  assert.equal(labelOnly[0]!.tpdb, undefined);
  assert.equal(labelOnly[0]!.stashdb, undefined);

  // 25 consolidated selections pass; the label rule keeps the dupes out.
  const capped: CatalogTagSelection[] = Array.from({ length: 25 }, (_, i) => ({
    name: `Tag ${i}`,
    tpdb: TAG_TPDB,
  }));
  capped.push({ name: "TAG 0", stashdb: TAG_STASH });
  assert.equal(
    storage.saveContentPreferences(other, { hiddenTags: capped }).hiddenTags
      .length,
    25,
  );
  assert.deepEqual(storage.getContentPreferences(other).hiddenTags[0], {
    name: "Tag 0",
    tpdb: TAG_TPDB,
    stashdb: TAG_STASH,
  });

  assert.throws(
    () => storage.saveContentPreferences("no-such-account", good),
    (e: AppError) => e.code === "account_not_found" && e.status === 404,
  );
  assert.throws(
    () => storage.getContentPreferences("no-such-account"),
    (e: AppError) => e.code === "account_not_found" && e.status === 404,
  );
});

test("stored hidden tags that can never match are pruned on read and saved back pruned", () => {
  const { owner } = prefSetup();
  storage.saveContentPreferences(owner, {
    hiddenTags: [{ name: "Romance", tpdb: TAG_TPDB }],
  });
  // Seed what a save before the unmatchable-label rule could persist:
  // label-only terms whose folded label is empty (nothing survives
  // NFKD + [a-z0-9]). They match nothing in any mode — dead rows, never a
  // wildcard — so reads prune them instead of letting them block every
  // later preferences save with a 400.
  const raw = new DatabaseSync(join(currentDir, "velvarr.sqlite"));
  raw
    .prepare("UPDATE accounts SET hidden_tags = ? WHERE id = ?")
    .run(
      JSON.stringify([
        { name: "Romance", tpdb: TAG_TPDB },
        { name: "日本" },
        { name: "++" },
      ]),
      owner,
    );
  raw.close();

  // Reads prune the dead rows; the live selection survives untouched.
  assert.deepEqual(storage.getContentPreferences(owner), {
    hiddenTags: [{ name: "Romance", tpdb: TAG_TPDB }],
    discoverOrder: DEFAULT_ORDER,
  });

  // An order-only save succeeds (the omitted-field fallback re-persists
  // the pruned list) and cleans the stored column in passing.
  storage.saveContentPreferences(owner, {
    discoverOrder: ["genres", "new-releases"],
  });
  const after = new DatabaseSync(join(currentDir, "velvarr.sqlite"));
  // Raw column read: the seeding above is the only writer of this shape.
  const row = after
    .prepare("SELECT hidden_tags FROM accounts WHERE id = ?")
    .get(owner) as { hidden_tags: string };
  const stored = JSON.parse(row.hidden_tags) as CatalogTagSelection[];
  after.close();
  assert.deepEqual(stored, [{ name: "Romance", tpdb: TAG_TPDB }]);
});

test("discover order persists per account, isolates accounts, and partial saves preserve the other field", () => {
  const { owner, other } = prefSetup();

  // Order-only save: hidden tags untouched; a saved subset completes to the
  // full effective order, each shelf exactly once, omitted shelves appended
  // in default position.
  storage.saveContentPreferences(owner, {
    hiddenTags: [{ name: "Romance", tpdb: TAG_TPDB }],
  });
  const reordered = storage.saveContentPreferences(owner, {
    discoverOrder: ["genres", "new-releases"],
  });
  assert.deepEqual(
    reordered.hiddenTags,
    [{ name: "Romance", tpdb: TAG_TPDB }],
    "order-only save preserves hidden tags",
  );
  assert.deepEqual(reordered.discoverOrder, [
    "genres",
    "new-releases",
    "trending",
    "jellyfin-recent",
    "velvarr-requests",
    "studios",
    "followed-titles",
    "pornolab",
  ]);

  // Hidden-tag-only save: the saved order is untouched.
  const retagged = storage.saveContentPreferences(owner, { hiddenTags: [] });
  assert.deepEqual(retagged.hiddenTags, []);
  assert.deepEqual(
    retagged.discoverOrder,
    reordered.discoverOrder,
    "tag-only save preserves the saved order",
  );

  // Durable across reopen, and never shared with another account.
  storage.closeStorage();
  const reopened = storage.getContentPreferences(owner);
  assert.deepEqual(
    reopened.discoverOrder,
    reordered.discoverOrder,
    "order survives close/reopen",
  );
  assert.deepEqual(reopened.hiddenTags, []);
  assert.deepEqual(storage.getContentPreferences(other), {
    hiddenTags: [],
    discoverOrder: DEFAULT_ORDER,
  });

  // A full order round-trips exactly: every shelf, once, in the given order.
  const reversed = [...DEFAULT_ORDER].reverse();
  assert.deepEqual(
    storage.saveContentPreferences(other, { discoverOrder: reversed })
      .discoverOrder,
    reversed,
  );

  // Reset: an empty array restores the default order and nothing else.
  const tags = [{ name: "Sci-fi", stashdb: TAG_STASH }];
  storage.saveContentPreferences(owner, { hiddenTags: tags });
  const reset = storage.saveContentPreferences(owner, { discoverOrder: [] });
  assert.deepEqual(
    reset.discoverOrder,
    DEFAULT_ORDER,
    "[] restores the default order",
  );
  assert.deepEqual(
    reset.hiddenTags,
    tags,
    "resetting the order never touches hidden tags",
  );
});

test("discover order rejects duplicates, unknown ids, and non-strings without touching either field", () => {
  const { owner } = prefSetup();
  const savedTags = [{ name: "Romance", tpdb: TAG_TPDB }];
  storage.saveContentPreferences(owner, {
    hiddenTags: savedTags,
    discoverOrder: ["studios"],
  });
  const storedOrder = [
    "studios",
    ...DEFAULT_ORDER.filter((id) => id !== "studios"),
  ];

  const badOrders: [string, unknown][] = [
    ["not an array", "studios"],
    ["unknown shelf", ["no-such-shelf"]],
    ["valid id plus unknown", ["studios", "nope"]],
    ["duplicate shelf", ["studios", "studios"]],
    ["non-string entry", [42]],
    ["inherited property name", ["constructor"]],
  ];
  for (const [label, order] of badOrders) {
    assert.throws(
      () => storage.saveContentPreferences(owner, { discoverOrder: order }),
      invalidPrefs,
      label,
    );
  }

  // A combined update where only one field is invalid changes neither field.
  assert.throws(
    () =>
      storage.saveContentPreferences(owner, {
        hiddenTags: [{ name: "Broken", tpdb: "not-a-uuid" }],
        discoverOrder: ["genres"],
      }),
    invalidPrefs,
    "invalid tags poison the combined update",
  );
  assert.throws(
    () =>
      storage.saveContentPreferences(owner, {
        hiddenTags: [{ name: "Sci-fi", stashdb: TAG_STASH }],
        discoverOrder: ["genres", "genres"],
      }),
    invalidPrefs,
    "invalid order poisons the combined update",
  );
  assert.throws(
    () => storage.saveContentPreferences(owner, { discoverOrder: [], x: 1 }),
    invalidPrefs,
    "unknown envelope key",
  );

  // Every rejection above left both fields exactly as last saved.
  assert.deepEqual(storage.getContentPreferences(owner), {
    hiddenTags: savedTags,
    discoverOrder: storedOrder,
  });
});

test("schema 9 preferences survive the schema 10 upgrade: hidden tags kept, order starts at the default", () => {
  const { owner, other } = prefSetup();
  const dir = currentDir;

  // Rewind a real database to the exact schema-9 shape: rebuild accounts
  // without migration 10's column (SQLite cannot drop a CHECK-constrained
  // column in place) and pin user_version to 9. Everything else — config,
  // sessions, other tables — stays as the storage migrations built it, so
  // the upgrade below runs over a genuine database with saved preferences.
  const savedTags = [{ name: "Romance", tpdb: TAG_TPDB }];
  storage.saveContentPreferences(owner, { hiddenTags: savedTags });
  const raw = new DatabaseSync(join(dir, "velvarr.sqlite"));
  raw.exec(`
    CREATE TABLE accounts_schema9 (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('admin', 'moderator', 'requester')),
      enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
      library_ids TEXT NOT NULL CHECK (json_valid(library_ids)),
      is_owner INTEGER NOT NULL CHECK (is_owner IN (0, 1)),
      created_at INTEGER NOT NULL,
      auto_approve INTEGER NOT NULL DEFAULT 0 CHECK (auto_approve IN (0, 1)),
      can_remove INTEGER NOT NULL DEFAULT 0 CHECK (can_remove IN (0, 1)),
      hidden_tags TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(hidden_tags))
    );
    INSERT INTO accounts_schema9
      SELECT id, name, role, enabled, library_ids, is_owner, created_at,
             auto_approve, can_remove, hidden_tags
      FROM accounts;
    DROP TABLE accounts;
    ALTER TABLE accounts_schema9 RENAME TO accounts;
    CREATE UNIQUE INDEX accounts_single_owner ON accounts (is_owner)
      WHERE is_owner = 1;
    DROP TABLE IF EXISTS discover_cache;
    ${DROP_MIGRATION_14}
    ${DROP_MIGRATION_18}
    ${DROP_MIGRATION_21}
    -- The rebuilt accounts table has no merge_duplicates column to drop;
    -- only migration 17's table and index exist here.
    DROP INDEX IF EXISTS movie_merges_primary;
    DROP TABLE IF EXISTS movie_merges;
    PRAGMA user_version = 9;
  `);
  raw.close();
  storage.closeStorage();

  // Reopening runs migration 10 in place.
  const prefs = storage.getContentPreferences(owner);
  assert.deepEqual(
    prefs.hiddenTags,
    savedTags,
    "saved schema-9 hidden tags survive the upgrade",
  );
  assert.deepEqual(
    prefs.discoverOrder,
    DEFAULT_ORDER,
    "no saved order migrates to the default order",
  );
  assert.deepEqual(
    storage.getContentPreferences(other),
    { hiddenTags: [], discoverOrder: DEFAULT_ORDER },
    "accounts that never saved preferences keep every default",
  );

  // The migrated rows accept a normal patch afterwards.
  const saved = storage.saveContentPreferences(owner, {
    discoverOrder: ["trending"],
  });
  assert.deepEqual(
    saved.hiddenTags,
    savedTags,
    "order-only save preserves migrated hidden tags",
  );
  assert.equal(saved.discoverOrder[0], "trending");
  assert.equal(saved.discoverOrder.length, DEFAULT_ORDER.length);

  const version = (
    new DatabaseSync(join(dir, "velvarr.sqlite"))
      .prepare("PRAGMA user_version")
      .get() as { user_version: number }
  ).user_version;
  assert.ok(version >= 10, "schema 9 database must be migrated forward");
});

// --- request pages, counts, and the pending cap ---

type SeedRequest = {
  id: string;
  account: string;
  created: number;
  kind?: MediaKind;
  decision?: "pending" | "approved" | "declined" | "cancelled";
  decided?: number | null;
  externalId?: string;
};

/** Writes request rows straight into the live database file, one transaction. */
function seedRequests(rows: readonly SeedRequest[]): void {
  const raw = new DatabaseSync(join(currentDir, "velvarr.sqlite"));
  try {
    raw.exec("BEGIN");
    const insert = raw.prepare(
      "INSERT INTO requests (id, account_id, provider, kind, external_id, decision, created_at, decided_at) VALUES (?, ?, 'tpdb', ?, ?, ?, ?, ?)",
    );
    for (const r of rows) {
      insert.run(
        r.id,
        r.account,
        r.kind ?? "movie",
        r.externalId ?? randomUUID(),
        r.decision ?? "pending",
        r.created,
        r.decided ?? null,
      );
    }
    raw.exec("COMMIT");
  } finally {
    raw.close();
  }
}

/** Ids newest first by `key`, ties by id descending (SQLite BINARY order). */
function newestFirst(
  rows: readonly SeedRequest[],
  key: (r: SeedRequest) => number,
): string[] {
  return [...rows]
    .sort((a, b) => key(b) - key(a) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
    .map((r) => r.id);
}

/** Follows nextCursor to the end; every page but the last is full. */
function walkPages(
  viewer: Account,
  q: Omit<RequestPageQuery, "cursor" | "limit">,
  limit: number,
): string[] {
  const ids: string[] = [];
  let cursor: string | null = null;
  for (let pages = 0; pages < 1000; pages++) {
    const page = storage.listRequestPage(viewer, { ...q, cursor, limit });
    assert.ok(page.requests.length <= limit, "a page never exceeds its limit");
    ids.push(...page.requests.map((r) => r.id));
    if (page.nextCursor === null) return ids;
    assert.equal(page.requests.length, limit, "only the last page is short");
    cursor = page.nextCursor;
  }
  assert.fail("paging did not terminate");
}

const RECENT = { type: "all", status: "all", sort: "recent" } as const;

function pagingSetup(): { owner: Account; other: Account } {
  freshDir();
  storage.bootstrap(deliveryConfig(false), ownerUser(), "jf-owner-token");
  const [imported] = storage.importAccounts([otherUser()]);
  assert.ok(imported);
  return {
    owner: storage.getAccount(ownerUser().id) as Account,
    other: admit(imported.id),
  };
}

test("request pages split the history newest first with no gap or overlap; requesters page only their own rows", () => {
  const { owner, other } = pagingSetup();
  const o = owner.id;
  const r = other.id;
  // Equal created_at values force the id tie-break across page boundaries.
  const rows: SeedRequest[] = [
    { id: "r-01", account: o, created: 1000 },
    { id: "r-02", account: r, created: 1000 },
    { id: "r-03", account: o, created: 1000 },
    { id: "r-04", account: o, created: 2000 },
    { id: "r-05", account: r, created: 3000 },
    { id: "r-06", account: o, created: 3000 },
    { id: "r-07", account: o, created: 4000 },
    { id: "r-08", account: r, created: 5000 },
    { id: "r-09", account: o, created: 6000 },
    { id: "r-10", account: r, created: 6000 },
    { id: "r-11", account: o, created: 7000 },
  ];
  seedRequests(rows);
  const all = newestFirst(rows, (x) => x.created);
  const own = newestFirst(
    rows.filter((x) => x.account === r),
    (x) => x.created,
  );

  for (const limit of [1, 2, 3, 10, 11, 200]) {
    assert.deepEqual(
      walkPages(owner, RECENT, limit),
      all,
      `staff, limit ${limit}`,
    );
    assert.deepEqual(
      walkPages(other, RECENT, limit),
      own,
      `requester, limit ${limit}`,
    );
  }

  const exact = storage.listRequestPage(owner, {
    ...RECENT,
    cursor: null,
    limit: 11,
  });
  assert.equal(exact.requests.length, 11);
  assert.equal(
    exact.nextCursor,
    null,
    "a page that holds the rest has no next",
  );
  const first = storage.listRequestPage(owner, {
    ...RECENT,
    cursor: null,
    limit: 4,
  });
  assert.ok(first.nextCursor);
  const second = storage.listRequestPage(owner, {
    ...RECENT,
    cursor: first.nextCursor,
    limit: 4,
  });
  assert.deepEqual(
    second.requests.map((x) => x.id),
    all.slice(4, 8),
    "a cursor continues exactly where its page ended",
  );

  for (const cursor of [
    "",
    "abc",
    "1000",
    "1000:",
    ":r-01",
    "-1:r-01",
    "1000:r 01",
    "1000:r-01;DROP TABLE requests",
    `${"9".repeat(17)}:r-01`,
    `1000:${"a".repeat(65)}`,
  ]) {
    assert.throws(
      () => storage.listRequestPage(owner, { ...RECENT, cursor, limit: 5 }),
      (e: AppError) =>
        e instanceof AppError && e.status === 400 && e.code === "invalid_field",
      `cursor ${JSON.stringify(cursor)} is rejected`,
    );
  }
});

test("the modified sort orders by the later of created and decided, ties by id, and pages consistently", () => {
  const { owner } = pagingSetup();
  const o = owner.id;
  const rows: SeedRequest[] = [
    // Oldest request, decided last: it rises to the top under "modified".
    {
      id: "m-a",
      account: o,
      created: 1000,
      decision: "declined",
      decided: 9000,
    },
    { id: "m-b", account: o, created: 5000 },
    // Decided at m-b's creation time: equal keys break ties by id.
    {
      id: "m-c",
      account: o,
      created: 3000,
      decision: "approved",
      decided: 5000,
    },
    { id: "m-d", account: o, created: 8000 },
    {
      id: "m-e",
      account: o,
      created: 2000,
      decision: "cancelled",
      decided: 2000,
    },
  ];
  seedRequests(rows);
  const modified = { type: "all", status: "all", sort: "modified" } as const;
  for (const limit of [1, 2, 3, 5]) {
    assert.deepEqual(
      walkPages(owner, modified, limit),
      ["m-a", "m-d", "m-c", "m-b", "m-e"],
      `modified, limit ${limit}`,
    );
    assert.deepEqual(
      walkPages(owner, RECENT, limit),
      ["m-d", "m-b", "m-c", "m-e", "m-a"],
      `recent, limit ${limit}`,
    );
  }
});

test("request pages filter by type and decision status on the server", () => {
  const { owner, other } = pagingSetup();
  const o = owner.id;
  const rows: SeedRequest[] = [
    { id: "f-1", account: o, created: 1000, kind: "movie" },
    { id: "f-2", account: other.id, created: 2000, kind: "scene" },
    {
      id: "f-3",
      account: o,
      created: 3000,
      kind: "movie",
      decision: "approved",
      decided: 3500,
    },
    {
      id: "f-4",
      account: other.id,
      created: 4000,
      kind: "scene",
      decision: "declined",
      decided: 4500,
    },
    {
      id: "f-5",
      account: o,
      created: 5000,
      kind: "movie",
      decision: "cancelled",
      decided: 5500,
    },
    {
      id: "f-6",
      account: o,
      created: 6000,
      kind: "scene",
      decision: "approved",
      decided: 6500,
    },
    {
      id: "f-7",
      account: other.id,
      created: 7000,
      kind: "movie",
      decision: "approved",
      decided: 7500,
    },
  ];
  seedRequests(rows);
  for (const type of ["all", "movie", "scene"] as const) {
    for (const status of [
      "all",
      "pending",
      "approved",
      "declined",
      "cancelled",
    ] as const) {
      const match = (x: SeedRequest): boolean =>
        (type === "all" || x.kind === type) &&
        (status === "all" || (x.decision ?? "pending") === status);
      assert.deepEqual(
        walkPages(owner, { type, status, sort: "recent" }, 2),
        newestFirst(rows.filter(match), (x) => x.created),
        `staff ${type}/${status}`,
      );
      assert.deepEqual(
        walkPages(other, { type, status, sort: "recent" }, 2),
        newestFirst(
          rows.filter((x) => x.account === other.id && match(x)),
          (x) => x.created,
        ),
        `requester ${type}/${status}`,
      );
    }
  }
});

test("phase status filters agree with acquisitionPhase for every state and monitored value", () => {
  const { owner, other } = pagingSetup();
  const instance = storage.getConfig()?.whisparr?.instanceId;
  assert.ok(instance);
  const states = [
    "unsent",
    "submitting",
    "uncertain",
    "monitoring",
    "downloading",
    "imported",
    "failed",
    "failed_permanent",
    "blocked",
  ];
  const phases = ["processing", "failed", "library", "paused"] as const;
  const expected = new Map<string, string[]>(phases.map((p) => [p, []]));
  const rows: SeedRequest[] = [];
  const acquisitions: [string, string, string, number | null][] = [];
  let n = 0;
  for (const state of states) {
    for (const monitored of [null, 0, 1]) {
      n++;
      const externalId = randomUUID();
      const id = `p-${String(n).padStart(2, "0")}`;
      rows.push({
        id,
        account: owner.id,
        created: n,
        decision: "approved",
        decided: n,
        externalId,
      });
      // Non-approved intents on the same identity never match a phase.
      rows.push({
        id: `${id}-pending`,
        account: other.id,
        created: n,
        externalId,
      });
      rows.push({
        id: `${id}-declined`,
        account: owner.id,
        created: n,
        decision: "declined",
        decided: n,
        externalId,
      });
      acquisitions.push([instance, externalId, state, monitored]);
      const phase = acquisitionPhase({
        state,
        monitored: monitored === null ? null : monitored === 1,
      });
      if (phase !== null) expected.get(phase)?.push(id);
    }
  }
  // An acquisition on another instance is not the configured one's phase.
  const foreign = randomUUID();
  rows.push({
    id: "p-foreign",
    account: owner.id,
    created: 100,
    decision: "approved",
    decided: 100,
    externalId: foreign,
  });
  acquisitions.push(["other-instance", foreign, "imported", 1]);
  seedRequests(rows);
  const raw = new DatabaseSync(join(currentDir, "velvarr.sqlite"));
  try {
    const insert = raw.prepare(
      "INSERT INTO acquisitions (id, instance_id, provider, kind, external_id, state, whisparr_monitored, created_at, updated_at) VALUES (?, ?, 'tpdb', 'movie', ?, ?, ?, 1, 1)",
    );
    for (const [inst, externalId, state, monitored] of acquisitions) {
      insert.run(randomUUID(), inst, externalId, state, monitored);
    }
  } finally {
    raw.close();
  }

  for (const phase of phases) {
    const want = (expected.get(phase) ?? []).toSorted();
    assert.ok(want.length > 0, `the grid reaches the ${phase} phase`);
    const got = walkPages(
      owner,
      { type: "all", status: phase, sort: "recent" },
      7,
    );
    assert.deepEqual(got.toSorted(), want, `staff ${phase}`);
    assert.deepEqual(
      walkPages(other, { type: "all", status: phase, sort: "recent" }, 7),
      [],
      `the requester holds only pending rows, so no ${phase} row`,
    );
  }
});

test("countDecidablePending counts what the viewer may decide", () => {
  const { owner, other } = pagingSetup();
  storage.importAccounts([
    { ...otherUser(), id: "b".repeat(32), name: "Moderator" },
    { ...otherUser(), id: "c".repeat(32), name: "Auto" },
  ]);
  const mod = storage.updateAccount("b".repeat(32), {
    enabled: true,
    role: "moderator",
    libraryIds: [],
  });
  const auto = storage.updateAccount("c".repeat(32), {
    enabled: true,
    role: "requester",
    libraryIds: [],
    autoApprove: true,
  });
  seedRequests([
    { id: "c-1", account: owner.id, created: 1 },
    { id: "c-2", account: auto.id, created: 2 },
    { id: "c-3", account: auto.id, created: 3 },
    {
      id: "c-4",
      account: auto.id,
      created: 4,
      decision: "approved",
      decided: 5,
    },
    { id: "c-5", account: other.id, created: 5 },
    { id: "c-6", account: other.id, created: 6 },
    { id: "c-7", account: other.id, created: 7 },
    {
      id: "c-8",
      account: other.id,
      created: 8,
      decision: "declined",
      decided: 9,
    },
    {
      id: "c-9",
      account: other.id,
      created: 9,
      decision: "cancelled",
      decided: 10,
    },
  ]);
  assert.equal(
    storage.countDecidablePending(owner),
    6,
    "admin: every pending row",
  );
  assert.equal(
    storage.countDecidablePending(mod),
    6,
    "moderator: every pending row",
  );
  assert.equal(
    storage.countDecidablePending(auto),
    2,
    "autoApprove: own pending rows",
  );
  assert.equal(
    storage.countDecidablePending(other),
    0,
    "no grant: nothing to decide",
  );
});

test("getActiveRequest finds only the account's own pending or approved request", () => {
  const { owner, other } = pagingSetup();
  const pending = storage.createRequest(owner.id, MOVIE);
  assert.equal(storage.getActiveRequest(owner.id, MOVIE)?.id, pending.id);
  storage.decideRequest(owner, pending.id, "approved");
  assert.equal(storage.getActiveRequest(owner.id, MOVIE)?.decision, "approved");
  assert.equal(
    storage.getActiveRequest(other.id, MOVIE),
    null,
    "never another account's row",
  );

  const theirs = storage.createRequest(other.id, SCENE);
  assert.equal(storage.getActiveRequest(owner.id, SCENE), null);
  assert.equal(storage.getActiveRequest(other.id, SCENE)?.id, theirs.id);
  storage.cancelRequest(other, theirs.id);
  assert.equal(
    storage.getActiveRequest(other.id, SCENE),
    null,
    "cancelled is not active",
  );

  const declined = storage.createRequest(owner.id, SCENE);
  storage.decideRequest(owner, declined.id, "declined");
  assert.equal(
    storage.getActiveRequest(owner.id, SCENE),
    null,
    "declined is not active",
  );
});

test("getActiveRequest matches an id in any letter case, like the catalog lookup it replaced", () => {
  const { owner } = pagingSetup();
  // The bulk route stores the provider's id unchanged; the catalog detail
  // looks it up lowercased.
  const upper = { ...MOVIE, id: MOVIE.id.toUpperCase() };
  const stored = storage.createRequest(owner.id, upper);
  assert.equal(storage.getActiveRequest(owner.id, MOVIE)?.id, stored.id);
  assert.equal(storage.getActiveRequest(owner.id, upper)?.id, stored.id);
});

test("createRequest refuses a request past OPEN_REQUEST_CAP pending rows; decided rows and other accounts do not count", () => {
  const { owner, other } = pagingSetup();
  const cap = storage.OPEN_REQUEST_CAP;
  const seed: SeedRequest[] = [];
  for (let i = 0; i < cap - 1; i++) {
    seed.push({ id: `cap-${i}`, account: other.id, created: i });
  }
  for (let i = 0; i < 50; i++) {
    seed.push({
      id: `cap-approved-${i}`,
      account: other.id,
      created: i,
      decision: "approved",
      decided: i,
    });
  }
  seedRequests(seed);

  // cap - 1 pending plus approved rows: one more pending request still fits.
  storage.createRequest(other.id, MOVIE);
  assert.throws(
    () => storage.createRequest(other.id, SCENE),
    (e: AppError) =>
      e instanceof AppError &&
      e.status === 429 &&
      e.code === "request_limit" &&
      e.message.includes(String(cap)),
  );
  assert.equal(
    storage.getActiveRequest(other.id, SCENE),
    null,
    "the refused request writes nothing",
  );
  assert.equal(
    storage.createRequest(owner.id, SCENE).decision,
    "pending",
    "another account is unaffected",
  );
});

test("migration 14 adds the request indexes to a schema 13 database and keeps every request row", () => {
  const { owner, other } = pagingSetup();
  const first = storage.createRequest(other.id, MOVIE);
  storage.decideRequest(owner, first.id, "approved");
  storage.createRequest(owner.id, SCENE);
  const indexes = MIGRATION_14_INDEXES;
  storage.closeStorage();

  // Schema 13 is schema 14 without the five indexes.
  const file = join(currentDir, "velvarr.sqlite");
  const v13 = new DatabaseSync(file);
  for (const name of indexes) v13.exec(`DROP INDEX ${name}`);
  v13.exec(DROP_MIGRATION_15);
  v13.exec(DROP_MIGRATION_17);
  v13.exec(DROP_MIGRATION_21);
  v13.exec("PRAGMA user_version = 13");
  const before = v13.prepare("SELECT * FROM requests ORDER BY id").all();
  v13.close();
  assert.equal(before.length, 2);

  assert.equal(storage.isInitialized(), true);
  const raw = new DatabaseSync(file);
  try {
    const version = raw.prepare("PRAGMA user_version").get() as {
      user_version: number;
    };
    assert.equal(version.user_version, 23); // VELV-413: migration 22 adds the release-transfer columns; 23 is current.
    const present = (
      raw
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'requests'",
        )
        .all() as { name: string }[]
    ).map((row) => row.name);
    for (const name of indexes)
      assert.ok(present.includes(name), `${name} exists`);
    assert.deepEqual(
      raw.prepare("SELECT * FROM requests ORDER BY id").all(),
      before,
      "every request row survives unchanged",
    );
  } finally {
    raw.close();
  }
});

test("migration 15 adds the natural-language search grant to a schema 14 database, off for every account", () => {
  const dir = freshDir();
  storage.bootstrap(testConfig(), ownerUser(), "jf-owner-token");
  const [other] = storage.importAccounts([otherUser()]);
  assert.ok(other);
  storage.closeStorage();

  // Schema 14 is schema 15 without the accounts.prose_search column.
  const file = join(dir, "velvarr.sqlite");
  const v14 = new DatabaseSync(file);
  v14.exec(DROP_MIGRATION_15);
  v14.exec(DROP_MIGRATION_17);
  v14.exec(DROP_MIGRATION_21);
  v14.exec("PRAGMA user_version = 14");
  v14.close();

  const owner = storage.getAccount(ownerUser().id);
  assert.ok(owner, "the owner row survives the upgrade");
  assert.equal(owner.proseSearch, false);
  assert.equal(owner.isOwner, true);
  assert.equal(storage.getAccount(other.id)?.proseSearch, false);

  const raw = new DatabaseSync(file);
  try {
    const version = raw.prepare("PRAGMA user_version").get() as {
      user_version: number;
    };
    assert.equal(version.user_version, 23); // VELV-413: migration 22 adds the release-transfer columns; 23 is current.
    const column = (
      raw.prepare("PRAGMA table_info(accounts)").all() as {
        name: string;
        notnull: number;
        dflt_value: string | null;
      }[]
    ).find((c) => c.name === "prose_search");
    assert.ok(column, "migration 15 adds accounts.prose_search");
    assert.equal(column.notnull, 1);
    assert.equal(column.dflt_value, "0");
    // The CHECK admits only 0 and 1.
    assert.throws(() =>
      raw
        .prepare("UPDATE accounts SET prose_search = 2 WHERE id = ?")
        .run(other.id),
    );
  } finally {
    raw.close();
  }

  // The migrated row takes a grant like any other.
  const granted = storage.updateAccount(other.id, {
    enabled: other.enabled,
    role: other.role,
    libraryIds: other.libraryIds,
    proseSearch: true,
  });
  assert.equal(granted.proseSearch, true);
});

test("migration 17 adds the merge grant and movie merge links to a schema 16 database, off with an empty table", () => {
  const dir = freshDir();
  storage.bootstrap(testConfig(), ownerUser(), "jf-owner-token");
  const [other] = storage.importAccounts([otherUser()]);
  assert.ok(other);
  storage.closeStorage();

  // Schema 16 is schema 17 without the movie_merges table and the
  // accounts.merge_duplicates column.
  const file = join(dir, "velvarr.sqlite");
  const v16 = new DatabaseSync(file);
  v16.exec(DROP_MIGRATION_17);
  v16.exec(DROP_MIGRATION_21);
  v16.exec("PRAGMA user_version = 16");
  v16.close();

  const owner = storage.getAccount(ownerUser().id);
  assert.ok(owner, "the owner row survives the upgrade");
  assert.equal(owner.mergeDuplicates, false);
  assert.equal(owner.isOwner, true);
  assert.equal(storage.getAccount(other.id)?.mergeDuplicates, false);
  assert.equal(storage.mergedMovieIdSet().size, 0);
  assert.equal(storage.getMovieMerge("some-id"), null);

  const raw = new DatabaseSync(file);
  try {
    const version = raw.prepare("PRAGMA user_version").get() as {
      user_version: number;
    };
    assert.equal(version.user_version, 23); // VELV-413: migration 22 adds the release-transfer columns; 23 is current.
    const column = (
      raw.prepare("PRAGMA table_info(accounts)").all() as {
        name: string;
        notnull: number;
        dflt_value: string | null;
      }[]
    ).find((c) => c.name === "merge_duplicates");
    assert.ok(column, "migration 17 adds accounts.merge_duplicates");
    assert.equal(column.notnull, 1);
    assert.equal(column.dflt_value, "0");
    // The CHECK admits only 0 and 1.
    assert.throws(() =>
      raw
        .prepare("UPDATE accounts SET merge_duplicates = 2 WHERE id = ?")
        .run(other.id),
    );
    const table = raw
      .prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'movie_merges'",
      )
      .get() as { sql: string } | undefined;
    assert.ok(table, "migration 17 creates movie_merges");
    assert.match(table.sql, /merged_id TEXT PRIMARY KEY/);
    assert.match(table.sql, /primary_id TEXT NOT NULL/);
  } finally {
    raw.close();
  }

  // A recorded link reads back through the same functions the routes use,
  // and the undo deletes it.
  storage.recordMovieMerge(
    "11111111-1111-4111-8111-111111111111",
    "22222222-2222-4222-8222-222222222222",
    owner.id,
  );
  const link = storage.getMovieMerge("11111111-1111-4111-8111-111111111111");
  assert.ok(link, "the link row is stored");
  assert.equal(link.primaryId, "22222222-2222-4222-8222-222222222222");
  assert.equal(
    storage.listMovieMergesFor("22222222-2222-4222-8222-222222222222").length,
    1,
  );
  assert.ok(storage.removeMovieMerge("11111111-1111-4111-8111-111111111111"));
  assert.equal(
    storage.getMovieMerge("11111111-1111-4111-8111-111111111111"),
    null,
  );
});

test("migration 18 adds TPDB merge submissions to a schema 17 database; a pair reads from both records and a resubmit replaces it", () => {
  const dir = freshDir();
  storage.bootstrap(testConfig(), ownerUser(), "jf-owner-token");
  storage.closeStorage();

  // Schema 17 is schema 18 without the tpdb_merge_submissions table.
  const file = join(dir, "velvarr.sqlite");
  const v17 = new DatabaseSync(file);
  v17.exec(DROP_MIGRATION_18);
  v17.exec(DROP_MIGRATION_21);
  v17.exec("PRAGMA user_version = 17");
  v17.close();

  const owner = storage.getAccount(ownerUser().id);
  assert.ok(owner, "the owner row survives the upgrade");
  const a = "AAAAAAAA-1111-4111-8111-111111111111";
  const b = "bbbbbbbb-2222-4222-8222-222222222222";
  assert.equal(storage.getTpdbMergeSubmission(a, b), null);
  const raw = new DatabaseSync(file);
  try {
    const version = raw.prepare("PRAGMA user_version").get() as {
      user_version: number;
    };
    assert.equal(version.user_version, 23); // VELV-413: migration 22 adds the release-transfer columns; 23 is current.
  } finally {
    raw.close();
  }

  storage.recordTpdbMergeSubmission(a, b, owner.id, "Merge request submitted");
  const fromSource = storage.getTpdbMergeSubmission(a, b);
  assert.ok(fromSource, "the submission is stored");
  assert.equal(
    fromSource.sourceId,
    a.toLowerCase(),
    "ids are stored lowercase",
  );
  assert.equal(fromSource.message, "Merge request submitted");
  assert.deepEqual(
    storage.getTpdbMergeSubmission(b, a.toLowerCase()),
    fromSource,
    "the other record's page sees the same submission",
  );
  storage.recordTpdbMergeSubmission(a, b, owner.id, null);
  assert.equal(
    storage.getTpdbMergeSubmission(a, b)?.message,
    null,
    "a resubmit of the same direction replaces the row",
  );
  assert.equal(
    storage.getTpdbMergeSubmission(a, "cccccccc-3333-4333-8333-333333333333"),
    null,
  );
});

test("migration 21 adds release requests: the table, both hold indexes, and the one-grab rule", () => {
  const dir = freshDir();
  storage.bootstrap(testConfig(), ownerUser(), "jf-owner-token");
  const owner = storage.getAccount(ownerUser().id) as Account;
  storage.closeStorage();

  // Schema 20 is schema 21 without the release requests table; every index
  // of migration 21 rides on that table, so dropping the table sheds them.
  const file = join(dir, "velvarr.sqlite");
  const v20 = new DatabaseSync(file);
  v20.exec(DROP_MIGRATION_21);
  v20.exec(DROP_MIGRATION_23);
  v20.exec("PRAGMA user_version = 20");
  v20.close();

  const reopened = storage.getAccount(ownerUser().id);
  assert.ok(reopened, "the owner row survives the upgrade");

  const raw = new DatabaseSync(file);
  try {
    const version = raw.prepare("PRAGMA user_version").get() as {
      user_version: number;
    };
    // The pin moved to 21 because release requests joined the schema.
    assert.equal(version.user_version, 23); // VELV-413: migration 22 adds the release-transfer columns; 23 is current.
    const columns = (
      raw.prepare("PRAGMA table_info(release_requests)").all() as {
        name: string;
      }[]
    ).map((c) => c.name);
    // Migration 22 appended the five release-transfer columns; ALTER TABLE
    // only adds at the end, so they follow the migration-21 set in order.
    assert.deepEqual(columns, [
      "id",
      "account_id",
      "release_key",
      "guid",
      "indexer_id",
      "indexer",
      "title",
      "size",
      "status",
      "detail",
      "auto_approved",
      "decided_by",
      "created_at",
      "decided_at",
      "attempt_at",
      "updated_at",
      "info_hash",
      "target",
      "transfer_state",
      "transfer_percent",
      "transfer_error",
    ]);

    const indexSql = new Map(
      (
        raw
          .prepare(
            "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'release_requests'",
          )
          .all() as { name: string; sql: string | null }[]
      ).map((row) => [row.name, row.sql ?? ""]),
    );
    // Both holds are unique partial indexes: they bind only while a row
    // keeps an active intent, and one row per instance holds a release.
    const activeIntent = indexSql.get("release_requests_active_intent");
    assert.ok(
      activeIntent,
      "migration 21 creates release_requests_active_intent",
    );
    assert.match(activeIntent, /UNIQUE/);
    assert.match(activeIntent, /account_id/);
    assert.match(activeIntent, /release_key/);
    assert.match(activeIntent, /WHERE status IN/);
    for (const status of [
      "pending",
      "approved",
      "grabbing",
      "grabbed",
      "unknown",
    ])
      assert.ok(
        activeIntent.includes(`'${status}'`),
        `the active intent index holds ${status}`,
      );
    const oneGrab = indexSql.get("release_requests_one_grab");
    assert.ok(oneGrab, "migration 21 creates release_requests_one_grab");
    assert.match(oneGrab, /UNIQUE/);
    assert.match(oneGrab, /release_key/);
    assert.match(oneGrab, /WHERE status IN/);
    for (const status of ["grabbing", "grabbed", "unknown"])
      assert.ok(
        oneGrab.includes(`'${status}'`),
        `the one-grab index holds ${status}`,
      );
    assert.equal(
      oneGrab.includes("'pending'"),
      false,
      "the one-grab index does not hold plain intents",
    );

    // One hold of a release per instance: a second grabbing row for the
    // same release key loses, whichever account holds the first.
    const insert = raw.prepare(
      "INSERT INTO release_requests (id, account_id, release_key, guid, indexer_id, indexer, title, size, status, auto_approved, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)",
    );
    const at = Date.now();
    insert.run(
      randomUUID(),
      owner.id,
      "aa".repeat(16),
      "guid-first",
      1,
      "example",
      "First release",
      1024,
      "grabbing",
      at,
      at,
    );
    assert.throws(
      () =>
        insert.run(
          randomUUID(),
          owner.id,
          "aa".repeat(16),
          "guid-second",
          2,
          "other",
          "Second release",
          2048,
          "grabbing",
          at,
          at,
        ),
      /release_requests/,
      // SQLite names either the index or the columns depending on version;
      // both messages name this table.
      "the one-grab index must refuse a second hold of the same release",
    );
    // Statuses outside the hold set never collide, even for the same key.
    insert.run(
      randomUUID(),
      owner.id,
      "aa".repeat(16),
      "guid-declined",
      1,
      "example",
      "Declined copy",
      null,
      "declined",
      at,
      at,
    );
    insert.run(
      randomUUID(),
      owner.id,
      "aa".repeat(16),
      "guid-cancelled",
      1,
      "example",
      "Cancelled copy",
      512,
      "cancelled",
      at,
      at,
    );
    const nonHolding = raw
      .prepare(
        "SELECT COUNT(*) AS n FROM release_requests WHERE release_key = ? AND status IN ('declined', 'cancelled')",
      )
      .get("aa".repeat(16)) as { n: number };
    assert.equal(
      nonHolding.n,
      2,
      "two rows for one release key coexist in non-holding statuses",
    );
  } finally {
    raw.close();
  }
});
