import { expect } from "@playwright/test";
import assert from "node:assert/strict";
import { scenario } from "./settings-harness.mjs";

// Browser behavior for the Prowlarr Releases section (Search view) and the
// Release requests panel (Requests view). The fixture serves /api/releases
// and /api/releases/requests; the catalog search itself is faked here per
// test (navigation.spec.mjs's pattern) so a scenario stays independent of
// provider behavior. Keys and indexers below are fixture data, not real
// releases.
const RELEASE_2160P = "1f0e3dad99d24ded9b1f7a1b1dfcd19a";
const RELEASE_1080P = "2729c45f6f3f6f0e9f0c1b0a4d5e6f70";
const RELEASE_REJECTION =
  "Whisparr rejected the release: the title matches no movie in its library.";

const releasesSection = (page) =>
  page.getByRole("region", { name: "Releases" });
const releasePanel = (page) =>
  page.locator("section").filter({
    has: page.getByRole("heading", { name: "Release requests", exact: true }),
  });
const releaseRow = (scope, title) =>
  scope.locator(".panel").filter({ hasText: title });
const filedRequests = (state) =>
  state.requests.filter(
    (r) => r.method === "POST" && r.path === "/api/releases/requests",
  );

// Resets synthetic data, fakes an empty catalog search, and opens the
// Search view with a ready query, so the Releases section is the only
// result content.
async function openSearch(page, control, mode = {}) {
  await control({ reset: true, ...mode });
  await page.route("**/api/search?*", (route) =>
    route.fulfill({
      json: {
        query: new URL(route.request().url()).searchParams.get("q") ?? "",
        categories: [],
      },
    }),
  );
  await page.goto("/?view=search&q=neon");
  await expect(
    page.getByRole("heading", { name: /Results for/ }),
  ).toBeVisible();
}

