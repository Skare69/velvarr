import {
  queryInt,
  parseCatalogProvider,
  parseCatalogKind,
  parseCatalogReference,
  isMediaReference,
  parseMediaReference,
  readJson,
  fieldText,
  mediaField,
  type CatalogSearchParams,
} from "../parse.ts";
import type {
  CatalogKind,
  CatalogProvider,
  MediaReference,
  CatalogDetailResponse,
} from "../../../../lib/contracts.ts";
import {
  ARTWORK_VARIANT,
  CATALOG_YEAR_MAX,
  CATALOG_YEAR_MIN,
} from "../../../../lib/contracts.ts";
import {
  getAcquisitionByReference,
  acquisitionView,
  getContentPreferences,
  getPerformerLink,
  intentKey,
  listAcquisitionStates,
  listActiveIntentKeys,
  listFollows,
  getActiveRequest,
  upsertCatalogRecord,
  listMovieMergesFor,
  recordTpdbMergeSubmission,
  getTpdbMergeSubmission,
  reserveTpdbMergeSubmission,
  releaseTpdbMergeSubmission,
  stampTpdbMergeSubmissionScene,
} from "../../../../server/storage.ts";
import {
  canMergeDuplicates,
  mergeMovies,
  resolveMovieReference,
  unmergeMovie,
} from "../../../../server/movie-merge.ts";
import {
  chargeRateBudget,
  type AuthContext,
  type RouteDef,
  json,
  requireLiveAdmin,
} from "../admission.ts";
import { AppError } from "../../../../server/http.ts";
import { imageResponse } from "./library.ts";
import {
  fetchProviderArtwork,
  getCatalogDetail,
  isArtworkWidth,
  isProviderImageUrl,
  linkedPerformerCounterpart,
  searchCatalog,
  type ArtworkWidth,
  type CatalogSearchQuery,
  type CatalogSortDirection,
  type CatalogSortKey,
  type ReleaseDateOperation,
} from "../../../../server/providers.ts";
import { crossProviderLink } from "../../../../server/identity-links.ts";
import { SORT_KEYS, sortSpec } from "../../../../lib/sorts.ts";
import {
  browseTitles,
  parseBrowseQuery,
  searchBrowseTags,
  searchVisibleCatalog,
  type BrowseQuery,
  type MediaStateLookup,
} from "../../../../server/browse.ts";
import {
  performerTags,
  relatedPerformers,
  relatedTitles,
} from "../../../../server/related.ts";

import { duplicateMovies } from "../../../../server/duplicates.ts";
import { isUuid } from "../../../../server/provider-rows.ts";
import {
  isTpdbMergeNoWrite,
  submitTpdbMovieMerge,
  tpdbMergeSceneSent,
} from "../../../../server/tpdb-merge.ts";
import type { TpdbMergeResponse } from "../../../../lib/contracts.ts";
import { performerMatchSuggestions } from "../../../../server/performer-suggestions.ts";

function tpdbMovieId(provider: string, kind: string, id: string): string {
  const reference = parseCatalogReference(provider, kind, id);
  if (reference.provider !== "tpdb" || reference.kind !== "movie") {
    throw new AppError(
      400,
      "invalid_reference",
      "Duplicate checks support TPDB movies only.",
    );
  }
  return reference.id;
}

export async function duplicatesRoute(
  ctx: AuthContext,
  provider: string,
  kind: string,
  id: string,
): Promise<Response> {
  return json(
    await duplicateMovies(
      tpdbMovieId(provider, kind, id),
      getContentPreferences(ctx.account.id).hiddenTags,
    ),
  );
}

/** Probable records of this performer on the other provider. A performer
 * that already has a counterpart (provider link, shared profile link, or the
 * account's own merge) gets an empty answer and no search. */
async function performerMatchesRoute(
  ctx: AuthContext,
  provider: string,
  kind: string,
  id: string,
): Promise<Response> {
  const reference = parseCatalogReference(provider, kind, id);
  if (reference.kind !== "performer") {
    throw new AppError(
      400,
      "invalid_reference",
      "Match suggestions support performers only.",
    );
  }
  const detail = await getCatalogDetail(reference);
  if (!detail) {
    throw new AppError(
      404,
      "catalog_not_found",
      "This item is not in the provider catalog.",
    );
  }
  if (
    getPerformerLink(ctx.account.id, reference) !== null ||
    (await linkedPerformerCounterpart(detail)).linked !== undefined
  ) {
    return json({ suggestions: [], searched: [], incomplete: [], errors: [] });
  }
  return json(await performerMatchSuggestions(detail));
}

