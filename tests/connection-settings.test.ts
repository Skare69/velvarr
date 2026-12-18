import assert from "node:assert/strict";
import { test } from "node:test";
import "./setup.ts";
import {
  connectionDraft,
  connectionFieldErrors,
  connectionDraftChanged,
  connectionPatch,
  type ConnectionsInfo,
  type ConnectionDraft,
} from "../src/lib/connection-settings.ts";

const settings = (): ConnectionsInfo => ({
  jellyfin: {
    url: "https://jellyfin.example.test",
    externalUrl: "https://watch.example.test",
    serverId: "saved-server",
    libraryIds: ["saved-library"],
    apiKeyConfigured: true,
  },
  whisparr: {
    url: "https://whisparr.example.test",
    apiKeyConfigured: true,
    delivery: {
      enabled: true,
      rootFolderPath: "/data/media",
      qualityProfileId: 7,
      searchOnAdd: false,
    },
    pathMappings: [{ whisparrPrefix: "/data/media", jellyfinPrefix: "/media" }],
  },
});

test("connection edits send only their service and preserve blank saved keys", () => {
  const info = settings();
  const jellyfin = connectionDraft("jellyfin", info);
  jellyfin.externalUrl = " https://watch.example.test/new ";
  assert.deepEqual(connectionPatch("jellyfin", jellyfin, info), {
    jellyfinUrl: info.jellyfin.url,
    jellyfinExternalUrl: "https://watch.example.test/new",
  });
  const whisparr = connectionDraft("whisparr", info);
  whisparr.apiKey = " replacement-key ";
  assert.deepEqual(connectionPatch("whisparr", whisparr, info), {
    whisparrUrl: info.whisparr!.url,
    whisparrApiKey: "replacement-key",
    delivery: info.whisparr!.delivery,
    pathMappings: info.whisparr!.pathMappings,
  });
  jellyfin.apiKey = " new-jellyfin-key ";
  assert.equal(
    connectionPatch("jellyfin", jellyfin, info).jellyfinApiKey,
    "new-jellyfin-key",
  );
});

test("a mapping draft cannot mutate saved settings and can be discarded", () => {
  const info = settings();
  const draft = connectionDraft("whisparr", info);
  draft.pathMappings[0]!.jellyfinPrefix = "/unsaved";
  assert.equal(info.whisparr!.pathMappings[0]!.jellyfinPrefix, "/media");
  assert.equal(connectionDraftChanged("whisparr", draft, info), true);
  assert.deepEqual(connectionDraft("whisparr", info).pathMappings, [
    { whisparrPrefix: "/data/media", jellyfinPrefix: "/media" },
  ]);
});

test("every editable connection field invalidates the saved diagnosis", () => {
  const info = settings();
  const original = connectionDraft("whisparr", info);
  for (const change of [
    { url: "https://elsewhere.example.test" },
    { apiKey: "replacement" },
    { deliveryEnabled: false },
    { rootFolderPath: "/alt" },
    { qualityProfileId: "8" },
    { searchOnAdd: true },
    { pathMappings: [] },
  ])
    assert.equal(
      connectionDraftChanged("whisparr", { ...original, ...change }, info),
      true,
      JSON.stringify(change),
    );
  const jellyfin = connectionDraft("jellyfin", info);
  assert.equal(
    connectionDraftChanged(
      "jellyfin",
      { ...jellyfin, externalUrl: "https://new.example.test" },
      info,
    ),
    true,
  );
  assert.equal(
    connectionDraftChanged(
      "jellyfin",
      { ...jellyfin, url: "https://new.example.test" },
      info,
    ),
    true,
  );
  assert.equal(
    connectionDraftChanged(
      "jellyfin",
      { ...jellyfin, apiKey: "replacement" },
      info,
    ),
    true,
  );
  assert.equal(
    connectionDraftChanged(
      "jellyfin",
      { ...jellyfin, url: " " + jellyfin.url + " ", apiKey: " " },
      info,
    ),
    false,
  );
  assert.equal(
    connectionDraftChanged(
      "jellyfin",
      { ...jellyfin, rootFolderPath: "/unused" },
      info,
    ),
    false,
  );
  assert.equal(
    connectionDraftChanged(
      "whisparr",
      { ...original, externalUrl: "https://unused.example.test" },
      info,
    ),
    false,
  );
});

