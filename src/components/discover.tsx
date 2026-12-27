"use client";

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { seedFacetTile } from "../lib/names";
import { statusOf } from "../lib/status";
import "./discover.css";
import "./views.css";
import "./catalog.css";
import type {
  CatalogDetail,
  CatalogReference,
  FacetItem,
  LibraryItem,
  MatchRefreshResponse,
  MediaReference,
  PornolabSearchResponse,
  ReleaseTile,
  RequestListItem,
  Shelf,
  ShelfMorePreview,
  SourceError,
} from "../lib/contracts";
import { artSrcSet, imgSrc } from "../lib/contracts";
import {
  RELEASE_QUERY_MAX,
  RELEASE_QUERY_MIN,
  releaseReloadDue,
} from "../lib/releases";
import {
  api,
  CardStatusBadge,
  type CardStatusKind,
  CardTypeBadge,
  detailParams,
  EmptyPanel,
  ErrorPanel,
  Icon,
  ItemImage,
  messageOf,
  MovieCard,
  OPEN_PREFERENCES,
  PerformerCard,
  providerLabel,
  SceneCard,
  PREFERENCES_CHANGED,
  STATUS_LABELS,
  useApiGet,
  useAvailability,
  useParamsSetter,
  useCatalogSummary,
  useSession,
  detailHref,
  spaClick,
} from "./shared";
import { ReleaseTiles } from "./releases";

interface DiscoverPage {
  shelves: Shelf[];
}

/* ---------- Small helpers (same conventions as catalog.tsx) ---------- */

function sourceLabel(s: Shelf["source"]): string {
  return s === "tpdb"
    ? "TPDB"
    : s === "stashdb"
      ? "StashDB"
      : s === "jellyfin"
        ? "Jellyfin"
        : s === "prowlarr"
          ? "Prowlarr"
          : "Velvarr";
}

/** A browse link starts fresh and passes the server's canonical params
 * (view=titles|following plus browse keys) through verbatim — the server owns
 * the composition, the URL owns the state. Filters from another surface never
 * leak in. */
function browseHref(shelf: Pick<Shelf, "browse">): string {
  const browse = shelf.browse;
  if (!browse) return "/";
  return `/?${new URLSearchParams({ view: browse.view, ...browse.params })}`;
}

const NOT_CONFIGURED_CODES = ["provider_not_configured", "not_configured"];

/** "A and B" for the searched-provider labels; one label passes through.
 * At most two providers back a rail today — the join stays honest if a
 * third ever lands. */
function providerNames(shelf: Shelf): string {
  const labels = (shelf.providers ?? []).map(sourceLabel);
  if (labels.length === 0) return sourceLabel(shelf.source);
  if (labels.length === 1) return labels[0]!;
  return `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}`;
}

/** An empty rail names its cause and the matching next step, never a bare
 * "Nothing here yet": the source's empty answer names the provider, active
 * personal hidden tags name the filter and offer the review, a local
 * surface (requests) says what will fill it. */
function ShelfEmpty({ shelf }: { shelf: Shelf }) {
  const role = useSession().account.role;
  const isStaff = role === "admin" || role === "moderator";
  if (shelf.kind === "requests") {
    return (
      <EmptyPanel
        message={
          isStaff
            ? "No one has requested anything yet."
            : "You have not requested anything yet — titles you request will appear here."
        }
        action={
          <Link
            href="/?view=titles"
            prefetch={false}
            className="text-accent underline"
          >
            Browse titles
          </Link>
        }
      />
    );
  }
  if (shelf.kind === "library") {
    const label = sourceLabel(shelf.source);
    return (
      <EmptyPanel
        message={`${label} returned no recently added titles — new titles appear here once they are added to your ${label} library.`}
      />
    );
  }
  const names = providerNames(shelf);
  if ((shelf.hiddenTagCount ?? 0) > 0) {
    return (
      <EmptyPanel
        message={`Nothing to show — ${names} returned nothing, or your personal hidden tags removed every match.`}
        action={
          <button
            type="button"
            className="btn"
            onClick={() => window.dispatchEvent(new Event(OPEN_PREFERENCES))}
          >
            Review hidden tags
          </button>
        }
      />
    );
  }
  return <EmptyPanel message={`${names} returned nothing yet.`} />;
}

/** Where each source is fixed in Settings; Velvarr itself has no card. */
function settingsAnchor(
  source: "tpdb" | "stashdb" | "jellyfin" | "velvarr" | "prowlarr",
): string | null {
  if (source === "tpdb" || source === "stashdb")
    return `provider-heading-${source}`;
  if (source === "prowlarr") return "prowlarr-heading";
  return source === "jellyfin" ? "jellyfin-settings-title" : null;
}

/** A missing key is stated as a missing key and links its fix — never an
 * outage, never an empty catalog, never a retry that cannot help.
 * `consequence` states what the missing key costs on this surface. */
