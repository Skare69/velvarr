"use client";

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  ApiError,
  api,
  detailHref,
  ErrorPanel,
  messageOf,
  spaClick,
  useApiGet,
  useSession,
} from "./shared.tsx";
import { REQUEST_DECISION_ERRORS } from "../lib/decisions.ts";
import type { CatalogReference, ReleaseTile } from "../lib/contracts.ts";
import { artSrcSet, imgSrc } from "../lib/contracts.ts";
import {
  IMAGE_RETRY_PAUSE_MS,
  imageRetriesExhausted,
  retryImageSrc,
} from "../lib/image-retry.ts";
import {
  RELEASE_ACTIVE_STATUSES,
  releaseArtTier,
  type ReleaseRequestList,
  type ReleaseRequestStatus,
  type ReleaseRequestView,
  type ReleaseSearchResponse,
  type ReleaseTransfer,
  type ReleaseTransferState,
  type ReleaseView,
} from "../lib/releases.ts";

// Displayed counts: locale digit grouping, one format on every count.
const NUM_FMT = new Intl.NumberFormat();

// Release dates are day-granular facts ("12 Jan 2026"), not clock stamps.
const RELEASE_DATE_FMT = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
});

/* ---------- Small helpers ---------- */

// Bytes → B/KB/MB/GB/TB, one decimal past bytes. Absent or unusable shows
// "Size unknown" — never a fabricated 0.
function formatSize(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes) || bytes < 0)
    return "Size unknown";
  const units = ["B", "KB", "MB", "GB", "TB"] as const;
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return unit === 0
    ? `${NUM_FMT.format(Math.round(value))} ${units[unit]}`
    : `${value.toFixed(1)} ${units[unit]}`;
}

// Request stamps cross the wire as unix ms; the release's publishDate is
// whatever the server normalization kept, so the formatter takes either
// shape and shows nothing it cannot parse.
function formatDate(v: number | string | null): string | null {
  if (v === null) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : RELEASE_DATE_FMT.format(d);
}

/* One badge per request status, drawn from the shared state-badge palette
   (views.css) — no second vocabulary. Labels name the release facts:
   Whisparr, not a catalog grab. */
const RELEASE_STATUS_BADGE: Record<
  ReleaseRequestStatus,
  { state: string; label: string }
> = {
  pending: { state: "requested", label: "Awaiting approval" },
  approved: { state: "approved", label: "Approved" },
  grabbing: { state: "processing", label: "Sending" },
  grabbed: { state: "approved", label: "Sent to Whisparr" },
  rejected: { state: "declined", label: "Rejected by Whisparr" },
  failed: { state: "declined", label: "Failed" },
  unknown: { state: "paused", label: "Outcome unknown" },
  declined: { state: "declined", label: "Declined" },
  cancelled: { state: "cancelled", label: "Cancelled" },
};

/* The outcome line under a release row: what the state means for this
   release, one sentence per status. Whisparr's own words ride in the
   request's detail and show beside the line. */
const RELEASE_STATUS_LINES: Record<ReleaseRequestStatus, string> = {
  pending: "A moderator has to approve it before it is sent to Whisparr.",
  approved: "Approved. It is being sent to Whisparr.",
  grabbing: "Sending to Whisparr…",
  grabbed: "Sent to Whisparr. Whisparr accepted the release.",
  rejected: "Whisparr refused the release.",
  failed: "The send failed before Whisparr received it.",
  unknown: "The outcome is unknown. Whisparr may still have received it.",
  declined: "A moderator declined this request.",
  cancelled: "You cancelled this request.",
};

/* The same states worded for their target. Rows claimed for Transmission
   carry target "transmission"; absent target keeps the Whisparr wording
   (rows decided before the target existed). `rejected` means Whisparr
   refused, so only Whisparr rows ever show it. */
const RELEASE_STATUS_BADGE_TRANSMISSION: Partial<
  Record<ReleaseRequestStatus, { state: string; label: string }>
> = {
  pending: { state: "requested", label: "Awaiting approval" },
  approved: { state: "approved", label: "Approved" },
  grabbing: { state: "processing", label: "Sending" },
  grabbed: { state: "approved", label: "Sent to Transmission" },
  failed: { state: "declined", label: "Failed" },
  unknown: { state: "paused", label: "Outcome unknown" },
  declined: { state: "declined", label: "Declined" },
  cancelled: { state: "cancelled", label: "Cancelled" },
};

