// Velvarr shared records: the vocabulary both the client and the server use.
// Mostly plain records; the few functions here are choke points that must give
// the same answer on both sides (deliverability).

import type { ReleaseView } from "./releases.ts";

export type Role = "admin" | "moderator" | "requester";

export type CatalogProvider = "tpdb" | "stashdb";

export type MediaKind = "movie" | "scene";

export type CatalogKind = MediaKind | "performer" | "studio";

/** The one catalog year range. Every entry point — the Browse year box, the
 * catalog-search route, the browse query parser — and the provider adapter
 * agree on it: TPDB filters `year` natively only inside this band, so a year
 * outside it is refused at the door, never dropped into an unfiltered
 * search. */
export const CATALOG_YEAR_MIN = 1900;
export const CATALOG_YEAR_MAX = 2100;

/** Generation marker for provider-artwork variants. artwork-store names the
 * on-disk copies `<hash>-<w>c.webp`, the image proxy ETags them
 * `"hash-<w>c"`, and catalogImageUrl appends it as `&v=`. Variant bytes for
 * one (source, width) can change only when this marker moves with them:
 * bytes that change under an unchanged URL and ETag stay in every browser's
 * immutable cache until eviction (VELV-207). */
export const ARTWORK_VARIANT = "c";

/** The same-origin tile URL for a provider image at an optional width rung.
 * The server ignores `v`; it exists so the browser cache key changes
 * together with the variant bytes. No width means no marker: without `w`
 * the proxy serves the untouched source with per-fetch revalidation, and
 * those bytes never depend on the variant recipe. */
export function catalogImageUrl(url: string, w?: number): string {
  const width = w !== undefined ? `&w=${w}&v=${ARTWORK_VARIANT}` : "";
  return `/api/catalog/image?url=${encodeURIComponent(url)}${width}`;
}

/** The width ladder the image proxy generates (VELV-172); the server never
 * upscales, so a narrower source serves its original bytes unchanged. */
export const ARTWORK_WIDTHS = [200, 400, 600] as const;

export type ArtworkWidth = (typeof ARTWORK_WIDTHS)[number];

/** True root-relative path: starts with "/" but is not scheme-relative
 * ("//host", "/\host" names a foreign origin). imgSrc and artSrcSet share
 * it, so the two never classify one URL differently. */
function isRootRelative(url: string): boolean {
  return url.startsWith("/") && !/^\/[/\\]/.test(url);
}

/** Provider artwork may only reach the DOM through the same-origin proxy.
 * Root-relative paths (Jellyfin's /api/images) are already same-origin, so
 * they pass through unwrapped — the proxy only takes provider hosts. A
 * scheme-relative URL takes the proxy like any remote URL, and the proxy's
 * host check rejects it there. */
export function imgSrc(
  url: string | undefined,
  w?: ArtworkWidth,
): string | undefined {
  if (!url) return undefined;
  if (isRootRelative(url)) return url;
  return catalogImageUrl(url, w);
}

/** srcset over the proxy's width ladder for one provider URL. Undefined for
 * root-relative paths, which have no proxy variants to pick from. */
export function artSrcSet(url: string | undefined): string | undefined {
  if (!url || isRootRelative(url)) return undefined;
  return ARTWORK_WIDTHS.map((w) => `${imgSrc(url, w)} ${w}w`).join(", ");
}

/** True when the given referrer URL names the given origin. Compared as
 * parsed origins, not a substring: a referrer of
 * `https://app.example.evil.example` prefix-matches `https://app.example`
 * (CodeQL's incomplete-url-substring-sanitization class). An empty or
 * unparseable referrer counts as foreign. */
export function referrerIsSameOrigin(
  referrer: string,
  origin: string,
): boolean {
  try {
    return new URL(referrer).origin === origin;
  } catch {
    return false;
  }
}

/** Whether this document has navigated in-app at least once. Set on every
 * app-owned history push — useParamsSetter's push branch is the single
 * funnel (detail opens, nav links, search, filter commits); replaces never
 * set it, so a deep-link normalization still leaves Back to exit the app.
 * This flag is the FALLBACK signal only: it is document-wide, so it cannot
 * see history position (after in-app pushes, Back to the initial deep-linked
 * entry would still read true) and it resets on reload. Used only where the
 * Navigation API is unavailable. */
let appNavigatedInDocument = false;

export function markAppNavigation(): void {
  appNavigatedInDocument = true;
}

export function appNavigated(): boolean {
  return appNavigatedInDocument;
}

/** Position evidence for the Back control, read from the Navigation API.
 * `previousSameDocument` answers the real question — does history.back()
 * reach an entry of this app document? — per history position, and it
 * survives a reload (session entries persist across one). `available: true`
 * means the API answered, even when no earlier entry exists; only then may
 * the caller trust the answer over the fallback flag. Structural types: the
 * DOM lib here may not carry the Navigation API. */
export type NavigationBackEvidence =
  { available: true; previousSameDocument: boolean } | { available: false };

export function navigationBackEvidence(): NavigationBackEvidence {
  if (typeof window === "undefined") return { available: false };
  // Structural cast, named: this DOM lib may not declare the Navigation API.
  const nav = (
    window as {
      navigation?: {
        currentEntry?: { index?: number };
        entries?: () => { sameDocument?: boolean }[];
      };
    }
  ).navigation;
  if (!nav || typeof nav.entries !== "function" || !nav.currentEntry)
    return { available: false };
  const index = nav.currentEntry.index;
  const previous =
    typeof index === "number" && index > 0
      ? nav.entries()[index - 1]
      : undefined;
  return {
    available: true,
    previousSameDocument: previous?.sameDocument === true,
  };
}