async function grabThroughDialog(page, row) {
  await row.getByRole("button", { name: "Grab", exact: true }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Grab release", exact: true })
    .click();
}

scenario(
  "Releases section stays hidden without a Prowlarr connection",
  async ({ page, control }) => {
    await openSearch(page, control, { releases: { configured: false } });
    await expect(releasesSection(page)).toHaveCount(0);
    // Nothing about the section leaks: no Grab control anywhere either.
    await expect(
      page.getByRole("button", { name: "Grab", exact: true }),
    ).toHaveCount(0);
  },
);

scenario(
  "Releases section lists indexer releases with their facts",
  async ({ page, control }) => {
    await openSearch(page, control);
    const section = releasesSection(page);
    await expect(
      section.getByRole("heading", { name: "Releases", exact: true }),
    ).toBeVisible();
    await expect(section.locator(".panel")).toHaveCount(2);
    const linked = releaseRow(section, "Neon Dreams 2160p");
    await expect(
      linked.getByRole("link", { name: "Neon Dreams 2160p" }),
    ).toHaveAttribute(
      "href",
      "https://synthetic-indexer.example.test/detail/neon-2160p",
    );
    await expect(linked).toContainText("Synthetic Indexer");
    await expect(linked).toContainText("2.2 GB");
    await expect(linked).toContainText("12 seeders · 3 leechers");
    const plain = releaseRow(section, "Neon Dreams 1080p");
    // A release without an info URL renders its title without a link.
    await expect(plain.getByRole("link")).toHaveCount(0);
    await expect(plain).toContainText("Neon Dreams 1080p");
    await expect(plain).toContainText("Second Synthetic");
    await expect(plain).toContainText("858.3 MB");
    await expect(plain).toContainText("4 seeders");
    // Delivery is on by default, so every row offers its grab.
    const grab = section.getByRole("button", { name: "Grab", exact: true });
    await expect(grab).toHaveCount(2);
    await expect(grab.first()).toBeEnabled();
  },
);

scenario(
  "A slow indexer search counts elapsed seconds, then shows its results",
  async ({ page, control }) => {
    // Wrap the page's interval timers so the case can see the wait's own
    // timer: useElapsedSeconds must clear it when the wait ends, and a
    // leaked one keeps ticking behind the rendered results.
    await page.addInitScript(() => {
      const live = new Set();
      const nativeInterval = window.setInterval.bind(window);
      const nativeClear = window.clearInterval.bind(window);
      window.setInterval = (fn, ms, ...args) => {
        const id = nativeInterval(fn, ms, ...args);
        live.add(id);
        return id;
      };
      window.clearInterval = (id) => {
        live.delete(id);
        return nativeClear(id);
      };
      window.__liveIntervals = () => [...live];
    });
    // holdReleases parks the /api/releases response, so the section waits
    // like it does on a slow Prowlarr fan-out. The counter stays hidden for
    // the first seconds (ELAPSED_SHOWN_FROM_S in src/components/releases.tsx),
    // then appears and keeps counting; once the response lands, the line is
    // gone. Regression for a003dda.
    await openSearch(page, control, { holdReleases: true });
    const line = releasesSection(page).getByRole("status");
    await expect(line).toHaveText("Searching your indexers…", {
      timeout: 2000,
    });
    // The wait runs on an interval: at least one is live while it holds.
    const waiting = await page.evaluate(() => window.__liveIntervals());
    assert.ok(waiting.length >= 1, "no interval runs while the section waits");
    await expect(line).toContainText(/Searching your indexers… \d+ s$/, {
      timeout: 15000,
    });
    // The interval drives the count: the line must keep changing.
    const counted = await line.textContent();
    await expect(line).not.toHaveText(counted, { timeout: 5000 });
    await control({ holdReleases: false });
    await expect(releasesSection(page).getByRole("status")).toHaveCount(0);
    await expect(releasesSection(page).locator(".panel")).toHaveCount(2);
    // The wait's interval is cleared with the wait: no timer that was live
    // during it may still tick behind the rendered results.
    const ended = await page.evaluate(() => window.__liveIntervals());
    assert.deepEqual(
      ended.filter((id) => waiting.includes(id)),
      [],
      "the wait's interval was never cleared",
    );
  },
);

scenario(
  "Grab confirms and sends the release to Whisparr",
  async ({ page, control }) => {
    await openSearch(page, control, {
      grabOutcomes: { [RELEASE_2160P]: "grabbed" },
    });
    const section = releasesSection(page);
    const row = releaseRow(section, "Neon Dreams 2160p");
    await row.getByRole("button", { name: "Grab", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("Grab this release?");
    await expect(dialog).toContainText("Neon Dreams 2160p");
    await dialog.getByRole("button", { name: "Not now", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    assert.equal(filedRequests(await control({})).length, 0);
    await grabThroughDialog(page, row);
    await expect(
      row.getByText("Sent to Whisparr. Whisparr accepted the release."),
    ).toBeVisible();
    const filed = filedRequests(await control({}));
    assert.equal(filed.length, 1);
    assert.deepEqual(filed[0].body, { releaseKey: RELEASE_2160P });
    // The active request holds the release: the row shows its state badge
    // and hides Grab instead of promising a second request.
    await expect(row).toContainText("Sent to Whisparr");
    await expect(
      row.getByRole("button", { name: "Grab", exact: true }),
    ).toHaveCount(0);
  },
);

scenario(
  "A release request without approval waits for a moderator",
  async ({ page, control }) => {
    await openSearch(page, control);
    const row = releaseRow(releasesSection(page), "Neon Dreams 2160p");
    await grabThroughDialog(page, row);
    await expect(
      row.getByText(
        "A moderator has to approve it before it is sent to Whisparr.",
      ),
    ).toBeVisible();
    await expect(row).toContainText("Awaiting approval");
    const filed = filedRequests(await control({}));
    assert.equal(filed.length, 1);
    assert.deepEqual(filed[0].body, { releaseKey: RELEASE_2160P });
  },
);

scenario(
  "A Whisparr rejection shows the refusal reasons under the row",
  async ({ page, control }) => {
    await openSearch(page, control, {
      grabOutcomes: { [RELEASE_2160P]: "rejected" },
      grabDetail: RELEASE_REJECTION,
    });
    const row = releaseRow(releasesSection(page), "Neon Dreams 2160p");
    await grabThroughDialog(page, row);
    await expect(row).toContainText("Whisparr refused the release.");
    await expect(row).toContainText(RELEASE_REJECTION);
    await expect(row).toContainText("Rejected by Whisparr");
  },
);

scenario(
  "An unknown outcome holds the release until Check status settles it",
  async ({ page, control }) => {
    await openSearch(page, control, {
      grabOutcomes: { [RELEASE_2160P]: "unknown" },
    });
    const row = releaseRow(releasesSection(page), "Neon Dreams 2160p");
    await grabThroughDialog(page, row);
    await expect(
      row.getByText(
        "The outcome is unknown. Whisparr may still have received it.",
      ),
    ).toBeVisible();
    await expect(row).toContainText("Outcome unknown");
    await row
      .getByRole("button", { name: "Check status", exact: true })
      .click();
    await expect(
      row.getByText("Sent to Whisparr. Whisparr accepted the release."),
    ).toBeVisible();
    await expect(
      row.getByRole("button", { name: "Check status", exact: true }),
    ).toHaveCount(0);
    const check = (await control({})).requests.find((r) =>
      r.path.endsWith("/check"),
    );
    assert.equal(check.method, "POST");
    assert.equal(check.path, "/api/releases/requests/release-request-1/check");
  },
);

scenario(
  "Grab is disabled with a note while Whisparr delivery is off",
  async ({ page, control }) => {
    await openSearch(page, control, { releases: { grabEnabled: false } });
    const section = releasesSection(page);
    const grab = section.getByRole("button", { name: "Grab", exact: true });
    await expect(grab).toHaveCount(2);
    await expect(grab.first()).toBeDisabled();
    await expect(section.getByRole("note")).toContainText("Grab is off");
  },
);

scenario(
  "A capped search names the number of shown releases",
  async ({ page, control }) => {
    await openSearch(page, control, { releases: { truncated: true } });
    await expect(releasesSection(page)).toContainText(
      "Showing the 2 best-seeded results",
    );
  },
);

scenario(
  "Staff see the requester and decide a pending release request",
  async ({ page, control }) => {
    await control({
      reset: true,
      releaseRequests: [
        {
          releaseKey: RELEASE_2160P,
          status: "pending",
          title: "Neon Dreams 2160p",
          indexer: "Synthetic Indexer",
          size: 2400000000,
          requestedBy: "Riley Requester",
          requestedById: "review-user-2",
        },
      ],
    });
    await page.goto("/?view=requests");
    const panel = releasePanel(page);
    await expect(
      panel.getByRole("heading", { name: "Release requests", exact: true }),
    ).toBeVisible();
    const row = releaseRow(panel, "Neon Dreams 2160p");
    await expect(row).toContainText("requested by Riley Requester");
    await expect(row).toContainText("Awaiting approval");
    await expect(
      row.getByRole("button", { name: "Approve", exact: true }),
    ).toBeEnabled();
    await expect(
      row.getByRole("button", { name: "Decline", exact: true }),
    ).toBeEnabled();
    await row.getByRole("button", { name: "Approve", exact: true }).click();
    const patch = (await control({})).requests.find(
      (r) => r.method === "PATCH",
    );
    assert.equal(patch.path, "/api/releases/requests/release-request-1");
    assert.deepEqual(patch.body, { decision: "approved" });
    // Server truth after the reload: the row left the pending state, so the
    // decider buttons went with it and the held-back send can be re-run.
    await expect(
      row.getByRole("button", { name: "Approve", exact: true }),
    ).toHaveCount(0);
    await expect(
      row.getByRole("button", { name: "Send", exact: true }),
    ).toBeVisible();
  },
);

scenario(
  "The owner cancels a pending release request after confirming",
  async ({ page, control }) => {
    await control({
      reset: true,
      releaseRequests: [
        {
          releaseKey: RELEASE_2160P,
          status: "pending",
          title: "Neon Dreams 2160p",
          indexer: "Synthetic Indexer",
          size: 2400000000,
        },
      ],
    });
    await page.goto("/?view=requests");
    const row = releaseRow(releasePanel(page), "Neon Dreams 2160p");
    await row
      .getByRole("button", { name: "Cancel request", exact: true })
      .click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("Cancel “Neon Dreams 2160p”?");
    await dialog
      .getByRole("button", { name: "Keep request", exact: true })
      .click();
    assert.equal(
      (await control({})).requests.filter((r) => r.method === "PATCH").length,
      0,
    );
    await row
      .getByRole("button", { name: "Cancel request", exact: true })
      .click();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "Cancel request", exact: true })
      .click();
    const patch = (await control({})).requests.find(
      (r) => r.method === "PATCH",
    );
    assert.deepEqual(patch.body, { decision: "cancelled" });
    await expect(
      row.getByRole("button", { name: "Cancel request", exact: true }),
    ).toHaveCount(0);
    await expect(row).toContainText("Cancelled");
  },
);

scenario(
  "A requester sees own release requests without staff decisions",
  async ({ page, control }) => {
    await control({
      reset: true,
      releaseRequests: [
        {
          releaseKey: RELEASE_2160P,
          status: "pending",
          title: "Neon Dreams 2160p",
          indexer: "Synthetic Indexer",
          size: 2400000000,
        },
        {
          releaseKey: RELEASE_1080P,
          status: "pending",
          title: "Neon Dreams 1080p",
          indexer: "Second Synthetic",
          size: 900000000,
          requestedBy: "Riley Requester",
          requestedById: "review-user-2",
        },
      ],
    });
    await page.route("**/api/me", async (route) => {
      const response = await route.fetch();
      const session = await response.json();
      session.account.role = "requester";
      session.account.isOwner = false;
      await route.fulfill({ json: session });
    });
    await page.goto("/?view=requests");
    const panel = releasePanel(page);
    const row = releaseRow(panel, "Neon Dreams 2160p");
    await expect(row).toBeVisible();
    // Scope "mine": another account's release stays staff-side.
    await expect(releaseRow(panel, "Neon Dreams 1080p")).toHaveCount(0);
    await expect(panel).not.toContainText("requested by Riley Requester");
    await expect(
      panel.getByRole("button", { name: "Approve", exact: true }),
    ).toHaveCount(0);
    await expect(
      panel.getByRole("button", { name: "Decline", exact: true }),
    ).toHaveCount(0);
    await expect(
      row.getByRole("button", { name: "Cancel request", exact: true }),
    ).toBeEnabled();
  },
);

scenario(
  "The release requests panel stays absent while there are no rows",
  async ({ page, control }) => {
    await control({ reset: true });
    await page.goto("/?view=requests");
    await expect(
      page.getByRole("heading", { name: "Release requests", exact: true }),
    ).toHaveCount(0);
  },
);
