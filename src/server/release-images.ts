// Screenshot art for the PornoLab Discover rail (VELV-430): the release's
// own public topic page is read in the background, its first post image is
// cached in memory and served same-origin under /api/releases/image/<ref>,
// and the tile labels it "Screenshot" whenever no catalog poster rendered.
//
// Honesty rule: this is the release's own art, never another title's, and
// the browser never sees a PornoLab or image-host URL — the wire carries
// only this origin's ref path. Absent fields stay absent: a tile without a
// cached topic image carries no screenshot, and a failed read is cached as
// empty under the short TTL instead of surfacing as an error chip.
//
// Untrusted input: topic HTML, image URLs and image bytes all come from
// public remote hosts. topicId accepts only the exact PornoLab topic shape
// (the infoUrl itself is never fetched — the page URL is rebuilt from the
// digits); parseTopicImages never throws and every extracted URL passes
// imageUrlOk; safeGet follows no redirects and sends no cookies or
// credentials; guardedLookup refuses when any DNS answer lands in the
// private, loopback, link-local, CGNAT, benchmark, multicast or reserved
// ranges (IPv4-mapped IPv6 judged as IPv4), so the checked address is the
// connected one.
//
// Bounds: page 2 MiB / 10 s, image 5 MiB / 10 s; at most 2 page fetches at
// once ≥ 500 ms apart and 4 image fetches at once ≥ 50 ms apart (FIFO
// waiters); topic cache 24 h on a hit, 30 min on a miss or failure, FIFO
// cap 1000; source cache 24 h, 32 MiB total FIFO; resized variants persist
// on disk through the artwork store, content-addressed by the source bytes'
// sha256. A rail build schedules at most RELEASE_CAP topics. Scheduled
// paths never throw and never wait the caller: a thrown fetch degrades
// that topic to the short miss TTL. Nothing runs at module load — all
// fetches start from releaseTiles' explicit schedule call.

import { lookup } from "node:dns";
import type { LookupAddress, LookupOptions } from "node:dns";
import { request } from "node:https";
import type { ClientRequest } from "node:http";
import { BlockList, isIP } from "node:net";
import {
  lookupArtworkVariant,
  rememberArtworkVariant,
  artworkVariantFor,
  type ArtworkWidth,
} from "./artwork-store.ts";
import { AppError, USER_AGENT } from "./http.ts";

// --- bounds (see the header comment) ---

const TOPIC_URL_MAX_CHARS = 200;
const IMAGE_URL_MAX_CHARS = 500;
const PAGE_MAX_BYTES = 2 * 1024 * 1024;
const PAGE_TIMEOUT_MS = 10_000;
const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const IMAGE_TIMEOUT_MS = 10_000;
const PAGE_SPACING_MS = 500;
const IMAGE_SPACING_MS = 50;
const TOPIC_CACHE_MAX = 1000;
const TOPIC_TTL_HIT_MS = 24 * 60 * 60_000;
const TOPIC_TTL_MISS_MS = 30 * 60_000;
const SOURCE_TTL_MS = 24 * 60 * 60_000;
const SOURCE_CACHE_MAX_BYTES = 32 * 1024 * 1024;

const TOPIC_HOST = "pornolab.net";
// v1 emits and serves index 0 only.
const REF_SHAPE = /^[1-9]\d{0,8}-\d$/;

const SOURCE_MIME_TYPES: Record<string, true> = {
  "image/jpeg": true,
  "image/png": true,
  "image/webp": true,
  "image/gif": true,
  "image/avif": true,
};

// --- URL gates: only the exact shapes pass ---

/** Accepts only `https://pornolab.net/forum/viewtopic.php?t=<1-9 digits>`:
 * https, that host, no port, no userinfo, exactly one query param, URL at
 * most 200 chars. Returns the digits, else null. The page fetch rebuilds
 * the URL from the digits — the infoUrl itself is never fetched. */
