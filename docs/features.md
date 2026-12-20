# Features

- **Catalogs:** movies (TPDB), scenes (TPDB and StashDB), performers, and studios, with the filters and sort orders that each provider supports.
- **Artwork:** StashDB uses the servable image with the largest valid pixel area. If no servable image has valid dimensions, it uses the first servable image.
- **Browse:** one grid for TPDB movies and StashDB scenes, with search, tags, performers, studios, years, and dates. Manual **AND** adds a Must have term, and **OR** adds an alternative within one term. Every term must match, and manual controls use the same query URLs as enhanced search. Each tag list permits 25 members, including OR members, without duplicates, and exclusions and hidden tags stay flat. Select up to five performers with an all-or-any choice, and up to five studios. The URL holds every filter, and a note identifies filters that a source cannot apply. Request status filters narrow the grid by Velvarr's own records: **Requested** means the account has an open request for the title or Velvarr is already getting it, and **Received** means Whisparr imported it through Velvarr; titles added to the library outside Velvarr stay unknown to both. While a status filter is on, totals are approximate: the filter checks the provider pages after they arrive, so the exact total is not known and a long scan can stop early.
- **Search, Studios, and Genres** across both providers. Velvarr never merges results across providers. Cross-provider identity comes only from links that the providers publish.
- **Releases** (optional Prowlarr): Search lists indexer releases in their own section, with indexer, size, seeders, and date, capped at 50 best-seeded results. **Grab** asks to send one release to its configured target: Transmission downloads the release straight into its download directory when Transmission is configured; otherwise Velvarr pushes the release to Whisparr through its release push. A moderator approves the send, unless the account is an administrator or holds the auto-approve grant. Velvarr records the request before it calls the target and shows the outcome: sent, rejected by Whisparr with its reasons, failed, or unknown after a timeout. An unknown outcome blocks a second send until **Check status** settles it: Transmission rows against a torrent lookup by the stored info hash, Whisparr rows against Whisparr's grab history. A Transmission request row shows the live transfer state: queued, downloading with a percentage, seeding, or Transmission's error. Requesters see and cancel their own release requests on Requests. Discover adds a **PornoLab** rail of the newest releases when Prowlarr is configured: each tile shows a TPDB/StashDB poster when the title match is certain, a labelled "Likely match" poster or the studio's own art when less is certain, and plain text otherwise, and every tile carries the same Grab flow. Titles the account hides by tag show as text tiles. The rail header has a search box that looks only inside the PornoLab indexer, newest first, with the same tiles.
- **Requests** with administrator or moderator approval, and an optional auto-approve grant for each account. Each account can have a maximum of 500 requests that wait for a decision. On Browse, **Request all** requests the titles that the grid shows, at most 20 for each press; the rest wait for the next press.
- **Crash-safe acquisition into Whisparr:** Velvarr records each attempt before the network call, so a restart never loses or duplicates an add.
- **Jellyfin availability** for each user, and watch links without credentials.
- **Performer follows** across both providers, with a Following view and a Discover rail.
- **Studios:** open Studios from the sidebar or the mobile More menu to browse studios in recent releases.
- **Preferences:** open Preferences from the account menu to edit hidden tags and Discover shelf order while keeping your place.
- **Similar titles** for movies and scenes, and **Often appears with** for performers.
- **Possible duplicate movies:** TPDB movie details compare hashes or cast, year, tags, duration, and poster similarity. An administrator can submit the merge to TPDB. Other users copy a manual report with both TPDB links, and a user with the merge grant can merge the pair in Velvarr.
- **Performer match suggestions:** a performer page that shows only TPDB or only StashDB searches the other provider by name and aliases. It compares profile links, birth date, gender, height, eye color, and other published facts, and shows a score with the evidence. Select **Merge** to join the two entries for your account. Velvarr never merges on its own. The check reads at most 10 search results.
- **Update notice** when a newer GitHub release is available.
- [Optional Discord notifications](configuration.md#discord-notifications) use Settings → Connections → Discord. Save changes without a restart. Checks never post channel messages.
- **Optional:** [Smarter library matching](ai.md), through [TypeSafe](https://typesafe.ai) or an [Ollama](ai.md#ai-matching-with-ollama) decision model.
  AI flags possible matches between requested titles and differently named Jellyfin titles for administrator review.
  It also sorts similar titles on detail pages and suggests up to three real tags for search terms.
  It never marks a title as available.
- **Optional natural-language search** on Browse: a member describes a search in plain words, and an [OpenAI-compatible chat server](ai.md#natural-language-search) that you set up writes a draft of the filters. Velvarr checks each tag, performer, and studio against the providers before it applies a filter, and lists each part that it did not apply.

## Browse date ranges

A year range includes both years. A release-date range includes both dates.
Newest first sends the upper bound to the provider. Oldest first sends the lower bound.
With release-date order, Browse stops after the opposite bound.
Other local filters can still reach the scan limit.

## TPDB performer artwork

Performer pages and search results prefer artwork from the performer's own
`posters[]` array. Velvarr selects the allowed URL with the
largest finite numeric `size` greater than zero. Equal sizes keep the first
array entry, regardless of `order`. Missing, zero, negative, non-finite, and
non-numeric sizes do not qualify.

Title credits first use the canonical parent's largest eligible poster,
then the credit row's largest eligible poster. A usable canonical poster
takes precedence even when the credit row has a larger poster. This keeps
the credit artwork consistent with the linked performer's canonical artwork.

Every candidate must pass the existing artwork URL check. This change does
not permit new hosts or URL variants. Byte size ranks the published candidates,
but it does not prove pixel dimensions or image quality.

If no poster qualifies, performer pages and search results retain the
`image`, `thumbnail`, then `face` fallback. If neither the parent nor the
credit row has an eligible poster, credits retain the canonical parent's
`image`, then the credit row's `image`. The URL check still applies to each
fallback. Credits use a valid canonical parent UUID, or the credit row UUID.
They keep the credited name and one entry per UUID.

## Possible duplicate TPDB movies

The check runs after a TPDB movie detail loads. Playback and request actions do not wait for it.
It checks one page for the first eligible performer and release year, plus up to five distinct file hashes.
It compares at most ten candidate posters. Notes identify failed sources, missing fields, and limits.
This is not a complete catalog scan.

An exact same-type OSHASH or PHASH match qualifies independently of metadata.
Otherwise, both casts must be non-empty and one cast must contain the other.
Both dates must have the same year. At least half of the smaller tag set must match.
Known durations must differ by no more than ten percent of the longer duration.
Poster dHash distance must be at most ten bits out of 64.
Titles and studios can differ, so translated releases can qualify.

Hidden-tag preferences suppress candidates. A complete check without matches shows no notice.
If you are not an administrator, select **Copy report** and submit the text on TPDB yourself.
TPDB links require website sign-in.

### Submit a merge to TPDB (administrators)

An administrator selects **Submit merge to TPDB** on the duplicate notice.
Velvarr fills TPDB's merge form, and TPDB records the merge under the account of the stored TPDB key.
The viewed record merges into the record that the administrator picks.
Write merge notes for TPDB's moderators in the form.
A merge that TPDB already confirmed shows its submission date instead of the form.
When TPDB refuses a submission, the notice shows **Copy report** again.

## Merge duplicate TPDB movies in Velvarr

A user with the **Merge duplicates** grant sees **Merge in Velvarr** on the duplicate notice. Administrators always have the grant. Open **Users**, edit the account, and select the grant to give it.
The picker lists both records. It suggests the record with a file in the library, otherwise the older release. The merge is Velvarr-wide: every user then sees one entry.
The merged-away record disappears from lists. Its detail address shows the kept record. Requests and library rows keep their stored ids and show the kept record at read time.
Select **Unmerge** on the notice or in the **Merged entries** section of the detail page. An unmerge restores the old view everywhere. Velvarr never matches by name; a merge records the user's assertion only.
