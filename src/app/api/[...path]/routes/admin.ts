import {
  readJson,
  fieldUrl,
  fieldBool,
  fieldRole,
  fieldIds,
  optionalText,
  requireId,
  optionalBool,
} from "../parse.ts";
import { type AuthContext, json, requireLiveAdmin } from "../admission.ts";
import type {
  AdminAccount,
  IntegrationConfig,
  WhisparrDelivery,
  WhisparrPathMapping,
  ProviderCheck,
  CredentialProvider,
} from "../../../../lib/contracts.ts";
import {
  isJudgmentProvider,
  isOllamaModel,
  isProseChatModel,
} from "../../../../lib/contracts.ts";
import {
  countRequestsByAccount,
  getAccount,
  getConfig,
  importAccounts,
  listAccounts,
  saveConfig,
  updateAccount,
} from "../../../../server/storage.ts";
import {
  AppError,
  upstreamCheckError,
  validateBaseUrl,
  validateToken,
  rateLimitSnapshot,
} from "../../../../server/http.ts";
import {
  getServer,
  getUserImage,
  listLibraries,
  listUsers,
  getJellyfinStatus,
} from "../../../../server/jellyfin.ts";
import { privateImageResponse } from "./library.ts";
import {
  credentialFingerprint,
  getProviderStatus,
  rejectedKeyClearAllowed,
  storedProviderCredential,
} from "../../../../server/providers.ts";
import {
  judgmentConfiguration,
  checkJudgmentConnection,
} from "../../../../server/judgment.ts";
import {
  checkProseChat,
  listProseModels,
  proseChatConfiguration,
  testProseChat,
} from "../../../../server/prose-chat.ts";
import { getWhisparrStatus } from "../../../../server/whisparr.ts";
import { getProwlarrStatus } from "../../../../server/prowlarr.ts";
import { transmissionStatus } from "../../../../server/transmission.ts";
import {
  discordConfiguration,
  parseDiscordWebhook,
  type DiscordCheck,
} from "../../../../lib/discord-settings.ts";
import { checkDiscordConnection } from "../../../../server/notify.ts";

export function integrationsShape(config: IntegrationConfig) {
  return {
    jellyfin: {
      url: config.jellyfin.url,
      externalUrl: config.jellyfin.externalUrl,
      serverId: config.jellyfin.serverId,
      libraryIds: config.jellyfin.libraryIds,
      apiKeyConfigured: config.jellyfin.apiKey.length > 0,
    },
    whisparr: config.whisparr
      ? {
          url: config.whisparr.url,
          apiKeyConfigured: config.whisparr.apiKey.length > 0,
          delivery: config.whisparr.delivery ?? null,
          pathMappings: config.whisparr.pathMappings ?? [],
        }
      : null,
    prowlarr: config.prowlarr
      ? {
          url: config.prowlarr.url,
          apiKeyConfigured: config.prowlarr.apiKey.length > 0,
        }
      : null,
    transmission: config.transmission
      ? {
          url: config.transmission.url,
          username: config.transmission.username ?? null,
          downloadDir: config.transmission.downloadDir,
          passwordConfigured: (config.transmission.password ?? "").length > 0,
        }
      : null,
    judgment: judgmentConfiguration(config.providers),
    proseChat: proseChatConfiguration(config.providers),
    discord: discordConfiguration(config.discord),
    providers: {
      tpdb: providerShape(config.providers?.tpdbApiToken, "TPDB_API_TOKEN"),
      stashdb: providerShape(
        config.providers?.stashdbApiKey,
        "STASHDB_API_KEY",
      ),
      typesafe: providerShape(
        config.providers?.typesafeApiKey,
        "TYPESAFE_API_KEY",
      ),
    },
  };
}

export function providerShape(
  stored: string | undefined,
  envName: string,
): { configured: boolean; source: "stored" | "environment" } {
  if (typeof stored === "string" && stored !== "") {
    return { configured: true, source: "stored" };
  }
  const env = process.env[envName];
  return {
    configured: typeof env === "string" && env !== "",
    source: "environment",
  };
}

/** Every admin route reads its body through here: admission checked the
 *  role before the body arrived, so the live session is checked again after
 *  the read (an admin demoted or disabled mid-body gets 403). */
async function readAdminJson(
  request: Request,
  ctx: AuthContext,
): Promise<Record<string, unknown>> {
  const body = await readJson(request);
  requireLiveAdmin(ctx);
  return body;
}

export async function adminUsers(ctx: AuthContext): Promise<Response> {
  const [views, users] = await Promise.all([
    listLibraries(ctx.config, ctx.token),
    listUsers(ctx.config),
  ]);
  const configured = new Set(ctx.config.jellyfin.libraryIds);
  const avatarTags = new Map(
    users.filter((u) => u.imageTag).map((u) => [u.id, u.imageTag as string]),
  );
  const counts = countRequestsByAccount();
  return json({
    accounts: listAccounts().map((account): AdminAccount => {
      const tag = avatarTags.get(account.id);
      return {
        ...account,
        requestCount: counts.get(account.id) ?? 0,
        ...(tag ? { avatarTag: tag } : {}),
      };
    }),
    libraries: views.filter((library) => configured.has(library.id)),
  });
}

/** One account's Jellyfin avatar bytes: admin rows ask by id, every account
 *  asks for its own through /api/me/avatar. No upstream avatar is a 404.
 *  Never browser-cached: /api/me/avatar is one URL for every account. */
export async function userAvatar(
  ctx: AuthContext,
  id: string,
): Promise<Response> {
  return privateImageResponse(await getUserImage(ctx.config, requireId(id)));
}

export async function adminImport(
  request: Request,
  ctx: AuthContext,
): Promise<Response> {
  await readAdminJson(request, ctx);
  const imported = importAccounts(await listUsers(ctx.config));
  return json({ accounts: imported });
}

export async function adminUpdateUser(
  request: Request,
  ctx: AuthContext,
  id: string,
): Promise<Response> {
  const body = await readAdminJson(request, ctx);
  const target = getAccount(requireId(id));
  if (!target) throw new AppError(404, "not_found", "Account not found.");
  const enabled = fieldBool(body, "enabled");
  const role = fieldRole(body, "role");
  const libraryIds = fieldIds(body, "libraryIds");
  const autoApprove = optionalBool(body, "autoApprove");
  const proseSearch = optionalBool(body, "proseSearch");
  const mergeDuplicates = optionalBool(body, "mergeDuplicates");
  const configured = new Set(ctx.config.jellyfin.libraryIds);
  if (libraryIds.some((libraryId) => !configured.has(libraryId))) {
    throw new AppError(400, "invalid_field", "Unknown library selected.");
  }
  if (target.isOwner && (!enabled || role !== "admin")) {
    throw new AppError(
      403,
      "forbidden",
      "The owner account cannot be disabled or demoted.",
    );
  }
  const account = updateAccount(target.id, {
    enabled,
    role,
    libraryIds,
    ...(autoApprove !== undefined ? { autoApprove } : {}),
    ...(proseSearch !== undefined ? { proseSearch } : {}),
    ...(mergeDuplicates !== undefined ? { mergeDuplicates } : {}),
  });
  return json({ account });
}