export function NotConfiguredLine({
  source,
  consequence,
}: {
  source: "tpdb" | "stashdb" | "jellyfin" | "velvarr" | "prowlarr";
  consequence: string;
}) {
  const isAdmin = useSession().account.role === "admin";
  return (
    <p className="discovery-setup-line text-sm text-muted">
      <span className="chip">Not configured</span>
      {source === "tpdb" || source === "stashdb"
        ? `${sourceLabel(source)} has no API key on this server`
        : `${sourceLabel(source)} is not connected on this server`}
      , so {consequence}: a missing{" "}
      {source === "tpdb" || source === "stashdb" ? "credential" : "setting"},
      not an outage.{" "}
      {isAdmin && settingsAnchor(source) ? (
        <Link
          className="discovery-setup-link"
          href={`/?view=settings#${settingsAnchor(source)}`}
          prefetch={false}
        >
          {source === "tpdb" || source === "stashdb"
            ? "Add the key in Settings"
            : "Connect it in Settings"}
          <Icon name="arrow-right" />
        </Link>
      ) : isAdmin ? (
        "Configure it in Settings."
      ) : (
        "Ask an administrator to set it up in Settings."
      )}
    </p>
  );
}

/** Per-source failures under a filled surface; partial success never reads
 * as complete. The chip names the state and the server's message names the
 * provider — one layout per row, the action inline after the message. A
 * proven rejection is fixed by a new key; anything else may pass, so it
 * gets a retry when the caller can reload. */
function SourceErrorNotes({
  errors,
  onRetry,
}: {
  errors: SourceError[];
  onRetry?: () => void;
}) {
  const isAdmin = useSession().account.role === "admin";
  return (
    <div
      className="panel discovery-source-notes text-sm text-muted"
      role="note"
    >
      {errors.map((e) =>
        NOT_CONFIGURED_CODES.includes(e.code) ? (
          <NotConfiguredLine
            key={e.provider}
            source={e.provider}
            consequence="its results are missing here"
          />
        ) : (
          <p key={e.provider} className="discovery-source-note">
            <span className="chip">
              {e.code === "upstream_auth" ? "Key rejected" : "Unavailable"}
            </span>
            {e.message}{" "}
            {e.code === "upstream_auth" ? (
              isAdmin ? (
                <Link
                  className="discovery-setup-link"
                  href={`/?view=settings#provider-heading-${e.provider}`}
                  prefetch={false}
                >
                  Replace the key in Settings
                  <Icon name="arrow-right" />
                </Link>
              ) : (
                "Ask an administrator to replace the key."
              )
            ) : (
              onRetry && (
                <button type="button" className="btn" onClick={onRetry}>
                  Retry
                </button>
              )
            )}
          </p>
        ),
      )}
    </div>
  );
}

/* ---------- Skeletons: same geometry as the final rail ---------- */

export function RailSkeleton({ count }: { count: number }) {
  return (
    <div className="discovery-rail" aria-hidden="true">
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className="discovery-tile discovery-tile-poster">
          <div className="skel w-full aspect-[2/3]" />
        </div>
      ))}
    </div>
  );
}

/* ---------- Rail plumbing: snap scroller + edge-aware Previous/Next ---------- */

/** Page the rail this header owns. Disabled state mirrors the real scroll
 * edges; scroll + ResizeObserver keep it honest while images load. */
function useRailNav(label: string, hasRail: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ start: true, end: true });

  const sync = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    // The rail carries its own inline padding so focus rings are not clipped,
    // and revealing a tile parks it a few pixels in — so "at the start" is a
    // slack of that padding, not an exact zero, or Previous reads enabled
    // while there is nothing behind it.
    const slack = parseFloat(getComputedStyle(el).paddingLeft) || 1;
    setEdges({
      start: el.scrollLeft <= slack,
      end: el.scrollLeft + el.clientWidth >= el.scrollWidth - slack,
    });
  }, []);

  useEffect(() => {
    sync();
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, [sync, hasRail]);

  const nudge = (dir: -1 | 1) => {
    const el = ref.current;
    if (!el) return;
    const reduce = window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    el.scrollBy({
      left: dir * el.clientWidth,
      behavior: reduce ? "auto" : "smooth",
    });
  };

  const nav = (
    <div className="discovery-rail-nav">
      <button
        type="button"
        className="discovery-scroll-button"
        aria-label={`Scroll ${label} back`}
        disabled={edges.start}
        onClick={() => nudge(-1)}
      >
        <Icon name="chevron-left" />
      </button>
      <button
        type="button"
        className="discovery-scroll-button"
        aria-label={`Scroll ${label} forward`}
        disabled={edges.end}
        onClick={() => nudge(1)}
      >
        <Icon name="chevron-right" />
      </button>
    </div>
  );

  return { ref, nav, onScroll: sync };
}

/** One mixed grid per facet: the tile's own provider side plus its resolved
 * counterpart, when one exists. `name` is a display label only — results are
 * keyed by the provider ids, so a forged label can never change them. The
 * link is the canonical browse shape: one studios entry carrying every known
 * provider id, or one typed tag selection carrying both provider UUIDs as
 * JSON. */
