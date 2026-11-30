// Movie detail page with the possible TPDB duplicate expanded: the same
// demo state as site/shots/duplicates.webp, which the README screenshot
// (.github/assets/screenshot.png) is regenerated from.
import { MOVIES, availabilityResponse } from "../demo.mjs";

const movie = MOVIES[0];
const { id } = movie.detail.reference;
const base = `/api/catalog/tpdb/movie/${id}`;
const tagIds = new Set(movie.detail.tags.map((t) => t.id));

// The possible duplicate: the same invented release under a second TPDB id.
// The shared demo catalog has no entry for it, so this screen answers its
// detail and its status itself.
const DUP_ID = "movie-312";
const dupDetail = {
  ...movie.detail,
  reference: { provider: "tpdb", kind: "movie", id: DUP_ID },
};
const dupEntry = { status: "available", detail: dupDetail };

export default {
  width: 1600,
  height: 1600,
  viewport: { width: 1600, height: 1600 },
  scale: 1,
  mobile: false,
  // detailHref(movie.detail.reference): the detail opens over the browse view.
  url: `/?view=titles&provider=tpdb&kind=movie&id=${id}`,
  api({ method, path, query }) {
    if (method !== "GET") return undefined;
    // The browse grid stays mounted (hidden) under the detail.
    if (path === "/api/browse")
      return {
        items: [],
        page: 1,
        perPage: Number(query.get("perPage")),
        hasMore: false,
        total: 0,
        totalCountKnown: true,
        errors: [],
        notices: [],
        hiddenTagCount: 0,
      };
    if (path === `${base}/duplicates`)
      return {
        selfUrl: `https://theporndb.net/movies/${id}`,
        matches: [
          {
            reference: { provider: "tpdb", kind: "movie", id: DUP_ID },
            title: movie.detail.title,
            releaseDate: movie.detail.releaseDate,
            durationSeconds: movie.detail.durationSeconds,
            studio: movie.detail.studio.name,
            tpdbUrl: `https://theporndb.net/movies/${DUP_ID}`,
            rules: ["metadata"],
            evidence: {
              sharedPerformerIds: movie.detail.credits.map(
                (c) => c.reference.id,
              ),
              tagOverlap: 1,
              posterDistance: 0,
            },
          },
        ],
        incomplete: [],
        errors: [],
      };
    if (path === `${base}/related`)
      return {
        items: MOVIES.slice(1)
          .filter((m) => m.detail.tags.some((t) => tagIds.has(t.id)))
          .map((m) => m.detail),
        ranking: "tags",
        canRank: false,
        canRefine: false,
        errors: [],
      };
    // The duplicate tile reads the other record's detail and its status.
    if (path === `/api/catalog/tpdb/movie/${DUP_ID}`)
      return {
        detail: dupDetail,
        link: {
          linked: null,
          unlinkedReason: "The provider publishes no link for this title.",
        },
        catalogRecord: null,
        myRequest: null,
        acquisition: null,
      };
    if (path === `/api/availability/tpdb/movie/${DUP_ID}`)
      return availabilityResponse(dupEntry);
    return undefined;
  },
  async prepare(page) {
    await page.getByRole("link", { name: "Play on Jellyfin" }).waitFor();
    // The banner and its check list start closed; open both, then hold on
    // the admin merge form and the last check so the state is complete.
    await page.locator("summary.dup-banner").click();
    await page.getByRole("button", { name: "Submit merge to TPDB" }).waitFor();
    await page.locator("details.dup-checks > summary").click();
    await page.getByText("Shared video file hash").waitFor();
  },
};
