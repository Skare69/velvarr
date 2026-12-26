// Prowlarr search client (VELV-378). The browser sees only opaque 32-hex
// release keys: full releases (guid, download URL, magnet URL — fields that
// can carry the Prowlarr API key) live in this module's in-memory cache
// alone, and every message built from upstream data goes through scrubKey
// before it reaches a client. Display fields are scrubbed where the release
// is built: title and indexer lose the key (redactSecret), and an info link
// that hides it behind percent-encoding is refused (VELV-406).

import { createHash } from "node:crypto";

import { AppError, requestJson } from "./http.ts";
import { redactSecret, secretSpans } from "../lib/redact.ts";
import {
  RELEASE_QUERY_MAX,
  RELEASE_QUERY_MIN,
  type ReleaseView,
} from "../lib/releases.ts";
import type { IntegrationConfig } from "../lib/contracts.ts";

/** How many releases one search answer carries. */
export const RELEASE_CAP = 50;

/** The full release behind a wire key. Never serialized to a client as-is;
 * releaseView strips it down. */
export type ProwlarrRelease = ReleaseView & {
  guid: string;
  indexerId: number;
  protocol: "torrent" | "usenet";
  downloadUrl: string | null;
  magnetUrl: string | null;
  infoHash: string | null;
};

export type ProwlarrStatus = {
  configured: boolean;
  appName?: string;
  version?: string;
  indexerCount?: number;
};

// --- upstream DTOs ---

interface SearchRowDto {
  guid?: unknown;
  title?: unknown;
  indexer?: unknown;
  indexerId?: unknown;
  size?: unknown;
  seeders?: unknown;
  leechers?: unknown;
  publishDate?: unknown;
  infoUrl?: unknown;
  downloadUrl?: unknown;
  magnetUrl?: unknown;
  infoHash?: unknown;
  protocol?: unknown;
}

interface SystemStatusDto {
  appName?: unknown;
  version?: unknown;
}

interface IndexerDto {
  enable?: unknown;
  id?: unknown;
  name?: unknown;
}

// --- field validation ---

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** Count fields (size, seeders, leechers): a finite number >= 0, else null —
 * never a faked 0 for unknown data. */
function count(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

// Control characters and whitespace are rejected before URL parsing, because
// the parser silently strips or re-encodes both and would hide a broken link.
const URL_BAD_RE = /[\u0000-\u001f\u007f\s]/;

/** http(s) URLs only, trimmed, with no control characters or whitespace. */
function urlOf(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const url = value.trim();
  if (url === "" || URL_BAD_RE.test(url)) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:"
      ? url
      : null;
  } catch {
    return null;
  }
}

/** magnet: URIs are the one non-http scheme a grab may use. */
function magnetOf(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const magnet = value.trim();
  if (!magnet.toLowerCase().startsWith("magnet:?")) return null;
  return URL_BAD_RE.test(magnet) ? null : magnet;
}

const HEX40_RE = /^[0-9a-f]{40}$/i;
const BASE32_RE = /^[a-z2-7]{32}$/i;

/** Info hashes travel in two spellings: hex-40 (SHA-1) or base32-32 (magnet
 * links). Each normalizes to its canonical case, so dedupe and the Whisparr
 * push see one spelling. */
function infoHashOf(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const hash = value.trim();
  if (HEX40_RE.test(hash)) return hash.toLowerCase();
  if (BASE32_RE.test(hash)) return hash.toUpperCase();
  return null;
}

/** ISO 8601 or null; Prowlarr publishes dates as strings. */
function publishDateOf(value: unknown): string | null {
  if (typeof value !== "string" || value === "") return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}

const ESCAPE_RUN_RE = /(?:%[0-9a-f]{2})+/gi;

/** Lenient percent-decode for key scanning: runs of %XX escapes decode on
 * their own, and a run that is not valid UTF-8 decodes byte-by-byte. A
 * strict decodeURIComponent throws on one malformed escape (%FF, a stray %)
 * and would abort the layer walk — exactly where a hostile row hides the
 * key (send-back on VELV-406). */
