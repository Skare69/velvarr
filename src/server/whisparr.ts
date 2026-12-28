// Whisparr integration. Reads (status, resolution, adoption, observation) are
// always allowed. Writes are exclusively the delivery add path and the
// release push, both gated on config.whisparr.delivery being present and
// enabled; the add path additionally requires a fully specified delivery. A
// missing or disabled delivery is an explicit blocked condition, never a
// silent no-op. Every other mutation (commands, monitoring edits, scans,
// deletes) is out of scope and never issued.

import { AppError, requestJson } from "./http.ts";
import {
  buildPrefixIndex,
  mappedPrefix,
  prefixMatches,
  type PrefixIndex,
} from "./pathmap.ts";
import { isDeliverableMedia, UNDELIVERABLE_REASON } from "../lib/contracts.ts";
import type {
  AcquisitionProgress,
  IntegrationConfig,
  MediaKind,
  MediaReference,
} from "../lib/contracts.ts";

export interface WhisparrStatus {
  configured: boolean;
  version?: string;
  appName?: string;
  rootFolders?: { id: number; path: string }[];
  profiles?: { id: number; name: string }[];
}

interface StatusDto {
  version?: unknown;
  appName?: unknown;
}

interface RootFolderDto {
  id?: unknown;
  path?: unknown;
}

interface QualityProfileDto {
  id?: unknown;
  name?: unknown;
}

export async function getWhisparrStatus(
  config: IntegrationConfig,
): Promise<WhisparrStatus> {
  const whisparr = config?.whisparr;
  if (!whisparr?.url || !whisparr.apiKey) {
    return { configured: false };
  }
  // All three reads are plain GETs against the v3 API with the key header;
  // any upstream failure rejects so routes can report a genuine outage.
  const [status, rootFolders, profiles] = await Promise.all([
    requestJson<StatusDto>(
      whisparr.url,
      "/api/v3/system/status",
      whisparr.apiKey,
      { service: "whisparr" },
    ),
    requestJson<RootFolderDto[]>(
      whisparr.url,
      "/api/v3/rootfolder",
      whisparr.apiKey,
      { service: "whisparr" },
    ),
    requestJson<QualityProfileDto[]>(
      whisparr.url,
      "/api/v3/qualityprofile",
      whisparr.apiKey,
      { service: "whisparr" },
    ),
  ]);
  return {
    configured: true,
    version:
      typeof status?.version === "string"
        ? status.version.slice(0, 64)
        : undefined,
    appName:
      typeof status?.appName === "string"
        ? status.appName.slice(0, 64)
        : undefined,
    rootFolders: (Array.isArray(rootFolders) ? rootFolders : [])
      .filter((r) => Number.isInteger(r?.id) && typeof r?.path === "string")
      .map((r) => ({ id: r.id as number, path: r.path as string })),
    profiles: (Array.isArray(profiles) ? profiles : [])
      .filter((p) => Number.isInteger(p?.id) && typeof p?.name === "string")
      .map((p) => ({ id: p.id as number, name: p.name as string })),
  };
}

// --- shared validation ---

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Canonical external provider identity: lowercase dashed UUID. Accepts the
 * dashed or compact hex form so stored identities compare equal either way. */
function canonicalProviderId(value: unknown): string {
  const compact =
    typeof value === "string"
      ? value.trim().toLowerCase().replace(/-/g, "")
      : "";
  if (!/^[0-9a-f]{32}$/.test(compact)) {
    throw new AppError(400, "invalid_id", "Invalid provider id.");
  }
  return `${compact.slice(0, 8)}-${compact.slice(8, 12)}-${compact.slice(12, 16)}-${compact.slice(16, 20)}-${compact.slice(20)}`;
}

interface WhisparrEndpoint {
  url: string;
  apiKey: string;
}

function requireWhisparr(config: IntegrationConfig): WhisparrEndpoint {
  const whisparr = config?.whisparr;
  if (!whisparr?.url || !whisparr.apiKey) {
    throw new AppError(400, "not_configured", "Whisparr is not configured.");
  }
  return { url: whisparr.url, apiKey: whisparr.apiKey };
}

export interface WhisparrDeliveryTarget {
  rootFolderPath: string;
  qualityProfileId: number;
  searchOnAdd: boolean;
}

/** Delivery gate: every write path funnels through here. Absent, disabled,
 * or incompletely specified delivery is a hard blocked condition. */
function requireDelivery(config: IntegrationConfig): WhisparrDeliveryTarget {
  const delivery = config?.whisparr?.delivery;
  const root = delivery?.rootFolderPath;
  if (
    !delivery ||
    delivery.enabled !== true ||
    typeof root !== "string" ||
    root.length < 1 ||
    root.length > 1024 ||
    root !== root.trim() ||
    /[\u0000-\u001f]/.test(root) ||
    !Number.isInteger(delivery.qualityProfileId) ||
    delivery.qualityProfileId <= 0
  ) {
    throw new AppError(
      409,
      "delivery_disabled",
      "Whisparr delivery is disabled or incomplete.",
    );
  }
  return {
    rootFolderPath: delivery.rootFolderPath,
    qualityProfileId: delivery.qualityProfileId,
    searchOnAdd: delivery.searchOnAdd === true,
  };
}

/** A MediaReference this module can work with: TPDB movies and StashDB
 * scenes only, with the provider and kind in their canonical pairing. */