/** Admin-only: TPDB records the merge under the stored key's account. The
 * viewed record (source) merges into `target`. A confirmed submission and an
 * unknown result both store a row (the row's state says which), so a reload
 * shows the lock instead of a fresh form and the duplicate check never
 * claims a merge TPDB did not confirm. The row is reserved — its canonical
 * pair key is UNIQUE — before any upstream call, so concurrent submits of
 * one pair cannot both POST; a known no-write answer releases it, and a
 * fault in the local outcome write keeps it. */
async function mergeRoute(
  ctx: AuthContext,
  request: Request,
  provider: string,
  kind: string,
  id: string,
): Promise<Response> {
  const source = tpdbMovieId(provider, kind, id);
  if (!isUuid(source)) {
    throw new AppError(
      400,
      "invalid_reference",
      "Provider catalog ids must be UUIDs.",
    );
  }
  const body = await readJson(request);
  // Admission's account is a pre-body snapshot, so the live session
  // re-derives twice: here after the body read (the readAdminJson rule),
  // and inside submitTpdbMovieMerge just before the irreversible form
  // POST, because two upstream reads run in between. A logout, demotion
  // or disable in either window gets 403 before any TPDB call.
  requireLiveAdmin(ctx);
  const target = body.target;
  if (!isUuid(target))
    throw new AppError(400, "invalid_field", "Invalid target.");
  const notes = fieldText(body, "notes", 2000);
  if (notes.trim() === "")
    throw new AppError(400, "invalid_field", "Invalid notes.");
  if (target.toLowerCase() === source.toLowerCase()) {
    throw new AppError(
      400,
      "invalid_reference",
      "A record cannot merge into itself.",
    );
  }
  // One submission per pair, in either direction, whatever its state: a
  // repeat or reverse posts a second form with TPDB's moderators, and an
  // unknown result may already hold TPDB's merge.
  const existing = getTpdbMergeSubmission(source, target);
  if (existing !== null) throw mergeLockError(existing);
  // The reservation is the real lock: the row's canonical pair key is
  // UNIQUE, so of two concurrent submits — same or reversed roles —
  // exactly one reaches TPDB's form, and the loser reads the held row
  // instead of racing the check-to-act window.
  if (!reserveTpdbMergeSubmission(source, target, ctx.account.id))
    throw mergeLockError(getTpdbMergeSubmission(source, target));
  // The release below wraps ONLY the upstream submit: its failures carry
  // TPDB's word. A fault in the local outcome write after a confirmed
  // submit keeps the reservation — releasing it would invite a second
  // form POST for a merge TPDB already holds.
  let result: TpdbMergeResponse & { sceneId: number };
  try {
    result = await submitTpdbMovieMerge(source, target, notes, () =>
      requireLiveAdmin(ctx),
    );
  } catch (error) {
    if (isTpdbMergeNoWrite(error)) {
      releaseTpdbMergeSubmission(source, target);
    } else {
      // The form POST left, so the resolved id is what TPDB received:
      // stamp the lock row even though TPDB's word never arrived, so the
      // operator can audit what was sent (VELV-410 send-back).
      const scene = tpdbMergeSceneSent(error);
      if (scene !== null) {
        stampTpdbMergeSubmissionScene(source, target, scene);
      }
    }
    throw error;
  }
  // Stamp the audit id before the outcome write: a fault in that write
  // keeps the reservation as the pair's unknown lock — the submitter
  // retries into the 409, never into a second form POST — and the row
  // still says which id TPDB received.
  stampTpdbMergeSubmissionScene(source, target, result.sceneId);
  recordTpdbMergeSubmission(
    source,
    target,
    ctx.account.id,
    result.message,
    "confirmed",
    result.sceneId,
  );
  return json({ message: result.message });
}

/** The pair already holds a submission row, or another submit just won the
 *  reservation: 409, worded by the held row's state. */
function mergeLockError(
  existing: {
    state: "confirmed" | "unknown";
  } | null,
): AppError {
  return new AppError(
    409,
    "merge_already_submitted",
    existing?.state === "unknown"
      ? "An earlier submit for this pair left TPDB's answer unknown, so this pair stays locked. Check both records on TPDB."
      : "A TPDB merge for this pair is already submitted.",
  );
}

// The grant check sits before any parsing or upstream work: a session
// without the per-account grant (or an admin role) learns nothing about the
// route's inputs. Same grant shape as the natural-language search one.
function mergeGate(ctx: AuthContext): void {
  if (!canMergeDuplicates(ctx.account)) {
    throw new AppError(
      403,
      "forbidden",
      "Duplicate merge is not turned on for this account.",
    );
  }
}

function requireTpdbMovie(provider: string, kind: string): void {
  if (provider !== "tpdb" || kind !== "movie") {
    throw new AppError(
      400,
      "invalid_reference",
      "Duplicate merge supports TPDB movies only.",
    );
  }
}

