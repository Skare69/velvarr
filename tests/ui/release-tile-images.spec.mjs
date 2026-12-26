import { expect, test } from "@playwright/test";
import assert from "node:assert/strict";

// Browser behavior for the Discover release tiles' poster retry (VELV-432):
// one transient 500 on the image route must still end in a loaded poster,
// re-fetched with a cache-buster; a permanent 500 must end at the letter
// fallback after the bounded budget; and a new image ref must start its own
// budget instead of inheriting an old ref's pending retry. Fixture data
// throughout; the image bytes are a 1×1 PNG.

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);
const RETRY_PAUSE_MS = 2500;
const RELEASE_KEY = "fixture-release-key";
const TITLE = "Neon Dreams";
const RAIL = '.discovery-rail[aria-label="PornoLab releases rail"]';
const letter = (page) => page.locator(`${RAIL} .img-fallback`);
// The selected source after the poster settles. naturalWidth is useless
// here: the browser density-corrects it for a srcset pick (1px test art at
// 200w for a 160px slot reports 0), so the loaded URL is the observable.
const posterSrc = (page) =>
  page
    .locator(`${RAIL} img.discovery-release-poster`)
    .evaluate((el) => el.currentSrc);

// Installs the image route. `failures` maps a target provider URL to the
// number of 500s it still serves (Infinity = always failing); every other
// target answers 200 with the PNG. Returns every image request seen, in
// order, with the decoded target and the full request URL.
async function fakeImageRoute(page, failures) {
  const seen = [];
  await page.route("**/api/catalog/image*", async (route) => {
    const target = new URL(route.request().url()).searchParams.get("url");
    seen.push({ target, url: route.request().url() });
    const left = failures.get(target) ?? 0;
    if (left > 0) {
      if (left !== Number.POSITIVE_INFINITY) failures.set(target, left - 1);
      await route.fulfill({ status: 500, body: "image store cold" });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "image/png",
      body: PNG_1X1,
    });
  });
  return seen;
}

// One release tile with a strict catalog match whose poster lives at
// `imageUrl` — the shape ReleaseTileArt renders as a poster tile.
const tile = (imageUrl) => ({
  release: {
    key: RELEASE_KEY,
    title: TITLE,
    indexer: "pornolab",
    size: 1073741824,
    seeders: 5,
    leechers: 1,
    publishDate: "2026-12-01T00:00:00.000Z",
    infoUrl: null,
  },
  match: {
    reference: { provider: "tpdb", kind: "movie", id: "fixture-movie" },
    title: TITLE,
    credits: [],
    tags: [],
    related: [],
    links: [],
    aliases: [],
    imageUrl,
  },
});

// Opens the Discover view with one releases rail whose tiles come from
// `items`. `/api/discover/pornolab?q=` answers from `answers` by query, so
// a test can swap a tile's image ref through the rail's own search field.
async function openDiscoverRail(page, items, answers = {}) {
  await page.route("**/api/discover", (route) =>
    route.fulfill({
      json: {
        shelves: [
          {
            id: "releases-shelf",
            title: "PornoLab releases",
            source: "prowlarr",
            kind: "releases",
          },
        ],
      },
    }),
  );
  await page.route("**/api/discover/shelf?id=releases-shelf", (route) =>
    route.fulfill({
      json: {
        shelf: {
          id: "releases-shelf",
          title: "PornoLab releases",
          source: "prowlarr",
          kind: "releases",
          grabEnabled: true,
          items,
        },
      },
    }),
  );
  await page.route("**/api/discover/pornolab?*", (route) => {
    const q = new URL(route.request().url()).searchParams.get("q");
    return route.fulfill({
      json: {
        query: q,
        items: answers[q] ?? [],
        grabEnabled: true,
        pending: 0,
      },
    });
  });
  await page.route("**/api/releases/requests*", (route) =>
    route.fulfill({ json: { requests: [], pendingApprovals: 0 } }),
  );
  await page.goto("/?view=discover");
  await expect(page.locator(RAIL)).toBeVisible();
}