/** Provider credentials: omitted key = unchanged, "" = clear (falls back to
 * the environment). Verify happens via /api/admin/providers. */
export function nextProviderCredentials(
  existing: IntegrationConfig["providers"],
  body: Record<string, unknown>,
): IntegrationConfig["providers"] {
  const tpdbApiToken = optionalText(body, "tpdbApiToken", 1024);
  const stashdbApiKey = optionalText(body, "stashdbApiKey", 512);
  const typesafeApiKey = optionalText(body, "typesafeApiKey", 512);
  const judgmentProvider = optionalText(body, "judgmentProvider", 16)?.trim();
  const ollamaUrl = optionalText(body, "ollamaUrl", 2048)?.trim();
  const ollamaModel = optionalText(body, "ollamaModel", 128)?.trim();
  if (
    judgmentProvider !== undefined &&
    judgmentProvider !== "" &&
    !isJudgmentProvider(judgmentProvider)
  ) {
    throw new AppError(
      400,
      "invalid_field",
      "Judgment provider must be typesafe, ollama, or none.",
    );
  }
  if (ollamaModel && !isOllamaModel(ollamaModel)) {
    throw new AppError(400, "invalid_field", "Invalid Ollama model name.");
  }
  const touchesProse = PROSE_CHAT_FIELDS.some((key) => body[key] !== undefined);
  if (
    tpdbApiToken === undefined &&
    stashdbApiKey === undefined &&
    typesafeApiKey === undefined &&
    judgmentProvider === undefined &&
    ollamaUrl === undefined &&
    ollamaModel === undefined &&
    !touchesProse
  ) {
    return existing;
  }
  // A save that does not touch the prose card carries its values over as
  // stored, without re-validating them.
  const prose: ProseChatFields = touchesProse
    ? nextProseChat(existing, body)
    : {
        proseChatEnabled: existing?.proseChatEnabled,
        proseChatUrl: existing?.proseChatUrl,
        proseChatModel: existing?.proseChatModel,
        proseChatApiKey: existing?.proseChatApiKey,
      };
  const providers: NonNullable<IntegrationConfig["providers"]> = {
    judgmentProvider:
      judgmentProvider === undefined
        ? existing?.judgmentProvider
        : judgmentProvider === ""
          ? undefined
          : judgmentProvider,
    ollamaUrl:
      ollamaUrl === undefined
        ? existing?.ollamaUrl
        : ollamaUrl === ""
          ? undefined
          : validateBaseUrl(ollamaUrl),
    ollamaModel:
      ollamaModel === undefined
        ? existing?.ollamaModel
        : ollamaModel === ""
          ? undefined
          : ollamaModel,
    tpdbApiToken:
      tpdbApiToken === undefined
        ? existing?.tpdbApiToken
        : tpdbApiToken === ""
          ? undefined
          : tpdbApiToken.trim(),
    stashdbApiKey:
      stashdbApiKey === undefined
        ? existing?.stashdbApiKey
        : stashdbApiKey === ""
          ? undefined
          : stashdbApiKey.trim(),
    typesafeApiKey:
      typesafeApiKey === undefined
        ? existing?.typesafeApiKey
        : typesafeApiKey === ""
          ? undefined
          : typesafeApiKey.trim(),
    ...prose,
  };
  if (
    providers.tpdbApiToken === undefined &&
    providers.stashdbApiKey === undefined &&
    providers.typesafeApiKey === undefined &&
    providers.judgmentProvider === undefined &&
    providers.ollamaUrl === undefined &&
    providers.ollamaModel === undefined &&
    providers.proseChatEnabled === undefined &&
    providers.proseChatUrl === undefined &&
    providers.proseChatModel === undefined &&
    providers.proseChatApiKey === undefined
  ) {
    return undefined;
  }
  return providers;
}

const PROSE_CHAT_FIELDS = [
  "proseChatEnabled",
  "proseChatUrl",
  "proseChatModel",
  "proseChatApiKey",
] as const;

type ProseChatFields = Pick<
  NonNullable<IntegrationConfig["providers"]>,
  (typeof PROSE_CHAT_FIELDS)[number]
>;

/** Natural-language search settings: omitted = unchanged; "" clears the key,
 * and a blank URL or model is refused while On and keeps the stored value
 * while Off. On is stored as true, Off as an omitted field. */
function nextProseChat(
  existing: IntegrationConfig["providers"],
  body: Record<string, unknown>,
): ProseChatFields {
  const enabled =
    optionalBool(body, "proseChatEnabled") ??
    existing?.proseChatEnabled ??
    false;
  const rawUrl = optionalText(body, "proseChatUrl", 2048)?.trim();
  const rawModel = optionalText(body, "proseChatModel", 128)?.trim();
  const rawKey = optionalText(body, "proseChatApiKey", 512);
  const missingUrl = () =>
    new AppError(
      400,
      "invalid_url",
      "A valid integration base URL is required.",
    );
  const missingModel = () =>
    new AppError(400, "invalid_field", "Enter the chat model name.");
  if (rawUrl === "" && enabled) throw missingUrl();
  const url =
    rawUrl === undefined || rawUrl === ""
      ? existing?.proseChatUrl
      : validateBaseUrl(rawUrl);
  if (rawModel === "" && enabled) throw missingModel();
  if (rawModel && !isProseChatModel(rawModel)) {
    throw new AppError(
      400,
      "invalid_field",
      "The model name must have 1 to 128 characters and no control characters.",
    );
  }
  const model = rawModel ? rawModel : existing?.proseChatModel;
  let apiKey = existing?.proseChatApiKey;
  if (rawKey === "") {
    apiKey = undefined;
  } else if (rawKey !== undefined) {
    apiKey = rawKey.trim();
    if (!/^[\x21-\x7E]{1,512}$/.test(apiKey)) {
      throw new AppError(
        400,
        "invalid_field",
        "The API key must be printable ASCII without spaces.",
      );
    }
  } else if (
    apiKey &&
    existing?.proseChatUrl &&
    url &&
    url !== existing.proseChatUrl
  ) {
    // The stored key never follows its URL to another origin.
    const moved =
      "The server address moved to another origin. Enter the API key again.";
    apiKey = savedKeyForUrl({
      url,
      saved: { url: existing.proseChatUrl, apiKey },
      supplied: undefined,
      messages: { missing: moved, moved },
    });
  }
  if (enabled && !url) throw missingUrl();
  if (enabled && !model) throw missingModel();
  return {
    ...(enabled ? { proseChatEnabled: true } : {}),
    proseChatUrl: url,
    proseChatModel: model,
    proseChatApiKey: apiKey,
  };
}

