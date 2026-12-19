// Shared Connections and Metadata providers API fixture. The app
// serves its real UI/assets; these synthetic responses exercise UI behavior.
// Server-side persistence, authorization and upstream calls are covered by
// tests/api.test.ts and tests/integrations.test.ts, not by this mock server.
import http from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
const data = mkdtempSync(join(tmpdir(), "velvarr-settings-ui-"));
const app = spawn(
  process.execPath,
  [
    "node_modules/next/dist/bin/next",
    "start",
    "--hostname",
    "127.0.0.1",
    "--port",
    "16740",
  ],
  {
    stdio: "inherit",
    env: {
      ...process.env,
      NEXT_TELEMETRY_DISABLED: "1",
      VELVARR_DATA_DIR: data,
      VELVARR_SECRET_KEY: randomBytes(32).toString("hex"),
      VELVARR_SETUP_SECRET: randomBytes(32).toString("hex"),
      TPDB_API_TOKEN: "",
      STASHDB_API_KEY: "",
      TYPESAFE_API_KEY: "",
      VELVARR_JUDGMENT_PROVIDER: "none",
    },
  },
);
const initial = () => ({
  jellyfin: {
    url: "http://jellyfin.review:8096",
    externalUrl: "https://media.example.test",
    serverId: "review-server",
    libraryIds: ["review-library"],
    apiKeyConfigured: true,
  },
  whisparr: {
    url: "http://whisparr.review:6969",
    apiKeyConfigured: true,
    delivery: {
      enabled: true,
      rootFolderPath: "/data/media",
      qualityProfileId: 1,
      searchOnAdd: true,
    },
    pathMappings: [{ whisparrPrefix: "/data/media", jellyfinPrefix: "/media" }],
  },
  prowlarr: null,
  transmission: null,
  providers: {
    tpdb: { configured: true, source: "stored" },
    stashdb: { configured: true, source: "stored" },
    typesafe: { configured: true, source: "stored" },
  },
  discord: {
    configured: true,
    source: "environment",
    includeTitles: false,
    includeTitlesSource: "environment",
    stored: false,
  },
  proseChat: {
    enabled: false,
    url: "",
    model: "",
    keyStored: false,
    configured: false,
  },
  judgment: {
    provider: "typesafe",
    url: "http://localhost:11434",
    model: "review-model",
    configured: true,
    stored: true,
  },
});
let config = initial(),
  mode = {},
  requests = [],
  generation = 0,
  discordOverrides = {};
const updateDiscord = () => {
  const environment = mode.environmentDiscord ?? {
    configured: true,
    includeTitles: false,
  };
  config.discord = {
    configured: Boolean(
      discordOverrides.webhookStored || environment.configured,
    ),
    source: discordOverrides.webhookStored ? "stored" : "environment",
    includeTitles: discordOverrides.includeTitles ?? environment.includeTitles,
    includeTitlesSource:
      discordOverrides.includeTitles !== undefined ? "stored" : "environment",
    stored:
      Boolean(discordOverrides.webhookStored) ||
      discordOverrides.includeTitles !== undefined,
  };
};
const heldConfig = new Set(),
  heldPatch = new Set(),
  heldProbe = new Set(),
  heldBrowse = new Set(),
  heldReleases = new Set();
// One synthetic TPDB movie row for the browse grid and its card check.
const browseDetail = (t) => ({
  reference: { provider: "tpdb", kind: "movie", id: t.id },
  title: t.title,
  credits: [],
  tags: [],
  related: [],
  links: [],
  aliases: [],
});
const release = (pending) => {
  for (const resolve of pending) resolve();
  pending.clear();
};
let releaseRows = [],
  releaseSeq = 0;