function requireMediaReference(ref: MediaReference): {
  kind: MediaKind;
  id: string;
} {
  if (!ref || !isDeliverableMedia(ref)) {
    throw new AppError(400, "invalid_reference", UNDELIVERABLE_REASON);
  }
  return { kind: ref.kind, id: canonicalProviderId(ref.id) };
}

// --- upstream DTOs ---

interface MovieResourceDto {
  id?: unknown;
  /** Whisparr declares "movie" | "scene" | "studio" | "performer" on stored
   * resources; lookup results carry it too. Absent on some builds. */
  itemType?: unknown;
  title?: unknown;
  monitored?: unknown;
  hasFile?: unknown;
  movieFileId?: unknown;
  movieFile?: unknown;
  path?: unknown;
  foreignId?: unknown;
  tmdbId?: unknown;
  tpdbId?: unknown;
  stashId?: unknown;
  /** Lookup results only, when the build reveals it: the identity sits on
   * Whisparr's import-exclusion list. Absent means unknown, never false. */
  isExcluded?: unknown;
  statistics?: {
    movieFileCount?: unknown;
  } & Record<string, unknown>;
}

interface QueueRecordDto {
  movieId?: unknown;
  movie?: { id?: unknown };
  size?: unknown;
  sizeleft?: unknown;
  timeleft?: unknown;
}