/** The stored key follows its URL only within one origin: a cross-origin
 * move must present the key again, and the check runs before any upstream
 * call so the stored secret never reaches the new host. Shared by the save
 * paths and the draft connection tests, so the two can never drift. Both
 * URLs are validateBaseUrl outputs, so they always parse. */
function savedKeyForUrl(input: {
  url: string;
  saved: { url: string; apiKey: string } | undefined;
  supplied: string | undefined;
  messages: { missing: string; moved: string };
}): string {
  if (input.supplied !== undefined && input.supplied !== "")
    return input.supplied;
  if (
    input.saved !== undefined &&
    new URL(input.url).origin === new URL(input.saved.url).origin
  )
    return input.saved.apiKey;
  throw new AppError(
    400,
    "invalid_field",
    input.saved === undefined ? input.messages.missing : input.messages.moved,
  );
}

/** The URL and key of a natural-language search draft (editor check, model
 * list). The key is optional for this server: a typed key wins; a blank one
 * reuses the stored key only on the stored URL's origin, so the stored
 * secret never reaches another host; otherwise no key is sent. */
async function proseDraftTarget(
  request: Request,
  ctx: AuthContext,
): Promise<{
  body: Record<string, unknown>;
  url: string;
  apiKey: string | undefined;
}> {
  const body = await readAdminJson(request, ctx);
  const url = fieldUrl(body, "url");
  const typed = optionalText(body, "apiKey", 512)?.trim();
  if (typed && !/^[\x21-\x7E]{1,512}$/.test(typed)) {
    throw new AppError(
      400,
      "invalid_field",
      "The API key must be printable ASCII without spaces.",
    );
  }
  const saved = ctx.config.providers;
  const apiKey = typed
    ? typed
    : saved?.proseChatApiKey &&
        saved.proseChatUrl &&
        new URL(saved.proseChatUrl).origin === new URL(url).origin
      ? saved.proseChatApiKey
      : undefined;
  return { body, url, apiKey };
}

/** The upstream half of a Jellyfin connection change, shared by the save path
 * and the draft test: the endpoint must answer for the stored server identity
 * (public /System/Info/Public, no key needed) and the key must enumerate
 * users like the administrator key. */
async function checkJellyfinDraft(
  draft: IntegrationConfig["jellyfin"],
): Promise<void> {
  const server = await getServer(draft.url);
  if (server.id !== draft.serverId) {
    throw new AppError(
      400,
      "server_mismatch",
      "Jellyfin server identity cannot change, only its address.",
    );
  }
  await listUsers({ jellyfin: draft });
}

/** Jellyfin connection patch: address and key may change, server identity
 * may not. Authorization for this change is the admin session itself:
 * requireAdmin re-validates the caller upstream on every request (identity,
 * disabled, remote access) and guardMutation rejects foreign origins. No
 * password re-auth: it would re-authenticate under the shared DeviceId,
 * invalidating the caller's own Jellyfin token and logging the admin out. */
async function nextJellyfin(
  current: IntegrationConfig["jellyfin"],
  body: Record<string, unknown>,
): Promise<IntegrationConfig["jellyfin"]> {
  const url = fieldUrl(body, "jellyfinUrl");
  const externalUrl = fieldUrl(body, "jellyfinExternalUrl");
  const apiKey = savedKeyForUrl({
    url,
    saved: current,
    supplied: optionalText(body, "jellyfinApiKey", 512),
    messages: {
      missing: "jellyfinApiKey is required.",
      moved:
        "jellyfinApiKey is required when jellyfinUrl moves to a different origin.",
    },
  });
  const jellyfin = {
    url,
    externalUrl,
    apiKey,
    serverId: current.serverId,
    libraryIds: current.libraryIds,
  };
  await checkJellyfinDraft(jellyfin);
  return jellyfin;
}

/** Omitted key preserves what is stored; present key must be complete. */
export function parseDelivery(raw: unknown): WhisparrDelivery | undefined {
  if (raw === undefined) return undefined;
  const invalid = () =>
    new AppError(400, "invalid_field", "Invalid Whisparr delivery settings.");
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw invalid();
  }
  const d = raw as Record<string, unknown>;
  if (
    typeof d.enabled !== "boolean" ||
    typeof d.rootFolderPath !== "string" ||
    d.rootFolderPath.length > 1024 ||
    typeof d.qualityProfileId !== "number" ||
    !Number.isInteger(d.qualityProfileId) ||
    d.qualityProfileId < 1 ||
    typeof d.searchOnAdd !== "boolean" ||
    (d.enabled && d.rootFolderPath === "")
  ) {
    throw invalid();
  }
  return {
    enabled: d.enabled,
    rootFolderPath: d.rootFolderPath,
    qualityProfileId: d.qualityProfileId,
    searchOnAdd: d.searchOnAdd,
  };
}

export function parsePathMappings(
  raw: unknown,
): WhisparrPathMapping[] | undefined {
  if (raw === undefined) return undefined;
  const invalid = () =>
    new AppError(400, "invalid_field", "Invalid Whisparr path mappings.");
  if (!Array.isArray(raw) || raw.length > 50) throw invalid();
  const mapped: WhisparrPathMapping[] = [];
  for (const entry of raw) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      throw invalid();
    }
    const e = entry as Record<string, unknown>;
    if (
      typeof e.whisparrPrefix !== "string" ||
      e.whisparrPrefix === "" ||
      e.whisparrPrefix.length > 1024 ||
      typeof e.jellyfinPrefix !== "string" ||
      e.jellyfinPrefix === "" ||
      e.jellyfinPrefix.length > 1024
    ) {
      throw invalid();
    }
    mapped.push({
      whisparrPrefix: e.whisparrPrefix,
      jellyfinPrefix: e.jellyfinPrefix,
    });
  }
  return mapped;
}

/** Whisparr patch: a blank URL removes the connection, delivery settings are
 * stored only with one. Omitted keys preserve what is already configured,
 * but a stored key follows the URL only within one origin. */