/** The Back control shows when history.back() plausibly stays in the app:
 * the previous session entry belongs to this document (position-aware,
 * reload-safe), or this document was plainly loaded from a same-origin URL
 * (a full-page navigation from the app itself — the load-time referrer;
 * a reload only repeats the load-time referrer, so a deep-linked session's
 * reload never qualifies through it). Where the Navigation API is absent,
 * fall back to the in-app push flag, whose two limits (position-blind,
 * reload-reset) the flag's own comment names. Pure so every branch stays
 * testable; the live read is
 * `backControlVisible(navigationBackEvidence(), appNavigated(), document.referrer, location.origin)`. */
export function backControlVisible(
  navigation: NavigationBackEvidence,
  inAppPushed: boolean,
  referrer: string,
  origin: string,
): boolean {
  const sameOriginReferrer = referrerIsSameOrigin(referrer, origin);
  if (navigation.available)
    return navigation.previousSameDocument || sameOriginReferrer;
  return inAppPushed || sameOriginReferrer;
}

/** Tags are labels, not entities: exact folded-label equality can pair them.
 * Never use this to infer performer or studio identity. */
export function normalizeFacetName(value: string): string {
  return value
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]/g, "");
}

/** Word tokens for LOCAL FILTRATION only (personal hidden tags, search-time
 * excludes): lowercase, NFKD, every non-alphanumeric run is a separator,
 * empty tokens dropped. Never for identity/pairing/dedupe — those keep
 * normalizeFacetName, where separators vanish so "a b" and "ab" stay one
 * label. */
// Stryker disable Regex -- single-char split only inserts empty tokens; the filter below drops them
export function facetTokens(value: string): string[] {
  return value
    .toLowerCase()
    .normalize("NFKD")
    .split(/[^a-z0-9]+/)
    .filter((t) => t !== "");
}
// Stryker restore Regex

/** One entry per normalized tag label across the given per-side count lists
 * (e.g. the two provider sides of a performer's page): the first-seen
 * spelling wins, counts sum, order is count desc then name. Provider ids
 * ride along: a label seen on both sides keeps both ids, so the merged row
 * is a valid browse include selection. The same normalized-name pairing as
 * tagCounterpart — a tag is its name — and never applied to performers or
 * studios, which are entities, not labels. */
export function mergeTagCounts(
  lists: (CatalogTagSelection & { count: number })[][],
): (CatalogTagSelection & { count: number })[] {
  const merged = new Map<string, CatalogTagSelection & { count: number }>();
  for (const list of lists) {
    for (const entry of list) {
      const key = normalizeFacetName(entry.name);
      const seen = merged.get(key);
      if (seen === undefined) merged.set(key, { ...entry });
      else {
        seen.count += entry.count;
        // Assign only defined ids: `??=` would still write undefined and
        // forge own keys the wire never carried.
        if (entry.tpdb !== undefined) seen.tpdb ??= entry.tpdb;
        if (entry.stashdb !== undefined) seen.stashdb ??= entry.stashdb;
      }
    }
  }
  return [...merged.values()].sort((a, b) =>
    a.count !== b.count ? b.count - a.count : a.name < b.name ? -1 : 1,
  );
}

/** Where a performer-page tag chip's browse jump must land. With a linked
 * performer on the other provider, the jump is a union: both of her ids
 * ride (primary `id` plus `counterpart`) and browse lands on All — her TPDB
 * movies plus her StashDB scenes in one page. No side can lie: a side whose
 * include tag has no exact-label counterpart at all self-disqualifies
 * server-side (`includeIdsForSide` resolves labels via `tagCounterpart`,
 * exact normalized name); a uuid-less counterpart row filters locally with
 * approximate totals instead of disqualifying. Without a linked counterpart
 * the old single-side rules
 * stand: an own-side tag keeps the page performer; an other-side tag would
 * land on a provably empty page (a TPDB performer query never runs the
 * scene side), so it travels as a bare tag filter. */
export type TagJump = {
  param: "performerTpdb" | "performerStashdb" | "include";
  provider: CatalogProvider;
  id?: string;
  /** Only with a performer param: her id on the other provider, so browse
   * runs both sides of her filmography at once. */
  counterpart?: { param: "performerTpdb" | "performerStashdb"; id: string };
};

export function performerTagJump(
  reference: CatalogReference,
  linked: CatalogReference | undefined,
  tag: CatalogTagSelection,
): TagJump {
  const own = reference.provider;
  const other: CatalogProvider = own === "tpdb" ? "stashdb" : "tpdb";
  if (
    linked !== undefined &&
    linked.kind === "performer" &&
    linked.provider === other
  ) {
    const ownParam = own === "tpdb" ? "performerTpdb" : "performerStashdb";
    return {
      param: ownParam,
      provider: own,
      id: reference.id,
      counterpart: {
        param: other === "tpdb" ? "performerTpdb" : "performerStashdb",
        id: linked.id,
      },
    };
  }
  if ((own === "tpdb" ? tag.tpdb : tag.stashdb) !== undefined) {
    return {
      param: own === "tpdb" ? "performerTpdb" : "performerStashdb",
      provider: own,
      id: reference.id,
    };
  }
  return { param: "include", provider: other };
}

/** Whether a tag chip may ride a browse include at all: every provider id it
 * carries must be a real UUID, mirroring the server's tag-selection
 * validation. TPDB sometimes emits numeric-string tag ids its filter layer
 * rejects with 400 — such chips render as plain text, as in catalog-detail. */
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isBrowseableTagSelection(t: CatalogTagSelection): boolean {
  return (
    (t.tpdb === undefined || UUID_RE.test(t.tpdb)) &&
    (t.stashdb === undefined || UUID_RE.test(t.stashdb))
  );
}

