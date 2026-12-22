// Release requests turn one opaque indexer release into a single send under
// the same approval rules as catalog titles: to Transmission for a torrent
// release when it is configured, otherwise to Whisparr. The intent row is
// stored before any network call; the approved → grabbing claim is one
// atomic UPDATE that also
// names the target, so exactly one send runs per release however many
// approvers race; an unknown outcome holds the release until Check status
// settles it against the claimed target's answer. The table stands alone:
// the catalog request and acquisition flow is untouched.

import { randomUUID } from "node:crypto";
import type { Account, IntegrationConfig } from "../lib/contracts.ts";
import type {
  ReleaseRequestList,
  ReleaseRequestStatus,
  ReleaseRequestView,
  ReleaseTransferState,
} from "../lib/releases.ts";
import { AppError, errorReason } from "./http.ts";
import {
  cachedRelease,
  isReleaseKey,
  resolveRelease,
  scrubKey,
  type ProwlarrRelease,
} from "./prowlarr.ts";
import {
  database,
  getAccount,
  isUniqueConflict,
  transaction,
} from "./storage.ts";
import {
  addTransmissionTorrent,
  fetchTransmissionTorrent,
  magnetInfoHash,
  transmissionConfigured,
  transmissionProgress,
  torrentInfoHash,
} from "./transmission.ts";
import {
  pushReleaseToWhisparr,
  releasePushReady,
  whisparrGrabbedSince,
} from "./whisparr.ts";

/** Pending release requests one account may hold. ponytail: fixed cap. */
export const RELEASE_OPEN_CAP = 100;

/** Reason text on a row is user-facing; upstream replies are clipped no
 *  matter how long they are. */
const DETAIL_MAX = 600;

/** An unknown send may still be in flight upstream; settling against the
 *  claimed target's answer sooner risks reading a decision it has not made
 *  yet. */
const SETTLE_AFTER_MS = 2 * 60_000;

// Mirror of the release_requests row (migration 22). detail arrives already
// key-scrubbed and passes through views as stored. info_hash is the
// identity recorded before the add; target names the delivery the claim
// chose; transfer_* is the live state last observed on a listing.
type ReleaseRequestRow = {
  id: string;
  account_id: string;
  release_key: string;
  guid: string;
  indexer_id: number;
  indexer: string;
  title: string;
  size: number | null;
  status: ReleaseRequestStatus;
  detail: string | null;
  auto_approved: number;
  decided_by: string | null;
  created_at: number;
  decided_at: number | null;
  attempt_at: number | null;
  updated_at: number;
  info_hash: string | null;
  target: string | null;
  transfer_state: string | null;
  transfer_percent: number | null;
  transfer_error: string | null;
};

/** A row as the listing query returns it: the mirror plus the requester
 * name the JOIN adds. */
type ListedReleaseRequestRow = ReleaseRequestRow & {
  requester_name: string | null;
};

function rowById(id: string): ReleaseRequestRow | undefined {
  return database()
    .prepare("SELECT * FROM release_requests WHERE id = ?")
    .get(id) as ReleaseRequestRow | undefined;
}

function toView(
  row: ReleaseRequestRow & { requester_name?: string | null },
  withRequester: boolean,
): ReleaseRequestView {
  const view: ReleaseRequestView = {
    id: row.id,
    releaseKey: row.release_key,
    status: row.status,
    title: row.title,
    indexer: row.indexer,
    size: row.size,
    detail: row.detail,
    autoApproved: row.auto_approved === 1,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
  };
  // Staff listings name the requester; a requester's own list carries no
  // requester fields.
  if (withRequester && row.requester_name) {
    view.requestedBy = row.requester_name;
    view.requestedById = row.account_id;
  }
  // The stored target names the delivery this send was claimed for; only
  // the two known values are emitted — anything else is pre-migration data
  // and stays absent rather than invented.
  if (row.target === "whisparr" || row.target === "transmission") {
    view.target = row.target;
  }
  // Transfer state appears only once one was recorded for the row; the
  // state is emitted as stored, never re-derived.
  if (row.transfer_state !== null) {
    view.transfer = {
      state: row.transfer_state as ReleaseTransferState,
      percent: row.transfer_percent ?? 0,
      ...(row.transfer_error ? { error: row.transfer_error } : {}),
    };
  }
  return view;
}

/** Fresh read for a caller's answer, so a grab that ran after the write
 *  shows its outcome instead of the pre-grab state. */