export function nextWhisparr(
  current: IntegrationConfig["whisparr"],
  body: Record<string, unknown>,
): IntegrationConfig["whisparr"] {
  let whisparr = current;
  const url = optionalText(body, "whisparrUrl", 2048);
  if (url === "") {
    if (optionalText(body, "whisparrApiKey", 512) !== undefined)
      throw new AppError(
        400,
        "invalid_field",
        "A Whisparr API key requires a Whisparr URL; clear the key to remove Whisparr.",
      );
    whisparr = undefined;
  } else if (url !== undefined) {
    const supplied = optionalText(body, "whisparrApiKey", 512);
    // Same origin rule as Jellyfin (savedKeyForUrl): a stored key follows
    // its URL only within one origin; a move to a new host must present the
    // key again, before any upstream call.
    const apiKey = savedKeyForUrl({
      url,
      saved: whisparr,
      supplied,
      messages: {
        missing: "Whisparr API key is required with a Whisparr URL.",
        moved:
          "Whisparr API key is required when the Whisparr URL moves to a different origin.",
      },
    });
    whisparr = { url: validateBaseUrl(url), apiKey };
  }
  const delivery = parseDelivery(body.delivery) ?? whisparr?.delivery;
  const pathMappings =
    parsePathMappings(body.pathMappings) ?? whisparr?.pathMappings;
  if (
    (body.delivery !== undefined || body.pathMappings !== undefined) &&
    !whisparr
  ) {
    throw new AppError(
      400,
      "invalid_field",
      "Whisparr must be configured to set delivery settings.",
    );
  }
  if (!whisparr) return undefined;
  return {
    ...whisparr,
    ...(delivery ? { delivery } : {}),
    ...(pathMappings ? { pathMappings } : {}),
  };
}

const PROWLARR_FIELDS = ["prowlarrUrl", "prowlarrApiKey"];

/** Prowlarr patch: the Whisparr rules — a blank URL removes the connection
 * and a stored key follows its URL only within one origin — plus one
 * stricter check: a key sent with no URL field at all is refused instead of
 * ignored, because a lone key is never a valid half-connection. */
export function nextProwlarr(
  current: IntegrationConfig["prowlarr"],
  body: Record<string, unknown>,
): IntegrationConfig["prowlarr"] {
  const url = optionalText(body, "prowlarrUrl", 2048);
  const supplied = optionalText(body, "prowlarrApiKey", 512);
  if (url === undefined) {
    if (supplied !== undefined)
      throw new AppError(
        400,
        "invalid_field",
        "A Prowlarr API key requires a Prowlarr URL.",
      );
    return current;
  }
  if (url === "") {
    if (supplied !== undefined)
      throw new AppError(
        400,
        "invalid_field",
        "A Prowlarr API key requires a Prowlarr URL; clear the key to remove Prowlarr.",
      );
    return undefined;
  }
  // Same origin rule as Jellyfin and Whisparr (savedKeyForUrl): a stored
  // key follows its URL only within one origin; a move to a new host must
  // present the key again, before any upstream call.
  const apiKey = savedKeyForUrl({
    url,
    saved: current,
    supplied,
    messages: {
      missing: "Prowlarr API key is required with a Prowlarr URL.",
      moved:
        "Prowlarr API key is required when the Prowlarr URL moves to a different origin.",
    },
  });
  return { url: validateBaseUrl(url), apiKey: validateToken(apiKey.trim()) };
}

const TRANSMISSION_FIELDS = [
  "transmissionUrl",
  "transmissionUsername",
  "transmissionPassword",
  "transmissionDownloadDir",
];

// Control characters never belong in a path the OS must resolve; the same
// class isProseChatModel rejects.
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const PRINTABLE_ASCII_RE = /^[\x21-\x7E]+$/;

/** The effective username and password of one Transmission save or draft,
 * shared so the two can never drift. Username: omitted keeps the stored
 * one, "" clears it, and a non-empty one must be printable ASCII. Password:
 * a supplied non-empty one wins; a blank or omitted one reuses the stored
 * password only when the URL's origin AND the effective username match the
 * stored pair — the stored password never reaches another origin or another
 * username. A save refuses (400) when the change would silently drop a
 * stored password, because it can never be read back; a draft answers by
 * sending no auth. */
function transmissionCredentials(input: {
  url: string;
  saved: IntegrationConfig["transmission"] | undefined;
  suppliedUsername: string | undefined;
  suppliedPassword: string | undefined;
  forSave: boolean;
}): { username?: string; password?: string } {
  const { saved, suppliedPassword, forSave } = input;
  const username =
    input.suppliedUsername === undefined
      ? saved?.username
      : input.suppliedUsername === ""
        ? undefined
        : input.suppliedUsername;
  if (username !== undefined && !PRINTABLE_ASCII_RE.test(username))
    throw new AppError(
      400,
      "invalid_field",
      "The Transmission username must be printable ASCII without spaces.",
    );
  if (
    suppliedPassword !== undefined &&
    suppliedPassword !== "" &&
    !PRINTABLE_ASCII_RE.test(suppliedPassword)
  )
    throw new AppError(
      400,
      "invalid_field",
      "The Transmission password must be printable ASCII without spaces.",
    );
  let password: string | undefined;
  if (suppliedPassword !== undefined && suppliedPassword !== "") {
    password = suppliedPassword;
  } else {
    const sameOrigin =
      saved !== undefined &&
      new URL(input.url).origin === new URL(saved.url).origin;
    const sameUser = (saved?.username ?? undefined) === username;
    if (sameOrigin && sameUser) password = saved?.password;
    else if (forSave && saved?.password)
      throw new AppError(
        400,
        "invalid_field",
        "The Transmission password is required when the URL origin or the username changes.",
      );
  }
  return {
    ...(username !== undefined ? { username } : {}),
    ...(password !== undefined ? { password } : {}),
  };
}

/** The download directory of one Transmission save or draft: required
 * whenever a URL is present, non-empty, within 1024 characters, and free of
 * control characters. Shared so the two paths cannot drift. */
function transmissionDownloadDir(
  body: Record<string, unknown>,
  key: string,
): string {
  const dir = optionalText(body, key, 1024);
  if (dir === undefined || dir.trim() === "")
    throw new AppError(
      400,
      "invalid_field",
      "A Transmission download directory is required with a Transmission URL.",
    );
  if (CONTROL_CHARS_RE.test(dir))
    throw new AppError(
      400,
      "invalid_field",
      "The Transmission download directory cannot contain control characters.",
    );
  return dir;
}

/** Transmission patch: the Prowlarr rules — a blank URL removes the
 * connection and a lone password with no URL is refused — plus the download
 * directory, required whenever a URL is set. The credential rule is
 * stricter than the API-key rule: the stored password follows its URL only
 * within one origin AND the same effective username
 * (see transmissionCredentials). */
