---
name: Velvarr
description: Seerr-style media request app in a midnight-lobby dark theme
colors:
  marquee-magenta: "#ef3483"
  marquee-magenta-hover: "oklch(70% 0.21 1.08)"
  marquee-magenta-ink: "oklch(20% 0.06 1.08)"
  marquee-magenta-text: "oklch(82% 0.13 1.08)"
  marquee-magenta-soft: "oklch(33% 0.085 1.08)"
  plum-canvas: "oklch(17% 0.022 325)"
  plum-panel: "oklch(22.5% 0.028 325)"
  plum-raised: "oklch(27.5% 0.034 325)"
  plum-edge: "oklch(55% 0.04 325)"
  parchment-ink: "oklch(96.5% 0.006 325)"
  plum-muted: "oklch(80% 0.022 325)"
  mint-result: "oklch(86% 0.14 159.2)"
  mint-result-fill: "oklch(45% 0.12 159.2)"
  ember-danger: "oklch(80% 0.14 30)"
  signal-info: "oklch(80% 0.12 250)"
typography:
  body:
    fontFamily: "\"Segoe UI Variable\", \"Segoe UI\", ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, sans-serif"
    fontSize: "15px"
    lineHeight: 1.5
  ui:
    fontFamily: "\"Segoe UI Variable\", \"Segoe UI\", ui-sans-serif, system-ui, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 600
  label:
    fontFamily: "\"Segoe UI Variable\", \"Segoe UI\", ui-sans-serif, system-ui, sans-serif"
    fontSize: "0.8rem"
    fontWeight: 600
rounded:
  sm: "5px"
  md: "7px"
  lg: "10px"
spacing:
  sm: "0.5rem"
  md: "1rem"
components:
  button-primary:
    backgroundColor: "{colors.marquee-magenta}"
    textColor: "{colors.marquee-magenta-ink}"
    rounded: "{rounded.md}"
    padding: "0.5rem 0.95rem"
  button-primary-hover:
    backgroundColor: "{colors.marquee-magenta-hover}"
  button-secondary:
    backgroundColor: "{colors.plum-raised}"
    textColor: "{colors.parchment-ink}"
    rounded: "{rounded.md}"
    padding: "0.5rem 0.95rem"
  button-danger:
    backgroundColor: "{colors.plum-raised}"
    textColor: "{colors.ember-danger}"
    borderColor: "color-mix(in srgb, {colors.ember-danger} 45%, {colors.plum-edge})"
    rounded: "{rounded.md}"
    padding: "0.5rem 0.95rem"
  input:
    backgroundColor: "oklch(18.4% 0.024 325)"
    textColor: "{colors.parchment-ink}"
    rounded: "{rounded.md}"
    padding: "0.55rem 0.75rem"
  card:
    backgroundColor: "{colors.plum-panel}"
    textColor: "{colors.parchment-ink}"
    rounded: "{rounded.lg}"
  chip:
    backgroundColor: "{colors.plum-raised}"
    textColor: "{colors.plum-muted}"
    rounded: "{rounded.sm}"
    padding: "0.15rem 0.55rem"
  segmented:
    backgroundColor: "{colors.plum-raised}"
    textColor: "{colors.parchment-ink}"
    rounded: "{rounded.md}"
    padding: "0.5rem 0.95rem"
  segmented-selected:
    backgroundColor: "{colors.marquee-magenta-soft}"
    textColor: "{colors.marquee-magenta-text}"
---

# Design System: Velvarr

## Overview

**Creative North Star: "The Midnight Lobby."** Velvarr is a plum-dark room where the only light comes from the artwork on the walls. The magenta marquee marks every action; UI is architecture — quiet panels, measured tones, nothing brighter than the posters. Chrome chroma stays under 0.04 on hue 325 so artwork, not the interface, carries the color.

The system is Material-3 in its science and Seerr in its grammar: every color is a tone of one key color (`#ef3483` = oklch(63.7% 0.226 1.08)), lightness distances are the contrast mechanism (tone gap 50 for small text, 40 for large), and every pair is measured against WCAG (ink/canvas 17.3:1, muted/canvas 10.2:1, accent-text/canvas 10.0:1, accent/canvas 5.0:1 as shape, accent-ink/accent 4.8:1 as text, edge/canvas 3.9:1 and edge/raised 3.0:1 as the control-edge hairline at the WCAG 1.4.11 shape floor). Neutrals rotate off the key hue to 325 because at the key's own hue a dark neutral reads brown, not plum.