export function topicId(url: string | null | undefined): string | null {
  if (url === null || url === undefined || url.length > TOPIC_URL_MAX_CHARS) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.hostname !== TOPIC_HOST ||
    parsed.port !== "" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.pathname !== "/forum/viewtopic.php" ||
    parsed.hash !== "" ||
    [...parsed.searchParams.keys()].length !== 1
  ) {
    return null;
  }
  const id = parsed.searchParams.get("t") ?? "";
  return /^[1-9]\d{0,8}$/.test(id) ? id : null;
}

/** A post image URL that may leave this process: normalized https href, or
 * null. No IP-literal host, no userinfo, no port, the host must include a
 * dot and must not end in `.local`/`.internal`, at most 500 chars. DNS is
 * judged at connect time by guardedLookup, not here. */
export function imageUrlOk(raw: string): string | null {
  if (raw.length === 0 || raw.length > IMAGE_URL_MAX_CHARS) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (parsed.username !== "" || parsed.password !== "" || parsed.port !== "") {
    return null;
  }
  // WHATWG parsing normalizes odd host spellings first, so this one check
  // covers dotted quad, hex and bracketed IPv6 literals alike.
  const host = parsed.hostname.replaceAll(/^\[|\]$/g, "");
  if (isIP(host) !== 0) return null;
  if (!host.includes(".")) return null;
  if (host.endsWith(".local") || host.endsWith(".internal")) return null;
  return parsed.href;
}

// The refusal list: private, loopback, link-local, CGNAT, IETF protocol
// assignments, TEST-NETs, benchmarking, multicast and reserved space, v4
// and v6. IPv4-mapped IPv6 is unwrapped and judged as its IPv4 self, so no
// spelling slips past; the mapped range itself must NOT be listed here —
// Node judges every IPv4 check in mapped space, so a listed ::ffff:0:0/96
// would block every public IPv4 address too.
const blocked = new BlockList();
blocked.addSubnet("0.0.0.0", 8, "ipv4");
blocked.addSubnet("10.0.0.0", 8, "ipv4");
blocked.addSubnet("100.64.0.0", 10, "ipv4");
blocked.addSubnet("127.0.0.0", 8, "ipv4");
blocked.addSubnet("169.254.0.0", 16, "ipv4");
blocked.addSubnet("172.16.0.0", 12, "ipv4");
blocked.addSubnet("192.0.0.0", 24, "ipv4");
blocked.addSubnet("192.0.2.0", 24, "ipv4");
blocked.addSubnet("198.18.0.0", 15, "ipv4");
blocked.addSubnet("198.51.100.0", 24, "ipv4");
blocked.addSubnet("203.0.113.0", 24, "ipv4");
blocked.addSubnet("192.168.0.0", 16, "ipv4");
blocked.addSubnet("224.0.0.0", 4, "ipv4");
blocked.addSubnet("240.0.0.0", 4, "ipv4");
blocked.addSubnet("::", 128, "ipv6");
blocked.addSubnet("::1", 128, "ipv6");
blocked.addSubnet("100::", 64, "ipv6");
blocked.addSubnet("2001:db8::", 32, "ipv6");
blocked.addSubnet("fc00::", 7, "ipv6");
blocked.addSubnet("fe80::", 10, "ipv6");
blocked.addSubnet("ff00::", 8, "ipv6");

/** True when the address must never be connected: any non-IP string, any
 * listed private/loopback/link-local/CGNAT/benchmark/multicast/reserved
 * range. An IPv4-mapped IPv6 answer is judged as the IPv4 it carries. */
export function isBlockedAddress(address: string): boolean {
  if (isIP(address) === 0) return true;
  const lowered = address.toLowerCase();
  const mapped = lowered.startsWith("::ffff:")
    ? lowered.slice("::ffff:".length)
    : null;
  const judged = mapped !== null && isIP(mapped) === 4 ? mapped : address;
  return blocked.check(judged, isIP(judged) === 4 ? "ipv4" : "ipv6");
}

type Resolve = (
  hostname: string,
  options: LookupOptions,
  callback: (
    err: Error | null,
    address: string | LookupAddress[],
    family?: number,
  ) => void,
) => void;