function releaseStatusLabel(
  status: ReleaseRequestStatus,
  target: ReleaseRequestView["target"],
): { state: string; label: string } {
  if (target === "transmission") {
    const override = RELEASE_STATUS_BADGE_TRANSMISSION[status];
    if (override) return override;
  }
  return RELEASE_STATUS_BADGE[status];
}

const RELEASE_STATUS_LINES_TRANSMISSION: Partial<
  Record<ReleaseRequestStatus, string>
> = {
  pending: "A moderator has to approve it before it is grabbed.",
  approved: "Approved. It is being grabbed.",
  grabbing: "Grabbing the release…",
  grabbed:
    "Sent to Transmission. The download runs in your download directory.",
  failed: "The send failed before Transmission received it.",
  unknown: "The outcome is unknown. Transmission may still have received it.",
};

function releaseStatusLine(
  status: ReleaseRequestStatus,
  target: ReleaseRequestView["target"],
): string {
  if (target === "transmission") {
    const override = RELEASE_STATUS_LINES_TRANSMISSION[status];
    if (override !== undefined) return override;
  }
  return RELEASE_STATUS_LINES[status];
}

/* The one live transfer line: Transmission's own view of the download, as
   recorded by listing. Present only when the server observed the torrent. */
const RELEASE_TRANSFER_TEXT: Record<
  Exclude<ReleaseTransferState, "downloading" | "error">,
  string
> = {
  queued: "Queued",
  checking: "Checking…",
  seeding: "Seeding",
  stopped: "Stopped",
};

function releaseTransferLine(transfer: ReleaseTransfer): string {
  if (transfer.state === "downloading")
    return `Downloading · ${transfer.percent}%`;
  if (transfer.state === "error")
    return `Transmission error: ${transfer.error ?? "reported an error"}`;
  return RELEASE_TRANSFER_TEXT[transfer.state];
}

/* Shared PATCH error wording lives in lib/decisions; this adds the ApiError
 * fallback for the codes it does not name. */
function releaseDecisionError(e: unknown): string {
  if (e instanceof ApiError) {
    const mapped = REQUEST_DECISION_ERRORS[e.code];
    if (mapped !== undefined) return mapped;
  }
  return messageOf(e);
}

/* ---------- One grab flow per surface ---------- */

/** One surface's grab flow, shared by its rows or tiles: the own-requests
 * map, the in-flight release key, per-release failures, and the one confirm
 * dialog the surface renders once. */
type ReleaseGrab = {
  /** Latest own request per release key; absent keys have no request. */
  own: Map<string, ReleaseRequestView>;
  /** The release key with a submit or check in flight; null when idle. */
  pendingKey: string | null;
  /** Submit/check failure per release key; cleared when that key starts a
   * new flight. */
  outcome: Map<string, string>;
  ask: (release: ReleaseView) => void;
  check: (request: ReleaseRequestView) => void;
  dialogEl: ReactNode;
};

/* One surface's grab plumbing: the own-requests read, the confirm dialog,
 * and the submit/check flights. `dep` is the surface's identity (the search
 * query, the rail's items), so a new surface answer re-reads server truth.
 * One hook per surface, many rows or tiles per hook: the callers render
 * their slice, while the hook owns the one confirm dialog and the one
 * flight at a time. */
