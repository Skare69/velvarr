// Related titles for one movie or scene: provider-published tag overlap over
// real, bounded candidates from both sources. No title guessing, no
// sexuality inference, no AI-invented entries — Jev can only reorder
// candidates code has already vetted.

import type {
  IntegrationConfig,
  CatalogCredit,
  CatalogDetail,
  CatalogProvider,
  CatalogReference,
  CatalogTagSelection,
  MediaReference,
} from "../lib/contracts.ts";
import { normalizeFacetName } from "../lib/contracts.ts";
import {
  judgmentConfigured,
  rankRelatedTitles,
  type RankableTitle,
} from "./judgment.ts";
import { hiddenTitleMatcher } from "./catalog-visibility.ts";
import { type SourceError } from "../lib/contracts.ts";
import { AppError, sourceError } from "./http.ts";
import {
  getCatalogDetail,
  searchCatalog,
  tagCounterpart,
  type CatalogSearchPage,
  type CatalogSearchQuery,
} from "./providers.ts";
import { isUuid } from "./provider-rows.ts";

/** Related rail for one title. `ranking` names the order actually applied —
 * 'jev' only when the caller explicitly requested Jev and the rerank fully
 * succeeded; `canRank` mirrors that success, so a keyless or failed rerank
 * reads as false instead of pretending. `errors` carries every provider
 * failure; a partial source failure keeps its successful candidates next to
 * the error evidence, and a total failure is a visible empty, never a fake
 * clean end. */
export type RelatedTitles = {
  items: CatalogDetail[];
  ranking: "tags" | "jev";
  canRank: boolean;
  /** Configured capability, independent of whether this request reranked. */
  canRefine?: boolean;
  errors: SourceError[];
};

// ponytail: a detail-page rail, not a crawl — one bounded page per candidate
// source, seeded by at most 8 of the source's own tags. Widen SEED_TAGS /
// CANDIDATE_PAGE if rails feel thin; add pages only with a real reason.
const SEED_TAGS = 8;
const CANDIDATE_PAGE = 24;
// Ranked from the one candidate page already fetched, so the cap is only a
// display bound: enough for two full rows; the client trims to whole rows.
const RELATED_LIMIT = 24;
// Co-appearances come from her already-fetched filmography (no extra
// provider calls), so the cap is only a display bound: enough for two
// full desktop rows of performer tiles; the client trims to whole rows.
const RELATED_PERFORMER_LIMIT = 24;

/** Provider+kind+id identity key. Callers (route, provider mapping) disagree
 * on UUID case; lowercasing makes dedupe and self-exclusion case-proof. */
const refKey = (r: { provider: string; kind: string; id: string }) =>
  // Stryker disable next-line MethodExpression -- ids are provider-validated uuids: case-fold equality and hex order match under either fold
  `${r.provider}:${r.kind}:${r.id.toLowerCase()}`;

/** The metadata a Jev rerank may see: titles, tag names, studio, year. */
function descriptor(d: CatalogDetail): RankableTitle {
  // Stryker disable next-line StringLiteral -- any fallback string feeds Number(slice) and yields the same NaN year
  const year = Number((d.releaseDate ?? "").slice(0, 4));
  return {
    title: d.title,
    tags: d.tags.map((t) => t.name),
    ...(d.studio !== undefined ? { studio: d.studio.name } : {}),
    ...(Number.isInteger(year) && year > 1900 ? { year } : {}),
  };
}