interface QueuePageDto {
  records?: unknown;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** Queue-record numbers: Whisparr's size/sizeleft are C# decimals that may
 * serialize as JSON numbers or strings. Anything else is not a number. */
function asNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** Derive progress from a matched queue record. percent is null — never a
 * fake 0 — without a usable size; a fully downloaded record (sizeleft 0)
 * is 100, not null. */
function progressOf(r: QueueRecordDto): AcquisitionProgress {
  const size = asNumber(r.size);
  const sizeleft = asNumber(r.sizeleft);
  const usable =
    size !== null && size > 0 && sizeleft !== null && sizeleft >= 0;
  const percent = usable ? Math.round(((size - sizeleft) / size) * 100) : null;
  const timeleft = asString(r.timeleft)?.trim() ?? "";
  return {
    percent: percent === null ? null : Math.min(100, Math.max(0, percent)),
    // ponytail: timeleft truncated at 32 chars — Whisparr emits "D.HH:MM:SS";
    // truncate rather than reject if upstream ever lengthens it.
    timeleft: timeleft === "" ? null : timeleft.slice(0, 32),
  };
}

/** Stored identity and kind of a Whisparr movie/scene resource, read from
 * the routing fields Whisparr itself keeps (declared ItemType cross-checked
 * against ForeignId shape, TpdbId, StashId). Cross-ids never participate: an
 * item routes to exactly one metadata source. */
function identityOf(
  dto: MovieResourceDto,
): { itemType: MediaKind; identity: string } | null {
  const tpdbId = asString(dto.tpdbId);
  const foreignId = asString(dto.foreignId)?.toLowerCase() ?? "";
  let itemType: MediaKind;
  let identity: string;
  if (tpdbId !== undefined || foreignId.startsWith("tpdbid:")) {
    itemType = "movie";
    identity = tpdbId ?? foreignId.slice("tpdbid:".length);
  } else {
    const stashId = asString(dto.stashId);
    if (stashId !== undefined) {
      itemType = "scene";
      identity = stashId;
    } else if (
      foreignId !== "" &&
      dto.tmdbId === 0 &&
      UUID_RE.test(foreignId)
    ) {
      // StashDB scenes are stored with a bare UUID ForeignId and no TmdbId.
      itemType = "scene";
      identity = foreignId;
    } else {
      return null;
    }
  }
  if (identity === "") return null;
  // A declared itemType counts only when it agrees with the routing shape.
  const declared = asString(dto.itemType)?.toLowerCase();
  if ((declared === "movie" || declared === "scene") && declared !== itemType) {
    return null;
  }
  return { itemType, identity };
}

// --- resolution (lookup) ---

interface WhisparrResolved {
  itemType: MediaKind;
  /** The exact provider UUID that was requested, verified against the
   * upstream response. Never a wrapper id. */
  identity: string;
  title: string;
  /** True only when the lookup response itself reveals an import
   * exclusion; absent means the API did not say. */
  importExcluded?: boolean;
}

function asMovieResources(dto: unknown): MovieResourceDto[] {
  if (Array.isArray(dto)) return dto as MovieResourceDto[];
  if (dto && typeof dto === "object") return [dto as MovieResourceDto];
  return [];
}

type PathIndex = PrefixIndex<{ key: string; reference: MediaReference }>;

// One path index per cached movie list (and its mappings), so each page of
// list enrichment costs lookups only, never a pass over the whole list.
const pathIndexes = new WeakMap<
  MovieResourceDto[],
  { mappings: string; index: PathIndex }
>();

function pathIndexFor(
  dtos: MovieResourceDto[],
  whisparr: NonNullable<IntegrationConfig["whisparr"]>,
): PathIndex {
  const mappings = JSON.stringify(whisparr.pathMappings ?? []);
  const hit = pathIndexes.get(dtos);
  if (hit?.mappings === mappings) return hit.index;
  const entries = dtos.flatMap((dto) => {
    const routed = identityOf(dto);
    const path = asString(dto.path)?.trim() ?? "";
    if (routed === null || path === "") return [];
    const provider = routed.itemType === "movie" ? "tpdb" : "stashdb";
    return [
      {
        ...mappedPrefix(path, whisparr.pathMappings),
        value: {
          key: `${provider}:${routed.itemType}:${routed.identity.toLowerCase()}`,
          reference: {
            provider,
            kind: routed.itemType,
            id: routed.identity,
          } satisfies MediaReference,
        },
      },
    ];
  });
  const index = buildPrefixIndex(entries);
  pathIndexes.set(dtos, { mappings, index });
  return index;
}

/** Path-correspondence matches for one Jellyfin item across the already
 *  fetched Whisparr resources: zero matches → [], one → [that reference],
 *  several distinct → all of them (the caller decides ambiguity policy). */
function matchesByPaths(
  index: PathIndex,
  jellyfinPaths: string[],
): MediaReference[] {
  const distinct = new Map<string, MediaReference>();
  for (const { key, reference } of prefixMatches(index, jellyfinPaths)) {
    distinct.set(key, reference);
  }
  return [...distinct.values()];
}

/** Resolve a Jellyfin item's file paths to its Whisparr identity via
 * configured path mappings (path correspondence only — never title/name
 * matching). Zero matches → null (also when Whisparr is unconfigured or
 * the item has no paths); exactly one distinct identity → that
 * MediaReference; more than one distinct identity → throws
 * ambiguous_identity (the route turns it into catalogNote). */
export async function findWhisparrItemByPath(
  config: IntegrationConfig,
  jellyfinPaths: string[],
): Promise<MediaReference | null> {
  if (jellyfinPaths.length === 0) return null;
  const whisparr = config?.whisparr;
  if (!whisparr?.url || !whisparr.apiKey) return null;
  // The shared 30 s list cache below: library detail and list enrichment
  // share one /api/v3/movie fetch per window, so a detail page may show
  // Whisparr data up to 30 s old.
  const dtos = await cachedMovieList(whisparr);
  const matches = matchesByPaths(pathIndexFor(dtos, whisparr), jellyfinPaths);
  if (matches.length > 1) {
    throw new AppError(
      409,
      "ambiguous_identity",
      "Multiple Whisparr items match this item's path.",
    );
  }
  return matches[0] ?? null;
}

/** The reverse of findWhisparrItemByPath: the folder Whisparr files one
 * catalog identity under, from the same 30 s list cache. A title grabbed in
 * Whisparr directly has no Velvarr acquisition record, so this is the only
 * path hint the availability check can get for it. Null when Whisparr is
 * unconfigured, the identity is not in Whisparr, or more than one entry
 * carries it (no guess). */
export async function findWhisparrPathByIdentity(
  config: IntegrationConfig,
  media: MediaReference,
): Promise<string | null> {
  const whisparr = config?.whisparr;
  if (!whisparr?.url || !whisparr.apiKey) return null;
  const provider = media.kind === "movie" ? "tpdb" : "stashdb";
  if (media.provider !== provider) return null;
  const wanted = media.id.toLowerCase();
  const paths = (await cachedMovieList(whisparr)).flatMap((dto) => {
    const routed = identityOf(dto);
    const path = asString(dto.path)?.trim() ?? "";
    return routed?.itemType === media.kind &&
      routed.identity.toLowerCase() === wanted &&
      path !== ""
      ? [path]
      : [];
  });
  return paths.length === 1 ? paths[0]! : null;
}

// --- movie-list cache for list enrichment ---

/** The /api/v3/movie list is the only full-list read. Radarr-family movie
 * resources run several KB each (Radarr #7423: 3,575 movies ≈ 19.6 MB), so
 * medium libraries pass the shared 2 MiB JSON cap; the 32 MiB default ≈
 * 5-6k titles. VELVARR_WHISPARR_LIBRARY_LIMIT_MIB raises or lowers it for
 * one deployment. The bound applies to the decoded body, so a compressed
 * response cannot slip past it.
 * ponytail: env-tuned bound — move to a per-id lookup or a paged endpoint
 * if lists outgrow 256 MiB. */
export const MOVIE_LIST_BYTES = 32 * 1024 * 1024;
const MOVIE_LIST_MIB_MIN = 2;
const MOVIE_LIST_MIB_MAX = 256;

/** The configured movie-list bound in bytes. Unset or empty → the default;
 * anything but a whole number of MiB in [2, 256] throws before any I/O, so
 * a typo never silently falls back to a limit the operator did not choose. */
export function movieListBytes(): number {
  const raw = process.env.VELVARR_WHISPARR_LIBRARY_LIMIT_MIB?.trim() ?? "";
  if (raw === "") return MOVIE_LIST_BYTES;
  const mib = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!(mib >= MOVIE_LIST_MIB_MIN && mib <= MOVIE_LIST_MIB_MAX)) {
    throw new AppError(
      500,
      "bad_whisparr_config",
      `VELVARR_WHISPARR_LIBRARY_LIMIT_MIB must be a whole number from ${MOVIE_LIST_MIB_MIN} to ${MOVIE_LIST_MIB_MAX}.`,
    );
  }
  return mib * 1024 * 1024;
}

// ponytail: in-memory, 30 s TTL, 4-server FIFO cap; a persisted index only
// if one fetch per window still hurts.
const MOVIE_LIST_TTL_MS = 30_000;
const MOVIE_LIST_CACHE_MAX = 4;
// Keyed by Whisparr base URL. Entries hold the in-flight promise: the
// prefetch that overlaps the Jellyfin read and the enrichment that follows
// it share one fetch instead of two. A hit also needs the same API key and
// size limit, so changed credentials never reuse another key's collection
// and a changed limit takes effect on the next read.
const movieListCache = new Map<
  string,
  {
    at: number;
    apiKey: string;
    sizeLimit: number;
    dtos: Promise<MovieResourceDto[]>;
  }
