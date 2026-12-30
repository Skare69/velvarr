// Opt-in Cloudflare handling for TPDB (api.theporndb.net), which serves
// 403/503 HTML challenge pages to plain API clients. When
// VELVARR_TPDB_FLARESOLVER_URL (alias VELVARR_TPDB_FLARESOLVERR_URL) is
// set, a challenge is solved through a FlareSolverr instance and the call
// is replayed with the cf_clearance cookie plus the pinned user-agent;
// unset, behavior is byte-identical to a bare fetch. This module must not
// import ./http.ts (http.ts imports it).

const DEFAULT_TTL_MS = 15 * 60_000;
// Covers FlareSolverr's maxTimeout of 60000 plus envelope overhead.
const DEFAULT_SOLVE_TIMEOUT_MS = 75_000;

// Every body the hook reads itself is bounded at the same 2 MiB as http.ts
// JSON_LIMIT; this module cannot import ./http.ts (http.ts imports it), so
// the constant is mirrored here.
const BODY_LIMIT = 2 * 1024 * 1024;

const JSON_CONTENT_TYPE = /application\/(?:[\w.+-]+\+)?json/i;

export type Clearance = {
  cookie: string;
  userAgent: string;
  expiresAt: number;
};

type Solved = {
  // The exact URL FlareSolverr fetched; its body is never served for a
  // different URL of the same origin.
  url: string;
  clearance: Clearance;
  // True when the clearance came from the cache instead of a new solve; a
  // reused Solved never carries a fetched body.
  reused: boolean;
  // The page body FlareSolverr itself fetched, used only as a last resort
  // when the direct replay is still challenged and the body parses as JSON.
  response: { status: number; text: string } | null;
};

// TPDB answered FlareSolverr's own fetch with HTTP 429. That is a rate
// limit, never a challenge: the caller gets the 429 and does not replay.
type SolverRateLimited = { rateLimited: true; retryAfter: string | null };

function solverRetryAfter(headers: unknown): string | null {
  if (typeof headers !== "object" || headers === null) return null;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === "retry-after" && typeof value === "string") {
      return value;
    }
  }
  return null;
}

type SolveOptions = {
  now: () => number;
  ttlMs: number;
  solveTimeoutMs: number;
  fetchImpl: typeof fetch;
};

// Per-origin clearance cache and the in-flight solve guard; tests reset both.
// The state lives on globalThis because Next bundles this module separately
// into the API routes and the instrumentation hook (discovery loop): module
// state alone would give each bundle its own clearance cache and solve guard,
// so a challenge would be solved once per bundle (VELV-355).
type TpdbChallengeState = {
  clearance: Map<string, Clearance>;
  inflight: Map<string, Promise<Solved | SolverRateLimited | null>>;
  // Clearances whose cached serve the log already announced: one line per
  // clearance, never per request. Shared like the cache, so a second module
  // copy does not log the same clearance again.
  logged: WeakSet<Clearance>;
};
const challengeStateRegistry = globalThis as typeof globalThis & {
  __velvarrTpdbChallengeState?: TpdbChallengeState;
};
const sharedChallengeState =
  (challengeStateRegistry.__velvarrTpdbChallengeState ??= {
    clearance: new Map<string, Clearance>(),
    inflight: new Map<string, Promise<Solved | SolverRateLimited | null>>(),
    logged: new WeakSet<Clearance>(),
  });
let warnedInvalidUrl = false;
let warnedUserinfoUrl = false;

// Names the problem and the remediation; the configured URL itself never
// appears, so its credentials cannot reach the log through this line.
const USERINFO_URL_WARNING =
  "[tpdb] VELVARR_TPDB_FLARESOLVER_URL (or its alias VELVARR_TPDB_FLARESOLVERR_URL) embeds credentials (user:pass@host); fetch rejects such URLs, so the solver is never reached. Run FlareSolverr without basic auth in the URL; FlareSolverr handling is disabled";

export function resetTpdbChallengeState(): void {
  sharedChallengeState.clearance.clear();
  sharedChallengeState.inflight.clear();
}

function liveClearance(
  origin: string,
  now: () => number,
): Clearance | undefined {
  const cached = sharedChallengeState.clearance.get(origin);
  return cached !== undefined && cached.expiresAt > now() ? cached : undefined;
}

// Unread error paths release the socket like http.ts discardBody (VELV-217).
async function discard(res: Response): Promise<void> {
  try {
    // Stryker disable next-line OptionalChaining -- the surrounding catch swallows the null-body throw, so the optional chain changes nothing
    await res.body?.cancel();
  } catch {
    // ignore
  }
}

