import { expect } from "@playwright/test";
import { scenario } from "./settings-harness.mjs";

// The performer page's "Back to results" control must follow whether an
// in-app back target exists, not the load-time document.referrer:
// document.referrer is written once per document and cannot see the
// router.push that opened the page in-app. A deep link into the app that
// then opens a performer must offer Back; a direct deep link to the
// performer page must not.
const followList = "/?view=following";
const performerPage = "/?view=following&provider=tpdb&kind=performer&id=p1";

const follow = {
  id: "follow-1",
  reference: { provider: "tpdb", kind: "performer", id: "p1" },
  name: "Jane Doe",
  imageUrl: null,
  createdAt: 0,
  linked: null,
};

const performerDetail = {
  detail: {
    reference: { provider: "tpdb", kind: "performer", id: "p1" },
    title: "Jane Doe",
    credits: [],
    tags: [],
    related: [],
    links: [],
    aliases: [],
  },
  link: {},
  catalogRecord: null,
  myRequest: null,
  acquisition: null,
};

// Fakes for every call the performer page and the follow list make; the
// fixture server stays untouched, so only this spec owns these shapes.
async function fakePerformerApi(page) {
  await page.route("**/api/me/preferences", (route) =>
    route.fulfill({ json: { hiddenTags: [], discoverOrder: [] } }),
  );
  await page.route("**/api/follows", (route) =>
    route.fulfill({ json: { follows: [follow] } }),
  );
  await page.route("**/api/catalog/tpdb/performer/p1", (route) =>
    route.fulfill({ json: performerDetail }),
  );
  await page.route("**/api/catalog/tpdb/performer/p1/matches", (route) =>
    route.fulfill({
      json: { suggestions: [], searched: [], incomplete: [], errors: [] },
    }),
  );
  await page.route("**/api/catalog/tpdb/performer/p1/tags", (route) =>
    route.fulfill({
      json: { tags: [], scanned: 0, capped: false, errors: [] },
    }),
  );
  await page.route("**/api/catalog/tpdb/performer/p1/related", (route) =>
    route.fulfill({ json: { items: [], errors: [] } }),
  );
  // The filmography rail: an empty page keeps the proof shot on the Back
  // behavior instead of an unrelated provider-outage panel.
  await page.route("**/api/catalog/search?*", (route) =>
    route.fulfill({
      json: {
        page: 1,
        perPage: 24,
        hasMore: false,
        totalCountKnown: true,
        total: 0,
        items: [],
      },
    }),
  );
}

const back = (page) => page.getByRole("button", { name: "Back to results" });

async function shot(page, name) {
  const dir = process.env.BACK_PROOF_SHOTS;
  if (dir) await page.screenshot({ path: `${dir}/${name}` });
}

scenario(
  "A deep link straight to a performer page offers no Back control",
  async ({ page }) => {
    await fakePerformerApi(page);
    // Fresh document, no referrer: history.back() would leave the app.
    await page.goto(performerPage);
    await expect(
      page.getByRole("heading", { name: "Jane Doe", exact: true }),
    ).toBeVisible();
    await expect(back(page)).toHaveCount(0);
    await shot(page, "back-direct-load.png");
  },
);

scenario(
  "An in-app open of a performer offers Back and it returns to the list",
  async ({ page }) => {
    await fakePerformerApi(page);
    // Deep link into the app itself: the document loads on the follow
    // list, so document.referrer is empty for everything that follows.
    await page.goto(followList);
    await expect(
      page.getByRole("heading", { name: "Performers", exact: true }),
    ).toBeVisible();
    await page.getByRole("link", { name: "Jane Doe", exact: true }).click();
    await expect(page).toHaveURL(performerPage);
    await expect(
      page.getByRole("heading", { name: "Jane Doe", exact: true }),
    ).toBeVisible();
    await expect(back(page)).toBeVisible();
    await shot(page, "back-in-app.png");
    // The control's one job: return to the results that led here.
    await back(page).click();
    await expect(page).toHaveURL(followList);
    await expect(
      page.getByRole("heading", { name: "Performers", exact: true }),
    ).toBeVisible();
    await expect(page.getByRole("link", { name: "Jane Doe" })).toBeVisible();
    await shot(page, "back-returned.png");
  },
);

scenario(
  "The browser's own Back to the deep-linked first entry leaves no control",
  async ({ page }) => {
    await fakePerformerApi(page);
    // Deep link straight to the performer: first entry of this document.
    await page.goto(performerPage);
    await expect(
      page.getByRole("heading", { name: "Jane Doe", exact: true }),
    ).toBeVisible();
    // Push in-app (sidebar to the Performers list), then the browser's
    // own Back returns to that first entry — a control there would leave
    // the app, so it must not appear even though this document pushed.
    await page
      .getByRole("navigation", { name: "Main", exact: true })
      .getByRole("link", { name: "Performers" })
      .click();
    await expect(page).toHaveURL(followList);
    await page.goBack();
    await expect(page).toHaveURL(performerPage);
    await expect(
      page.getByRole("heading", { name: "Jane Doe", exact: true }),
    ).toBeVisible();
    await expect(back(page)).toHaveCount(0);
    await shot(page, "back-first-entry.png");
  },
);

scenario(
  "A reload of an in-app-opened performer keeps the Back control",
  async ({ page }) => {
    await fakePerformerApi(page);
    // Deep link into the app, open the performer in-app, then reload:
    // the session entries survive the reload, so Back must survive it.
    await page.goto(followList);
    await page.getByRole("link", { name: "Jane Doe" }).click();
    await expect(back(page)).toBeVisible();
    await page.reload();
    await expect(page).toHaveURL(performerPage);
    await expect(
      page.getByRole("heading", { name: "Jane Doe", exact: true }),
    ).toBeVisible();
    await expect(back(page)).toBeVisible();
    await shot(page, "back-reloaded.png");
  },
);