/** Provider-scoped external identity. `id` is the provider's external UUID,
 * never the application-owned catalog record id. */
export type CatalogReference = {
  provider: CatalogProvider;
  kind: CatalogKind;
  id: string;
};

/** CatalogReference narrowed to requestable media. */
export type MediaReference = {
  provider: CatalogProvider;
  kind: MediaKind;
  id: string;
};

/** Whisparr routes exactly one metadata source per item type: TPDB for
 * movies, StashDB for scenes. A TPDB scene has no lookup path upstream
 * (`/api/v3/movie/lookup/tpdb` is the movie endpoint, and `term=stash:<id>`
 * only matches StashDB ids), so it can be browsed but never acquired.
 * Checked before a request is filed, not discovered by a worker an hour
 * later. */
export function isDeliverableMedia(ref: {
  provider: CatalogProvider;
  kind: CatalogKind;
}): boolean {
  return (
    (ref.kind === "movie" && ref.provider === "tpdb") ||
    (ref.kind === "scene" && ref.provider === "stashdb")
  );
}

export const UNDELIVERABLE_REASON =
  "Whisparr can acquire TPDB movies and StashDB scenes only — it has no metadata source for this identity.";

export type ExternalLink = { url: string; label?: string };

export type CatalogCredit = {
  /** Performer reference. */
  reference: CatalogReference;
  name: string;
  imageUrl?: string;
  links?: ExternalLink[];
};

/** Biography facts a provider publishes about a person (performer detail).
 * Absent fields are unknown at the source — never faked. Enum labels arrive
 * humanised ("Transgender female"); ints stay in the provider's unit: height
 * in cm, stash-box band/waist/hip in inches (band is the US bra band
 * number), rendered as stash-box shows them ("34DD-24-36"). */
export type CatalogPerson = {
  gender?: string;
  /** ISO calendar date (YYYY-MM-DD); stash-box pads unknown day/month, so
   * `birthDateAccuracy` names the parts the provider vouches for. */
  birthDate?: string;
  birthDateAccuracy?: "day" | "month" | "year";
  /** Same shape and accuracy rule as the birth date; absent while alive or
   * unknown — never inferred. */
  deathDate?: string;
  deathDateAccuracy?: "day" | "month" | "year";
  /** TPDB: free text as published ("Columbus, OH, USA"). */
  birthplace?: string;
  /** TPDB: as published ("American"). */
  nationality?: string;
  /** TPDB: kilograms, parsed from "72kg"; any other unit is dropped. */
  weightKg?: number;
  /** TPDB: the measurements string as published ("34D-24-36"), shown only
   * when the structured stash-box triple is absent. */
  measurementsText?: string;
  country?: string;
  ethnicity?: string;
  eyeColor?: string;
  hairColor?: string;
  heightCm?: number;
  cupSize?: string;
  /** StashDB band size in inches (US bra band number, stash-box range 28-56). */
  bandSize?: number;
  waistIn?: number;
  hipIn?: number;
  breastType?: string;
  careerStartYear?: number;
  careerEndYear?: number;
  tattoos?: string[];
  piercings?: string[];
};

/** Full provider detail for one catalog entity. Ephemerally valuable; only a
 * minimal summary is persisted (see CatalogRecord). */
export type CatalogDetail = {
  reference: CatalogReference;
  title: string;
  description?: string;
  /** ISO calendar date (YYYY-MM-DD) when the provider supplies one. */
  releaseDate?: string;
  durationSeconds?: number;
  imageUrl?: string;
  /** Studio records only: the studio's own wide brand mark, which the
   * provider publishes separately from the portrait `imageUrl` poster. A
   * logo rail shows this; a hero poster shows `imageUrl`. Absent when the
   * provider supplies none — never the poster under another name. */
  logoUrl?: string;
  studio?: { name: string; reference?: CatalogReference };
  credits: CatalogCredit[];
  /** Provider-native tags: the provider's own IDs and names. */
  tags: { id: string; name: string }[];
  related: CatalogReference[];
  links: ExternalLink[];
  aliases: string[];
  /** Person biography facts, when the provider publishes them for this
   * entity (performers). Absent when it supplies none. */
  person?: CatalogPerson;
  sourceUrl?: string;
  /** TPDB movie detail only: ids merged into this record inside Velvarr.
   * Present when the list is non-empty — never an empty array. */
  mergedFromIds?: string[];
};

/** Application-owned durable catalog summary. `id` is a Velvarr UUID, distinct
 * from any external UUID; holds title/reference/history, not a provider mirror. */
export type CatalogRecord = {
  id: string;
  reference: CatalogReference;
  title: string;
  /** Unix milliseconds. */
  createdAt: number;
  updatedAt: number;
};

/** One account's performer follow. `name`/`imageUrl` are snapshots taken at
 * follow time: a rename or new photo upstream does not silently rewrite
 * history. */
export type PerformerFollow = {
  id: string; // app-owned uuid
  reference: CatalogReference; // kind is always "performer"
  name: string; // snapshot taken at follow time
  imageUrl: string | null; // snapshot taken at follow time
  createdAt: number; // unix ms
  /** The same performer's row on the other provider, when the providers
   * published an explicit link between them. Following one follows both, so
   * the pair is one identity: either side answers "are you following her",
   * and unfollowing either drops both. */
  linked: CatalogReference | null;
};

