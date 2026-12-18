// Jellyfin integration. Every user-visible query (libraries, items, images,
// playback info) runs under the caller's own Jellyfin user token; the
// integration API key is used only for the administrator user inventory.
// No legacy configuration reads, no administrator fallback for user data,
// and upstream failures are always errors — never empty successes.

import {
  AppError,
  errorReason,
  requestJson,
  requestBytes,
  validateBaseUrl,
} from "./http.ts";
import { sameWork } from "./judgment.ts";
import {
  prefetchWhisparrMovieList,
  resolveIdentitiesByPath,
} from "./whisparr.ts";
import {
  looksWindows,
  mappedPrefix,
  pathComponents,
  samePathPrefix,
} from "./pathmap.ts";
import type {
  Account,
  CatalogProvider,
  ExternalUser,
  IntegrationConfig,
  Library,
  LibraryItem,
  LibraryPage,
  MediaKind,
  MediaReference,
  PlaybackAccess,
} from "../lib/contracts.ts";

// --- upstream DTO shapes (only the fields we consume) ---

interface UserPolicy {
  IsAdministrator?: boolean;
  IsDisabled?: boolean;
  EnableRemoteAccess?: boolean;
  EnableMediaPlayback?: boolean;
}

interface UserDto {
  Id?: string;
  Name?: string;
  PrimaryImageTag?: string;
  Policy?: UserPolicy;
}

interface MediaStream {
  Type?: string;
  Codec?: string;
  Width?: number;
  Height?: number;
}

interface MediaSource {
  Id?: string;
  Path?: string;
  Size?: number;
  Container?: string;
  MediaStreams?: MediaStream[];
  SupportsDirectPlay?: boolean;
  SupportsDirectStream?: boolean;
  SupportsTranscoding?: boolean;
}

interface BaseItemDto {
  Id?: string;
  Name?: string;
  Type?: string;
  CollectionType?: string | null;
  ProductionYear?: number;
  Overview?: string;
  RunTimeTicks?: number;
  LocationType?: string;
  Path?: string;
  ProviderIds?: Record<string, string>;
  SortName?: string;
  DateCreated?: string;
  ImageTags?: Record<string, string>;
  MediaSources?: MediaSource[];
}

interface QueryResult {
  Items?: BaseItemDto[];
  TotalRecordCount?: number;
}

interface PlaybackInfoResponse {
  MediaSources?: MediaSource[];
}

// Library view collection types worth exposing: movie, video, and mixed
// folders. TV, music, books, and playlists are out of product scope for M1.
const LIBRARY_COLLECTION_TYPES: Record<string, true> = {
  movies: true,
  musicvideos: true,
  homevideos: true,
  boxsets: true,
};

// Raster-only MIME allowlist for artwork; SVG and anything else is refused.
const IMAGE_MIME_TYPES: Record<string, true> = {
  "image/jpeg": true,
  "image/png": true,
  "image/webp": true,
  "image/gif": true,
};

// Cross-library merge chunk size; bounds per-library paging work.
const MERGE_CHUNK = 60;

// Merged-walk ceiling in chunks: the deepest request reads at most that many
// upstream chunks, so one dispatch token can never buy more serial Jellyfin
// reads than the ceiling (VELV-243), and the refusal lands before the first
// refill, spending only the per-library first chunks. Deeper browsing
// scopes to one library, whose pages seek straight to the window.
const MERGE_MAX_WALK_READS = 120;

const IMAGE_BYTE_LIMIT = 8 * 1024 * 1024;

// Canonicalizes Jellyfin GUIDs: 32- or 36-hex input accepted, lowercase
// compact 32-hex output. Rejects anything else before it can reach a path.
export function normalizeItemId(value: unknown): string {
  const compact = String(value ?? "")
    .trim()
    .toLowerCase()
    .replaceAll("-", "");
  if (!/^[0-9a-f]{32}$/.test(compact)) {
    throw new AppError(400, "invalid_id", "Invalid item id.");
  }
  return compact;
}

function requireJellyfinConfig(config: IntegrationConfig): void {
  const jellyfin = config?.jellyfin;
  if (!jellyfin?.url || !jellyfin.apiKey || !jellyfin.serverId) {
    throw new AppError(400, "not_configured", "Jellyfin is not configured.");
  }
}

// Conservative mapping: a permission must be explicitly true to count.
// A missing policy denies remote access, playback, and admin powers.
function mapUser(dto: UserDto): ExternalUser {
  const policy = dto?.Policy ?? {};
  return {
    id: normalizeItemId(dto?.Id),
    name: String(dto?.Name ?? "").slice(0, 200),
    isDisabled: policy.IsDisabled === true,
    enableRemoteAccess: policy.EnableRemoteAccess === true,
    enableMediaPlayback: policy.EnableMediaPlayback === true,
    isAdministrator: policy.IsAdministrator === true,
    ...(dto?.PrimaryImageTag ? { imageTag: dto.PrimaryImageTag } : {}),
  };
}

async function getCurrentUser(
  config: IntegrationConfig,
  userToken: string,
): Promise<ExternalUser> {
  const me = await requestJson<UserDto>(
    config.jellyfin.url,
    "/Users/Me",
    userToken,
    { service: "jellyfin" },
  );
  return mapUser(me);
}

export async function getServer(
  url: string,
): Promise<{ id: string; name: string }> {
  const info = await requestJson<{ Id?: string; ServerName?: string }>(
    url,
    "/System/Info/Public",
    "",
    {
      service: "jellyfin",
    },
  );
  return {
    id: normalizeItemId(info?.Id),
    name: String(info?.ServerName ?? "").slice(0, 200),
  };
}

export interface JellyfinStatus {
  configured: boolean;
  serverName?: string;
  version?: string;
}

/** Admin connectivity probe: one authenticated GET /System/Info with the
 * config's API key — the saved configuration, or a draft once
 * checkJellyfinDraft has accepted it. Unconfigured is returned, never
 * faked; unreachable servers and rejected keys reject so the card can say
 * "unavailable" instead of pretending. */
export async function getJellyfinStatus(
  config: IntegrationConfig,
): Promise<JellyfinStatus> {
  const jellyfin = config?.jellyfin;
  if (!jellyfin?.url || !jellyfin.apiKey || !jellyfin.serverId) {
    return { configured: false };
  }
  const info = await requestJson<{ ServerName?: unknown; Version?: unknown }>(
    jellyfin.url,
    "/System/Info",
    jellyfin.apiKey,
    { service: "jellyfin" },
  );
  return {
    configured: true,
    ...(typeof info?.ServerName === "string"
      ? { serverName: info.ServerName.slice(0, 200) }
      : {}),
    ...(typeof info?.Version === "string"
      ? { version: info.Version.slice(0, 64) }
      : {}),
  };
}

export async function authenticate(
  url: string,
  username: string,
  password: string,
): Promise<{ user: ExternalUser; token: string }> {
  const name = typeof username === "string" ? username.trim() : "";
  if (
    !name ||
    name.length > 200 ||
    typeof password !== "string" ||
    password.length > 200
  ) {
    throw new AppError(
      400,
      "invalid_credentials",
      "Username and password are required.",
    );
  }
  const result = await requestJson<{ User?: UserDto; AccessToken?: string }>(
    url,
    "/Users/AuthenticateByName",
    "",
    {
      method: "POST",
      body: { Username: name, Pw: password },
      service: "jellyfin",
    },
  );
  const token =
    typeof result?.AccessToken === "string" ? result.AccessToken : "";
  if (!token || !result?.User) {
    throw new AppError(
      401,
      "upstream_auth",
      "Jellyfin rejected these credentials.",
    );
  }
  return { user: mapUser(result.User), token };
}

