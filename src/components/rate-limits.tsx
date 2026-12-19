"use client";

/*
 * Settings → Rate limits: a read-only view of Velvarr's own upstream
 * dispatch budgets and the recent upstream calls that were throttled, failed
 * or slow. Polls while its tab is open and the browser tab is visible.
 */

import { useEffect, useState } from "react";
import {
  RATE_LIMIT_EVENT_CAP,
  type RateLimitBudget,
  type RateLimitsSnapshot,
  type UpstreamActivity,
  type UpstreamActivityService,
  type UpstreamEvent,
  type UpstreamEventKind,
} from "../lib/contracts.ts";
import { ApiError, api, ErrorPanel, messageOf } from "./shared.tsx";
import { SettingsServiceHeading } from "./settings-service.tsx";

const PATH = "/api/admin/rate-limits";
const POLL_MS = 5000;

const SERVICE_LABELS: Record<UpstreamActivityService, string> = {
  tpdb: "TPDB",
  stashdb: "StashDB",
  whisparr: "Whisparr",
  prowlarr: "Prowlarr",
  jellyfin: "Jellyfin",
};

const KIND_LABELS: Record<UpstreamEventKind, string> = {
  throttled: "Throttled by Velvarr",
  provider_429: "Provider answered 429",
  failed: "Failed",
  slow: "Slow",
};

const count = new Intl.NumberFormat();
const seconds = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });

/** Whole seconds, rounded up so a pending wait never reads "0 s". */
function countdown(ms: number): string {
  const s = Math.ceil(ms / 1000);
  if (s < 60) return `${s} s`;
  return `${Math.floor(s / 60)} min ${s % 60} s`;
}

type Received = { data: RateLimitsSnapshot; receivedAt: number };