/** POST /api/follows 201: the stored follow beside the counterpart lookup's
 * named failure when the pairing is unknown (outage, not configured, bad
 * payload). The follow itself survives a lookup outage; `errors` names the
 * source that failed, so the UI can say "pairing unknown, try Merge"
 * instead of reading the outage as "the providers published no link". */
export type FollowResponse = {
  follow: PerformerFollow;
  errors?: SourceError[];
};

/** One provider tag a user picked by its real published label. Ids are the
 * provider's own UUIDs; at least one must be present. */
export type CatalogTagSelection = {
  name: string;
  tpdb?: string;
  stashdb?: string;
};

/** One performer or studio entry of a multi-entity browse filter
 * (`performers` / `studios`). Shape mirrors CatalogTagSelection with the
 * label optional: a chip carries a name when the writer knew it, and code
 * never matches on it — only the provider ids decide. At least one id is
 * required; a TPDB studio id may also be a site slug. */
export type BrowseEntity = {
  name?: string;
  tpdb?: string;
  stashdb?: string;
};

/** Why a browse source skipped or narrowed a filter: a muted note beside
 * the grid, never an error and never total-hiding. `entries` holds the
 * affected entries exactly as the request sent them. */
export type BrowseNotice = {
  provider: CatalogProvider;
  kind: "performer" | "studio";
  /** not_searched: the source runs nothing for this filter.
   * not_included: the source runs but cannot include these entries. */
  code: "not_searched" | "not_included";
  entries: BrowseEntity[];
};

/** The Discover carousels in their default display order. Shared vocabulary:
 * the server orders present shelves by the saved per-account order, the UI
 * renders titles from here, and storage validates saved ids against it. */
export const DISCOVER_SHELVES = [
  { id: "new-releases", title: "New releases" },
  { id: "trending", title: "Trending" },
  { id: "jellyfin-recent", title: "Recently added" },
  { id: "velvarr-requests", title: "Recent requests" },
  { id: "studios", title: "Studios" },
  { id: "genres", title: "Genres" },
  { id: "followed-titles", title: "From performers you follow" },
  { id: "pornolab", title: "PornoLab" },
] as const;

export type DiscoverShelfId = (typeof DISCOVER_SHELVES)[number]["id"];

/** One account's personal content preferences. Hidden tags remove matching
 * titles from that account's discovery views only; never an authorization.
 * discoverOrder is stored as the subset the user pinned ([] = default
 * order); readers always get the full effective order, omitted shelves
 * appended in default position. */
export type ContentPreferences = {
  hiddenTags: CatalogTagSelection[];
  discoverOrder: DiscoverShelfId[];
};

export type RequestDecision = "pending" | "approved" | "declined" | "cancelled";

/** One user's durable intent. Independent of acquisition and playback state. */
export type RequestRecord = {
  id: string;
  accountId: string;
  media: MediaReference;
  decision: RequestDecision;
  /** Unix milliseconds. */
  createdAt: number;
  decidedAt: number | null;
};

export type RequestAcquisition = {
  state: AcquisitionState;
  lastError: string | null;
  updatedAt: number;
  observationStale: boolean;
  monitored: boolean | null;
  progress: AcquisitionProgress | null;
};

/** GET /api/requests row: the record plus the facts only that list carries. */
export type RequestListItem = RequestRecord & {
  /** Display name of the requesting account; present only for staff viewers. */
  requestedBy?: string;
  /** The requester's account id, same staff-only visibility: the staff avatar
   *  route is keyed by it. */
  requestedById?: string;
  acquisition?: RequestAcquisition | null;
};

/** GET /api/requests: one keyset page, newest first by the chosen sort.
 * `nextCursor` continues the same filters and sort; null on the last page.
 * `pendingApprovals` counts every pending request the viewer may decide,
 * across all pages (the sidebar badge). */
export type RequestListResponse = {
  requests: RequestListItem[];
  nextCursor: string | null;
  pendingApprovals: number;
};

/** The cross-provider identity the providers themselves publish — an object
 * carrying at most one of linked / unlinkedReason (construction sites set
 * exactly one). Never a name match. */
export type CrossProviderLink = {
  linked?: CatalogReference;
  unlinkedReason?: string;
  /** Set only when the lookup itself failed (outage, not configured, bad
   * payload): `unlinkedReason` is then the lookup's best-effort verdict, not
   * a confirmed absence, and the error names the provider that failed.
   * Omitted on a lookup that finished. */
  failure?: SourceError;
};

/** GET /api/catalog/{provider}/{kind}/{id}: the provider detail, the published
 * cross-provider link, the persisted summary, the viewer's own live request
 * intent, and the identity's shared acquisition state. One envelope for the
 * catalog detail page, the performer page and the request cards. */
export type CatalogDetailResponse = {
  detail: CatalogDetail & {
    /** StashDB studio detail only: provider-supplied child-studio count
     * (omitted when the provider supplies none — never defaulted to 0). */
    childStudioCount?: number;
  };
  link: CrossProviderLink;
  catalogRecord: CatalogRecord;
  myRequest: Pick<
    RequestRecord,
    "id" | "decision" | "createdAt" | "decidedAt"
  > | null;
  acquisition: RequestAcquisition | null;
};

/** One source's partial failure inside an otherwise successful response. */
export type SourceError = {
  provider: CatalogProvider;
  code: string;
  message: string;
};

/** One compared fact behind a performer match suggestion. `points` is its
 * signed share of the score; a signal exists only when both records publish
 * the field. */