export async function validateUser(
  config: IntegrationConfig,
  userToken: string,
): Promise<ExternalUser> {
  requireJellyfinConfig(config);
  if (!userToken) {
    throw new AppError(
      401,
      "upstream_auth",
      "A Jellyfin user session is required.",
    );
  }
  return getCurrentUser(config, userToken);
}

export async function listUsers(
  config: IntegrationConfig,
): Promise<ExternalUser[]> {
  requireJellyfinConfig(config);
  const users = await requestJson<UserDto[]>(
    config.jellyfin.url,
    "/Users",
    config.jellyfin.apiKey,
    {
      service: "jellyfin",
    },
  );
  // A non-array body is an unparseable inventory, not an empty one:
  // presenting it as [] turns the fault into a misleading
  // identity_mismatch at setup.
  if (!Array.isArray(users)) {
    throw new AppError(
      502,
      "upstream_bad_response",
      "Jellyfin returned an unexpected user/library list.",
    );
  }
  const out: ExternalUser[] = [];
  for (const dto of users) {
    try {
      out.push(mapUser(dto));
    } catch {
      // Skip entries without a canonical id; one malformed row must not
      // erase the rest of the inventory.
    }
  }
  return out;
}

export async function listLibraries(
  config: IntegrationConfig,
  userToken: string,
): Promise<Library[]> {
  requireJellyfinConfig(config);
  const me = await getCurrentUser(config, userToken);
  const views = await requestJson<QueryResult>(
    config.jellyfin.url,
    `/Users/${me.id}/Views`,
    userToken,
    {
      service: "jellyfin",
    },
  );
  if (!Array.isArray(views?.Items)) {
    throw new AppError(
      502,
      "upstream_bad_response",
      "Jellyfin returned an unexpected user/library list.",
    );
  }
  const seen = new Set<string>();
  const out: Library[] = [];
  for (const dto of views.Items) {
    const collectionType = dto?.CollectionType ?? "";
    if (collectionType && LIBRARY_COLLECTION_TYPES[collectionType] !== true)
      continue;
    let id: string;
    try {
      id = normalizeItemId(dto?.Id);
    } catch {
      continue;
    }
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ id, name: String(dto?.Name ?? "").slice(0, 300) });
  }
  return out;
}

// Intersection of configured and account-granted libraries, canonicalized.
function effectiveLibraries(
  config: IntegrationConfig,
  account: Account,
): string[] {
  const configured = new Set<string>();
  for (const id of config.jellyfin.libraryIds) {
    try {
      configured.add(normalizeItemId(id));
    } catch {
      // A malformed configured id is inert, not unrestricted.
    }
  }
  const granted = new Set<string>();
  for (const id of account.libraryIds) {
    try {
      if (configured.has(normalizeItemId(id))) granted.add(normalizeItemId(id));
    } catch {
      // Ignore malformed grant ids.
    }
  }
  return [...granted];
}

// Single home of the library-membership guarantee: some ancestor of the
// item must be one of this account's granted (configured-intersected)
// library folders. Every compared id goes through normalizeItemId.
function hasGrantedAncestor(
  config: IntegrationConfig,
  account: Account,
  ancestors: unknown,
): boolean {
  const grantedLibraries = new Set(effectiveLibraries(config, account));
  return Array.isArray(ancestors)
    ? ancestors.some((a) => {
        try {
          return grantedLibraries.has(normalizeItemId(a?.Id));
        } catch {
          return false;
        }
      })
    : false;
}

// Credential-free browser link against the external web base, preserving any
// reverse-proxy prefix. Undefined when the external URL is unusable.
function watchUrlFor(
  config: IntegrationConfig,
  itemId: string,
): string | undefined {
  let base: string;
  try {
    base = validateBaseUrl(config.jellyfin.externalUrl);
  } catch {
    return undefined;
  }
  return `${base}/web/index.html#!/details?id=${itemId}&serverId=${config.jellyfin.serverId}`;
}

/** The file facts Jellyfin already returns with `MediaSources`, taken from the
 * first source only: a second source is a second cut, not extra truth about
 * this one. Source-verified against the lab's Jellyfin 12.0.0 OpenAPI
 * (`MediaSourceInfo.Size`/`Container`/`MediaStreams`, `MediaStream.Codec`/
 * `Width`/`Height`); every field is optional there, so each is dropped
 * individually rather than faked. */
function fileFacts(
  sources: MediaSource[] | undefined,
  isAdministrator: boolean,
): LibraryItem["file"] | undefined {
  const source = sources?.[0];
  if (!source) return undefined;
  const video = source.MediaStreams?.find((s) => s.Type === "Video");
  const height = typeof video?.Height === "number" ? video.Height : null;
  const width = typeof video?.Width === "number" ? video.Width : null;
  const facts = {
    ...(typeof source.Size === "number" && source.Size > 0
      ? { sizeBytes: source.Size }
      : {}),
    ...(source.Container
      ? { container: String(source.Container).slice(0, 40) }
      : {}),
    // Height names the resolution the way releases do (2160p); width only
    // fills in when the server omits height.
    ...(height && height > 0
      ? { resolution: `${height}p` }
      : width && width > 0
        ? { resolution: `${width}w` }
        : {}),
    ...(video?.Codec ? { videoCodec: String(video.Codec).slice(0, 40) } : {}),
    // The on-disk path is an operator fact: only accounts that are already
    // Jellyfin administrators (and so see it in Jellyfin anyway) get it.
    ...(isAdministrator && source.Path
      ? { path: String(source.Path).slice(0, 4096) }
      : {}),
  };
  return Object.keys(facts).length > 0 ? facts : undefined;
}

function mapLibraryItem(
  dto: BaseItemDto,
  user: ExternalUser,
  config: IntegrationConfig,
  mediaSources: MediaSource[] | undefined,
): LibraryItem {
  const id = normalizeItemId(dto?.Id);
  const hasPrimaryImage = Boolean(dto?.ImageTags?.Primary);
  const location = dto?.LocationType;
  // A playable, non-placeholder item needs: playback permission, a real file
  // location, and at least one source Jellyfin can actually deliver.
  const sources = mediaSources ?? dto?.MediaSources ?? [];
  const canPlay =
    user.enableMediaPlayback &&
    location !== "Virtual" &&
    sources.some(
      (s) =>
        s.SupportsDirectPlay === true ||
        s.SupportsDirectStream === true ||
        s.SupportsTranscoding === true,
    );
  const file = fileFacts(sources, user.isAdministrator === true);
  return {
    id,
    name: String(dto?.Name ?? "").slice(0, 500),
    kind: String(dto?.Type ?? "unknown").toLowerCase(),
    ...(dto?.ProductionYear ? { year: dto.ProductionYear } : {}),
    ...(dto?.Overview ? { overview: String(dto.Overview).slice(0, 4000) } : {}),
    ...(dto?.RunTimeTicks ? { durationTicks: dto.RunTimeTicks } : {}),
    ...(hasPrimaryImage ? { image: `/api/images/${id}` } : {}),
    canPlay,
    ...(canPlay ? { watchUrl: watchUrlFor(config, id) } : {}),
    ...(file ? { file } : {}),
  };
}

/** File paths that drive Whisparr path-correspondence identity resolution:
 * the item's own path plus every media source path, trimmed, deduped. */
function dtoPaths(dto: BaseItemDto): string[] {
  return [
    ...new Set(
      [dto.Path ?? "", ...(dto.MediaSources ?? []).map((s) => s.Path ?? "")]
        .map((p) => p.trim())
        .filter((p) => p.length > 0),
    ),
  ];
}