function viewOf(id: string): ReleaseRequestView {
  const row = rowById(id);
  if (!row) {
    throw new AppError(404, "request_not_found", "request not found");
  }
  return toView(row, false);
}

// --- submit ---

export async function submitReleaseRequest(
  config: IntegrationConfig,
  accountId: string,
  key: unknown,
): Promise<{ request: ReleaseRequestView; autoApproved: boolean }> {
  if (!isReleaseKey(key)) {
    throw new AppError(400, "invalid_field", "Invalid release.");
  }
  // Only a cached release may be filed: the cache holds the full snapshot a
  // later grab needs, and a key it cannot answer for is exactly the expired
  // case.
  const release = cachedRelease(key);
  if (!release) {
    throw new AppError(
      409,
      "release_expired",
      "That release is no longer available. Search again.",
    );
  }
  // Either target enables delivery; the grab itself routes by release
  // protocol: Transmission takes torrent releases, Whisparr takes the rest.
  if (!(transmissionConfigured(config) || releasePushReady(config))) {
    throw new AppError(
      409,
      "delivery_disabled",
      "No grab target is configured, so releases cannot be sent.",
    );
  }
  const id = randomUUID();
  const now = Date.now();
  let approveNow = false;
  let grantOnly = false;
  try {
    transaction(() => {
      // Admission and grants come from the stored account, never from a
      // caller-supplied stale Account.
      const account = getAccount(accountId);
      if (!account || !account.enabled) {
        throw new AppError(
          403,
          "account_not_admitted",
          "only admitted accounts may request releases",
        );
      }
      const pending = database()
        .prepare(
          "SELECT COUNT(*) AS n FROM release_requests WHERE account_id = ? AND status = 'pending'",
        )
        .get(accountId) as { n: number };
      if (pending.n >= RELEASE_OPEN_CAP) {
        throw new AppError(
          429,
          "request_limit",
          `You have ${RELEASE_OPEN_CAP} release requests waiting for a decision.`,
        );
      }
      database()
        .prepare(
          "INSERT INTO release_requests (id, account_id, release_key, guid, indexer_id, indexer, title, size, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)",
        )
        .run(
          id,
          accountId,
          key,
          release.guid,
          release.indexerId,
          release.indexer,
          release.title,
          release.size,
          now,
          now,
        );
      // Admins approve at once, but their approval is human: auto_approved
      // marks only the machine grant.
      approveNow = account.role === "admin" || account.autoApprove;
      grantOnly = account.role !== "admin" && account.autoApprove;
      if (approveNow) {
        database()
          .prepare(
            "UPDATE release_requests SET status = 'approved', decided_by = ?, decided_at = ?, auto_approved = ?, updated_at = ? WHERE id = ?",
          )
          .run(account.id, now, grantOnly ? 1 : 0, now, id);
      }
    });
  } catch (e) {
    // node:sqlite names either the conflicting columns or the index; both
    // contain the table name, so the table name is the match.
    if (isUniqueConflict(e, ["release_requests"])) {
      throw new AppError(
        409,
        "request_exists",
        "You already have an active request for this release.",
      );
    }
    throw e;
  }
  if (approveNow) await grab(config, id);
  return { request: viewOf(id), autoApproved: grantOnly };
}

// --- decide ---

export async function decideReleaseRequest(
  config: IntegrationConfig,
  actor: Account,
  id: string,
  decision: "approved" | "declined",
): Promise<ReleaseRequestView> {
  // Either target enables delivery; the grab itself routes by release
  // protocol: Transmission takes torrent releases, Whisparr takes the rest.
  if (
    decision === "approved" &&
    !(transmissionConfigured(config) || releasePushReady(config))
  ) {
    throw new AppError(
      409,
      "delivery_disabled",
      "No grab target is configured, so releases cannot be sent.",
    );
  }
  let send = false;
  transaction(() => {
    const stored = getAccount(actor.id);
    if (!stored || !stored.enabled) {
      throw new AppError(
        403,
        "forbidden",
        "decisions require an enabled account",
      );
    }
    const staff = stored.role === "admin" || stored.role === "moderator";
    const selfApproving =
      decision === "approved" && stored.autoApprove && !staff;
    const row = rowById(id);
    if (selfApproving) {
      if (!row || row.account_id !== stored.id) {
        throw new AppError(
          403,
          "forbidden",
          "the auto-approve grant only covers your own requests",
        );
      }
    } else if (!staff) {
      throw new AppError(403, "forbidden", "decisions require elevated role");
    } else if (!row) {
      throw new AppError(404, "request_not_found", "request not found");
    }
    // Approving an already-approved row re-runs a send that was held back
    // earlier; the original decider record stays untouched.
    const retry = decision === "approved" && row.status === "approved";
    if (row.status !== "pending" && !retry) {
      throw new AppError(
        409,
        "request_not_pending",
        "only pending requests can be decided",
      );
    }
    if (!retry) {
      const now = Date.now();
      database()
        .prepare(
          "UPDATE release_requests SET status = ?, decided_by = ?, decided_at = ?, updated_at = ? WHERE id = ?",
        )
        .run(decision, stored.id, now, now, id);
    }
    send = decision === "approved";
  });
  if (send) await grab(config, id);
  return viewOf(id);
}