export type PerformerMatchSignal = {
  key:
    | "linksBack"
    | "profileLink"
    | "name"
    | "birthDate"
    | "deathDate"
    | "gender"
    | "height"
    | "eyeColor"
    | "hairColor"
    | "ethnicity"
    | "careerStart"
    | "cupSize";
  verdict: "match" | "conflict";
  label: string;
  points: number;
};

/** A probable record of the same performer on the other provider. Never a
 * link: the user confirms each merge. */
export type PerformerMatchSuggestion = {
  reference: CatalogReference;
  title: string;
  imageUrl?: string;
  aliases: string[];
  /** 0..100 */
  score: number;
  confidence: "high" | "medium" | "low";
  signals: PerformerMatchSignal[];
};

/** GET /api/catalog/:provider/performer/:id/matches — a bounded name search,
 * not a complete scan of the other provider. */
export type PerformerMatchesResponse = {
  suggestions: PerformerMatchSuggestion[];
  searched: string[];
  incomplete: string[];
  errors: SourceError[];
};

export type DuplicateMovieMatch = {
  reference: CatalogReference;
  title: string;
  releaseDate?: string;
  durationSeconds?: number;
  studio?: string;
  tpdbUrl: string;
  rules: Array<"hash" | "metadata">;
  evidence: {
    sharedHashes?: { type: "OSHASH" | "PHASH"; hash: string }[];
    sharedPerformerIds?: string[];
    tagOverlap?: number;
    posterDistance?: number;
  };
  /** Present when the candidate is already merged away inside Velvarr: the
   * id of the record it merged into. The pair stays visible for undo. */
  mergedInto?: string;
  /** Present when Velvarr already submitted a TPDB merge for this pair, in
   * either direction. `sourceId` is the record that merges away on TPDB.
   * `state` says what the submission knows: "confirmed" when TPDB
   * acknowledged the merge, "unknown" when the form POST left without
   * TPDB's answer — both keep the form locked. Velvarr cannot read TPDB's
   * moderation state. */
  tpdbMerge?: {
    sourceId: string;
    submittedAt: number;
    message: string | null;
    state: "confirmed" | "unknown";
  };
};

/** A bounded check, not a complete scan of the TPDB catalog. */
export type DuplicateMoviesResponse = {
  selfUrl: string;
  matches: DuplicateMovieMatch[];
  incomplete: string[];
  errors: SourceError[];
};

/** POST /api/catalog/tpdb/movie/:id/duplicates/merge — the viewed record
 * (source) merges into `target` on TPDB. `message` is TPDB's own success
 * text, or null when TPDB accepted the form without one. */
export type TpdbMergeRequest = { target: string; notes: string };
export type TpdbMergeResponse = { message: string | null };

/** A shelf that could not be built at all: no items key, only the error. */
export type ShelfError = { code: string; message: string };

/** One tile of a unified Studios/Genres rail. `provider`+`id` are native to
 * the snapshot side the tile came from — the grid a tile opens queries each
 * side with its own id, so one rail mixes TPDB movies and StashDB scenes.
 * `linked` is the counterpart on the other provider, present only when it
 * genuinely resolved: a studio link the providers themselves published, or
 * exact normalized-name tag equality (a label matched to a label — the one
 * documented deterministic pairing, never a name guess). */
export interface FacetItem {
  facet: "studio" | "tag";
  provider: CatalogProvider;
  id: string;
  name: string;
  imageUrl?: string;
  /** Studio brand mark only — never the poster under another name. */
  logoUrl?: string;
  linked?: { provider: CatalogProvider; id: string };
}

/** One See More card preview: the next entry past the rail's items, NOT
 * loaded as a card. Catalog/library/facet sources carry name and art
 * directly; request sources carry only the reference, which the client
 * resolves through its catalog summary cache. Absent fields stay absent —
 * never faked. */
export type ShelfMorePreview = {
  name?: string;
  imageUrl?: string;
  media?: MediaReference;
};

/** One Discover rail: one wire shape for the discover response, the discover
 * view and every shelf builder. An errored shelf carries `error` and NO
 * `items` key. */
export interface Shelf {
  id: string;
  title: string;
  source: "tpdb" | "stashdb" | "jellyfin" | "velvarr" | "prowlarr";
  /** Honest one-line provenance, e.g. trending is a StashDB-only signal. */
  description?: string;
  browse?: { view: string; params: Record<string, string> };
  kind: "catalog" | "library" | "requests" | "facets" | "releases";
  items?:
    | CatalogDetail[]
    | LibraryItem[]
    | RequestListItem[]
    | FacetItem[]
    | ReleaseTile[];
  /** The providers whose answers this rail merges — the honest "who was
   * searched" for an empty rail. Velvarr-sourced merged rails name both
   * providers, never "Velvarr"; local surfaces (requests) omit it. */
  providers?: Shelf["source"][];
  /** The account's personal hidden-tag count shaping this rail. Attached
   * only to the kinds hidden tags filter (catalog, facets): an empty rail
   * with active hidden tags may be the filter, not the source. */
  hiddenTagCount?: number;
  /** Releases shelf only: whether the grab flow is ready (Whisparr delivery
   * configured and enabled). */
  grabEnabled?: boolean;
  /** Releases shelf only: tiles whose poster lookup has not finished. The
   * rail asks again shortly while this is above zero. */
  pending?: number;
  /** Releases shelf only: tiles whose screenshot lookup has not finished;
   * the rail asks again shortly while this is above zero. */
  imagePending?: number;
  /** Releases shelf only: providers whose poster lookups failed for this
   * rail's tiles (rate limit, bad key, outage). Some tiles may show no
   * poster because of it; absent when every lookup answered. */
  posterErrors?: CatalogProvider[];
  /** Per-source partial-failure evidence; items may coexist with it. */
  errors?: SourceError[];
  /** Pics of the next entries past `items` (≤4) for the rail's See More
   * card. Absent when the source had nothing past the rail. */
  more?: ShelfMorePreview[];
  error?: ShelfError;
}