// Bounded body read, the pattern of http.ts readBounded (VELV-384): past
// limit bytes the stream is cancelled and the prefix read so far stands in
// for the body. The prefix is enough because a challenge page is small and
// http.ts throws on the 403/503 status before any body is used.
async function readCappedText(
  res: Response,
  limit: number,
): Promise<{ text: string; capped: boolean }> {
  const reader = res.body?.getReader();
  if (!reader) return { text: "", capped: false };
  const decoder = new TextDecoder();
  let text = "";
  let total = 0;
  let capped = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        capped = true;
        break;
      }
      text += decoder.decode(value, { stream: true });
    }
    if (!capped) text += decoder.decode();
    return { text, capped };
  } finally {
    // Releases the socket on the capped and error paths; a fully read body
    // is already closed and the cancel is a no-op there (VELV-217).
    try {
      await reader.cancel();
    } catch {
      // ignore
    }
  }
}

export function isChallengeResponse(
  status: number,
  contentType: string,
  bodyText: string,
): boolean {
  if (status !== 403 && status !== 503) return false;
  if (/text\/html/i.test(contentType)) return true;
  if (JSON_CONTENT_TYPE.test(contentType)) return false;
  return /^<(?:!doctype\s+html|html[\s>])/i.test(bodyText.trim());
}

export type ChallengeFetch = {
  url: string;
  direct(extra?: Record<string, string>): Promise<Response>;
  replay(extra: Record<string, string>): Promise<Response>;
  replayTimeoutMs: number;
  // Runs synchronously right before a new FlareSolverr solve (never on a
  // reused clearance or a joined solve); a throw aborts the call before the
  // solver is contacted. http.ts charges the solve to the TPDB budget here.
  beforeSolve?: () => void;
  // True forbids the last-resort solver body below: a read that decides a
  // write must never serve the page the solver fetched, since a compromised
  // solver could forge that page and steer the write (VELV-410). Display
  // reads leave it unset and keep the fallback.
  noSolverBody?: boolean;
};

// The solver's 429 as the caller's own response, so http.ts names it
// upstream_rate_limited and arms the shared cooldown from its Retry-After.
function rateLimitedResponse({ retryAfter }: SolverRateLimited): Response {
  return new Response(null, {
    status: 429,
    headers: retryAfter === null ? {} : { "retry-after": retryAfter },
  });
}

function reconstruct(res: Response, text: string): Response {
  return new Response(text, {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  });
}

function sanitizeReason(reason: string): string {
  return (
    reason
      // A failed request echoes its input; when the input carried userinfo,
      // the credentials must not reach the log. The env parse rejects a
      // credentials solver URL, so this only covers other echoes.
      .replace(/([a-z][a-z0-9+.-]*:\/\/)[^@/\s]*@/gi, "$1[redacted]@")
      .replace(/[\u0000-\u001f\u007f]/g, " ")
      .trim()
      .slice(0, 200)
  );
}

function clearanceHeaders(clearance: Clearance): Record<string, string> {
  return { cookie: clearance.cookie, "user-agent": clearance.userAgent };
}

// Announces the cached serve once per clearance object; a repeat ride stays
// silent. Identity is stable: the cache stores the same object it serves.
function logCachedServe(clearance: Clearance, origin: string): void {
  if (sharedChallengeState.logged.has(clearance)) return;
  sharedChallengeState.logged.add(clearance);
  console.log(`[tpdb] served ${origin} via direct (cached cf_clearance)`);
}

