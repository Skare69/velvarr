// Shared upstream HTTP layer for the Jellyfin, Whisparr, Prowlarr,
// Transmission, TPDB, and StashDB integrations.

import { isIP } from "node:net";

import packageJson from "../../package.json" with { type: "json" };

import {
  UPSTREAM_ACTIVITY_SERVICES,
  type CatalogProvider,
  type RateLimitsSnapshot,
  type ShelfError,
  type SourceError,
  type UpstreamActivityService,
} from "../lib/contracts.ts";

import {
  PROVIDER_BUDGETS,
  createProviderRateLimit,
  gateUsage,
  type ProviderBudget,
  type ProviderCooldownState,
  type ProviderGate,
  type ProviderGateFailure,
  type ProviderGateState,
} from "../lib/provider-gate.ts";
import {
  SLOW_UPSTREAM_MS,
  classifyUpstreamCall,
  emptyUpstreamActivityLog,
  recordUpstreamCall,
  type UpstreamActivityLog,
} from "../lib/upstream-activity.ts";

import { tpdbChallengeFetch } from "./tpdb-flaresolverr.ts";

export class AppError extends Error {
  status: number;
  code: string;
  // Set only when the upstream genuinely responded with this HTTP status;
  // timeouts, network failures, and locally detected bad responses leave it
  // undefined so callers can separate proven rejection from uncertainty.
  upstreamStatus?: number;
  // Diagnostic facts a caller can act on (VELV-167): the browse scan
  // ceiling names the provider that burned, the pages it scanned, and the
  // page/perPage/include of the request that must shrink. Plain JSON only —
  // this rides the wire beside code and message.
  details?: Record<string, unknown>;
  constructor(
    status: number,
    code: string,
    message: string,
    upstreamStatus?: number,
  ) {
    super(message);
    this.name = "AppError";
    this.status = status;
    this.code = code;
    this.upstreamStatus = upstreamStatus;
  }
}

const UPSTREAM_CHECK_CODES = new Set([
  "upstream_auth",
  "upstream_forbidden",
  "upstream_not_found",
  "upstream_unavailable",
  "upstream_timeout",
  "upstream_bad_response",
  "upstream_rate_limited",
]);

/** Only known upstream failures are status data. Local validation, storage,
 * decryption, and unexpected errors retain their original failure boundary. */
export function upstreamCheckError(error: unknown): {
  code: string;
  message: string;
} {
  if (!(error instanceof AppError) || !UPSTREAM_CHECK_CODES.has(error.code))
    throw error;
  return { code: error.code, message: error.message };
}

const DEFAULT_TIMEOUT_MS = 15_000;
const JSON_LIMIT = 2 * 1024 * 1024;

// https://discourse.stashapp.cc/t/rules-for-api-access/21336
export const USER_AGENT = `Velvarr/${packageJson.version} (+https://github.com/Skare69/velvarr)`;

// ponytail: one process owns these budgets. Other apps and processes using
// the same TPDB account or IP draw the same upstream quota; use a shared
// store for multiple instances. The state lives on globalThis because Next
// bundles this module separately into the API routes and the
// instrumentation hook (discovery loop): module state alone would give each
// bundle its own budgets and cooldown. Only plain data is shared; each copy
// keeps its own gate functions, so a refusal is this copy's AppError.
const gateStateRegistry = globalThis as typeof globalThis & {
  __velvarrProviderGateState?: Record<string, ProviderGateState>;
  __velvarrProviderGateCooldowns?: Record<string, ProviderCooldownState>;
  __velvarrUpstreamActivity?: Partial<
    Record<UpstreamActivityService, UpstreamActivityLog>
  >;
};
const sharedGateState = (gateStateRegistry.__velvarrProviderGateState ??= {});
const sharedCooldowns = (gateStateRegistry.__velvarrProviderGateCooldowns ??=
  {});
// The rate-limit dashboard's per-service call log, shared the same way.
const sharedActivity = (gateStateRegistry.__velvarrUpstreamActivity ??= {});
function activityLog(service: UpstreamActivityService): UpstreamActivityLog {
  return (sharedActivity[service] ??= emptyUpstreamActivityLog());
}
function isActivityService(
  service: Service,
): service is UpstreamActivityService {
  return (UPSTREAM_ACTIVITY_SERVICES as readonly Service[]).includes(service);
}
// The gate reports a refusal as plain data (src/lib/provider-gate.ts keeps
// no http.ts import); this copy of http.ts turns it into its own AppError.
const failAppError = ({
  status,
  code,
  message,
}: ProviderGateFailure): never => {
  throw new AppError(status, code, message);
};