// POST /api/catalog/tpdb/movie/:id/velvarr-merge — :id is the merged-away
// record and body.primary the survivor. TPDB must return both details before
// the link is stored; the link is Velvarr-wide, so both routes sit behind
// the grant. Distinct from the admin's TPDB submission above: this records
// Velvarr's own merge link and touches no TPDB data.
export async function velvarrMergeRoute(
  ctx: AuthContext,
  request: Request,
  provider: string,
  kind: string,
  id: string,
): Promise<Response> {
  mergeGate(ctx);
  const reference = parseCatalogReference(provider, kind, id);
  requireTpdbMovie(reference.provider, reference.kind);
  const primary = mediaField(await readJson(request), "primary");
  requireTpdbMovie(primary.provider, primary.kind);
  // Raw token, not the re-read session: logout during the delayed reads must
  // abort the merge, so mergeMovies re-checks the live session itself.
  return json(
    await mergeMovies(
      reference.id,
      primary.id,
      ctx.account.id,
      ctx.rawSessionToken,
    ),
    201,
  );
}

// DELETE /api/catalog/tpdb/movie/:id/velvarr-merge — removes the link whose
// merged_id is :id; an unknown link is a 404, never a silent success.
export async function velvarrUnmergeRoute(
  ctx: AuthContext,
  provider: string,
  kind: string,
  id: string,
): Promise<Response> {
  mergeGate(ctx);
  const reference = parseCatalogReference(provider, kind, id);
  requireTpdbMovie(reference.provider, reference.kind);
  await unmergeMovie(reference.id);
  return json({ removed: true });
}
function isTpdbDateOperation(v: string): v is ReleaseDateOperation {
  return ["<", "<=", "=", ">", ">="].includes(v);
}

// Runtime check, never a cast: the vocabulary is the shared SORT_KEYS from
// lib/sorts.ts, so an unknown sort is the route's explicit 400.
export function isCatalogSortKey(v: string): v is CatalogSortKey {
  return (SORT_KEYS as readonly string[]).includes(v);
}

// Tag lists arrive repeatable (?tags=a&tags=b) or comma-separated
// (?tags=a,b). Ids stay provider-native; only shape is validated here —
// uuid-ness and provider acceptance stay the provider's explicit errors.
export function tagList(
  params: URLSearchParams,
  key: string,
): string[] | undefined {
  const ids = params
    .getAll(key)
    .flatMap((value) => value.split(","))
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
  if (ids.length === 0) return undefined;
  if (ids.some((id) => id.length > 64)) {
    throw new AppError(400, "invalid_query", `Invalid ${key} filter id.`);
  }
  if (ids.length > 25) {
    throw new AppError(400, "invalid_query", `Too many ${key} ids.`);
  }
  return [...new Set(ids)];
}

// Supported orders come from the shared SORT_CAPABILITIES table in
// lib/sorts.ts, so an unsupported order is rejected here with the route's
// invalid_query error before any upstream call.
export function supportedSort(
  provider: CatalogProvider,
  kind: CatalogKind,
  sort: CatalogSortKey | undefined,
  direction: CatalogSortDirection | undefined,
): { sort?: CatalogSortKey; direction?: CatalogSortDirection } {
  if (sort === undefined) {
    if (direction !== undefined) {
      throw new AppError(
        400,
        "invalid_query",
        "direction requires an explicit sort.",
      );
    }
    return {};
  }
  if (sortSpec(provider, kind, sort) === undefined) {
    throw new AppError(
      400,
      "invalid_query",
      `No ${sort} order for ${provider} ${kind} search.`,
    );
  }
  return direction !== undefined ? { sort, direction } : { sort };
}