function decodeForScan(text: string): string {
  let out = "";
  let copied = 0;
  for (const m of text.matchAll(ESCAPE_RUN_RE)) {
    const start = m.index!;
    const run = m[0];
    out += text.slice(copied, start);
    try {
      out += decodeURIComponent(run);
    } catch {
      for (let i = 0; i < run.length; i += 3) {
        out += String.fromCharCode(parseInt(run.slice(i + 1, i + 3), 16));
      }
    }
    copied = start + run.length;
  }
  return out + text.slice(copied);
}

/** Every percent-decoding layer of a string: the string itself, then each
 * lenient decode until one decodes to itself. Each round strictly shortens
 * the string, so the walk terminates. */
function decodeLayers(text: string): string[] {
  const forms = [text];
  for (;;) {
    const next = decodeForScan(forms.at(-1)!);
    if (next === forms.at(-1)) return forms;
    forms.push(next);
  }
}

/** True when text carries the configured key whole or in a piece of 8+
 * characters — the same runs redactSecret removes from messages. The one
 * key-material comparison for the wire guards. */
function carriesKey(text: string, apiKey: string): boolean {
  return apiKey !== "" && secretSpans(text, apiKey).length > 0;
}

/** Display fields cannot be refused like an info link, so the key is
 * redacted instead. A field no decode layer of which carries the key
 * crosses byte-for-byte; a field whose deeper decode layer carries it —
 * percent-encoded in fragments that defeat the contiguous-run matcher —
 * crosses as its deepest decode with the key removed (send-back finding
 * on VELV-406). */
function scrubDisplay(text: string, apiKey: string): string {
  if (carriesKey(text, apiKey)) return redactSecret(text, apiKey);
  const forms = decodeLayers(text);
  const leaking = forms.some((form) => carriesKey(form, apiKey));
  return leaking ? redactSecret(forms.at(-1)!, apiKey) : text;
}

/** Prowlarr info links can carry the API key as a query parameter; such a
 * link — plain, hidden behind percent-encoding ("%61pikey%3D"), or hidden
 * behind a malformed escape that stops a strict decode ("%FF&%61pikey%3D")
 * — or one carrying the key in any encoding layer, never crosses to a
 * browser. */
function infoUrlOf(value: unknown, apiKey: string): string | null {
  if (typeof value !== "string") return null;
  for (const form of decodeLayers(value)) {
    if (form.toLowerCase().includes("apikey=")) return null;
    if (carriesKey(form, apiKey)) return null;
  }
  return urlOf(value);
}

/** The opaque wire identity: first 32 hex chars of sha256 over
 * `${indexerId}\n${guid}`. The newline keeps the two fields from running
 * together into one ambiguous string. */
function releaseKeyOf(indexerId: number, guid: string): string {
  return createHash("sha256")
    .update(`${indexerId}\n${guid}`)
    .digest("hex")
    .slice(0, 32);
}

// --- normalization ---

/** One raw search row to a full release, or null when the row cannot be
 * identified or grabbed: no guid/title/integer indexerId, neither a valid
 * downloadUrl nor a magnetUrl, or a protocol that is neither torrent nor
 * usenet. Optional fields that are absent or invalid become null. The
 * configured key is scrubbed from the display fields (title, indexer)
 * across every decode layer, and an info link carrying it in any layer
 * becomes null, so the cache and every wire view downstream hold no key. */
export function normalizeRelease(
  row: unknown,
  apiKey: string,
): ProwlarrRelease | null {
  if (typeof row !== "object" || row === null) return null;
  const dto = row as SearchRowDto;
  const guid = asString(dto.guid);
  const title = asString(dto.title);
  const indexerId = dto.indexerId;
  const protocol = dto.protocol;
  if (guid === undefined || title === undefined) return null;
  if (typeof indexerId !== "number" || !Number.isInteger(indexerId)) {
    return null;
  }
  if (protocol !== "torrent" && protocol !== "usenet") return null;
  const downloadUrl = urlOf(dto.downloadUrl);
  const magnetUrl = magnetOf(dto.magnetUrl);
  if (downloadUrl === null && magnetUrl === null) return null;
  return {
    key: releaseKeyOf(indexerId, guid),
    // Display fields reach the cache, the wire views and the stored
    // release_requests rows, so the configured key never survives in them
    // in any decode layer: whole, in pieces of 8+ characters, or hidden
    // behind percent-encoding.
    title: scrubDisplay(title, apiKey),
    indexer: scrubDisplay(asString(dto.indexer) ?? "", apiKey),
    size: count(dto.size),
    seeders: count(dto.seeders),
    leechers: count(dto.leechers),
    publishDate: publishDateOf(dto.publishDate),
    infoUrl: infoUrlOf(dto.infoUrl, apiKey),
    guid,
    indexerId,
    protocol,
    downloadUrl,
    magnetUrl,
    infoHash: infoHashOf(dto.infoHash),
  };
}