// Test seam for the dispatch wait's sleep. The gates are built at import
// time, so the seam resolves per call: a suite drives the wait in fake
// time, production sleeps real timer ticks.
const defaultGateWaitSleep = (ms: number): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
};
let gateWaitSleep: (ms: number) => Promise<void> = defaultGateWaitSleep;

/** Test support: replaces the dispatch wait's sleep; undefined restores the
 * real timer sleep. */
export function setProviderGateWaitSleepForTest(
  sleep: ((ms: number) => Promise<void>) | undefined,
): void {
  gateWaitSleep = sleep ?? defaultGateWaitSleep;
}

function gateFor(
  stateKey: string,
  cooldownKey: string,
  budget: ProviderBudget,
  waitMs: number,
): ProviderGate {
  return createProviderRateLimit(
    budget,
    failAppError,
    undefined,
    undefined,
    (sharedGateState[stateKey] ??= {
      starts: budget.windows.map(() => []),
      cooldown: (sharedCooldowns[cooldownKey] ??= { cooldownUntil: -Infinity }),
    }),
    { waitMs, sleep: (ms) => gateWaitSleep(ms) },
  );
}

// How each gated host draws its gate. The window state a dispatch fills
// belongs to its budget; the Retry-After cooldown belongs to the provider.
// TPDB artwork resolves to CDN hosts behind the same Cloudflare zone as the
// API host, and TPDB's announced 20-per-10-seconds limit names no host
// scope (VELV-354), so both CDN hosts share one artwork budget with the
// API host's window sizes. That artwork state is separate from the API
// host's state, so a Browse grid's poster burst cannot spend the metadata
// budget (VELV-365). All three TPDB hosts share one cooldown, so a 429 from
// any host pauses them all. Hosts without an entry (custom TPDB_BASE_URL
// hosts, private Stash-Box instances) draw no gate and keep their own
// policy.
//
// VELV-369: the artwork CDN hosts declare a bounded dispatch wait, so a
// cold artwork cache's poster burst (24 cards per Browse page) waits out
// the 10-second window instead of failing into letter placeholders. The
// budget covers one window refill with tick margin and stays far below any
// Retry-After pause a 429 asks for (cooldowns are never waited out). The
// API host keeps failing fast, so metadata calls never queue behind an
// image burst.
const TPDB_ARTWORK_GATE_WAIT_MS = 12_000;

const GATE_HOSTS: Record<
  string,
  { budget: string; state: string; cooldown: string; waitMs?: number }
> = {
  "api.theporndb.net": {
    budget: "api.theporndb.net",
    state: "api.theporndb.net",
    cooldown: "tpdb",
  },
  "cdn.theporndb.net": {
    budget: "api.theporndb.net",
    state: "tpdb-artwork",
    cooldown: "tpdb",
    waitMs: TPDB_ARTWORK_GATE_WAIT_MS,
  },
  "thumb.theporndb.net": {
    budget: "api.theporndb.net",
    state: "tpdb-artwork",
    cooldown: "tpdb",
    waitMs: TPDB_ARTWORK_GATE_WAIT_MS,
  },
  "stashdb.org": {
    budget: "stashdb.org",
    state: "stashdb.org",
    cooldown: "stashdb.org",
  },
};

// The dashboard names of each gate state (GATE_HOSTS `state`), in snapshot
// order.
const GATE_STATE_NAMES: Record<
  string,
  { id: string; label: string; provider: CatalogProvider }
> = {
  "api.theporndb.net": { id: "tpdb-api", label: "TPDB API", provider: "tpdb" },
  "tpdb-artwork": {
    id: "tpdb-artwork",
    label: "TPDB artwork",
    provider: "tpdb",
  },
  "stashdb.org": { id: "stashdb", label: "StashDB", provider: "stashdb" },
};

const providerGates = new Map<string, ProviderGate>();
for (const [hostname, plan] of Object.entries(GATE_HOSTS)) {
  const budget = PROVIDER_BUDGETS[plan.budget];
  if (budget)
    providerGates.set(
      hostname,
      gateFor(plan.state, plan.cooldown, budget, plan.waitMs ?? 0),
    );
}