export function catalogSearchParams(
  url: URL,
  params: URLSearchParams,
): CatalogSearchParams {
  const q = params.get("q");
  if (q !== null && (q.length === 0 || q.length > 200))
    throw new AppError(400, "invalid_query", "Invalid q.");
  const yearRaw = params.get("year");
  if (
    yearRaw !== null &&
    (!/^\d{4}$/.test(yearRaw) ||
      Number(yearRaw) < CATALOG_YEAR_MIN ||
      Number(yearRaw) > CATALOG_YEAR_MAX)
  ) {
    throw new AppError(400, "invalid_query", "Invalid year.");
  }
  const dateRaw = params.get("date");
  if (dateRaw !== null && !/^\d{4}-\d{2}-\d{2}$/.test(dateRaw))
    throw new AppError(400, "invalid_query", "Invalid date.");
  const dateOperationRaw = params.get("date_operation");
  if (dateOperationRaw !== null && !isTpdbDateOperation(dateOperationRaw))
    throw new AppError(400, "invalid_query", "Invalid date_operation.");
  // Upstream `date` alone is an exact-match filter: the pair is meaningful
  // only together, so a lone half is an explicit 400, never a dropped bound.
  if ((dateRaw === null) !== (dateOperationRaw === null))
    throw new AppError(
      400,
      "invalid_query",
      "date and date_operation must be provided together.",
    );
  const performer = params.get("performer");
  if (performer !== null && (performer === "" || performer.length > 128))
    throw new AppError(400, "invalid_query", "Invalid performer.");
  const studio = params.get("studio");
  if (studio !== null && (studio === "" || studio.length > 64))
    throw new AppError(400, "invalid_query", "Invalid studio filter.");
  const sortRaw = params.get("sort");
  let sort: CatalogSortKey | undefined;
  if (sortRaw !== null) {
    if (!isCatalogSortKey(sortRaw)) {
      throw new AppError(400, "invalid_query", "Unknown sort.");
    }
    sort = sortRaw;
  }
  const directionRaw = params.get("direction");
  let direction: CatalogSortDirection | undefined;
  if (directionRaw !== null) {
    if (directionRaw !== "asc" && directionRaw !== "desc") {
      throw new AppError(
        400,
        "invalid_query",
        "direction must be asc or desc.",
      );
    }
    direction = directionRaw;
  }
  const studioModeRaw = params.get("studioMode");
  let studioMode: "exact" | "withChildren" | undefined;
  if (studioModeRaw !== null) {
    if (studioModeRaw !== "exact" && studioModeRaw !== "withChildren") {
      throw new AppError(
        400,
        "invalid_query",
        "studioMode must be exact or withChildren.",
      );
    }
    studioMode = studioModeRaw;
  }
  return {
    q,
    year: yearRaw !== null ? Number(yearRaw) : undefined,
    performer,
    studio,
    studioMode,
    date: dateRaw,
    dateOperation: dateOperationRaw,
    tags: tagList(params, "tags"),
    tagsAll: tagList(params, "tagsAll"),
    tagsExclude: tagList(params, "tagsExclude"),
    sort,
    direction,
    page: params.has("page") ? queryInt(url, "page", 1, 1, 10000) : 1,
    perPage: params.has("perPage") ? queryInt(url, "perPage", 24, 1, 100) : 24,
  };
}

// Builds the providers CatalogSearchQuery union from the query string. One
// builder per provider so each provider+kind pair constructs exactly its
// own valid union variant.
export function catalogSearchQuery(url: URL): CatalogSearchQuery {
  const params = url.searchParams;
  const provider = parseCatalogProvider(params.get("provider"));
  const kindRaw = params.get("kind");
  if (kindRaw === null)
    throw new AppError(400, "invalid_query", "kind is required.");
  if (provider === "stashdb") {
    // The overload types stashdb kinds as "scene" | "performer" | "studio":
    // StashDB has no movie entity, and parseCatalogKind already rejects
    // movie here with an explicit 400.
    return stashdbSearchQuery(params, parseCatalogKind(provider, kindRaw), url);
  }
  return tpdbSearchQuery(params, parseCatalogKind(provider, kindRaw), url);
}

// StashDB: unpaged performer and studio searches (query only) and scene
// search with optional query/performer/studio/tag filters; year and tagsAll
// are not supported.
export function stashdbSearchQuery(
  params: URLSearchParams,
  kind: "scene" | "performer" | "studio",
  url: URL,
): CatalogSearchQuery {
  const s = catalogSearchParams(url, params);
  if (s.tagsAll !== undefined) {
    throw new AppError(
      400,
      "invalid_query",
      "tagsAll is a TPDB-only filter; StashDB scenes expose tags and tagsExclude.",
    );
  }
  if (s.tags !== undefined && s.tagsExclude !== undefined) {
    throw new AppError(
      400,
      "invalid_query",
      "StashDB exposes one tag criterion per query; combine include and exclude lists client-side.",
    );
  }
  if (s.studioMode !== undefined) {
    if (kind !== "scene") {
      throw new AppError(
        400,
        "invalid_query",
        `studioMode applies only to StashDB scene search, not ${kind}.`,
      );
    }
    if (s.studio === null) {
      throw new AppError(
        400,
        "invalid_query",
        "studioMode requires a studio filter.",
      );
    }
  }
  if (kind !== "scene") {
    if (s.q === null) {
      throw new AppError(400, "invalid_query", `${kind} search requires q.`);
    }
    if (
      s.performer !== null ||
      s.studio !== null ||
      s.tags !== undefined ||
      s.tagsExclude !== undefined ||
      s.date !== null ||
      s.dateOperation !== null
    ) {
      throw new AppError(
        400,
        "invalid_query",
        `StashDB ${kind} search supports only a query term.`,
      );
    }
    if (s.sort !== undefined || s.direction !== undefined) {
      throw new AppError(
        400,
        "invalid_query",
        `StashDB ${kind} search supports no sort.`,
      );
    }
    if (params.has("page") || params.has("perPage")) {
      throw new AppError(
        400,
        "invalid_query",
        `StashDB ${kind} search is not paged.`,
      );
    }
    return { provider: "stashdb", kind, query: s.q };
  }
  if (s.year !== undefined) {
    throw new AppError(
      400,
      "invalid_query",
      "StashDB scene search does not support year.",
    );
  }
  if (s.date !== null || s.dateOperation !== null) {
    throw new AppError(
      400,
      "invalid_query",
      "date/date_operation is a TPDB-only filter; StashDB scenes filter dates through their own criterion with modifiers, which is not emulated here.",
    );
  }
  return {
    provider: "stashdb",
    kind,
    ...(s.q !== null ? { query: s.q } : {}),
    ...(s.performer !== null ? { performer: s.performer } : {}),
    ...(s.studio !== null
      ? { studio: s.studio, studioMode: s.studioMode ?? "exact" }
      : {}),
    ...(s.tags !== undefined ? { tags: s.tags } : {}),
    ...(s.tagsExclude !== undefined ? { tagsExclude: s.tagsExclude } : {}),
    ...supportedSort("stashdb", kind, s.sort, s.direction),
    page: s.page,
    perPage: s.perPage,
  };
}