## Colors

- **Marquee Magenta** `{colors.marquee-magenta}` — the one voice. Intent only: primary actions, focus rings, hover borders, selection. Its family: hover (lighter tone), ink (text on the fill), text (magenta for small text on dark, since the raw key is 4.1:1 — fine for shapes, short of text), soft (tinted surface).
- **Plum ramp** `{colors.plum-canvas}` → `{colors.plum-panel}` → `{colors.plum-raised}` → `{colors.plum-edge}` — the architecture: page, surface, raised control, 1px edge. Separation is tone distance plus the edge hairline, never shadow. The edge tone is a floor, not a taste pick: 55% is the first lightness whose hairline holds WCAG 1.4.11's 3:1 against both neighbours, the canvas (3.9:1) and a raised control (3.0:1).
- **Parchment Ink** `{colors.parchment-ink}` / **Plum Muted** `{colors.plum-muted}` — text and secondary text.
- Status hues, spoken only by status: **Mint Result** (`ok`, availability/approval, with darker `ok-fill`), **Signal Info** (`info`, work in flight), **Ember Danger** (`danger`). Request statuses (requested/approved/available/declined/processing/paused) derive from these families so the poster badge and the request chip can never drift apart.

## Typography

System Segoe UI Variable stack — the platform voice, honest for an operator's tool. Body 15px/1.5; UI controls 0.875rem/600; labels 0.8rem/600 in muted. Headings balance with `text-wrap: balance`. No display face, no mono as costume: monospace appears only for code, data, or measurement.

## Layout

App shell: fixed sidebar (`--sidebar-width: 200px`, sized to its widest content: the brand, or "Requests" with a three-digit badge, plus the 16px inset), topbar (`--topbar-height`: the 44px search field plus one page edge above and below, 85px on desktop) with global search, main content area. One page edge (`--page-gutter`: 20px desktop and tablet, 16px phone) sets the space above and beside the content and around the search field. Mobile: bottom nav bar plus a More sheet (native `<dialog>`); no hamburger. Breakpoints: ≤600px phone, ≤1023px shell collapses, ≥1800px widens. Detail pages anchor `scroll-padding-top` below the topbar. The URL is the state (`?view=…`).

## Elevation & Depth

**Earned Depth Rule:** flat by default, shadow on touch. Panels and cards separate by tone + 1px edge; shadows appear only on interaction (poster-card hover pop `0 6px 20px -4px rgb(0 0 0 / 0.5)`) or on true overlays (sheets/modals: `rgb(0 0 0 / 0.66)` backdrop on the More sheet and the preferences dialog, while the catalog drawer and the bulk/user dialogs use a canvas-toned scrim, `color-mix(in srgb, var(--color-canvas) 72%, transparent)`; 8px blur on the fixed footer bar). Nothing floats unbidden; depth is earned by touch. `::backdrop` + native dialog semantics carry the modal layer.

**Motion** is feedback, never decoration. Every transition uses the shared tokens in `:root`: `--ease-out` (`cubic-bezier(0.22, 1, 0.36, 1)`), `--dur-fast` (160ms, control feedback) and `--dur-base` (220ms, reveals and sheets). The skeleton sweep is the one linear loop. The global `prefers-reduced-motion` clamp shortens every animation and transition.

## Shapes

Quietly rounded, never pill-exuberant: chips and status badges 5px, buttons/inputs (the global search field too) 7px, panels/cards/dialogs/sheets 10px, skeleton 9px, icon buttons 8px. Form language is hairline borders on filled surfaces; focus is a 2px accent outline at 4px offset (`:focus-visible` only). Known exception: Discover's dense grids pull the offset in — 3px on the browse icon, 2px on tiles, scroll buttons, and shelf cards (`src/components/discover.css`) — so the outline survives the clipped tiles. Radius scale is small by design — the posters carry the drama, corners stay calm.

## Components