/** Bounded dispatch wait for gated hosts that declare one (VELV-369):
 * resolves when the host's gate would admit a dispatch, or when its wait
 * budget has passed — the caller's dispatch then refuses with the gate's
 * own failure. Hosts without a gate or without a wait resolve at once.
 * fetchProviderArtwork calls this before the artwork slot cap, so the wait
 * holds no slot. */
export async function waitForProviderDispatch(target: string): Promise<void> {
  const gate = providerGates.get(new URL(target).hostname);
  if (gate?.waitMs) await gate.admitWithin(gate.waitMs);
}

/** Test support: clears every gate's shared state and the upstream activity
 * logs in place, so gates already handed out see the cleared windows and
 * cooldown. A suite that exercises the real request path calls it between
 * tests to stay independent of how many dispatches earlier tests made. */
export function resetProviderGateState(): void {
  for (const state of Object.values(sharedGateState)) {
    state.starts.forEach((list) => {
      list.length = 0;
    });
  }
  for (const cooldown of Object.values(sharedCooldowns)) {
    cooldown.cooldownUntil = -Infinity;
  }
  for (const log of Object.values(sharedActivity)) {
    Object.assign(log.totals, emptyUpstreamActivityLog().totals);
    log.recent.length = 0;
  }
}

/** GET /api/admin/rate-limits: this process's dispatch budgets as of now,
 * plus copies of the per-service upstream activity logs. */
export function rateLimitSnapshot(): RateLimitsSnapshot {
  const time = performance.now();
  const plans = Object.entries(GATE_HOSTS);
  return {
    now: Date.now(),
    slowMs: SLOW_UPSTREAM_MS,
    budgets: Object.entries(GATE_STATE_NAMES).flatMap(([stateKey, names]) => {
      const hosted = plans.filter(([, plan]) => plan.state === stateKey);
      const plan = hosted[0]?.[1];
      const budget = plan && PROVIDER_BUDGETS[plan.budget];
      const state = sharedGateState[stateKey];
      if (!plan || !budget || !state) return [];
      return [
        {
          ...names,
          hosts: hosted.map(([hostname]) => hostname),
          ...gateUsage(budget.windows, state, time),
          waitMs: plan.waitMs ?? 0,
        },
      ];
    }),
    activity: UPSTREAM_ACTIVITY_SERVICES.map((service) => {
      const log = activityLog(service);
      return {
        service,
        totals: { ...log.totals },
        recent: log.recent.map((event) => ({ ...event })),
      };
    }),
  };
}

/** Sanitized reason for degraded-mode logs. AppError messages are written for
 * operators; raw error text from anything else can echo URLs or config, so
 * only Error messages pass, capped, prefixed with the AppError code so the
 * failure class is named. */
export function errorReason(e: unknown): string {
  const raw = e instanceof Error ? e.message : "";
  const reason = (raw.trim().slice(0, 2000) || "unknown error").slice(0, 2000);
  return e instanceof AppError ? `${e.code}: ${reason}` : reason;
}

/** The one shelf-failure wire policy: an AppError speaks for itself (its
 * code and message are written for the client); any other throw is an
 * internal fault whose text can echo URLs, config or stack details and
 * never reaches the wire. */
export function shelfError(err: unknown): ShelfError {
  if (err instanceof AppError) return { code: err.code, message: err.message };
  return { code: "internal", message: "Internal server error." };
}

/** The partial-source wire shape: the failed provider named on the error,
 * its code preserved verbatim. */
export function sourceError(
  provider: CatalogProvider,
  err: unknown,
): SourceError {
  return { provider, ...shelfError(err) };
}

export type Service =
  "jellyfin" | "whisparr" | "prowlarr" | "transmission" | "tpdb" | "stashdb";

function serviceName(service: Service): string {
  switch (service) {
    case "whisparr":
      return "Whisparr";
    case "prowlarr":
      return "Prowlarr";
    case "transmission":
      return "Transmission";
    case "tpdb":
      return "TPDB";
    case "stashdb":
      return "StashDB";
    default:
      return "Jellyfin";
  }
}