/** Library kind labels come from Jellyfin's Type — which names Whisparr-managed
 * scenes "Movie" (Radarr-style filing under a movies library). One Whisparr
 * path-correspondence sweep upgrades an item to "scene" only when Whisparr
 * itself declares that identity a scene; everything else keeps the honest
 * library kind. A Whisparr failure or a slow answer degrades to library
 * kinds — the labels stay true, the list never sinks because enrichment
 * failed, and the degraded case is logged once with the named error. The
 * movie-list fetch is cached per Whisparr URL (whisparr.ts) and warmed before
 * the Jellyfin read, so this only ever waits out the tail, never the fetch. */
async function withSceneIdentity(
  config: IntegrationConfig,
  dtos: BaseItemDto[],
  items: LibraryItem[],
): Promise<LibraryItem[]> {
  const entries = items
    .map((item, i) => ({ id: item.id, paths: dtoPaths(dtos[i]!) }))
    .filter((e) => e.paths.length > 0);
  if (entries.length === 0) return items;
  // Best-effort labeling must not stretch a page: a short ceiling bounds a
  // slow Whisparr. The loser fetch keeps running and lands in the cache, so
  // the next page inside the TTL labels instantly.
  const SCENE_ENRICH_TIMEOUT_MS = 2_000;
  let enrichTimer: NodeJS.Timeout | undefined;
  let resolved: Map<string, MediaReference>;
  try {
    resolved = await Promise.race([
      resolveIdentitiesByPath(config, entries),
      new Promise<never>((_, reject) => {
        enrichTimer = setTimeout(
          () =>
            reject(
              new AppError(
                504,
                "upstream_timeout",
                `Whisparr scene enrichment exceeded ${SCENE_ENRICH_TIMEOUT_MS} ms.`,
              ),
            ),
          SCENE_ENRICH_TIMEOUT_MS,
        );
      }),
    ]).finally(() => clearTimeout(enrichTimer));
  } catch (e) {
    console.error(
      `[velvarr:library] scene enrichment degraded to library kinds: ${errorReason(e)}`,
    );
    return items;
  }
  // The resolved identity rides along (`catalog`), so a tile can show its
  // catalog facts; a Whisparr-declared scene also upgrades the Jellyfin kind.
  return items.map((item) => {
    const catalog = resolved.get(item.id);
    if (!catalog) return item;
    return {
      ...item,
      catalog,
      ...(catalog.kind === "scene" ? { kind: "scene" } : {}),
    };
  });
}

function itemsPath(userId: string, params: Record<string, string>): string {
  const query = new URLSearchParams({
    sortBy: "SortName",
    sortOrder: "Ascending",
    recursive: "true",
    ...params,
  });
  return `/Users/${userId}/Items?${query.toString()}`;
}

async function fetchItems(
  config: IntegrationConfig,
  userToken: string,
  userId: string,
  opts: {
    parentId?: string;
    ids?: string;
    startIndex: number;
    limit: number;
    search: string;
    // Extra /Items fields for identity matching (ProviderIds, Path).
    extraFields?: string;
    // Sort override; unset keeps itemsPath's SortName/Ascending default.
    sortBy?: string;
    sortOrder?: string;
    // Item-type filter override. The default keeps Episode: scenes Whisparr
    // filed under a TV-Shows library are Episode items, and without it they
    // vanish from browse, search, item lookup and the recently-added shelf
    // alike. The playback sweep overrides this — see sweepVisibleItems.
    includeItemTypes?: string;
  },
): Promise<{ items: BaseItemDto[]; total: number }> {
  const params: Record<string, string> = {
    includeItemTypes: opts.includeItemTypes ?? "Movie,Video,MusicVideo,Episode",
    fields:
      "PrimaryImageAspectRatio,Overview,ProductionYear,RuntimeTicks,MediaSources,LocationType,SortName" +
      (opts.extraFields ? `,${opts.extraFields}` : ""),
    startIndex: String(opts.startIndex),
    limit: String(opts.limit),
  };
  if (opts.parentId) params.parentId = opts.parentId;
  if (opts.ids) params.ids = opts.ids;
  if (opts.search) params.searchTerm = opts.search;
  if (opts.sortBy) params.sortBy = opts.sortBy;
  if (opts.sortOrder) params.sortOrder = opts.sortOrder;
  const res = await requestJson<QueryResult>(
    config.jellyfin.url,
    itemsPath(userId, params),
    userToken,
    {
      service: "jellyfin",
    },
  );
  const items = Array.isArray(res?.Items) ? res.Items : [];
  const total = Number.isInteger(res?.TotalRecordCount)
    ? (res?.TotalRecordCount as number)
    : items.length;
  return { items, total };
}

function compareItems(a: BaseItemDto, b: BaseItemDto): number {
  const keyA = `${(a.SortName || a.Name || "").toLowerCase()}\u0000${String(a.Id ?? "")}`;
  const keyB = `${(b.SortName || b.Name || "").toLowerCase()}\u0000${String(b.Id ?? "")}`;
  if (keyA < keyB) return -1;
  if (keyA > keyB) return 1;
  return 0;
}

// Recently-added order: server DateCreated descending, id tiebreak for a
// stable total order. An item without a parseable date sorts oldest.
function compareByDateCreatedDesc(a: BaseItemDto, b: BaseItemDto): number {
  const ta = Date.parse(String(a.DateCreated ?? "")) || 0;
  const tb = Date.parse(String(b.DateCreated ?? "")) || 0;
  if (tb !== ta) return tb - ta;
  const ia = String(a.Id ?? "");
  const ib = String(b.Id ?? "");
  return ia < ib ? -1 : ia > ib ? 1 : 0;
}

// ponytail: cross-library pages are a k-way merge of per-library SortName
// streams, so aggregate pagination stays globally ordered and never skips or
// duplicates items. Cost is O(start+limit) upstream rows per library; if that
// ever matters, move the cursor state into a per-request cache. A start at or
// past the known total stops after the first chunks: no walk can reach a row.
// A deep window cannot walk unbounded either: a request whose window needs
// more than MERGE_MAX_WALK_READS chunks refuses before its first refill
// (VELV-243), so one token can never buy more than that many serial reads
// and the refusal costs only the per-library first chunks. A start at or
// past the known total still answers empty the cheap way. Charging per
// chunk was rejected: the grid's endless scroll would pay a growing share
// of the walk again on every page. Actual reads stay under the check: the
// per-library ceils sum to at most ceil((start+limit)/60) + libraries - 1.
async function mergeAcrossLibraries(
  config: IntegrationConfig,
  userToken: string,
  user: ExternalUser,
  libraryIds: string[],
  start: number,
  limit: number,
  search: string,
  sort?: "dateAdded",
): Promise<LibraryPage> {
  // Each per-library stream must arrive in the merge comparator's order, so
  // the dateAdded merge re-fetches with the server's DateCreated ordering —
  // the same stream shape listRecentlyAddedItems relies on.
  const sortOverrides =
    sort === "dateAdded"
      ? {
          sortBy: "DateCreated",
          sortOrder: "Descending",
          extraFields: "DateCreated",
        }
      : {};
  const before = sort === "dateAdded" ? compareByDateCreatedDesc : compareItems;
  interface Cursor {
    libraryId: string;
    items: BaseItemDto[];
    pos: number;
    fetched: number;
    total: number;
    done: boolean;
  }
  const cursors: Cursor[] = [];
  let total = 0;
  await Promise.all(
    libraryIds.map(async (libraryId) => {
      const first = await fetchItems(config, userToken, user.id, {
        parentId: libraryId,
        startIndex: 0,
        limit: MERGE_CHUNK,
        search,
        ...sortOverrides,
      });
      const fetched = first.items.length;
      cursors.push({
        libraryId,
        items: first.items,
        pos: 0,
        fetched,
        total: first.total,
        done: fetched < MERGE_CHUNK || fetched >= first.total,
      });
      total += first.total;
    }),
  );
  if (start >= total) return { items: [], total, start, limit };

  // Past the fast path the walk is real. Refuse a window deeper than the
  // ceiling before the first refill: the walk then costs the caller only
  // the per-library first chunks, never libraries' worth of serial reads.
  const walkReads =
    Math.ceil((start + limit) / MERGE_CHUNK) + libraryIds.length;
  if (walkReads > MERGE_MAX_WALK_READS)
    throw new AppError(
      400,
      "pagination_too_deep",
      "That page is past the merged library walk ceiling. Filter by a library to browse deeper.",
    );

  const refill = async (cursor: Cursor): Promise<void> => {
    const next = await fetchItems(config, userToken, user.id, {
      parentId: cursor.libraryId,
      startIndex: cursor.fetched,
      limit: MERGE_CHUNK,
      search,
      ...sortOverrides,
    });
    cursor.items = next.items;
    cursor.pos = 0;
    cursor.fetched += next.items.length;
    if (next.items.length < MERGE_CHUNK || cursor.fetched >= cursor.total)
      cursor.done = true;
  };

  const picked: BaseItemDto[] = [];
  let skipped = 0;
  while (picked.length < limit) {
    let best: { cursor: Cursor; dto: BaseItemDto } | null = null;
    for (const cursor of cursors) {
      if (cursor.pos >= cursor.items.length && !cursor.done)
        await refill(cursor);
      const head = cursor.items[cursor.pos];
      if (!head) continue;
      if (!best || before(head, best.dto) < 0) best = { cursor, dto: head };
    }
    if (!best) break;
    best.cursor.pos += 1;
    if (skipped < start) {
      skipped += 1;
      continue;
    }
    picked.push(best.dto);
  }

  return {
    items: await withSceneIdentity(
      config,
      picked,
      picked.map((dto) => mapLibraryItem(dto, user, config, undefined)),
    ),
    total,
    start,
    limit,
  };
}

