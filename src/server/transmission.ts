// Transmission RPC client (VELV-413): the direct release-grab target. Own
// client, not send(): Transmission's RPC speaks a 409 session-id handshake
// and Basic auth instead of an API-key header. The module also owns the
// release identity tools the grab flow needs — the bencode info hash of a
// .torrent file and the btih of a magnet URI — and the one place a release's
// download URL is fetched, origin-restricted to the configured Prowlarr base.
// Every upstream reply field is unknown-typed and validated before use; the
// configured password never crosses to a client, and no failure message
// echoes the download URL (its query carries the Prowlarr API key).

import { createHash } from "node:crypto";

import {
  AppError,
  parseJson,
  readBounded,
  USER_AGENT,
  validateBaseUrl,
} from "./http.ts";
import type { IntegrationConfig } from "../lib/contracts.ts";
import type { ReleaseTransfer } from "../lib/releases.ts";

/** A torrent file larger than this is refused, by content-length header
 * before the read and by the bounded read itself during it. */
export const TORRENT_BYTES_MAX = 5 * 1024 * 1024;

const RPC_TIMEOUT_MS = 20_000;
// RPC replies are small JSON envelopes; the bound is an honesty cap, not a
// working size.
const RPC_REPLY_LIMIT = 2 * 1024 * 1024;
const REASON_MAX = 200;

let rpcTimeoutMs: number | undefined;

/** Test support: replaces the RPC and torrent-fetch timeout; undefined
 * restores the 20 s default. */
export function setTransmissionTimeoutForTest(ms: number | undefined): void {
  rpcTimeoutMs = ms;
}

// --- configuration gate ---

interface TransmissionEndpoint {
  url: string;
  username?: string;
  password?: string;
  downloadDir: string;
}

export function transmissionConfigured(config: IntegrationConfig): boolean {
  const t = config.transmission;
  return t !== undefined && t.url.trim() !== "";
}

function requireTransmission(config: IntegrationConfig): TransmissionEndpoint {
  const t = config.transmission;
  if (t === undefined || t.url.trim() === "") {
    throw new AppError(
      409,
      "not_configured",
      "Transmission is not configured.",
    );
  }
  return t;
}

// Session ids live in memory only (never persisted), one per url+username
// pair: a changed username means a different login, and one login's session
// id must never ride the other's request.
const sessions = new Map<string, string>();

/** Tests only: forget every stored session id. */
export function resetTransmissionSessions(): void {
  sessions.clear();
}

// --- bencode ---

// Depth cap: a hostile file can nest a million dicts, and the scanner must
// stay finite; real torrents nest a handful of levels.
const BENCODE_DEPTH_MAX = 64;

const INFO_KEY = "info";

// The scanner's one bounds-safe read: an out-of-range index reads -1, never
// a structural byte, so every compare below is on a number and past-the-end
// fails every check. One helper so every index read in the scanner shares
// the rule (noUncheckedIndexedAccess makes raw reads `number | undefined`).
function byteAt(bytes: Uint8Array, index: number): number {
  return index < bytes.length ? (bytes[index] ?? -1) : -1;
}

const HEX40_RE = /^[0-9a-f]{40}$/i;
const BASE32_RE = /^[a-z2-7]{32}$/i;

/** One bencode string's content span: strict digits-only length prefix, no
 * leading zero, fully inside the buffer. Null on any malformation. */
function scanString(
  bytes: Uint8Array,
  start: number,
): { start: number; end: number } | null {
  let p = start;
  for (;;) {
    const b = byteAt(bytes, p);
    if (b < 0x30 || b > 0x39) break;
    p++;
  }
  if (p === start || byteAt(bytes, p) !== 0x3a /* : */) return null;
  if (p - start > 1 && byteAt(bytes, start) === 0x30) return null;
  let len = 0;
  for (let i = start; i < p; i++) len = len * 10 + (byteAt(bytes, i) - 0x30);
  const contentStart = p + 1;
  if (len > bytes.length - contentStart) return null;
  return { start: contentStart, end: contentStart + len };
}