>();

/** Tests only: forget cached movie lists (like resetSweepCache). */
export function resetMovieListCache(): void {
  movieListCache.clear();
}

/** Throws synchronously on an invalid size limit (see movieListBytes). */
function cachedMovieList(
  whisparr: NonNullable<IntegrationConfig["whisparr"]>,
): Promise<MovieResourceDto[]> {
  const sizeLimit = movieListBytes();
  const hit = movieListCache.get(whisparr.url);
  if (
    hit !== undefined &&
    hit.apiKey === whisparr.apiKey &&
    hit.sizeLimit === sizeLimit &&
    Date.now() - hit.at < MOVIE_LIST_TTL_MS
  ) {
    return hit.dtos;
  }
  const at = Date.now();
  // Cache only the fields path correspondence reads (identityOf and
  // pathIndexFor: itemType, path, foreignId, tmdbId, tpdbId, stashId) —
  // not artwork or other bulky metadata.
  const dtos = requestJson<unknown>(
    whisparr.url,
    "/api/v3/movie",
    whisparr.apiKey,
    { service: "whisparr", sizeLimit },
  ).then((dto) =>
    asMovieResources(dto).map(
      ({ itemType, path, foreignId, tmdbId, tpdbId, stashId }) => ({
        itemType,
        path,
        foreignId,
        tmdbId,
        tpdbId,
        stashId,
      }),
    ),
  );
  movieListCache.delete(whisparr.url);
  movieListCache.set(whisparr.url, {
    at,
    apiKey: whisparr.apiKey,
    sizeLimit,
    dtos,
  });
  if (movieListCache.size > MOVIE_LIST_CACHE_MAX) {
    const oldest = movieListCache.keys().next().value;
    if (oldest !== undefined) movieListCache.delete(oldest);
  }
  // A rejected fetch removes only its own entry — a concurrent replacement
  // stays — and is never served to a later lookup. The handler also keeps
  // the rejection handled for callers that never await this promise.
  void dtos.catch(() => {
    const current = movieListCache.get(whisparr.url);
    if (current !== undefined && current.dtos === dtos) {
      movieListCache.delete(whisparr.url);
    }
  });
  return dtos;
}

/** Warm the movie-list cache without awaiting it. Library pages and the
 * Discover shelf call this before their Jellyfin fetch, so the /api/v3/movie
 * read overlaps Jellyfin instead of trailing it; a slow or down Whisparr is
 * bounded by the enrichment ceiling in jellyfin.ts, never by this call. */
export function prefetchWhisparrMovieList(config: IntegrationConfig): void {
  const whisparr = config?.whisparr;
  if (!whisparr?.url || !whisparr.apiKey) return;
  try {
    void cachedMovieList(whisparr);
  } catch {
    // An invalid size limit: the enrichment call that follows throws the
    // same named error and reports it, so the warm-up only skips.
  }
}

/** One Whisparr sweep for a whole list of Jellyfin items: a single
 * /api/v3/movie fetch (cached per URL, see cachedMovieList) resolves every
 * entry's identity via path correspondence. Unconfigured Whisparr or no
 * usable paths → empty map without any upstream call. An entry with zero or
 * several distinct matches is simply absent — the caller keeps its own
 * label, and a single ambiguous entry never sinks the batch. Upstream
 * failures propagate. */
export async function resolveIdentitiesByPath(
  config: IntegrationConfig,
  entries: { id: string; paths: string[] }[],
): Promise<Map<string, MediaReference>> {
  const whisparr = config?.whisparr;
  if (!whisparr?.url || !whisparr.apiKey) return new Map();
  const usable = entries.filter((e) => e.paths.length > 0);
  if (usable.length === 0) return new Map();
  const index = pathIndexFor(await cachedMovieList(whisparr), whisparr);
  const resolved = new Map<string, MediaReference>();
  for (const entry of usable) {
    const matches = matchesByPaths(index, entry.paths);
    if (matches.length === 1) resolved.set(entry.id, matches[0]!);
  }
  return resolved;
}

/** Prove the upstream returned exactly the requested kind and identity.
 * A mismatch is a hard error, never a best-effort guess. */
function assertResolved(
  dtos: MovieResourceDto[],
  kind: MediaKind,
  id: string,
): MovieResourceDto {
  const matches = dtos.filter((dto) => {
    const routed = identityOf(dto);
    return (
      routed !== null &&
      routed.itemType === kind &&
      routed.identity.toLowerCase() === id
    );
  });
  if (matches.length !== 1) {
    throw new AppError(
      502,
      "identity_mismatch",
      "Whisparr did not resolve the requested identity.",
    );
  }
  return matches[0]!;
}

/** Typed TPDB movie lookup with one term-form second read. Whisparr (eros)
 * answers the typed form with HTTP 500 for an id its movie metadata source
 * does not know — MovieNotFoundException extends NzbDroneException, which
 * WhisparrErrorPipeline does not map — while the term form
 * (/api/v3/movie/lookup?term=tpdb:<id>, SearchForNewTpdbMovie) catches that
 * same exception and answers []. A successful empty term read is therefore
 * Whisparr's own "no such movie" answer: assertResolved turns it into the
 * permanent identity_mismatch instead of an endless uncertain loop, and a
 * term read that finds the identity lets delivery proceed on the same pass.
 * ponytail: the term form also answers [] when the metadata API itself
 * answers 404 (Whisparr catches both into a miss); telling those apart
 * needs a Whisparr change. */