// --- cancel ---

export function cancelReleaseRequest(
  actor: Account,
  id: string,
): ReleaseRequestView {
  const now = Date.now();
  // One conditional UPDATE decides both outcomes; the row re-read below
  // only names the refusal.
  const changed = database()
    .prepare(
      "UPDATE release_requests SET status = 'cancelled', decided_at = ?, updated_at = ? WHERE id = ? AND account_id = ? AND status IN ('pending', 'approved')",
    )
    .run(now, now, id, actor.id).changes;
  if (changed === 0) {
    const row = rowById(id);
    if (!row || row.account_id !== actor.id) {
      throw new AppError(404, "request_not_found", "request not found");
    }
    throw new AppError(
      409,
      "request_not_cancellable",
      "only pending requests can be cancelled",
    );
  }
  return viewOf(id);
}

// --- grab ---

const CLAIM_LOST_DETAIL =
  "Another request already sent this release, or its outcome is still being settled.";

/** Send one approved release to the target the claim named: Transmission
 *  for a torrent release, otherwise Whisparr. A usenet release claimed for
 *  Transmission re-points to Whisparr when its push is ready, or fails with
 *  a named reason. The claim hands the send to exactly one caller; every
 *  failure after it is either a proven non-send (failed) or a held outcome
 *  (unknown). */
async function grab(config: IntegrationConfig, id: string): Promise<void> {
  const now = Date.now();
  try {
    const claimed = database()
      .prepare(
        "UPDATE release_requests SET status = 'grabbing', target = ?, attempt_at = ?, updated_at = ? WHERE id = ? AND status = 'approved'",
      )
      .run(
        // Claimed from config alone: the release's protocol is known only
        // after it resolves, and a usenet release re-points below.
        transmissionConfigured(config) ? "transmission" : "whisparr",
        now,
        now,
        id,
      ).changes;
    if (claimed !== 1) return;
  } catch (e) {
    if (isUniqueConflict(e, ["release_requests"])) {
      // The one-hold index fired: another account's row owns this release
      // (grabbing, grabbed, or unknown). This row never sent anything.
      database()
        .prepare(
          "UPDATE release_requests SET status = 'failed', detail = ?, updated_at = ? WHERE id = ? AND status = 'approved'",
        )
        .run(CLAIM_LOST_DETAIL, Date.now(), id);
      return;
    }
    throw e;
  }
  const row = rowById(id);
  if (!row) return;

  let release: ProwlarrRelease;
  try {
    release = await resolveRelease(config, row.release_key, row.title);
  } catch (e) {
    // resolveRelease failure is a proven non-send: nothing reached the
    // target, whichever one the claim named.
    finish(
      id,
      "failed",
      scrubKey(e instanceof Error ? e.message : errorReason(e), config),
    );
    return;
  }
  // The claim names the target from config alone, before the release is
  // resolved. A usenet release carries no torrent file or magnet, so only
  // Whisparr can take it: re-point, or fail with the named reason. The
  // claimer owns the row exclusively, so this re-point races with nobody.
  let target = row.target;
  if (target === "transmission" && release.protocol !== "torrent") {
    if (!releasePushReady(config)) {
      finish(id, "failed", "Transmission cannot download usenet releases.");
      return;
    }
    target = "whisparr";
    // Recorded before the push: a held outcome must settle against the
    // target that actually took the send.
    database()
      .prepare(
        "UPDATE release_requests SET target = 'whisparr', updated_at = ? WHERE id = ? AND status = 'grabbing'",
      )
      .run(Date.now(), id);
  }
  if (target === "transmission") {
    try {
      await grabViaTransmission(config, id, release);
    } catch (e) {
      // Anything unexpected leaves the send unproven: hold the release
      // until Check status settles it by the recorded info hash (or by its
      // absence, which proves nothing was ever sent).
      finish(
        id,
        "unknown",
        scrubKey(
          `${errorReason(e)} Check status before requesting again.`,
          config,
        ),
      );
    }
    return;
  }
  try {
    const result = await pushReleaseToWhisparr(config, {
      title: release.title,
      downloadUrl: release.downloadUrl,
      magnetUrl: release.magnetUrl,
      protocol: release.protocol,
      publishDate: release.publishDate,
      indexer: release.indexer,
      size: release.size,
      seeders: release.seeders,
      leechers: release.leechers,
      infoHash: release.infoHash,
    });
    switch (result.outcome) {
      case "grabbed":
        finish(id, "grabbed", "Sent to Whisparr.");
        return;
      case "rejected":
        finish(id, "rejected", scrubKey(result.reasons.join(" "), config));
        return;
      case "failed":
        finish(id, "failed", scrubKey(result.reason, config));
        return;
      case "unknown":
        finish(
          id,
          "unknown",
          scrubKey(
            `${result.reason} Whether Whisparr took it is not known; check status.`,
            config,
          ),
        );
        return;
    }
  } catch (e) {
    // Anything unexpected leaves the send unproven: hold the release until
    // Whisparr's history says what happened.
    finish(
      id,
      "unknown",
      scrubKey(
        `${errorReason(e)} Check status before requesting again.`,
        config,
      ),
    );
  }
}