/** Full enumeration for merged-library pages: a merged pair can straddle any
 * page boundary, so the caller needs the grouped list before it can slice a
 * window. Reads each granted library in fixed MERGE_CHUNK rows through the
 * scoped fetchItems path — never the client's page size — sorts the rows
 * with the merge comparator, and enriches once, so a page costs at most
 * MERGE_MAX_WALK_READS serial Jellyfin reads whatever the client asks for
 * (VELV-243). Past the read cap the walk stops and `truncated` says so: the
 * page answers from the rows read and never claims the unread tail. */
export async function enumerateLibraryItems(
  config: IntegrationConfig,
  userToken: string,
  account: Account,
  query: {
    search: string;
    libraryId?: string;
    sort?: "dateAdded";
  },
): Promise<{ items: LibraryItem[]; truncated: boolean }> {
  requireJellyfinConfig(config);
  const search =
    typeof query.search === "string" ? query.search.trim().slice(0, 200) : "";

  // An empty grant set is a configured fact, not a reason to widen scope:
  // it yields an empty page without touching Jellyfin at all.
  const libraryIds = effectiveLibraries(config, account);
  if (libraryIds.length === 0) return { items: [], truncated: false };

  // A request for a library outside the grant intersection is refused before
  // any upstream traffic, and an empty grant set never widens to all
  // libraries.
  let scopedLibraryId: string | undefined;
  if (query.libraryId !== undefined) {
    scopedLibraryId = normalizeItemId(query.libraryId);
    if (!libraryIds.includes(scopedLibraryId)) {
      throw new AppError(
        403,
        "library_denied",
        "That library is not available to this account.",
      );
    }
  }
  const targets =
    scopedLibraryId !== undefined ? [scopedLibraryId] : libraryIds;

  // Each per-library stream must arrive in the merge comparator's order, so
  // the dateAdded walk re-fetches with the server's DateCreated ordering —
  // the same stream shape listRecentlyAddedItems relies on.
  const sortOverrides =
    query.sort === "dateAdded"
      ? {
          sortBy: "DateCreated",
          sortOrder: "Descending",
          extraFields: "DateCreated",
        }
      : {};
  const before =
    query.sort === "dateAdded" ? compareByDateCreatedDesc : compareItems;

  // Warm the Whisparr movie list while Jellyfin answers: the enrichment
  // below shares this in-flight fetch instead of paying a second one.
  prefetchWhisparrMovieList(config);
  const user = await getCurrentUser(config, userToken);

  const dtos: BaseItemDto[] = [];
  let reads = 0;
  let truncated = false;
  for (const libraryId of targets) {
    let cursor = 0;
    let total = Number.POSITIVE_INFINITY;
    while (cursor < total) {
      if (reads >= MERGE_MAX_WALK_READS) {
        truncated = true;
        break;
      }
      reads += 1;
      const page = await fetchItems(config, userToken, user.id, {
        parentId: libraryId,
        startIndex: cursor,
        limit: MERGE_CHUNK,
        search,
        ...sortOverrides,
      });
      dtos.push(...page.items);
      if (page.items.length < MERGE_CHUNK) break;
      cursor += MERGE_CHUNK;
      total = page.total;
    }
    if (truncated) break;
  }
  // Per-library server order is not global order; the comparator the
  // grouped page is served in applies over the whole walk.
  dtos.sort(before);
  const items = await withSceneIdentity(
    config,
    dtos,
    dtos.map((dto) => mapLibraryItem(dto, user, config, undefined)),
  );
  return { items, truncated };
}

export async function listLibraryItems(
  config: IntegrationConfig,
  userToken: string,
  account: Account,
  query: {
    start: number;
    limit: number;
    search: string;
    libraryId?: string;
    sort?: "dateAdded";
  },
): Promise<LibraryPage> {
  requireJellyfinConfig(config);
  const start = Number(query.start);
  const limit = Number(query.limit);
  if (
    !Number.isInteger(start) ||
    start < 0 ||
    start > 100_000 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 60
  ) {
    throw new AppError(400, "invalid_query", "Invalid pagination parameters.");
  }
  const search =
    typeof query.search === "string" ? query.search.trim().slice(0, 200) : "";

  // An empty grant set is a configured fact, not a reason to widen scope:
  // it yields an empty page without touching Jellyfin at all.
  const libraryIds = effectiveLibraries(config, account);
  if (libraryIds.length === 0) return { items: [], total: 0, start, limit };

  // A request for a library outside the grant intersection is refused before
  // any upstream traffic, and an empty grant set never widens to all
  // libraries.
  let scopedLibraryId: string | undefined;
  if (query.libraryId !== undefined) {
    scopedLibraryId = normalizeItemId(query.libraryId);
    if (!libraryIds.includes(scopedLibraryId)) {
      throw new AppError(
        403,
        "library_denied",
        "That library is not available to this account.",
      );
    }
  }

  // Warm the Whisparr movie list while Jellyfin answers: the enrichment
  // below shares this in-flight fetch instead of paying a second one.
  prefetchWhisparrMovieList(config);
  const user = await getCurrentUser(config, userToken);

  if (scopedLibraryId !== undefined) {
    const page = await fetchItems(config, userToken, user.id, {
      parentId: scopedLibraryId,
      startIndex: start,
      limit,
      search,
      ...(query.sort === "dateAdded"
        ? {
            sortBy: "DateCreated",
            sortOrder: "Descending",
            extraFields: "DateCreated",
          }
        : {}),
    });
    return {
      items: await withSceneIdentity(
        config,
        page.items,
        page.items.map((dto) => mapLibraryItem(dto, user, config, undefined)),
      ),
      total: page.total,
      start,
      limit,
    };
  }

  return mergeAcrossLibraries(
    config,
    userToken,
    user,
    libraryIds,
    start,
    limit,
    search,
    query.sort,
  );
}