async function lookupTpdbMovie(
  whisparr: WhisparrEndpoint,
  id: string,
): Promise<unknown> {
  try {
    return await requestJson<unknown>(
      whisparr.url,
      `/api/v3/movie/lookup/tpdb?tpdbId=${encodeURIComponent(id)}`,
      whisparr.apiKey,
      { service: "whisparr" },
    );
  } catch (e) {
    // Only a proven HTTP rejection is worth one second read: timeouts,
    // network faults, and 401/403 credential faults are not identity
    // answers and must stay uncertain without extra upstream calls.
    if (!(e instanceof AppError)) throw e;
    const status = e.upstreamStatus;
    if (status === undefined || status === 401 || status === 403) throw e;
    return await requestJson<unknown>(
      whisparr.url,
      `/api/v3/movie/lookup?term=${encodeURIComponent(`tpdb:${id}`)}`,
      whisparr.apiKey,
      { service: "whisparr" },
    );
  }
}

/** Resolve a MediaReference to a Whisparr-resolvable item without mutating
 * anything. TPDB movies use the typed tpdbId lookup, with one term-form
 * second read on a proven lookup failure; StashDB scenes use the term
 * lookup with the stash: prefix. The scene-wrapper lookup path is not
 * used, so wrapper ids can never leak in as stored item ids. */
export async function resolveWhisparrItem(
  config: IntegrationConfig,
  ref: MediaReference,
): Promise<WhisparrResolved> {
  const whisparr = requireWhisparr(config);
  const { kind, id } = requireMediaReference(ref);
  const dto =
    kind === "movie"
      ? await lookupTpdbMovie(whisparr, id)
      : await requestJson<unknown>(
          whisparr.url,
          `/api/v3/movie/lookup?term=${encodeURIComponent(`stash:${id}`)}`,
          whisparr.apiKey,
          { service: "whisparr" },
        );
  const match = assertResolved(asMovieResources(dto), kind, id);
  const title = asString(match.title)?.trim();
  if (!title) {
    throw new AppError(
      502,
      "upstream_bad_response",
      "Whisparr resolved the identity without a usable title.",
    );
  }
  return {
    itemType: kind,
    identity: id,
    title,
    ...(match.isExcluded === true ? { importExcluded: true } : {}),
  };
}

// --- stored payload construction ---

/** Server-owned POST /api/v3/movie body. Nothing is spread from lookup
 * responses; routing fields carry exactly one metadata source. */
interface WhisparrMoviePayload {
  title: string;
  foreignId: string;
  tmdbId: 0;
  tpdbId?: string;
  rootFolderPath: string;
  qualityProfileId: number;
  monitored: true;
  addOptions: { searchForMovie: boolean; addMethod: "Manual" };
}

/** Build the validated add payload. `title` must come from a verified lookup,
 * never from browser input. TPDB movies route via ForeignId prefix plus
 * TpdbId (TmdbId 0); StashDB scenes carry a bare UUID ForeignId with no
 * TpdbId, so GetMetadata falls through to GetSceneInfo(ForeignId). */
export function buildMoviePayload(
  ref: MediaReference,
  title: string,
  delivery: WhisparrDeliveryTarget,
): WhisparrMoviePayload {
  const { kind, id } = requireMediaReference(ref);
  const cleanTitle =
    typeof title === "string" ? title.trim().slice(0, 300) : "";
  if (!cleanTitle) {
    throw new AppError(400, "invalid_title", "A title is required to add.");
  }
  return {
    title: cleanTitle,
    foreignId: kind === "movie" ? `tpdbId:${id}` : id,
    tmdbId: 0,
    ...(kind === "movie" ? { tpdbId: id } : {}),
    rootFolderPath: delivery.rootFolderPath,
    qualityProfileId: delivery.qualityProfileId,
    monitored: true,
    addOptions: {
      searchForMovie: delivery.searchOnAdd,
      addMethod: "Manual",
    },
  };
}

// --- adoption and reconciliation ---

export interface WhisparrItem {
  /** Stored Whisparr item id. Only ever taken from a stored resource, never
   * from a lookup wrapper. */
  whisparrId: number;
  itemType: MediaKind;
  identity: string;
  title?: string;
  monitored: boolean;
  /** Stored library path; Jellyfin matching maps this through pathMappings. */
  path: string;
  hasFile: boolean;
}

function mapStoredItem(dto: MovieResourceDto): WhisparrItem {
  const routed = identityOf(dto);
  const id = dto.id;
  const path = asString(dto.path);
  if (
    routed === null ||
    !Number.isInteger(id) ||
    (id as number) <= 0 ||
    !path
  ) {
    throw new AppError(
      502,
      "upstream_bad_response",
      "Whisparr returned an unusable stored item.",
    );
  }
  const imported =
    dto.hasFile === true ||
    (typeof dto.movieFileId === "number" && dto.movieFileId > 0) ||
    dto.movieFile != null ||
    (typeof dto.statistics?.movieFileCount === "number" &&
      dto.statistics.movieFileCount > 0);
  return {
    whisparrId: id as number,
    itemType: routed.itemType,
    identity: canonicalProviderId(routed.identity),
    title: asString(dto.title)?.trim(),
    monitored: dto.monitored === true,
    path,
    hasFile: imported,
  };
}