export function nextTransmission(
  current: IntegrationConfig["transmission"],
  body: Record<string, unknown>,
): IntegrationConfig["transmission"] {
  const url = optionalText(body, "transmissionUrl", 2048);
  const suppliedPassword = optionalText(body, "transmissionPassword", 512);
  if (url === undefined) {
    if (suppliedPassword !== undefined)
      throw new AppError(
        400,
        "invalid_field",
        "A Transmission password requires a Transmission URL.",
      );
    return current;
  }
  if (url === "") {
    if (suppliedPassword !== undefined)
      throw new AppError(
        400,
        "invalid_field",
        "A Transmission password requires a Transmission URL; clear the password to remove Transmission.",
      );
    return undefined;
  }
  const downloadDir = transmissionDownloadDir(body, "transmissionDownloadDir");
  const validatedUrl = validateBaseUrl(url);
  const { username, password } = transmissionCredentials({
    url: validatedUrl,
    saved: current,
    suppliedUsername: optionalText(body, "transmissionUsername", 128),
    suppliedPassword,
    forSave: true,
  });
  return {
    url: validatedUrl,
    downloadDir,
    ...(username !== undefined ? { username } : {}),
    ...(password !== undefined ? { password } : {}),
  };
}

/** Provider-card PATCH fields: the credential/judgment values plus the
 * rejected-key clear guards. A guarded clear must stay on the
 * provider-only path — that path writes synchronously, so the
 * compare-and-set sits directly next to saveConfig; the mixed path
 * awaits Jellyfin in between and could validate a key that is already
 * gone. */
const PROVIDER_SAVE_FIELDS = [
  "tpdbApiToken",
  "stashdbApiKey",
  "typesafeApiKey",
  "judgmentProvider",
  "ollamaUrl",
  "ollamaModel",
  ...PROSE_CHAT_FIELDS,
  "tpdbApiTokenExpect",
  "stashdbApiKeyExpect",
];

const GUARDED_CLEARS = [
  {
    field: "tpdbApiToken",
    guard: "tpdbApiTokenExpect",
    provider: "tpdb",
    name: "TPDB",
    max: 1024,
  },
  {
    field: "stashdbApiKey",
    guard: "stashdbApiKeyExpect",
    provider: "stashdb",
    name: "StashDB",
    max: 512,
  },
] as const;

/** The rejected-key auto-clear must delete exactly the key its failed
 * check probed. The client echoes the check's keyFingerprint in the
 * guard field; the server compares it against the stored key as it is
 * right now and refuses (409) on any difference, so a key another tab
 * saved while the probe was in flight survives. A clear without a guard
 * (the manual clear dialog) stays unconditional. */
function guardProviderClear(body: Record<string, unknown>): void {
  const guarded = GUARDED_CLEARS.filter(
    (entry) => optionalText(body, entry.guard, 128) !== undefined,
  );
  if (guarded.length === 0) return;
  if (!Object.keys(body).every((k) => PROVIDER_SAVE_FIELDS.includes(k)))
    throw new AppError(
      400,
      "invalid_field",
      "A guarded provider clear carries provider fields only.",
    );
  for (const entry of guarded) {
    const expect = optionalText(body, entry.guard, 128)!;
    if (optionalText(body, entry.field, entry.max) !== "")
      throw new AppError(
        400,
        "invalid_field",
        `${entry.guard} guards a clear of ${entry.field}; send it only with an empty ${entry.field}.`,
      );
    if (
      !rejectedKeyClearAllowed({
        stored: storedProviderCredential(entry.provider),
        expect,
        fingerprint: credentialFingerprint,
      })
    )
      throw new AppError(
        409,
        "provider_key_mismatch",
        `The stored ${entry.name} key changed since its check failed; it was not deleted. Check the connection again.`,
      );
  }
}

const DISCORD_SAVE_FIELDS = ["discordWebhookUrl", "discordIncludeTitles"];

function discordWebhookField(
  body: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (
    typeof value !== "string" ||
    value.length > 2048 ||
    (value !== "" && !parseDiscordWebhook(value))
  )
    throw new AppError(400, "invalid_field", "Invalid Discord webhook URL.");
  return value;
}

function nextDiscord(
  current: IntegrationConfig["discord"],
  body: Record<string, unknown>,
): IntegrationConfig["discord"] {
  const webhookUrl = discordWebhookField(body, "discordWebhookUrl");
  const includeTitles = body.discordIncludeTitles;
  if (
    includeTitles !== undefined &&
    includeTitles !== null &&
    typeof includeTitles !== "boolean"
  )
    throw new AppError(
      400,
      "invalid_field",
      "Include titles must be a boolean or null.",
    );
  const discord = { ...current };
  if (webhookUrl === "") delete discord.webhookUrl;
  else if (webhookUrl !== undefined) discord.webhookUrl = webhookUrl;
  if (includeTitles === null) delete discord.includeTitles;
  else if (includeTitles !== undefined) discord.includeTitles = includeTitles;
  return Object.keys(discord).length ? discord : undefined;
}

async function adminDiscordTest(
  request: Request,
  ctx: AuthContext,
): Promise<Response> {
  const body = await readAdminJson(request, ctx);
  const webhookUrl = discordWebhookField(body, "webhookUrl");
  const result: DiscordCheck = await checkDiscordConnection(
    ctx.config.discord,
    webhookUrl || undefined,
  );
  return json(result);
}