// TPDB hosts movies, scenes, performers, and studios (sites); performer and
// studio searches require q and take no other filters. studioMode is a
// StashDB-only criterion; TPDB has no parent-studio equivalent to emulate.
export function tpdbSearchQuery(
  params: URLSearchParams,
  kind: CatalogKind,
  url: URL,
): CatalogSearchQuery {
  const s = catalogSearchParams(url, params);
  if (s.studioMode !== undefined) {
    throw new AppError(
      400,
      "invalid_query",
      "studioMode is a StashDB-only filter; TPDB has no parent-studio criterion.",
    );
  }
  if (s.tagsExclude !== undefined) {
    throw new AppError(
      400,
      "invalid_query",
      "tagsExclude is a StashDB-only filter; TPDB exposes tags and tagsAll.",
    );
  }
  if (s.tags !== undefined && s.tagsAll !== undefined) {
    throw new AppError(
      400,
      "invalid_query",
      "Choose either tags (any-of) or tagsAll (all-of); TPDB exposes one tag criterion per query.",
    );
  }
  if (kind === "performer" || kind === "studio") {
    if (s.q === null) {
      throw new AppError(400, "invalid_query", `${kind} search requires q.`);
    }
    if (
      s.performer !== null ||
      s.year !== undefined ||
      s.studio !== null ||
      s.tags !== undefined ||
      s.tagsAll !== undefined ||
      s.date !== null ||
      s.dateOperation !== null
    ) {
      throw new AppError(
        400,
        "invalid_query",
        `TPDB ${kind} search supports only query, page, and perPage.`,
      );
    }
    if (s.sort !== undefined || s.direction !== undefined) {
      throw new AppError(
        400,
        "invalid_query",
        `TPDB ${kind} search supports no sort.`,
      );
    }
    return {
      provider: "tpdb",
      kind,
      query: s.q,
      page: s.page,
      perPage: s.perPage,
    };
  }
  const filters = {
    ...(s.q !== null ? { query: s.q } : {}),
    ...(s.year !== undefined ? { year: s.year } : {}),
    ...(s.date !== null && s.dateOperation !== null
      ? { releaseDate: { cutoff: s.date, operation: s.dateOperation } }
      : {}),
    ...(s.performer !== null ? { performer: s.performer } : {}),
    ...(s.studio !== null ? { studio: s.studio } : {}),
    ...(s.tags !== undefined ? { tags: s.tags } : {}),
    ...(s.tagsAll !== undefined ? { tagsAll: s.tagsAll } : {}),
    ...supportedSort("tpdb", kind, s.sort, s.direction),
  };
  // Each kind gets exactly its own union variant; the wide literal that used
  // to sit here is what broke when CatalogKind gained "studio".
  if (kind === "movie") {
    return {
      provider: "tpdb",
      kind,
      ...filters,
      page: s.page,
      perPage: s.perPage,
    };
  }
  return {
    provider: "tpdb",
    kind,
    ...filters,
    page: s.page,
    perPage: s.perPage,
  };
}

