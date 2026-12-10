// Shared upstream HTTP layer for the Jellyfin, Whisparr, TPDB, and StashDB
// integrations.

import { isIP } from "node:net";

import packageJson from "../../package.json" with { type: "json" };

import type {
  CatalogProvider,
  ShelfError,
  SourceError,
} from "../lib/contracts.ts";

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

const PROVIDER_BUDGETS: Record<string, ProviderBudget> = {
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
  const fullDay = WEEKDAYS[date.getUTCDay()] ?? "";
  const valid =
    monthIndex >= 0 &&
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === monthIndex &&
    date.getUTCDate() === Number(day) &&
    date.getUTCHours() === +hh! &&
    date.getUTCMinutes() === +mm! &&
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
  const text = (value ?? "").trim();
  const ms = /^\d+$/.test(text)
    ? Number(text) * 1000
    : parseHttpDate(text, nowMs) - nowMs;
  if (!(ms > 0)) return 0;
  return Math.min(ms, Number.MAX_SAFE_INTEGER);
}

export type ProviderGate = {
  take(): void;
  retryAfter(header: string | null): void;
};

/** The mutable part of a provider gate: dispatch starts per window and the
 * Retry-After deadline, both on the monotonic clock. Plain data, so copies
 * of this module can share it. */
export type ProviderGateState = {
  starts: number[][];
  cooldownUntil: number;
};

/** Sliding windows for actual dispatches, with no queue or reserved slots,
 * plus the provider's own Retry-After cooldown. A blocked dispatch records
 * nothing in any window. A monotonic clock keeps wall-clock changes from
 * releasing the budget early; the wall clock only resolves HTTP dates. */
export function createProviderRateLimit(
  { name, windows, honorRetryAfter }: ProviderBudget,
  now: () => number = () => performance.now(),
  wallNow: () => number = () => Date.now(),
  state: ProviderGateState = {
    starts: windows.map(() => []),
    cooldownUntil: -Infinity,
  },
): ProviderGate {
  return {
    take() {
      const time = now();
      if (time < state.cooldownUntil) {
        throw new AppError(
          503,
          "upstream_rate_limited",
          `${name} asked Velvarr to wait ${Math.ceil((state.cooldownUntil - time) / 1000)} more seconds. Velvarr paused new requests.`,
        );
      }
      windows.forEach(({ limit, windowMs, window }, i) => {
        const list = state.starts[i]!;
        while (list.length > 0 && list[0]! <= time - windowMs) list.shift();
        if (list.length >= limit) {
          throw new AppError(
            503,
            "upstream_rate_limited",
            `${name} allows ${limit} requests per ${window}. Velvarr paused new requests. Try again shortly.`,
          );
        }
      });
      for (const list of state.starts) list.push(time);
    },
    retryAfter(header) {
      if (!honorRetryAfter) return;
      const delay = parseRetryAfter(header, wallNow());
      if (delay > 0) {
        state.cooldownUntil = Math.max(state.cooldownUntil, now() + delay);
      }
    },
  };
}

// ponytail: one process owns these budgets. Other apps and processes using
// the same TPDB account or IP draw the same upstream quota; use a shared
// store for multiple instances. The state lives on globalThis because Next
// bundles this module separately into the API routes and the
// instrumentation hook (discovery loop): module state alone would give each
// bundle its own budgets and cooldown. Only plain data is shared; each copy
// keeps its own gate functions, so a refusal is this copy's AppError.
const gateStateRegistry = globalThis as typeof globalThis & {
  __velvarrProviderGateState?: Record<string, ProviderGateState>;
};
const sharedGateState = (gateStateRegistry.__velvarrProviderGateState ??= {});
const providerGates = new Map(
  Object.entries(PROVIDER_BUDGETS).map(([hostname, budget]) => [
    hostname,
    createProviderRateLimit(
      budget,
      undefined,
      undefined,
      (sharedGateState[hostname] ??= {
        starts: budget.windows.map(() => []),
        cooldownUntil: -Infinity,
      }),
    ),
  ]),
);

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

export type Service = "jellyfin" | "whisparr" | "tpdb" | "stashdb";

function serviceName(service: Service): string {
  switch (service) {
    case "whisparr":
      return "Whisparr";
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
  if (service === "whisparr") headers["X-Api-Key"] = cleanToken;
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
  // policy. API and artwork on a public provider host share its budgets,
  // regardless of the caller's API key.
  providerGates.get(new URL(target).hostname)?.take();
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

// One deadline for the whole read-through: the timer spans response headers
// and streaming body reads alike, and an abort releases the reader. Network
// failures and deadline aborts are mapped to sanitized AppErrors here; the
// AppErrors thrown on purpose (validation, upstream status, bad body) pass
// through untouched.
async function requestBounded(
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
    if (res.status === 429) gate?.retryAfter(res.headers.get("retry-after"));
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
    if (controller.signal.aborted) {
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