function FacetTile({ item }: { item: FacetItem }) {
  const studio = item.facet === "studio";
  // A studio rail shows brand marks; its portrait poster belongs to the hero,
  // and a facet with neither stays a plain name.
  const art = studio ? (item.logoUrl ?? item.imageUrl) : item.imageUrl;
  const params: Record<string, string> = {
    view: "titles",
    name: item.name,
  };
  if (studio) {
    // One studios entry carries both ids, so browse runs both sides at once.
    const entry: Record<string, string> = { name: item.name };
    entry[item.provider] = item.id;
    if (item.linked) entry[item.linked.provider] = item.linked.id;
    params.studios = JSON.stringify([entry]);
  } else {
    const sel: Record<string, string> = { name: item.name };
    sel[item.provider] = item.id;
    if (item.linked) sel[item.linked.provider] = item.linked.id;
    params.include = JSON.stringify([sel]);
  }
  return (
    <div className="discovery-tile discovery-tile-facet">
      <Link
        href={`/?${new URLSearchParams(params)}`}
        prefetch={false}
        className={`discovery-facet discovery-facet-${studio ? "studio" : "genre"}`}
        onClick={() => {
          // Seed both sides so chips and headings show names, not raw ids.
          seedFacetTile(item);
        }}
      >
        {art && (
          <ItemImage
            src={imgSrc(art)}
            srcSet={artSrcSet(art)}
            sizes="(max-width: 640px) 200px, 250px"
            name=""
            className={studio ? "discovery-studio-logo" : "discovery-facet-art"}
          />
        )}
        <span className="discovery-facet-name">{item.name}</span>
      </Link>
    </div>
  );
}

/* ---------- Shelf bodies ---------- */

/** Shared catalog cards, sized by the rail tile: portrait movies and square
 * performers, landscape scenes. */
function CatalogTile({
  item,
  onOpen,
}: {
  item: CatalogDetail;
  onOpen: (r: CatalogReference) => void;
}) {
  const kind = item.reference.kind;
  return (
    <div className="discovery-tile discovery-tile-poster">
      {kind === "scene" ? (
        <SceneCard item={item} onOpen={onOpen} />
      ) : kind === "performer" ? (
        <PerformerCard item={item} onOpen={onOpen} />
      ) : (
        <MovieCard item={item} onOpen={onOpen} />
      )}
    </div>
  );
}

/** The rail's last tile: pics of the next entries, which are NOT loaded
 * here — the link opens the shelf's browse view where they live. */
function MoreTile({ shelf }: { shelf: Shelf }) {
  if (!shelf.browse || !shelf.more?.length) return null;
  return (
    <div
      className={`discovery-tile discovery-tile-more discovery-tile-more-${shelf.kind}`}
    >
      <Link
        href={browseHref(shelf)}
        prefetch={false}
        className="discovery-more"
        aria-label={`See more of ${shelf.title}`}
      >
        {shelf.more.map((p, i) => (
          <MoreCell key={i} preview={p} />
        ))}
        <span className="discovery-more-veil" aria-hidden="true">
          <span className="discovery-more-go">
            <Icon name="arrow-right" />
          </span>
          <span className="discovery-more-label">See more</span>
        </span>
      </Link>
    </div>
  );
}

function MoreCell({ preview }: { preview: ShelfMorePreview }) {
  return preview.media ? (
    <RequestPreviewArt media={preview.media} />
  ) : (
    <ItemImage
      name={preview.name ?? ""}
      src={
        preview.imageUrl !== undefined ? imgSrc(preview.imageUrl) : undefined
      }
      srcSet={artSrcSet(preview.imageUrl)}
      sizes="(max-width: 640px) 99px, 124px"
      className="discovery-more-art"
    />
  );
}

/** Request previews resolve name/art through the shared summary cache,
 * exactly like a request tile does. */
function RequestPreviewArt({ media }: { media: MediaReference }) {
  const art = useCatalogSummary(media);
  return (
    <ItemImage
      name={art?.title ?? ""}
      src={art?.imageUrl !== undefined ? imgSrc(art.imageUrl) : undefined}
      srcSet={artSrcSet(art?.imageUrl)}
      sizes="164px"
      className="discovery-more-art"
    />
  );
}

/** Requester identity chip: Jellyfin avatar in front of the name, the initial
 *  when the image 404s (no upstream avatar) — never a broken image. Staff
 *  view other accounts through the staff avatar route; a requester-role
 *  viewer only ever sees their own name here, via their own avatar route. */
function RequesterAvatar({
  id,
  name,
  own,
}: {
  id: string;
  name: string;
  own: boolean;
}) {
  const [failed, setFailed] = useState(false);
  return (
    <span className="requester-avatar" aria-hidden="true">
      {failed ? (
        name.slice(0, 1).toUpperCase()
      ) : (
        <img
          src={own ? `/api/me/avatar?account=${id}` : `/api/users/${id}/avatar`}
          alt=""
          loading="lazy"
          onError={() => setFailed(true)}
        />
      )}
    </span>
  );
}