// Two synthetic Prowlarr releases for the Search view; a test swaps the
// payload through mode.releases. The keys look like real opaque keys
// (32 hex) so the UI's key handling is exercised, but they are fixture
// data, not credentials.
const syntheticReleases = [
  {
    key: "1f0e3dad99d24ded9b1f7a1b1dfcd19a",
    title: "Neon Dreams 2160p",
    indexer: "Synthetic Indexer",
    size: 2400000000,
    seeders: 12,
    leechers: 3,
    publishDate: "2026-12-01T10:00:00.000Z",
    infoUrl: "https://synthetic-indexer.example.test/detail/neon-2160p",
  },
  {
    key: "2729c45f6f3f6f0e9f0c1b0a4d5e6f70",
    title: "Neon Dreams 1080p",
    indexer: "Second Synthetic",
    size: 900000000,
    seeders: 4,
    leechers: 1,
    publishDate: "2026-11-20T10:00:00.000Z",
    infoUrl: null,
  },
];
const releaseSearch = (query) => ({
  configured: true,
  grabEnabled: true,
  query,
  releases: syntheticReleases,
  truncated: false,
  ...(mode.releases ?? {}),
});
// A submitted row's outcome text mirrors src/server/release-requests.ts so
// the rendered outcome lines read like the real server's rows. grabDetail
// overrides the rejected/unknown/failed wording for one scenario.
const releaseOutcomeDetail = (status) =>
  status === "grabbed"
    ? "Sent to Whisparr."
    : status === "rejected"
      ? (mode.grabDetail ??
        "Whisparr rejected the release: the title matches no movie in its library.")
      : status === "unknown"
        ? (mode.grabDetail ??
          "The Whisparr push timed out. Whether Whisparr took it is not known; check status.")
        : status === "failed"
          ? (mode.grabDetail ?? "Whisparr refused the push.")
          : null;
// Own-request reads omit the requester fields, like listReleaseRequests's
// scope "mine".
const ownReleaseView = ({ requestedBy, requestedById, ...view }) => view;
const hold = (pending) => new Promise((resolve) => pending.add(resolve));
// holdProbe: true holds every probe; a path substring holds only the
// matching probes, so one card can stay pending while its peers settle.
const probeHeld = (path) =>
  mode.holdProbe === true ||
  (typeof mode.holdProbe === "string" && path.includes(mode.holdProbe));