// Discover shelf: the account's most recently added library items, ordered by
// the server's own recently-added ordering (DateCreated descending) — never
// reinterpreted as trending or popular, which this server does not provide.
// Runs entirely under the caller's user token so item-level policy applies,
// scoped to the intersection of configured and granted libraries. Bounded:
// limit (1..60, capped per library at limit itself), one small page per
// granted library, no unbounded sweep. Empty grants return empty without any
// upstream call, and upstream failures propagate as errors — never an empty
// shelf.
export async function listRecentlyAddedItems(
  config: IntegrationConfig,
  userToken: string,
  account: Account,
  limit: number,
): Promise<LibraryItem[]> {
  requireJellyfinConfig(config);
  const n = Number(limit);
  if (!Number.isInteger(n) || n < 1 || n > 60) {
    throw new AppError(400, "invalid_query", "Invalid pagination parameters.");
  }
  const libraryIds = effectiveLibraries(config, account);
  if (libraryIds.length === 0) return [];
  // Warm the Whisparr movie list while Jellyfin answers, as in listLibraryItems.
  prefetchWhisparrMovieList(config);
  const user = await getCurrentUser(config, userToken);
  const pages = await Promise.all(
    libraryIds.map((libraryId) =>
      fetchItems(config, userToken, user.id, {
        parentId: libraryId,
        startIndex: 0,
        limit: n,
        search: "",
        sortBy: "DateCreated",
        sortOrder: "Descending",
        extraFields: "DateCreated",
      }),
    ),
  );
  const top = pages
    .flatMap((page) => page.items)
    .sort(compareByDateCreatedDesc)
    .slice(0, n);
  return withSceneIdentity(
    config,
    top,
    top.map((dto) => mapLibraryItem(dto, user, config, undefined)),
  );
}

// Exact membership proof: the item must be visible to the caller's user
// token AND its ancestor chain must contain a granted library folder. This
// is folder proof, never a title/type guess, and the user token enforces the
// caller's own item-level access on every call.
// ponytail: never reintroduce ids+parentId query scoping here — the lab
// Jellyfin 12.0.0 silently ignores parentId whenever ids is present, so only
// the ancestor chain (GET /Items/{id}/Ancestors) proves library membership
// on that build.
async function findGrantedItem(
  config: IntegrationConfig,
  userToken: string,
  user: ExternalUser,
  account: Account,
  itemId: string,
): Promise<BaseItemDto> {
  const { items } = await fetchItems(config, userToken, user.id, {
    ids: itemId,
    startIndex: 0,
    limit: 1,
    search: "",
  });
  const dto = items[0];
  if (!dto) {
    throw new AppError(
      404,
      "item_not_found",
      "That item is not available to this account.",
    );
  }
  // Outages here propagate as upstream errors — never a silent allow and
  // never a fabricated denial.
  const ancestors = await requestJson<BaseItemDto[]>(
    config.jellyfin.url,
    `/Items/${itemId}/Ancestors`,
    userToken,
    { service: "jellyfin" },
  );
  if (!hasGrantedAncestor(config, account, ancestors)) {
    throw new AppError(
      404,
      "item_not_found",
      "That item is not available to this account.",
    );
  }
  return dto;
}

export async function getLibraryItem(
  config: IntegrationConfig,
  userToken: string,
  account: Account,
  id: string,
): Promise<{ item: LibraryItem; paths: string[] }> {
  requireJellyfinConfig(config);
  const itemId = normalizeItemId(id);
  if (effectiveLibraries(config, account).length === 0) {
    // Empty grants deny without any upstream contact.
    throw new AppError(
      404,
      "item_not_found",
      "That item is not available to this account.",
    );
  }
  const user = await getCurrentUser(config, userToken);
  const dto = await findGrantedItem(config, userToken, user, account, itemId);
  // PlaybackInfo is the server's real, user-scoped source verdict; a failure
  // here propagates instead of degrading into a fake "not playable".
  const playback = await requestJson<PlaybackInfoResponse>(
    config.jellyfin.url,
    `/Items/${itemId}/PlaybackInfo?userId=${user.id}&autoOpenLiveStream=false`,
    userToken,
    { service: "jellyfin" },
  );
  // File paths drive Whisparr path-correspondence identity resolution.
  const paths = dtoPaths(dto);
  return {
    item: mapLibraryItem(dto, user, config, playback?.MediaSources),
    paths,
  };
}

export async function getLibraryImage(
  config: IntegrationConfig,
  userToken: string,
  account: Account,
  id: string,
): Promise<{ bytes: Uint8Array; contentType: string }> {
  requireJellyfinConfig(config);
  const itemId = normalizeItemId(id);
  if (effectiveLibraries(config, account).length === 0) {
    throw new AppError(
      404,
      "item_not_found",
      "That item is not available to this account.",
    );
  }
  const user = await getCurrentUser(config, userToken);
  // Reauthorize item and library membership on EVERY image request.
  const dto = await findGrantedItem(config, userToken, user, account, itemId);
  if (!dto?.ImageTags?.Primary) {
    throw new AppError(
      404,
      "image_not_found",
      "No image is available for that item.",
    );
  }
  const res = await requestBytes(
    config.jellyfin.url,
    `/Items/${itemId}/Images/Primary`,
    userToken,
    {
      service: "jellyfin",
      sizeLimit: IMAGE_BYTE_LIMIT,
    },
  );
  const mime = res.contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (IMAGE_MIME_TYPES[mime] !== true) {
    throw new AppError(
      502,
      "image_type",
      "Upstream returned an unsupported image type.",
    );
  }
  return { bytes: res.bytes, contentType: mime };
}

// User avatar proxy: admin rows by id, each account's own via /api/me/avatar.
// Jellyfin 404s a user without an avatar; that surfaces as a sanitized 404.
export async function getUserImage(
  config: IntegrationConfig,
  userId: string,
): Promise<{ bytes: Uint8Array; contentType: string }> {
  requireJellyfinConfig(config);
  const id = normalizeItemId(userId);
  const res = await requestBytes(
    config.jellyfin.url,
    `/Users/${id}/Images/Primary?maxHeight=128`,
    config.jellyfin.apiKey,
    { service: "jellyfin", sizeLimit: IMAGE_BYTE_LIMIT },
  );
  const mime = res.contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (IMAGE_MIME_TYPES[mime] !== true) {
    throw new AppError(
      502,
      "image_type",
      "Upstream returned an unsupported image type.",
    );
  }
  return { bytes: res.bytes, contentType: mime };
}

// --- M2 per-user playback resolution ---

/** Identity hints for resolvePlaybackAccess. A MediaReference
 * ({provider, kind, id}) is valid as-is; the remaining fields are optional
 * enrichment from the acquisition record. */
type PlaybackHints = {
  provider: CatalogProvider;
  kind: MediaKind;
  /** External provider UUID (TPDB movie/scene id, StashDB scene id). */
  id: string;
  /** Whisparr may store a TMDB id for movies. */
  tmdbId?: number;
  title?: string;
  /** The requested record's performer — the field the near-miss judgment
   * was calibrated on; exact matching never reads it. */
  performer?: string;
  year?: number;
  /** Whisparr's stored movie/scene path, before any path mapping. */
  whisparrPath?: string;
  /** Whisparr reports the file imported; a cached sweep miss is re-checked
   * live against a fresh sweep before the caller may report scan lag. */
  imported?: boolean;
};

interface CandidateItem {
  dto: BaseItemDto;
  paths: string[];
  providerValues: string[];
}