function RequestTile({
  item,
  onOpen,
}: {
  item: RequestListItem;
  onOpen: (r: CatalogReference) => void;
}) {
  const art = useCatalogSummary(item.media);
  const session = useSession();
  const availability = useAvailability(item.media);
  const acq = item.acquisition;
  // The chip is the truth, not the decision: a request whose title already
  // plays in the library reads "In library" here exactly as it does on the
  // library rail; an approval alone is only ever a single check. The one
  // ladder (lib/status) serves this tile and every card.
  const statusKind: CardStatusKind =
    statusOf({
      availability,
      acquisition: acq,
      myRequest: item.decision ? { decision: item.decision } : null,
    }) ?? "declined";
  const label = STATUS_LABELS[statusKind];
  const requester = item.requestedBy ?? session.account.name;

  return (
    <div className="discovery-tile discovery-request">
      <a
        href={detailHref(item.media)}
        className="discovery-request-card media-card"
        onClick={spaClick(() => onOpen(item.media))}
        aria-label={`${art?.title ?? item.media.id} — ${label}; open catalog details`}
      >
        {art?.imageUrl !== undefined && (
          <span
            aria-hidden="true"
            className="discovery-request-backdrop"
            style={{ backgroundImage: `url(${imgSrc(art.imageUrl, 200)})` }}
          />
        )}
        <span className="discovery-request-info">
          <span className="discovery-request-year">
            {art?.releaseDate?.slice(0, 4)}
          </span>
          <strong className="discovery-request-title">
            {art?.title ??
              `${item.media.provider} · ${item.media.kind} · ${item.media.id}`}
          </strong>
          <span className="discovery-request-by">
            <RequesterAvatar
              id={item.requestedById ?? session.account.id}
              name={requester}
              own={!item.requestedBy}
            />
            {requester}
          </span>
          <span className="state-badge" data-state={statusKind}>
            {label}
          </span>
        </span>
        <ItemImage
          name={art?.title ?? "·"}
          src={art ? imgSrc(art.imageUrl) : undefined}
          srcSet={artSrcSet(art?.imageUrl)}
          sizes="118px"
          className="discovery-request-poster"
        />
      </a>
    </div>
  );
}

/** Jellyfin tiles: the item image is already a same-origin /api/images path,
 * and the outward link appears only when playback is genuinely permitted;
 * otherwise the tile says so instead of implying availability. The art opens
 * the library item page — a Jellyfin item has no provider identity, so the
 * catalog detail page is not its destination, but a tile must still open
 * something. */
