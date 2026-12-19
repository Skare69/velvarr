// Pure classification and bounded log of upstream calls for the rate-limit
// dashboard (GET /api/admin/rate-limits). src/server/http.ts times each
// requestBounded call and records its outcome here; this module holds no
// state of its own and imports no server code.

import {
  RATE_LIMIT_EVENT_CAP,
  type UpstreamEvent,
  type UpstreamEventKind,
  type UpstreamTotals,
} from "./contracts.ts";

/** A successful upstream call at or above this duration is logged as slow. */
export const SLOW_UPSTREAM_MS = 5_000;

/** Precedence: a provider 429 wins over the code it maps to (TPDB's 429 is
 * upstream_rate_limited too); upstream_rate_limited without an upstream
 * status is Velvarr's own gate or Retry-After pause refusing before
 * dispatch; any other error failed; a success is only notable when slow. */
export function classifyUpstreamCall(input: {
  error: { code: string; upstreamStatus?: number } | null;
  durationMs: number;
  slowMs: number;
}): UpstreamEventKind | null {
  const { error, durationMs, slowMs } = input;
  if (error) {
    if (error.upstreamStatus === 429) return "provider_429";
    if (
      error.code === "upstream_rate_limited" &&
      error.upstreamStatus === undefined
    )
      return "throttled";
    return "failed";
  }
  return durationMs >= slowMs ? "slow" : null;
}

export type UpstreamActivityLog = {
  totals: UpstreamTotals;
  /** Newest first, at most the record cap. */
  recent: UpstreamEvent[];
};

export function emptyUpstreamActivityLog(): UpstreamActivityLog {
  return {
    totals: { calls: 0, throttled: 0, provider429: 0, failed: 0, slow: 0 },
    recent: [],
  };
}

const TOTAL_KEY: Record<UpstreamEventKind, keyof UpstreamTotals> = {
  throttled: "throttled",
  provider_429: "provider429",
  failed: "failed",
  slow: "slow",
};

/** Counts every call; a classified call also lands in `recent`. Mutates
 * `log` in place, so a log shared across module copies stays one log. */
export function recordUpstreamCall(
  log: UpstreamActivityLog,
  kind: UpstreamEventKind | null,
  event: Omit<UpstreamEvent, "kind">,
  cap: number = RATE_LIMIT_EVENT_CAP,
): void {
  log.totals.calls += 1;
  if (kind === null) return;
  log.totals[TOTAL_KEY[kind]] += 1;
  log.recent.unshift({ kind, ...event });
  if (log.recent.length > cap) log.recent.length = cap;
}
