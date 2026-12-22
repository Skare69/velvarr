# Connection settings

Administrators manage Jellyfin, Whisparr, Prowlarr, and Transmission in
**Settings → Connections**.
Each service uses the same compact cards and status indicators as **Metadata
providers** and **AI**. See the [metadata providers guide](metadata-providers.md)
for those credentials and the [AI guide](ai.md) for the AI cards.

When Settings opens, Jellyfin, Whisparr, TPDB, and StashDB checks run in parallel.
These checks and manual checks do not disable other cards. Saves and the checks
after a save use one queue across all three tabs. During a save or its check, the other
cards wait.

## Edit a connection

1. Choose **Edit** on Jellyfin, Whisparr, Prowlarr, or Transmission.
2. Update that service's fields. Leave a configured API key blank to keep it.
3. Choose **Save**, or **Cancel** to discard the draft.

Each card saves independently. When both editors are open, Jellyfin has the
primary Save action; Whisparr becomes primary after Jellyfin closes. Saving one service preserves the other service's
settings and unsaved draft. A failed save keeps the editor and draft available
for correction or retry. If nothing changed, Save reports that without sending
an update.

**Check connection** in an open editor tests the values on screen without
saving them. A blank API key uses the saved credential. The draft's result
appears below the actions and clears when the draft changes or closes. Late
responses for an older draft are ignored. The
status beside the title still describes the saved connection; an edited draft
shows **Unsaved changes** until it is saved or cancelled.

Successful saves run a fresh check of persisted settings. A connection failure
appears separately from the successful save notice. Connected closed cards show
**Edit**; a failed saved check also offers **Check connection** to retry. Checks
remain available when configuration loading fails, while editing waits for a
successful configuration retry. Field validation appears beside the invalid
control; server save errors appear beside Save and Cancel.

When Whisparr is not configured, its editor stays open for setup. Add a URL and
API key before saving; Cancel becomes available after the connection is saved.

## Jellyfin

- **Jellyfin URL** is the address Velvarr uses to reach the server.
- **Jellyfin external URL** is the address the browser uses for playback.
- **Jellyfin API key** authenticates Velvarr's connection.

The card shows the configured server ID and library count while editing.
Moving to another server origin requires its API key again. The configured
Jellyfin server identity and library grants stay unchanged; this editor does not
switch to a different Jellyfin server.

## Whisparr

Whisparr's editor contains its URL and API key, delivery controls, root folder,
quality profile, search-on-add choice, and path mappings. Moving to a different
server origin requires its API key again.

The connection check supplies available root folders and named quality
profiles. Saved choices remain available even when they are absent from the
latest response. Manual fields are available when no choices are known.

Delivery can be paused while keeping existing delivery settings. Each path
mapping needs both a Whisparr prefix and a Jellyfin prefix; wholly blank rows are
ignored when saving.

**Remove connection** asks for confirmation before removing the saved Whisparr
URL, credential, delivery settings, and path mappings. Choose **Keep connection**
to return to the editor without changing anything.

## Prowlarr

Prowlarr is optional. With it, Search shows a Releases section of indexer
results. Without it, the section does not appear.

Prowlarr's editor contains its URL and API key. The API key is in Prowlarr
under **Settings → General → API Key**.

- **Prowlarr URL** follows the rules of the other connections: https, or http
  for a loopback address and, with `VELVARR_ALLOW_HTTP=1`, a private address.
- **Prowlarr API key** authenticates Velvarr's connection. Velvarr stores the
  key encrypted, never shows it again, and never sends it to a browser.
  Leave the field blank to keep the saved key. Moving to another server
  origin requires the key again.

**Check connection** reads Prowlarr's status and indexer list with the typed
values, without saving them.

Use an address that Whisparr can reach as well, for example
`http://prowlarr:9696` on a shared Docker network. A release's download link
comes from Prowlarr and contains the Prowlarr API key. Velvarr sends that
link to Whisparr and never passes it to a browser.

Velvarr sends releases to Whisparr only while Whisparr is configured and
delivery (**Send approved requests to Whisparr**) is on, and no Transmission
connection takes the release first. A usenet release always goes to
Whisparr; Transmission cannot download one. See
[Transmission](#transmission).

**Remove connection** asks for confirmation before removing the saved Prowlarr
URL and credential. Release requests already made stay.

## Transmission

Transmission is optional. With it, Velvarr grabs approved torrent releases
straight into its download directory instead of sending them to Whisparr. A
usenet release still goes to Whisparr, because Transmission cannot download
one. Point the download directory at a folder Jellyfin watches, so the downloaded files
become watchable without a Whisparr import. Without Transmission, releases
still go to Whisparr as before.

Transmission's editor contains its URL, an optional username and password,
and the download directory.

- **Transmission URL** follows the rules of the other connections: https, or
  http for a loopback address and, with `VELVARR_ALLOW_HTTP=1`, a private
  address. The RPC path Velvarr calls is `/transmission/rpc` on that base
  URL.
- **Username** and **Password** are optional and protect the RPC interface
  with HTTP Basic auth. Velvarr stores the password encrypted, never shows
  it again, and never sends it to a browser. Leave the password blank to
  keep the saved one. The saved password stays only while the URL keeps its
  origin and the username stays the same; a move to another origin or a new
  username requires the password again.
- **Download directory** is the path on the Transmission host that receives
  the downloads. Velvarr passes it to Transmission with each torrent.

**Check connection** reads Transmission's session status with the typed
values, without saving them.

Approved releases go to Transmission while it is configured; Whisparr release
delivery then stays idle. The request keeps its approval flow, and the
request row shows the live transfer state: queued, downloading with a
percentage, seeding, or Transmission's own error words.

**Remove connection** asks for confirmation before removing the saved
Transmission URL, credentials, and download directory. Release requests
already made stay.