/** Exact-identity stored-resource lookup: GET /api/v3/movie?tpdbId=|stashId=.
 * Returns the stored item, or null when the identity is provably absent.
 * Conflicting matches are a hard error. */
export async function findWhisparrItem(
  config: IntegrationConfig,
  ref: MediaReference,
): Promise<WhisparrItem | null> {
  const whisparr = requireWhisparr(config);
  const { kind, id } = requireMediaReference(ref);
  const field = kind === "movie" ? "tpdbId" : "stashId";
  const rows = await requestJson<unknown>(
    whisparr.url,
    `/api/v3/movie?${field}=${encodeURIComponent(id)}`,
    whisparr.apiKey,
    { service: "whisparr" },
  );
  if (!Array.isArray(rows)) {
    throw new AppError(
      502,
      "upstream_bad_response",
      "Whisparr returned an unexpected stored-item listing.",
    );
  }
  const matches = (rows as MovieResourceDto[]).filter((dto) => {
    const routed = identityOf(dto);
    return (
      routed !== null &&
      routed.itemType === kind &&
      routed.identity.toLowerCase() === id
    );
  });
  if (matches.length > 1) {
    throw new AppError(
      502,
      "identity_mismatch",
      "Whisparr returned conflicting items for the requested identity.",
    );
  }
  const [match] = matches;
  return match === undefined ? null : mapStoredItem(match);
}

// --- observation ---

/** Named reason for a failed queue read; last_error and the UI "last check"
 * suffix both carry it (VELV-379). */
const QUEUE_READ_FAILED = "Whisparr queue read failed";

export type WhisparrObservation =
  | {
      found: true;
      /** monitoring: tracked, nothing grabbed/imported yet — not a failure.
       * downloading: tracked and present in the Whisparr queue.
       * imported: a file is on disk (hasFile/movieFileId/movieFile/
       * statistics). Never derived from isAvailable or the release-status
       * enum: both were observed unrelated to download state. */
      state: "monitoring" | "downloading" | "imported";
      item: WhisparrItem;
      /** Present only while downloading; absent otherwise. */
      progress?: AcquisitionProgress;
    }
  | { found: false };

/** Map a stored item to a persistable observation. Downloading is only
 * claimed when the item appears in the queue; a failed or unrecognized queue
 * read is a named failed check (queue_read_failed), never a fabricated
 * monitoring state or absence — the workflow records the reason and keeps
 * recorded state, the last observation, and the item facts. Upstream outages
 * on the identity read itself propagate as AppError the same way. */
export async function observeWhisparrItem(
  config: IntegrationConfig,
  ref: MediaReference,
): Promise<WhisparrObservation> {
  const item = await findWhisparrItem(config, ref);
  if (item === null) return { found: false };
  if (item.hasFile) return { found: true, state: "imported", item };
  const whisparr = requireWhisparr(config);
  let queue: QueuePageDto;
  try {
    queue = await requestJson<QueuePageDto>(
      whisparr.url,
      "/api/v3/queue?page=1&pageSize=200",
      whisparr.apiKey,
      { service: "whisparr" },
    );
  } catch {
    // VELV-379: an unreadable queue is a failed check, not a clean empty
    // queue — the caller records the named reason and keeps recorded state,
    // so an outage never reads as "monitoring (this is not a failure)".
    throw new AppError(502, "queue_read_failed", QUEUE_READ_FAILED);
  }
  if (!Array.isArray(queue?.records))
    throw new AppError(502, "queue_read_failed", QUEUE_READ_FAILED);
  const records = queue.records as QueueRecordDto[];
  // First queue page only (pageSize=200): a known ceiling — a record that
  // scrolled past it reads as monitoring until the next recheck.
  const matched = records.find(
    (r) =>
      r.movieId === item.whisparrId ||
      (r.movie && r.movie.id) === item.whisparrId,
  );
  if (matched) {
    return {
      found: true,
      state: "downloading",
      item,
      progress: progressOf(matched),
    };
  }
  return { found: true, state: "monitoring", item };
}

// --- delivery ---

export type WhisparrDeliveryResult =
  | { outcome: "adopted"; item: WhisparrItem }
  | { outcome: "accepted"; item: WhisparrItem }
  | { outcome: "failed"; reason: string }
  | { outcome: "uncertain"; reason: string };

async function resolveAfterSubmission(
  config: IntegrationConfig,
  ref: MediaReference,
): Promise<WhisparrItem | null | "unknown"> {
  try {
    return await findWhisparrItem(config, ref);
  } catch (err) {
    // A proven 404 is authoritative absence; anything else leaves the
    // submission outcome unknown.
    if (err instanceof AppError && err.upstreamStatus === 404) return null;
    return "unknown";
  }
}

/** Deliver a media reference to Whisparr. Adoption first: an existing exact
 * identity is adopted, never re-added. Adds are the module's only writes and
 * require an enabled, fully specified delivery. After any nontrivial
 * submission outcome the decision is made by an exact-identity re-read, not
 * by guessing from status codes. */