// --- dedupe and ranking ---

/** Seeders of unknown size rank below every known count. */
const UNSEEDED = -1;

function seedersOf(release: ProwlarrRelease): number {
  return release.seeders ?? UNSEEDED;
}

/** Dedupe by infoHash when the row carries one, else by the release key: the
 * same torrent indexed under several indexer entries answers once, keeping
 * the better-seeded copy. First-occurrence order survives; no ranking and no
 * cap here. */
export function dedupeReleases(releases: ProwlarrRelease[]): ProwlarrRelease[] {
  const seen = new Map<string, ProwlarrRelease>();
  for (const release of releases) {
    const dedupeKey = release.infoHash ?? release.key;
    const kept = seen.get(dedupeKey);
    if (kept === undefined || seedersOf(release) > seedersOf(kept)) {
      seen.set(dedupeKey, release);
    }
  }
  return [...seen.values()];
}

/** Seeders desc, then newest first; a missing date ranks oldest, after all
 * known dates. */
function compareReleases(a: ProwlarrRelease, b: ProwlarrRelease): number {
  const seeders = seedersOf(b) - seedersOf(a);
  if (seeders !== 0) return seeders;
  const dateA =
    a.publishDate === null
      ? Number.NEGATIVE_INFINITY
      : Date.parse(a.publishDate);
  const dateB =
    b.publishDate === null
      ? Number.NEGATIVE_INFINITY
      : Date.parse(b.publishDate);
  return dateB - dateA;
}

/** Newest first for the PornoLab rail's search: a missing date ranks
 * oldest, ties break by seeders then key, so one query has one order. */