test("first-time Whisparr configuration does not require delivery, but retains path mappings", () => {
  const info = { ...settings(), whisparr: null };
  const draft = {
    ...connectionDraft("whisparr", info),
    url: "https://whisparr.example.test",
    apiKey: "new-key",
    pathMappings: [
      { whisparrPrefix: " /downloads ", jellyfinPrefix: " /media " },
      { whisparrPrefix: " ", jellyfinPrefix: "" },
    ],
  };
  assert.deepEqual(connectionPatch("whisparr", draft, info), {
    whisparrUrl: draft.url,
    whisparrApiKey: "new-key",
    pathMappings: [{ whisparrPrefix: "/downloads", jellyfinPrefix: "/media" }],
  });
  assert.throws(
    () => connectionPatch("whisparr", { ...draft, apiKey: " " }, info),
    { message: "A Whisparr API key is required for a new connection." },
  );
});

test("disabling delivery preserves roots, profiles, mappings and search preference", () => {
  const info = settings();
  const draft = {
    ...connectionDraft("whisparr", info),
    deliveryEnabled: false,
  };
  assert.deepEqual(connectionPatch("whisparr", draft, info).delivery, {
    ...info.whisparr!.delivery,
    enabled: false,
  });
  assert.deepEqual(
    connectionPatch("whisparr", draft, info).pathMappings,
    info.whisparr!.pathMappings,
  );
});

test("incomplete connection and delivery drafts fail before persistence", () => {
  const info = settings();
  const draft = connectionDraft("whisparr", info);
  for (const qualityProfileId of ["", "0", "-1", "1.5", "not-a-number"])
    assert.throws(
      () => connectionPatch("whisparr", { ...draft, qualityProfileId }, info),
      /quality profile/,
    );
  assert.throws(
    () => connectionPatch("whisparr", { ...draft, rootFolderPath: " " }, info),
    /root folder is required/,
  );
  for (const pair of [
    { whisparrPrefix: "/downloads", jellyfinPrefix: "" },
    { whisparrPrefix: " ", jellyfinPrefix: "/media" },
  ])
    assert.throws(
      () =>
        connectionPatch("whisparr", { ...draft, pathMappings: [pair] }, info),
      /both a Whisparr prefix and a Jellyfin prefix/,
    );
  const jf = connectionDraft("jellyfin", info);
  assert.throws(
    () => connectionPatch("jellyfin", { ...jf, url: " " }, info),
    /URLs? are required/,
  );
  assert.throws(
    () => connectionPatch("jellyfin", { ...jf, externalUrl: " " }, info),
    /URLs? are required/,
  );
});

test("blank Whisparr Save cannot silently remove a configured connection", () => {
  const info = settings();
  assert.throws(
    () =>
      connectionPatch(
        "whisparr",
        { ...connectionDraft("whisparr", info), url: "" },
        info,
      ),
    /use Remove connection/,
  );
  const empty = { ...info, whisparr: null };
  assert.throws(
    () =>
      connectionPatch("whisparr", connectionDraft("whisparr", empty), empty),
    /Enter a Whisparr URL and API key/,
  );
});

test("loading a connection without configuration creates an empty, independent draft", () => {
  const expected: ConnectionDraft = {
    url: "",
    externalUrl: "",
    apiKey: "",
    deliveryEnabled: false,
    rootFolderPath: "",
    qualityProfileId: "",
    searchOnAdd: true,
    pathMappings: [],
  };
  const jellyfin = connectionDraft("jellyfin");
  const whisparr = connectionDraft("whisparr");
  assert.deepEqual(jellyfin, expected);
  assert.deepEqual(whisparr, expected);
  whisparr.pathMappings.push({
    whisparrPrefix: "/unsaved",
    jellyfinPrefix: "/draft",
  });
  assert.deepEqual(jellyfin, expected);
  assert.deepEqual(connectionDraft("whisparr"), expected);
});