const defaultResolve: Resolve = (hostname, options, callback) => {
  // all: true — guardedLookup judges every answer, so one address per
  // family would hide the blocked one.
  lookup(hostname, { ...options, all: true }, (err, addresses) => {
    callback(err, addresses ?? []);
  });
};

/** The transport's lookup: resolves, then refuses when ANY answer is
 * blocked or the list is empty. Runs at connect time, so the checked
 * address is the connected one. The resolve param exists purely as a test
 * seam. */
export function guardedLookup(
  hostname: string,
  options: LookupOptions,
  cb: (
    err: Error | null,
    address: string | LookupAddress[],
    family?: number,
  ) => void,
  resolve: Resolve = defaultResolve,
): void {
  resolve(hostname, { ...options, all: true }, (err, address) => {
    if (err !== null) {
      cb(err, "");
      return;
    }
    const answers = Array.isArray(address)
      ? address
      : [{ address, family: isIP(address) }];
    if (
      answers.length === 0 ||
      answers.some((answer) => isBlockedAddress(answer.address))
    ) {
      cb(new Error(`release-images: dns for ${hostname} refused.`), "");
      return;
    }
    cb(null, answers);
  });
}

// --- parsing: the first post body's post images, untrusted HTML ---

const POST_BODY_MARKER = `class="post_body"`;
const VAR_TAG = /<var\b[^>]*>/gi;
const CLASS_ATTR = /\bclass="([^"]*)"/i;
const TITLE_ATTR = /\btitle="([^"]*)"/i;
const IMAGE_CLASS = "postImg";
const ALIGNED_CLASS = "postImgAligned";

/** Reads ONLY the first post body (from `class="post_body"` to the next
 * post body, or the end of the page) and extracts
 * `<var class="postImg" title="URL">` images: https only, no IP literal,
 * userinfo, port or `.local`/`.internal` host, at most 500 chars; `.gif`
 * paths skipped; duplicates dropped. Prefers non-aligned images
 * (`postImgAligned` marks a cover-style image) and falls back to the first
 * found; returns the one chosen URL or null. Never throws on any input.
 *
 * ponytail: v1 fetches only the first image; extend to
 * `TopicImages {cover, shots}` for a cover tier or VELV-431's refresh
 * work. */
export function parseTopicImages(html: string): string | null {
  const start = html.indexOf(POST_BODY_MARKER);
  if (start < 0) return null;
  const next = html.indexOf(POST_BODY_MARKER, start + POST_BODY_MARKER.length);
  const body = html.slice(start, next < 0 ? html.length : next);
  const plain: string[] = [];
  const aligned: string[] = [];
  const seen = new Set<string>();
  for (const match of body.matchAll(VAR_TAG)) {
    const tag = match[0] ?? "";
    const classAttr = CLASS_ATTR.exec(tag)?.[1] ?? "";
    if (!classAttr.includes(IMAGE_CLASS)) continue;
    const title = TITLE_ATTR.exec(tag)?.[1];
    if (title === undefined) continue;
    const href = imageUrlOk(title.replaceAll("&amp;", "&"));
    if (href === null) continue;
    // new URL on a normalized href cannot throw.
    if (new URL(href).pathname.toLowerCase().endsWith(".gif")) continue;
    if (seen.has(href)) continue;
    seen.add(href);
    (classAttr.includes(ALIGNED_CLASS) ? aligned : plain).push(href);
  }
  return plain[0] ?? aligned[0] ?? null;
}

// --- transport: https only, bounded, connect-time DNS gate ---

export type Transport = (
  url: string,
  limits: { timeoutMs: number; maxBytes: number; accept: string },
) => Promise<{ bytes: Uint8Array; contentType: string }>;

let transport: Transport = safeGet;

/** Test seam: replaces the transport every fetch goes through; undefined
 * restores safeGet. */
export function setTransportForTest(fn: Transport | undefined): void {
  transport = fn ?? safeGet;
}