export async function adminUpdateIntegrations(
  request: Request,
  ctx: AuthContext,
): Promise<Response> {
  const body = await readAdminJson(request, ctx);
  let current = getConfig();
  if (!current)
    throw new AppError(409, "not_initialized", "Setup has not been completed.");
  let discord = nextDiscord(current.discord, body);
  // Before any write: the guard compares against the live stored key and
  // must sit directly next to the synchronous provider-only saveConfig.
  guardProviderClear(body);
  // Provider and Discord saves need no Jellyfin/Whisparr probe.
  // These cards must stay editable when another service is down.
  const bodyKeys = Object.keys(body);
  if (
    bodyKeys.length > 0 &&
    bodyKeys.every(
      (k) =>
        PROVIDER_SAVE_FIELDS.includes(k) || DISCORD_SAVE_FIELDS.includes(k),
    )
  ) {
    const providers = nextProviderCredentials(current.providers, body);
    const patched: IntegrationConfig = {
      jellyfin: current.jellyfin,
      ...(current.whisparr ? { whisparr: current.whisparr } : {}),
      ...(current.prowlarr ? { prowlarr: current.prowlarr } : {}),
      ...(current.transmission ? { transmission: current.transmission } : {}),
      ...(providers ? { providers } : {}),
      ...(discord ? { discord } : {}),
    };
    saveConfig(patched);
    return json(integrationsShape(patched));
  }
  // Whisparr-only saves never touch Jellyfin either: the Whisparr card sends
  // just its fields, and re-validating the Jellyfin connection would make
  // Whisparr uneditable whenever Jellyfin is briefly down. A Jellyfin-only
  // body needs no branch: nextWhisparr preserves a Whisparr the body omits.
  if (
    bodyKeys.length > 0 &&
    bodyKeys.every((k) =>
      ["whisparrUrl", "whisparrApiKey", "delivery", "pathMappings"].includes(k),
    )
  ) {
    const whisparr = nextWhisparr(current.whisparr, body);
    const patched: IntegrationConfig = {
      jellyfin: current.jellyfin,
      ...(whisparr ? { whisparr } : {}),
      ...(current.prowlarr ? { prowlarr: current.prowlarr } : {}),
      ...(current.transmission ? { transmission: current.transmission } : {}),
      ...(current.providers ? { providers: current.providers } : {}),
      ...(discord ? { discord } : {}),
    };
    saveConfig(patched);
    return json(integrationsShape(patched));
  }
  // Prowlarr-only saves stay off the Jellyfin probe for the same reason:
  // the Prowlarr card sends just its fields, so its card stays editable
  // while Jellyfin or Whisparr is briefly down. nextProwlarr preserves a
  // Prowlarr the body omits, so a Jellyfin-only body needs no branch.
  if (
    bodyKeys.length > 0 &&
    bodyKeys.every((k) => PROWLARR_FIELDS.includes(k))
  ) {
    const prowlarr = nextProwlarr(current.prowlarr, body);
    const patched: IntegrationConfig = {
      jellyfin: current.jellyfin,
      ...(current.whisparr ? { whisparr: current.whisparr } : {}),
      ...(prowlarr ? { prowlarr } : {}),
      ...(current.transmission ? { transmission: current.transmission } : {}),
      ...(current.providers ? { providers: current.providers } : {}),
      ...(discord ? { discord } : {}),
    };
    saveConfig(patched);
    return json(integrationsShape(patched));
  }
  // Transmission-only saves follow Prowlarr's card isolation: the card
  // sends just its fields and stays editable while Jellyfin, Whisparr or
  // Prowlarr is briefly down. nextTransmission preserves a Transmission the
  // body omits, so any other card's body needs no branch here.
  if (
    bodyKeys.length > 0 &&
    bodyKeys.every((k) => TRANSMISSION_FIELDS.includes(k))
  ) {
    const transmission = nextTransmission(current.transmission, body);
    const patched: IntegrationConfig = {
      jellyfin: current.jellyfin,
      ...(current.whisparr ? { whisparr: current.whisparr } : {}),
      ...(current.prowlarr ? { prowlarr: current.prowlarr } : {}),
      ...(transmission ? { transmission } : {}),
      ...(current.providers ? { providers: current.providers } : {}),
      ...(discord ? { discord } : {}),
    };
    saveConfig(patched);
    return json(integrationsShape(patched));
  }
  const jellyfin = await nextJellyfin(current.jellyfin, body);
  // The Jellyfin probe can hold this request for seconds, and readAdminJson's
  // live-admin check predates it. Re-check so a demotion or disable during
  // the probe cannot land the write with stale rights (VELV-244).
  requireLiveAdmin(ctx);
  current = getConfig();
  if (!current)
    throw new AppError(409, "not_initialized", "Setup has not been completed.");
  // No await separates this read from the save. Omitted fields stay current.
  const whisparr = nextWhisparr(current.whisparr, body);
  const prowlarr = nextProwlarr(current.prowlarr, body);
  const transmission = nextTransmission(current.transmission, body);
  const providers = nextProviderCredentials(current.providers, body);
  discord = nextDiscord(current.discord, body);
  const config: IntegrationConfig = {
    // Keep the probed address and key together, but preserve live library ids.
    jellyfin: { ...jellyfin, libraryIds: current.jellyfin.libraryIds },
    ...(whisparr ? { whisparr } : {}),
    ...(prowlarr ? { prowlarr } : {}),
    ...(transmission ? { transmission } : {}),
    ...(providers ? { providers } : {}),
    ...(discord ? { discord } : {}),
  };
  saveConfig(config);
  return json(integrationsShape(config));
}

/** requestJson maps upstream 401/403, outages, timeouts, and bad responses
 * to the allowlisted upstream_* codes before these probes receive them.
 * Returning those failures as status data prevents an upstream 401 from
 * triggering the client's global sign-out. Local validation, storage and
 * unexpected failures retain their HTTP error. Shared by saved probes and
 * draft-only tests. */
async function upstreamAsStatus(
  probe: () => Promise<unknown>,
): Promise<unknown> {
  try {
    return await probe();
  } catch (error) {
    return { configured: true, error: upstreamCheckError(error) };
  }
}
export async function adminWhisparr(ctx: AuthContext): Promise<Response> {
  return json(await upstreamAsStatus(() => getWhisparrStatus(ctx.config)));
}
export async function adminJellyfin(ctx: AuthContext): Promise<Response> {
  return json(await upstreamAsStatus(() => getJellyfinStatus(ctx.config)));
}
export async function adminProwlarr(ctx: AuthContext): Promise<Response> {
  return json(await upstreamAsStatus(() => getProwlarrStatus(ctx.config)));
}

export async function adminTransmission(ctx: AuthContext): Promise<Response> {
  return json(await upstreamAsStatus(() => transmissionStatus(ctx.config)));
}

export async function adminProviders(_ctx: AuthContext): Promise<Response> {
  const [tpdb, stashdb] = await Promise.all([
    getProviderStatus("tpdb"),
    getProviderStatus("stashdb"),
  ]);
  return json({ providers: [tpdb, stashdb] });
}

/** Only upstream failures are credential-status data. Storage, decryption,
 * and local configuration failures retain their original HTTP error.
 * keyFingerprint marks a rejected STORED credential: it lets the client's
 * auto-clear prove, on the server, that the key it deletes is the exact
 * key this check rejected (see guardProviderClear). */
export function providerCheckFailure(
  provider: CredentialProvider,
  error: unknown,
  keyFingerprint?: string,
): ProviderCheck {
  const statusError = upstreamCheckError(error);
  return {
    provider,
    configured: true,
    verified: false,
    error: statusError,
    ...(keyFingerprint !== undefined ? { keyFingerprint } : {}),
  };
}