// ponytail: the lab Jellyfin 12.0.0 (verified live) supplies empty
// ProviderIds on items and silently ignores anyProviderIdEquals/providerIds
// query filters, so identity matching must enumerate visible items once per
// resolve and compare in-process. The caps bound that sweep; if a server's
// library outgrows them, add a persisted item index keyed by provider id.
// Rich MediaSources made even 192 rows exceed the 2 MiB JSON guard.
// Use the same bounded page size as cross-library browsing.
const SWEEP_PAGE = 60;
const SWEEP_MAX_ITEMS = 12_000;

/** One sweep's candidate pool, plus whether a walk filled its cap: a
 * truncated pool may be incomplete, so a nothing-found verdict computed
 * from it is 'unavailable', never 'missing'. */
type SweepResult = { items: CandidateItem[]; truncated: boolean };

function toCandidate(dto: BaseItemDto): CandidateItem {
  const paths = dtoPaths(dto);
  const providerValues = Object.values(dto.ProviderIds ?? {})
    .map((v) => String(v).trim().toLowerCase())
    .filter((v) => v.length > 0);
  return { dto, paths, providerValues };
}

function providerIdMatches(
  candidate: CandidateItem,
  hints: PlaybackHints,
): boolean {
  if (candidate.providerValues.includes(hints.id.trim().toLowerCase())) {
    return true;
  }
  return (
    hints.tmdbId !== undefined &&
    hints.tmdbId > 0 &&
    candidate.providerValues.includes(String(hints.tmdbId))
  );
}

function pathMatches(
  candidate: CandidateItem,
  prefix: string[],
  hintFold: boolean,
): boolean {
  return candidate.paths.some((p) =>
    samePathPrefix(prefix, pathComponents(p), hintFold || looksWindows(p)),
  );
}

// Title/year agreement is similarity, never identity; it only ever
// contributes an 'ambiguous' verdict for administrator review.
const normTitle = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");

function titleYearSimilar(dto: BaseItemDto, hints: PlaybackHints): boolean {
  if (!hints.title || !dto.Name) return false;
  if (normTitle(dto.Name) !== normTitle(hints.title)) return false;
  if (
    hints.year !== undefined &&
    dto.ProductionYear !== undefined &&
    dto.ProductionYear !== hints.year
  ) {
    return false;
  }
  return true;
}

/** Common words that carry no evidence that two titles name the same work.
 * Shorter junk ("a", "of", "to") is already dropped by the 3-char floor. */
const STOP_WORDS: Record<string, true> = {
  the: true,
  and: true,
  for: true,
  with: true,
  her: true,
  his: true,
  its: true,
};

// The widen step behind titleYearSimilar: exact title equality misses the
// same work named slightly differently ("No Time to Die" vs "Bond: No Time
// to Die", a dropped subtitle). Each near-miss goes to a typed same-work
// judgment — but the verdict contract is untouched: a yes still only
// produces 'ambiguous' for administrator review, never 'available', and a
// missing key, an outage, or a low-probability answer behaves exactly like
// the exact matcher alone.
// ponytail: the ASCII-only word split cannot read non-Latin titles
// (Cyrillic, Han, …), so those yield no words and are never judged;
// Unicode folding or provider-supplied romanized titles would lift that.
const JUDGMENT_CAP = 20;
// Judged through a bounded pool: a total outage now costs the widen step
// ceil(cap / 5) x the judgment's 2 s one-attempt timeout, not
// cap x (SDK retries + backoff). Five in flight stays polite to the
// provider while keeping the worst pass in single-digit seconds.
const JUDGMENT_CONCURRENCY = 5;

export async function candidatesMayMatch(
  candidates: CandidateItem[],
  hints: PlaybackHints,
  ask: (
    a: { title: string; year?: number },
    b: { title: string; year?: number },
  ) => Promise<boolean> = sameWork,
): Promise<boolean> {
  if (candidates.some((c) => titleYearSimilar(c.dto, hints))) return true;
  if (!hints.title) return false;
  // Meaningful words of the requested title: 3+ chars, stop words dropped.
  const wanted = new Set(
    hints.title
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 3 && !Object.hasOwn(STOP_WORDS, w)),
  );
  if (wanted.size === 0) return false;
  // Rank by shared-word overlap and spend the judgment cap on the most
  // similar names, not on whichever titles SortName puts first. Nothing
  // shared is not a naming variant and the judgment never sees it;
  // Array.sort is stable, so equal overlaps keep their pool order.
  const ranked = candidates
    .flatMap((c) => {
      const name = c.dto.Name;
      if (!name) return [];
      const overlap = name
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((w) => wanted.has(w)).length;
      return overlap > 0 ? [{ name, year: c.dto.ProductionYear, overlap }] : [];
    })
    .sort((a, b) => b.overlap - a.overlap)
    .slice(0, JUDGMENT_CAP);
  // Bounded pool: each worker pulls the next ranked candidate until the
  // list runs out or a yes lands. A yes still only ever yields 'ambiguous'
  // upstream; the cap bounds the total number of judgments as before.
  const requested = {
    title: hints.title,
    ...(hints.performer ? { performer: hints.performer } : {}),
    ...(hints.year !== undefined ? { year: hints.year } : {}),
  };
  let yes = false;
  let cursor = 0;
  await Promise.all(
    Array.from(
      { length: Math.min(JUDGMENT_CONCURRENCY, ranked.length) },
      async () => {
        while (!yes) {
          const item = ranked[cursor++];
          if (!item) return;
          if (
            await ask(requested, {
              title: item.name,
              ...(item.year !== undefined ? { year: item.year } : {}),
            })
          ) {
            yes = true;
          }
        }
      },
    ),
  );
  return yes;
}

async function sweepVisibleItems(
  config: IntegrationConfig,
  userToken: string,
  userId: string,
  episodeLibraryIds: string[],
): Promise<SweepResult> {
  // Movies/videos/musicvideos sweep unscoped: a visible-but-ungranted item
  // must enter the pool so its verdict is 'denied', never 'missing'.
  // Episodes sweep only per granted library: scenes Whisparr filed as
  // Episode items stay matchable, while an ordinary TV library's episodes
  // can no longer crowd movies out of the shared item cap.
  const walks = [
    sweepWalk(config, userToken, userId, {
      includeItemTypes: "Movie,Video,MusicVideo",
    }),
    ...episodeLibraryIds.map((libraryId) =>
      sweepWalk(config, userToken, userId, {
        includeItemTypes: "Episode",
        parentId: libraryId,
      }),
    ),
  ];
  const pools = await Promise.all(walks);
  // The pool feeds exact-match counting (two hits read 'ambiguous'), so a
  // duplicate — an upstream under-honoring includeItemTypes/parentId, as
  // the lab build does for provider-id filters — must never double-enter.
  const seen = new Set<string>();
  return {
    items: pools
      .flatMap((pool) => pool.items)
      .filter((c) => {
        const id = normalizeItemId(c.dto.Id);
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      }),
    truncated: pools.some((pool) => pool.truncated),
  };
}

// One capped SortName walk. Truncation is flagged when the cap is filled:
// a walk that stopped on a short page read everything, one that filled the
// cap may not have.
async function sweepWalk(
  config: IntegrationConfig,
  userToken: string,
  userId: string,
  opts: { includeItemTypes: string; parentId?: string },
): Promise<SweepResult> {
  const out: CandidateItem[] = [];
  let truncated = true;
  for (let start = 0; start < SWEEP_MAX_ITEMS; start += SWEEP_PAGE) {
    const { items } = await fetchItems(config, userToken, userId, {
      parentId: opts.parentId,
      startIndex: start,
      limit: SWEEP_PAGE,
      search: "",
      extraFields: "ProviderIds,Path",
      includeItemTypes: opts.includeItemTypes,
    });
    for (const dto of items) out.push(toCandidate(dto));
    if (items.length < SWEEP_PAGE) {
      truncated = false;
      break;
    }
  }
  return { items: out, truncated };
}

