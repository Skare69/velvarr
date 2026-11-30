import { requireId, queryInt } from "../parse.ts";
import { createHash } from "node:crypto";
import { type AuthContext, json } from "../admission.ts";
import type { MediaReference } from "../../../../lib/contracts.ts";
import { AppError } from "../../../../server/http.ts";
import {
  enumerateLibraryItems,
  getLibraryImage,
  getLibraryItem,
  listLibraries,
  listLibraryItems,
} from "../../../../server/jellyfin.ts";
import { findWhisparrItemByPath } from "../../../../server/whisparr.ts";
import {
  groupMergedLibraryItems,
  resolveMovieReference,
} from "../../../../server/movie-merge.ts";
import { mergedMovieIdSet } from "../../../../server/storage.ts";

export async function libraries(ctx: AuthContext): Promise<Response> {
  const views = await listLibraries(ctx.config, ctx.token);
  const grants = new Set(ctx.account.libraryIds);
  const configured = new Set(ctx.config.jellyfin.libraryIds);
  return json({
    libraries: views.filter(
      (library) => grants.has(library.id) && configured.has(library.id),
    ),
  });
}

export async function libraryPage(
  request: Request,
  ctx: AuthContext,
): Promise<Response> {
  const url = new URL(request.url);
  const start = queryInt(url, "start", 0, 0, 100000);
  const limit = queryInt(url, "limit", 24, 1, 60);
  const search = url.searchParams.get("search") ?? "";
  if (search.length > 200)
    throw new AppError(400, "invalid_query", "Invalid search.");
  // Allowlist: dateAdded is the only non-default ordering; anything else is
  // a malformed URL, never a silent fallback to SortName.
  const sortParam = url.searchParams.get("sort") ?? "";
  if (sortParam !== "" && sortParam !== "dateAdded")
    throw new AppError(400, "invalid_query", "Invalid sort.");
  const grants = new Set(ctx.account.libraryIds);
  let libraryId: string | undefined;
  const requested = url.searchParams.get("libraryId");
  if (requested !== null) {
    requireId(requested);
    if (
      !grants.has(requested) ||
      !ctx.config.jellyfin.libraryIds.includes(requested)
    ) {
      throw new AppError(
        403,
        "forbidden",
        "Library is not granted to this account.",
      );
    }
    libraryId = requested;
  }
  // Empty grant list never means all libraries.
  if (grants.size === 0) return json({ items: [], total: 0, start, limit });
  // A catalog reference merged away resolves to the primary at read time;
  // an absent catalog stays absent. A pair of files filed under records that
  // merged collapses to one tile, preferring the item filed under the kept
  // record. The helper resolves catalogs itself, so the raw items go in.
  if (mergedMovieIdSet().size === 0) {
    const page = await listLibraryItems(ctx.config, ctx.token, ctx.account, {
      start,
      limit,
      search,
      ...(libraryId !== undefined ? { libraryId } : {}),
      ...(sortParam === "dateAdded" ? { sort: "dateAdded" as const } : {}),
    });
    return json({ ...page, items: groupMergedLibraryItems(page.items) });
  }
  // A merged pair can straddle page boundaries, so grouping inside one page
  // would still show both tiles: enumerate every granted library once, in
  // fixed upstream chunks that do not depend on the client's page size,
  // group the enriched rows, then serve the requested window. The walk cap
  // bounds a page at MERGE_MAX_WALK_READS serial reads; past the cap the
  // page answers from the rows read and names the cut (`truncated`) instead
  // of failing the page or claiming the unread tail.
  // ponytail: every page still pays one full walk; a tenant-scale library
  // needs a grouped cursor instead of full enumeration.
  const { items, truncated } = await enumerateLibraryItems(
    ctx.config,
    ctx.token,
    ctx.account,
    {
      search,
      ...(libraryId !== undefined ? { libraryId } : {}),
      ...(sortParam === "dateAdded" ? { sort: "dateAdded" as const } : {}),
    },
  );
  const grouped = groupMergedLibraryItems(items);
  return json({
    items: grouped.slice(start, start + limit),
    total: grouped.length,
    start,
    limit,
    ...(truncated ? { truncated: true } : {}),
  });
}