function useReleaseGrab(dep: unknown): ReleaseGrab {
  const list = useApiGet<ReleaseRequestList>("/api/releases/requests", [dep], {
    fresh: true,
  });
  const { account } = useSession();

  // Latest own request per release key: the list may hold older settled
  // rows (rejected, cancelled) beside the current one.
  const own = useMemo(() => {
    const map = new Map<string, ReleaseRequestView>();
    for (const r of list.data?.requests ?? []) {
      const prev = map.get(r.releaseKey);
      if (
        prev === undefined ||
        r.createdAt > prev.createdAt ||
        (r.createdAt === prev.createdAt && r.id > prev.id)
      ) {
        map.set(r.releaseKey, r);
      }
    }
    return map;
  }, [list.data]);

  // An administrator, or an account with the auto-approve grant, is approved
  // at once (server rule); the dialog wording and the confirm label follow.
  const instant = account.role === "admin" || account.autoApprove;

  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  // The release parked in the confirm dialog. Cleared whenever the dialog
  // closes — confirm, "Not now", Esc — so a dismissed grab never leaves a
  // release marked busy.
  const [pending, setPending] = useState<ReleaseView | null>(null);
  // The release key with a submit or check in flight; one flight at a time.
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  // Submit/check failures per release key; a flight start drops its key's
  // entry, exactly like the per-row error it replaces.
  const [outcomes, setOutcomes] = useState<Map<string, string>>(new Map());

  const ask = useCallback((release: ReleaseView) => {
    setPending(release);
    dialogRef.current?.showModal();
  }, []);

  async function submit() {
    if (pendingKey !== null || pending === null) return;
    const releaseKey = pending.key;
    setPendingKey(releaseKey);
    setOutcomes((prev) => {
      const next = new Map(prev);
      next.delete(releaseKey);
      return next;
    });
    dialogRef.current?.close();
    try {
      await api<{ request: ReleaseRequestView }>("/api/releases/requests", {
        method: "POST",
        body: JSON.stringify({ releaseKey }),
      });
      list.reload(); // server truth, no optimism: the badge rides the reload
    } catch (e: unknown) {
      setOutcomes((prev) => new Map(prev).set(releaseKey, messageOf(e)));
    } finally {
      setPendingKey(null);
    }
  }

  async function check(request: ReleaseRequestView) {
    if (pendingKey !== null) return;
    const releaseKey = request.releaseKey;
    setPendingKey(releaseKey);
    setOutcomes((prev) => {
      const next = new Map(prev);
      next.delete(releaseKey);
      return next;
    });
    try {
      await api(`/api/releases/requests/${request.id}/check`, {
        method: "POST",
      });
      list.reload();
    } catch (e: unknown) {
      setOutcomes((prev) => new Map(prev).set(releaseKey, messageOf(e)));
    } finally {
      setPendingKey(null);
    }
  }

  const dialogEl = (
    <dialog ref={dialogRef} className="bulk-dialog" aria-labelledby={titleId}>
      <div className="p-5">
        <h3 id={titleId} className="font-semibold">
          Grab this release?
        </h3>
        {pending !== null && (
          <>
            <p className="mt-2 text-sm">{pending.title}</p>
            <p className="mt-2 text-sm text-muted">
              {instant
                ? "The release is grabbed as soon as you confirm."
                : "A moderator has to approve it before it is grabbed."}
            </p>
          </>
        )}
        <div className="mt-4 flex justify-end gap-2">
          <button
            type="button"
            className="btn"
            onClick={() => dialogRef.current?.close()}
          >
            Not now
          </button>
          <button
            type="button"
            className="btn btn-accent"
            disabled={pendingKey !== null}
            onClick={submit}
          >
            {instant ? "Grab release" : "Request release"}
          </button>
        </div>
      </div>
    </dialog>
  );

  return { own, pendingKey, outcome: outcomes, ask, check, dialogEl };
}

/* ---------- One release row ---------- */