export async function deliverToWhisparr(
  config: IntegrationConfig,
  ref: MediaReference,
): Promise<WhisparrDeliveryResult> {
  const whisparr = requireWhisparr(config);
  const { id } = requireMediaReference(ref);
  // Explicit blocked condition — throws AppError delivery_disabled.
  const delivery = requireDelivery(config);

  const existing = await findWhisparrItem(config, ref);
  if (existing !== null) return { outcome: "adopted", item: existing };

  // Verify the identity is upstream-resolvable and take the title from the
  // verified lookup only.
  const resolved = await resolveWhisparrItem(config, ref);
  if (resolved.importExcluded === true) {
    // The lookup itself revealed the exclusion — a doomed add is skipped so
    // the blocked delivery explains itself instead of surfacing a generic
    // upstream rejection.
    return {
      outcome: "failed",
      reason: "Whisparr reports this identity as import-excluded.",
    };
  }
  const payload = buildMoviePayload(ref, resolved.title, delivery);

  let created: unknown;
  try {
    created = await requestJson<unknown>(
      whisparr.url,
      "/api/v3/movie",
      whisparr.apiKey,
      { service: "whisparr", method: "POST", body: payload },
    );
  } catch (err) {
    const proven = err instanceof AppError ? err.upstreamStatus : undefined;
    if (proven !== undefined && proven >= 400 && proven < 500) {
      // Proven client-side rejection: never inferred as already-exists.
      // A positive exact-identity re-read is proof of adoption; a proven 404
      // is proof of absence.
      const again = await resolveAfterSubmission(config, ref);
      return again !== null && again !== "unknown"
        ? { outcome: "adopted", item: again }
        : { outcome: "failed", reason: "Whisparr rejected the add." };
    }
    // Timeout / 5xx / network: submission outcome unknown — re-resolve.
    const again = await resolveAfterSubmission(config, ref);
    if (again !== "unknown" && again !== null) {
      return { outcome: "accepted", item: again };
    }
    if (again === null) {
      return { outcome: "failed", reason: "Whisparr did not accept the add." };
    }
    return {
      outcome: "uncertain",
      reason: "Whisparr did not confirm the add outcome.",
    };
  }

  // 2xx: accept only a well-formed stored echo carrying the exact identity;
  // anything else falls back to the exact-identity re-read.
  const dto = created as MovieResourceDto;
  const routed = dto && typeof dto === "object" ? identityOf(dto) : null;
  const echoedId = dto?.id;
  if (
    routed !== null &&
    routed.itemType === ref.kind &&
    canonicalProviderId(routed.identity) === id &&
    Number.isInteger(echoedId) &&
    (echoedId as number) > 0
  ) {
    return { outcome: "accepted", item: mapStoredItem(dto) };
  }
  const again = await resolveAfterSubmission(config, ref);
  if (again !== "unknown" && again !== null) {
    return { outcome: "accepted", item: again };
  }
  return {
    outcome: "uncertain",
    reason: "Whisparr accepted the add but did not confirm the stored item.",
  };
}

// --- release push ---

export type PushedRelease = {
  title: string;
  downloadUrl: string | null;
  magnetUrl: string | null;
  protocol: "torrent" | "usenet";
  publishDate: string | null;
  indexer: string;
  size: number | null;
  seeders: number | null;
  leechers: number | null;
  infoHash: string | null;
};

export type ReleasePushResult =
  | { outcome: "grabbed" }
  | { outcome: "rejected"; reasons: string[] }
  | { outcome: "failed"; reason: string }
  | { outcome: "unknown"; reason: string };

/** Readiness probe for the release-push path: a configured Whisparr whose
 * delivery block is present and enabled. Unlike requireDelivery this never
 * throws — callers probe it before offering or running a grab. */
export function releasePushReady(config: IntegrationConfig): boolean {
  const whisparr = config?.whisparr;
  if (!whisparr?.url || !whisparr.apiKey) return false;
  return whisparr.delivery?.enabled === true;
}

const PUSH_TIMEOUT_MS = 20_000;
let pushTimeoutMs: number | undefined = PUSH_TIMEOUT_MS;

/** Tests only: override the release-push timeout; undefined falls back to
 * the HTTP client default. */
export function setPushTimeoutForTest(ms: number | undefined): void {
  pushTimeoutMs = ms;
}

/** Whisparr's push decision for one release (Radarr-family): the flags plus
 * the rejection words when refused. Boundary DTO — field values stay
 * unknown until the strict checks validate them. */
interface ReleaseDecisionDto {
  approved?: unknown;
  rejected?: unknown;
  rejections?: unknown;
}

interface ReleaseRejectionDto {
  errorMessage?: unknown;
  reason?: unknown;
}

/** One history record; only the grab-identity fields matter here. */
interface HistoryRecordDto {
  sourceTitle?: unknown;
  date?: unknown;
}

/** One rejection row's words: Radarr-family emits RestValidationFailure
 * objects with an errorMessage; tolerate a bare reason too. */
function rejectionWord(item: unknown): string | undefined {
  if (item === null || typeof item !== "object") return undefined;
  const dto = item as ReleaseRejectionDto;
  return asString(dto.errorMessage) ?? asString(dto.reason);
}

/** Whisparr's rejection words: `rejections` rows are strings or rejection
 * objects. Trimmed, at most five, at most 300 characters each; nothing
 * usable falls back to one generic reason. */
function rejectionReasons(raw: unknown): string[] {
  const words: string[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (words.length === 5) break;
      const word = typeof item === "string" ? item : rejectionWord(item);
      const trimmed = word === undefined ? "" : word.trim().slice(0, 300);
      if (trimmed !== "") words.push(trimmed);
    }
  }
  return words.length > 0 ? words : ["Whisparr rejected this release."];
}