test("connection field errors share the save validator and identify each invalid control", () => {
  const info = settings();
  const jf = connectionDraft("jellyfin", info);
  jf.url = " ";
  jf.externalUrl = "";
  assert.deepEqual(Object.keys(connectionFieldErrors("jellyfin", jf, info)), [
    "url",
    "externalUrl",
  ]);
  const w = connectionDraft("whisparr", info);
  w.qualityProfileId = "0";
  w.rootFolderPath = " ";
  const errors = connectionFieldErrors("whisparr", w, info);
  assert.deepEqual(Object.keys(errors), ["qualityProfileId", "rootFolderPath"]);
  assert.throws(() => connectionPatch("whisparr", w, info), {
    message: errors.qualityProfileId,
  });
  w.qualityProfileId = "7";
  w.rootFolderPath = "/data/media";
  assert.deepEqual(connectionFieldErrors("whisparr", w, info), {});
});

test("whitespace-padded values still compare equal to the saved draft", () => {
  const info = settings();
  const jellyfin = connectionDraft("jellyfin", info);
  assert.equal(
    connectionDraftChanged(
      "jellyfin",
      { ...jellyfin, externalUrl: ` ${jellyfin.externalUrl} ` },
      info,
    ),
    false,
  );
  const whisparr = connectionDraft("whisparr", info);
  assert.equal(
    connectionDraftChanged(
      "whisparr",
      {
        ...whisparr,
        url: ` ${whisparr.url} `,
        rootFolderPath: ` ${whisparr.rootFolderPath} `,
        pathMappings: [
          {
            whisparrPrefix: ` ${whisparr.pathMappings[0]!.whisparrPrefix} `,
            jellyfinPrefix: ` ${whisparr.pathMappings[0]!.jellyfinPrefix} `,
          },
        ],
      },
      info,
    ),
    false,
  );
});

test("saving trims padded url and root folder values", () => {
  const info = settings();
  const draft = {
    ...connectionDraft("whisparr", info),
    url: ` ${info.whisparr!.url} `,
    rootFolderPath: ` ${info.whisparr!.delivery!.rootFolderPath} `,
  };
  assert.deepEqual(connectionPatch("whisparr", draft, info), {
    whisparrUrl: info.whisparr!.url,
    delivery: { ...info.whisparr!.delivery, rootFolderPath: "/data/media" },
    pathMappings: info.whisparr!.pathMappings,
  });
});

test("a whitespace-only Whisparr URL still reports the url error", () => {
  const info = settings();
  const draft = { ...connectionDraft("whisparr", info), url: "   " };
  assert.deepEqual(connectionFieldErrors("whisparr", draft, info), {
    url: "Enter a Whisparr URL, or use Remove connection to remove it.",
  });
});

test("saved or newly enabled delivery still requires a valid profile, and profile 1 is valid", () => {
  const info = settings();
  const disabled = {
    ...connectionDraft("whisparr", info),
    deliveryEnabled: false,
    qualityProfileId: "",
  };
  assert.deepEqual(connectionFieldErrors("whisparr", disabled, info), {
    qualityProfileId: "Choose a quality profile (a positive whole number).",
  });
  const unsaved = { ...info, whisparr: { ...info.whisparr!, delivery: null } };
  const enabled = {
    ...connectionDraft("whisparr", unsaved),
    deliveryEnabled: true,
    rootFolderPath: "/data/unsaved",
  };
  assert.deepEqual(connectionFieldErrors("whisparr", enabled, unsaved), {
    qualityProfileId: "Choose a quality profile (a positive whole number).",
  });
  assert.deepEqual(
    connectionFieldErrors(
      "whisparr",
      { ...connectionDraft("whisparr", info), qualityProfileId: "1" },
      info,
    ),
    {},
  );
});

test("one incomplete mapping fails persistence even beside complete ones", () => {
  const info = settings();
  const draft = {
    ...connectionDraft("whisparr", info),
    pathMappings: [
      { whisparrPrefix: "/downloads", jellyfinPrefix: "" },
      { whisparrPrefix: "/tv", jellyfinPrefix: "/media/tv" },
    ],
  };
  assert.throws(
    () => connectionPatch("whisparr", draft, info),
    /both a Whisparr prefix and a Jellyfin prefix/,
  );
});

