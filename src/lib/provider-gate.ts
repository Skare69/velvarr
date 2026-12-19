// Pure provider rate-limit decision logic, under the mutation gate via the
// src/lib glob: the dispatch budgets of the public metadata providers, their
// sliding windows plus a shareable Retry-After cooldown, and the strict
// HTTP-date and Retry-After parsers. The network glue and the process-wide
// gate registry stay in src/server/http.ts, the only caller. This module
// must not import
// ./server/http.ts (http.ts imports it), so a refusal is reported through the
// injected fail callback: plain data in, and http.ts throws its own AppError
// from it.

import type { RateLimitWindow } from "./contracts.ts";

/** Dispatch budgets for the public metadata providers. StashDB's API rules
 * require the 60-per-minute cap. TPDB announced (Discord, 2026-12-06) 120
 * requests per minute per user plus a Cloudflare limit of 20 requests per
 * 10 seconds of unstated scope; Velvarr keeps its conservative 60 per
 * minute and adds the 20-per-10-seconds window, and honors TPDB's 429
 * Retry-After. Custom TPDB_BASE_URL hosts and private Stash-Box instances
 * keep their own policy. */
export type RateWindow = { limit: number; windowMs: number; window: string };

export type ProviderBudget = {
  name: string;
  windows: readonly RateWindow[];
  honorRetryAfter?: boolean;
};

export const PROVIDER_BUDGETS: Record<string, ProviderBudget> = {
  "api.theporndb.net": {
    name: "TPDB",
    windows: [
      { limit: 60, windowMs: 60_000, window: "minute" },
      { limit: 20, windowMs: 10_000, window: "10 seconds" },
    ],
    honorRetryAfter: true,
  },
  "stashdb.org": {
    name: "StashDB",
    windows: [{ limit: 60, windowMs: 60_000, window: "minute" }],
  },
};

const WEEKDAYS = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
];
const MONTHS = "jan feb mar apr may jun jul aug sep oct nov dec".split(" ");

/** The three HTTP-date forms (RFC 9110 §5.6.7), always UTC, as epoch ms; NaN
 * for anything else. Date.parse is too lenient: it reads local time, takes
 * dates without a weekday, and rolls Feb 31 into March. An impossible date
 * or a weekday that does not match the date is invalid. */
export function parseHttpDate(text: string, nowMs: number): number {
  const m =
    // IMF-fixdate: Sun, 06 Nov 1994 08:49:37 GMT
    /^([a-z]{3}), (\d{2}) ([a-z]{3}) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/i.exec(
      text,
    ) ??
    // RFC 850: Sunday, 06-Nov-94 08:49:37 GMT
    /^([a-z]{6,9}), (\d{2})-([a-z]{3})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/i.exec(
      text,
    );
  // asctime: Sun Nov  6 08:49:37 1994
  const a =
    // Stryker disable next-line ConditionalExpression -- the fields destructure m first, so a redundant asctime probe on a matched m is discarded unused
    m === null
      ? /^([a-z]{3}) ([a-z]{3}) ([ \d]\d) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/i.exec(
          text,
        )
      : null;
  const [weekday, day, month, rawYear, hh, mm, ss] =
    m !== null
      ? m.slice(1)
      : a !== null
        ? [a[1], a[3], a[2], a[7], a[4], a[5], a[6]]
        : [];
  if (weekday === undefined) return NaN;
  const monthIndex = MONTHS.indexOf(month!.toLowerCase());
  let year = Number(rawYear);
  if (rawYear!.length === 2) {
    // RFC 9110: a two-digit year more than 50 years ahead is in the past.
    year += 2000;
    if (year > new Date(nowMs).getUTCFullYear() + 50) year -= 100;
  }
  const ms = Date.UTC(year, monthIndex, Number(day), +hh!, +mm!, +ss!);
  const date = new Date(ms);
  // Stryker disable next-line StringLiteral -- getUTCDay() is always 0-6 and WEEKDAYS names all seven, so the fallback never fires
  const fullDay = WEEKDAYS[date.getUTCDay()] ?? "";
  const valid =
    // Stryker disable next-line ConditionalExpression -- an unknown month reads as -1 and getUTCMonth() is never -1, so the month conjunct still rejects it
    monthIndex >= 0 &&
    date.getUTCFullYear() === year &&
    // Stryker disable next-line ConditionalExpression -- an unknown month composes into the previous December, so the year conjunct rejects the rolled year
    date.getUTCMonth() === monthIndex &&
    // Stryker disable next-line ConditionalExpression -- an impossible day composes into the next month, so the month conjunct rejects the rolled month
    date.getUTCDate() === Number(day) &&
    // Stryker disable next-line ConditionalExpression -- an overflowed hour rolls the date, so the day conjunct rejects the rolled day
    date.getUTCHours() === +hh! &&
    // Stryker disable next-line ConditionalExpression -- an overflowed minute rolls the hour, so the hour conjunct rejects the rolled hour
    date.getUTCMinutes() === +mm! &&
    // Stryker disable next-line ConditionalExpression -- an overflowed second rolls the minute, so the minute conjunct rejects the rolled minute
    date.getUTCSeconds() === +ss! &&
    // Short forms name the weekday in three letters, RFC 850 in full.
    (weekday.length === 3 ? fullDay.slice(0, 3) : fullDay) ===
      weekday.toLowerCase();
  return valid ? ms : NaN;
}