/** Push one resolved release to Whisparr via /api/v3/release/push. Whisparr
 * is Radarr-derived and decides the push like an RSS item, so a title that
 * matches no movie in its library comes back HTTP 200 with rejected flags
 * and nothing is downloaded. The reply body is never forwarded to clients —
 * it echoes the pushed download URL, which carries the Prowlarr API key. */
export async function pushReleaseToWhisparr(
  config: IntegrationConfig,
  release: PushedRelease,
): Promise<ReleasePushResult> {
  const whisparr = requireWhisparr(config);
  // Deliberately no `indexer` field: Whisparr resolves indexer names against
  // its own indexers and 400s on a name it does not host.
  const body = {
    title: release.title,
    protocol: release.protocol,
    publishDate: release.publishDate ?? new Date().toISOString(),
    ...(release.downloadUrl ? { downloadUrl: release.downloadUrl } : {}),
    ...(release.magnetUrl ? { magnetUrl: release.magnetUrl } : {}),
    ...(release.size !== null ? { size: release.size } : {}),
    ...(release.seeders !== null ? { seeders: release.seeders } : {}),
    ...(release.leechers !== null ? { leechers: release.leechers } : {}),
    ...(release.infoHash ? { infoHash: release.infoHash } : {}),
  };

  let reply: unknown;
  try {
    reply = await requestJson<unknown>(
      whisparr.url,
      "/api/v3/release/push",
      whisparr.apiKey,
      { service: "whisparr", method: "POST", body, timeoutMs: pushTimeoutMs },
    );
  } catch (err) {
    const proven = err instanceof AppError ? err.upstreamStatus : undefined;
    const message = err instanceof Error ? err.message : String(err);
    // upstreamStatus is set only when the upstream genuinely answered: a 4xx
    // proves the push was refused, so it is a plain failure; 5xx, timeout,
    // and network errors leave the outcome unknown — Whisparr may have
    // processed the push.
    if (proven !== undefined && proven < 500) {
      return { outcome: "failed", reason: message };
    }
    return { outcome: "unknown", reason: message };
  }

  // One pushed release → one decision: the first element of Whisparr's
  // decision array, or the bare object when it answers without an array.
  const unexpected: ReleasePushResult = {
    outcome: "unknown",
    reason: "Whisparr returned an unexpected reply to the release push.",
  };
  const raw = Array.isArray(reply) ? reply[0] : reply;
  const decision =
    raw !== null && typeof raw === "object"
      ? (raw as ReleaseDecisionDto)
      : null;
  if (decision === null) return unexpected;
  if (decision.approved === true && decision.rejected !== true) {
    return { outcome: "grabbed" };
  }
  if (decision.rejected === true || decision.approved === false) {
    return {
      outcome: "rejected",
      reasons: rejectionReasons(decision.rejections),
    };
  }
  return unexpected;
}

/** Settle an unknown push against Whisparr's grab history (eventType 1 is a
 * grab). History rows are written when the grab happens, so a clean read —
 * no record with the pushed title dated at or after sinceMs — proves that
 * nothing was grabbed. The server pages (VELV-408: page 1 holds only the
 * newest 200 grabs), so the read walks pages in date order until one page
 * proves the answer: a matching in-window record proves grabbed; a record
 * older than sinceMs, or a short page, proves the rest of the history is
 * older too. A read that the page cap cut short proves nothing. It throws,
 * so the row stays unknown instead of settling failed on a partial read. */
const HISTORY_PAGE_SIZE = 200;
const HISTORY_PAGE_CAP = 50;

export async function whisparrGrabbedSince(
  config: IntegrationConfig,
  title: string,
  sinceMs: number,
): Promise<boolean> {
  const whisparr = requireWhisparr(config);
  for (let page = 1; page <= HISTORY_PAGE_CAP; page++) {
    const pageData = await requestJson<QueuePageDto>(
      whisparr.url,
      `/api/v3/history?page=${page}&pageSize=${HISTORY_PAGE_SIZE}&sortKey=date&sortDirection=descending&eventType=1`,
      whisparr.apiKey,
      { service: "whisparr" },
    );
    if (!Array.isArray(pageData?.records)) {
      throw new AppError(
        502,
        "upstream_bad_response",
        "Whisparr returned an unexpected history listing.",
      );
    }
    const records = pageData.records as HistoryRecordDto[];
    // Records arrive newest first, so the first record outside the window
    // ends the proof: every later record is older still.
    let older = false;
    for (const record of records) {
      const date =
        typeof record.date === "string" ? Date.parse(record.date) : NaN;
      if (record.sourceTitle === title && !Number.isFinite(date)) {
        // The record names this release but cannot date itself, so
        // neither grabbed nor absent is provable: refuse the settlement.
        throw new AppError(
          502,
          "history_read_incomplete",
          "Whisparr returned a history record for this release with an unreadable date; the request keeps its unknown outcome.",
        );
      }
      if (
        record.sourceTitle === title &&
        Number.isFinite(date) &&
        date >= sinceMs
      ) {
        return true;
      }
      if (Number.isFinite(date) && date < sinceMs) {
        older = true;
        break;
      }
    }
    if (older) return false;
    // A page shorter than the request is the end of the history: the
    // whole window was read and holds no grab.
    if (records.length < HISTORY_PAGE_SIZE) return false;
  }
  // ponytail: Whisparr's unpaged GET /history/since would drop this cap.
  throw new AppError(
    502,
    "history_read_incomplete",
    "Whisparr's history holds more grabs since this attempt than the check can page through; the request keeps its unknown outcome.",
  );
}
