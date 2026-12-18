// The browser API contract, extracted from src/components/shared.tsx so the
// fetch wrapper is testable without a React harness: Node type stripping
// cannot load .tsx, and tests/contracts.test.ts pins the wire behavior
// against a stubbed fetch. shared.tsx re-exports the three names, so the
// component import sites are unchanged. One rule carries the contract: a
// body means JSON, and the caller's own headers merge into the request
// instead of being replaced by the content-type default.

import { logApiFailure } from "./api-get.ts";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

export function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : "Something went wrong.";
}

// A body means JSON: the caller's headers merge, so an Authorization or
// If-Match header survives beside the content-type default. new Headers()
// accepts plain objects, Headers instances and undefined; a caller-supplied
// content-type still loses, because this helper writes JSON bodies.
function withJsonContentType(init: RequestInit): RequestInit {
  const headers = new Headers(init.headers);
  headers.set("content-type", "application/json");
  return { ...init, headers };
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, init?.body ? withJsonContentType(init) : init);
  } catch {
    throw new ApiError(0, "network", "Cannot reach the Velvarr server.");
  }
  const data: unknown =
    res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) {
    const err = (
      data as {
        error?: { code?: string; message?: string; details?: unknown };
      } | null
    )?.error;
    const code = err?.code ?? "error";
    const message = err?.message ?? `Request failed (${res.status}).`;
    // 401 is the signed-out flow: the event below drives the redirect and
    // /api/me answers it on every anonymous load, so it logs nothing. Every
    // other rejection logs its diagnosis (VELV-167): request, status, code.
    if (res.status !== 401)
      logApiFailure(
        init?.method ?? "GET",
        path,
        res.status,
        code,
        message,
        err?.details,
      );
    if (res.status === 401)
      window.dispatchEvent(new Event("velvarr:unauthorized"));
    throw new ApiError(res.status, code, message);
  }
  return data as T;
}