function LibraryTile({ item }: { item: LibraryItem }) {
  const setP = useParamsSetter();
  const mins =
    item.durationTicks != null && item.durationTicks > 0
      ? Math.round(item.durationTicks / 600000000)
      : null;
  return (
    <div className="discovery-tile discovery-tile-poster">
      <div className="discovery-art-card media-card">
        <a
          href={`/?view=library&item=${encodeURIComponent(item.id)}`}
          className="media-open"
          onClick={spaClick(() =>
            setP({ view: "library", item: item.id }, { push: true }),
          )}
          aria-label={`Open ${item.name}`}
        >
          <div className="discovery-art">
            <ItemImage name={item.name} src={item.image} />
            <CardTypeBadge kind={item.kind} />
            <CardStatusBadge status="available" title={item.name} />
          </div>
        </a>
        <div className="media-quick-overlay">
          <div className="media-quick-summary" aria-hidden="true">
            {item.year && <span>{item.year}</span>}
            <strong>{item.name}</strong>
            {item.overview ? (
              <p>{item.overview}</p>
            ) : (
              mins !== null && <p>{mins} min</p>
            )}
          </div>
          <div className="media-quick-action">
            {item.canPlay && item.watchUrl ? (
              <a
                className="btn btn-accent"
                href={item.watchUrl}
                target="_blank"
                rel="noreferrer"
                aria-label={`Watch ${item.name}`}
              >
                <Icon name="play" /> Watch
              </a>
            ) : (
              <span className="discovery-library-note">No playback access</span>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/* ---------- One shelf: header + body by kind ---------- */

/** Shared by ShelfSection and LazyShelf: the title (a browse link when the
 * shelf carries browse params) plus optional rail nav. One markup, one
 * styling contract. */
function ShelfHeader({
  title,
  browse,
  nav,
  aside,
}: {
  title: string;
  browse?: Shelf["browse"];
  nav?: ReactNode;
  aside?: ReactNode;
}) {
  return (
    <div className="discovery-shelf-head">
      <h3 className="discovery-shelf-title">
        {browse ? (
          <Link
            className="discovery-shelf-link"
            href={browseHref({ browse } as Shelf)}
            prefetch={false}
          >
            {title}
            <span className="discovery-browse-icon">
              <Icon name="arrow-right" />
            </span>
          </Link>
        ) : (
          title
        )}
      </h3>
      {aside}
      {nav}
    </div>
  );
}

function ShelfSection({
  shelf,
  busy,
  onRetry,
  onOpen,
}: {
  shelf: Shelf;
  busy: boolean;
  onRetry: () => void;
  onOpen: (r: CatalogReference) => void;
}) {
  /* One rail body per shelf kind; panel bodies (errors/empty) get none. */
  const catalogItems = shelf.items?.filter(
    (it): it is CatalogDetail => "reference" in it,
  );
  const libraryItems = shelf.items?.filter(
    (it): it is LibraryItem => "canPlay" in it,
  );
  const requestItems = shelf.items?.filter(
    (it): it is RequestListItem => "media" in it,
  );
  const facetItems = shelf.items?.filter(
    (it): it is FacetItem => "facet" in it,
  );

  const railLabel = `${shelf.title} rail`;
  /* Only rail bodies get Previous/Next; panel bodies (errors/empty) none. */
  const hasRail = !shelf.error && !!shelf.items && shelf.items.length > 0;
  const rail = useRailNav(railLabel, hasRail);

  let body: ReactNode;
  if (shelf.error) {
    if (busy) {
      // Retrying the page: keep the shelf slot reserved with its skeleton.
      body = <RailSkeleton count={6} />;
    } else if (NOT_CONFIGURED_CODES.includes(shelf.error.code)) {
      body = (
        <div className="discovery-shelf-body panel p-4">
          <NotConfiguredLine
            source={shelf.source}
            consequence="this shelf cannot be filled"
          />
        </div>
      );
    } else {
      body = (
        <ErrorPanel
          title={
            shelf.kind === "facets"
              ? `${shelf.title} unavailable` // velvarr-sourced: naming a provider would be a lie
              : `${sourceLabel(shelf.source)} is unavailable`
          }
          message={shelf.error.message}
          onRetry={onRetry}
        />
      );
    }
  } else if (!shelf.items || shelf.items.length === 0) {
    body = <ShelfEmpty shelf={shelf} />;
  } else {
    const tiles: ReactNode[] = [];
    if (shelf.kind === "facets") {
      for (const it of facetItems ?? [])
        tiles.push(<FacetTile key={`${it.provider}:${it.id}`} item={it} />);
    } else if (requestItems && requestItems.length > 0) {
      for (const r of requestItems)
        tiles.push(<RequestTile key={r.id} item={r} onOpen={onOpen} />);
    } else if (libraryItems && libraryItems.length > 0) {
      libraryItems.forEach((it, i) =>
        tiles.push(<LibraryTile key={`${shelf.id}-${i}`} item={it} />),
      );
    } else {
      // Mixed movies and scenes share one rail, so the key carries the
      // full provider identity — a TPDB movie and a StashDB scene never
      // collide on a bare id.
      for (const it of catalogItems ?? [])
        tiles.push(
          <CatalogTile
            key={`${it.reference.provider}:${it.reference.kind}:${it.reference.id}`}
            item={it}
            onOpen={onOpen}
          />,
        );
    }
    tiles.push(<MoreTile key={`${shelf.id}-more`} shelf={shelf} />);
    body = (
      <div
        ref={rail.ref}
        className="discovery-rail"
        aria-label={railLabel}
        tabIndex={0}
        onScroll={rail.onScroll}
      >
        {tiles}
      </div>
    );
  }

  return (
    <section className="discovery-shelf" aria-busy={busy || undefined}>
      <ShelfHeader
        title={shelf.title}
        browse={shelf.browse}
        nav={hasRail ? rail.nav : undefined}
      />
      {!shelf.error && (shelf.errors?.length ?? 0) > 0 && (
        <SourceErrorNotes errors={shelf.errors!} onRetry={onRetry} />
      )}
      {body}
    </section>
  );
}

/* ---------- The Prowlarr releases rail (PornoLab) ---------- */

/** How often, and how many times, the rail asks again while poster lookups
 * are still pending: the background fill trails the response, so a patient
 * window lets slow matches land within one page view. Bounded — each ask is
 * one rail reload, and the server's own gates bound the provider asks. */
const PENDING_RETRY_MS = 8000;
const PENDING_RETRY_MAX = 20;

/** The releases shelf: tiles through ReleaseTiles (one grab flow per rail),
 * and a bounded self-reload while poster or screenshot reads are still
 * pending — the shelf answers before its tiles' match and topic work does,
 * so the rail asks again instead of staying half-dressed. The header carries a search field that
 * queries the PornoLab indexer only and swaps the tiles for its results;
 * Clear or Escape puts the rail back. Errored shelves never reach this
 * section (LazyShelf routes them to ShelfSection). */
function PornolabSection({
  shelf,
  busy,
  onRetry,
  onOpen,
}: {
  shelf: Shelf;
  busy: boolean;
  onRetry: () => void;
  onOpen: (r: CatalogReference) => void;
}) {
  const [text, setText] = useState("");
  const [q, setQ] = useState("");
  const inputId = useId();
  const searching = q !== "";
  const search = useApiGet<PornolabSearchResponse>(
    searching ? `/api/discover/pornolab?q=${encodeURIComponent(q)}` : null,
    [q],
    { fresh: true },
  );
  // A stale answer never renders: the response echoes its query, and only
  // the one matching the committed query is shown.
  const result = searching && search.data?.query === q ? search.data : null;

  // Typing searches after a pause; Enter does not wait. Below the
  // two-character minimum the field returns to the rail, never an error.
  useEffect(() => {
    const t = text.trim();
    if (t === q || (t.length < RELEASE_QUERY_MIN && q === "")) return;
    const id = setTimeout(
      () => setQ(t.length >= RELEASE_QUERY_MIN ? t : ""),
      400,
    );
    return () => clearTimeout(id);
  }, [text, q]);

  const clear = () => {
    setText("");
    setQ("");
  };

  // The rail's grab hook reads /api/releases/requests with this array as
  // its fetch key (one read per item set; each read probes Transmission),
  // so the memo holds one array identity across the scroll and typing
  // re-renders this section serves. A new shelf or search answer is a new
  // identity and still re-reads server truth.
  const items = useMemo(
    () =>
      (searching ? (result?.items ?? []) : (shelf.items ?? [])).filter(
        (it): it is ReleaseTile => "release" in it,
      ),
    [searching, result, shelf.items],
  );
  const grabEnabled = searching
    ? result?.grabEnabled === true
    : shelf.grabEnabled === true;
  const pending = searching ? (result?.pending ?? 0) : (shelf.pending ?? 0);
  const imagePending = searching
    ? (result?.imagePending ?? 0)
    : (shelf.imagePending ?? 0);
  const posterErrors = searching
    ? (result?.posterErrors ?? [])
    : (shelf.posterErrors ?? []);
  const railLabel = `${shelf.title} rail`;
  const hasRail = items.length > 0;
  const rail = useRailNav(railLabel, hasRail);
  // A new search or the restore starts the rail at its first tile.
  useEffect(() => {
    rail.ref.current?.scrollTo?.({ left: 0 });
  }, [q, rail.ref]);

  // The retry budget belongs to one settled answer: a reload this effect
  // asked for lands as a new answer without resetting the count; any other
  // new answer (new query, restored rail) starts the budget over.
  const answer = searching ? result : shelf;
  const reload = searching ? search.reload : onRetry;
  const tries = useRef(0);
  const ownReload = useRef(false);
  // Settled reloads of the current answer. The pending note needs this
  // count in state: `busy` covers only the shelf fetch, so a render-time
  // read of `tries` would say "unfinished" while the last reload is still
  // in flight.
  const [reloadsUsed, setReloadsUsed] = useState(0);
  useEffect(() => {
    if (ownReload.current) {
      ownReload.current = false;
      setReloadsUsed((n) => n + 1);
    } else {
      tries.current = 0;
      setReloadsUsed(0);
    }
  }, [answer]);
  useEffect(() => {
    if (
      busy ||
      !releaseReloadDue(pending, imagePending) ||
      tries.current >= PENDING_RETRY_MAX ||
      answer === null
    )
      return;
    const timer = setTimeout(() => {
      ownReload.current = true;
      tries.current += 1;
      reload();
    }, PENDING_RETRY_MS);
    return () => clearTimeout(timer);
  }, [answer, busy, reload]);

  // Refresh: the server drops its cached verdicts that ended without a
  // poster, so this reload looks those releases up again. A failure says so
  // and leaves the rail as it is — a silent no-op would read as fixed.
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const refresh = async () => {
    setRefreshing(true);
    setRefreshError(null);
    try {
      await api<MatchRefreshResponse>("/api/releases/match-refresh", {
        method: "POST",
        body: "{}",
      });
    } catch (err) {
      setRefreshing(false);
      setRefreshError(messageOf(err));
      return;
    }
    // The retry budget belongs to the refreshed answer: start over.
    setRefreshing(false);
    tries.current = 0;
    reload();
  };

  const tooShort =
    text.trim().length > 0 && text.trim().length < RELEASE_QUERY_MIN;
  let body: ReactNode;
  if (searching && search.error !== null && result === null) {
    body = (
      <ErrorPanel
        title="PornoLab search unavailable"
        message={search.error}
        onRetry={search.reload}
      />
    );
  } else if (searching && result === null) {
    body = (
      <p className="discovery-release-note" role="status">
        Searching PornoLab…
      </p>
    );
  } else if (hasRail) {
    body = (
      <div
        ref={rail.ref}
        className="discovery-rail"
        aria-label={railLabel}
        tabIndex={0}
        onScroll={rail.onScroll}
      >
        <ReleaseTiles items={items} grabEnabled={grabEnabled} onOpen={onOpen} />
      </div>
    );
  } else if (searching) {
    body = (
      <p className="discovery-release-note" role="status">
        No PornoLab releases for “{q}”.
      </p>
    );
  } else {
    // Defensive: a releases shelf without items has no layout of its own
    // (the server answers null for empty), so keep the tiles container.
    // `items` is the memo's stable empty array here — a literal would give
    // the grab hook a new fetch key on every re-render.
    body = (
      <div ref={rail.ref} className="discovery-rail" aria-label={railLabel}>
        <ReleaseTiles items={items} grabEnabled={grabEnabled} onOpen={onOpen} />
      </div>
    );
  }

  return (
    <section
      className="discovery-shelf"
      aria-busy={busy || (searching && search.revalidating) || undefined}
    >
      <ShelfHeader
        title={shelf.title}
        nav={hasRail ? rail.nav : undefined}
        aside={
          <div className="discovery-release-tools">
            <form
              className="discovery-release-search"
              role="search"
              onSubmit={(e) => {
                e.preventDefault();
                const t = text.trim();
                setQ(t.length >= RELEASE_QUERY_MIN ? t : "");
              }}
            >
              <label htmlFor={inputId} className="sr-only">
                Search PornoLab releases
              </label>
              <input
                id={inputId}
                type="search"
                className="input"
                value={text}
                maxLength={RELEASE_QUERY_MAX}
                placeholder="Search PornoLab"
                autoComplete="off"
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape" && text !== "") {
                    e.preventDefault();
                    clear();
                  }
                }}
              />
              {text !== "" && (
                <button
                  type="button"
                  className="btn"
                  aria-label="Clear PornoLab search"
                  onClick={clear}
                >
                  <Icon name="close" />
                </button>
              )}
            </form>
            <button
              type="button"
              className="btn"
              onClick={() => void refresh()}
              disabled={refreshing}
              aria-label="Refresh PornoLab poster lookups"
            >
              {refreshing ? "Refreshing\u2026" : "Refresh"}
            </button>
          </div>
        }
      />
      {posterErrors.length > 0 && (
        <p className="discovery-release-note" role="status">
          {posterErrors.map(providerLabel).join(" and ")} lookups failed — some
          posters may be missing
        </p>
      )}
      {pending > 0 && (
        <p className="discovery-release-note" role="status">
          {reloadsUsed >= PENDING_RETRY_MAX
            ? `Poster lookup unfinished for ${pending} releases`
            : `Matching posters for ${pending} releases…`}
        </p>
      )}
      {refreshError !== null && (
        <p className="discovery-release-note" role="status">
          Refresh failed — {refreshError}
        </p>
      )}
      {pending === 0 && imagePending > 0 && (
        <p className="discovery-release-note" role="status">
          {reloadsUsed >= PENDING_RETRY_MAX
            ? `Screenshot lookup unfinished for ${imagePending} releases`
            : `Matching screenshots for ${imagePending} releases…`}
        </p>
      )}
      {tooShort && (
        <p className="discovery-release-note" role="note">
          Type at least {RELEASE_QUERY_MIN} characters to search.
        </p>
      )}
      {body}
    </section>
  );
}

/* ---------- Lazy per-slider loading ---------- */

/** True once the element comes near the viewport; latches (never flips back)
 * so a shelf that loaded stays fetched while the user scrolls past. */
const NEAR_VIEW_ROOT_MARGIN = "300px";

function useNearView<T extends HTMLElement>(): [
  React.RefObject<T | null>,
  boolean,
] {
  const ref = useRef<T | null>(null);
  const [near, setNear] = useState(false);

  useEffect(() => {
    if (near || typeof IntersectionObserver === "undefined") {
      // No IO support: fetch immediately rather than never.
      setNear(true);
      return;
    }
    const el = ref.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setNear(true);
          io.disconnect();
        }
      },
      { rootMargin: NEAR_VIEW_ROOT_MARGIN },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [near]);

  return [ref, near];
}