/** The one loopback test: literal 127.0.0.0/8 IPv4, "localhost" and "::1"
 * only. DNS names are never loopback, whatever their labels — security.ts
 * shares this for VELVARR_ORIGIN validation, and the artwork proxy pairs it
 * with the VELVARR_TEST_ARTWORK_ORIGIN opt-in so only test fixtures that
 * name their exact origin are admitted. */
export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h === "::1") return true;
  return isIP(h) === 4 && Number(h.split(".")[0]) === 127;
}

// RFC1918 ranges by first two octets; shared by the dotted-quad and the
// IPv4-mapped-IPv6 paths.
function isPrivateIPv4(a: number, b: number): boolean {
  return (
    a === 10 ||
    (a === 192 && b === 168) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 169 && b === 254)
  );
}

// Expand an IPv6 literal to its 8 numeric hextets; a trailing embedded IPv4
// quad (::ffff:a.b.c.d) becomes its two hextets. isIP has already vetted the
// syntax; anything unparsable returns null and classifies as public.
type Hextets = [number, number, number, number, number, number, number, number];

function ipv6Hextets(h: string): Hextets | null {
  const quad =
    /^((?:[0-9a-f]{0,4}:)*)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  let v6 = h;
  if (quad) {
    const [a = 0, b = 0, c = 0, d = 0] = quad.slice(2, 6).map(Number);
    v6 =
      (quad[1] ?? "") +
      ((a << 8) | b).toString(16) +
      ":" +
      ((c << 8) | d).toString(16);
  }
  const halves = v6.split("::");
  if (halves.length > 2) return null;
  const [left = "", right] = halves;
  const head = left === "" ? [] : left.split(":");
  const tail = right === undefined || right === "" ? [] : right.split(":");
  const fill = 8 - head.length - tail.length;
  if (fill < 0 || (halves.length === 2 && fill === 0)) return null;
  const parts = [...head, ...Array(fill).fill("0"), ...tail].map((g) =>
    Number.parseInt(g, 16),
  );
  // The cast holds: length is exactly 8 and every hextet parsed to a number.
  return parts.length === 8 && parts.every(Number.isFinite)
    ? (parts as Hextets)
    : null;
}

export function isPrivateHost(hostname: string): boolean {
  if (isLoopbackHost(hostname)) return true;
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) return isPrivateIPv4(Number(v4[1]), Number(v4[2]));
  if (isIP(h) === 6) {
    const p = ipv6Hextets(h);
    if (!p) return false;
    // IPv4-mapped (::ffff:0:0/96, serialized by the URL parser in hex form)
    // classifies by its embedded IPv4.
    if (p.slice(0, 5).every((x) => x === 0) && p[5] === 0xffff)
      return isPrivateIPv4(p[6] >> 8, p[6] & 0xff);
    // fc00::/7 unique-local addresses only.
    return p[0] >= 0xfc00 && p[0] <= 0xfdff;
  }
  // ponytail: dotless hostnames are treated as Docker-network-internal
  // (compose service names like "jellyfin"); resolvable-name classification
  // needs async DNS if this ever misfires. Only non-IP names reach here.
  return h.endsWith(".local") || !h.includes(".");
}

// Preserves any reverse-proxy path prefix, strips trailing slashes, and
// rejects query strings, fragments, userinfo, and non-private plain HTTP.
export function validateBaseUrl(value: string): string {
  const invalid = () =>
    new AppError(
      400,
      "invalid_url",
      "A valid integration base URL is required.",
    );
  if (typeof value !== "string") throw invalid();
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes("\\") || /\s/.test(trimmed)) throw invalid();
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    throw invalid();
  }
  if (u.username || u.password || u.search || u.hash) throw invalid();
  const scheme = u.protocol.slice(0, -1);
  if (scheme === "http") {
    // Docker Desktop's host endpoint is an outbound-only allowance: session
    // origins keep the stricter isPrivateHost gate in security.ts.
    const dockerHost = u.hostname === "host.docker.internal";
    if (
      !isLoopbackHost(u.hostname) &&
      (process.env.VELVARR_ALLOW_HTTP !== "1" ||
        (!isPrivateHost(u.hostname) && !dockerHost))
    ) {
      // ponytail: EnableRemoteAccess-style trusted client-network model does
      // not exist yet, so private HTTP needs the explicit operator escape
      // hatch; public HTTP origins are always rejected.
      throw new AppError(
        400,
        "invalid_url",
        "Plain HTTP is only allowed for loopback, or for trusted private addresses when VELVARR_ALLOW_HTTP=1.",
      );
    }
  } else if (scheme !== "https") {
    throw invalid();
  }
  return u.origin + u.pathname.replace(/\/+$/, "");
}

