import { type AuthContext, chargeRateBudget, json } from "../admission.ts";
import { readJson, requireId } from "../parse.ts";
import { AppError } from "../../../../server/http.ts";
import { isArtworkWidth } from "../../../../server/providers.ts";
import {
  releaseImage,
  releaseImageSource,
} from "../../../../server/release-images.ts";
import {
  prowlarrConfigured,
  searchReleases,
  validQuery,
} from "../../../../server/prowlarr.ts";
import {
  ARTWORK_VARIANT,
  type ArtworkWidth,
} from "../../../../lib/contracts.ts";
import { imageResponse } from "./library.ts";
import { releasePushReady } from "../../../../server/whisparr.ts";
import { transmissionConfigured } from "../../../../server/transmission.ts";
import { clearPosterlessVerdicts } from "../../../../server/release-match.ts";
import {
  cancelReleaseRequest,
  checkUnknownRelease,
  decideReleaseRequest,
  listReleaseRequests,
  submitReleaseRequest,
} from "../../../../server/release-requests.ts";

// Search Prowlarr releases. The query is validated before anything else, so
// a malformed q is a 400 even without a configured connection; an
// unconfigured connection answers the full shape with empty releases, so
// the UI hides the section off this one response.
export async function searchReleasesRoute(
  ctx: AuthContext,
  request: Request,
): Promise<Response> {
  const query = validQuery(new URL(request.url).searchParams.get("q"));
  if (!prowlarrConfigured(ctx.config)) {
    return json({
      configured: false,
      grabEnabled: false,
      query,
      releases: [],
      truncated: false,
    });
  }
  const { releases, truncated } = await searchReleases(ctx.config, query);
  return json({
    configured: true,
    // Either target enables grabs: Transmission takes every grab when it is
    // configured, otherwise Whisparr's push must be ready.
    grabEnabled:
      transmissionConfigured(ctx.config) || releasePushReady(ctx.config),
    query,
    releases,
    truncated,
  });
}

// Release requests mirror the title-request list: everyone sees their own,
// and the staff scopes (`all`, `pending`) widen the view.
export async function listReleaseRequestsRoute(
  ctx: AuthContext,
  request: Request,
): Promise<Response> {
  const scope = new URL(request.url).searchParams.get("scope") ?? "mine";
  if (scope !== "mine" && scope !== "all" && scope !== "pending") {
    throw new AppError(400, "invalid_field", "Invalid scope.");
  }
  return json(await listReleaseRequests(ctx.config, ctx.account, scope));
}

// Files one release request from an opaque release key. The key is resolved
// server-side only; the browser never sees a download URL. Approval rules
// (staff, or the account's auto-approve grant) live in the lifecycle module.
export async function createReleaseRequestRoute(
  request: Request,
  ctx: AuthContext,
): Promise<Response> {
  const releaseKey = (await readJson(request)).releaseKey;
  const { request: view, autoApproved } = await submitReleaseRequest(
    ctx.config,
    ctx.account.id,
    releaseKey,
  );
  return json(
    { request: view, ...(autoApproved ? { autoApproved: true } : {}) },
    201,
  );
}

// Decide one release request: staff approve or decline any row; `cancelled`
// is the owner's own exit from a pending or approved row.
export async function decideReleaseRequestRoute(
  request: Request,
  ctx: AuthContext,
  id: string,
): Promise<Response> {
  const decision = (await readJson(request)).decision;
  const requestId = requireId(id);
  if (decision === "approved" || decision === "declined") {
    return json({
      request: await decideReleaseRequest(
        ctx.config,
        ctx.account,
        requestId,
        decision,
      ),
    });
  }
  if (decision === "cancelled") {
    return json({ request: cancelReleaseRequest(ctx.account, requestId) });
  }
  throw new AppError(
    400,
    "invalid_field",
    "decision must be approved, declined, or cancelled.",
  );
}

// Settles an `unknown` grab outcome against the claimed target —
// Transmission's torrent list when the row was claimed for it, else
// Whisparr's history; the lifecycle module owns the too-soon and hold rules.
export async function checkReleaseRequestRoute(
  ctx: AuthContext,
  id: string,
): Promise<Response> {
  return json({
    request: await checkUnknownRelease(ctx.config, ctx.account, requireId(id)),
  });
}

import type { RouteDef } from "../admission.ts";