/** Position just past the complete bencode value starting at `start`, or -1
 * on any malformation. Depth-capped; never throws. */
function scanValue(bytes: Uint8Array, start: number, depth: number): number {
  if (depth > BENCODE_DEPTH_MAX || start >= bytes.length) return -1;
  const c = byteAt(bytes, start);
  if (c === 0x69 /* i */) {
    let p = start + 1;
    let negative = false;
    if (byteAt(bytes, p) === 0x2d /* - */) {
      negative = true;
      p++;
    }
    const digitsStart = p;
    for (;;) {
      const b = byteAt(bytes, p);
      if (b < 0x30 || b > 0x39) break;
      p++;
    }
    if (p === digitsStart || byteAt(bytes, p) !== 0x65 /* e */) return -1;
    // Strict integers: no leading zeros, no "-0".
    if (p - digitsStart > 1 && byteAt(bytes, digitsStart) === 0x30) return -1;
    if (
      negative &&
      p - digitsStart === 1 &&
      byteAt(bytes, digitsStart) === 0x30
    )
      return -1;
    return p + 1;
  }
  if (c >= 0x30 && c <= 0x39) {
    const s = scanString(bytes, start);
    return s === null ? -1 : s.end;
  }
  if (c === 0x6c /* l */ || c === 0x64 /* d */) {
    let p = start + 1;
    for (;;) {
      const b = byteAt(bytes, p);
      if (b === -1) return -1;
      if (b === 0x65 /* e */) return p + 1;
      if (c === 0x64) {
        // Dict keys are byte strings; anything else is malformed.
        const key = scanString(bytes, p);
        if (key === null) return -1;
        p = key.end;
        if (p >= bytes.length) return -1;
      }
      p = scanValue(bytes, p, depth + 1);
      if (p < 0) return -1;
    }
  }
  return -1;
}

/** SHA-1 over the exact bencoded bytes of the top-level `info` dictionary —
 * the info hash every BitTorrent client keys a torrent by, lowercase hex.
 * Null for anything that is not a well-formed torrent file; never throws.
 * The whole document must parse: a truncated file is not a torrent, and the
 * `info` value must be a dict ('d'), not a bare string or list. */
export function torrentInfoHash(bytes: Uint8Array): string | null {
  if (bytes.length < 2 || byteAt(bytes, 0) !== 0x64 /* d */) return null;
  let info: { start: number; end: number } | null = null;
  let p = 1;
  for (;;) {
    const b = byteAt(bytes, p);
    if (b === -1) return null;
    if (b === 0x65 /* e */) {
      // The top-level dict must close at the last byte: trailing bytes are
      // not a torrent.
      if (p !== bytes.length - 1) return null;
      break;
    }
    const key = scanString(bytes, p);
    if (key === null) return null;
    // Keys are bytes; a latin1 decode reads ASCII keys exactly, so the
    // "info" comparison needs no byte loop.
    const isInfo =
      key.end - key.start === INFO_KEY.length &&
      Buffer.from(bytes.subarray(key.start, key.end)).toString("latin1") ===
        INFO_KEY;
    const valueEnd = scanValue(bytes, key.end, 1);
    if (valueEnd < 0) return null;
    if (isInfo && info === null) {
      if (byteAt(bytes, key.end) !== 0x64) return null;
      info = { start: key.end, end: valueEnd };
    }
    p = valueEnd;
  }
  if (info === null) return null;
  return createHash("sha1")
    .update(bytes.subarray(info.start, info.end))
    .digest("hex");
}

// RFC 4648 base32 (A–Z, 2–7), unpadded: 32 chars are exactly 160 bits, the
// 20 bytes of the SHA-1 info hash.
function base32Hash(value: string): string | null {
  const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let acc = 0;
  let bits = 0;
  const out = new Uint8Array(20);
  let outPos = 0;
  for (const ch of value) {
    const idx = ALPHABET.indexOf(ch);
    if (idx < 0) return null;
    acc = (acc << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out[outPos++] = (acc >>> (bits - 8)) & 0xff;
      bits -= 8;
    }
  }
  if (outPos !== 20) return null;
  return Buffer.from(out).toString("hex");
}