function safeGet(
  url: string,
  limits: { timeoutMs: number; maxBytes: number; accept: string },
): Promise<{ bytes: Uint8Array; contentType: string }> {
  const { promise, resolve, reject } = Promise.withResolvers<{
    bytes: Uint8Array;
    contentType: string;
  }>();
  let settled = false;
  let req: ClientRequest | undefined;
  const finish = (
    err: Error | null,
    result?: { bytes: Uint8Array; contentType: string },
  ): void => {
    if (settled) return;
    settled = true;
    clearTimeout(deadline);
    if (err !== null && result === undefined) {
      reject(err);
    } else {
      resolve(result ?? { bytes: new Uint8Array(0), contentType: "text/html" });
    }
  };
  const deadline = setTimeout(() => {
    req?.destroy(new Error(`release-images: ${url} timed out.`));
  }, limits.timeoutMs);
  req = request(
    new URL(url),
    {
      method: "GET",
      headers: { accept: limits.accept, "user-agent": USER_AGENT },
      lookup: guardedLookup,
    },
    (response) => {
      const status = response.statusCode ?? 0;
      // No redirects: any non-200 refuses after draining the body.
      if (status !== 200) {
        response.resume();
        finish(new Error(`release-images: ${url} answered ${status}.`));
        return;
      }
      const declared = Number(response.headers["content-length"] ?? "");
      if (Number.isFinite(declared) && declared > limits.maxBytes) {
        response.destroy();
        finish(new Error(`release-images: ${url} exceeds the byte cap.`));
        return;
      }
      const contentType =
        String(response.headers["content-type"] ?? "")
          .split(";")[0]
          ?.trim()
          .toLowerCase() ?? "";
      const chunks: Buffer[] = [];
      let total = 0;
      response.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > limits.maxBytes) {
          req?.destroy();
          finish(new Error(`release-images: ${url} exceeds the byte cap.`));
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => {
        finish(null, {
          bytes: new Uint8Array(Buffer.concat(chunks)),
          contentType,
        });
      });
      response.on("error", (err: Error) => finish(err));
    },
  );
  req.on("error", (err: Error) => finish(err));
  req.end();
  return promise;
}

// --- politeness: lane limits with spacing, FIFO waiters ---

class Gate {
  private readonly limit: number;
  private spacingMs: number;
  private active = 0;
  private lastStart = 0;
  private readonly waiters: (() => void)[] = [];

  constructor(limit: number, spacingMs: number) {
    this.limit = limit;
    this.spacingMs = spacingMs;
  }

  setSpacing(ms: number): void {
    this.spacingMs = ms;
  }

  async run<T>(job: () => Promise<T>): Promise<T> {
    await this.admit();
    try {
      return await job();
    } finally {
      this.active -= 1;
      this.pump();
    }
  }

  private admit(): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    this.waiters.push(resolve);
    this.pump();
    return promise;
  }

  private pump(): void {
    while (this.active < this.limit && this.waiters.length > 0) {
      const wait = this.lastStart + this.spacingMs - Date.now();
      if (wait > 0) {
        setTimeout(() => this.pump(), wait);
        return;
      }
      this.lastStart = Date.now();
      this.active += 1;
      this.waiters.shift()!();
    }
  }
}

const pageGate = new Gate(2, PAGE_SPACING_MS);
const imageGate = new Gate(4, IMAGE_SPACING_MS);

/** Test seam: overrides the minimum spacing between page fetch starts;
 * undefined restores the default. */
export function setPageSpacingForTest(ms: number | undefined): void {
  pageGate.setSpacing(ms ?? PAGE_SPACING_MS);
}

// --- topic cache: id → first image, reads scheduled in the background ---

type TopicEntry = { at: number; first: string | null };

const topicCache = new Map<string, TopicEntry>();
const topicJobs = new Map<string, Promise<void>>();

function freshTopic(id: string): TopicEntry | undefined {
  const entry = topicCache.get(id);
  if (entry === undefined) return undefined;
  const ttl = entry.first === null ? TOPIC_TTL_MISS_MS : TOPIC_TTL_HIT_MS;
  if (Date.now() - entry.at >= ttl) {
    topicCache.delete(id);
    return undefined;
  }
  return entry;
}