/** Transmission path of a claimed grab: fetch the .torrent server-side
 *  through Prowlarr (origin-restricted there), fall back to the release's
 *  magnet, record the identity hash before the add, then add. The hash is
 *  recorded while the row is still `grabbing`, so an unknown add can always
 *  be settled by hash and a cancelled row never records one. */
async function grabViaTransmission(
  config: IntegrationConfig,
  id: string,
  release: ProwlarrRelease,
): Promise<void> {
  // The release's download URL is upstream-controlled input; the fetcher
  // accepts only origins the configured Prowlarr itself names, so a hostile
  // URL never turns into a Velvarr fetch. The prowlarr access is guarded
  // anyway: a release keyed under a since-removed Prowlarr has no origin to
  // match against.
  let source: { bytes: Uint8Array } | { magnet: string } | null = null;
  let hash: string | null = null;
  let fetchFailure: string | null = null;
  if (release.downloadUrl && config.prowlarr) {
    try {
      const fetched = await fetchTransmissionTorrent(
        config.prowlarr.url,
        release.downloadUrl,
      );
      if ("bytes" in fetched) {
        const bytesHash = torrentInfoHash(fetched.bytes);
        // A fetched file with no computable info hash is no better than no
        // file: the magnet is the fallback there too.
        if (bytesHash !== null) {
          source = fetched;
          hash = bytesHash;
        }
      } else {
        source = fetched;
        hash = magnetInfoHash(fetched.magnet);
      }
    } catch (e) {
      // Unavailable, too large, or invalid: the magnet is the fallback.
      // Without one, the row must name the real cause instead of claiming
      // the release has no torrent file at all.
      fetchFailure = e instanceof AppError ? e.message : errorReason(e);
    }
  }
  if (!source && release.magnetUrl) {
    source = { magnet: release.magnetUrl };
    hash = magnetInfoHash(release.magnetUrl);
  }
  if (!source || !hash) {
    // Proven non-send: either nothing was handed to Transmission, or the
    // source carries no identity (a magnet without btih) and could never
    // be settled. A caught fetch failure names itself; the fixed text is
    // for a release that genuinely carried neither a fetchable file nor a
    // magnet.
    finish(
      id,
      "failed",
      scrubKey(
        fetchFailure === null
          ? "The release has no usable torrent file or magnet link."
          : `${fetchFailure} No magnet link to fall back on.`,
        config,
      ),
    );
    return;
  }
  // Recorded before the add: whatever the add's outcome, Check status can
  // settle this row by asking Transmission about this hash alone. The hash
  // comes from the bytes or the magnet itself, never from the release row's
  // reported value.
  database()
    .prepare(
      "UPDATE release_requests SET info_hash = ?, updated_at = ? WHERE id = ? AND status = 'grabbing'",
    )
    .run(hash, Date.now(), id);
  const result = await addTransmissionTorrent(config, source, hash);
  switch (result.outcome) {
    case "added":
      finish(id, "grabbed", "Sent to Transmission.");
      return;
    case "duplicate":
      finish(id, "grabbed", "Transmission already had this torrent.");
      return;
    case "failed":
      finish(id, "failed", scrubKey(result.reason, config));
      return;
    case "unknown":
      finish(
        id,
        "unknown",
        scrubKey(
          `${result.reason} Whether Transmission took it is not known; check status.`,
          config,
        ),
      );
      return;
  }
}