/** The btih of a magnet URI: a 40-hex value as-is (lowercased), a 32-char
 * base32 value decoded to hex. Null otherwise — hashless magnets carry no
 * identity, and the grab flow treats null as "no identity to record". */
export function magnetInfoHash(magnet: string): string | null {
  if (typeof magnet !== "string") return null;
  let url: URL;
  try {
    url = new URL(magnet);
  } catch {
    return null;
  }
  if (url.protocol !== "magnet:") return null;
  for (const xt of url.searchParams.getAll("xt")) {
    if (!xt.toLowerCase().startsWith("urn:btih:")) continue;
    const value = xt.slice("urn:btih:".length);
    if (HEX40_RE.test(value)) return value.toLowerCase();
    if (BASE32_RE.test(value)) return base32Hash(value.toUpperCase());
    return null;
  }
  return null;
}

// --- RPC ---

// Boundary DTOs — field values stay unknown until the strict checks below
// validate them.

interface RpcEnvelopeDto {
  result?: unknown;
  arguments?: unknown;
}

interface TorrentAddArgumentsDto {
  "torrent-added"?: unknown;
  "torrent-duplicate"?: unknown;
}

interface TorrentDto {
  hashString?: unknown;
  percentDone?: unknown;
  status?: unknown;
  error?: unknown;
  errorString?: unknown;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function clipReason(value: string): string {
  return value.slice(0, REASON_MAX);
}

// An error path that returns without reading the body leaves the undici
// socket busy until the Response is garbage collected (VELV-217); cancelling
// an already-dead stream is best-effort.
async function discardBody(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // ignore
  }
}

// Mirror of http.ts's isDeadlineAbort (not exported): a deadline surfaces as
// the failing call's own abort reason.
function isDeadlineAbort(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === "AbortError" || err.name === "TimeoutError")
  );
}

/** One RPC call with the 409 handshake. Basic auth rides only when a
 * username is stored (the password defaults to ""). A 409 reply names the
 * session id the retry must carry; one retry — a second 409 is a refusal
 * this module cannot fix. Proven refusals carry `upstreamStatus`; deadline
 * aborts are upstream_timeout; every other failure upstream_unavailable. */
