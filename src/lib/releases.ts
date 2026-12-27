// Wire vocabulary for Prowlarr release search and the release-request
// lifecycle (VELV-378). A release is one Prowlarr search result. The browser
// sees only the opaque `key`: the download URL and the guid stay on the
// server, because Prowlarr's download links carry its API key.
import type { ReleaseTile } from "../lib/contracts.ts";

/** The full release-request lifecycle, in lifecycle order. Storage's status
 * CHECK, the hold indexes, and every listing read agree on these nine. */
export const RELEASE_STATUSES = [
  "pending",
  "approved",
  "grabbing",
  "grabbed",
  "rejected",
  "failed",
  "unknown",
  "declined",
  "cancelled",
] as const;

export type ReleaseRequestStatus = (typeof RELEASE_STATUSES)[number];

/** Statuses that are a live intent: one active request per account per
 * release (storage's `release_requests_active_intent` index holds exactly
 * these). A settled status (rejected, failed, declined, cancelled) frees
 * both the account and — for failed/rejected — the release. */
export const RELEASE_ACTIVE_STATUSES = [
  "pending",
  "approved",
  "grabbing",
  "grabbed",
  "unknown",
] as const;

/** Search query bounds: trimmed length must land inside them. */
export const RELEASE_QUERY_MIN = 2;
export const RELEASE_QUERY_MAX = 200;

/** Transmission's torrent states, as Velvarr records them on a grabbed
 * release (VELV-413). */
export const RELEASE_TRANSFER_STATES = [
  "queued",
  "checking",
  "downloading",
  "seeding",
  "stopped",
  "error",
] as const;

export type ReleaseTransferState = (typeof RELEASE_TRANSFER_STATES)[number];

/** Transmission's last recorded live state of one grabbed release. */
export type ReleaseTransfer = {
  state: ReleaseTransferState;
  /** 0–100, rounded. */
  percent: number;
  /** Transmission's own error words, present only when state is "error". */
  error?: string;
};

/** One release row on the wire. `size`, `seeders`, `leechers`,
 * `publishDate`, and `infoUrl` are null when the source gave nothing usable
 * — never a faked 0 or a guessed date. */
export type ReleaseView = {
  key: string;
  title: string;
  indexer: string;
  size: number | null;
  seeders: number | null;
  leechers: number | null;
  publishDate: string | null;
  infoUrl: string | null;
};

/** GET /api/releases answer. `configured: false` carries empty releases and
 * `truncated: false` — the UI hides the whole section on it. */
export type ReleaseSearchResponse = {
  configured: boolean;
  grabEnabled: boolean;
  query: string;
  releases: ReleaseView[];
  truncated: boolean;
};

/** One release request on the wire. `title`/`indexer`/`size` are snapshots
 * taken at submit time; `detail` is the key-scrubbed outcome reason, null
 * while there is nothing to say. Staff listings additionally carry
 * `requestedBy`/`requestedById`; they stay absent on own-request reads. */
export type ReleaseRequestView = {
  id: string;
  releaseKey: string;
  status: ReleaseRequestStatus;
  title: string;
  indexer: string;
  size: number | null;
  detail: string | null;
  autoApproved: boolean;
  createdAt: number;
  decidedAt: number | null;
  /** The delivery this row's send was claimed for. Absent on rows that were
   * never claimed (pending, approved, declined, cancelled) and on rows
   * decided before this field existed; settled rows without it keep the
   * Whisparr wording. */
  target?: "whisparr" | "transmission";
  /** Transmission's last recorded live state for this row. Present only
   * when one was recorded; a row Transmission no longer holds keeps its
   * last recorded state. */
  transfer?: ReleaseTransfer;
  requestedBy?: string;
  requestedById?: string;
};

/** GET /api/releases/requests answer: the scope's rows and the pending
 * count the viewer may decide (the sidebar badge). */
export type ReleaseRequestList = {
  requests: ReleaseRequestView[];
  pendingApprovals: number;
};

/** One Discover rail tile's art tier. The ladder is poster → screenshot →
 * text: a settled match with a real poster wins, else the release's own
 * cached topic screenshot, else the plain-text tile. */
export type ReleaseArtTier = "poster" | "screenshot" | "text";

/** The pure art decision for one Discover rail tile, shared by the renderer
 * and the tier tests. A match whose `imageUrl` is empty or absent carries
 * no art and falls through — it never renders the match frame. */
export function releaseArtTier(tile: ReleaseTile): ReleaseArtTier {
  const poster = tile.match?.imageUrl;
  if (poster !== undefined && poster !== "") return "poster";
  const shot = tile.screenshot;
  if (shot !== undefined && shot !== "") return "screenshot";
  return "text";
}

/** True while the settled rail answer still owes art reads: poster lookups
 * (`pending`), screenshot reads (`imagePending`), or both. The rail's
 * bounded self-reload keeps asking while this holds, so a screenshot that
 * finishes after the first answer still reaches the tiles. */
export function releaseReloadDue(
  pending: number,
  imagePending: number,
): boolean {
  return pending + imagePending > 0;
}
