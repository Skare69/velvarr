"use client";

/*
 * Following view: the list of performers the user follows, with the
 * performer detail page opened in place for a follow's id.
 */
import { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import Link from "next/link";
import type { CatalogReference, PerformerFollow } from "../lib/contracts.ts";
import { artSrcSet, imgSrc } from "../lib/contracts.ts";
import {
  api,
  ApiError,
  detailHref,
  ErrorPanel,
  Icon,
  ItemImage,
  messageOf,
  spaClick,
  useParamsSetter,
} from "./shared.tsx";
import { PerformerView } from "./performer.tsx";

export function FollowingView() {
  const params = useSearchParams();
  const setP = useParamsSetter();
  const [follows, setFollows] = useState<PerformerFollow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [rowError, setRowError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [reload, setReload] = useState(0);

  // The detail id is an effect dep: following, unfollowing or merging happens
  // on the in-place performer page while this list is not rendered, so the
  // list refetches when the page closes (the id leaves the URL) and shows
  // what those actions left behind.
  const id = params.get("id");
  useEffect(() => {
    let live = true;
    setError(null);
    api<{ follows: PerformerFollow[] }>("/api/follows")
      .then((d) => {
        if (live) setFollows(d.follows);
      })
      .catch((e) => {
        if (live) setError(messageOf(e));
      });
    return () => {
      live = false;
    };
  }, [reload, id]);

  // Opening a performer stays on this view — the same URL carries the
  // performer page below. Push, so Back returns to the list.
  const open = useCallback(
    (r: CatalogReference) =>
      setP({ provider: r.provider, kind: r.kind, id: r.id }, { push: true }),
    [setP],
  );

  // The row leaves the list only after the server confirmed the delete; a
  // failure keeps the row and says so — except 404 follow_not_found: the
  // follow is already gone (another tab, or the performer page unfollowed
  // her and this list still shows its pre-Back snapshot), so the stale row
  // drops and the list resyncs instead of claiming she is still followed.
  const unfollow = (f: PerformerFollow) => {
    setBusyId(f.id);
    setRowError(null);
    api<void>(
      `/api/follows/${f.reference.provider}/${encodeURIComponent(f.reference.id)}`,
      { method: "DELETE" },
    )
      .then(() => {
        setFollows((list) => (list ?? []).filter((x) => x.id !== f.id));
      })
      .catch((e) => {
        if (e instanceof ApiError && e.code === "follow_not_found") {
          setFollows((list) => (list ?? []).filter((x) => x.id !== f.id));
          setReload((r) => r + 1);
        } else {
          setRowError(`${f.name} is still followed — ${messageOf(e)}`);
        }
      })
      .finally(() => setBusyId(null));
  };

  // Performer detail is this view's own detail page: provider + id in the
  // URL open it, and Back drops straight to the follow list. The kind is
  // checked, because a movie or scene id here is not a performer — this view
  // used to hand any id to the performer page, which then asked the provider
  // for a performer that never existed.
  const provider = params.get("provider");
  const kind = params.get("kind");
  if (
    id &&
    (provider === "tpdb" || provider === "stashdb") &&
    (kind === null || kind === "performer")
  ) {
    return (
      <section aria-label="Performer">
        {/* Keyed by the reference: moving from one performer to another in
            place remounts the page, so A's merge picker, filter text and
            follows snapshot never render on B's page. */}
        <PerformerView
          key={`${provider}:${id}`}
          reference={{ provider, kind: "performer", id }}
        />
      </section>
    );
  }

  return (
    <section aria-label="Performers you follow">
      <div className="page-heading">
        <div>
          <h1 className="page-title">Performers</h1>
        </div>
      </div>
      {rowError && <ErrorPanel title="Could not unfollow" message={rowError} />}
      {error ? (
        <ErrorPanel
          title="Follow list unavailable"
          message={error}
          onRetry={() => setReload((n) => n + 1)}
        />
      ) : follows === null ? (
        <div
          className="poster-grid"
          aria-label="Loading follows"
          aria-busy="true"
        >
          {Array.from({ length: 8 }, (_, i) => (
            <div key={i} className="skel aspect-[2/3]" />
          ))}
        </div>
      ) : follows.length === 0 ? (
        <div className="panel p-8 text-center text-sm text-muted">
          You are not following anyone yet. Open a performer and press Follow —
          the star on their page — and they will appear here.{" "}
          <Link
            href="/?view=titles"
            prefetch={false}
            className="text-accent underline"
          >
            Browse titles
          </Link>
        </div>
      ) : (
        // The same tile as every other performer (PerformerCard): 2:3 art,
        // the name inside on the top scrim, a real link. Only the unfollow
        // star is added, pinned top-right beside the name.
        <div className="poster-grid">
          {follows.map((f) => (
            <div key={f.id} className="follow-card">
              <a
                href={detailHref(f.reference)}
                className="media-card performer-card"
                title={f.name}
                onClick={spaClick(() => open(f.reference))}
              >
                <div className="media-art aspect-[2/3]">
                  <ItemImage
                    name={f.name}
                    src={imgSrc(f.imageUrl ?? undefined)}
                    srcSet={artSrcSet(f.imageUrl ?? undefined)}
                    sizes="(max-width: 640px) 160px, 200px"
                    className="h-full w-full object-cover"
                  />
                  {/* No provider chip: a follow covers both metadata
                      sources, so naming one would be a half-truth. */}
                  <span className="media-name-overlay">
                    <span>{f.name}</span>
                  </span>
                </div>
              </a>
              <button
                type="button"
                className="follow-star"
                aria-label={`Unfollow ${f.name}`}
                disabled={busyId === f.id}
                onClick={() => unfollow(f)}
              >
                <Icon name="star" filled />
              </button>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