export function validateToken(token: string): string {
  if (token === "") return "";
  if (
    typeof token !== "string" ||
    !/^[\x21-\x7E]{8,512}$/.test(token) ||
    token.includes('"') ||
    token.includes("\\")
  ) {
    throw new AppError(
      400,
      "invalid_token",
      "The stored integration credential has an invalid format.",
    );
  }
  return token;
}

function validatePath(path: string): string {
  if (
    typeof path !== "string" ||
    !path.startsWith("/") ||
    path.length > 2048 ||
    /[\u0000-\u001f\u007f\s\\]/.test(path)
  ) {
    throw new AppError(400, "invalid_path", "Invalid upstream request path.");
  }
  return path;
}

const AUTH_BASE =
  'MediaBrowser Client="Velvarr", Device="Server", DeviceId="velvarr", Version="0.1.0"';

function upstreamTarget(baseUrl: string, path: string): string {
  return validateBaseUrl(baseUrl) + validatePath(path);
}

async function send(
  baseUrl: string,
  path: string,
  token: string,
  service: Service,
  method: string,
  body: unknown,
  accept: string,
  signal: AbortSignal,
  extra?: Record<string, string>,
): Promise<Response> {
  const target = upstreamTarget(baseUrl, path);
  const cleanToken = validateToken(token);
  const headers: Record<string, string> = { Accept: accept };
  if (service === "whisparr" || service === "prowlarr")
    headers["X-Api-Key"] = cleanToken;
  else if (service === "tpdb" || service === "stashdb") {
    // Metadata providers: Bearer for TPDB, ApiKey for StashDB. An empty
    // token means no credential header at all, which is how allowlisted
    // provider artwork is fetched. (Jellyfin's empty-token case below keeps
    // its own token-less AUTH_BASE semantics.)
    headers["User-Agent"] = USER_AGENT;
    if (cleanToken !== "") {
      if (service === "tpdb") headers.Authorization = `Bearer ${cleanToken}`;
      else headers.ApiKey = cleanToken;
    }
  } else {
    // Jellyfin MediaBrowser authorization; the Token segment is omitted only
    // for public endpoints and login (AuthenticateByName).
    headers.Authorization =
      cleanToken === "" ? AUTH_BASE : `${AUTH_BASE}, Token="${cleanToken}"`;
  }
  const init: RequestInit = { method, headers, redirect: "error", signal };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  // Challenge-hook overrides (cf_clearance cookie, pinned user-agent) must
  // replace the built headers. Header names are case-insensitive on the wire
  // but case-sensitive on this record, so a naive Object.assign would send
  // both User-Agent values and cf_clearance binds to one exact string.
  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      for (const existing of Object.keys(headers)) {
        if (existing.toLowerCase() === key.toLowerCase()) {
          delete headers[existing];
        }
      }
      headers[key] = value;
    }
  }
  // redirect: 'error' — a 3xx from an upstream is a misconfiguration or an
  // attempt to move credentials elsewhere; it is never followed.
  // Private Stash-Box instances and custom TPDB base URLs have their own
  // policy. Public provider hosts draw their provider's gate budgets,
  // regardless of the caller's API key; the artwork CDN hosts wait out
  // their window (bounded) instead of refusing the dispatch (VELV-369).
  await providerGates.get(new URL(target).hostname)?.dispatch();
  return fetch(target, init);
}

// An error path that returns without reading the body leaves the undici
// socket busy until the Response is garbage collected; an in-flight body
// keeps its handler referenced, so that collection may never come and
// repeated upstream errors drain the connection pool (VELV-217). Cancelling
// an already-dead stream is best-effort, like readBounded's failure path.
async function discardBody(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // ignore
  }
}