function byNewest(a: ProwlarrRelease, b: ProwlarrRelease): number {
  const dateA =
    a.publishDate === null
      ? Number.NEGATIVE_INFINITY
      : Date.parse(a.publishDate);
  const dateB =
    b.publishDate === null
      ? Number.NEGATIVE_INFINITY
      : Date.parse(b.publishDate);
  if (dateA !== dateB) return dateB - dateA;
  const seeders = seedersOf(b) - seedersOf(a);
  return seeders !== 0 ? seeders : a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

// --- wire projection ---

/** The only release shape that crosses to a browser. Field copy, never a
 * spread: the full record's guid, URLs, hash, and indexerId stay behind. */
export function releaseView(release: ProwlarrRelease): ReleaseView {
  return {
    key: release.key,
    title: release.title,
    indexer: release.indexer,
    size: release.size,
    seeders: release.seeders,
    leechers: release.leechers,
    publishDate: release.publishDate,
    infoUrl: release.infoUrl,
  };
}

// --- release cache ---

// In-memory, keyed by the opaque release key; TTL 30 min, 2000-entry recency
// cap. The only release store: no persisted index (spec non-goal).
const RELEASE_CACHE_TTL_MS = 30 * 60 * 1000;
const RELEASE_CACHE_MAX = 2000;

const releaseCache = new Map<
  string,
  { release: ProwlarrRelease; expiresAt: number }
>();

function remember(releases: ProwlarrRelease[]): void {
  const expiresAt = Date.now() + RELEASE_CACHE_TTL_MS;
  for (const release of releases) {
    // delete+set keeps the Map in recency order for the cap below.
    releaseCache.delete(release.key);
    releaseCache.set(release.key, { release, expiresAt });
  }
  while (releaseCache.size > RELEASE_CACHE_MAX) {
    const oldest = releaseCache.keys().next();
    if (oldest.done) break;
    releaseCache.delete(oldest.value);
  }
}

/** The cached full release behind a wire key, or null when unknown or
 * expired. */
export function cachedRelease(key: string): ProwlarrRelease | null {
  const entry = releaseCache.get(key);
  if (entry === undefined) return null;
  if (entry.expiresAt <= Date.now()) {
    releaseCache.delete(key);
    return null;
  }
  return entry.release;
}

/** Tests only: forget every cached release and the PornoLab rail's list and
 * search caches, in-flight loads included. */
export function resetReleaseCache(): void {
  releaseCache.clear();
  pornolabListCache.clear();
  pornolabListInFlight.clear();
  pornolabIndexerCache.clear();
  pornolabSearchCache.clear();
  pornolabSearchInFlight.clear();
}

// --- configuration gate ---

interface ProwlarrEndpoint {
  url: string;
  apiKey: string;
}

function requireProwlarr(config: IntegrationConfig): ProwlarrEndpoint {
  const prowlarr = config.prowlarr;
  if (
    prowlarr === undefined ||
    prowlarr.url.trim() === "" ||
    prowlarr.apiKey === ""
  ) {
    throw new AppError(409, "not_configured", "Prowlarr is not configured.");
  }
  return prowlarr;
}

export function prowlarrConfigured(config: IntegrationConfig): boolean {
  const prowlarr = config.prowlarr;
  return (
    prowlarr !== undefined &&
    prowlarr.url.trim() !== "" &&
    prowlarr.apiKey !== ""
  );
}

// --- query validation ---

const QUERY_CONTROL_RE = /[\u0000-\u001f\u007f]/;

/** Trim and validate a search query: 2–200 characters after trimming, no
 * control characters. Everything else is `400 invalid_query`. */
export function validQuery(raw: string | null): string {
  const query = (raw ?? "").trim();
  if (
    query.length < RELEASE_QUERY_MIN ||
    query.length > RELEASE_QUERY_MAX ||
    QUERY_CONTROL_RE.test(query)
  ) {
    throw new AppError(
      400,
      "invalid_query",
      "The query must have 2 to 200 characters.",
    );
  }
  return query;
}

// --- search ---

const SEARCH_TIMEOUT_MS = 30_000;
const SEARCH_SIZE_LIMIT = 8 * 1024 * 1024;
const SEARCH_LIMIT = 100;

let searchTimeoutMs: number | undefined;

/** Test support: replaces the search timeout; undefined restores the 30 s
 * default. */
export function setSearchTimeoutForTest(ms: number | undefined): void {
  searchTimeoutMs = ms;
}

/** One search against every configured indexer: normalized, deduped, ranked
 * by `ranker`, then cut to the cap — the ranker decides which rows survive,
 * not just their order. The default ranks by seeders (the shared search's
 * best-first); the PornoLab callers pass byNewest so the cap keeps the 50
 * newest rows, not the 50 best-seeded ones.
 * ponytail: the cap is enforced after dedupe, not as the request limit —
 * Prowlarr builds exist that ignore the limit parameter. `only` pins the
 * search to one indexer id (the PornoLab rail's scoped query). */
async function searchIndexers(
  config: IntegrationConfig,
  query: string,
  only?: { indexerId: number },
  ranker: (a: ProwlarrRelease, b: ProwlarrRelease) => number = compareReleases,
): Promise<{ releases: ProwlarrRelease[]; truncated: boolean }> {
  const prowlarr = requireProwlarr(config);
  const path =
    `/api/v1/search?query=${encodeURIComponent(query)}&type=search&limit=${SEARCH_LIMIT}` +
    (only === undefined ? "" : `&indexerIds=${only.indexerId}`);
  const dto = await requestJson<unknown>(prowlarr.url, path, prowlarr.apiKey, {
    service: "prowlarr",
    timeoutMs: searchTimeoutMs ?? SEARCH_TIMEOUT_MS,
    sizeLimit: SEARCH_SIZE_LIMIT,
  });
  if (!Array.isArray(dto)) {
    throw new AppError(
      502,
      "upstream_bad_response",
      "Prowlarr returned an unexpected search result.",
    );
  }
  const normalized = dto
    .map((row) => normalizeRelease(row, prowlarr.apiKey))
    .filter((release): release is ProwlarrRelease => release !== null);
  const ranked = dedupeReleases(normalized).sort(ranker);
  const truncated = ranked.length > RELEASE_CAP;
  const releases = ranked.slice(0, RELEASE_CAP);
  // Cache only what was returned: a release the browser never saw has no key
  // to resolve, and remembering every row would grow memory for nothing.
  remember(releases);
  return { releases, truncated };
}

export async function searchReleases(
  config: IntegrationConfig,
  query: string,
): Promise<{ releases: ReleaseView[]; truncated: boolean }> {
  const { releases, truncated } = await searchIndexers(
    config,
    validQuery(query),
  );
  return { releases: releases.map(releaseView), truncated };
}

// --- pornolab rail ---

// Process-local 10-minute cache for the Discover rail's latest list, keyed by
// `${prowlarr.url}#${indexerId}`. The in-flight map shares one load between
// concurrent callers, so a burst of rail views triggers one upstream search.
// The indexer-id resolution rides the same TTL: a list-cache hit must answer
// with zero upstream requests, the indexer list included.
const PORNOLAB_TTL_MS = 10 * 60 * 1000;

type PornolabList = { releases: ProwlarrRelease[]; truncated: boolean };

const pornolabListCache = new Map<
  string,
  PornolabList & { expiresAt: number }
>();
const pornolabListInFlight = new Map<string, Promise<PornolabList>>();
const pornolabIndexerCache = new Map<
  string,
  { id: number; expiresAt: number }
>();

/** The id of the first enabled indexer whose name matches /pornolab/i, or
 * null when none is enabled. Matched by name on purpose: Prowlarr indexer
 * ids differ per install, and the rail targets the tracker by name. Pure
 * matcher: the trust boundary for upstream indexer JSON, hit by tests. */
export function pornolabIndexerOf(indexers: unknown[]): number | null {
  for (const entry of indexers) {
    const indexer = entry as IndexerDto;
    if (indexer.enable !== true) continue;
    const { id, name } = indexer;
    if (typeof id !== "number" || !Number.isInteger(id)) continue;
    if (/pornolab/i.test(asString(name) ?? "")) return id;
  }
  return null;
}

/** Cached name-to-id resolution for the rail and the scoped search: the
 * indexer list rides the same TTL as the rail's list cache, so a list-cache
 * hit answers with zero upstream requests. A miss is not cached — the next
 * call retries. */
async function pornolabIndexerId(
  prowlarr: ProwlarrEndpoint,
): Promise<number | null> {
  const cached = pornolabIndexerCache.get(prowlarr.url);
  if (cached !== undefined && cached.expiresAt > Date.now()) {
    return cached.id;
  }
  const indexers = await requestJson<unknown>(
    prowlarr.url,
    "/api/v1/indexer",
    prowlarr.apiKey,
    { service: "prowlarr" },
  );
  if (!Array.isArray(indexers)) {
    throw new AppError(
      502,
      "upstream_bad_response",
      "Prowlarr returned an unexpected indexer list.",
    );
  }
  const id = pornolabIndexerOf(indexers);
  if (id !== null) {
    pornolabIndexerCache.set(prowlarr.url, {
      id,
      expiresAt: Date.now() + PORNOLAB_TTL_MS,
    });
  }
  return id;
}

/** One upstream load of the rail's list: registered in the in-flight map
 * before its first await, so concurrent callers await a single search, then
 * cached for the TTL. A failure is not cached — the next call retries. */
async function loadPornolabList(
  config: IntegrationConfig,
  cacheKey: string,
  indexerId: number,
): Promise<PornolabList> {
  const load = (async () => {
    // An empty query is deliberate: validQuery's 2-character minimum guards
    // user-typed searches, and the rail wants the newest releases. One empty
    // scoped query is enough — Prowlarr ignores its own paging parameter, so
    // the ranked cap of 50 bounds the answer, not the limit in the URL.
    // byNewest ranks before the cap: old PornoLab posts often hold the most
    // seeders, and a seeders-first sort would make the "newest" rail show
    // the 50 best-seeded releases instead.
    const answer = await searchIndexers(config, "", { indexerId }, byNewest);
    remember(answer.releases);
    pornolabListCache.set(cacheKey, {
      ...answer,
      expiresAt: Date.now() + PORNOLAB_TTL_MS,
    });
    return answer;
  })();
  pornolabListInFlight.set(cacheKey, load);
  try {
    return await load;
  } finally {
    pornolabListInFlight.delete(cacheKey);
  }
}

/** Newest releases of the one enabled indexer whose name matches
 * /pornolab/i, for the Discover rail: an empty list when no such indexer is
 * enabled. Cache hits still feed the cached releases through remember(), so
 * grab resolution keeps the full records behind the wire keys. */
export async function latestPornolab(
  config: IntegrationConfig,
): Promise<{ releases: ReleaseView[]; truncated: boolean }> {
  const prowlarr = requireProwlarr(config);
  const indexerId = await pornolabIndexerId(prowlarr);
  if (indexerId === null) return { releases: [], truncated: false };
  const cacheKey = `${prowlarr.url}#${indexerId}`;
  const cached = pornolabListCache.get(cacheKey);
  if (cached !== undefined && cached.expiresAt > Date.now()) {
    remember(cached.releases);
    return {
      releases: cached.releases.map(releaseView),
      truncated: cached.truncated,
    };
  }
  pornolabListCache.delete(cacheKey);
  const shared = pornolabListInFlight.get(cacheKey);
  const answer =
    shared !== undefined
      ? await shared
      : await loadPornolabList(config, cacheKey, indexerId);
  return {
    releases: answer.releases.map(releaseView),
    truncated: answer.truncated,
  };
}

// The scoped search's cache, keyed by
// `${prowlarr.url}#${indexerId}#${query}` with a short TTL: the rail's
// reload loop re-calls the route for fresh poster verdicts while some are
// pending (up to 3 reloads in ~18 s), and every one of those reloads must
// not repeat the tracker search — PornoLab counts them against the user's
// account. Concurrent identical queries share one in-flight load, and a
// failure is not cached — the next call retries.
const PORNOLAB_SEARCH_TTL_MS = 60 * 1000;
const PORNOLAB_SEARCH_CACHE_MAX = 32;

const pornolabSearchCache = new Map<
  string,
  { releases: ProwlarrRelease[]; expiresAt: number }
>();
const pornolabSearchInFlight = new Map<string, Promise<ProwlarrRelease[]>>();

/** One upstream load of the scoped search: registered in the in-flight map
 * before its first await, so concurrent callers await a single search, then
 * cached for the TTL with a recency cap like remember()'s. */
async function loadPornolabSearch(
  config: IntegrationConfig,
  cacheKey: string,
  indexerId: number,
  query: string,
): Promise<ProwlarrRelease[]> {
  const load = (async () => {
    // The ranker sorts byNewest inside searchIndexers, before the cap: the
    // cached answer is the 50 newest rows, newest first, with no re-sort.
    const { releases } = await searchIndexers(
      config,
      query,
      { indexerId },
      byNewest,
    );
    pornolabSearchCache.set(cacheKey, {
      releases,
      expiresAt: Date.now() + PORNOLAB_SEARCH_TTL_MS,
    });
    while (pornolabSearchCache.size > PORNOLAB_SEARCH_CACHE_MAX) {
      const oldest = pornolabSearchCache.keys().next();
      if (oldest.done) break;
      pornolabSearchCache.delete(oldest.value);
    }
    return releases;
  })();
  pornolabSearchInFlight.set(cacheKey, load);
  try {
    return await load;
  } finally {
    pornolabSearchInFlight.delete(cacheKey);
  }
}

/** A search restricted to the one enabled indexer whose name matches
 * /pornolab/i, newest first like the rail: an empty answer when no such
 * indexer is enabled, like latestPornolab. Cached per query for a short TTL
 * (see the cache above): the rail's reload loop re-asks the same query for
 * poster verdicts, and only the first ask may reach the tracker. Cache hits
 * still feed the cached releases through remember(), so grab resolution
 * keeps the full records behind the wire keys. The shared search's cap
 * applies (50 newest rows). ponytail: a truncation note needs a wire field
 * and a UI line; add them if searches feel short. */
export async function searchPornolab(
  config: IntegrationConfig,
  query: string,
): Promise<{ releases: ReleaseView[] }> {
  const prowlarr = requireProwlarr(config);
  const indexerId = await pornolabIndexerId(prowlarr);
  if (indexerId === null) return { releases: [] };
  const cacheKey = `${prowlarr.url}#${indexerId}#${query}`;
  const cached = pornolabSearchCache.get(cacheKey);
  if (cached !== undefined && cached.expiresAt > Date.now()) {
    remember(cached.releases);
    return { releases: cached.releases.map(releaseView) };
  }
  pornolabSearchCache.delete(cacheKey);
  const shared = pornolabSearchInFlight.get(cacheKey);
  const releases =
    shared !== undefined
      ? await shared
      : await loadPornolabSearch(config, cacheKey, indexerId, query);
  return { releases: releases.map(releaseView) };
}

// --- key resolution ---

const RELEASE_KEY_RE = /^[0-9a-f]{32}$/;

/** The opaque release key shape the wire carries: 32 lowercase hex chars. */
export function isReleaseKey(v: unknown): v is string {
  return typeof v === "string" && RELEASE_KEY_RE.test(v);
}

const RELEASE_EXPIRED_MESSAGE =
  "That release is no longer in the search results. Search again.";

/** The full release behind a wire key: the cache first, then a fresh search
 * by the title hint (a restart or cache loss must not kill an approved
 * grab). The hint is clamped, not re-validated — it is Velvarr's own stored
 * title, and a bad one must answer `release_expired`, not `invalid_query`. */
export async function resolveRelease(
  config: IntegrationConfig,
  key: string,
  titleHint?: string,
): Promise<ProwlarrRelease> {
  const cached = cachedRelease(key);
  if (cached !== null) return cached;
  const query = (titleHint ?? "").trim().slice(0, RELEASE_QUERY_MAX);
  if (query.length < RELEASE_QUERY_MIN) {
    throw new AppError(409, "release_expired", RELEASE_EXPIRED_MESSAGE);
  }
  const { releases } = await searchIndexers(config, query);
  const found = releases.find((release) => release.key === key);
  if (found === undefined) {
    throw new AppError(409, "release_expired", RELEASE_EXPIRED_MESSAGE);
  }
  return found;
}

// --- status probe ---

export async function getProwlarrStatus(
  config: IntegrationConfig,
): Promise<ProwlarrStatus> {
  const prowlarr = requireProwlarr(config);
  const [status, indexers] = await Promise.all([
    requestJson<SystemStatusDto>(
      prowlarr.url,
      "/api/v1/system/status",
      prowlarr.apiKey,
      { service: "prowlarr" },
    ),
    requestJson<unknown>(prowlarr.url, "/api/v1/indexer", prowlarr.apiKey, {
      service: "prowlarr",
    }),
  ]);
  const appName = asString(status?.appName);
  // A server that names itself something else is not Prowlarr — refuse
  // rather than present its numbers as a Prowlarr connection.
  if (appName !== undefined && appName.toLowerCase() !== "prowlarr") {
    throw new AppError(
      502,
      "upstream_bad_response",
      "That server is not Prowlarr.",
    );
  }
  return {
    configured: true,
    appName,
    version: asString(status?.version),
    indexerCount: Array.isArray(indexers)
      ? indexers.filter((entry) => (entry as IndexerDto)?.enable === true)
          .length
      : undefined,
  };
}

// --- key scrubbing ---

/** Every message about Prowlarr passes through here before it reaches a
 * client: upstream text can quote a Prowlarr link, and those links carry the
 * API key. */
export function scrubKey(message: string, config: IntegrationConfig): string {
  return redactSecret(message, config.prowlarr?.apiKey);
}