export async function relatedTitles(
  reference: MediaReference,
  hiddenTags: CatalogTagSelection[],
  options: {
    rank?: "tags" | "jev";
    providers?: IntegrationConfig["providers"];
  } = {},
): Promise<RelatedTitles> {
  // The source's own provider detail grounds everything below.
  let source: CatalogDetail | null;
  try {
    source = await getCatalogDetail(reference);
  } catch (err) {
    return {
      items: [],
      ranking: "tags",
      canRank: false,
      errors: [sourceError(reference.provider, err)],
    };
  }
  if (source === null) {
    return {
      items: [],
      ranking: "tags",
      canRank: false,
      errors: [
        {
          provider: reference.provider,
          code: "not_found",
          message: "The source title is no longer on its provider.",
        },
      ],
    };
  }
  // Bounded, real seed tags. Without any provider-published tag there is no
  // honest relatedness — an explicit empty beats a popularity guess.
  const seedTags = source.tags.slice(0, SEED_TAGS);
  if (seedTags.length === 0) {
    return { items: [], ranking: "tags", canRank: false, errors: [] };
  }

  // Candidate discovery through each provider's native any-of tag search:
  // this OR finds the candidate pool, it is NOT a user filter — relevance
  // comes from the shared-tag ranking below. Same source searches with the
  // source's own tag ids; the counterpart source searches with the tags its
  // provider publishes under an exactly-equal normalized name (the existing
  // deterministic pairing; a successful search with no pair simply shrinks
  // the pool, while a failed search surfaces as that provider's error).
  const other: CatalogProvider =
    reference.provider === "tpdb" ? "stashdb" : "tpdb";
  const errors: SourceError[] = [];
  const counterpartIds: string[] = [];
  for (const settled of await Promise.allSettled(
    seedTags.map((t) => tagCounterpart(reference.provider, t.name)),
  )) {
    if (settled.status === "rejected") {
      // An outage is not absence: name the provider once and keep the rail
      // partial beside the error evidence.
      if (!errors.some((e) => e.provider === other)) {
        errors.push(sourceError(other, settled.reason));
      }
    } else if (settled.value !== undefined && settled.value.native) {
      // Native matches only: a uuid-less exact-label match (TPDB's numeric
      // String(t.id) fallback) carries no id — it could never travel native
      // (cleanTagIds would 400 the whole query). Their names still rank
      // below.
      counterpartIds.push(settled.value.id);
    }
  }
  const seedIds = seedTags.map((t) => t.id).filter(isUuid);
  const queries: CatalogSearchQuery[] = [];
  if (reference.provider === "tpdb") {
    // An empty uuid pool means no honest same-source search: push nothing
    // rather than an unfiltered popularity page.
    if (seedIds.length > 0) {
      queries.push({
        provider: "tpdb",
        kind: "movie",
        tags: seedIds,
        perPage: CANDIDATE_PAGE,
      });
    }
    if (counterpartIds.length > 0) {
      queries.push({
        provider: "stashdb",
        // Stryker disable next-line StringLiteral -- searchCatalog never reads query.kind on its StashDB scene path
        kind: "scene",
        tags: counterpartIds,
        perPage: CANDIDATE_PAGE,
      });
    }
  } else {
    if (seedIds.length > 0) {
      queries.push({
        // Stryker disable next-line StringLiteral -- searchCatalog routes any non-tpdb provider to the same StashDB scene path
        provider: "stashdb",
        // Stryker disable next-line StringLiteral -- searchCatalog never reads query.kind on its StashDB scene path
        kind: "scene",
        tags: seedIds,
        perPage: CANDIDATE_PAGE,
      });
    }
    if (counterpartIds.length > 0) {
      queries.push({
        provider: "tpdb",
        kind: "movie",
        tags: counterpartIds,
        perPage: CANDIDATE_PAGE,
      });
    }
  }
  const settled = await Promise.all(
    queries.map(async (q) => {
      try {
        return { items: (await searchCatalog(q)).items, error: undefined };
      } catch (err) {
        return {
          items: [] as CatalogDetail[],
          error: sourceError(q.provider, err),
        };
      }
    }),
  );

  // Dedup by provider+kind+id, drop the source itself, drop personally
  // hidden titles. The source detail's own provider-native `related`
  // references stay out of this list: that is a separate, unranked concept,
  // and its entries only enter here through the same tag searches.
  const seen = new Set([refKey(reference)]);
  const visible: CatalogDetail[] = [];
  const hidden = hiddenTitleMatcher(hiddenTags);
  for (const page of settled) {
    if (page.error !== undefined) errors.push(page.error);
    for (const detail of page.items) {
      const key = refKey(detail.reference);
      if (seen.has(key)) continue;
      seen.add(key);
      if (hidden(detail)) continue;
      visible.push(detail);
    }
  }

  // Deterministic relevance: how many of the candidate's provider-published
  // tags exactly equal a seed tag after normalization. Ties first prefer a
  // genuinely shared native performer/studio reference — same provider AND
  // same id, never a name comparison — then a stable reference order, so
  // equal-scoring rails never shuffle between loads.
  const seedNames = new Set(seedTags.map((t) => normalizeFacetName(t.name)));
  const seedRefs = new Set([
    ...source.credits.map((c) => refKey(c.reference)),
    ...(source.studio?.reference !== undefined
      ? [refKey(source.studio.reference)]
      : // Stryker disable next-line ArrayDeclaration -- the junk entry never matches a real provider:kind:id refKey
        []),
  ]);
  const shortlist = visible
    .map((detail) => ({
      detail,
      shared: detail.tags.filter((t) =>
        seedNames.has(normalizeFacetName(t.name)),
      ).length,
      sameCompany:
        (detail.studio?.reference !== undefined &&
          seedRefs.has(refKey(detail.studio.reference))) ||
        detail.credits.some((c) => seedRefs.has(refKey(c.reference))),
    }))
    .filter((e) => e.shared > 0)
    .sort((a, b) => {
      if (a.shared !== b.shared) return b.shared - a.shared;
      if (a.sameCompany !== b.sameCompany) return a.sameCompany ? -1 : 1;
      const ka = refKey(a.detail.reference);
      const kb = refKey(b.detail.reference);
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    })
    .slice(0, RELATED_LIMIT)
    .map((e) => e.detail);

  // Optional, explicitly requested Jev rerank: metadata-only, bounded to the
  // shortlist, and able only to reorder it. Any failure (no key, outage,
  // malformed answer) keeps the deterministic tag order and reads as
  // canRank: false.
  let ranking: RelatedTitles["ranking"] = "tags";
  let canRank = false;
  let items = shortlist;
  if (options.rank === "jev" && shortlist.length > 1) {
    const descriptors = shortlist.map(descriptor);
    const reranked = await rankRelatedTitles(
      descriptor(source),
      descriptors,
      options.providers,
    );
    if (reranked !== null) {
      const back = new Map(descriptors.map((d, i) => [d, shortlist[i]!]));
      items = reranked.map((d) => back.get(d)!);
      ranking = "jev";
      canRank = true;
    }
  }
  return {
    items,
    ranking,
    canRank,
    canRefine: shortlist.length > 1 && judgmentConfigured(options.providers),
    errors,
  };
}