async function doSolve(
  origin: string,
  flareBase: URL,
  targetUrl: string,
  opts: SolveOptions,
): Promise<Solved | SolverRateLimited | null> {
  const fail = (reason: string): null => {
    console.warn(
      `[tpdb] flaresolverr fallback failed (${sanitizeReason(reason)}); mode=direct`,
    );
    return null;
  };
  let res: Response;
  try {
    res = await opts.fetchImpl(new URL("/v1", flareBase), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        cmd: "request.get",
        url: targetUrl,
        maxTimeout: 60000,
      }),
      signal: AbortSignal.timeout(opts.solveTimeoutMs),
    });
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }
  // A non-ok HTTP status may still carry the error envelope (FlareSolverr
  // answers 500 with {status:"error", message}), so parse first and name the
  // real reason; the HTTP status is only the fallback message.
  let env: Record<string, unknown> | null = null;
  try {
    const { text, capped } = await readCappedText(res, BODY_LIMIT);
    if (capped) return fail("flaresolverr returned an oversized envelope");
    const parsed: unknown = JSON.parse(text);
    // Stryker disable next-line ConditionalExpression,LogicalOperator -- a non-object envelope carries no status or solution, so every branch fails with the same "HTTP <status>" message
    if (typeof parsed === "object" && parsed !== null) {
      env = parsed as Record<string, unknown>;
    }
  } catch {
    return fail("flaresolverr returned a non-JSON envelope");
  }
  const message =
    typeof env?.message === "string" && env.message !== ""
      ? env.message
      : `HTTP ${res.status}`;
  if (env === null || env.status !== "ok") return fail(message);
  const solution = (
    typeof env.solution === "object" && env.solution !== null
      ? env.solution
      : null
  ) as Record<string, unknown> | null;
  if (solution === null) return fail(message);
  if (Number(solution.status) === 429) {
    console.warn("[tpdb] flaresolverr reported HTTP 429 from TPDB; no replay");
    return {
      // Stryker disable next-line BooleanLiteral -- the 429 branch checks property presence only, never the flag's value
      rateLimited: true,
      retryAfter: solverRetryAfter(solution.headers),
    };
  }
  const cookies: unknown[] = Array.isArray(solution.cookies)
    ? solution.cookies
    : [];
  const cookieEntry = cookies.find(
    (entry): entry is Record<string, unknown> =>
      typeof entry === "object" &&
      entry !== null &&
      (entry as Record<string, unknown>).name === "cf_clearance",
  );
  const value = cookieEntry?.value;
  if (typeof value !== "string" || value === "") {
    return fail("flaresolverr returned no cf_clearance cookie");
  }
  const userAgent = solution.userAgent;
  if (typeof userAgent !== "string" || userAgent === "") {
    return fail("flaresolverr returned no userAgent");
  }
  const solved: Solved = {
    url: targetUrl,
    clearance: {
      cookie: `cf_clearance=${value}`,
      userAgent,
      expiresAt: opts.now() + opts.ttlMs,
    },
    reused: false,
    response:
      typeof solution.response === "string" && solution.response !== ""
        ? { status: Number(solution.status) || 200, text: solution.response }
        : null,
  };
  sharedChallengeState.clearance.set(origin, solved.clearance);
  return solved;
}

// The one solve/reuse decision point, kept deliberately synchronous: the
// cached clearance is compared against what this caller already tried with
// no await in between, so a solve completing meanwhile is either joined
// (in-flight) or its fresh clearance is reused — a caller can never start
// a competing solve from a stale snapshot (VELV-340 send-back 2).
function solveOnce(
  origin: string,
  flareBase: URL,
  targetUrl: string,
  opts: SolveOptions,
  tried: Clearance | undefined,
  beforeSolve: (() => void) | undefined,
): Promise<Solved | SolverRateLimited | null> {
  const fresh = liveClearance(origin, opts.now);
  if (fresh !== undefined && fresh !== tried) {
    return Promise.resolve({
      url: targetUrl,
      clearance: fresh,
      reused: true,
      response: null,
    });
  }
  const existing = sharedChallengeState.inflight.get(origin);
  if (existing) return existing;
  beforeSolve?.();
  const solve = doSolve(origin, flareBase, targetUrl, opts).finally(() => {
    sharedChallengeState.inflight.delete(origin);
  });
  sharedChallengeState.inflight.set(origin, solve);
  return solve;
}

// The FlareSolverr product name spells FLARESOLVERR, so the primary
// variable name is easy to misspell (VELV-358). The alias applies only
// when the primary is unset: a deployment that sets either variable keeps
// its exact semantics, and an empty primary still disables the hook.
function defaultEnvUrl(): string | undefined {
  const primary = process.env.VELVARR_TPDB_FLARESOLVER_URL;
  if (primary !== undefined) return primary;
  return process.env.VELVARR_TPDB_FLARESOLVERR_URL;
}

