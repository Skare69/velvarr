import { type AuthContext, json } from "../admission.ts";
import { readJson, requireId } from "../parse.ts";
import { AppError } from "../../../../server/http.ts";
import {
  prowlarrConfigured,
  searchReleases,
  validQuery,
} from "../../../../server/prowlarr.ts";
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