/** "Often appears with" rail for one performer: co-appearance counts over a
 * bounded slice of the performer's own filmography on their own provider.
 * Published co-credits are the evidence — never name or attribute guessing.
 * No cross-provider merge (the existing crossProviderLink chip covers the
 * counterpart) and no Jev in this pass. */
export type RelatedPerformers = {
  items: CatalogDetail[];
  errors: SourceError[];
};

// ponytail: one filmography page per rail (50 rows); partners beyond it are
// genuinely unreachable from this slice — widen with real paging only if a
// rail looks thin. Both providers' listing rows already carry credited
// performers' published name and image, so no bounded detail-read fallback
// exists here; add one (with its own page cap) if a listing shape ever
// drops credits.
const FILMOGRAPHY_SLICE = 50;

export async function relatedPerformers(
  reference: CatalogReference,
  hiddenTags: CatalogTagSelection[],
): Promise<RelatedPerformers> {
  if (reference.kind !== "performer") {
    throw new AppError(
      400,
      "invalid_reference",
      "Related performers need a performer reference.",
    );
  }
  // The performer's own filmography, their own provider: TPDB movie
  // filmography, StashDB scene credits.
  const query: CatalogSearchQuery =
    reference.provider === "tpdb"
      ? {
          provider: "tpdb",
          kind: "movie",
          performer: reference.id,
          page: 1,
          perPage: FILMOGRAPHY_SLICE,
        }
      : {
          // Stryker disable next-line StringLiteral -- searchCatalog routes any non-tpdb provider to the same StashDB scene path
          provider: "stashdb",
          // Stryker disable next-line StringLiteral -- searchCatalog never reads query.kind on its StashDB scene path
          kind: "scene",
          performer: reference.id,
          page: 1,
          perPage: FILMOGRAPHY_SLICE,
        };
  let page: CatalogSearchPage;
  try {
    page = await searchCatalog(query);
  } catch (err) {
    return { items: [], errors: [sourceError(reference.provider, err)] };
  }
  // Count co-appearances over visible titles only; the performer themself
  // and duplicate credit rows never count twice on one title. ponytail: a
  // requested alias id whose credits carry the canonical id would keep a
  // same-person credit counted — add canonical self resolution via one
  // detail read only if a real provider case shows up.
  const selfKey = refKey(reference);
  const counts = new Map<string, { credit: CatalogCredit; count: number }>();
  const hidden = hiddenTitleMatcher(hiddenTags);
  for (const row of page.items) {
    if (hidden(row)) continue;
    for (const credit of row.credits) {
      const key = refKey(credit.reference);
      if (key === selfKey) continue;
      const seen = counts.get(key);
      if (seen !== undefined) {
        seen.count += 1;
      } else {
        counts.set(key, { credit, count: 1 });
      }
    }
  }
  const items = [...counts.values()]
    .sort((a, b) => {
      if (a.count !== b.count) return b.count - a.count;
      if (a.credit.name !== b.credit.name) {
        return a.credit.name < b.credit.name ? -1 : 1;
      }
      const ka = refKey(a.credit.reference);
      const kb = refKey(b.credit.reference);
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    })
    .slice(0, RELATED_PERFORMER_LIMIT)
    .map(({ credit }) => ({
      reference: credit.reference,
      title: credit.name,
      ...(credit.imageUrl !== undefined ? { imageUrl: credit.imageUrl } : {}),
      credits: [],
      tags: [],
      related: [],
      links: [],
      aliases: [],
    }));
  return { items, errors: [] };
}

