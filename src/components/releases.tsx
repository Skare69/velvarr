"use client";

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  ApiError,
  api,
  ErrorPanel,
  messageOf,
  useApiGet,
  useSession,
} from "./shared.tsx";
import { REQUEST_DECISION_ERRORS } from "../lib/decisions.ts";
import {
  RELEASE_ACTIVE_STATUSES,
  type ReleaseRequestList,
  type ReleaseRequestStatus,
  type ReleaseRequestView,
  type ReleaseSearchResponse,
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

/* Shared PATCH error wording lives in lib/decisions; this adds the ApiError
 * fallback for the codes it does not name. */
function releaseDecisionError(e: unknown): string {
  if (e instanceof ApiError) {
    const mapped = REQUEST_DECISION_ERRORS[e.code];
    if (mapped !== undefined) return mapped;
  }
  return messageOf(e);
}

/* ---------- One release row ---------- */

function ReleaseRow({
  release,
  grabEnabled,
  instant,
  request,
  reloadRequests,
}: {
  release: ReleaseView;
  grabEnabled: boolean;
  /** Admin or auto-approve grant: Whisparr receives the grab at once. */
  instant: boolean;
  /** The account's latest request for this release; null when none. */
  request: ReleaseRequestView | null;
  reloadRequests: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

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

  async function submit() {
    if (busy) return;
    setBusy(true);
    setError(null);
    dialogRef.current?.close();
    try {
      await api<{ request: ReleaseRequestView }>("/api/releases/requests", {
        method: "POST",
        body: JSON.stringify({ releaseKey: release.key }),
      });
      reloadRequests(); // server truth, no optimism: the badge rides the reload
    } catch (e: unknown) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

  async function checkStatus() {
    if (busy || request === null) return;
    setBusy(true);
    setError(null);
    try {
      await api(`/api/releases/requests/${request.id}/check`, {
        method: "POST",
      });
      reloadRequests();
    } catch (e: unknown) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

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
              data-state={RELEASE_STATUS_BADGE[request.status].state}
            >
              {RELEASE_STATUS_BADGE[request.status].label}
            </span>
          )}
          {!held && (
            <button
              type="button"
              className="btn btn-accent"
              disabled={!grabEnabled || busy}
              onClick={() => dialogRef.current?.showModal()}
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
            {RELEASE_STATUS_LINES[request.status]}
          </p>
          {request.status === "unknown" && (
            <button
              type="button"
              className="btn mt-2"
              disabled={busy}
              onClick={checkStatus}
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
      <dialog ref={dialogRef} className="bulk-dialog" aria-labelledby={titleId}>
        <div className="p-5">
          <h3 id={titleId} className="font-semibold">
            Grab this release?
          </h3>
          <p className="mt-2 text-sm">{release.title}</p>
          <p className="mt-2 text-sm text-muted">
            {instant
              ? "It is sent to Whisparr now. Whisparr may still refuse it if no matching title is in its library."
              : "A moderator has to approve it before it is sent to Whisparr."}
          </p>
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
              disabled={busy}
              onClick={submit}
            >
              {instant ? "Grab release" : "Request release"}
            </button>
          </div>
        </div>
      </dialog>
    </div>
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
  const { account } = useSession();
  const headingId = useId();
  const search = useApiGet<ReleaseSearchResponse>(
    `/api/releases?q=${encodeURIComponent(query)}`,
    [query],
    { fresh: true },
  );
  // The account's own requests: the badge and outcome line per row, and the
  // hold that hides Grab. Reloaded after every action — server truth.
  const requests = useApiGet<ReleaseRequestList>(
    "/api/releases/requests",
    [query],
    { fresh: true },
  );

  // The search is in flight while it has neither data nor an error — the
  // only render the user sees for up to 30 s on a slow indexer fleet.
  const searching = search.error === null && search.data === null;
  const elapsed = useElapsedSeconds(searching, query);

  // An administrator, or an account with the auto-approve grant, is approved
  // at once (server rule); the dialog wording and the confirm label follow.
  const instant = account.role === "admin" || account.autoApprove;

  // Latest own request per release key: the list may hold older settled rows
  // (rejected, cancelled) beside the current one.
  const requestMap = useMemo(() => {
    const map = new Map<string, ReleaseRequestView>();
    for (const r of requests.data?.requests ?? []) {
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
  }, [requests.data]);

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
        above. Whisparr accepts a grab only when the release title matches a
        movie already in its library.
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
              Whisparr is not set up to receive releases, so Grab is off. An
              administrator can enable delivery in Settings.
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
                  instant={instant}
                  request={requestMap.get(rel.key) ?? null}
                  reloadRequests={requests.reload}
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
  const badge = RELEASE_STATUS_BADGE[r.status];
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
                Cancelling withdraws this request. A release Whisparr already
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
        Prowlarr releases sent to Whisparr. Separate from title requests above.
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