export type ShelfItems =
  | CatalogDetail[]
  | LibraryItem[]
  | RequestListItem[]
  | FacetItem[]
  | ReleaseTile[];

/** One Prowlarr release on the Discover rail. The poster comes down one
 * step: `match` is a TPDB/StashDB title the release matched strictly —
 * folded-title equality plus one independent fact — and carries its poster
 * and detail page; with none the tile is text only (VELV-445 removed the
 * `likely` tier and the studio art). Absent fields stay absent — never a
 * guessed poster. */
export type ReleaseTile = {
  release: ReleaseView;
  match?: CatalogDetail;
  /** This release's own first PornoLab topic screenshot, served same-origin
   * through `/api/releases/image/<ref>`. Set only for tiles rendering the
   * screenshot tier — a settled verdict with no poster art and a cached
   * topic image; absent while the topic read is unfinished, for topics
   * without images, and whenever the poster tier renders. Never a
   * third-party URL. */
  screenshot?: string;
};

/** GET /api/discover/pornolab?q= : a search scoped to the PornoLab rail's
 * one indexer. Same tiles as the rail, newest first; `pending` counts tiles
 * whose poster lookup has not finished, `imagePending` tiles whose
 * screenshot lookup has not finished (absent when none), `posterErrors`
 * names the providers whose lookups failed (absent when every lookup
 * answered). */
export type PornolabSearchResponse = {
  query: string;
  items: ReleaseTile[];
  grabEnabled: boolean;
  pending: number;
  imagePending?: number;
  posterErrors?: CatalogProvider[];
};
/** POST /api/releases/match-refresh : drops the PornoLab rail's cached
 * posterless verdicts (clean misses and failed lookups) so the next rail
 * load looks those releases up again. `dropped` is the removed count. */
export type MatchRefreshResponse = {
  dropped: number;
};

/** GET /api/browse/tags: both providers searched at once; judged suggestions
 * are folded into `tags` server-side, so there is no separate suggestions
 * field. Missing sources and partial failures come back as `errors`. */
export type BrowseTagsResponse = {
  tags: CatalogTagSelection[];
  errors: SourceError[];
};

/** GET /api/update payload: the newest release when it is newer than this
 * build, null when current, unreachable or shaped wrong. */
export type UpdateInfo = { version: string; url: string };

export type AcquisitionState =
  | "unsent"
  | "submitting"
  | "uncertain"
  | "monitoring"
  | "downloading"
  | "imported"
  | "failed"
  | "failed_permanent"
  | "blocked";

/** Shared durable work for one resolved identity on one logical Whisparr
 * instance; several requests attach to it. Carries no per-user history. */
export type AcquisitionRecord = {
  id: string;
  instanceId: string;
  media: MediaReference;
  state: AcquisitionState;

  /** Compare-and-set tokens; stale workers holding old tokens fail their writes. */
  claimToken: string | null;
  attemptToken: string | null;
  claimedAt: number | null;
  attemptAt: number | null;
  /** Next due check, unix milliseconds. */
  dueAt: number | null;
  submittedAt: number | null;
  /** Last successful external observation, unix milliseconds. Kept separate
   * from check health: an outage never overwrites it. */
  lastObservedAt: number | null;
  lastErrorAt: number | null;
  lastError: string | null;
  /** Last observed external item facts, kept so per-user availability can be
   * resolved without calling Whisparr on every read. Only overwritten by a
   * successful observation. */
  whisparrId: number | null;
  whisparrPath: string | null;
  whisparrTitle: string | null;
  /** Whether Whisparr is still monitoring the item. `false` means an operator
   * paused it: no release will ever be grabbed, which is not the same as
   * "watching for a release". */
  whisparrMonitored: boolean | null;
  /** Download progress of the current grab, observed with the state. Non-null
   * only while downloading; cleared by any other observed state so a stale
   * percentage can never outlive its download. */
  progress: AcquisitionProgress | null;
  createdAt: number;
  updatedAt: number;
};

/** Progress of one in-flight Whisparr grab, as observed. Never recomputed
 * against the client clock: `timeleft` is Whisparr's own remaining-time
 * string, passed through verbatim. */
export type AcquisitionProgress = {
  /** Integer 0–100 from (size - sizeleft) / size. Absent when the queue
   * record carries no usable size, rather than a fake 0. */
  percent: number | null;
  /** Whisparr's `timeleft`, e.g. "00:12:34". */
  timeleft: string | null;
};

export type AttemptOutcome =
  "accepted" | "failed" | "failed_permanent" | "uncertain";

/** Result of one external acquisition check: a real observed state, a proven
 * absence from a successful check (authoritative — recorded item facts are
 * cleared), or an unavailable/error check that must not touch recorded
 * state. */
export type AcquisitionObservation =
  | {
      state: "monitoring" | "downloading" | "imported";
      /** Observed external item facts to persist alongside the state. */
      item?: {
        whisparrId?: number;
        path?: string;
        title?: string;
        monitored?: boolean;
      };
      /** Progress of the observed grab. Only meaningful for `downloading`;
       * any other state clears the stored progress. */
      progress?: AcquisitionProgress;
    }
  | { absent: true; reason: string }
  | { unavailable: true; reason: string };

/** Per-user playback verdict. An exact Jellyfin match plus the current user's
 * authorization; never a global property of a download. */