function ReleaseRow({
  release,
  grabEnabled,
  request,
  grab,
}: {
  release: ReleaseView;
  grabEnabled: boolean;
  /** The account's latest request for this release; null when none. */
  request: ReleaseRequestView | null;
  /** The section's shared grab flow; the dialog lives on the section, the
   * row renders only its own slice of it. */
  grab: ReleaseGrab;
}) {
  // This row's slice of the shared flow: busy only while its own flight
  // runs, failed only when its own submit or check failed.
  const busy = grab.pendingKey === release.key;
  const error = grab.outcome.get(release.key) ?? null;

  // An active request holds the release — the same hold the server enforces
  // (one active intent per account per release), so Grab hides instead of
  // promising a second request the server would refuse.
  const held =
    request !== null &&
    (RELEASE_ACTIVE_STATUSES as readonly string[]).includes(request.status);

  const facts = [
    release.indexer,
    formatSize(release.size),
    release.seeders !== null
      ? `${NUM_FMT.format(release.seeders)} seeders` +
        (release.leechers !== null
          ? ` · ${NUM_FMT.format(release.leechers)} leechers`
          : "")
      : null,
    formatDate(release.publishDate),
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <div className="panel p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-2">
        <div className="min-w-0">
          {release.infoUrl ? (
            <a
              className="text-base font-medium"
              href={release.infoUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              {release.title}
            </a>
          ) : (
            <div className="text-base font-medium">{release.title}</div>
          )}
          <p className="mt-1 text-xs text-muted">{facts}</p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {request !== null && (
            <span
              className="chip state-badge"
              data-state={
                releaseStatusLabel(request.status, request.target).state
              }
            >
              {releaseStatusLabel(request.status, request.target).label}
            </span>
          )}
          {!held && (
            <button
              type="button"
              className="btn btn-accent"
              disabled={!grabEnabled || busy}
              onClick={() => grab.ask(release)}
            >
              Grab
            </button>
          )}
        </div>
      </div>
      {request !== null && (
        <>
          {request.detail && request.status !== "grabbed" ? (
            <p className="mt-2 text-sm text-muted">{request.detail}</p>
          ) : null}
          <p className="mt-2 text-sm text-muted" role="status">
            {releaseStatusLine(request.status, request.target)}
          </p>
          {request.transfer && (
            <p className="mt-2 text-sm text-muted" role="status">
              {releaseTransferLine(request.transfer)}
            </p>
          )}
          {request.status === "unknown" && (
            <button
              type="button"
              className="btn mt-2"
              disabled={busy}
              onClick={() => grab.check(request)}
            >
              Check status
            </button>
          )}
        </>
      )}
      {error !== null && (
        <p className="bulk-error mt-2 text-sm" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

/* ---------- Release tiles (the PornoLab Discover rail) ---------- */

/** One release tile's poster load (VELV-432). A failed load — a cold rail
 * can 500 the image proxy before its upstream cache warms — retries a few
 * times with a pause and a cache-buster instead of sticking on the letter
 * fallback until reload; the letter shows only after every retry failed.
 * A retry renders the busted plain src and drops srcSet: one fresh fetch,
 * not a ladder of stale candidates. */
function ReleaseTileImage({
  name,
  src,
  srcSet,
  sizes,
  className,
}: {
  name: string;
  src?: string;
  srcSet?: string;
  sizes?: string;
  className?: string;
}) {
  // The retry count belongs to one image ref: a new src starts at 0 even
  // while an old src's retry pause is still running (the rail's pending
  // reload can swap a tile's match mid-pause). Derived from the paired
  // state, so a late old-src timer bump cannot spend the new src's budget.
  const [load, setLoad] = useState({ src, attempt: 0 });
  const attempt = load.src === src ? load.attempt : 0;
  const retryTimer = useRef<number | null>(null);
  // A src swap or an unmount cancels the pending retry, so the next load
  // keeps its full budget (onError refuses a second pause while one runs).
  useEffect(() => {
    return () => {
      if (retryTimer.current !== null) {
        clearTimeout(retryTimer.current);
        retryTimer.current = null;
      }
    };
  }, [src]);
  if (!src || imageRetriesExhausted(attempt)) {
    return (
      <div className={`img-fallback ${className ?? ""}`} aria-hidden="true">
        {name.slice(0, 1).toUpperCase() || "·"}
      </div>
    );
  }
  return (
    <img
      // A remount per attempt, so the browser re-requests after an error
      // instead of keeping the failed element's state.
      key={attempt}
      src={retryImageSrc(src, attempt)}
      srcSet={attempt === 0 ? srcSet : undefined}
      sizes={attempt === 0 ? sizes : undefined}
      alt=""
      loading="lazy"
      decoding="async"
      onError={() => {
        // One pause per failure: engines can fire error twice for one
        // load (a lazy image re-entering the viewport), and a second
        // timer here would spend two attempts at once.
        if (retryTimer.current !== null) return;
        retryTimer.current = window.setTimeout(() => {
          retryTimer.current = null;
          setLoad({ src, attempt: attempt + 1 });
        }, IMAGE_RETRY_PAUSE_MS);
      }}
      className={className}
    />
  );
}

/** One tile's art frame, honest by construction: a catalog poster only when
 * the release matched a title with a real poster URL, the release's own
 * cached topic screenshot under a "Screenshot" label when there is none,
 * and plain text when there is nothing to show. releaseArtTier owns the
 * decision; this only renders the tier it names. */
function ReleaseTileArt({
  tile,
  onOpen,
}: {
  tile: ReleaseTile;
  onOpen: (r: CatalogReference) => void;
}) {
  const { release, match } = tile;
  const tier = releaseArtTier(tile);
  // A match with an empty imageUrl falls through to a lower tier, so the
  // match frame renders only when a real poster sits behind it.
  if (tier === "poster" && match !== undefined) {
    return (
      <a
        href={detailHref(match.reference)}
        className="discovery-release-art media-card"
        onClick={spaClick(() => onOpen(match.reference))}
        aria-label={`${match.title}; open catalog details`}
      >
        <ReleaseTileImage
          name={match.title}
          src={imgSrc(match.imageUrl)}
          srcSet={artSrcSet(match.imageUrl)}
          sizes="160px"
          className="discovery-release-poster"
        />
      </a>
    );
  }
  if (tier === "screenshot") {
    const shot = tile.screenshot;
    const art = (
      <>
        <ReleaseTileImage
          name={release.title}
          src={shot ? `${shot}?w=400` : undefined}
          srcSet={
            shot
              ? `${shot}?w=200 200w, ${shot}?w=400 400w, ${shot}?w=600 600w`
              : undefined
          }
          sizes="160px"
          className="discovery-release-poster"
        />
        <span className="discovery-release-art-tag">Screenshot</span>
      </>
    );
    // The screenshot links to the release's own topic; without a topic URL
    // the frame stays a labelled image, not a link to nowhere.
    return release.infoUrl !== null ? (
      <a
        href={release.infoUrl}
        target="_blank"
        rel="noopener noreferrer"
        className="discovery-release-art"
        aria-label={`${release.title}; open the PornoLab topic`}
      >
        {art}
      </a>
    ) : (
      <div
        className="discovery-release-art"
        role="img"
        aria-label={`${release.title}; screenshot`}
      >
        {art}
      </div>
    );
  }
  return (
    <div className="discovery-release-plain">
      <span className="discovery-release-plain-title">{release.title}</span>
    </div>
  );
}

function ReleaseTileCard({
  tile,
  grabEnabled,
  grab,
  onOpen,
}: {
  tile: ReleaseTile;
  grabEnabled: boolean;
  grab: ReleaseGrab;
  onOpen: (r: CatalogReference) => void;
}) {
  const { release } = tile;
  const tier = releaseArtTier(tile);
  const request = grab.own.get(release.key) ?? null;
  // This tile's slice of the shared flow: busy only while its own flight
  // runs, failed only when its own submit or check failed.
  const busy = grab.pendingKey === release.key;
  const outcome = grab.outcome.get(release.key);

  // An active request holds the release — the same hold the server enforces
  // (one active intent per account per release), so Grab hides instead of
  // promising a second request the server would refuse.
  const held =
    request !== null &&
    (RELEASE_ACTIVE_STATUSES as readonly string[]).includes(request.status);

  // The badge speaks the target's wording, like the status line below: a
  // Transmission grab says "Sent to Transmission", not the Whisparr text.
  const badge =
    request !== null
      ? releaseStatusLabel(request.status, request.target)
      : null;

  const meta = [
    formatSize(release.size),
    release.seeders !== null
      ? `${NUM_FMT.format(release.seeders)} seeders`
      : null,
    formatDate(release.publishDate),
  ]
    .filter(Boolean)
    .join(" · ");

  // The note is this tile's flight failure, else the request's own outcome
  // words; a grabbed release with no failure says nothing.
  const note =
    outcome ??
    (request !== null && request.detail && request.status !== "grabbed"
      ? request.detail
      : null);

  return (
    <div className="discovery-tile discovery-tile-release">
      <ReleaseTileArt tile={tile} onOpen={onOpen} />
      <div className="discovery-release-info">
        {/* The plain tile already shows the title in its frame; the poster
            and screenshot frames repeat it here, where the full text sits
            in the attr. */}
        {tier !== "text" && (
          <span className="discovery-release-name" title={release.title}>
            {release.title}
          </span>
        )}
        <span className="discovery-release-meta">{meta}</span>
      </div>
      <div className="discovery-release-actions">
        {badge !== null && (
          <span className="state-badge" data-state={badge.state}>
            {badge.label}
          </span>
        )}
        {request !== null && request.status === "unknown" && (
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={() => grab.check(request)}
          >
            Check status
          </button>
        )}
        {!held && (
          <button
            type="button"
            className="btn btn-accent"
            disabled={!grabEnabled || busy}
            aria-busy={busy || undefined}
            onClick={() => grab.ask(release)}
          >
            Grab
          </button>
        )}
      </div>
      {note !== null && (
        <p
          className="discovery-release-note"
          role={outcome !== undefined ? "alert" : "status"}
        >
          {note}
        </p>
      )}
      {request !== null && (
        <>
          <p className="discovery-release-note" role="status">
            {releaseStatusLine(request.status, request.target)}
          </p>
          {request.transfer && (
            <p className="discovery-release-note" role="status">
              {releaseTransferLine(request.transfer)}
            </p>
          )}
        </>
      )}
    </div>
  );
}

/** The releases rail's tiles: one grab flow for the whole rail (one confirm
 * dialog, one flight at a time), keyed on the items the shelf shipped, so a
 * reloaded shelf re-reads server truth. Renders the tiles and the dialog
 * only — the rail container lives in discover.tsx. */
export function ReleaseTiles({
  items,
  grabEnabled,
  onOpen,
}: {
  items: ReleaseTile[];
  grabEnabled: boolean;
  onOpen: (r: CatalogReference) => void;
}) {
  const grab = useReleaseGrab(items);
  return (
    <>
      {items.map((tile) => (
        <ReleaseTileCard
          key={tile.release.key}
          tile={tile}
          grabEnabled={grabEnabled}
          grab={grab}
          onOpen={onOpen}
        />
      ))}
      {grab.dialogEl}
    </>
  );
}

/* ---------- The Releases section under the catalog results ---------- */

/* Elapsed whole seconds while `active` holds, reset when `resetKey` changes
   (a new query restarts the wait). The Prowlarr fan-out can hold the section
   for up to 30 s (SEARCH_TIMEOUT_MS in src/server/prowlarr.ts); a static
   status line reads as stuck, so the line counts seconds once it runs long. */
function useElapsedSeconds(active: boolean, resetKey: string): number {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    if (!active) return;
    setSeconds(0);
    const startedAt = Date.now();
    const timer = setInterval(() => {
      setSeconds(Math.floor((Date.now() - startedAt) / 1000));
    }, 1000);
    return () => clearInterval(timer);
  }, [active, resetKey]);
  return seconds;
}

// The counter appears only once the wait is clearly long, not on every blip.
const ELAPSED_SHOWN_FROM_S = 5;

export function ReleasesSection({ query }: { query: string }) {
  const headingId = useId();
  const search = useApiGet<ReleaseSearchResponse>(
    `/api/releases?q=${encodeURIComponent(query)}`,
    [query],
    { fresh: true },
  );
  // The grab flow: the own-requests read, the confirm dialog, the flights.
  // Reloaded after every action — server truth.
  const grab = useReleaseGrab(query);

  // The search is in flight while it has neither data nor an error — the
  // only render the user sees for up to 30 s on a slow indexer fleet.
  const searching = search.error === null && search.data === null;
  const elapsed = useElapsedSeconds(searching, query);

  // Without Prowlarr the section does not exist — not even an empty state.
  if (search.data?.configured === false) return null;

  const data = search.data;
  const releases = data?.releases ?? [];
  const grabEnabled = data?.grabEnabled === true;
  const truncated = data?.truncated === true;

  return (
    <section
      aria-labelledby={headingId}
      className="search-section mt-10 first:mt-0"
    >
      <h3 id={headingId} className="text-lg font-semibold tracking-tight">
        Releases
      </h3>
      <p className="mt-1 text-xs text-muted">
        Torrent and usenet results from Prowlarr — separate from the catalogs
        above. A grab goes to Transmission when it is configured; otherwise it
        is sent to Whisparr, which accepts only releases matching a movie
        already in its library.
      </p>
      {search.error !== null ? (
        <ErrorPanel
          title="Releases unavailable"
          message={search.error}
          onRetry={search.reload}
        />
      ) : data === null ? (
        <p className="mt-3 text-sm text-muted" role="status">
          Searching your indexers…
          {elapsed >= ELAPSED_SHOWN_FROM_S ? ` ${elapsed} s` : ""}
        </p>
      ) : (
        <>
          {!grabEnabled && (
            <p className="mt-3 text-sm text-muted" role="note">
              No grab target is set up, so Grab is off. An administrator can
              configure Transmission or Whisparr delivery in Settings.
            </p>
          )}
          {releases.length === 0 ? (
            <div className="panel p-4 text-sm text-muted">
              No releases found for “{query}”.
            </div>
          ) : (
            <div className="mt-3 grid gap-3">
              {releases.map((rel) => (
                <ReleaseRow
                  key={rel.key}
                  release={rel}
                  grabEnabled={grabEnabled}
                  request={grab.own.get(rel.key) ?? null}
                  grab={grab}
                />
              ))}
            </div>
          )}
          {truncated && releases.length > 0 && (
            <p className="mt-2 text-xs text-muted">
              Showing the {NUM_FMT.format(releases.length)} best-seeded results.
              Narrow the search to see others.
            </p>
          )}
          {grab.dialogEl}
        </>
      )}
    </section>
  );
}

/* ---------- Release requests panel (foot of the Requests view) ---------- */

function ReleaseRequestRow({
  r,
  staff,
  mine,
  busy,
  onDecide,
  onCheck,
  rowError,
}: {
  r: ReleaseRequestView;
  staff: boolean;
  mine: boolean;
  busy: boolean;
  onDecide: (
    id: string,
    decision: "approved" | "declined" | "cancelled",
  ) => void;
  onCheck: (id: string) => void;
  rowError: { id: string; message: string } | null;
}) {
  const cancelRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const badge = releaseStatusLabel(r.status, r.target);
  const facts = [
    r.indexer,
    formatSize(r.size),
    // Staff see everyone's rows; the requester's name separates them.
    staff && r.requestedBy ? `requested by ${r.requestedBy}` : null,
    formatDate(r.createdAt),
  ]
    .filter(Boolean)
    .join(" · ");
  // Staff decide any pending row; approving an approved row re-runs a send
  // that was held back. The owner cancels their own pending or approved one.
  const canDecide =
    staff && (r.status === "pending" || r.status === "approved");
  const canCancel = mine && (r.status === "pending" || r.status === "approved");
  const canCheck = (mine || staff) && r.status === "unknown";
  return (
    <li className="panel p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-2">
        <div className="min-w-0">
          <div className="text-base font-medium">{r.title}</div>
          <p className="mt-1 text-xs text-muted">{facts}</p>
        </div>
        <span className="chip state-badge" data-state={badge.state}>
          {badge.label}
        </span>
      </div>
      {r.detail && r.status !== "grabbed" ? (
        <p className="mt-2 text-sm text-muted">{r.detail}</p>
      ) : null}
      {r.transfer && (
        <p className="mt-2 text-sm text-muted" role="status">
          {releaseTransferLine(r.transfer)}
        </p>
      )}
      {(canDecide || canCancel || canCheck) && (
        <div className="mt-3 flex flex-wrap gap-2">
          {staff && r.status === "pending" && (
            <>
              <button
                type="button"
                className="btn btn-accent"
                disabled={busy}
                onClick={() => onDecide(r.id, "approved")}
              >
                Approve
              </button>
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => onDecide(r.id, "declined")}
              >
                Decline
              </button>
            </>
          )}
          {staff && r.status === "approved" && (
            <button
              type="button"
              className="btn btn-accent"
              disabled={busy}
              onClick={() => onDecide(r.id, "approved")}
            >
              Send
            </button>
          )}
          {canCheck && (
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() => onCheck(r.id)}
            >
              Check status
            </button>
          )}
        </div>
      )}
      {/* Cancel sits apart from Approve/Decline (settings-destructive-row) so
          a mis-tap near the primary decision cannot cancel the request. */}
      {canCancel && (
        <div className="settings-destructive-row">
          <button
            type="button"
            className="btn btn-danger"
            disabled={busy}
            onClick={() => cancelRef.current?.showModal()}
          >
            Cancel request
          </button>
          <dialog
            ref={cancelRef}
            className="bulk-dialog"
            aria-labelledby={titleId}
          >
            <div className="p-5">
              <h3 id={titleId} className="font-semibold">
                Cancel “{r.title}”?
              </h3>
              <p className="mt-2 text-sm text-muted">
                Cancelling withdraws this request. A release the target already
                received is not taken back.
              </p>
              <div className="mt-4 flex justify-end gap-2">
                <button
                  type="button"
                  className="btn"
                  onClick={() => cancelRef.current?.close()}
                >
                  Keep request
                </button>
                <button
                  type="button"
                  className="btn btn-danger"
                  disabled={busy}
                  onClick={() => {
                    cancelRef.current?.close();
                    onDecide(r.id, "cancelled");
                  }}
                >
                  Cancel request
                </button>
              </div>
            </div>
          </dialog>
        </div>
      )}
      {rowError !== null && rowError.id === r.id && (
        <p className="bulk-error mt-2 text-sm" role="alert">
          {rowError.message}
        </p>
      )}
    </li>
  );
}

export function ReleaseRequestsPanel() {
  const { account } = useSession();
  const headingId = useId();
  const staff = account.role === "admin" || account.role === "moderator";
  const list = useApiGet<ReleaseRequestList>(
    `/api/releases/requests?scope=${staff ? "all" : "mine"}`,
    [staff],
    { fresh: true },
  );
  const [busyId, setBusyId] = useState<string | null>(null);
  const busyRef = useRef(false);
  const [rowError, setRowError] = useState<{
    id: string;
    message: string;
  } | null>(null);

  const decide = useCallback(
    async (id: string, decision: "approved" | "declined" | "cancelled") => {
      if (busyRef.current) return; // belt for same-tick double clicks
      busyRef.current = true;
      setBusyId(id);
      setRowError(null);
      try {
        await api(`/api/releases/requests/${id}`, {
          method: "PATCH",
          body: JSON.stringify({ decision }),
        });
        list.reload(); // re-read; server truth, no optimism
      } catch (e: unknown) {
        setRowError({ id, message: releaseDecisionError(e) });
      } finally {
        busyRef.current = false;
        setBusyId(null);
      }
    },
    [list.reload],
  );

  const check = useCallback(
    async (id: string) => {
      if (busyRef.current) return;
      busyRef.current = true;
      setBusyId(id);
      setRowError(null);
      try {
        await api(`/api/releases/requests/${id}/check`, { method: "POST" });
        list.reload();
      } catch (e: unknown) {
        setRowError({ id, message: releaseDecisionError(e) });
      } finally {
        busyRef.current = false;
        setBusyId(null);
      }
    },
    [list.reload],
  );

  const requests = list.data?.requests ?? [];

  // No requests and no failure: no panel — the title requests own the view.
  if (list.error === null && requests.length === 0) return null;

  return (
    <section aria-labelledby={headingId} className="mt-10">
      <h2 id={headingId} className="text-lg font-semibold tracking-tight">
        Release requests
      </h2>
      <p className="mt-1 text-xs text-muted">
        Prowlarr releases sent to their configured target. Separate from title
        requests above.
      </p>
      {list.error !== null ? (
        <ErrorPanel
          title="Release requests unavailable"
          message={list.error}
          onRetry={list.reload}
        />
      ) : (
        <ul className="mt-3 grid gap-3">
          {requests.map((r) => (
            <ReleaseRequestRow
              key={r.id}
              r={r}
              staff={staff}
              // Scope "all" marks each row's requester; scope "mine" returns
              // only own rows and omits the field.
              mine={
                r.requestedById === undefined || r.requestedById === account.id
              }
              busy={busyId !== null}
              onDecide={decide}
              onCheck={check}
              rowError={rowError}
            />
          ))}
        </ul>
      )}
    </section>
  );
}