/** One slider: the stub renders its header immediately, the body fetches
 * `/api/discover/shelf` only when scrolled near. Each slider owns its
 * skeleton, its busy state, and its retry — nothing blocks on the slowest
 * shelf, and a shelf that fails names itself without taking the page down. */
function LazyShelf({
  stub,
  tick,
  onOpen,
}: {
  stub: Shelf;
  tick: number;
  onOpen: (r: CatalogReference) => void;
}) {
  const [ref, near] = useNearView<HTMLElement>();
  const url = near
    ? `/api/discover/shelf?id=${encodeURIComponent(stub.id)}`
    : null;
  const { data, error, err, revalidating, reload } = useApiGet<{
    shelf: Shelf | null;
  }>(url, [stub.id, tick]);

  // Server says the shelf is empty for this account (empty followed
  // filmography): render nothing, as the composed page did.
  if (data && data.shelf === null) return null;

  if (data?.shelf) {
    // The releases shelf carries its own grab flow and pending-retry body;
    // every other kind keeps the generic section.
    if (data.shelf.kind === "releases" && !data.shelf.error) {
      return (
        <PornolabSection
          shelf={data.shelf}
          busy={revalidating}
          onRetry={reload}
          onOpen={onOpen}
        />
      );
    }
    return (
      <ShelfSection
        shelf={data.shelf}
        busy={revalidating}
        onRetry={reload}
        onOpen={onOpen}
      />
    );
  }

  if ((error || err) && !data?.shelf) {
    return (
      <section className="discovery-shelf">
        <ShelfHeader title={stub.title} browse={stub.browse} />
        <ErrorPanel
          title={`${stub.title} is unavailable`}
          message={error ?? err!.message}
          onRetry={reload}
        />
      </section>
    );
  }

  return (
    <section
      ref={ref}
      className="discovery-shelf"
      aria-busy={near || undefined}
    >
      <ShelfHeader title={stub.title} browse={stub.browse} />
      <RailSkeleton count={5} />
    </section>
  );
}