export async function adminProviderCheck(
  _ctx: AuthContext,
  raw: string,
): Promise<Response> {
  if (raw !== "tpdb" && raw !== "stashdb") {
    throw new AppError(400, "invalid_provider", "Unknown credential provider.");
  }
  const provider = raw;
  // The fingerprint must describe the credential the probe uses. Read it
  // before the probe and in the same tick: credential() resolves its
  // stored value synchronously before the first upstream await, so this
  // always matches what the probe sent — or is absent with an environment
  // fallback, which the auto-clear never touches.
  const stored = storedProviderCredential(provider);
  const keyFingerprint =
    stored === undefined ? undefined : credentialFingerprint(stored);
  try {
    return json(await getProviderStatus(provider));
  } catch (err) {
    return json(providerCheckFailure(provider, err, keyFingerprint));
  }
}

/** --- draft connection tests (POST .../test) ---
 * Validated exactly like the save path — including the origin rule on the
 * stored key and, for Jellyfin, checkJellyfinDraft's server-identity and
 * user-enumeration checks — and persisted nowhere: nothing reaches storage,
 * so the rejected-key auto-delete can never run on a test result. A blank
 * secret field means "use the saved secret" within the saved URL's origin.
 * Upstream failures come back inside a 200 status (never a 401, which would
 * sign the admin out). */

export async function adminProviderTest(
  request: Request,
  ctx: AuthContext,
  raw: string,
): Promise<Response> {
  if (raw !== "tpdb" && raw !== "stashdb") {
    throw new AppError(400, "invalid_provider", "Unknown credential provider.");
  }
  const provider = raw;
  const body = await readAdminJson(request, ctx);
  // The save path's token rules: the same caps as nextProviderCredentials,
  // and a trimmed value. Blank or omitted tests the saved credential.
  const key = optionalText(body, "key", provider === "tpdb" ? 1024 : 512);
  const override =
    key !== undefined && key.trim() !== "" ? key.trim() : undefined;
  try {
    return json(await getProviderStatus(provider, override));
  } catch (err) {
    return json(providerCheckFailure(provider, err));
  }
}

export async function adminJellyfinTest(
  request: Request,
  ctx: AuthContext,
): Promise<Response> {
  const body = await readAdminJson(request, ctx);
  const url = fieldUrl(body, "url");
  const suppliedExternal = optionalText(body, "externalUrl", 2048);
  // The same origin rule as the save path: a blank key reuses the saved one
  // only within one origin, so the stored secret never reaches a new host.
  const apiKey = savedKeyForUrl({
    url,
    saved: ctx.config.jellyfin,
    supplied: optionalText(body, "apiKey", 512),
    messages: {
      missing: "jellyfinApiKey is required.",
      moved:
        "jellyfinApiKey is required when jellyfinUrl moves to a different origin.",
    },
  });
  // The draft: saved values wherever the form is blank. The test keeps no
  // state: the upstream verdict is the answer, stored nowhere.
  const jellyfin = {
    ...ctx.config.jellyfin,
    url,
    externalUrl:
      suppliedExternal !== undefined && suppliedExternal.trim() !== ""
        ? validateBaseUrl(suppliedExternal)
        : "",
    apiKey,
  };
  // The save path's upstream checks run first: the draft must reach the
  // stored server identity, and its key must enumerate users. A refusal is
  // status data inside the 200, like any upstream rejection.
  return json(
    await upstreamAsStatus(async () => {
      try {
        await checkJellyfinDraft(jellyfin);
      } catch (error) {
        // A different server is a negative draft verdict. Other local faults
        // still propagate; the shared wrapper handles only known upstream errors.
        if (error instanceof AppError && error.code === "server_mismatch")
          return {
            configured: true,
            error: { code: error.code, message: error.message },
          };
        throw error;
      }
      return getJellyfinStatus({ ...ctx.config, jellyfin });
    }),
  );
}

export async function adminWhisparrTest(
  request: Request,
  ctx: AuthContext,
): Promise<Response> {
  const body = await readAdminJson(request, ctx);
  const rawUrl = optionalText(body, "url", 2048);
  const suppliedKey = optionalText(body, "apiKey", 512);
  // The save path's rule: a key without a URL is a malformed draft.
  if (
    (rawUrl === undefined || rawUrl.trim() === "") &&
    suppliedKey !== undefined &&
    suppliedKey.trim() !== ""
  ) {
    throw new AppError(
      400,
      "invalid_field",
      "A Whisparr API key requires a Whisparr URL; clear the key to remove Whisparr.",
    );
  }
  // A blank URL means "no Whisparr": the draft removes it, like a save would.
  if (rawUrl === undefined || rawUrl.trim() === "") {
    return json(
      await getWhisparrStatus({ ...ctx.config, whisparr: undefined }),
    );
  }
  const whisparrDraftUrl = validateBaseUrl(rawUrl);
  const whisparr = {
    ...ctx.config.whisparr,
    url: whisparrDraftUrl,
    // The same origin rule as the save path: a blank key reuses the saved
    // one only within one origin, before any upstream call.
    apiKey: savedKeyForUrl({
      url: whisparrDraftUrl,
      saved: ctx.config.whisparr,
      supplied: suppliedKey,
      messages: {
        missing: "Whisparr API key is required with a Whisparr URL.",
        moved:
          "Whisparr API key is required when the Whisparr URL moves to a different origin.",
      },
    }),
  };
  return json(
    await upstreamAsStatus(() =>
      getWhisparrStatus({ ...ctx.config, whisparr }),
    ),
  );
}

export async function adminProwlarrTest(
  request: Request,
  ctx: AuthContext,
): Promise<Response> {
  const body = await readAdminJson(request, ctx);
  const rawUrl = optionalText(body, "url", 2048);
  const suppliedKey = optionalText(body, "apiKey", 512);
  // The save path's rule: a key without a URL is a malformed draft.
  if (
    (rawUrl === undefined || rawUrl.trim() === "") &&
    suppliedKey !== undefined &&
    suppliedKey.trim() !== ""
  ) {
    throw new AppError(
      400,
      "invalid_field",
      "A Prowlarr API key requires a Prowlarr URL.",
    );
  }
  // A blank URL means "no Prowlarr": the draft answers as unconfigured,
  // like a save with a blank URL would remove it.
  if (rawUrl === undefined || rawUrl.trim() === "") {
    return json(
      await getProwlarrStatus({ ...ctx.config, prowlarr: undefined }),
    );
  }
  const prowlarrDraftUrl = validateBaseUrl(rawUrl);
  const prowlarr = {
    ...ctx.config.prowlarr,
    url: prowlarrDraftUrl,
    // The same origin rule as the save path: a blank key reuses the saved
    // one only within one origin, before any upstream call.
    apiKey: savedKeyForUrl({
      url: prowlarrDraftUrl,
      saved: ctx.config.prowlarr,
      supplied: suppliedKey,
      messages: {
        missing: "Prowlarr API key is required with a Prowlarr URL.",
        moved:
          "Prowlarr API key is required when the Prowlarr URL moves to a different origin.",
      },
    }),
  };
  return json(
    await upstreamAsStatus(() =>
      getProwlarrStatus({ ...ctx.config, prowlarr }),
    ),
  );
}