async function requireSuccess(res: Response, service: Service): Promise<void> {
  let failure: AppError | undefined;
  if (res.status === 401) {
    failure = new AppError(
      401,
      "upstream_auth",
      `${serviceName(service)} rejected the stored credentials.`,
      res.status,
    );
  } else if (res.status === 403) {
    failure = new AppError(
      403,
      "upstream_forbidden",
      `${serviceName(service)} denied access to the requested resource.`,
      res.status,
    );
  } else if (res.status === 404) {
    failure = new AppError(
      404,
      "upstream_not_found",
      `The requested ${serviceName(service)} resource was not found.`,
      res.status,
    );
  } else if (res.status === 429 && service === "tpdb") {
    failure = new AppError(
      503,
      "upstream_rate_limited",
      "TPDB is rate limiting Velvarr. Try again shortly.",
      res.status,
    );
  } else if (!res.ok) {
    failure = new AppError(
      502,
      "upstream_unavailable",
      `${serviceName(service)} reported an unexpected error.`,
      res.status,
    );
  }
  if (failure) {
    await discardBody(res);
    throw failure;
  }
}

// A deadline surfaces as the failing call's own abort reason: the timer
// aborts the direct call with "AbortError", and a replay carries its own
// AbortSignal.timeout, which rejects with "TimeoutError". Any other failure
// is a network error even when the timer has fired meanwhile (a solve or
// replay can outlive it), and maps to upstream_unavailable.
function isDeadlineAbort(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === "AbortError" || err.name === "TimeoutError")
  );
}

// Times each call and logs its final outcome for the rate-limit dashboard:
// method, the path without its query string, the upstream status and
// Velvarr's own code and message, never bodies, tokens or query strings.
// dispatchBounded maps every failure to an AppError, so each outcome is
// classified.
async function requestBounded(
  ...args: Parameters<typeof dispatchBounded>
): Promise<{ bytes: Uint8Array; contentType: string }> {
  const [, path, , service, method] = args;
  const started = performance.now();
  const record = (error: AppError | null) => {
    if (!isActivityService(service)) return;
    const durationMs = Math.round(performance.now() - started);
    recordUpstreamCall(
      activityLog(service),
      classifyUpstreamCall({ error, durationMs, slowMs: SLOW_UPSTREAM_MS }),
      {
        at: Date.now(),
        method,
        path: path.split("?", 1)[0]!,
        durationMs,
        upstreamStatus: error?.upstreamStatus ?? null,
        code: error?.code ?? null,
        message: error?.message ?? null,
      },
    );
  };
  try {
    const result = await dispatchBounded(...args);
    record(null);
    return result;
  } catch (err) {
    if (err instanceof AppError) record(err);
    throw err;
  }
}

// Deadlines. For a plain call the timer is the whole budget: it aborts the
// fetch and the streaming body reads alike, and an abort releases the
// reader. The TPDB FlareSolverr path has more: the solve carries its own cap
// (DEFAULT_SOLVE_TIMEOUT_MS in tpdb-flaresolverr.ts) and each replay a fresh
// timeoutMs, so a challenge round-trip can outlive the timer once it has
// fired. Failures are classified by the abort reason of the call that failed
// (isDeadlineAbort): deadline aborts map to upstream_timeout, every other
// failure to upstream_unavailable. The AppErrors thrown on purpose
// (validation, upstream status, bad body) pass through untouched.
async function dispatchBounded(
  baseUrl: string,
  path: string,
  token: string,
  service: Service,
  method: string,
  body: unknown,
  timeoutMs: number,
  accept: string,
  sizeLimit: number,
  requireJsonType: boolean,
  noSolverBody?: boolean,
): Promise<{ bytes: Uint8Array; contentType: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const target = upstreamTarget(baseUrl, path);
    const gate = providerGates.get(new URL(target).hostname);
    const res =
      service === "tpdb"
        ? await tpdbChallengeFetch({
            url: target,
            direct: (extra) =>
              send(
                baseUrl,
                path,
                token,
                service,
                method,
                body,
                accept,
                controller.signal,
                extra,
              ),
            replay: (extra) =>
              send(
                baseUrl,
                path,
                token,
                service,
                method,
                body,
                accept,
                AbortSignal.timeout(timeoutMs),
                extra,
              ),
            replayTimeoutMs: timeoutMs,
            // A FlareSolverr solve makes the solver fetch this TPDB URL, so
            // it draws the same budgets and honors the same cooldown.
            beforeSolve: () => gate?.take(),
            // Write-decision reads (the merge target lookup) forbid the
            // solver-fetched body; display reads leave it allowed.
            noSolverBody,
          })
        : await send(
            baseUrl,
            path,
            token,
            service,
            method,
            body,
            accept,
            controller.signal,
          );
    // Every 429 surfaces here: a direct call, a replay, or the one the
    // solver reported. It arms the host's shared cooldown either way.
    if (res.status === 429) {
      const retryAfter = res.headers.get("retry-after");
      console.warn(
        `[${service}] upstream HTTP 429${
          retryAfter
            ? `; retry-after: ${retryAfter}`
            : "; no retry-after header"
        }`,
      );
      gate?.retryAfter(retryAfter);
    }
    await requireSuccess(res, service);
    const contentType = (res.headers.get("content-type") ?? "").trim();
    if (
      requireJsonType &&
      !/application\/(?:json|[\w.+-]+\+json)\b/i.test(contentType)
    ) {
      await discardBody(res);
      throw new AppError(
        502,
        "upstream_bad_response",
        `${serviceName(service)} returned an unexpected content type.`,
      );
    }
    const bytes = await readBounded(res, sizeLimit, service);
    return { bytes, contentType };
  } catch (err) {
    if (err instanceof AppError) throw err;
    if (isDeadlineAbort(err)) {
      throw new AppError(
        504,
        "upstream_timeout",
        `${serviceName(service)} did not respond in time.`,
      );
    }
    throw new AppError(
      502,
      "upstream_unavailable",
      `${serviceName(service)} could not be reached.`,
    );
  } finally {
    clearTimeout(timer);
  }
}