export async function catalogSearch(
  request: Request,
  ctx: AuthContext,
): Promise<Response> {
  const query = catalogSearchQuery(new URL(request.url));
  // Media results honor the caller's hidden tags through the shared browse
  // filter; performer and studio searches stay raw — a hidden tag removes
  // titles from discovery, never the people and studios themselves.
  // Pass-through page: total/totalCountKnown report exactly what the
  // provider attests (a capped TPDB total surfaces as totalCountKnown:
  // false), and an outage propagates as an error, never an empty page.
  return json(
    query.kind === "movie" || query.kind === "scene"
      ? await searchVisibleCatalog(
          query,
          getContentPreferences(ctx.account.id).hiddenTags,
        )
      : await searchCatalog(query),
  );
}

// The one user-visible catalog surface. The caller's hidden tags ride every
// query, and hiddenTagCount lets the UI show the personal filter state
// without a second request. Preference is a filter, not authorization.
export async function browseRoute(
  request: Request,
  ctx: AuthContext,
): Promise<Response> {
  const hiddenTags = getContentPreferences(ctx.account.id).hiddenTags;
  const parsedQuery = parseBrowseQuery(new URL(request.url).searchParams);
  // Only StashDB-side identities can match — TPDB has no multi-performer
  // criterion (ponytail: TPDB-only follows are invisible to this filter; N
  // filmography streams if movies ever need it).
  const starredPerformerIds =
    parsedQuery.performerStarred === true
      ? [
          ...new Set(
            listFollows(ctx.account.id).flatMap((follow) => {
              if (follow.reference.provider === "stashdb")
                return [follow.reference.id];
              if (follow.linked?.provider === "stashdb")
                return [follow.linked.id];
              return [];
            }),
          ),
        ]
      : [];
  const page = await browseTitles(
    parsedQuery,
    hiddenTags,
    starredPerformerIds,
    requestStateLookup(parsedQuery, ctx.account.id),
  );
  return json({ ...page, hiddenTagCount: hiddenTags.length });
}

// The Requested/Received lookup, read once per request and only when a
// filter is set: the card's rule (own active request OR a Velvarr
// acquisition = requested; imported acquisition = received), on the exact
// provider reference. Library titles added outside Velvarr stay unknown.
function requestStateLookup(
  query: BrowseQuery,
  accountId: string,
): MediaStateLookup | undefined {
  if (query.requested === undefined && query.received === undefined) {
    return undefined;
  }
  const active = listActiveIntentKeys(accountId);
  const acquisitions = listAcquisitionStates();
  return (d) => {
    const key = intentKey(
      d.reference.provider,
      d.reference.kind,
      d.reference.id,
    );
    const state = acquisitions.get(key);
    return {
      requested: active.has(key) || state !== undefined,
      received: state === "imported",
    };
  };
}

// Tag facet lookup for the browse filter UI: provider-published tags with
// per-source errors, never invented ones.
export async function browseTagsRoute(request: Request): Promise<Response> {
  const q = (new URL(request.url).searchParams.get("q") ?? "").trim();
  return json(await searchBrowseTags(q));
}

// Related titles for one media reference, loaded separately from the detail
// so it never delays playback/request actions. Same reference validation as
// detail (media only, provider UUID), plus an explicit rank choice; the
// caller's hidden tags and the TypeSafe key ride along.
export async function relatedRoute(
  ctx: AuthContext,
  providerRaw: string,
  kindRaw: string,
  idRaw: string,
  url: URL,
): Promise<Response> {
  const rankRaw = url.searchParams.get("rank");
  if (rankRaw !== null && rankRaw !== "tags" && rankRaw !== "jev") {
    throw new AppError(400, "invalid_query", "rank must be tags or jev.");
  }
  const hiddenTags = getContentPreferences(ctx.account.id).hiddenTags;
  // A performer's rail is co-appearance over her filmography; movie/scene
  // rails are similar-titles. The performer branch must not pass through
  // parseMediaReference, whose requestability refusal reads as a lookup
  // failure on the page.
  if (kindRaw === "performer") {
    return json(
      await relatedPerformers(
        parseCatalogReference(providerRaw, kindRaw, idRaw),
        hiddenTags,
      ),
    );
  }
  // A merged-away address resolves to the primary before the rail loads, so
  // the source identity and its exclusion set match the detail the page
  // renders. resolveMovieReference passes non-movie references through.
  return json(
    await relatedTitles(
      resolveMovieReference(parseMediaReference(providerRaw, kindRaw, idRaw)),
      hiddenTags,
      {
        rank: rankRaw === "jev" ? "jev" : "tags",
        providers: ctx.config.providers,
      },
    ),
  );
}

// Tag overview for one performer: counts across her visible filmography on
// one provider, loaded separately from the detail so it never delays the
// page's first paint. Same reference validation as the related rail.
export async function performerTagsRoute(
  ctx: AuthContext,
  providerRaw: string,
  kindRaw: string,
  idRaw: string,
): Promise<Response> {
  const hiddenTags = getContentPreferences(ctx.account.id).hiddenTags;
  return json(
    await performerTags(
      parseCatalogReference(providerRaw, kindRaw, idRaw),
      hiddenTags,
    ),
  );
}