/* ---------- The discover homepage ---------- */

interface FacetDirectory {
  kind: string;
  tiles: FacetItem[];
  errors: { provider: "tpdb" | "stashdb"; code: string; message: string }[];
}

/** The Genres/Studios overview behind the shelf headline arrows: the same
 * facet tiles at directory size. A side that failed (StashDB refuses
 * empty-term tag searches on some tiers) is named — never a fabricated
 * list; the studios page states its real breadth (recent releases). */
export function FacetsView() {
  const params = useSearchParams();
  const kind = params.get("kind") === "studios" ? "studios" : "genres";
  const title = kind === "studios" ? "Studios" : "Genres";
  const { data, error, err, loading, reload } = useApiGet<FacetDirectory>(
    `/api/discovery/facets?kind=${kind}`,
    [kind],
  );
  if (loading && !data) {
    return (
      <section aria-label={title} aria-busy="true">
        <RailSkeleton count={6} />
        <RailSkeleton count={6} />
      </section>
    );
  }
  if ((error || err) && !data) {
    return (
      <section aria-label={title}>
        <ErrorPanel
          title={`${title} are unavailable`}
          message={error ?? err!.message}
          onRetry={reload}
        />
      </section>
    );
  }
  if (!data) return null;
  return (
    <section aria-label={title}>
      <header className="page-heading">
        <div>
          <h2 className="page-title">{title}</h2>
          {kind === "studios" && (
            <p className="text-sm text-muted">
              Studios in recent releases — no provider publishes a full studio
              directory.
            </p>
          )}
        </div>
      </header>
      {data.errors.length > 0 && (
        <SourceErrorNotes errors={data.errors} onRetry={reload} />
      )}
      {data.tiles.length === 0 ? (
        // Rule 27: an empty directory explains its real limit (providers
        // list only what a search returns) and offers the next step.
        <p className="cat-note">
          Nothing to list yet — the providers returned no {kind}.{" "}
          <Link
            href="/?view=titles"
            prefetch={false}
            className="discovery-setup-link"
          >
            Browse titles to search instead
          </Link>
        </p>
      ) : (
        <div className="discovery-facet-grid">
          {data.tiles.map((item) => (
            <FacetTile
              key={`${item.provider}:${item.facet}:${item.id}`}
              item={item}
            />
          ))}
        </div>
      )}
    </section>
  );
}