export type PlaybackAccess =
  | { outcome: "available"; item: LibraryItem; watchUrl?: string }
  | { outcome: "missing" }
  // Imported in Whisparr but Jellyfin has not yet produced an authorized
  // exact match — distinct from missing and from unavailable.
  | { outcome: "awaiting_scan"; reason?: string }
  | { outcome: "denied"; reason?: string }
  | { outcome: "ambiguous"; reason?: string }
  | { outcome: "unavailable"; reason?: string };

export type WhisparrDelivery = {
  enabled: boolean;
  rootFolderPath: string;
  qualityProfileId: number;
  searchOnAdd: boolean;
};

export type WhisparrPathMapping = {
  whisparrPrefix: string;
  jellyfinPrefix: string;
};

/** "none" disables every AI-assisted call (standard matching only) while the
 * stored TypeSafe key and Ollama settings stay for later re-enablement. */
export type JudgmentProvider = "typesafe" | "ollama" | "none";

/** One shared guard for the provider value in storage, the admin PATCH, and
 * the effective configuration (AGENTS.md §5: fix the shared root). */
export function isJudgmentProvider(value: unknown): value is JudgmentProvider {
  return value === "typesafe" || value === "ollama" || value === "none";
}

/** Ollama model names reach request URLs only; the allowlist keeps storage
 * and the admin PATCH honest about what the backend will accept. */
export function isOllamaModel(value: unknown): boolean {
  return (
    typeof value === "string" &&
    value.length <= 128 &&
    /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(value)
  );
}

/** Natural-language search model names travel only inside a JSON request
 * body: 1 to 128 characters, no control characters, and no surrounding
 * white space. One guard for storage, the admin PATCH, and the effective
 * configuration. */