// ponytail: in-memory, 5-minute TTL, 20-user FIFO cap; a persisted
// provider-id index only if one sweep per window still hurts.
const SWEEP_TTL_MS = 5 * 60_000;
const SWEEP_CACHE_MAX = 20;
// An unsafe verdict (see cachedSafeVerdict) re-checks only a sweep that
// started more than this long ago, so a run of unsafe calls by one user
// costs at most one forced sweep per window instead of one per call.
// ponytail: the window is timed from the sweep's start; a sweep slower than
// the floor can still run back to back (one at a time, never concurrent).
const FORCED_SWEEP_FLOOR_MS = 30_000;
// Keyed by server URL + the user id taken from the caller's own /Users/Me
// read + the granted-library list the episode walks sweep, so one Jellyfin
// user's sweep — and one account's grant set — is never served to another.
// Entries hold the in-flight promise: concurrent callers share one sweep.
const sweepCache = new Map<
  string,
  { at: number; items: Promise<SweepResult> }
>();

/** Test seam: the suite reuses one fixture upstream per file; tests reset
 * between phases so a cached sweep never masks a scripted library change. */
export function resetSweepCache(): void {
  sweepCache.clear();
}

function sweepCacheInsert(
  key: string,
  at: number,
  items: Promise<SweepResult>,
): void {
  // On insert: drop expired entries, then FIFO-evict the oldest at the cap.
  const cutoff = at - SWEEP_TTL_MS;
  for (const [k, v] of sweepCache) {
    if (v.at < cutoff) sweepCache.delete(k);
  }
  if (sweepCache.size >= SWEEP_CACHE_MAX) {
    const oldest = sweepCache.keys().next().value;
    if (oldest !== undefined) sweepCache.delete(oldest);
  }
  sweepCache.delete(key);
  sweepCache.set(key, { at, items });
}

/** The caller's visible-item scan, cached per user. Entries older than
 * notBefore are ignored and replaced by a fresh sweep; the promise is
 * stored before awaiting so concurrent callers share one sweep. */
async function cachedSweep(
  config: IntegrationConfig,
  userToken: string,
  userId: string,
  episodeLibraryIds: string[],
  notBefore: number,
): Promise<{ at: number; items: Promise<SweepResult> }> {
  const key =
    `${config.jellyfin.url}\u0000${userId}` +
    `\u0000${episodeLibraryIds.join("\u0001")}`;
  const hit = sweepCache.get(key);
  if (hit !== undefined && hit.at >= notBefore) return hit;
  const at = Date.now();
  const items = sweepVisibleItems(config, userToken, userId, episodeLibraryIds);
  sweepCacheInsert(key, at, items);
  // A rejected sweep removes only its own entry — a concurrent replacement
  // stays — and is never served to a later lookup. The handler also keeps
  // the rejection handled for callers that never await this promise.
  void items.catch(() => {
    const current = sweepCache.get(key);
    if (current !== undefined && current.items === items) {
      sweepCache.delete(key);
    }
  });
  return { at, items };
}

// Verdict for one exactly matched candidate. Every call re-runs under the
// user token, so item-level policy applies each time. A visible-but-ungranted
// item is 'denied', never 'missing'; a placeholder or empty file is
// 'denied', never 'available'. Account-level policy is checked before any
// item probing: a disabled account, or a user whose Jellyfin policy denies
// remote access (or whose policy is missing — the mapping is conservative),
// can never obtain a playable verdict or a watch link through Velvarr's
// LAN-side connection.
async function verdictForItem(
  config: IntegrationConfig,
  userToken: string,
  user: ExternalUser,
  account: Account,
  candidate: CandidateItem,
): Promise<PlaybackAccess> {
  const itemId = normalizeItemId(candidate.dto.Id);
  if (user.isDisabled) {
    return {
      outcome: "denied",
      reason: "This Jellyfin account is disabled.",
    };
  }
  if (!user.enableMediaPlayback) {
    return {
      outcome: "denied",
      reason: "Playback is disabled for this Jellyfin user.",
    };
  }
  if (!user.enableRemoteAccess) {
    return {
      outcome: "denied",
      reason: "Remote access is disabled for this Jellyfin user.",
    };
  }
  // Grant proof by ancestry — the only exact folder-membership proof on the
  // lab Jellyfin 12.0.0 (parentId is ignored alongside ids there); shares
  // hasGrantedAncestor with findGrantedItem.
  let ancestors: BaseItemDto[];
  try {
    ancestors = await requestJson<BaseItemDto[]>(
      config.jellyfin.url,
      `/Items/${itemId}/Ancestors`,
      userToken,
      { service: "jellyfin" },
    );
  } catch (err) {
    if (err instanceof AppError && err.upstreamStatus === 404) {
      // Invisible to this user at the item level: denied, never missing.
      return {
        outcome: "denied",
        reason: "The matched item is outside this account's granted libraries.",
      };
    }
    throw err; // the outer catch maps non-auth failures to 'unavailable'
  }
  if (!hasGrantedAncestor(config, account, ancestors)) {
    return {
      outcome: "denied",
      reason: "The matched item is outside this account's granted libraries.",
    };
  }
  const playback = await requestJson<PlaybackInfoResponse>(
    config.jellyfin.url,
    `/Items/${itemId}/PlaybackInfo?userId=${user.id}&autoOpenLiveStream=false`,
    userToken,
    { service: "jellyfin" },
  );
  if (candidate.dto.LocationType === "Virtual") {
    return {
      outcome: "denied",
      reason: "The matched item is a placeholder without media.",
    };
  }
  const sources = playback?.MediaSources ?? candidate.dto.MediaSources ?? [];
  // Judged across ALL sources, never the first one: any single source that
  // is genuinely playable carries the item. A source counts only with an
  // explicit delivery flag AND a real, non-empty file (verified live: real
  // sources always report a positive Size); zero-length, placeholder
  // (size-less), and undeliverable sources never make an item available.
  const playable = sources.some(
    (s) =>
      (s.SupportsDirectPlay === true ||
        s.SupportsDirectStream === true ||
        s.SupportsTranscoding === true) &&
      typeof s.Size === "number" &&
      s.Size > 0,
  );
  if (!playable) {
    return {
      outcome: "denied",
      reason: "No playable media source (file missing or empty).",
    };
  }
  // mapLibraryItem embeds watchUrlFor: the credential-free link is present
  // only when playback is actually permitted, and absent otherwise.
  const item = mapLibraryItem(
    candidate.dto,
    user,
    config,
    playback?.MediaSources,
  );
  if (!item.canPlay) {
    return {
      outcome: "denied",
      reason: "Playback is not permitted for this item.",
    };
  }
  return {
    outcome: "available",
    item,
    ...(item.watchUrl ? { watchUrl: item.watchUrl } : {}),
  };
}