export function DiscoverShelves() {
  const setP = useParamsSetter();
  // The page fetches STUBS only — the server answers in one cheap local read
  // (saved order over present shelves), no upstream fetches. Each slider
  // builds its own items through /api/discover/shelf when it scrolls near,
  // so one slow provider cannot hold the whole page.
  // The stub list still rides useApiGet's per-tab cache: cleared on sign-out
  // and on any 401, and revalidated on every mount, so no snapshot outlives
  // its account.
  const [tick, setTick] = useState(0);
  const {
    data: page,
    error,
    loading,
    reload,
  } = useApiGet<DiscoverPage>("/api/discover", [tick]);

  // Preference changes (hidden tags, shelf order, follows) land as this
  // event; the saved ORDER lives in the stub list, so the stubs refetch —
  // and every mounted slider refetches through its own tick dep.
  useEffect(() => {
    const bump = () => setTick((t) => t + 1);
    window.addEventListener(PREFERENCES_CHANGED, bump);
    return () => window.removeEventListener(PREFERENCES_CHANGED, bump);
  }, []);

  // Catalog cards open the detail over the matching surface view; the
  // destination view mounts the shared detail for provider+kind+id.
  // Surface/detail transitions push a history entry so Back returns here.
  const openDetail = useCallback(
    (r: CatalogReference) => setP(detailParams(r), { push: true }),
    [setP],
  );

  if (loading && !page) {
    return (
      <section aria-label="Discover" aria-busy="true">
        <RailSkeleton count={5} />
        <RailSkeleton count={5} />
        <RailSkeleton count={6} />
        <RailSkeleton count={5} />
        <RailSkeleton count={5} />
      </section>
    );
  }
  if (error && !page) {
    return (
      <section aria-label="Discover">
        <ErrorPanel
          title="Discover is unavailable"
          message={error}
          onRetry={reload}
        />
      </section>
    );
  }
  if (!page) return null;
  return (
    <section aria-label="Discover">
      {/* A failed reload keeps the loaded stubs by design (useApiGet only
          drops cache-hit data); the panel says they are stale instead of
          reading as current. */}
      {error !== null && (
        <ErrorPanel
          title="Could not refresh Discover"
          message={error}
          onRetry={reload}
        />
      )}
      {/* The server's stub order IS the composition — it resolves each
          account's saved order (personal content preferences) over the
          default, and only shelves present in this response are rendered.
          The API is authoritative: no client re-sort, no preferences fetch
          here. Each slider loads and fails on its own (LazyShelf). */}
      {page.shelves.map((stub) => (
        <LazyShelf key={stub.id} stub={stub} tick={tick} onOpen={openDetail} />
      ))}
    </section>
  );
}