async function rpc(
  endpoint: TransmissionEndpoint,
  method: string,
  args: Record<string, unknown>,
): Promise<RpcEnvelopeDto> {
  const base = validateBaseUrl(endpoint.url);
  const sessionKey = `${base}\n${endpoint.username ?? ""}`;
  const auth =
    endpoint.username !== undefined && endpoint.username !== ""
      ? `Basic ${Buffer.from(`${endpoint.username}:${endpoint.password ?? ""}`).toString("base64")}`
      : undefined;
  const timeoutMs = rpcTimeoutMs ?? RPC_TIMEOUT_MS;
  const send = async (session: string | undefined): Promise<Response> => {
    try {
      return await fetch(`${base}/transmission/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": USER_AGENT,
          ...(auth ? { Authorization: auth } : {}),
          ...(session ? { "X-Transmission-Session-Id": session } : {}),
        },
        body: JSON.stringify({ method, arguments: args }),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      if (err instanceof AppError) throw err;
      if (isDeadlineAbort(err)) {
        throw new AppError(
          504,
          "upstream_timeout",
          "Transmission did not respond in time.",
        );
      }
      throw new AppError(
        502,
        "upstream_unavailable",
        "Transmission could not be reached.",
      );
    }
  };

  try {
    let res = await send(sessions.get(sessionKey));
    if (res.status === 409) {
      const session = res.headers.get("X-Transmission-Session-Id");
      await discardBody(res);
      if (session === null) {
        throw new AppError(
          502,
          "upstream_bad_response",
          "Transmission asked for a session id but did not send one.",
        );
      }
      sessions.set(sessionKey, session);
      res = await send(session);
      if (res.status === 409) {
        await discardBody(res);
        throw new AppError(
          502,
          "upstream_bad_response",
          "Transmission did not accept the session id.",
        );
      }
    }
    if (res.status === 401) {
      await discardBody(res);
      throw new AppError(
        401,
        "upstream_auth",
        "Transmission rejected the stored credentials.",
        res.status,
      );
    }
    if (res.status === 403) {
      await discardBody(res);
      throw new AppError(
        403,
        "upstream_forbidden",
        "Transmission denied access to the requested resource.",
        res.status,
      );
    }
    if (!res.ok) {
      await discardBody(res);
      throw new AppError(
        502,
        "upstream_unavailable",
        "Transmission reported an unexpected error.",
        res.status,
      );
    }
    const envelope = asRecord(
      parseJson<unknown>(
        await readBounded(res, RPC_REPLY_LIMIT, "transmission"),
        "transmission",
      ),
    );
    if (envelope === null) {
      throw new AppError(
        502,
        "upstream_bad_response",
        "Transmission returned an unexpected reply.",
      );
    }
    return envelope;
  } catch (err) {
    // The post-fetch reads can also abort or reset mid-stream; classify them
    // like the send itself.
    if (err instanceof AppError) throw err;
    if (isDeadlineAbort(err)) {
      throw new AppError(
        504,
        "upstream_timeout",
        "Transmission did not respond in time.",
      );
    }
    throw new AppError(
      502,
      "upstream_unavailable",
      "Transmission could not be reached.",
    );
  }
}

// --- status probe ---

export type TransmissionStatus =
  | { configured: false }
  | { configured: true; appName: "Transmission"; version: string };

/** One session-get: the version proves the endpoint is a Transmission this
 * module can talk to honestly about. Unconfigured answers directly, so the
 * settings probe never turns a missing config into an upstream error. */
export async function transmissionStatus(
  config: IntegrationConfig,
): Promise<TransmissionStatus> {
  if (!transmissionConfigured(config)) return { configured: false };
  const t = requireTransmission(config);
  const envelope = await rpc(t, "session-get", {});
  const args = asRecord(envelope.arguments);
  const version = args === null ? undefined : asString(args.version);
  if (envelope.result !== "success" || version === undefined) {
    throw new AppError(
      502,
      "upstream_bad_response",
      "Transmission returned an unexpected status reply.",
    );
  }
  return { configured: true, appName: "Transmission", version };
}

// --- add ---

export type TransmissionAddSource = { bytes: Uint8Array } | { magnet: string };

export type TransmissionAddResult =
  | { outcome: "added"; hash: string }
  | { outcome: "duplicate"; hash: string }
  | { outcome: "failed"; reason: string }
  | { outcome: "unknown"; reason: string };

/** One torrent-add with the configured download dir, unpaused. The reply's
 * 40-hex hashString wins when valid, else the caller's expected hash; a
 * success envelope that names neither row — or no usable hash at all — is
 * honestly unknown, never guessed. */
export async function addTransmissionTorrent(
  config: IntegrationConfig,
  source: TransmissionAddSource,
  expectedHash: string | null,
): Promise<TransmissionAddResult> {
  const t = requireTransmission(config);
  const args: Record<string, unknown> = {
    "download-dir": t.downloadDir,
    paused: false,
  };
  if ("bytes" in source) {
    args.metainfo = Buffer.from(source.bytes).toString("base64");
  } else {
    args.filename = source.magnet;
  }
  let envelope: RpcEnvelopeDto;
  try {
    envelope = await rpc(t, "torrent-add", args);
  } catch (err) {
    if (!(err instanceof AppError)) throw err;
    // A proven refusal (Transmission answered with a status below 500) is a
    // failed send; a 5xx, a timeout, or a reply we cannot read leaves the
    // outcome honestly unknown.
    if (err.upstreamStatus !== undefined && err.upstreamStatus < 500) {
      return { outcome: "failed", reason: clipReason(err.message) };
    }
    return { outcome: "unknown", reason: clipReason(err.message) };
  }
  if (envelope.result !== "success") {
    // Transmission's own refusal words, when it sent any; an envelope whose
    // result is not even a string proves nothing either way.
    const reason = asString(envelope.result);
    if (reason === undefined) {
      return {
        outcome: "unknown",
        reason: "Transmission returned an unexpected add reply.",
      };
    }
    return { outcome: "failed", reason: clipReason(reason) };
  }
  const argsDto = asRecord(envelope.arguments) as TorrentAddArgumentsDto | null;
  const addedRow = argsDto === null ? null : asRecord(argsDto["torrent-added"]);
  const duplicateRow =
    argsDto === null ? null : asRecord(argsDto["torrent-duplicate"]);
  const row = addedRow ?? duplicateRow;
  if (row === null) {
    return {
      outcome: "unknown",
      reason: "Transmission did not confirm the add.",
    };
  }
  const hashString = asString((row as TorrentDto).hashString);
  const hash =
    hashString !== undefined && HEX40_RE.test(hashString)
      ? hashString.toLowerCase()
      : expectedHash !== null && HEX40_RE.test(expectedHash)
        ? expectedHash
        : null;
  if (hash === null) {
    return {
      outcome: "unknown",
      reason: "Transmission did not report the torrent's hash.",
    };
  }
  return addedRow !== null
    ? { outcome: "added", hash }
    : { outcome: "duplicate", hash };
}

// --- progress ---

// Transmission status numbers: 0 stopped, 1/2 checking, 3/5 the wait
// states, 4 downloading, 6 seeding. Numbers this module does not know read
// as queued — a state, never a guess.
const STATUS_STATES: Record<number, ReleaseTransfer["state"]> = {
  0: "stopped",
  1: "checking",
  2: "checking",
  3: "queued",
  4: "downloading",
  5: "queued",
  6: "seeding",
};

function statusState(value: unknown): ReleaseTransfer["state"] {
  const state = typeof value === "number" ? STATUS_STATES[value] : undefined;
  return state ?? "queued";
}

function percentOf(value: unknown): number {
  const done =
    typeof value === "number" && Number.isFinite(value)
      ? Math.min(1, Math.max(0, value))
      : 0;
  return Math.round(done * 100);
}

/** One torrent-get for the given hashes: the observed live transfer state
 * per hash. Torrents Transmission does not hold are absent from the map —
 * absence is the proof, never a faked row. */
export async function transmissionProgress(
  config: IntegrationConfig,
  hashes: string[],
): Promise<Map<string, ReleaseTransfer>> {
  const transfers = new Map<string, ReleaseTransfer>();
  if (hashes.length === 0) return transfers;
  const t = requireTransmission(config);
  const envelope = await rpc(t, "torrent-get", {
    ids: hashes,
    fields: ["hashString", "percentDone", "status", "error", "errorString"],
  });
  if (envelope.result !== "success") {
    throw new AppError(
      502,
      "upstream_bad_response",
      "Transmission returned an unexpected progress reply.",
    );
  }
  const args = asRecord(envelope.arguments);
  const torrents = args === null ? undefined : args.torrents;
  if (!Array.isArray(torrents)) {
    throw new AppError(
      502,
      "upstream_bad_response",
      "Transmission returned an unexpected progress reply.",
    );
  }
  for (const entry of torrents) {
    const row = asRecord(entry) as TorrentDto | null;
    if (row === null) continue;
    const hashString = asString(row.hashString);
    // A torrent without a usable 40-hex hash cannot key the map; skip it
    // rather than guess.
    if (hashString === undefined || !HEX40_RE.test(hashString)) continue;
    // A non-zero error field is Transmission's own verdict: it wins over
    // the status number and carries its error words.
    const hasError =
      typeof row.error === "number" &&
      Number.isFinite(row.error) &&
      row.error !== 0;
    const state = hasError ? "error" : statusState(row.status);
    const errorString = asString(row.errorString);
    transfers.set(hashString.toLowerCase(), {
      state,
      percent: percentOf(row.percentDone),
      ...(state === "error" && errorString !== undefined
        ? { error: clipReason(errorString) }
        : {}),
    });
  }
  return transfers;
}

// --- torrent fetch ---

/** The one place a release's download URL is fetched. The URL is
 * upstream-controlled input: its origin must equal the configured Prowlarr
 * base origin, so Velvarr never fetches from a host Prowlarr did not name.
 * A 3xx whose Location is a magnet URI is a valid answer (the release's
 * file is only a pointer); any other redirect would be a second fetch from
 * an unvetted host and is refused. The bytes are bencode-validated before
 * anyone depends on them: an HTML error page answering 200 is
 * torrent_invalid, not a grab. */
export async function fetchTransmissionTorrent(
  prowlarrOrigin: string,
  downloadUrl: string,
): Promise<{ bytes: Uint8Array } | { magnet: string }> {
  let target: URL;
  let origin: URL;
  try {
    target = new URL(downloadUrl);
    origin = new URL(prowlarrOrigin);
  } catch {
    throw new AppError(
      502,
      "torrent_unavailable",
      "The release's download link is not a usable URL.",
    );
  }
  if (
    target.username ||
    target.password ||
    (target.protocol !== "http:" && target.protocol !== "https:") ||
    target.origin !== origin.origin
  ) {
    throw new AppError(
      502,
      "torrent_unavailable",
      "The release's download link does not point at the configured Prowlarr.",
    );
  }
  const timeoutMs = rpcTimeoutMs ?? RPC_TIMEOUT_MS;
  let res: Response;
  try {
    res = await fetch(target, {
      method: "GET",
      headers: {
        Accept: "application/x-bittorrent, */*",
        "User-Agent": USER_AGENT,
      },
      redirect: "manual",
      credentials: "omit",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (err instanceof AppError) throw err;
    if (isDeadlineAbort(err)) {
      throw new AppError(
        504,
        "torrent_unavailable",
        "The torrent file did not arrive in time.",
      );
    }
    throw new AppError(
      502,
      "torrent_unavailable",
      "The torrent file could not be fetched.",
    );
  }
  if (res.status >= 300 && res.status < 400) {
    const location = res.headers.get("location");
    await discardBody(res);
    if (location === null) {
      throw new AppError(
        502,
        "torrent_unavailable",
        "Prowlarr redirected without a destination.",
      );
    }
    let redirected: URL;
    try {
      redirected = new URL(location, target);
    } catch {
      throw new AppError(
        502,
        "torrent_unavailable",
        "Prowlarr redirected to an unusable destination.",
      );
    }
    if (redirected.protocol !== "magnet:") {
      throw new AppError(
        502,
        "torrent_unavailable",
        "Prowlarr redirected the torrent file to another server.",
      );
    }
    return { magnet: location };
  }
  if (!res.ok) {
    await discardBody(res);
    throw new AppError(
      502,
      "torrent_unavailable",
      `Prowlarr reported HTTP ${res.status} for the torrent file.`,
    );
  }
  const length = Number(res.headers.get("content-length"));
  if (Number.isInteger(length) && length > TORRENT_BYTES_MAX) {
    await discardBody(res);
    throw new AppError(
      502,
      "torrent_too_large",
      "The torrent file is larger than the 5 MB cap.",
    );
  }
  let bytes: Uint8Array;
  try {
    bytes = await readBounded(res, TORRENT_BYTES_MAX, "prowlarr");
  } catch (err) {
    if (err instanceof AppError && err.code === "upstream_bad_response") {
      // readBounded's oversize error names Prowlarr; the grab flow knows
      // this condition as torrent_too_large.
      throw new AppError(
        502,
        "torrent_too_large",
        "The torrent file is larger than the 5 MB cap.",
      );
    }
    if (isDeadlineAbort(err)) {
      throw new AppError(
        504,
        "torrent_unavailable",
        "The torrent file did not arrive in time.",
      );
    }
    if (err instanceof AppError) throw err;
    throw new AppError(
      502,
      "torrent_unavailable",
      "The torrent file could not be fetched.",
    );
  }
  if (torrentInfoHash(bytes) === null) {
    throw new AppError(
      502,
      "torrent_invalid",
      "The downloaded file is not a valid torrent file.",
    );
  }
  return { bytes };
}