// Per-user availability verdict for one external identity. Runs entirely
// under the caller's Jellyfin user token, reads existing state only, and
// never mutates the server. Only the visible-item scan is cached (per user,
// SWEEP_TTL_MS, when the caller opts in through cachedSweep); everything
// else stays live on every call: getCurrentUser re-reads the caller's
// policy, and verdictForItem re-proves every 'available' with fresh
// Ancestors + PlaybackInfo calls. A persisted Whisparr path is only ever a
// matching hint: a renamed file, a vanished media source, or a changed
// edition set re-runs the match and can never resurrect a stale
// 'available'. A verdict computed from a cached sweep (entry.at < started)
// is returned only when it is 'available' or a plain 'missing', or when its
// sweep started within FORCED_SWEEP_FLOOR_MS; any other outcome — denied,
// ambiguous, unavailable, or a missing whose imported hint would read as
// scan lag — re-runs ONCE against a sweep from that window and returns that
// verdict. So a title removed from the library reads as denied/ambiguous
// from a stale index for at most the floor, and an imported title's miss is
// re-checked live within the floor of Jellyfin matching it. The other
// staleness is a title added to Jellyfin outside Velvarr reading
// 'missing' for up to SWEEP_TTL_MS. Matching precedence, strictest first:
// 1. exact ProviderIds match, compared in-process (no server-side filter
//    exists on Jellyfin 12.0.0 — verified live);
// 2. exact Whisparr-to-Jellyfin path correspondence through the configured
//    pathMappings, full components only;
// 3. title/year similarity alone is 'ambiguous', never a guess — exact
//    normalized-title equality, widened (only when an AI judgment backend is configured)
//    by a typed same-work judgment over near-miss titles, still only ever
//    producing 'ambiguous' for administrator review — and a
//    parent/child (ancestor) relationship proves grants, never availability.
// Auth failures (401, dead user token) propagate; every other upstream
// failure is 'unavailable', so an outage is never reported as 'missing'.
// A sweep walk that filled its item cap truncates the pool the same way:
// a nothing-found verdict from a truncated pool is 'unavailable' with the
// cap named, never a plain 'missing', and it stands without the forced
// fresh retry (the cap is static — a fresh sweep truncates identically).
// The verdict stays Jellyfin-truthful;
// the caller composes 'awaiting_scan' from 'missing' plus the acquisition
// record's own imported state.
export async function resolvePlaybackAccess(
  config: IntegrationConfig,
  userToken: string,
  account: Account,
  hints: PlaybackHints,
  opts?: { cachedSweep?: boolean },
): Promise<PlaybackAccess> {
  requireJellyfinConfig(config);
  if (!hints || typeof hints.id !== "string" || hints.id.trim() === "") {
    throw new AppError(400, "invalid_reference", "A provider id is required.");
  }
  if (effectiveLibraries(config, account).length === 0) {
    return {
      outcome: "denied",
      reason: "No libraries are granted to this account.",
    };
  }
  try {
    const started = Date.now();
    // Sweeps from this point on are fresh enough for an unsafe verdict.
    const floor = started - FORCED_SWEEP_FLOOR_MS;
    const user = await getCurrentUser(config, userToken);
    const first = await resolveFromSweep(
      config,
      userToken,
      user,
      account,
      hints,
      // Fresh sweep by default; cache-eligible callers accept entries from
      // the last SWEEP_TTL_MS.
      opts?.cachedSweep === true ? started - SWEEP_TTL_MS : started,
    );
    if (
      first.sweepAt !== null &&
      first.sweepAt < floor &&
      // Only a truncated pool's nothing-found verdict skips the forced
      // fresh retry: the cap is static — a fresh sweep truncates
      // identically — so the retry only doubles the walk cost. (This is
      // the one resolveFromSweep result with truncated=true and outcome
      // 'unavailable'; a failed item read maps to 'unavailable' with
      // truncated=false, so it keeps the retry.) Found-item verdicts a
      // cachedSafeVerdict rejects — a 'denied' whose pooled item has since
      // vanished from the index, an 'ambiguous' — take the fresh retry,
      // so a stale pooled id never stands as a denial.
      !(first.truncated && first.access.outcome === "unavailable") &&
      !cachedSafeVerdict(first.access, hints)
    ) {
      // Forced fresh: notBefore = floor rejects the entry this verdict came
      // from but accepts one a concurrent resolve inserted meanwhile, so
      // concurrent forced-fresh callers still share one new sweep.
      const fresh = await resolveFromSweep(
        config,
        userToken,
        user,
        account,
        hints,
        floor,
      );
      return fresh.access;
    }
    return first.access;
  } catch (err) {
    if (err instanceof AppError && err.upstreamStatus === 401) throw err;
    if (err instanceof AppError) {
      return { outcome: "unavailable", reason: err.message };
    }
    throw err;
  }
}

/** Verdicts that may stand when computed from a cached sweep: 'available'
 * was just re-proven live by verdictForItem, and a plain 'missing' is only
 * the documented sweep-TTL staleness. Everything else — denied, ambiguous,
 * unavailable, or a missing that would mask scan lag for an imported
 * hint — must re-run against a fresh sweep. */
function cachedSafeVerdict(
  verdict: PlaybackAccess,
  hints: PlaybackHints,
): boolean {
  if (verdict.outcome === "available") return true;
  return verdict.outcome === "missing" && hints.imported !== true;
}

/** One match attempt: the strictest-first precedence over one set of
 * candidates, with the per-attempt failure mapping (401 propagates, every
 * other upstream AppError is 'unavailable'). sweepAt is the cache stamp of
 * the sweep the verdict was computed from — kept when a later item read
 * fails, so a removed item's 404 on a cached sweep still earns the fresh
 * retry — or null when the sweep itself could not be read. */
async function resolveFromSweep(
  config: IntegrationConfig,
  userToken: string,
  user: ExternalUser,
  account: Account,
  hints: PlaybackHints,
  notBefore: number,
): Promise<{
  access: PlaybackAccess;
  sweepAt: number | null;
  truncated: boolean;
}> {
  let sweepAt: number | null = null;
  try {
    const { at, items } = await cachedSweep(
      config,
      userToken,
      user.id,
      effectiveLibraries(config, account),
      notBefore,
    );
    sweepAt = at;
    const pool = await items;
    const candidates = pool.items;
    const mapped = hints.whisparrPath
      ? mappedPrefix(hints.whisparrPath, config.whisparr?.pathMappings)
      : undefined;
    const exact = candidates.filter(
      (c) =>
        providerIdMatches(c, hints) ||
        (mapped !== undefined && pathMatches(c, mapped.comps, mapped.fold)),
    );
    if (exact.length > 1) {
      return {
        access: {
          outcome: "ambiguous",
          reason: "Multiple Jellyfin items match this identity.",
        },
        sweepAt: at,
        truncated: pool.truncated,
      };
    }
    if (exact.length === 1) {
      return {
        access: await verdictForItem(
          config,
          userToken,
          user,
          account,
          exact[0]!,
        ),
        sweepAt: at,
        truncated: pool.truncated,
      };
    }
    if (
      await candidatesMayMatch(candidates, hints, (a, b) =>
        sameWork(a, b, config.providers),
      )
    ) {
      return {
        access: {
          outcome: "ambiguous",
          reason: "Title/year similarity only; administrator review required.",
        },
        sweepAt: at,
        truncated: pool.truncated,
      };
    }
    if (pool.truncated) {
      // Honesty: a truncated pool's nothing-found is a known-incomplete
      // scan, not a statement about the library — degrade with the cap
      // named instead of a plain 'missing'.
      return {
        access: {
          outcome: "unavailable",
          reason: `The Jellyfin visible-item scan hit its ${SWEEP_MAX_ITEMS.toLocaleString("en-US")}-item cap; this verdict may be incomplete.`,
        },
        sweepAt: at,
        truncated: true,
      };
    }
    return { access: { outcome: "missing" }, sweepAt: at, truncated: false };
  } catch (err) {
    if (err instanceof AppError && err.upstreamStatus === 401) throw err;
    if (err instanceof AppError) {
      return {
        access: { outcome: "unavailable", reason: err.message },
        sweepAt,
        truncated: false,
      };
    }
    throw err;
  }
}