const json = (res, code, body) => {
  res.writeHead(code, {
    "content-type": "application/json",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
};
const error = (res, status, message) =>
  json(res, status, { error: { code: "review_fixture", message } });
const server = http.createServer(async (req, res) => {
  const path = new URL(req.url, "http://127.0.0.1").pathname;
  if (path === "/__settings_test") {
    if (req.method === "POST") {
      let body = "";
      for await (const c of req) body += c;
      const update = JSON.parse(body || "{}");
      if (update.reset) {
        generation++;
        config = initial();
        mode = {};
        discordOverrides = {};
        requests = [];
        releaseRows = [];
        releaseSeq = 0;
        release(heldConfig);
        release(heldPatch);
        release(heldProbe);
        release(heldBrowse);
        release(heldReleases);
      }
      if (update.config) config = update.config;
      Object.assign(mode, update);
      // Synthetic saved Prowlarr connection: set together with the initial
      // load, since the settings page reads integrations once per mount.
      if ("prowlarr" in update) config.prowlarr = update.prowlarr;
      if (Array.isArray(update.releaseRequests)) {
        releaseRows = update.releaseRequests.map((row) => ({
          size: null,
          detail: null,
          autoApproved: false,
          decidedAt: null,
          requestedBy: "Review admin",
          requestedById: "review-admin",
          ...row,
          id: row.id ?? "release-request-" + ++releaseSeq,
        }));
      }
      if ("environmentDiscord" in update || !config.discord) updateDiscord();
      if (!mode.holdConfig) release(heldConfig);
      if (!mode.holdPatch) release(heldPatch);
      if (!mode.holdProbe) release(heldProbe);
      if (!mode.holdBrowseMore) release(heldBrowse);
      if (!mode.holdReleases) release(heldReleases);
    }
    return json(res, 200, { mode, config, requests, releaseRows });
  }
  if (path === "/__settings_test/ready") {
    try {
      const ready = await fetch("http://127.0.0.1:16740/");
      return json(res, ready.ok ? 200 : 503, { ready: ready.ok });
    } catch {
      return json(res, 503, { ready: false });
    }
  }
  if (path.startsWith("/api/")) {
    const requestGeneration = generation;
    let body = "";
    for await (const c of req) body += c;
    const request = {
      path,
      query: Object.fromEntries(
        new URL(req.url, "http://127.0.0.1").searchParams,
      ),
      method: req.method,
      body: body ? JSON.parse(body) : null,
      started: Date.now(),
    };
    requests.push(request);
    res.on("finish", () => (request.finished = Date.now()));
    if (path === "/api/status")
      return json(res, 200, { initialized: true, setupReady: false });
    if (path === "/api/me")
      return json(res, 200, {
        account: {
          id: "review-admin",
          name: "Review admin",
          role: "admin",
          enabled: true,
          isOwner: true,
          autoApprove: false,
          libraryIds: ["review-library"],
          joinedAt: 0,
        },
        providers: {
          tpdb: "configured",
          stashdb: "configured",
          typesafe: "configured",
        },
      });
    if (path === "/api/me/avatar") return res.writeHead(404).end();
    if (path === "/api/update")
      return json(res, 200, {
        currentVersion: "0.41.0",
        latestVersion: "0.41.0",
        updateAvailable: false,
      });
    if (path === "/api/requests" && req.method === "POST" && mode.browse) {
      // Browse request-state fixture: a filed request moves the title's
      // requested state for the next /api/browse read.
      const id = request.body.media.id;
      mode.browse.requested = [...(mode.browse.requested ?? []), id];
      return json(res, 201, {
        request: { id: `request-${id}`, decision: "pending", createdAt: 0 },
      });
    }
    if (path === "/api/requests") return json(res, 200, { requests: [] });
    if (path === "/api/browse" && mode.browse) {
      const url = new URL(req.url, "http://127.0.0.1");
      const n = Number(url.searchParams.get("page") || 1);
      // A held later page lets a test act between two pages.
      if (n > 1 && mode.holdBrowseMore) await hold(heldBrowse);
      const requested = new Set(mode.browse.requested ?? []);
      const filter = url.searchParams.get("requested");
      const matching = mode.browse.titles.filter(
        (t) => filter === null || requested.has(t.id) === (filter === "yes"),
      );
      const size = mode.browse.pageSize;
      return json(res, 200, {
        items: matching
          .slice((n - 1) * size, n * size)
          .map((t) => browseDetail(t)),
        page: n,
        perPage: size,
        hasMore: n * size < matching.length,
        totalCountKnown: false,
        errors: [],
        notices: [],
        hiddenTagCount: 0,
      });
    }
    if (path.startsWith("/api/catalog/tpdb/movie/") && mode.browse) {
      const id = path.split("/").pop();
      const title = mode.browse.titles.find((t) => t.id === id);
      if (!title) return error(res, 404, "Unknown browse title.");
      const mine = (mode.browse.requested ?? []).includes(id);
      return json(res, 200, {
        detail: browseDetail(title),
        link: null,
        catalogRecord: null,
        myRequest: mine
          ? { id: `request-${id}`, decision: "pending", createdAt: 0 }
          : null,
        acquisition: null,
      });
    }
    if (path.startsWith("/api/availability/") && mode.browse)
      return json(res, 200, { outcome: "missing" });
    if (path === "/api/libraries")
      return json(res, 200, {
        libraries: [{ id: "review-library", name: "Review library" }],
      });
    if (path === "/api/library") {
      const library = mode.library;
      if (!library)
        return error(res, 404, "Unexpected test API route: " + path);
      const url = new URL(req.url, "http://127.0.0.1");
      const start = Number(url.searchParams.get("start") || 0);
      const limit = Number(url.searchParams.get("limit") || 24);
      const items = start === 0 ? library.page0 : library.pageN;
      return json(res, 200, { items, total: library.total, start, limit });
    }
    if (path === "/api/releases") {
      const query =
        new URL(req.url, "http://127.0.0.1").searchParams.get("q") ?? "";
      // holdReleases parks the search response, like a slow Prowlarr
      // fan-out, until a control call releases it.
      if (mode.holdReleases) await hold(heldReleases);
      return json(res, 200, releaseSearch(query));
    }
    if (path === "/api/releases/requests" && req.method === "POST") {
      const key = String(request.body?.releaseKey ?? "");
      const status = mode.grabOutcomes?.[key] ?? "pending";
      const known = syntheticReleases.find((r) => r.key === key);
      const row = {
        id: "release-request-" + ++releaseSeq,
        releaseKey: key,
        status,
        title: known?.title ?? "Submitted release",
        indexer: known?.indexer ?? "Synthetic Indexer",
        size: known?.size ?? null,
        detail: releaseOutcomeDetail(status),
        autoApproved: false,
        createdAt: Date.now(),
        decidedAt: status === "pending" ? null : Date.now(),
        requestedBy: "Review admin",
        requestedById: "review-admin",
      };
      releaseRows.push(row);
      return json(res, 201, { request: ownReleaseView(row) });
    }
    if (path === "/api/releases/requests") {
      const scope =
        new URL(req.url, "http://127.0.0.1").searchParams.get("scope") ??
        "mine";
      // Scope "mine" returns only the viewer's rows and omits the requester
      // fields, matching listReleaseRequests; staff scopes widen the view,
      // "pending" narrowed to rows awaiting a decision.
      const rows =
        scope === "mine"
          ? releaseRows.filter((r) => r.requestedById === "review-admin")
          : scope === "pending"
            ? releaseRows.filter((r) => r.status === "pending")
            : releaseRows;
      return json(res, 200, {
        requests: rows.map((r) => (scope === "mine" ? ownReleaseView(r) : r)),
        pendingApprovals: releaseRows.filter((r) => r.status === "pending")
          .length,
      });
    }
    const releaseRequestMatch = path.match(
      /^\/api\/releases\/requests\/([^/]+)(\/check)?$/,
    );
    if (releaseRequestMatch) {
      const row = releaseRows.find(
        (r) => r.id === decodeURIComponent(releaseRequestMatch[1]),
      );
      if (!row) return error(res, 404, "No such release request.");
      if (releaseRequestMatch[2] !== undefined) {
        // Settle an unknown outcome the way checkUnknownRelease does.
        const outcome = mode.checkOutcome ?? "grabbed";
        row.status = outcome;
        row.detail =
          outcome === "grabbed"
            ? "Whisparr's history shows this release was grabbed."
            : "Whisparr's history shows no grab of this release, so it is safe to request again.";
        row.decidedAt = Date.now();
        return json(res, 200, { request: row });
      }
      const decision = request.body?.decision;
      if (
        decision !== "approved" &&
        decision !== "declined" &&
        decision !== "cancelled"
      )
        return error(res, 400, "Unsupported release request decision.");
      row.status = decision;
      row.decidedAt = Date.now();
      return json(res, 200, { request: row });
    }
    if (path === "/api/admin/integrations") {
      if (req.method === "GET" && mode.holdConfig) await hold(heldConfig);
      if (requestGeneration !== generation)
        return error(res, 409, "Obsolete test request.");
      if (mode.config403) return error(res, 403, "Administrators only.");
      if (req.method === "PATCH") {
        if (mode.holdPatch) await hold(heldPatch);
        if (requestGeneration !== generation)
          return error(res, 409, "Obsolete test request.");
        if (mode.patchFail)
          return error(
            res,
            503,
            "Changes could not be saved. Please try again.",
          );
        const b = JSON.parse(body);
        for (const [field, provider] of [
          ["tpdbApiToken", "tpdb"],
          ["stashdbApiKey", "stashdb"],
        ]) {
          if (
            b[field + "Expect"] !== undefined &&
            (mode[provider + "KeyMismatch"] ||
              b[field + "Expect"] !== "synthetic-" + provider + "-stored-key")
          )
            return error(
              res,
              409,
              "The stored key changed since its check failed; it was not deleted.",
            );
        }
        if ("jellyfinUrl" in b) config.jellyfin.url = b.jellyfinUrl;
        if ("jellyfinExternalUrl" in b)
          config.jellyfin.externalUrl = b.jellyfinExternalUrl;
        if (b.jellyfinApiKey) config.jellyfin.apiKeyConfigured = true;
        if ("whisparrUrl" in b)
          config.whisparr = b.whisparrUrl
            ? { ...config.whisparr, url: b.whisparrUrl, apiKeyConfigured: true }
            : null;
        if (config.whisparr) {
          if ("delivery" in b) config.whisparr.delivery = b.delivery;
          if ("pathMappings" in b)
            config.whisparr.pathMappings = b.pathMappings;
        }
        // Prowlarr-only save branch: a blank URL removes the connection and
        // a blank key keeps the stored one on the same origin, so a
        // Prowlarr PATCH never disturbs Whisparr, providers, or Discord.
        if ("prowlarrUrl" in b)
          config.prowlarr = b.prowlarrUrl
            ? {
                url: b.prowlarrUrl,
                apiKeyConfigured:
                  Boolean(b.prowlarrApiKey) ||
                  config.prowlarr?.apiKeyConfigured === true,
              }
            : null;
        // Transmission-only save branch (VELV-413): a blank URL removes the
        // connection and a blank password keeps the stored one, so a
        // Transmission PATCH never disturbs the other cards. The fixture
        // has no origin rule; that is server-side behavior.
        if ("transmissionUrl" in b)
          config.transmission = b.transmissionUrl
            ? {
                url: b.transmissionUrl,
                username: b.transmissionUsername || undefined,
                downloadDir: b.transmissionDownloadDir ?? "",
                passwordConfigured:
                  Boolean(b.transmissionPassword) ||
                  config.transmission?.passwordConfigured === true,
              }
            : null;
        for (const [key, id] of [
          ["tpdbApiToken", "tpdb"],
          ["stashdbApiKey", "stashdb"],
          ["typesafeApiKey", "typesafe"],
        ])
          if (key in b)
            config.providers[id] = {
              configured: Boolean(b[key] || mode.environmentProviders?.[id]),
              source: b[key] ? "stored" : "environment",
            };
        if ("discordWebhookUrl" in b)
          discordOverrides.webhookStored = Boolean(b.discordWebhookUrl);
        if ("discordIncludeTitles" in b)
          discordOverrides.includeTitles = b.discordIncludeTitles ?? undefined;
        if ("discordWebhookUrl" in b || "discordIncludeTitles" in b)
          updateDiscord();
        if ("judgmentProvider" in b)
          config.judgment = {
            ...config.judgment,
            provider:
              b.judgmentProvider ||
              mode.environmentJudgment?.provider ||
              "typesafe",
            configured: b.judgmentProvider !== "none",
            stored: !!b.judgmentProvider,
          };
        if ("ollamaUrl" in b)
          config.judgment.url =
            b.ollamaUrl ||
            mode.environmentJudgment?.url ||
            "http://localhost:11434";
        if ("ollamaModel" in b)
          config.judgment.model =
            b.ollamaModel || mode.environmentJudgment?.model || "review-model";
        config.judgment.configured =
          config.judgment.provider === "typesafe"
            ? config.providers.typesafe.configured
            : config.judgment.provider === "ollama"
              ? !!(config.judgment.url && config.judgment.model)
              : false;
        const prose = config.proseChat;
        for (const [field, key] of [
          ["proseChatEnabled", "enabled"],
          ["proseChatUrl", "url"],
          ["proseChatModel", "model"],
        ])
          if (field in b) prose[key] = b[field];
        if ("proseChatApiKey" in b)
          prose.keyStored = Boolean(b.proseChatApiKey);
        prose.configured = Boolean(prose.enabled && prose.url && prose.model);
        return json(res, 200, config);
      }
      if (mode.configFail)
        return error(
          res,
          503,
          "The settings service is temporarily unavailable. Your connection checks are still available.",
        );
      return json(res, 200, config);
    }
    if (path === "/api/admin/discord" || path === "/api/admin/discord/test") {
      const draftTest = path.endsWith("/test");
      if (probeHeld(path)) await hold(heldProbe);
      if (requestGeneration !== generation)
        return error(res, 409, "Obsolete test request.");
      if (mode.discord403) return error(res, 403, "Administrators only.");
      if (mode.discordHttpFail)
        return error(res, 503, "The synthetic Discord check is unavailable.");
      const configured = Boolean(
        (draftTest && request.body?.webhookUrl?.trim()) ||
        config.discord?.configured,
      );
      if (!configured) return json(res, 200, { configured: false });
      if (draftTest ? mode.discordDraftFail : mode.discordFail)
        return json(res, 200, {
          configured: true,
          error: {
            code: "upstream_auth",
            message: "The synthetic Discord webhook was rejected.",
          },
        });
      return json(res, 200, { configured: true });
    }
    if (/^\/api\/admin\/(jellyfin|whisparr)\/test$/.test(path)) {
      const service = path.split("/")[3];
      if (probeHeld(path)) await hold(heldProbe);
      if (requestGeneration !== generation)
        return error(res, 409, "Obsolete test request.");
      if (mode[service + "403"]) return error(res, 403, "Administrators only.");
      if (mode[service + "DraftHttpFail"])
        return error(res, 503, "The draft test is unavailable.");
      if (mode[service + "DraftFail"])
        return json(res, 200, {
          configured: true,
          error: {
            code: "upstream_auth",
            message: "The synthetic draft credential was rejected.",
          },
        });
      const draft = request.body;
      if (!draft.url?.trim())
        return service === "whisparr"
          ? json(res, 200, { configured: false })
          : error(res, 400, "A Jellyfin URL is required.");
      return json(res, 200, {
        configured: true,
        version: "draft-version",
        rootFolders: [{ id: 1, path: "/data/media" }],
        profiles: [{ id: 1, name: "HD / UHD" }],
      });
    }
    if (path === "/api/admin/jellyfin" || path === "/api/admin/whisparr") {
      const service = path.split("/").at(-1);
      if (probeHeld(path)) await hold(heldProbe);
      if (requestGeneration !== generation)
        return error(res, 409, "Obsolete test request.");
      if (mode[service + "403"]) return error(res, 403, "Administrators only.");
      if (mode[service + "HttpFail"])
        return error(res, 503, "The review status endpoint is unavailable.");
      if (mode[service + "Fail"])
        return json(res, 200, {
          configured: true,
          error: {
            code: "unreachable",
            message: "The review " + service + " server could not be reached.",
          },
        });
      if (service === "whisparr" && !config.whisparr)
        return json(res, 200, { configured: false });
      return json(
        res,
        200,
        service === "jellyfin"
          ? {
              configured: true,
              serverName: "Review media server",
              version: "12.0.0",
            }
          : {
              configured: true,
              appName: "Whisparr",
              version: "3.0.0",
              rootFolders: [
                { id: 1, path: "/data/media" },
                { id: 2, path: "/data/alt" },
              ],
              profiles: [
                { id: 1, name: "HD / UHD" },
                { id: 2, name: "Any" },
              ],
            },
      );
    }
    if (path === "/api/admin/prowlarr" || path === "/api/admin/prowlarr/test") {
      const draftTest = path.endsWith("/test");
      if (probeHeld(path)) await hold(heldProbe);
      if (requestGeneration !== generation)
        return error(res, 409, "Obsolete test request.");
      if (mode.prowlarr403) return error(res, 403, "Administrators only.");
      if (draftTest && mode.prowlarrDraftHttpFail)
        return error(res, 503, "The draft test is unavailable.");
      if (!draftTest && mode.prowlarrHttpFail)
        return error(
          res,
          503,
          "The synthetic Prowlarr status endpoint is unavailable.",
        );
      // No saved connection, or a draft with no URL, answers as
      // unconfigured like the real routes do.
      if (!draftTest && !config.prowlarr)
        return json(res, 200, { configured: false });
      if (draftTest && !request.body?.url?.trim())
        return json(res, 200, { configured: false });
      if (draftTest ? mode.prowlarrDraftFail : mode.prowlarrFail)
        return json(res, 200, {
          configured: true,
          error: {
            code: draftTest ? "upstream_auth" : "unreachable",
            message: draftTest
              ? "The synthetic Prowlarr credential was rejected."
              : "The synthetic Prowlarr server could not be reached.",
          },
        });
      return json(res, 200, {
        configured: true,
        appName: "Prowlarr",
        version: draftTest ? "draft-version" : "3.0.1",
        indexerCount: 4,
      });
    }
    if (
      path === "/api/admin/transmission" ||
      path === "/api/admin/transmission/test"
    ) {
      const draftTest = path.endsWith("/test");
      if (probeHeld(path)) await hold(heldProbe);
      if (requestGeneration !== generation)
        return error(res, 409, "Obsolete test request.");
      // No saved connection, or a draft with no URL, answers as
      // unconfigured like the real routes do.
      if (!draftTest && !config.transmission)
        return json(res, 200, { configured: false });
      if (draftTest && !request.body?.url?.trim())
        return json(res, 200, { configured: false });
      return json(res, 200, {
        configured: true,
        appName: "Transmission",
        version: draftTest ? "draft-version" : "4.0.6",
      });
    }
    if (path.startsWith("/api/admin/providers/")) {
      const provider = path.split("/")[4];
      const draftTest = path.endsWith("/test");
      if (probeHeld(path)) await hold(heldProbe);
      if (requestGeneration !== generation)
        return error(res, 409, "Obsolete test request.");
      if (mode[provider + "403"])
        return error(res, 403, "Administrators only.");
      if (mode[provider + "HttpFail"])
        return error(
          res,
          503,
          "The synthetic provider status endpoint is unavailable.",
        );
      const configured =
        draftTest && request.body?.key
          ? true
          : Boolean(config.providers[provider]?.configured);
      if (!configured) return json(res, 200, { provider, configured: false });
      if (draftTest && mode[provider + "DraftFail"])
        return json(res, 200, {
          provider,
          configured: true,
          verified: false,
          error: {
            code: "upstream_auth",
            message: "The synthetic draft credential was rejected.",
          },
        });
      if (!draftTest && mode[provider + "Reject"])
        return json(res, 200, {
          provider,
          configured: true,
          verified: false,
          error: {
            code: "upstream_auth",
            message: "The synthetic stored credential was rejected.",
          },
          ...(config.providers[provider]?.source === "stored" &&
          !mode[provider + "NoFingerprint"]
            ? { keyFingerprint: "synthetic-" + provider + "-stored-key" }
            : {}),
        });
      if (mode[provider + "Fail"])
        return json(res, 200, {
          provider,
          configured: true,
          verified: false,
          error: {
            code: "upstream_forbidden",
            message: "The synthetic " + provider + " credential was rejected.",
          },
        });
      return json(
        res,
        200,
        configured
          ? {
              provider,
              configured: true,
              verified: true,
              account: "Review account",
            }
          : { provider, configured: false },
      );
    }
    if (path === "/api/admin/prose/check") {
      if (probeHeld(path)) await hold(heldProbe);
      if (requestGeneration !== generation)
        return error(res, 409, "Obsolete test request.");
      if (mode.prose403) return error(res, 403, "Administrators only.");
      return json(res, 200, {
        connected: !mode.proseFail,
        ...(mode.proseFail
          ? { error: "The synthetic chat server is unavailable." }
          : {}),
      });
    }
    // The editor's draft check (typed values, nothing stored) and the model
    // list behind its suggestions; same failure modes as the saved check.
    if (path === "/api/admin/prose/test") {
      if (probeHeld(path)) await hold(heldProbe);
      if (requestGeneration !== generation)
        return error(res, 409, "Obsolete test request.");
      if (mode.prose403) return error(res, 403, "Administrators only.");
      return json(res, 200, {
        connected: !mode.proseFail,
        ...(mode.proseFail
          ? { error: "The synthetic chat server is unavailable." }
          : {}),
      });
    }
    if (path === "/api/admin/prose/models") {
      if (mode.prose403) return error(res, 403, "Administrators only.");
      return json(
        res,
        200,
        mode.proseFail
          ? { models: [], error: "The synthetic chat server is unavailable." }
          : { models: ["synthetic-model"] },
      );
    }
    if (path === "/api/admin/judgment/check") {
      if (probeHeld(path)) await hold(heldProbe);
      if (requestGeneration !== generation)
        return error(res, 409, "Obsolete test request.");
      if (mode.judgment403) return error(res, 403, "Administrators only.");
      return json(res, 200, {
        provider: config.judgment.provider,
        connected: !mode.judgmentFail,
        ...(mode.judgmentFail
          ? { error: "The synthetic AI service is unavailable." }
          : {}),
      });
    }
    return error(res, 404, "Unexpected test API route: " + path);
  }
  const upstream = http.request(
    {
      host: "127.0.0.1",
      port: 16740,
      path: req.url,
      method: req.method,
      headers: { ...req.headers, host: "127.0.0.1:16740" },
    },
    (response) => {
      res.writeHead(response.statusCode, response.headers);
      response.pipe(res);
    },
  );
  upstream.on("error", () =>
    json(res, 502, { error: "Production UI unavailable" }),
  );
  req.pipe(upstream);
});
server.listen(16741, "127.0.0.1");
let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  release(heldConfig);
  release(heldPatch);
  release(heldProbe);
  release(heldBrowse);
  server.closeAllConnections();
  server.close();
  app.kill("SIGTERM");
}
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
app.once("exit", (code) => {
  server.closeAllConnections();
  server.close();
  rmSync(data, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 100,
  });
  process.exit(stopping ? 0 : code || 1);
});