test("a transient 500 on the image route still ends in a loaded poster", async ({
  page,
}) => {
  const failures = new Map([["https://artwork.fixture.test/neon.webp", 2]]);
  const seen = await fakeImageRoute(page, failures);
  await openDiscoverRail(page, [
    tile("https://artwork.fixture.test/neon.webp"),
  ]);

  // Two 500s, then the busted third load answers 200. Three pauses would
  // not fit Playwright's 5 s default, so wait past it.
  await page.waitForResponse(
    (r) =>
      r.status() === 200 &&
      r.url().includes("https%3A%2F%2Fartwork.fixture.test%2Fneon.webp"),
    { timeout: 15000 },
  );
  const loads = seen.filter(
    (s) => s.target === "https://artwork.fixture.test/neon.webp",
  );
  assert.equal(loads.length, 3, `three loads seen: ${JSON.stringify(loads)}`);
  assert.ok(!loads[0].url.includes("_r="), "the first load is pristine");
  assert.ok(
    loads[1].url.includes("_r=1"),
    `retry one busts the cache: ${loads[1].url}`,
  );
  assert.ok(
    loads[2].url.includes("_r=2"),
    `retry two busts the cache: ${loads[2].url}`,
  );
  await expect(letter(page)).toHaveCount(0);
  // The tile's selected source is the busted retry URL.
  await expect.poll(() => posterSrc(page), { timeout: 5000 }).toContain("_r=2");
});

test("a permanent image failure ends at the letter after the budget", async ({
  page,
}) => {
  const target = "https://artwork.fixture.test/neon.webp";
  const seen = await fakeImageRoute(page, new Map([[target, Infinity]]));
  await openDiscoverRail(page, [tile(target)]);

  // The letter is the title's first letter, and it takes the budget's
  // four loads: initial + three retries (three pauses, ~7.5 s).
  await expect(letter(page)).toHaveText("N", { timeout: 15000 });
  const loads = () => seen.filter((s) => s.target === target).length;
  assert.equal(loads(), 4, `budget loads seen: ${loads()}`);
  // The budget is spent: one full pause later no further load ran.
  await page.waitForTimeout(RETRY_PAUSE_MS + 500);
  assert.equal(loads(), 4, "no retry behind the exhausted fallback");
});

test("a new image ref starts its own budget", async ({ page }) => {
  const cold = "https://artwork.fixture.test/neon-cold.webp";
  const warm = "https://artwork.fixture.test/neon-warm.webp";
  const seen = await fakeImageRoute(page, new Map([[cold, Infinity]]));
  // Both answers carry the same release key, so the rail keeps the same
  // tile component and only the image ref changes.
  await openDiscoverRail(page, [tile(cold)], {
    aa: [tile(cold)],
    bb: [tile(warm)],
  });

  const search = page.locator("section.discovery-shelf").getByRole("searchbox");
  await search.fill("aa");
  // The cold ref fails once and its retry pause is running.
  await expect.poll(() => seen.filter((s) => s.target === cold).length).toBe(1);
  // A new ref within that pause: it must load pristine, and the old ref's
  // pending retry must not spend the new ref's budget.
  await search.fill("bb");
  await page.waitForResponse(
    (r) => r.status() === 200 && r.url().includes("neon-warm"),
    { timeout: 15000 },
  );
  await expect
    .poll(() => posterSrc(page), { timeout: 5000 })
    .toContain("neon-warm");
  const warmLoads = seen.filter((s) => s.target === warm);
  assert.equal(warmLoads.length, 1, `warm loads: ${JSON.stringify(warmLoads)}`);
  assert.ok(
    !warmLoads[0].url.includes("_r="),
    `the new ref loads pristine: ${warmLoads[0].url}`,
  );
  // Past the old pause's window: still pristine, still loaded, no letter.
  await page.waitForTimeout(RETRY_PAUSE_MS + 500);
  assert.equal(seen.filter((s) => s.target === warm).length, 1);
  await expect(letter(page)).toHaveCount(0);
});