/** Retry-After (delta-seconds or HTTP-date) as milliseconds from nowMs.
 * Missing, malformed, and past values are 0, so they never arm a deadline.
 * A valid value is honored in full; only a delay beyond any finite clock is
 * clamped, so the deadline stays a real number. */
export function parseRetryAfter(value: string | null, nowMs: number): number {
  // Stryker disable next-line StringLiteral -- a missing value and the placeholder are both non-digit text, so both parse to NaN and a 0 delay
  const text = (value ?? "").trim();
  const ms = /^\d+$/.test(text)
    ? Number(text) * 1000
    : parseHttpDate(text, nowMs) - nowMs;
  // Stryker disable next-line EqualityOperator -- a 0 delay falls through to Math.min(0, MAX_SAFE_INTEGER), which is 0, so the boundary flip returns the same 0
  if (!(ms > 0)) return 0;
  return Math.min(ms, Number.MAX_SAFE_INTEGER);
}

export type ProviderGate = {
  take(): void;
  /** This host's dispatch-wait budget in ms; 0 fails fast. */
  readonly waitMs: number;
  /** Resolves when a dispatch would be admitted, or when maxWaitMs has
   * passed. Never waits out a Retry-After cooldown: that refusal returns
   * at once. Records no entry and refuses nothing — the caller's dispatch
   * re-checks and produces the failure. */
  admitWithin(maxWaitMs: number): Promise<void>;
  /** Waits the host's budget (when set): admits and charges atomically
   * once the gate allows, refuses with the gate's own failure otherwise.
   * A budget of 0 fail-fasts: the wait deadline is now, so the first
   * check charges or refuses. */
  dispatch(): Promise<void>;
  retryAfter(header: string | null): void;
};

/** The Retry-After deadline, on the monotonic clock. Plain data, so copies
 * of this module can share it. A provider's gates share one object, so a 429
 * from any of the provider's hosts pauses the others too. */
export type ProviderCooldownState = { cooldownUntil: number };

/** The mutable part of a provider gate: dispatch starts per window, and the
 * Retry-After cooldown by reference. The starts belong to the gate; the
 * cooldown can be shared between a provider's gates. Plain data, so copies
 * of this module can share it. */
export type ProviderGateState = {
  starts: number[][];
  cooldown: ProviderCooldownState;
};

/** What a refusal looks like to the caller: plain data, so http.ts turns it
 * into its own AppError and this module keeps no http.ts import. */
export type ProviderGateFailure = {
  status: number;
  code: string;
  message: string;
};

/** Optional wiring for the dispatch wait: the sleep between admission
 * checks (tests inject a fake-time step) and the host's wait budget. */
export type ProviderGateOptions = {
  sleep?: (ms: number) => Promise<void>;
  waitMs?: number;
};

// The dispatch wait polls the admission check at this interval; a sliding
// window boundary is missed by at most one tick. The exact value changes
// nothing observable, only pacing.
// Stryker disable next-line NumberLiteral -- any positive tick paces the poll; admission still happens within one tick of the boundary
const WAIT_TICK_MS = 250;
const defaultWaitSleep = (ms: number): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
};

/** Sliding windows for actual dispatches, plus the provider's own
 * Retry-After cooldown. A blocked dispatch records nothing in any window.
 * A monotonic clock keeps wall-clock changes from releasing the budget
 * early; the wall clock only resolves HTTP dates. The fail callback throws
 * the caller's refusal error and returns never, so a take() ends either
 * dispatched or thrown. take() itself has no queue: hosts that declare a
 * waitMs (the TPDB artwork CDN hosts) get a bounded admission wait in
 * dispatch() instead of an instant refusal; API hosts keep waitMs 0 and
 * fail fast. */