/** Transmission draft test: validated like the save path through the shared
 * helpers, persisted nowhere. A blank URL answers as unconfigured, like a
 * save with a blank URL would remove it; a blank password without a stored
 * match sends no auth — never a stored credential to a foreign origin or
 * username. */
export async function adminTransmissionTest(
  request: Request,
  ctx: AuthContext,
): Promise<Response> {
  const body = await readAdminJson(request, ctx);
  const rawUrl = optionalText(body, "url", 2048);
  const suppliedPassword = optionalText(body, "password", 512);
  // The save path's rule: a password without a URL is a malformed draft.
  if (
    (rawUrl === undefined || rawUrl.trim() === "") &&
    suppliedPassword !== undefined &&
    suppliedPassword.trim() !== ""
  ) {
    throw new AppError(
      400,
      "invalid_field",
      "A Transmission password requires a Transmission URL.",
    );
  }
  if (rawUrl === undefined || rawUrl.trim() === "") {
    return json({ configured: false });
  }
  const url = validateBaseUrl(rawUrl);
  const downloadDir = transmissionDownloadDir(body, "downloadDir");
  const { username, password } = transmissionCredentials({
    url,
    saved: ctx.config.transmission,
    suppliedUsername: optionalText(body, "username", 128),
    suppliedPassword,
    forSave: false,
  });
  const transmission = {
    url,
    downloadDir,
    ...(username !== undefined ? { username } : {}),
    ...(password !== undefined ? { password } : {}),
  };
  return json(
    await upstreamAsStatus(() =>
      transmissionStatus({ ...ctx.config, transmission }),
    ),
  );
}

import type { RouteDef } from "../admission.ts";

export const routes: RouteDef[] = [
  {
    method: "GET",
    segments: ["admin", "users"],
    auth: "admin",
    run: async (ctx) => adminUsers(ctx),
  },
  {
    method: "GET",
    segments: ["admin", "users", ":id", "avatar"],
    auth: "admin",
    exemptFromBudget: true,
    run: async (ctx, _request, p) => userAvatar(ctx, p.id!),
  },
  {
    method: "GET",
    segments: ["admin", "integrations"],
    auth: "admin",
    run: async (ctx) => json(integrationsShape(ctx.config)),
  },
  {
    method: "GET",
    segments: ["admin", "rate-limits"],
    auth: "admin",
    run: async () => json(rateLimitSnapshot()),
  },
  {
    method: "GET",
    segments: ["admin", "discord"],
    auth: "admin",
    run: async (ctx) => json(await checkDiscordConnection(ctx.config.discord)),
  },
  {
    method: "POST",
    segments: ["admin", "discord", "test"],
    auth: "admin",
    run: async (ctx, request) => adminDiscordTest(request, ctx),
  },
  {
    method: "GET",
    segments: ["admin", "whisparr"],
    auth: "admin",
    run: async (ctx) => adminWhisparr(ctx),
  },
  {
    method: "GET",
    segments: ["admin", "jellyfin"],
    auth: "admin",
    run: async (ctx) => adminJellyfin(ctx),
  },
  {
    method: "GET",
    segments: ["admin", "providers"],
    auth: "admin",
    run: async (ctx) => adminProviders(ctx),
  },
  {
    method: "GET",
    segments: ["admin", "providers", ":provider"],
    auth: "admin",
    run: async (ctx, _request, p) => adminProviderCheck(ctx, p.provider!),
  },
  {
    method: "POST",
    segments: ["admin", "judgment", "check"],
    auth: "admin",
    run: async (ctx) =>
      json(await checkJudgmentConnection(ctx.config.providers)),
  },
  {
    method: "POST",
    segments: ["admin", "prose", "check"],
    auth: "admin",
    run: async (ctx) => {
      if (!proseChatConfiguration(ctx.config.providers).configured)
        throw new AppError(
          503,
          "prose_search_not_configured",
          "Natural-language search is off or not set up.",
        );
      return json(await checkProseChat(ctx.config.providers));
    },
  },
  {
    method: "POST",
    segments: ["admin", "prose", "test"],
    auth: "admin",
    run: async (ctx, request) => {
      const { body, url, apiKey } = await proseDraftTarget(request, ctx);
      const model = optionalText(body, "model", 128)?.trim();
      if (!isProseChatModel(model)) {
        throw new AppError(
          400,
          "invalid_field",
          "The model name must have 1 to 128 characters and no control characters.",
        );
      }
      return json(await testProseChat({ url, model, apiKey }));
    },
  },
  {
    method: "POST",
    segments: ["admin", "prose", "models"],
    auth: "admin",
    run: async (ctx, request) => {
      const { url, apiKey } = await proseDraftTarget(request, ctx);
      return json(await listProseModels(url, apiKey));
    },
  },
  {
    method: "POST",
    segments: ["admin", "providers", ":provider", "test"],
    auth: "admin",
    run: async (ctx, request, p) =>
      adminProviderTest(request, ctx, p.provider!),
  },
  {
    method: "POST",
    segments: ["admin", "jellyfin", "test"],
    auth: "admin",
    run: async (ctx, request) => adminJellyfinTest(request, ctx),
  },
  {
    method: "POST",
    segments: ["admin", "whisparr", "test"],
    auth: "admin",
    run: async (ctx, request) => adminWhisparrTest(request, ctx),
  },
  {
    method: "GET",
    segments: ["admin", "prowlarr"],
    auth: "admin",
    run: async (ctx) => adminProwlarr(ctx),
  },
  {
    method: "POST",
    segments: ["admin", "prowlarr", "test"],
    auth: "admin",
    run: async (ctx, request) => adminProwlarrTest(request, ctx),
  },
  {
    method: "GET",
    segments: ["admin", "transmission"],
    auth: "admin",
    run: async (ctx) => adminTransmission(ctx),
  },
  {
    method: "POST",
    segments: ["admin", "transmission", "test"],
    auth: "admin",
    run: async (ctx, request) => adminTransmissionTest(request, ctx),
  },
  {
    method: "POST",
    segments: ["admin", "users", "import"],
    auth: "admin",
    run: async (ctx, request) => adminImport(request, ctx),
  },
  {
    method: "PATCH",
    segments: ["admin", "users", ":id"],
    auth: "admin",
    run: async (ctx, request, p) => adminUpdateUser(request, ctx, p.id!),
  },
  {
    method: "PATCH",
    segments: ["admin", "integrations"],
    auth: "admin",
    run: async (ctx, request) => adminUpdateIntegrations(request, ctx),
  },
];
