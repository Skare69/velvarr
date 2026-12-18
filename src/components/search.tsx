"use client";

import { useCallback } from "react";
import { useSearchParams } from "next/navigation";
import type {
  CatalogDetail,
  CatalogKind,
  CatalogProvider,
  CatalogReference,
} from "../lib/contracts.ts";
import { clearBrowseKeys } from "../lib/browse-url.ts";
import { seedName } from "../lib/names.ts";
import {
  detailParams,
  ErrorPanel,
  GridSkeleton,
  MovieCard,
  PerformerCard,
  SceneCard,
  spaClick,
  providerLabel,
  useApiGet,
  useParamsSetter,
} from "./shared.tsx";
import { NotConfiguredLine } from "./discover.tsx";
import { ReleasesSection } from "./releases.tsx";
import "./views.css";

// Displayed totals: locale digit grouping, one format on every count.
const NUM_FMT = new Intl.NumberFormat();

/* ---------- API shape (GET /api/search) ---------- */

type SearchCategory = {
  id: string;
  provider: CatalogProvider;
  kind: CatalogKind;
  items: CatalogDetail[];
  /** Provider-attested exact total; absent when the count is unknown. */
  total?: number;
  totalCountKnown: boolean;
  /** More results exist behind this first page. */
  hasMore: boolean;
  error?: { code: string; message: string };
};

type SearchPayload = { query: string; categories: SearchCategory[] };

/* ---------- Small helpers ---------- */

const KIND_LABEL: Record<CatalogKind, string> = {
  movie: "Movies",
  scene: "Scenes",
  performer: "Performers",
  studio: "Studios",
};

// A count is shown only when it is actually known — the provider's attested
// exact total. A page with more behind it shows "6+"; a provider-capped page
// with an unknown total shows no number: a capped length is not a count.
function countLabel(cat: SearchCategory): string | null {
  if (cat.error) return null;
  if (cat.totalCountKnown) return NUM_FMT.format(cat.total ?? cat.items.length);
  if (cat.hasMore) return `${NUM_FMT.format(cat.items.length)}+`;
  return null;
}

/* ---------- Cards ---------- */

// Studios are text-first: a name and a blurb, never a fake poster crop.
function StudioCard({
  item,
  onOpen,
}: {
  item: CatalogDetail;
  onOpen: (r: CatalogReference) => void;
}) {
  // The open() click carries only the id (CatalogReference has no title),
  // so the browse chip labels from this cache — seed it while the card
  // renders, the same seeding the facet tiles do on their clicks.
  seedName(
    {
      provider: item.reference.provider,
      kind: "studio",
      id: item.reference.id,
    },
    item.title,
  );
  // One studios entry carries the name beside the id: the chip labels from
  // the URL itself when the cache misses.
  const entry: Record<string, string> = { name: item.title };
  entry[item.reference.provider] = item.reference.id;
  return (
    // A studio result lands on browse filtered by that studio, as search's
    // own open() does; the href is that same URL for a new tab.
    <a
      href={`/?view=titles&studios=${encodeURIComponent(JSON.stringify([entry]))}`}
      className="card block p-3 text-left text-inherit no-underline"
      onClick={spaClick(() => onOpen(item.reference))}
    >
      <div className="truncate text-sm font-medium">{item.title}</div>
      {item.description && (
        <div className="mt-1 line-clamp-2 text-xs text-muted">
          {item.description}
        </div>
      )}
    </a>
  );
}

/* ---------- One source category ---------- */

function CategorySection({
  cat,
  q,
  onRetry,
  onOpen,
}: {
  cat: SearchCategory;
  q: string;
  onRetry: () => void;
  onOpen: (r: CatalogReference) => void;
}) {
  const label = `${providerLabel(cat.provider)} ${KIND_LABEL[cat.kind]}`;
  const headingId = `search-cat-${cat.id}`;
  // A count is shown only when it is actually known — a failed source has
  // none, and none is invented for it.
  const count = countLabel(cat);
  return (
    <section
      aria-labelledby={headingId}
      className="search-section mt-10 first:mt-0"
    >
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h3 id={headingId} className="text-lg font-semibold tracking-tight">
          {label}
        </h3>
        {count !== null && <span className="chip">{count}</span>}
      </div>
      <p className="mt-1 text-xs text-muted">
        {providerLabel(cat.provider)}’s own result set — never merged with other
        sources and never globally ranked.
      </p>
      <div className="mt-3">
        {cat.error ? (
          cat.error.code === "provider_not_configured" ? (
            // A missing key is a missing key: no retry, never an outage.
            <div className="panel p-4" role="note">
              <NotConfiguredLine
                source={cat.provider}
                consequence="this section has nothing to search"
              />
            </div>
          ) : (
            <ErrorPanel
              title={`${label} unavailable`}
              message={cat.error.message}
              onRetry={onRetry}
            />
          )
        ) : cat.items.length === 0 ? (
          <div className="panel p-4 text-sm text-muted">
            No {KIND_LABEL[cat.kind].toLowerCase()} results in{" "}
            {providerLabel(cat.provider)} for “{q}”.
          </div>
        ) : cat.kind === "movie" ? (
          <div className="poster-grid">
            {cat.items.map((it) => (
              <MovieCard key={it.reference.id} item={it} onOpen={onOpen} />
            ))}
          </div>
        ) : cat.kind === "scene" ? (
          <div className="poster-grid">
            {cat.items.map((it) => (
              <SceneCard key={it.reference.id} item={it} onOpen={onOpen} />
            ))}
          </div>
        ) : cat.kind === "performer" ? (
          <div className="performer-grid">
            {cat.items.map((it) => (
              <PerformerCard key={it.reference.id} item={it} onOpen={onOpen} />
            ))}
          </div>
        ) : (
          <div className="studio-grid">
            {cat.items.map((it) => (
              <StudioCard key={it.reference.id} item={it} onOpen={onOpen} />
            ))}
          </div>
        )}
      </div>
      {/* The route to the rest: media kinds have a real browse listing for
          the same query. */}
      {!cat.error &&
        cat.hasMore &&
        (cat.kind === "movie" || cat.kind === "scene") && (
          // ponytail: performer and studio categories have no browse listing
          // to route into; "6+" is all they get until one exists.
          <a
            className="btn mt-3"
            href={`/?view=titles&type=${cat.kind}&q=${encodeURIComponent(q)}`}
          >
            See all matches in Browse
          </a>
        )}
    </section>
  );
}