export async function libraryItem(
  ctx: AuthContext,
  id: string,
): Promise<Response> {
  const { item, paths } = await getLibraryItem(
    ctx.config,
    ctx.token,
    ctx.account,
    requireId(id),
  );
  // Additive enrichment: identity comes only from Whisparr path
  // correspondence. A lookup failure is reported, never faked as a match.
  let catalog: MediaReference | undefined;
  let catalogNote: string | undefined;
  // Why there is no catalog, as a kind the page can style; absent when the
  // lookup ran and simply found no Whisparr title at the item's folder.
  let catalogIssue: "not_connected" | "ambiguous" | "failed" | undefined;
  const whisparr = ctx.config?.whisparr;
  if (!whisparr?.url || !whisparr.apiKey) {
    // Matching is Whisparr path correspondence only: without Whisparr no item
    // can ever match, so say that instead of "no match".
    catalogIssue = "not_connected";
    catalogNote =
      "Whisparr is not connected, so Velvarr cannot match library files to TPDB or StashDB.";
  } else {
    try {
      catalog = (await findWhisparrItemByPath(ctx.config, paths)) ?? undefined;
    } catch (error) {
      catalogIssue =
        error instanceof AppError && error.code === "ambiguous_identity"
          ? "ambiguous"
          : "failed";
      catalogNote =
        error instanceof AppError ? error.message : "Whisparr lookup failed.";
    }
  }
  return json({
    // Same rule as the grid's withSceneIdentity: a Whisparr-declared scene
    // upgrades the Jellyfin kind; ambiguous or failed lookups keep it.
    item: catalog?.kind === "scene" ? { ...item, kind: "scene" } : item,
    // Read-time resolution: a merged-away TPDB movie catalog reference shows
    // the primary id; an absent catalog stays absent.
    catalog: catalog === undefined ? undefined : resolveMovieReference(catalog),
    catalogNote,
    catalogIssue,
  });
}

/** Shared artwork response: strong ETag + If-None-Match revalidation so F5 is
 * a 304 instead of a full refetch, and a private max-age so ordinary
 * navigation serves from the browser cache. Only for bytes that every account
 * may see (provider artwork): the browser cache keys on the URL, never the
 * session, so a cached copy outlives a sign-out.
 *
 * Cross-Origin-Resource-Policy: same-origin, on the 304 too (a revalidation
 * updates the cached headers). SameSite=Strict still sends the session cookie
 * on an <img> from a same-site sibling (another homelab app on this host), so
 * load-vs-error would tell that page whether the visitor is signed in. CORP
 * makes every cross-origin load an error. */
export function imageResponse(
  image: { bytes: Uint8Array; contentType: string },
  request: Request,
  maxAgeSeconds: number,
  /** Content-addressed variant copy (<hash>-<w>c.webp): names the ETag and
   * adds `immutable`, so the browser never revalidates the bytes. */
  variantEtag?: string,
): Response {
  const etag =
    variantEtag ??
    `"${createHash("sha256").update(image.bytes).digest("base64url")}"`;
  const cache = `private, max-age=${maxAgeSeconds}${variantEtag === undefined ? "" : ", immutable"}`;
  if (request.headers.get("if-none-match") === etag) {
    return new Response(null, {
      status: 304,
      headers: {
        etag,
        "cache-control": cache,
        "cross-origin-resource-policy": "same-origin",
      },
    });
  }
  return new Response(image.bytes as unknown as BodyInit, {
    status: 200,
    headers: {
      "content-type": image.contentType,
      etag,
      "cache-control": cache,
      "x-content-type-options": "nosniff",
      "cross-origin-resource-policy": "same-origin",
    },
  });
}

/** Account-scoped image bytes (library art, avatars): never stored by the
 * browser. A stored copy is served to whoever uses this browser next, with
 * no request, so the per-request access check never runs for them; Chromium
 * also serves `Vary: Cookie` images from its memory cache after the cookie
 * changes, so only no-store keeps every use behind the server check. CORP
 * as on imageResponse: a same-site sibling's load/error must not reveal
 * sign-in state, item grants or the staff role (the staff avatar door). */
export function privateImageResponse(image: {
  bytes: Uint8Array;
  contentType: string;
}): Response {
  return new Response(image.bytes as unknown as BodyInit, {
    status: 200,
    headers: {
      "content-type": image.contentType,
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
      "cross-origin-resource-policy": "same-origin",
    },
  });
}

export async function libraryImage(
  ctx: AuthContext,
  id: string,
): Promise<Response> {
  return privateImageResponse(
    await getLibraryImage(ctx.config, ctx.token, ctx.account, requireId(id)),
  );
}

import type { RouteDef } from "../admission.ts";

export const routes: RouteDef[] = [
  {
    method: "GET",
    segments: ["libraries"],
    auth: "session",
    run: async (ctx) => libraries(ctx),
  },
  {
    method: "GET",
    segments: ["library"],
    auth: "session",
    run: async (ctx, request) => libraryPage(request, ctx),
  },
  {
    method: "GET",
    segments: ["library", ":id"],
    auth: "session",
    run: async (ctx, _request, p) => libraryItem(ctx, p.id!),
  },
  {
    method: "GET",
    segments: ["images", ":id"],
    auth: "session",
    exemptFromBudget: true,
    run: async (ctx, _request, p) => libraryImage(ctx, p.id!),
  },
];