function rememberTopic(id: string, first: string | null): void {
  if (topicCache.size >= TOPIC_CACHE_MAX && !topicCache.has(id)) {
    const oldest = topicCache.keys().next().value;
    if (oldest !== undefined) topicCache.delete(oldest);
  }
  topicCache.set(id, { at: Date.now(), first });
}

/** The topic's read state for one tile decision: undefined when unknown or
 * no longer fresh, null when the read finished without an image (or
 * failed — fresh under the short miss TTL), else the first image URL. */
export function peekTopic(id: string): string | null | undefined {
  const entry = freshTopic(id);
  return entry === undefined ? undefined : entry.first;
}

function topicUrl(id: string): string {
  return `https://${TOPIC_HOST}/forum/viewtopic.php?t=${id}`;
}

async function runTopicJob(id: string): Promise<void> {
  try {
    const page = await pageGate.run(() =>
      transport(topicUrl(id), {
        timeoutMs: PAGE_TIMEOUT_MS,
        maxBytes: PAGE_MAX_BYTES,
        accept: "text/html",
      }),
    );
    // The page is windows-1251; latin1 keeps the ASCII markup and image
    // URLs byte-exact, and the Cyrillic text this parse never reads turns
    // into mojibake that stays inside the sliced post body.
    const html = Buffer.from(page.bytes).toString("latin1");
    rememberTopic(id, parseTopicImages(html));
  } catch {
    // A failed read is cached as empty under the short TTL: the rail
    // degrades to text and a later load retries. Never throws.
    rememberTopic(id, null);
  }
}

function startTopicJob(id: string): Promise<void> {
  const joined = topicJobs.get(id);
  if (joined !== undefined) return joined;
  const job = runTopicJob(id);
  topicJobs.set(id, job);
  void job
    .finally(() => {
      topicJobs.delete(id);
    })
    .catch(() => {});
  return job;
}

/** Schedules background topic reads for the given release infoUrls — never
 * throws, never waits, and never starts a read that is already fresh or
 * already in flight. */
export function scheduleTopicImages(
  infoUrls: (string | null | undefined)[],
): void {
  for (const infoUrl of infoUrls) {
    const id = topicId(infoUrl);
    if (id === null || freshTopic(id) !== undefined) continue;
    startTopicJob(id);
  }
}

/** Schedules and awaits one infoUrl's read; a test helper that answers the
 * same string-or-null peekTopic will hold afterwards. */
export async function loadTopicImages(url: string): Promise<string | null> {
  const id = topicId(url);
  if (id === null) return null;
  const fresh = freshTopic(id);
  if (fresh !== undefined) return fresh.first;
  await startTopicJob(id);
  const settled = peekTopic(id);
  return settled === undefined ? null : settled;
}

/** Test seam: drops every cached topic entry and source entry, and the
 * in-flight handles. */
export function resetImageCaches(): void {
  topicCache.clear();
  topicJobs.clear();
  sourceCache.clear();
  sourceJobs.clear();
  sourceCacheBytes = 0;
}

// --- source cache: url → fetched bytes, served through the ref route ---

type SourceBytes = { bytes: Uint8Array; contentType: string };

const sourceCache = new Map<string, { at: number } & SourceBytes>();
const sourceJobs = new Map<string, Promise<SourceBytes>>();
let sourceCacheBytes = 0;

function freshSource(url: string): SourceBytes | undefined {
  const entry = sourceCache.get(url);
  if (entry === undefined) return undefined;
  if (Date.now() - entry.at >= SOURCE_TTL_MS) {
    sourceCache.delete(url);
    sourceCacheBytes -= entry.bytes.length;
    return undefined;
  }
  return { bytes: entry.bytes, contentType: entry.contentType };
}

function rememberSource(
  url: string,
  entry: { at: number } & SourceBytes,
): void {
  const previous = sourceCache.get(url);
  if (previous !== undefined) sourceCacheBytes -= previous.bytes.length;
  sourceCache.set(url, entry);
  sourceCacheBytes += entry.bytes.length;
  while (sourceCacheBytes > SOURCE_CACHE_MAX_BYTES && sourceCache.size > 1) {
    const oldest = sourceCache.keys().next().value;
    if (oldest === undefined) break;
    const evicted = sourceCache.get(oldest);
    if (evicted === undefined) break;
    sourceCacheBytes -= evicted.bytes.length;
    sourceCache.delete(oldest);
  }
}