export function createProviderRateLimit(
  { name, windows, honorRetryAfter }: ProviderBudget,
  fail: (failure: ProviderGateFailure) => never,
  now: () => number = () => performance.now(),
  wallNow: () => number = () => Date.now(),
  state: ProviderGateState = {
    starts: windows.map(() => []),
    cooldown: { cooldownUntil: -Infinity },
  },
  { sleep = defaultWaitSleep, waitMs = 0 }: ProviderGateOptions = {},
): ProviderGate {
  // The admission check prunes expired entries and returns the refusal a
  // blocked dispatch would fail with; take() throws it, the wait only
  // branches on it. One source of truth, one set of refusal messages.
  const refusalAt = (time: number): ProviderGateFailure | null => {
    if (time < state.cooldown.cooldownUntil) {
      return {
        status: 503,
        code: "upstream_rate_limited",
        message: `${name} asked Velvarr to wait ${Math.ceil((state.cooldown.cooldownUntil - time) / 1000)} more seconds. Velvarr paused new requests.`,
      };
    }
    for (let i = 0; i < windows.length; i++) {
      const { limit, windowMs, window } = windows[i]!;
      const list = state.starts[i]!;
      // No length guard: an empty list stops on the undefined boundary,
      // which compares false against every window expiry.
      while (list[0]! <= time - windowMs) list.shift();
      if (list.length >= limit) {
        return {
          status: 503,
          code: "upstream_rate_limited",
          message: `${name} allows ${limit} requests per ${window}. Velvarr paused new requests. Try again shortly.`,
        };
      }
    }
    return null;
  };
  const take = (): void => {
    const time = now();
    const refusal = refusalAt(time);
    if (refusal !== null) fail(refusal);
    for (const list of state.starts) list.push(time);
  };
  const admitWithin = async (maxWaitMs: number): Promise<void> => {
    // Peek-only wait for callers that dispatch later (the artwork proxy
    // pre-waits before the slot cap): no entry is recorded, so the eventual
    // dispatch re-checks and can still lose a race.
    const deadline = now() + maxWaitMs;
    for (;;) {
      const time = now();
      if (refusalAt(time) === null) return;
      if (time < state.cooldown.cooldownUntil || time >= deadline) return;
      await sleep(WAIT_TICK_MS);
    }
  };
  const dispatch = async (): Promise<void> => {
    // No waitMs === 0 shortcut: with a 0 budget the deadline is now, so
    // the first check charges or refuses in the same step take() would.
    const deadline = now() + waitMs;
    for (;;) {
      const time = now();
      const refusal = refusalAt(time);
      if (refusal === null) {
        // Admit and charge in one synchronous step: nothing can slip
        // between the check and the push, so a burst's overflow dispatches
        // queue here instead of losing a peek-then-take race.
        for (const list of state.starts) list.push(time);
        return;
      }
      // A provider-announced pause is never waited out: Retry-After can ask
      // for minutes and the wait budget is seconds, so waiting would hold
      // dispatches against the provider's instruction. The deadline keeps
      // the queue bounded. Both exits refuse with the gate's own failure.
      if (time < state.cooldown.cooldownUntil || time >= deadline)
        fail(refusal);
      await sleep(WAIT_TICK_MS);
    }
  };
  return {
    waitMs,
    take,
    admitWithin,
    dispatch,
    retryAfter(header) {
      if (!honorRetryAfter) return;
      const delay = parseRetryAfter(header, wallNow());
      // Stryker disable next-line ConditionalExpression,EqualityOperator -- a 0 delay arms a deadline at now, which refuses no dispatch, so the always-true flips arm nothing observable
      if (delay > 0) {
        state.cooldown.cooldownUntil = Math.max(
          state.cooldown.cooldownUntil,
          now() + delay,
        );
      }
    },
  };
}

/** A read-only view of a gate's state at `time` (monotonic ms) for the
 * rate-limit dashboard. An entry counts as live exactly when refusalAt would
 * keep it; nothing is pruned, so the gate's own decisions are unchanged. */
export function gateUsage(
  windows: readonly RateWindow[],
  state: ProviderGateState,
  time: number,
): { windows: RateLimitWindow[]; pauseMs: number } {
  return {
    windows: windows.map(({ limit, windowMs, window }, i) => {
      const live = (state.starts[i] ?? []).filter(
        (start) => start > time - windowMs,
      );
      return {
        limit,
        used: live.length,
        windowMs,
        window,
        nextFreeInMs: live.length === 0 ? null : live[0]! + windowMs - time,
      };
    }),
    // cooldownUntil starts at -Infinity: max(0, -Infinity) is 0.
    pauseMs: Math.max(0, Math.ceil(state.cooldown.cooldownUntil - time)),
  };
}