export function RateLimitsSettings({
  active,
  onForbidden,
}: {
  active: boolean;
  onForbidden: () => void;
}) {
  const [snapshot, setSnapshot] = useState<Received | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [retry, setRetry] = useState(0);

  // One request at a time: the next poll is scheduled only after the last
  // one settled, and leaving the tab aborts the request in flight.
  useEffect(() => {
    if (!active) return;
    const abort = new AbortController();
    let timer: number | undefined;
    let inFlight = false;
    const poll = async () => {
      if (inFlight || document.visibilityState !== "visible") return;
      inFlight = true;
      window.clearTimeout(timer);
      try {
        const data = await api<RateLimitsSnapshot>(PATH, {
          signal: abort.signal,
        });
        if (abort.signal.aborted) return;
        const receivedAt = Date.now();
        setSnapshot({ data, receivedAt });
        setNow(receivedAt);
        setError(null);
      } catch (e) {
        if (abort.signal.aborted) return;
        if (e instanceof ApiError && e.status === 403) {
          onForbidden();
          return;
        }
        setError(messageOf(e));
      } finally {
        inFlight = false;
      }
      if (document.visibilityState === "visible")
        timer = window.setTimeout(() => void poll(), POLL_MS);
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") void poll();
      else window.clearTimeout(timer);
    };
    void poll();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      abort.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [active, onForbidden, retry]);

  const hasData = snapshot !== null;
  useEffect(() => {
    if (!active || !hasData) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [active, hasData]);

  // Server durations count down locally between polls.
  const left = (serverMs: number) =>
    snapshot === null ? 0 : Math.max(0, serverMs - (now - snapshot.receivedAt));

  return (
    <>
      <section className="panel p-5" aria-labelledby="rate-limits-heading">
        <SettingsServiceHeading
          id="rate-limits-heading"
          title="Rate limits"
          description="What Velvarr sends to the metadata providers and your services, and what went wrong."
        />
        <div className="rate-limits-intro">
          <p>
            The budgets below are Velvarr&apos;s own limits for this server
            process. Other apps or Velvarr instances that use the same TPDB or
            StashDB account also draw on the provider&apos;s quota, so a
            provider can answer 429 before Velvarr&apos;s budget is full. Custom
            TPDB base URLs and private Stash-Box instances have no Velvarr
            budget.
          </p>
          <p>
            Activity covers TPDB, StashDB, Whisparr, Prowlarr and Jellyfin
            calls. Transmission and Discord are not covered.
          </p>
        </div>
        {snapshot && (
          <p className="rate-limits-status" aria-live="polite">
            Updates every 5 seconds. Last update{" "}
            {new Date(snapshot.receivedAt).toLocaleTimeString()}.
            {error && (
              <span className="rate-limits-poll-error">
                {" "}
                Update failed: {error}
              </span>
            )}
          </p>
        )}
      </section>
      {snapshot === null ? (
        error ? (
          <ErrorPanel
            title="Rate limits read failed"
            message={error}
            onRetry={() => {
              setError(null);
              setRetry((n) => n + 1);
            }}
          />
        ) : (
          <p className="delayed-reveal text-sm text-muted" role="status">
            Loading rate limits…
          </p>
        )
      ) : (
        <>
          <section
            className="rate-limits-budgets"
            aria-labelledby="rate-limits-budgets-heading"
          >
            <h2 id="rate-limits-budgets-heading">Velvarr budgets</h2>
            <div className="rate-limits-budget-grid">
              {snapshot.data.budgets.map((b) => (
                <BudgetCard key={b.id} budget={b} left={left} />
              ))}
            </div>
          </section>
          <section
            className="panel p-5"
            aria-labelledby="rate-limits-activity-heading"
          >
            <SettingsServiceHeading
              id="rate-limits-activity-heading"
              title="Upstream activity"
              description={`The last ${RATE_LIMIT_EVENT_CAP} throttled, failed or slow calls per service, and totals since the server started. Slow means a successful call that took at least ${seconds.format(snapshot.data.slowMs / 1000)} s.`}
            />
            {snapshot.data.activity.map((a) => (
              <ServiceActivity key={a.service} activity={a} />
            ))}
          </section>
        </>
      )}
    </>
  );
}

function BudgetCard({
  budget,
  left,
}: {
  budget: RateLimitBudget;
  left: (serverMs: number) => number;
}) {
  const headingId = `rate-limits-budget-${budget.id}`;
  const pause = left(budget.pauseMs);
  // A slot is free only once every full window has freed one.
  const fullWaits = budget.windows
    .filter((w) => w.used >= w.limit)
    .map((w) => left(w.nextFreeInMs ?? 0));
  const nextSlot = Math.max(0, ...fullWaits);
  const [state, chip] =
    pause > 0
      ? ["paused", `Paused by provider · ${countdown(pause)}`]
      : nextSlot > 0
        ? ["full", `Full · next slot in ${countdown(nextSlot)}`]
        : ["available", "Available"];
  const chipClass =
    state === "paused"
      ? "is-error"
      : state === "full"
        ? "rate-limits-full"
        : "is-ok";
  return (
    <article
      className="panel p-5 rate-limits-budget"
      aria-labelledby={headingId}
      data-state={state}
    >
      <div className="settings-title-row">
        <h3 id={headingId}>{budget.label}</h3>
        <span className={"connection-state " + chipClass}>{chip}</span>
      </div>
      <p className="rate-limits-hosts">{budget.hosts.join(", ")}</p>
      <ul className="rate-limits-windows">
        {budget.windows.map((w) => {
          const usage = `${count.format(w.used)} of ${count.format(w.limit)} per ${w.window}`;
          return (
            <li key={w.windowMs}>
              <div className="rate-limits-window-line">
                <span>{usage}</span>
                {w.used > 0 && w.nextFreeInMs !== null && (
                  <span className="rate-limits-frees">
                    oldest frees in {countdown(left(w.nextFreeInMs))}
                  </span>
                )}
              </div>
              <meter
                className="rate-limits-meter"
                min={0}
                max={w.limit}
                value={w.used}
                aria-label={`${budget.label}: ${usage}`}
                data-full={w.used >= w.limit ? "" : undefined}
              />
            </li>
          );
        })}
      </ul>
      <p className="rate-limits-wait">
        {budget.waitMs > 0
          ? `Waits up to ${seconds.format(budget.waitMs / 1000)} s for a free slot before refusing.`
          : "Refuses at once when full (the request fails with upstream_rate_limited)."}
      </p>
    </article>
  );
}

function ServiceActivity({ activity }: { activity: UpstreamActivity }) {
  const label = SERVICE_LABELS[activity.service];
  const headingId = `rate-limits-service-${activity.service}`;
  const t = activity.totals;
  return (
    <section className="rate-limits-service" aria-labelledby={headingId}>
      <h3 id={headingId}>{label}</h3>
      <p className="rate-limits-totals">
        {count.format(t.calls)} calls · {count.format(t.throttled)} throttled ·{" "}
        {count.format(t.provider429)} answered 429 · {count.format(t.failed)}{" "}
        failed · {count.format(t.slow)} slow (since the server started)
      </p>
      {activity.recent.length === 0 ? (
        <p className="rate-limits-empty">
          No throttled, failed or slow calls since the server started.
        </p>
      ) : (
        <div
          className="rate-limits-table-wrap"
          role="region"
          aria-label={`Recent ${label} calls`}
          tabIndex={0}
        >
          <table className="rate-limits-table">
            <caption>
              Recent {label} calls, newest first (at most {RATE_LIMIT_EVENT_CAP}
              )
            </caption>
            <thead>
              <tr>
                <th scope="col">Time</th>
                <th scope="col">Kind</th>
                <th scope="col">Request</th>
                <th scope="col">Duration</th>
                <th scope="col">Status</th>
                <th scope="col">Message</th>
              </tr>
            </thead>
            <tbody>
              {activity.recent.map((e, i) => (
                <EventRow key={`${e.at}-${i}`} event={e} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function EventRow({ event }: { event: UpstreamEvent }) {
  const status = [
    event.upstreamStatus !== null ? String(event.upstreamStatus) : null,
    event.code,
  ]
    .filter((s): s is string => s !== null)
    .join(" · ");
  return (
    <tr>
      <td className="rate-limits-nowrap">
        {new Date(event.at).toLocaleTimeString()}
      </td>
      <td className="rate-limits-kind" data-kind={event.kind}>
        {KIND_LABELS[event.kind]}
      </td>
      <td className="rate-limits-request font-mono">
        {event.method} {event.path}
      </td>
      <td className="rate-limits-nowrap">
        {event.durationMs < 1000
          ? `${count.format(event.durationMs)} ms`
          : `${(event.durationMs / 1000).toFixed(1)} s`}
      </td>
      <td>{status || "—"}</td>
      <td>{event.message ?? "—"}</td>
    </tr>
  );
}