/** One source fetch through the image gate, deduped per URL. Rejects when
 * the fetch fails or the answer is not a servable image type — errors
 * never enter the cache. */
function fetchSource(url: string): Promise<SourceBytes> {
  const fresh = freshSource(url);
  if (fresh !== undefined) return Promise.resolve(fresh);
  const joined = sourceJobs.get(url);
  if (joined !== undefined) return joined;
  const job = imageGate
    .run(() =>
      transport(url, {
        timeoutMs: IMAGE_TIMEOUT_MS,
        maxBytes: IMAGE_MAX_BYTES,
        accept: "image/*",
      }),
    )
    .then((fetched) => {
      // Strip parameters and lowercase before the allowlist check, so a
      // transport that hands back the full header is judged the same way.
      const mime =
        fetched.contentType.split(";")[0]?.trim().toLowerCase() ?? "";
      if (SOURCE_MIME_TYPES[mime] !== true) {
        throw new Error(`release-images: ${url} is not a servable image type.`);
      }
      if (fetched.bytes.length === 0) {
        throw new Error(`release-images: ${url} answered no bytes.`);
      }
      const entry = { at: Date.now(), bytes: fetched.bytes, contentType: mime };
      rememberSource(url, entry);
      return { bytes: entry.bytes, contentType: entry.contentType };
    })
    .finally(() => {
      sourceJobs.delete(url);
    });
  sourceJobs.set(url, job);
  return job;
}

// --- serving: opaque refs handed out by releaseTiles ---

/** The opaque ref for one topic's image: `<topic id>-<index>`. */
export const imageRef = (id: string, index: number = 0): string =>
  `${id}-${index}`;

function refSourceUrl(ref: string): string {
  if (!REF_SHAPE.test(ref)) {
    throw new AppError(404, "not_found", "Unknown release image ref.");
  }
  const split = ref.indexOf("-");
  const index = ref.slice(split + 1);
  if (index !== "0") {
    throw new AppError(404, "not_found", "Unknown release image ref.");
  }
  const first = peekTopic(ref.slice(0, split));
  // A ref the server did not hand out (or whose topic left the cache) has
  // no source URL: 404, never a guess.
  if (typeof first !== "string") {
    throw new AppError(404, "not_found", "Unknown release image ref.");
  }
  return first;
}

async function sourceForUrl(url: string): Promise<SourceBytes> {
  const fresh = freshSource(url);
  if (fresh !== undefined) return fresh;
  try {
    return await fetchSource(url);
  } catch (err) {
    throw new AppError(
      502,
      "upstream_unavailable",
      `Release screenshot fetch failed: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

/** The served image for one ref at a display width: a WebP variant from the
 * on-disk artwork store when present, else derived from the (cached or
 * freshly fetched) source and remembered. `onMiss` runs once when and only
 * when the stored variant is not already on disk. */
export async function releaseImage(
  ref: string,
  width: ArtworkWidth,
  onMiss?: () => void,
): Promise<{
  bytes: Uint8Array;
  contentType: string;
  hash?: string;
  isVariant?: boolean;
}> {
  const url = refSourceUrl(ref);
  const stored = lookupArtworkVariant(url, width);
  if (stored !== null) return stored;
  onMiss?.();
  const source = await sourceForUrl(url);
  const variant = await artworkVariantFor(source, width);
  rememberArtworkVariant(url, variant.hash);
  return variant;
}

/** The untouched source bytes for one ref: from the memory cache when
 * fresh, else fetched through the image gate. `onMiss` runs once when the
 * bytes are not already cached. */
export async function releaseImageSource(
  ref: string,
  onMiss?: () => void,
): Promise<{ bytes: Uint8Array; contentType: string }> {
  const url = refSourceUrl(ref);
  const fresh = freshSource(url);
  if (fresh !== undefined) return fresh;
  onMiss?.();
  return await sourceForUrl(url);
}