export async function catalogDetail(
  ctx: AuthContext,
  providerRaw: string,
  kindRaw: string,
  idRaw: string,
): Promise<Response> {
  const reference = parseCatalogReference(providerRaw, kindRaw, idRaw);
  // A merged-away TPDB movie id resolves to its primary's detail at read
  // time; stored rows keep their stored ids, so an undo restores them. One
  // extra indexed lookup on TPDB movie details only — no extra upstream call.
  const detailSource = isMediaReference(reference)
    ? resolveMovieReference(reference)
    : reference;
  const detail = await getCatalogDetail(detailSource);
  if (!detail) {
    throw new AppError(
      404,
      "catalog_not_found",
      "This item is not in the provider catalog.",
    );
  }
  // Both a swapped merged-away hit and a direct primary hit name the ids
  // merged into this record, so the page can offer Unmerge.
  if (reference.provider === "tpdb" && reference.kind === "movie") {
    const mergedFromIds = listMovieMergesFor(detail.reference.id);
    if (mergedFromIds.length > 0) detail.mergedFromIds = mergedFromIds;
  }
  const record = upsertCatalogRecord(detail);
  const media: MediaReference | null = isMediaReference(reference)
    ? reference
    : null;
  // Only the caller's own active intent and the shared (user-anonymous)
  // acquisition state; never another user's request history. Terminal
  // decisions (cancelled, declined) never block a fresh request; history
  // stays on the Requests page.
  const mine = media ? getActiveRequest(ctx.account.id, media) : null;
  const acquisition = media ? getAcquisitionByReference(media) : null;
  // Performers take the async path: an explicit provider URL wins, then a
  // shared third-party profile link (identity URL match) can resolve the
  // counterpart, which may search the other provider. Only a performer none
  // of that pairs falls back to the account's own stored merge — the user's
  // assertion; absent there too, the published shape (including
  // unlinkedReason) stands untouched. Studios/scenes have no identity-link
  // fallback, so they stay on the sync resolver.
  let link =
    reference.kind === "performer"
      ? await linkedPerformerCounterpart(detail)
      : crossProviderLink(detail);
  if (link.linked === undefined && reference.kind === "performer") {
    const userLink = getPerformerLink(ctx.account.id, reference);
    if (userLink) link = { linked: userLink };
  }
  return json({
    detail,
    link,
    catalogRecord: record,
    myRequest: mine && {
      id: mine.id,
      decision: mine.decision,
      createdAt: mine.createdAt,
      decidedAt: mine.decidedAt,
    },
    acquisition: acquisitionView(acquisition),
  } satisfies CatalogDetailResponse);
}

// Artwork proxy: provider-hosted URLs only, byte-capped pass-through,
// cacheable per URL (ETag + private max-age, revalidated on F5). Upstream
// originals are cached in server memory for a day, so a browser revalidation
// or another device skips the upstream fetch; an optional `w` (200|400|600)
// answers a resized WebP variant from the on-disk store with an immutable
// content-addressed ETag, and a source smaller than `w` passes through
// unchanged (never upscaled). No Velvarr or provider credentials ever reach
// the image host (fetchProviderArtwork sends none).
export async function catalogImage(
  ctx: AuthContext,
  request: Request,
): Promise<Response> {
  const query = new URL(request.url).searchParams;
  const target = query.get("url");
  if (target === null || target === "") {
    throw new AppError(400, "invalid_query", "url is required.");
  }
  const check = isProviderImageUrl(target);
  if (!check.ok) {
    throw new AppError(
      400,
      "invalid_artwork_url",
      `Rejected artwork URL: ${check.reason}.`,
    );
  }
  // Optional display width (VELV-123 design §4.3): only the ladder values,
  // so any other answer is a bad query, like a bad page or limit elsewhere.
  const rawWidth = query.get("w");
  let width: ArtworkWidth | undefined;
  if (rawWidth !== null) {
    const parsed = /^\d+$/.test(rawWidth) ? Number(rawWidth) : Number.NaN;
    if (!isArtworkWidth(parsed)) {
      throw new AppError(400, "invalid_query", "Invalid w.");
    }
    width = parsed;
  }
  const { bytes, contentType, hash, isVariant } = await fetchProviderArtwork(
    target,
    {
      width,
      // exemptFromBudget only skips the dispatch charge, so a page of cached
      // tiles stays free; every upstream cache miss charges the account's
      // artwork lane here, keeping provider fetches bounded without letting a
      // cold page's tile flood drain the dispatch budget that meters the
      // rate-limited provider APIs (v0.39.0 shared one bucket and a cold
      // discover or detail page 429'd itself mid-load).
      onMiss: () => chargeRateBudget(ctx.account.id, "artwork"),
    },
  );
  // A stored variant is content-addressed
  // (<hash>-<w><marker>.webp): its name is the ETag and the marker moves
  // with the bytes (VELV-207), so the copy is immutable. A no-upscale
  // passthrough keeps today's per-fetch revalidation.
  const variantEtag =
    isVariant === true && hash !== undefined && width !== undefined
      ? `"${hash}-${width}${ARTWORK_VARIANT}"`
      : undefined;
  const response = imageResponse(
    { bytes, contentType },
    request,
    variantEtag === undefined ? 604800 : 31_536_000,
    variantEtag,
  );
  if (response.status === 304) return response;
  // Provider logos include SVG, which is active content. Nothing here is
  // trusted markup: no script, no embedding, and never a top-level
  // document — so a hostile logo has nothing to execute against.
  response.headers.set(
    "content-security-policy",
    "default-src 'none'; style-src 'unsafe-inline'; sandbox",
  );
  response.headers.set("content-disposition", "attachment");
  return response;
}