export function isProseChatModel(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= 128 &&
    value === value.trim() &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

/** GET /api/me: whether this account can run a natural-language search.
 * not_configured wins over not_granted. */
export type ProseSearchStatus = "ready" | "not_configured" | "not_granted";

export type IntegrationConfig = {
  discord?: { webhookUrl?: string; includeTitles?: boolean };
  jellyfin: {
    url: string;
    externalUrl: string;
    apiKey: string;
    serverId: string;
    libraryIds: string[];
  };
  whisparr?: {
    url: string;
    apiKey: string;
    /** Application-owned logical connection identity. Storage generates and
     * preserves it; a changed endpoint conservatively receives a new identity. */
    instanceId?: string;
    /** Absent delivery means delivery is disabled. */
    delivery?: WhisparrDelivery;
    pathMappings?: WhisparrPathMapping[];
  };
  /** Optional indexer aggregator (VELV-378). The API key stays server-side:
   * Prowlarr's own download links carry the key, so the admin wire only ever
   * says whether a key is set (apiKeyConfigured), never the key itself. */
  prowlarr?: { url: string; apiKey: string };
  /** Optional direct grab target (VELV-413). The password stays server-side:
   * responses only say whether one is set (passwordConfigured). */
  transmission?: {
    url: string;
    username?: string;
    password?: string;
    downloadDir: string;
  };
  /** Stored metadata-provider credentials (admin UI). Absent or empty
   * fields fall back to the environment variables. */
  providers?: {
    tpdbApiToken?: string;
    stashdbApiKey?: string;
    /** TypeSafe credentials; used only when TypeSafe is selected. */
    typesafeApiKey?: string;
    /** Absent settings use VELVARR_JUDGMENT_PROVIDER (default: TypeSafe),
     * OLLAMA_BASE_URL, and OLLAMA_MODEL. Ollama needs no API key. */
    judgmentProvider?: JudgmentProvider;
    ollamaUrl?: string;
    ollamaModel?: string;
    /** Natural-language search: an OpenAI-compatible chat server. Stored
     * settings only, no environment fallback. Off keeps the other values
     * for later use; the key is optional and bound to the URL's origin. */
    proseChatEnabled?: boolean;
    proseChatUrl?: string;
    proseChatModel?: string;
    proseChatApiKey?: string;
  };
};

export type Account = {
  id: string;
  name: string;
  role: Role;
  enabled: boolean;
  libraryIds: string[];
  isOwner: boolean;
  /** Explicit auto-approve grant for requests; independent of library grants. */
  autoApprove: boolean;
  /** Explicit natural-language search grant; admins can always search. */
  proseSearch: boolean;
  /** Explicit duplicate-merge grant; admins can always merge. */
  mergeDuplicates: boolean;
  /** Unix milliseconds the account row was created (Jellyfin import time). */
  joinedAt: number;
};

export type ExternalUser = {
  id: string;
  name: string;
  isDisabled: boolean;
  enableRemoteAccess: boolean;
  enableMediaPlayback: boolean;
  isAdministrator: boolean;
  /** Jellyfin PrimaryImageTag; absent when the user has no avatar upstream. */
  imageTag?: string;
};

/** One account as the admin user list sees it: the stored account plus two
 *  live facts (request volume, Jellyfin avatar) that no other surface needs. */
export type AdminAccount = Account & {
  /** Request intents this account has filed, all decisions included. */
  requestCount: number;
  /** Present only when Jellyfin has an avatar for this user. */
  avatarTag?: string;
};

export type Library = { id: string; name: string };

export type LibraryItem = {
  id: string;
  name: string;
  kind: string;
  year?: number;
  overview?: string;
  durationTicks?: number;
  /** File facts as the media server reports them; each field is absent rather
   * than guessed when Jellyfin omits it. */
  file?: {
    sizeBytes?: number;
    container?: string;
    /** Release-style label, e.g. "2160p". */
    resolution?: string;
    videoCodec?: string;
    /** On-disk path; only ever sent to Jellyfin administrators. */
    path?: string;
  };
  image?: string;
  canPlay: boolean;
  watchUrl?: string;
  /** The TPDB/StashDB record Whisparr files at this item's path; absent
   * when no match, an ambiguous match, or the lookup failed. */
  catalog?: MediaReference;
};

export type LibraryPage = {
  items: LibraryItem[];
  total: number;
  start: number;
  limit: number;
  /** Present only when the merged walk hit its read cap: the page holds the
   * grouped rows that were read, not the unread tail. */
  truncated?: true;
};

export type Session = {
  account: Account;
  jellyfinToken: string;
};

export type SessionGrant = {
  token: string;
  /** Unix milliseconds. */
  expiresAt: number;
  account: Account;
};

export type ProviderStatus = {
  tpdb: "not_configured" | "not_verified";
  stashdb: "not_configured" | "not_verified";
};

export type CredentialProvider = "tpdb" | "stashdb";

/** GET /api/admin/providers/:provider — one provider's live credential
 * check. A rejected key or an outage is status data (HTTP 200, verified:
 * false), never a 401: the client signs out on any 401. A rejected
 * STORED key carries keyFingerprint (an opaque process-local 32-hex tag): the
 * auto-clear echoes it back as the paired `<field>Expect` guard on the
 * PATCH, and the server refuses the clear when the stored key's
 * fingerprint differs — a key saved under the failed probe survives. A restart
 * or another process safely rejects an old tag and requires a new check.
 * An environment key carries no fingerprint, and the key itself never echoes. */
export type ProviderCheck =
  | { provider: CredentialProvider; configured: false }
  | {
      provider: CredentialProvider;
      configured: true;
      verified: true;
      account: string;
    }
  | {
      provider: CredentialProvider;
      configured: true;
      verified: false;
      error: { code: string; message: string };
      keyFingerprint?: string;
    };

/** Upstream services whose calls pass the shared HTTP layer
 * (src/server/http.ts requestBounded) and so appear in the rate-limit
 * dashboard's activity log. Transmission and Discord use their own fetch and
 * are not covered. */
export const UPSTREAM_ACTIVITY_SERVICES = [
  "tpdb",
  "stashdb",
  "whisparr",
  "prowlarr",
  "jellyfin",
] as const;
export type UpstreamActivityService =
  (typeof UPSTREAM_ACTIVITY_SERVICES)[number];

/** One sliding window of a Velvarr dispatch budget, as of the snapshot. */
export type RateLimitWindow = {
  /** Dispatches the budget allows per window. */
  limit: number;
  /** Dispatches counted inside the window at the snapshot time. */
  used: number;
  windowMs: number;
  /** Human label from the budget, e.g. "minute" or "10 seconds". */
  window: string;
  /** Ms until the oldest counted dispatch leaves the window, so one more
   * dispatch fits; null when the window counts no dispatch. */
  nextFreeInMs: number | null;
};

/** One Velvarr-side dispatch budget (one gate state in http.ts). */
export type RateLimitBudget = {
  /** Gate state key: "tpdb-api", "tpdb-artwork" or "stashdb". */
  id: string;
  provider: CatalogProvider;
  /** "TPDB API", "TPDB artwork", "StashDB". */
  label: string;
  /** The public hosts that draw this budget. */
  hosts: string[];
  windows: RateLimitWindow[];
  /** Ms left of the provider's Retry-After pause; 0 when no pause runs. */
  pauseMs: number;
  /** How long a dispatch may wait for a free slot before it is refused;
   * 0 means a full window refuses at once. */
  waitMs: number;
};

/** What went wrong (or slow) with one upstream call:
 * - "throttled": Velvarr's own budget or the provider pause refused the
 *   call before it left the server;
 * - "provider_429": the provider answered HTTP 429;
 * - "failed": any other error (status, timeout, network, bad body);
 * - "slow": the call succeeded but took at least `slowMs`. */
export type UpstreamEventKind =
  "throttled" | "provider_429" | "failed" | "slow";

export type UpstreamEvent = {
  /** Epoch ms when the call finished. */
  at: number;
  kind: UpstreamEventKind;
  method: string;
  /** The request path without its query string. */
  path: string;
  durationMs: number;
  /** HTTP status the upstream answered with; null when none arrived. */
  upstreamStatus: number | null;
  /** Velvarr error code; null for "slow". */
  code: string | null;
  /** Velvarr error message; null for "slow". */
  message: string | null;
};

/** Counts since the server process started. */
export type UpstreamTotals = {
  calls: number;
  throttled: number;
  provider429: number;
  failed: number;
  slow: number;
};

export type UpstreamActivity = {
  service: UpstreamActivityService;
  totals: UpstreamTotals;
  /** Newest first, at most RATE_LIMIT_EVENT_CAP entries. */
  recent: UpstreamEvent[];
};

export const RATE_LIMIT_EVENT_CAP = 20;

/** GET /api/admin/rate-limits: a read-only snapshot of Velvarr's upstream
 * dispatch budgets and recent upstream trouble. Process-local: other
 * Velvarr processes and other apps on the same provider account are not
 * counted. */
export type RateLimitsSnapshot = {
  /** Server epoch ms of the snapshot. */
  now: number;
  /** A successful call at or above this duration is logged as "slow". */
  slowMs: number;
  budgets: RateLimitBudget[];
  /** One entry per UPSTREAM_ACTIVITY_SERVICES member, in that order. */
  activity: UpstreamActivity[];
};