export async function readBounded(
  res: Response,
  limit: number,
  service: Service,
): Promise<Uint8Array> {
  const reader = res.body?.getReader();
  if (!reader) return new Uint8Array(0);
  try {
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        throw new AppError(
          502,
          "upstream_bad_response",
          `${serviceName(service)} returned an oversized response.`,
        );
      }
      chunks.push(value);
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  } catch (err) {
    // Release the connection when a read fails (deadline abort, reset, or
    // oversize); cancelling an already-dead stream is best-effort.
    try {
      await reader.cancel();
    } catch {
      // ignore
    }
    throw err;
  }
}
export function parseJson<T>(bytes: Uint8Array, service: Service): T {
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as T;
  } catch {
    throw new AppError(
      502,
      "upstream_bad_response",
      `${serviceName(service)} returned malformed JSON.`,
    );
  }
}

// timeoutMs is an internal/test knob; callers use the 15s default.
export async function requestJsonBytes(
  baseUrl: string,
  path: string,
  token: string,
  options: {
    method?: string;
    body?: unknown;
    service?: Service;
    timeoutMs?: number;
    /** Per-call body bound; defaults to the shared JSON_LIMIT. */
    sizeLimit?: number;
    /** True keeps the TPDB challenge hook from serving the solver-fetched
     * body as a last resort: the merge target lookup takes none. */
    noSolverBody?: boolean;
  } = {},
): Promise<Uint8Array> {
  const { bytes } = await requestBounded(
    baseUrl,
    path,
    token,
    options.service ?? "jellyfin",
    options.method ?? "GET",
    options.body,
    options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    "application/json",
    options.sizeLimit ?? JSON_LIMIT,
    true,
    options.noSolverBody,
  );
  return bytes;
}

export async function requestJson<T>(
  baseUrl: string,
  path: string,
  token: string,
  options: {
    method?: string;
    body?: unknown;
    service?: Service;
    timeoutMs?: number;
    /** Per-call body bound; defaults to the shared JSON_LIMIT. */
    sizeLimit?: number;
    /** See requestJsonBytes: true forbids the solver-fetched last-resort
     * body on the TPDB challenge hook. */
    noSolverBody?: boolean;
  } = {},
): Promise<T> {
  return parseJson<T>(
    await requestJsonBytes(baseUrl, path, token, options),
    options.service ?? "jellyfin",
  );
}

export async function requestBytes(
  baseUrl: string,
  path: string,
  token: string,
  options: {
    service?: Service;
    timeoutMs?: number;
    sizeLimit?: number;
  } = {},
): Promise<{ bytes: Uint8Array; contentType: string }> {
  return requestBounded(
    baseUrl,
    path,
    token,
    options.service ?? "jellyfin",
    "GET",
    undefined,
    options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    "*/*",
    options.sizeLimit ?? JSON_LIMIT,
    false,
  );
}