// Same-origin screenshot bytes for a Discover rail tile's screenshot tier
// (VELV-430): the ref is the opaque path the shelf handed out, the source
// bytes are cached in server memory for a day, and an optional `w`
// (200|400|600) answers a resized WebP variant from the on-disk store with
// an immutable content-addressed ETag — the same treatment as catalogImage.
// A page load fires one request per tile, so the dispatch charge is skipped
// and the artwork lane is charged per upstream miss instead. The browser
// never learns a third-party host: a malformed ref is a 400 and a ref the
// server did not hand out (or whose topic left the cache) is a 404.
export async function releaseImageRoute(
  ctx: AuthContext,
  request: Request,
  params: Record<string, string>,
): Promise<Response> {
  const ref = params.ref;
  if (ref === undefined || !/^[1-9]\d{0,8}-\d$/.test(ref)) {
    throw new AppError(400, "invalid_field", "Invalid ref.");
  }
  const rawWidth = new URL(request.url).searchParams.get("w");
  let width: ArtworkWidth | undefined;
  if (rawWidth !== null) {
    const parsed = /^\d+$/.test(rawWidth) ? Number(rawWidth) : Number.NaN;
    if (!isArtworkWidth(parsed)) {
      throw new AppError(400, "invalid_query", "Invalid w.");
    }
    width = parsed;
  }
  let served: {
    bytes: Uint8Array;
    contentType: string;
    hash?: string;
    isVariant?: boolean;
  };
  if (width === undefined) {
    served = await releaseImageSource(ref, () =>
      chargeRateBudget(ctx.account.id, "artwork"),
    );
  } else {
    served = await releaseImage(ref, width, () =>
      chargeRateBudget(ctx.account.id, "artwork"),
    );
  }
  // A stored variant is content-addressed (<hash>-<w>c.webp): its name is
  // the ETag and the marker moves with the bytes (VELV-207), so the copy is
  // immutable. A source passthrough keeps per-fetch revalidation.
  const variantEtag =
    served.isVariant === true &&
    served.hash !== undefined &&
    width !== undefined
      ? `"${served.hash}-${width}${ARTWORK_VARIANT}"`
      : undefined;
  const response = imageResponse(
    { bytes: served.bytes, contentType: served.contentType },
    request,
    variantEtag === undefined ? 604800 : 31_536_000,
    variantEtag,
  );
  if (response.status === 304) return response;
  // The sandbox treatment catalogImage gives provider art: nothing here is
  // trusted markup, so a hostile image has nothing to execute against.
  response.headers.set(
    "content-security-policy",
    "default-src 'none'; style-src 'unsafe-inline'; sandbox",
  );
  response.headers.set("content-disposition", "attachment");
  return response;
}

export const routes: RouteDef[] = [
  {
    method: "GET",
    segments: ["releases"],
    auth: "session",
    run: async (ctx, request) => searchReleasesRoute(ctx, request),
  },
  {
    // The Discover rail's Refresh: drop cached verdicts that ended without a
    // poster so the next rail load looks those releases up again. No upstream
    // work happens here; the rail's own reload runs the lookups through the
    // usual gates.
    method: "POST",
    segments: ["releases", "match-refresh"],
    auth: "session",
    run: async () => json({ dropped: clearPosterlessVerdicts() }),
  },
  {
    // Screenshot tier bytes: a page load fires one per tile and the bytes
    // are cached server-side, so the dispatch charge is skipped — the
    // handler charges the account's artwork lane on an upstream cache miss
    // (releaseImage/releaseImageSource's onMiss) exactly like the catalog
    // artwork proxy.
    method: "GET",
    segments: ["releases", "image", ":ref"],
    auth: "session",
    exemptFromBudget: true,
    run: (ctx, request, params) => releaseImageRoute(ctx, request, params),
  },
  {
    method: "GET",
    segments: ["releases", "requests"],
    auth: "session",
    run: async (ctx, request) => listReleaseRequestsRoute(ctx, request),
  },
  {
    method: "POST",
    segments: ["releases", "requests"],
    auth: "session",
    run: async (ctx, request) => createReleaseRequestRoute(request, ctx),
  },
  {
    method: "PATCH",
    segments: ["releases", "requests", ":id"],
    auth: "session",
    run: async (ctx, request, p) =>
      decideReleaseRequestRoute(request, ctx, p.id!),
  },
  {
    method: "POST",
    segments: ["releases", "requests", ":id", "check"],
    auth: "session",
    run: async (ctx, _request, p) => checkReleaseRequestRoute(ctx, p.id!),
  },
];
