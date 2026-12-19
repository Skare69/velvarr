/** The admin wire shape of the stored Transmission connection
 * (integrations.transmission). The password never crosses the wire:
 * passwordConfigured only says whether one is stored. */
export type TransmissionSettingsInfo = {
  url: string;
  username?: string;
  downloadDir: string;
  passwordConfigured: boolean;
};

/** The status answer of GET /api/admin/transmission and POST
 * /api/admin/transmission/test (the Discord/Prowlarr check convention). */
export type TransmissionCheck = {
  configured: boolean;
  appName?: string;
  version?: string;
  error?: { message: string };
};

export type TransmissionDraft = {
  url: string;
  username: string;
  password: string;
  downloadDir: string;
};

export type TransmissionPatch = {
  transmissionUrl?: string;
  transmissionUsername?: string;
  transmissionPassword?: string;
  transmissionDownloadDir?: string;
};

/** The editor's starting values: the stored connection, the password never. */
export function transmissionDraft(
  info?: TransmissionSettingsInfo | null,
): TransmissionDraft {
  return {
    url: info?.url ?? "",
    username: info?.username ?? "",
    password: "",
    downloadDir: info?.downloadDir ?? "",
  };
}

/** True when a save would change something. A blank password means "keep the
 * stored one", so only a typed password counts as a change. */
export function transmissionDraftChanged(
  draft: TransmissionDraft,
  info?: TransmissionSettingsInfo | null,
): boolean {
  const saved = transmissionDraft(info);
  return (
    draft.password.trim() !== "" ||
    draft.url.trim() !== saved.url ||
    draft.username.trim() !== saved.username ||
    draft.downloadDir.trim() !== saved.downloadDir
  );
}

/** Field errors are shared by save validation and accessible inline feedback. */
export type TransmissionFieldErrors = Partial<
  Record<keyof TransmissionDraft, string>
>;

// The username and password cross as Basic-auth credentials, so the server
// takes printable ASCII only; the client check mirrors that contract.
const PRINTABLE_ASCII = /^[\x20-\x7E]*$/;

export function transmissionFieldErrors(
  draft: TransmissionDraft,
): TransmissionFieldErrors {
  const errors: TransmissionFieldErrors = {};
  const url = draft.url.trim();
  if (!url) {
    errors.url = "Enter the Transmission server URL.";
    return errors;
  }
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
      errors.url = "Enter an http:// or https:// URL.";
  } catch {
    errors.url = "Enter a valid URL, e.g. http://transmission:9091.";
  }
  const downloadDir = draft.downloadDir.trim();
  if (!downloadDir) errors.downloadDir = "Enter a download directory.";
  else if (downloadDir.length > 1024)
    errors.downloadDir =
      "The download directory is limited to 1024 characters.";
  else if (/[\x00-\x1F\x7F]/.test(downloadDir))
    errors.downloadDir =
      "The download directory cannot contain control characters.";
  const username = draft.username.trim();
  if (username.length > 128 || !PRINTABLE_ASCII.test(username))
    errors.username = "The username is limited to 128 printable characters.";
  const password = draft.password.trim();
  if (password.length > 512 || !PRINTABLE_ASCII.test(password))
    errors.password = "The password is limited to 512 printable characters.";
  return errors;
}

/** Send only the meaningful fields; omission keeps the stored value. The url
 * and download directory ride only when changed, the username only when it
 * differs from the stored one, the password only when typed — a blank
 * password never crosses the wire (the server keeps the stored one for the
 * same origin and username). Removal is the confirmed blank-URL action, never
 * this builder. */
export function transmissionPatch(
  draft: TransmissionDraft,
  info?: TransmissionSettingsInfo | null,
): TransmissionPatch {
  const errors = transmissionFieldErrors(draft);
  const firstError = Object.values(errors)[0];
  if (firstError) throw new Error(firstError);
  const saved = transmissionDraft(info);
  const url = draft.url.trim();
  const username = draft.username.trim();
  const password = draft.password.trim();
  const downloadDir = draft.downloadDir.trim();
  return {
    ...(url !== saved.url ? { transmissionUrl: url } : {}),
    ...(username !== saved.username ? { transmissionUsername: username } : {}),
    ...(password ? { transmissionPassword: password } : {}),
    ...(downloadDir !== saved.downloadDir
      ? { transmissionDownloadDir: downloadDir }
      : {}),
  };
}