export async function tpdbChallengeFetch(
  f: ChallengeFetch,
  options?: Partial<{
    envUrl: () => string | undefined;
    now: () => number;
    ttlMs: number;
    solveTimeoutMs: number;
    fetchImpl: typeof fetch;
  }>,
): Promise<Response> {
  const envUrl = options?.envUrl ?? defaultEnvUrl;
  const now = options?.now ?? Date.now;
  const ttlMs = options?.ttlMs ?? DEFAULT_TTL_MS;
  const solveTimeoutMs = options?.solveTimeoutMs ?? DEFAULT_SOLVE_TIMEOUT_MS;
  const fetchImpl = options?.fetchImpl ?? fetch;

  const rawUrl = (envUrl() ?? "").trim();
  let flareBase: URL | null = null;
  if (rawUrl !== "") {
    try {
      flareBase = new URL(rawUrl);
    } catch {
      // not a URL: flareBase stays null and the hook stays disabled
    }
    if (
      flareBase !== null &&
      (flareBase.username !== "" || flareBase.password !== "")
    ) {
      // fetch's Request constructor rejects inputs with userinfo on every
      // runtime, so basic auth never reaches the solver; the only effect of
      // such a URL was a failed solve whose error echoed the credentials.
      // Disable up front and say so, without echoing the URL.
      flareBase = null;
      if (!warnedUserinfoUrl) {
        warnedUserinfoUrl = true;
        console.warn(USERINFO_URL_WARNING);
      }
    } else if (flareBase === null && !warnedInvalidUrl) {
      warnedInvalidUrl = true;
      console.warn(
        "[tpdb] VELVARR_TPDB_FLARESOLVER_URL (or its alias VELVARR_TPDB_FLARESOLVERR_URL) is not a valid URL; FlareSolverr handling is disabled",
      );
    }
  }
  // Disabled: exactly the pre-hook path — no extra headers, no body reads,
  // no logs.
  if (flareBase === null) return await f.direct();

  const origin = new URL(f.url).origin;
  const tried = liveClearance(origin, now);

  const first = await f.direct(tried ? clearanceHeaders(tried) : undefined);
  if (first.status !== 403 && first.status !== 503) {
    if (tried) logCachedServe(tried, origin);
    return first;
  }
  // Challenge pages are small HTML documents from Cloudflare/TPDB, and a
  // 403/503 body never reaches parseJson (http.ts throws on the status
  // first), so only the prefix that tells challenge from not-challenge is
  // needed. The read is still bounded at the shared 2 MiB (VELV-384): past
  // the cap the stream is cancelled and the prefix stands in for the body.
  const { text } = await readCappedText(first, BODY_LIMIT);
  if (
    !isChallengeResponse(
      first.status,
      // Stryker disable next-line StringLiteral -- a missing content-type header and the placeholder both fall through to the same body sniff
      first.headers.get("content-type") ?? "",
      text,
    )
  ) {
    return reconstruct(first, text);
  }
  // host, never the href: basic-auth userinfo in the solver URL must not
  // reach the log.
  console.warn(
    `[tpdb] cloudflare challenge (HTTP ${first.status} html) on ${origin}; engaging flaresolverr (${flareBase.host})`,
  );

  const opts = { now, ttlMs, solveTimeoutMs, fetchImpl };
  let solved = await solveOnce(
    origin,
    flareBase,
    f.url,
    opts,
    tried,
    f.beforeSolve,
  );
  if (solved === null) return reconstruct(first, text);
  if ("rateLimited" in solved) return rateLimitedResponse(solved);
  if (solved.reused) {
    // A solve that completed while our direct attempt was in flight left a
    // clearance we have not tried: use it before allowing a fresh solve.
    const retry = await f.replay(clearanceHeaders(solved.clearance));
    if (retry.status !== 403 && retry.status !== 503) {
      logCachedServe(solved.clearance, origin);
      return retry;
    }
    await discard(retry);
    // The reused clearance failed for this caller, so the comparison above
    // no longer holds and this second call goes through to a fresh solve
    // (or joins one another failing caller has already started).
    solved = await solveOnce(
      origin,
      flareBase,
      f.url,
      opts,
      solved.clearance,
      f.beforeSolve,
    );
    if (solved === null) return reconstruct(first, text);
    if ("rateLimited" in solved) return rateLimitedResponse(solved);
  }

  const second = await f.replay(clearanceHeaders(solved.clearance));
  if (second.status !== 403 && second.status !== 503) {
    console.log(`[tpdb] served ${origin} via flaresolverr replay`);
    return second;
  }
  const { text: secondText } = await readCappedText(second, BODY_LIMIT);
  if (
    !isChallengeResponse(
      second.status,
      // Stryker disable next-line StringLiteral -- a missing content-type header and the placeholder both fall through to the same body sniff
      second.headers.get("content-type") ?? "",
      secondText,
    )
  ) {
    return reconstruct(second, secondText);
  }
  // Last resort: FlareSolverr itself got the page; its body is used only
  // when it is this exact URL (a shared solve may have fetched a different
  // URL of the origin), parses as JSON, and the caller allows solver bodies
  // — a read that decides a write takes none of them, because the status
  // and body are the solver's word, not TPDB's (VELV-410). An HTML
  // challenge never becomes a 200 either way.
  if (
    f.noSolverBody !== true &&
    solved.response !== null &&
    solved.url === f.url
  ) {
    try {
      JSON.parse(solved.response.text);
      console.log(
        `[tpdb] served ${origin} via flaresolverr body (replay challenged)`,
      );
      return new Response(solved.response.text, {
        status: solved.response.status,
        headers: { "content-type": "application/json" },
      });
    } catch {
      // Not JSON: fall through to the replay body.
    }
  }
  return reconstruct(second, secondText);
}