test("Prowlarr drafts read the saved url and change only for a typed key or a moved url", () => {
  const info = {
    ...settings(),
    prowlarr: { url: "https://prowlarr.example.test", apiKeyConfigured: true },
  };
  const draft = connectionDraft("prowlarr", info);
  assert.equal(draft.url, "https://prowlarr.example.test");
  assert.equal(draft.apiKey, "", "the saved key never rides on a draft");
  assert.equal(connectionDraftChanged("prowlarr", draft, info), false);
  assert.equal(
    connectionDraftChanged(
      "prowlarr",
      { ...draft, apiKey: " replacement " },
      info,
    ),
    true,
    "a typed key is a change even beside an unchanged url",
  );
  assert.equal(
    connectionDraftChanged(
      "prowlarr",
      { ...draft, url: "https://moved.example.test" },
      info,
    ),
    true,
    "a moved url is a change even with a blank key field",
  );
  assert.equal(
    connectionDraftChanged(
      "prowlarr",
      { ...draft, url: ` ${draft.url} `, apiKey: " " },
      info,
    ),
    false,
    "padded values still compare equal to the saved draft",
  );
});

test("Prowlarr field errors and patches follow the saved connection's key state", () => {
  const stored = {
    ...settings(),
    prowlarr: { url: "https://prowlarr.example.test", apiKeyConfigured: true },
  };
  const fresh = { ...settings(), prowlarr: null };
  // A blank url on a stored connection names Remove connection; a new
  // connection asks for url and key, and no key error rides beside it.
  assert.deepEqual(
    connectionFieldErrors(
      "prowlarr",
      { ...connectionDraft("prowlarr", stored), url: "" },
      stored,
    ),
    { url: "Enter a Prowlarr URL, or use Remove connection to remove it." },
  );
  assert.deepEqual(
    connectionFieldErrors(
      "prowlarr",
      connectionDraft("prowlarr", fresh),
      fresh,
    ),
    {
      url: "Enter a Prowlarr URL and API key, then save to check the connection.",
    },
  );
  // A whitespace-only url still reports the url error.
  assert.deepEqual(
    connectionFieldErrors(
      "prowlarr",
      { ...connectionDraft("prowlarr", stored), url: "   " },
      stored,
    ),
    { url: "Enter a Prowlarr URL, or use Remove connection to remove it." },
  );
  // A stored connection whose key is missing demands the key once a url
  // exists, while a blank url stops at the url error.
  const keyless = {
    ...settings(),
    prowlarr: { url: "https://prowlarr.example.test", apiKeyConfigured: false },
  };
  assert.deepEqual(
    connectionFieldErrors(
      "prowlarr",
      connectionDraft("prowlarr", keyless),
      keyless,
    ),
    { apiKey: "A Prowlarr API key is required for a new connection." },
  );
  assert.deepEqual(
    connectionFieldErrors(
      "prowlarr",
      { ...connectionDraft("prowlarr", keyless), url: " " },
      keyless,
    ),
    { url: "Enter a Prowlarr URL, or use Remove connection to remove it." },
  );
  // A configured stored connection with a blank draft key has no errors.
  assert.deepEqual(
    connectionFieldErrors(
      "prowlarr",
      connectionDraft("prowlarr", stored),
      stored,
    ),
    {},
  );

  // A save sends only the Prowlarr fields; a blank key field keeps the
  // stored key, so no key field crosses the wire at all.
  assert.deepEqual(
    connectionPatch(
      "prowlarr",
      {
        ...connectionDraft("prowlarr", fresh),
        url: " https://prowlarr.example.test ",
        apiKey: " new-key ",
      },
      fresh,
    ),
    { prowlarrUrl: "https://prowlarr.example.test", prowlarrApiKey: "new-key" },
  );
  assert.deepEqual(
    connectionPatch(
      "prowlarr",
      { ...connectionDraft("prowlarr", stored), apiKey: " new-key " },
      stored,
    ),
    {
      prowlarrUrl: "https://prowlarr.example.test",
      prowlarrApiKey: "new-key",
    },
  );
  assert.deepEqual(
    connectionPatch(
      "prowlarr",
      {
        ...connectionDraft("prowlarr", stored),
        url: " https://moved.example.test ",
      },
      stored,
    ),
    { prowlarrUrl: "https://moved.example.test" },
  );
  // Save refuses with the first field error message.
  assert.throws(
    () =>
      connectionPatch(
        "prowlarr",
        { ...connectionDraft("prowlarr", stored), url: " " },
        stored,
      ),
    { message: "Enter a Prowlarr URL, or use Remove connection to remove it." },
  );
  assert.throws(
    () =>
      connectionPatch(
        "prowlarr",
        connectionDraft("prowlarr", keyless),
        keyless,
      ),
    { message: "A Prowlarr API key is required for a new connection." },
  );
});