- **Buttons** (`.btn`): 38px min-height, secondary = raised on edge hairline; `.btn-accent` = marquee magenta fill with magenta-ink text; hover lightens via `color-mix`; active nudges down 1px; disabled at 0.45 opacity. **One accent per surface:** a screen, card group or dialog shows at most one filled button at a time. An action that repeats per row (Approve) stays secondary. Every request action speaks one language: accent fill plus the `plus` mark — the tile's Request, "Request this title", and "Request every movie/scene", which is the one decision of its own listing section (it confirms in a dialog first). A credential Save turns accent only while its input holds text. A pending action reads "Saving…" or "Requesting…" with `aria-busy`.
- **Destructive actions** (`.btn-danger`): Ember Danger as text on the raised fill, edge mixed 45% toward danger, hover tints the surface 12% toward danger. They never sit in the Save row: they live in their own row (`.settings-destructive-row`) below the content, and every press opens a confirmation `<dialog>` (`.bulk-dialog`) whose title names the object and whose buttons name both outcomes ("Keep credential" / "Clear credential", "Keep request" / "Cancel request"). Clear stored credential shows whenever a stored key exists, without Edit first.
- **Cards** (`.card`, `.media-card`): panel tone, 1px edge, 10px radius; hover turns the edge magenta and lifts the poster with shadow; the whole card is the click target (Seerr-style).
- **Inputs** (`.input`): canvas/panel mix fill, edge hairline; on focus the edge itself turns magenta and thickens to 2px (an inset ring), with no extra offset outline, so a field never shows two rings. Placeholders mixed from muted at 78%. A field error sits directly under its field with `aria-invalid` + `aria-describedby`, and `.input[aria-invalid="true"]` takes the danger edge. A form-level alert carries only server or network errors. Optional fields say "(optional)" in the muted label style; URL fields use `type="url"`. Every `select.input` draws the house chevron (two 1.5px ink strokes) 0.875rem from its right edge with 2.5rem of end padding, never the native arrow; field tints set `background-color` only, so they never erase it.
- **Segmented choice** (`.segmented`): the control for 2–5 exclusive options, in place of a short dropdown. A `role="group"` of `aria-pressed` buttons under a visible label; an inline grid of `1fr` columns makes every segment as wide as the widest label; a narrow strip scrolls and never cuts a label. Selected = magenta-soft fill with magenta-text and weight 600. Longer option lists keep a labelled `<select>`.
- **Chips** (`.chip`): 5px radius labels. A passive state (Owner, Active, Not configured, a filter count) is the neutral chip; `.chip-accent` is only for intent. Request decisions use the status palette (`.state-badge[data-state]`).
- **Panels** (`.panel`): the generic surface; `.panel-error` mixes danger into the edge.
- **Missing or rejected keys:** one pattern everywhere (`NotConfiguredLine` in `src/components/discover.tsx`). A neutral "Not configured" chip, then "{Provider} has no API key on this server, so {consequence}: a missing credential, not an outage.", then for admins an underlined accent link "Add the key in Settings →" to `/?view=settings#provider-heading-{provider}`, and for others "Ask an administrator to add it in Settings." Partial failures above a filled rail (`.discovery-source-notes`) are slim rows with 0.875rem before the rail: the chip names the state ("Key rejected", "Unavailable"), the server message names the provider, and the action follows inline (Replace the key link, or Retry for a transient error).
- **Provider key cards** (Settings → Metadata providers): with no key, the editor stays open, offers no Cancel, and the heading carries one help line with an external link where the key comes from (opens in a new tab). With a key, the link hides and Edit opens the editor. A stored key that the provider rejects (HTTP 401 on a connection check) is deleted at once and the card says so in its status notice; environment keys are never deleted from the UI.
- **Settings card actions** (every service card): a closed card shows Edit at the top right beside the title (`.settings-service-action` in `SettingsServiceHeading`). After a failed saved check it also shows Check connection as the retry (`checkConnectionAction` in `src/lib/settings-service.ts` returns the mode: draft while the editor is open, retry on a closed card, nothing after a passing check). Fields stay hidden until Edit; a card shows its fields without Edit only when it has nothing configured yet or a field error to fix. While open, the editor's own right-aligned row (`.settings-card-actions`) sits under the fields: Save, Cancel, then Check connection last. In the open editor, Check connection tests the typed values, saved or not; nothing is stored, and the title's status chip shows the result. One exception: Smarter library matching still checks only its saved settings, so its check waits for a save. The reason a button is disabled sits right under the row. Destructive actions keep their own row below it.
- **Settings tabs**: Connections (Jellyfin, Whisparr, Prowlarr), Metadata providers (TPDB, StashDB), AI (Smarter library matching, Natural-language search). The hash names the open tab (`#connections`, `#metadata`, `#ai`, replaced, not pushed), so a reload keeps it; a card's heading id in the hash opens its tab and scrolls to it.
- **Natural-language search editor**: a Server dropdown — Custom, Anthropic, OpenAI, "Ollama (this machine)" — fills the URL and follows it (a typed URL reads Custom). Field order is Server, Server URL, API key, Model, so the key is in place before the model list loads. Model is a text field with the server's model ids as native suggestions (`<datalist>`); a line under it says how many models loaded, or why the list did not, and any name can still be typed. Its connection check is free: it reads the model list (key accepted, model listed) and sends no chat request, so a hosted server bills nothing. The title shows one chip: the connection state while On, a neutral "Off" chip while Off.
- **Switch** (`.switch`, `role="switch"`): one on/off setting (the Natural-language search editor). A 44×24 track with a 16px thumb and the state word ("On" / "Off") beside it, so color never carries the state alone; the whole row is the 44px target and Space toggles it. Off = raised track on the edge hairline, muted thumb; On = the selected state's magenta-soft track and accent edge, accent thumb. The thumb slides on `--dur-fast` / `--ease-out`. While Off, the editor shows only the switch, Save and Cancel; the fields and Check connection appear with On. Choices between named options stay segmented.
- **Button icons** (settings card rows): every button carries a 1rem house icon before its label, never an icon alone: Edit = pencil (`edit`), Save = `check`, Cancel = `close`, Check connection = `refresh`, Clear stored credential = `trash`, Use environment settings = `undo`. One icon means one action everywhere; the icon side gets 0.75rem padding so the pair reads centered.
- **Filter drawer** (Browse → Filters): groups with short uppercase titles and a hairline between them: Title, Performers, Studios (with Studio scope), Tags (Must have, Must not have, the **Add next tag** AND/OR choice under Must have — AND starts a new term, OR extends the last one into an alternative, the hidden-tags note), Request status (Requested and Received, each an Any / Yes / No segmented choice; the info tip defines both, and a totals note shows while one is set), Release date (from – to, two native date inputs; either may stay empty for an open range). There is no year field and no comparison operator: the date range covers both. A field whose label would repeat its group title (Title, Performer, Studio, Release date) shows no visible label; the label stays for assistive tech. Every search field leads with an icon that names what it searches (`.input-lead`): search, performer, `plus` for Must have, `minus` for Must not have. Selected tags use the same `.filter-chip` as the active-filter row (see below): `.is-include` with a mint "+" mark, `.is-exclude` with a "−" mark and a dashed edge, never color alone. The tag text is never struck through, because it must stay readable. Starred is the "Any performer / Starred only" segmented choice under the performer field. Rule text never sits under a field: an info chip (`InfoTip`, `.info-tip`, a quiet "i") beside the group title or field label opens it in a native popover (`.info-pop`, raised tone, 1px edge, 10px radius, overlay shadow), by click or tap, so it works on touch. Notes that state the current situation stay visible as one short line: a limit reached, a blocked option, approximate totals, and the hidden tags that always apply. An action inside running text is an underlined link-style button (`.cat-inline-link`), and a segment group that is too wide wraps into rows (`.segmented-wrap`). Detail-page tags, the studio, external links and related records use the same chip without a remove target.
- **Active filter chips** (above Browse results, `.filter-chips`): grouped by kind. Each group (`.filter-group`, panel tone, 10px radius) shows its name once in small uppercase (Title, Release, Performer, Studio, Tags, Sort), followed by value chips (`.filter-chip`, raised, 5px). Each chip is one remove button: a leading mark when it has one (★ for Starred, mint `plus` for must have, `minus` with a dashed edge for must not have), the value, then an × in its own small target. The accessible label names the full filter ("Remove filter: Tags: anal (must have)"). A "Clear all" link-style button ends the row.
- **Toolbar groups** (every page toolbar: Browse, Requests, Library; `ToolbarGroup` in `shared.tsx`, CSS `.toolbar-group` and `.filter-group-name` in `globals.css`): a page toolbar is its own row under the page heading. Each control sits in its own small panel with its name inside in the filter-group caption style, the same look as an active-filter group; a page never hand-writes the panel, so a layout change lands on every page at once. Browse's order: Describe (the natural-language search, `.prose-group`), Type, Sort, Filters; Requests: Type, Status, Sort; Library: Search, Library, Sort (Title / Recently added). Controls inside are 32px with a 5px radius (5px padding + 5px = the panel's 10px), so a group is 44px tall, the height of the plain buttons beside it (Filters, hidden tags). On touch the controls inside stay 44px. One line per group: the panel draws the edge, and the controls inside have no hairline of their own (raised fill and 4px gaps tell them apart); only the selected segment keeps its accent edge and a focused select its accent ring. Describe starts at 20rem and grows into spare width; a muted `sparkle` icon leads its field, Search is its 32px accent button, and its status and notes wrap onto their own full line under the row (`.prose-search-status`). Sort on Browse is always a fixed-width select (`.sort-select`, 15.5rem; the group at least 375px from `lg`) with its direction button always in place (disabled for an order without a direction), even for short lists: the sort set changes with the type, and segments made the row jump on every type switch. This is one exception to the segmented-choice rule. The Server dropdown of the Natural-language search editor is the second exception. Its selection follows the URL, and a typed URL reads Custom, so segments could not carry that state.
- **Endless grids** (Browse, Library): pages load as the sentinel nears (`useNearEnd`, 800px early), each page whole grid rows sized once from the first column count (`useGridColumns`), and the display trims to whole rows while more exist (`wholeRows`), so a column change never refetches. The exact total leads the grid when known; "Loading more…" and a named error with Retry sit under it. No Previous/Next pager.
- **Cast tiles** (detail page, `.cat-person` in `.performer-grid`): the same size, surface and hover as a poster tile: a 2:3 photo, a 1px light ring, a 1.04 zoom and a pop-out shadow on hover. The name sits inside the tile at the top on a darkening scrim, on one line with an ellipsis (the full name stays the button text and its tooltip). The Filter button appears at the foot like a poster's request action: on hover or keyboard focus, and on touch after the first tap (the shared tap reveal). On a detail page the tile grids use the standard poster grid (`minmax(142px, 1fr)`), so each row fills its width like every other grid; the similar-titles rail shows whole rows, at most two.
- **Performer hero** (`.performer-hero`): three columns on wide screens: the 2:3 photo (click to enlarge); the identity (name, a muted provenance line such as "TPDB and StashDB, linked by the providers", Follow, "Also known as", the bio clamped to two lines with "Read more", link chips); and the facts in their own panel (`.hero-facts`, shared with the title hero: canvas mix + 1px edge, 10px radius, label/value rows; the column is 19rem from `lg`, 24rem from `xl` and 28rem from `2xl` in both heroes). When the providers link two records, the hero merges them TPDB first (`mergePerformerDetails`): one photo, unions of aliases and links, grouped facts never mixed. Below `lg` the facts drop under the identity; below `sm` everything stacks. Link chip text comes from `linkLabel` (`src/lib/links.ts`): a generic "Studio profile" shows its site ("elegantangel.com"), two links under one label show what differs ("onlyfans.com/jewelzblu"), and every other label stays as published. Section titles below the hero use the shelf title (`.discovery-shelf-title`) with the shelf rhythm (2.25rem). Tags show as columns of chips, name left and count right-aligned, the 30 most frequent first, with a "Most frequent / A–Z" choice (A–Z lists every tag) and "Show all N tags". Listings load whole grid rows and grow with "Show more". Sections load in parallel with the hero.
- **Connection status** (every service card: Jellyfin, Whisparr, TPDB, StashDB, AI matching): the `ConnectionState` chip sits beside the card title — Checking…, Connected (mint), Connection failed (danger), Not configured (neutral). Jellyfin and Whisparr add their server name and version in muted text while connected. A provider key card shows no account name and no "Stored credential" badge (a connected key is stored by default); only "From environment" is named, because it explains why no Clear button shows. A failure adds its ErrorPanel below, without a second Retry: the card's Check connection is the retry, beside Edit on a closed card or in the open editor.
- **Releases** (Search, below the catalog results; the section hides when Prowlarr is not configured): a rule-separated section of panel rows, one per release. Each row leads with the title (a link to the indexer page when it has one), then indexer, size, seeders, and date in muted text. **Grab** is a secondary button that opens a confirm dialog naming the release, and an earlier request's status shows as the state badge. An outcome (sent, rejected with Whisparr's reasons, failed, unknown with **Check status**) shows as text under the row. Release requests sit in their own panel at the foot of Requests, with Approve and Decline for staff. On Discover the same releases are a rail (**PornoLab**, `src/server/release-match.ts` + `ReleaseTiles` in `src/components/releases.tsx`), present only with Prowlarr configured: a matched tile shows the catalog poster and opens the detail page, a tile without poster art shows the release's own first PornoLab topic screenshot under a "Screenshot" label chip (`src/server/release-images.ts`, served same-origin) and opens the topic, and a release with neither is a text tile — art is never borrowed from another title. The rail header carries a search field (44px, debounced, Enter submits, a Clear button, Escape restores the rail) that swaps the tiles for results from the PornoLab indexer only, newest first (`pornolabSearch` in `src/server/prowlarr.ts`, `GET /api/discover/pornolab`).
- **Loading**: skeletons (`.skel`) stay invisible for the first second, then fade in, so a fast load shows nothing. Non-skeleton placeholders use `.delayed-reveal` for the same timing. Slow remote content shows a skeleton in its own shape (`RailSkeleton` for rails).
- **Navigation**: `.nav-btn` with `[aria-current="page"]` state; approval work shows as a real count badge, never an unnumbered dot, absent when empty, and "?" (named "Approval count unavailable") when the count could not be read. Settings tabs and mobile bottom-bar items share their strip in equal columns.
- **Sidebar collapse** (desktop): a quiet "Collapse" row (chevron + label) at the sidebar's foot, above the credit, toggles a 76px icon-only rail (`.app-shell.is-collapsed` sets `--sidebar-width`). A click on empty sidebar space toggles too; the button (`aria-expanded`) is the keyboard path. Collapsed, each nav item keeps its label for assistive tech and as its tooltip, the brand keeps its mark, the approval badge pins to the icon's corner, and the credit shows only the version (still linked to its release). The state is remembered per device.
- **Status**: one shared palette (`src/lib/status.ts` + `globals.css` status tokens) drives both poster badges and request chips.
- **Empty states** say why the area is empty and offer the next step ("Browse titles" to `/?view=titles`).

## Do's and Don'ts

**Do**

- Do express separation as tone distance + 1px edge (`color-mix` for blends).
- Do keep chrome chroma ≤ 0.04; let artwork be the only saturated thing.
- Do spend magenta only on intent: actions, focus, hover, selection — and at most one filled button per surface.
- Do underline links inside running text; color alone does not mark a link.
- Do keep prose to about 75ch (`max-width: 75ch`), and format visible counts with `Intl.NumberFormat`.
- Do measure contrast when touching color; the incumbents are documented pairs.
- Do respect `prefers-reduced-motion` (the global clamp stops shimmer and rises).

**Don't**

- Don't fake status, data, or availability — honesty is the product (`src/lib/status.ts` is the single source).
- Don't introduce a second accent hue or gradient text.
- Don't add ambient shadows under resting surfaces; depth is earned by touch.
- Don't replace the credit (bold Velvarr → repo, version → release) or the More-sheet mobile navigation.
- Don't use colored left/right borders above 1px, glass blur as decoration, or emoji as icons. The two blur exceptions are functional chrome, not decoration: the fixed topbar (`backdrop-filter: blur(12px)`) and the fixed footer bar (8px) blur scrolling artwork so their text stays legible.