function finish(
  id: string,
  status: ReleaseRequestStatus,
  detail: string,
): void {
  // WHERE status = 'grabbing' keeps a cancelled or otherwise moved row from
  // being overwritten by a late outcome.
  database()
    .prepare(
      "UPDATE release_requests SET status = ?, detail = ?, updated_at = ? WHERE id = ? AND status = 'grabbing'",
    )
    .run(status, detail.slice(0, DETAIL_MAX), Date.now(), id);
}

// --- settle unknown ---

export async function checkUnknownRelease(
  config: IntegrationConfig,
  actor: Account,
  id: string,
): Promise<ReleaseRequestView> {
  const stored = getAccount(actor.id);
  if (!stored || !stored.enabled) {
    throw new AppError(403, "forbidden", "checks require an enabled account");
  }
  const staff = stored.role === "admin" || stored.role === "moderator";
  const row = rowById(id);
  if (!row || (row.account_id !== stored.id && !staff)) {
    throw new AppError(404, "request_not_found", "request not found");
  }
  if (row.status !== "unknown") {
    throw new AppError(
      409,
      "request_not_unknown",
      "only a request with an unknown outcome needs checking",
    );
  }
  // Unknown rows always carry attempt_at from the claim; the fallback only
  // satisfies the nullable column shape.
  const attemptAt = row.attempt_at ?? 0;
  if (Date.now() - attemptAt < SETTLE_AFTER_MS) {
    throw new AppError(
      409,
      "check_too_soon",
      row.target === "transmission"
        ? "Transmission may still be handling this release. Check again in a couple of minutes."
        : "Whisparr may still be handling this release. Check again in a couple of minutes.",
    );
  }
  if (row.target === "transmission") {
    // A transmission row whose config disappeared mid-flight cannot be
    // settled against it; the row stays unknown.
    if (!config.transmission) {
      throw new AppError(
        409,
        "not_configured",
        "Transmission is not configured.",
      );
    }
    // The info hash is recorded before any add, so its absence proves the
    // release was never sent: settle failed here, with no upstream call.
    if (row.info_hash === null) {
      database()
        .prepare(
          "UPDATE release_requests SET status = 'failed', detail = ?, updated_at = ? WHERE id = ? AND status = 'unknown'",
        )
        .run(
          "The release was never sent to Transmission, so it is safe to request again.",
          Date.now(),
          id,
        );
      return viewOf(id);
    }
    const progress = await transmissionProgress(config, [row.info_hash]);
    const held = progress.has(row.info_hash);
    const status: ReleaseRequestStatus = held ? "grabbed" : "failed";
    const detail = held
      ? "Transmission has this torrent."
      : "Transmission does not have this torrent, so it is safe to request again.";
    database()
      .prepare(
        "UPDATE release_requests SET status = ?, detail = ?, updated_at = ? WHERE id = ? AND status = 'unknown'",
      )
      .run(status, detail, Date.now(), id);
    return viewOf(id);
  }
  if (!config.whisparr?.url || !config.whisparr.apiKey) {
    throw new AppError(409, "not_configured", "Whisparr is not configured.");
  }
  // 60 s grace: Whisparr's own history clock may sit slightly behind ours.
  const grabbed = await whisparrGrabbedSince(
    config,
    row.title,
    attemptAt - 60_000,
  );
  const status: ReleaseRequestStatus = grabbed ? "grabbed" : "failed";
  const detail = grabbed
    ? "Whisparr's history shows this release was grabbed."
    : "Whisparr's history shows no grab of this release, so it is safe to request again.";
  database()
    .prepare(
      "UPDATE release_requests SET status = ?, detail = ?, updated_at = ? WHERE id = ? AND status = 'unknown'",
    )
    .run(status, detail, Date.now(), id);
  return viewOf(id);
}

// --- boot recovery ---