/* ---------- The surface ---------- */

export function SearchView() {
  const params = useSearchParams();
  const setP = useParamsSetter();
  const q = (params.get("q") ?? "").trim();
  const ready = q.length >= 2;
  // Search fires whenever the URL's q changes — the omnibox updates it live
  // (debounced keystrokes), so results load without pressing Enter.
  const {
    data,
    error,
    loading,
    reload: retry,
  } = useApiGet<SearchPayload>(
    ready ? `/api/search?q=${encodeURIComponent(q)}` : null,
    [q, ready],
  );

  // Leaving the results clears every browse key — the canonical ones come
  // from one module so a new key cannot leak into the destination surface —
  // plus the detail keys and the legacy facet keys an old bookmark may still
  // carry.
  const clear: Record<string, null> = {
    ...clearBrowseKeys(),
    page: null,
    name: null,
    facet: null,
    provider: null,
    kind: null,
    id: null,
    tab: null,
    tags: null,
    tagsAll: null,
    tagsExclude: null,
    performer: null,
    studio: null,
  };
  const open = useCallback(
    (r: CatalogReference) => {
      // The reset must come first: spreading it last silently overwrote every
      // destination value, so no result could navigate anywhere. Every branch
      // leaves the results behind for another surface, so every branch pushes:
      // replacing here destroyed the search entry, and Back then skipped past
      // the result the user had just opened.
      const push = { push: true };
      if (r.kind === "studio") {
        // A studio card is a browse constraint on the unified titles view —
        // source-only facets stay source-only (a present key means only that
        // source qualifies). The reference carries no title; the chip labels
        // from the name cache the StudioCard seeded on render.
        setP(
          {
            ...clear,
            view: "titles",
            studios: JSON.stringify([
              r.provider === "tpdb" ? { tpdb: r.id } : { stashdb: r.id },
            ]),
          },
          push,
        );
      } else {
        // Media and performer details: provider/kind/id over their own
        // surface (titles / Performers).
        setP({ ...clear, ...detailParams(r) }, push);
      }
    },
    [setP],
  );

  const focusGlobalSearch = useCallback(() => {
    document.getElementById("global-search")?.focus();
  }, []);

  return (
    <section aria-label="Search">
      <div className="page-heading">
        <div className="min-w-0">
          <h2 className="page-title">
            {ready ? (
              <>
                Results for <span className="search-query">“{q}”</span>
              </>
            ) : (
              "Search"
            )}
          </h2>
        </div>
      </div>

      <div className="mt-6">
        {!ready ? (
          <div className="panel p-8 text-center" role="note">
            <div className="text-base font-semibold">
              {q.length === 1 ? "Keep typing" : "Search every source at once"}
            </div>
            <p className="mx-auto mt-2 max-w-md text-sm text-muted">
              {q.length === 1
                ? "Enter at least 2 characters to search."
                : "Type at least 2 characters in the search box in the top bar and press Enter. Movies, scenes, performers and studios come back per source — never merged, never re-ranked."}
            </p>
            <button
              type="button"
              className="btn btn-accent mt-4"
              onClick={focusGlobalSearch}
            >
              Go to the search box
            </button>
          </div>
        ) : error ? (
          <ErrorPanel title="Search failed" message={error} onRetry={retry} />
        ) : loading || !data ? (
          <GridSkeleton aspect="aspect-[2/3]" cols="poster-grid" count={10} />
        ) : (
          <>
            {data.categories.length > 0 && (
              <nav
                aria-label="Jump to a result section"
                className="mb-2 flex flex-wrap gap-2"
              >
                {data.categories.map((cat) => {
                  const count = countLabel(cat);
                  return (
                    <a
                      key={cat.id}
                      className="chip"
                      href={`#search-cat-${cat.id}`}
                    >
                      {providerLabel(cat.provider)} {KIND_LABEL[cat.kind]}
                      {cat.error ? (
                        <span className="ml-1.5 text-muted">unavailable</span>
                      ) : count !== null ? (
                        <span className="ml-1.5 text-muted">{count}</span>
                      ) : null}
                    </a>
                  );
                })}
              </nav>
            )}
            {data.categories.map((cat) => (
              <CategorySection
                key={cat.id}
                cat={cat}
                q={data.query}
                onRetry={retry}
                onOpen={open}
              />
            ))}
            {ready && <ReleasesSection query={q} />}
          </>
        )}
      </div>
    </section>
  );
}