/** Tag overview for one performer: how many of her visible titles carry each
 * provider-native tag, over the same filmography the page lists (TPDB movies,
 * StashDB scenes). Hidden-tag filtration matches the listings; the counts
 * cover exactly `scanned` rows and `capped` says the scan stopped at the page
 * ceiling instead of exhausting the filmography — the page reports its own
 * breadth rather than claiming "all tags ever". `id` is the tag's native id
 * on that side, so the page's tag chips can open browse filtered by it. */
export type PerformerTags = {
  tags: { name: string; count: number; id: string }[];
  scanned: number;
  capped: boolean;
  errors: SourceError[];
};

// ponytail: ~300 scanned rows per performer page view — the same
// bounded-slice call as FILMOGRAPHY_SLICE, wider because counting wants
// breadth. Widen the ceilings only if overviews feel thin; the provider
// calls scale with them on every page view.
const TAGS_RETURNED = 200;
// A TPDB filmography page of 100 rows overflows the provider client's 2 MiB
// response bound for prolific performers ("TPDB returned an oversized
// response" — the lesson requests.ts encodes as BULK_SCAN_PAGE), so TPDB is
// paged at the proven-safe 24 rows the browse surfaces use and walks more
// pages for the same ceiling (13 × 24 ≈ 3 × 100). StashDB GraphQL rows are
// slimmer and keep 100-row pages.
const TAG_PAGE_ROWS_TPDB = 24;
const TAG_SCAN_PAGES_TPDB = 13;
const TAG_PAGE_ROWS_STASHDB = 100;
const TAG_SCAN_PAGES_STASHDB = 3;

export async function performerTags(
  reference: CatalogReference,
  hiddenTags: CatalogTagSelection[],
): Promise<PerformerTags> {
  if (reference.kind !== "performer") {
    throw new AppError(
      400,
      "invalid_reference",
      "Performer tags need a performer reference.",
    );
  }
  // One metadata source per kind, same mapping the page's listings use.
  const tpdb = reference.provider === "tpdb";
  const pageRows = tpdb ? TAG_PAGE_ROWS_TPDB : TAG_PAGE_ROWS_STASHDB;
  const maxPages = tpdb ? TAG_SCAN_PAGES_TPDB : TAG_SCAN_PAGES_STASHDB;
  const query = (page: number): CatalogSearchQuery =>
    tpdb
      ? {
          provider: "tpdb",
          kind: "movie",
          performer: reference.id,
          page,
          perPage: pageRows,
        }
      : {
          // Stryker disable next-line StringLiteral -- searchCatalog routes any non-tpdb provider to the same StashDB scene path
          provider: "stashdb",
          // Stryker disable next-line StringLiteral -- searchCatalog never reads query.kind on its StashDB scene path
          kind: "scene",
          performer: reference.id,
          page,
          perPage: pageRows,
        };
  const counts = new Map<string, { name: string; count: number; id: string }>();
  let scanned = 0;
  let capped = false;
  const hidden = hiddenTitleMatcher(hiddenTags);
  const finish = (errors: SourceError[]): PerformerTags => ({
    tags: [...counts.values()]
      .sort((a, b) =>
        a.count !== b.count ? b.count - a.count : a.name < b.name ? -1 : 1,
      )
      .slice(0, TAGS_RETURNED),
    scanned,
    capped,
    errors,
  });
  for (let page = 1; page <= maxPages; page++) {
    let rows: CatalogSearchPage;
    try {
      rows = await searchCatalog(query(page));
    } catch (err) {
      // Partial evidence stays next to the named error; a half-scanned
      // overview never reads as complete.
      return finish([sourceError(reference.provider, err)]);
    }
    for (const row of rows.items) {
      if (hidden(row)) continue;
      scanned += 1;
      for (const tag of row.tags) {
        const key = normalizeFacetName(tag.name);
        const seen = counts.get(key);
        if (seen !== undefined) seen.count += 1;
        else counts.set(key, { name: tag.name, count: 1, id: tag.id });
      }
    }
    if (!rows.hasMore) break;
    capped = page === maxPages;
  }
  return finish([]);
}