/** Boot calls this: a send that died mid-call is never retried, so its row
 *  becomes unknown and waits for Check status against the claimed target
 *  (the target column survives this flip). Returns the number of rows
 *  moved. */
export function recoverReleaseGrabs(): number {
  return Number(
    database()
      .prepare(
        "UPDATE release_requests SET status = 'unknown', detail = ?, updated_at = ? WHERE status = 'grabbing'",
      )
      .run(
        "Velvarr stopped before the outcome was recorded. Check status before requesting again.",
        Date.now(),
      ).changes,
  );
}

// --- listing ---

/** Persist the live transfer state Transmission reports for the listing's
 *  grabbed Transmission rows. One RPC covers all of them; each observed
 *  state is recorded on the row so it survives Transmission being
 *  unreachable later. A row Transmission no longer holds keeps its last
 *  recorded state — progress is never faked, never cleared. Any probe
 *  failure degrades to those recorded states: the listing itself must not
 *  fail because Transmission is down. */
async function recordTransmissionProgress(
  config: IntegrationConfig,
  rows: ListedReleaseRequestRow[],
): Promise<void> {
  // Only grabbed Transmission rows with a recorded info hash can carry
  // live state; every other row keeps what was recorded before. No watched
  // row means no RPC call at all.
  const watched: { row: ListedReleaseRequestRow; hash: string }[] = [];
  for (const row of rows) {
    if (
      row.target === "transmission" &&
      row.info_hash !== null &&
      row.status === "grabbed"
    ) {
      watched.push({ row, hash: row.info_hash });
    }
  }
  if (watched.length === 0) return;
  try {
    const progress = await transmissionProgress(
      config,
      watched.map((entry) => entry.hash),
    );
    for (const entry of watched) {
      const transfer = progress.get(entry.hash);
      // Transmission does not hold this torrent: the last recorded state
      // stands.
      if (!transfer) continue;
      database()
        .prepare(
          "UPDATE release_requests SET transfer_state = ?, transfer_percent = ?, transfer_error = ? WHERE id = ? AND status = 'grabbed' AND info_hash = ?",
        )
        .run(
          transfer.state,
          transfer.percent,
          // The error words belong to the error state only; every other
          // state clears a stale error.
          transfer.state === "error" ? (transfer.error ?? null) : null,
          entry.row.id,
          entry.hash,
        );
      // Re-read the recorded row so the answer shows the observed state,
      // not the state the query read before the probe.
      const fresh = rowById(entry.row.id);
      if (fresh) {
        const listed = rows.indexOf(entry.row);
        if (listed >= 0) {
          rows[listed] = { ...fresh, requester_name: entry.row.requester_name };
        }
      }
    }
  } catch {
    // Transmission unreachable, or a recording write failed: every watched
    // row keeps the state recorded earlier and the listing still answers.
    // Degrading to recorded state is honest; a failed listing or an
    // invented progress number is not.
  }
}

/** List release requests for a viewer. Grabbed Transmission rows get their
 *  live transfer state probed and recorded first, so the answer shows what
 *  Transmission reports now. */
export async function listReleaseRequests(
  config: IntegrationConfig,
  viewer: Account,
  scope: "mine" | "all" | "pending",
): Promise<ReleaseRequestList> {
  const staff = viewer.role === "admin" || viewer.role === "moderator";
  if (!staff && scope !== "mine") {
    throw new AppError(403, "forbidden", "Staff access required.");
  }
  const where =
    scope === "mine"
      ? "WHERE r.account_id = ?"
      : scope === "pending"
        ? "WHERE r.status = 'pending'"
        : "";
  const rows = database()
    .prepare(
      `SELECT r.*, a.name AS requester_name FROM release_requests AS r JOIN accounts AS a ON a.id = r.account_id ${where} ORDER BY r.created_at DESC LIMIT 200`,
    )
    .all(...(scope === "mine" ? [viewer.id] : [])) as ListedReleaseRequestRow[];
  await recordTransmissionProgress(config, rows);
  const requests = rows.map((row) => toView(row, scope !== "mine"));
  // Staff screens carry the queue size; a requester's own list needs none.
  let pendingApprovals = 0;
  if (staff) {
    const counted = database()
      .prepare(
        "SELECT COUNT(*) AS n FROM release_requests WHERE status = 'pending'",
      )
      .get() as { n: number };
    pendingApprovals = counted.n;
  }
  return { requests, pendingApprovals };
}