// Server-validated MediaReference from a request body. A browser-supplied
// resolved payload is never trusted.

export const routes: RouteDef[] = [
  {
    method: "GET",
    segments: ["catalog", "search"],
    auth: "session",
    run: async (ctx, request) => catalogSearch(request, ctx),
  },
  {
    // Artwork proxy: a page load fires one request per tile and the bytes
    // are cached in server memory for a day and revalidated client-side, so
    // the dispatch charge is skipped — charging every tile locked a member
    // out after a few F5s. The exemption covers the cached-tile flood only:
    // the handler charges the account's artwork lane on an upstream cache
    // miss (fetchProviderArtwork's onMiss), so the route still cannot drive
    // unbounded provider fetches (v0.39.0 shipped it fully exempt).
    method: "GET",
    segments: ["catalog", "image"],
    auth: "session",
    exemptFromBudget: true,
    run: async (ctx, request) => catalogImage(ctx, request),
  },
  {
    method: "GET",
    segments: ["catalog", ":provider", ":kind", ":id", "related"],
    auth: "session",
    run: async (ctx, request, p) =>
      relatedRoute(ctx, p.provider!, p.kind!, p.id!, new URL(request.url)),
  },
  {
    method: "GET",
    segments: ["catalog", ":provider", ":kind", ":id", "duplicates"],
    auth: "session",
    run: async (ctx, _request, p) =>
      duplicatesRoute(ctx, p.provider!, p.kind!, p.id!),
  },
  {
    method: "GET",
    segments: ["catalog", ":provider", ":kind", ":id", "matches"],
    auth: "session",
    run: async (ctx, _request, p) =>
      performerMatchesRoute(ctx, p.provider!, p.kind!, p.id!),
  },
  {
    method: "POST",
    segments: ["catalog", ":provider", ":kind", ":id", "duplicates", "merge"],
    auth: "admin",
    run: async (ctx, request, p) =>
      mergeRoute(ctx, request, p.provider!, p.kind!, p.id!),
  },
  {
    method: "POST",
    segments: ["catalog", ":provider", ":kind", ":id", "velvarr-merge"],
    auth: "session",
    run: async (ctx, request, p) =>
      velvarrMergeRoute(ctx, request, p.provider!, p.kind!, p.id!),
  },
  {
    method: "DELETE",
    segments: ["catalog", ":provider", ":kind", ":id", "velvarr-merge"],
    auth: "session",
    run: async (ctx, _request, p) =>
      velvarrUnmergeRoute(ctx, p.provider!, p.kind!, p.id!),
  },
  {
    method: "GET",
    segments: ["catalog", ":provider", ":kind", ":id", "tags"],
    auth: "session",
    run: async (ctx, _request, p) =>
      performerTagsRoute(ctx, p.provider!, p.kind!, p.id!),
  },
  {
    // Card preload: every RequestableCard (one per rail tile, per related
    // item, per browse card) fires this route and /api/availability for its
    // own reference after page load, so a cold discover or detail page
    // sends hundreds. They charge the preload lane instead of dispatch —
    // the meta cache bounds the upstream cost, the lane bounds the rate.
    // Media kinds only: this pattern also serves performer and studio
    // detail (no card preloads those, and a performer detail fans out to a
    // counterpart search plus up to ten reads), and route.ts keeps those
    // on the audited dispatch lane.
    method: "GET",
    segments: ["catalog", ":provider", ":kind", ":id"],
    auth: "session",
    lane: "preload",
    run: async (ctx, _request, p) =>
      catalogDetail(ctx, p.provider!, p.kind!, p.id!),
  },
];
