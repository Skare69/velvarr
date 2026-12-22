// PornoLab Discover rail matching (VELV-414): ties Prowlarr's newest
// PornoLab releases to TPDB/StashDB catalog titles, conservatively.
//
// Honesty rule: a wrong poster is worse than no poster. A release gets a
// catalog poster only when its parsed title folds exactly onto a provider
// title AND at least one independent fact agrees (studio, performer, or
// exact date). The looser tier (same digit-run sequence plus a phrase or a
// studio+performer agreement) is marked `likely` and the UI labels it
// "Likely match"; with no title match at all, the recognised studio's own
// art may appear, and otherwise the tile stays plain text. An unmatched
// release never borrows another title's art, and a match the account hides
// through personal hidden tags leaves no trace — not even the studio art.
//
// Bounds: at most 3 concurrent lookups process-wide, with foreground
// callers admitted ahead of background fill; the first PORNOLAB_EAGER tiles
// wait at most 4 s for their verdicts (setMatchBudgetForTest overrides)
// while the rest keep filling from a bounded queue (12 tail releases, the
// rest wait for the rail's next ask); verdicts cache per release key (6 h
// when a strict match or studio art landed, 30 min on a clean miss, 2 min
// when a provider threw and nothing matched; FIFO cap 500); per-studio art
// caches 24 h on a hit and 6 h on a miss. TPDB carries a matcher-own budget
// below the process-wide provider gate (16 per 10 s), and one load stops
// asking TPDB once that window is spent or the shared gate refused once:
// skipped releases come back pending (never cached as failed or as a miss)
// and the rail's next ask retries them. Only TPDB movies, TPDB studios,
// StashDB scenes and StashDB studios are ever searched — TPDB rejects scene
// searches upstream. Provider payloads are untrusted: parsing and matching
// never throw, and a thrown search degrades that provider to "failed" for
// the verdict instead of failing the release or the shelf.

import {
  normalizeFacetName,
  type CatalogDetail,
  type CatalogProvider,
  type CatalogTagSelection,
  type IntegrationConfig,
  type ReleaseTile,
  type Shelf,
} from "../lib/contracts.ts";
import type { ReleaseView } from "../lib/releases.ts";
import { hiddenTitleMatcher } from "./catalog-visibility.ts";
import { normalizePerformerName } from "./performer-match.ts";
import { AppError } from "./http.ts";
import {
  providerConfigured,
  searchCatalog,
  type CatalogSearchPage,
  type CatalogSearchQuery,
} from "./providers.ts";
import { RELEASE_CAP, latestPornolab } from "./prowlarr.ts";
import { transmissionConfigured } from "./transmission.ts";
import { releasePushReady } from "./whisparr.ts";

export const PORNOLAB_EAGER = 24;

export const PORNOLAB_SHELF_BASE: Pick<
  Shelf,
  "id" | "title" | "source" | "kind" | "description"
> = {
  id: "pornolab",
  title: "PornoLab",
  description: "Newest PornoLab releases from Prowlarr",
  source: "prowlarr",
  kind: "releases",
};

// --- bounds (see the header comment) ---

const MATCH_CONCURRENCY = 3;
const DEFAULT_MATCH_BUDGET_MS = 4000;
const VERDICT_CACHE_MAX = 500;
const VERDICT_TTL_MATCH_MS = 6 * 60 * 60_000;
const VERDICT_TTL_MISS_MS = 30 * 60_000;
const VERDICT_TTL_ERROR_MS = 2 * 60_000;
const STUDIO_TTL_HIT_MS = 24 * 60 * 60_000;
const STUDIO_TTL_MISS_MS = 6 * 60 * 60_000;
const SEARCH_PER_PAGE = 10;
const STUDIO_NAMES_MAX = 2;
const LEAD_NAMES_MAX = 4;
const NAME_WORDS_MAX = 3;
const TITLE_MIN_CHARS = 3;
const TAIL_MIN_CHARS = 3;
const STUDIO_FOLD_MIN = 4;
const LOOSE_TITLE_FOLD_MIN = 4;
const LOOSE_DATE_GAP_DAYS = 3;
const PHRASE_MIN_CHARS = 8;
const PHRASE_MIN_WORDS = 2;
const SHARED_TOKENS_MIN = 2;
const TOKEN_MIN_CHARS = 3;
const YEAR_MIN = 1900;
const YEAR_MAX = 2100;

// --- parsing: one free-text release post into its usable facts ---

export type ParsedRelease = {
  /** Studio / site names from the leading bracket group and paren groups. */
  studios: string[];
  /** The first Latin title segment, scene suffix stripped. */
  title: string;
  /** The part after the first " - " (or en/em dash), when it is long
   * enough to be a title of its own. */
  tail: string | null;
  /** The head before that dash: a performer or studio agreement hint,
   * never searched as a title. */
  lead: string | null;
  /** The remaining Latin title segments, deduplicated against the title. */
  alts: string[];
  /** Name-like parts of the lead, plus names from bracket name groups. */
  performers: string[];
  /** Full date when one was published (ISO YYYY-MM-DD). */
  date: string | null;
  /** Bare publication year, when only that was published. */
  year: number | null;
  /** The post announces several scenes: a range suffix or pack wording. */
  pack: boolean;
};

const CYRILLIC = /[\u0400-\u04FF]/;
const HAS_LATIN = /[A-Za-z]/;
const ISO_DATE = /\b\d{4}-\d{2}-\d{2}\b/;
const DMY_DATE = /\b(\d{1,2})\.(\d{1,2})\.(\d{4})\b/;
const YEAR_RUN = /\d{4}/g;
const TRAILING_PUNCT = /[\p{P}\p{S}\s]+$/u;
// Trailing "- Scene 1", "- Part 2-4", "- Clip 3", Cyrillic "сцена/часть";
// the range form (second capture) marks a pack.
const SCENE_SUFFIX =
  /\s*[-\u2013\u2014]\s*(?:scene|part|clip|сцена|часть)\s+(\d+)(?:\s*[-\u2013\u2014]\s*(\d+))?\s*$/iu;
const DASH_SPLIT = /\s[-\u2013\u2014]\s/;
const LEAD_SPLIT = /\s*[&,+]\s*|\s+and\s+/i;
const PACK_WORDS =
  /(?<![\p{L}])(?:megapacks?|packs?|collections?|compilations?|сборник\p{L}*)/iu;
const PACK_COUNT = /\b\d+\s+(?:scenes?|videos?|clips?)\b/i;
const TLD_TAIL = /\.(?:com|net|org|xxx)$/i;
const TECH_WORDS: Record<string, true> = {
  "web-dl": true,
  webdl: true,
  "web-rip": true,
  webrip: true,
  web: true,
  siterip: true,
  "site-rip": true,
  bdrip: true,
  bluray: true,
  "blu-ray": true,
  brrip: true,
  dvdrip: true,
  dvd: true,
  hdtv: true,
  hdrip: true,
  remux: true,
  hevc: true,
  h265: true,
  "h.265": true,
  x265: true,
  h264: true,
  "h.264": true,
  x264: true,
  av1: true,
  vp9: true,
  uhd: true,
  hdr: true,
  hdr10: true,
  "hdr10+": true,
  dv: true,
  vr: true,
  "3d": true,
  sbs: true,
  oc: true,
  mono: true,
  stereo: true,
  vertical: true,
  fisheye: true,
  watermarked: true,
  "60fps": true,
  hd: true,
  "4k": true,
  "8k": true,
  "720p": true,
  "1080p": true,
  "1080i": true,
  "2160p": true,
  "4320p": true,
};

/** One token is a tech tag: a codec/quality/source word, a resolution or
 * frame number, a date in any published shape, or a bare year ("2025 г."
 * rides the Cyrillic-year marker form). */
function isTechToken(token: string): boolean {
  const t = token.trim().toLowerCase().replace(/°/g, "");
  if (t === "") return false;
  if (TECH_WORDS[t] === true) return true;
  if (/^\d+(\.\d+)?(p|i|k)?$/i.test(t)) return true;
  if (/^\d{4}\s*г\.?$/u.test(t)) return true;
  if (ISO_DATE.test(t)) return true;
  return DMY_DATE.test(t);
}

/** Whether a bracket/paren group is a date/tech block rather than names. */
function hasDateOrTech(content: string): boolean {
  if (content.split(/[\s,;]+/).some(isTechToken)) return true;
  if (ISO_DATE.test(content)) return true;
  if (DMY_DATE.test(content)) return true;
  return bareYear(content) !== null;
}

/** The first plausible publication year in the text: a bare 4-digit run
 * inside the sane range, so resolutions ("1080p", "2160p") never pass. */
function bareYear(content: string): number | null {
  for (const match of content.matchAll(YEAR_RUN)) {
    const run = match[0];
    if (run === undefined) continue;
    const year = Number.parseInt(run, 10);
    if (year >= YEAR_MIN && year <= YEAR_MAX) return year;
  }
  return null;
}

/** Studio/site name cleanup: trailing TLD stripped, Cyrillic and tech-tag
 * names dropped, empty dropped. */
function cleanSiteName(raw: string): string | null {
  const name = raw.trim().replace(TLD_TAIL, "").trim();
  if (name === "" || CYRILLIC.test(name) || hasDateOrTech(name)) return null;
  return name;
}

function cleanPerformerName(raw: string): string | null {
  const name = raw.trim();
  if (name === "" || CYRILLIC.test(name)) return null;
  return name;
}

/** Applies a dd.mm.yyyy match (month must be 1-12); false when it did not
 * yield a date. */
function setDmyDate(match: RegExpExecArray, parsed: ParsedRelease): boolean {
  const day = match[1];
  const month = match[2];
  const year = match[3];
  if (day === undefined || month === undefined || year === undefined) {
    return false;
  }
  const monthNum = Number.parseInt(month, 10);
  if (monthNum < 1 || monthNum > 12) return false;
  const dayNum = Number.parseInt(day, 10);
  parsed.date ??= `${year}-${String(monthNum).padStart(2, "0")}-${String(dayNum).padStart(2, "0")}`;
  parsed.year ??= Number.parseInt(year, 10);
  return true;
}

/** Date/year extraction from a date/tech block: full ISO date first, then
 * dd.mm.yyyy, then a bare year. First group wins across groups. */
function extractDateTime(content: string, parsed: ParsedRelease): void {
  const iso = ISO_DATE.exec(content);
  if (iso !== null && iso[0] !== undefined) {
    parsed.date ??= iso[0];
    parsed.year ??= Number.parseInt(iso[0].slice(0, 4), 10);
    return;
  }
  const dmy = DMY_DATE.exec(content);
  if (dmy !== null && setDmyDate(dmy, parsed)) return;
  const year = bareYear(content);
  if (year !== null) parsed.year ??= year;
}

function addStudio(parsed: ParsedRelease, name: string): void {
  const key = normalizeFacetName(name);
  if (key === "") return;
  if (parsed.studios.some((s) => normalizeFacetName(s) === key)) return;
  parsed.studios.push(name);
}

function addPerformer(parsed: ParsedRelease, name: string): void {
  const key = normalizePerformerName(name);
  if (key === "") return;
  if (parsed.performers.some((p) => normalizePerformerName(p) === key)) return;
  parsed.performers.push(name);
}

/** Paren groups: pure digits are the forum id; a bare year (optional
 * trailing dot), a dd.mm.yyyy or an ISO date are the publication date;
 * anything else is studio/site names under the same cleanup. */
function parseParenGroup(content: string, parsed: ParsedRelease): void {
  const trimmed = content.trim();
  if (/^\d+$/.test(trimmed)) return;
  const yearOnly = /^(\d{4})\.?$/.exec(trimmed);
  if (yearOnly !== null) {
    const run = yearOnly[1];
    if (run !== undefined) {
      const year = Number.parseInt(run, 10);
      if (year >= YEAR_MIN && year <= YEAR_MAX) parsed.year ??= year;
    }
    return;
  }
  const dmy = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(trimmed);
  if (dmy !== null) {
    setDmyDate(dmy, parsed);
    return;
  }
  const iso = /^(\d{4}-\d{2}-\d{2})$/.exec(trimmed);
  if (iso !== null) {
    const found = iso[1];
    if (found !== undefined) {
      parsed.date ??= found;
      parsed.year ??= Number.parseInt(found.slice(0, 4), 10);
    }
    return;
  }
  for (const part of trimmed.split("/")) {
    const name = cleanSiteName(part);
    if (name !== null) addStudio(parsed, name);
  }
}

type WalkedGroups = {
  text: string;
  leadingSquare: string | null;
  squares: string[];
  parens: string[];
};

/** Walks bracket and paren groups (one nesting level of the same bracket
 * kind respected); text outside groups accumulates. The first square group
 * is the leading one only when nothing but whitespace precedes it; an
 * unclosed group degrades to plain text. */
function walkGroups(raw: string): WalkedGroups {
  const walked: WalkedGroups = {
    text: "",
    leadingSquare: null,
    squares: [],
    parens: [],
  };
  let i = 0;
  while (i < raw.length) {
    const ch = raw.charAt(i);
    if (ch !== "[" && ch !== "(") {
      walked.text += ch;
      i += 1;
      continue;
    }
    const closer = ch === "[" ? "]" : ")";
    let depth = 1;
    let j = i + 1;
    while (j < raw.length && depth > 0) {
      const c = raw.charAt(j);
      if (c === ch) depth += 1;
      else if (c === closer) depth -= 1;
      j += 1;
    }
    if (depth !== 0) {
      walked.text += raw.slice(i);
      break;
    }
    const content = raw.slice(i + 1, j - 1);
    if (ch === "[") {
      if (walked.leadingSquare === null && walked.text.trim() === "") {
        walked.leadingSquare = content;
      } else {
        walked.squares.push(content);
      }
    } else {
      walked.parens.push(content);
    }
    i = j;
  }
  return walked;
}

/** The Latin-only title segments: split on " / ", keep segments of at
 * least three characters after trailing punctuation/symbols/space trimming
 * that carry a Latin letter and no Cyrillic. */
function latinSegments(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/\s+\/\s+/)) {
    const segment = raw.trim().replace(TRAILING_PUNCT, "");
    if (segment.length < TITLE_MIN_CHARS) continue;
    if (!HAS_LATIN.test(segment) || CYRILLIC.test(segment)) continue;
    out.push(segment);
  }
  return out;
}

/** A lead part is a plausible person name: at most three words, no digits. */
function isNameLike(name: string): boolean {
  return name.split(/\s+/).length <= NAME_WORDS_MAX && !/\d/.test(name);
}

function performersFromLead(lead: string): string[] {
  const out: string[] = [];
  for (const part of lead.split(LEAD_SPLIT)) {
    const name = part.trim();
    if (name === "" || !isNameLike(name)) continue;
    if (out.some((p) => p === name)) continue;
    out.push(name);
    if (out.length >= LEAD_NAMES_MAX) break;
  }
  return out;
}

/** Title shaping on the first Latin segment: strip a trailing scene/part/
 * clip suffix (a range marks a pack), split on the first dash into lead and
 * tail, and collect the lead's name-like parts as performers. Alts dedupe
 * against the title by folded form. Returns false when no usable title
 * remains. */
function applyTitle(
  first: string,
  rest: string[],
  parsed: ParsedRelease,
): boolean {
  let title = first;
  const suffix = SCENE_SUFFIX.exec(title);
  if (suffix !== null) {
    title = title.slice(0, suffix.index).trim();
    if (suffix[2] !== undefined) parsed.pack = true;
  }
  if (title === "") return false;
  parsed.title = title;
  const seen = new Set<string>([normalizePerformerName(title)]);
  for (const alt of rest) {
    const folded = normalizePerformerName(alt);
    if (folded === "" || seen.has(folded)) continue;
    seen.add(folded);
    parsed.alts.push(alt);
  }
  const dash = DASH_SPLIT.exec(title);
  if (dash === null) return true;
  const head = title.slice(0, dash.index).trim();
  const restAfterDash = title.slice(dash.index + dash[0].length).trim();
  if (restAfterDash.length < TAIL_MIN_CHARS) return true;
  parsed.tail = restAfterDash;
  if (head !== "") {
    parsed.lead = head;
    parsed.performers = performersFromLead(head);
  }
  return true;
}

/** Parses one free-text PornoLab release post into its usable facts.
 * Returns null when no usable Latin title remains — a Cyrillic-only, junk
 * or empty post matches nothing and is honestly unmatched. */
export function parseReleaseTitle(raw: string): ParsedRelease | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  const parsed: ParsedRelease = {
    studios: [],
    title: "",
    tail: null,
    lead: null,
    alts: [],
    performers: [],
    date: null,
    year: null,
    pack: false,
  };
  const walked = walkGroups(trimmed);
  if (walked.leadingSquare !== null) {
    for (const part of walked.leadingSquare.split("/")) {
      const name = cleanSiteName(part);
      if (name !== null) addStudio(parsed, name);
    }
  }
  for (const content of walked.squares) {
    if (/[;,]/.test(content) || hasDateOrTech(content)) {
      extractDateTime(content, parsed);
    } else {
      for (const part of content.split(/[&/]/)) {
        const name = cleanPerformerName(part);
        if (name !== null) addPerformer(parsed, name);
      }
    }
  }
  for (const content of walked.parens) {
    parseParenGroup(content, parsed);
  }
  const segments = latinSegments(walked.text);
  const first = segments[0];
  if (first === undefined) return null;
  if (!applyTitle(first, segments.slice(1), parsed)) return null;
  if (!parsed.pack) {
    parsed.pack = PACK_WORDS.test(trimmed) || PACK_COUNT.test(trimmed);
  }
  return parsed;
}

// --- scoring: pure comparison, no I/O ---

function foldTitle(value: string): string {
  return normalizePerformerName(value);
}

/** Every title the release claims, folded: the title, the tail, the alts. */
function wantedTitles(parsed: ParsedRelease): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const wanted of [parsed.title, parsed.tail, ...parsed.alts]) {
    if (wanted === null) continue;
    const folded = foldTitle(wanted);
    if (folded === "" || seen.has(folded)) continue;
    seen.add(folded);
    out.push(folded);
  }
  return out;
}

/** Studio agreement: the candidate publishes a studio whose folded name is
 * at least four characters and equals or contains — in either direction —
 * the folded form of a parsed studio or of the lead. */
function studioAgrees(parsed: ParsedRelease, d: CatalogDetail): boolean {
  const candName = d.studio?.name;
  if (candName === undefined) return false;
  const cand = normalizeFacetName(candName);
  if (cand.length < STUDIO_FOLD_MIN) return false;
  const mine: string[] = parsed.studios.map(normalizeFacetName);
  if (parsed.lead !== null) mine.push(normalizeFacetName(parsed.lead));
  return mine.some(
    (m) =>
      m.length >= STUDIO_FOLD_MIN &&
      (m === cand || m.includes(cand) || cand.includes(m)),
  );
}

/** Performer agreement: a parsed performer's folded name equals a folded
 * candidate credit name. */
function performerAgrees(parsed: ParsedRelease, d: CatalogDetail): boolean {
  if (parsed.performers.length === 0) return false;
  const mine = parsed.performers.map(foldTitle);
  return d.credits.some((c) => mine.includes(foldTitle(c.name)));
}

/** Strict score: 0 unless the folded candidate title equals one wanted
 * title; then 0-3, one point per independent agreement (studio, performer,
 * exact date). Above zero is strict-eligible — title equality alone never
 * earns a poster. */
export function matchScore(parsed: ParsedRelease, d: CatalogDetail): number {
  if (!wantedTitles(parsed).includes(foldTitle(d.title))) return 0;
  let score = 0;
  if (studioAgrees(parsed, d)) score += 1;
  if (performerAgrees(parsed, d)) score += 1;
  if (parsed.date !== null && d.releaseDate === parsed.date) score += 1;
  return score;
}

const STOPWORDS: Record<string, true> = {
  the: true,
  and: true,
  with: true,
  for: true,
  her: true,
  his: true,
  from: true,
  you: true,
  your: true,
  that: true,
  this: true,
  into: true,
  are: true,
  was: true,
};

const SEQUEL_WORDS: Record<string, true> = {
  part: true,
  pt: true,
  vol: true,
  volume: true,
  chapter: true,
  episode: true,
  ep: true,
  two: true,
  three: true,
  four: true,
  five: true,
  six: true,
  seven: true,
  eight: true,
  nine: true,
  ten: true,
  ii: true,
  iii: true,
  iv: true,
};

function digitRuns(folded: string): string[] {
  return folded.match(/\d+/g) ?? [];
}

/** Word tokens for sharing: at least three characters, no stopwords, no
 * pure numbers. */
function titleTokens(folded: string): Set<string> {
  return new Set(
    folded
      .split(" ")
      .filter(
        (t) =>
          t.length >= TOKEN_MIN_CHARS &&
          !/^\d+$/.test(t) &&
          STOPWORDS[t] !== true,
      ),
  );
}

function sharedTokenCount(wanted: string[], cand: string): number {
  const candTokens = titleTokens(cand);
  let best = 0;
  for (const w of wanted) {
    let shared = 0;
    for (const token of titleTokens(w)) {
      if (candTokens.has(token)) shared += 1;
    }
    best = Math.max(best, shared);
  }
  return best;
}

/** Phrase containment: the shorter folded title (at least eight characters
 * and two words) sits inside the longer one, and whatever of the longer
 * title surrounds it announces no sequel ("Part Two", "Vol. 3", "II"...). */
function phraseMatches(wanted: string[], cand: string): boolean {
  for (const w of wanted) {
    if (
      w.length < PHRASE_MIN_CHARS ||
      w.split(" ").filter((t) => t !== "").length < PHRASE_MIN_WORDS
    ) {
      continue;
    }
    const short = w.length <= cand.length ? w : cand;
    const long = w.length <= cand.length ? cand : w;
    if (!long.includes(short)) continue;
    const remainder = long.split(short).join(" ");
    const sequel = remainder
      .split(" ")
      .some((token) => token !== "" && SEQUEL_WORDS[token] === true);
    if (!sequel) return true;
  }
  return false;
}

function dateGapDays(a: string, b: string): number | null {
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (Number.isNaN(ta) || Number.isNaN(tb)) return null;
  return Math.abs(tb - ta) / 86_400_000;
}

function dateWithin(
  parsed: ParsedRelease,
  d: CatalogDetail,
  days: number,
): boolean {
  if (parsed.date === null || d.releaseDate === undefined) return false;
  const gap = dateGapDays(parsed.date, d.releaseDate);
  return gap !== null && gap <= days;
}

/** Likely score: 0 unless the candidate title is at least four folded
 * characters and shares the exact digit-run sequence of one wanted title
 * ("197" vs "196" fails; "... 197 Extended" passes). Then the count of
 * satisfied looser agreements: phrase containment, studio + date within
 * three days, or studio + performer, each also needing at least two shared
 * word tokens. Packs are the caller's gate, never this function's. */
export function looseScore(parsed: ParsedRelease, d: CatalogDetail): number {
  const cand = foldTitle(d.title);
  if (cand.length < LOOSE_TITLE_FOLD_MIN) return 0;
  const wanted = wantedTitles(parsed);
  if (wanted.length === 0) return 0;
  const candRuns = digitRuns(cand);
  const runsMatch = wanted.some((w) => {
    const runs = digitRuns(w);
    return (
      runs.length === candRuns.length &&
      runs.every((run, i) => run === candRuns[i])
    );
  });
  if (!runsMatch) return 0;
  const studio = studioAgrees(parsed, d);
  const performer = performerAgrees(parsed, d);
  const nearDate = dateWithin(parsed, d, LOOSE_DATE_GAP_DAYS);
  const shared = sharedTokenCount(wanted, cand);
  let score = 0;
  if (phraseMatches(wanted, cand) && (studio || performer || nearDate)) {
    score += 1;
  }
  if (studio && nearDate && shared >= SHARED_TOKENS_MIN) score += 1;
  if (studio && performer && shared >= SHARED_TOKENS_MIN) score += 1;
  return score;
}

// --- selection: one best candidate per provider, then across providers ---

/** Shared pick: per provider (TPDB first) candidates dedupe by kind:id,
 * scores above zero sort descending, and two equal top scores mark that
 * provider ambiguous — it yields nothing. Across providers the strictly
 * better score wins; an equal cross-provider tie goes to TPDB. */
function pickBest(
  parsed: ParsedRelease,
  candidates: CatalogDetail[],
  score: (parsed: ParsedRelease, d: CatalogDetail) => number,
): CatalogDetail | null {
  let best: { detail: CatalogDetail; score: number } | null = null;
  for (const provider of ["tpdb", "stashdb"] as const) {
    const byId = new Map<string, CatalogDetail>();
    for (const c of candidates) {
      if (c.reference.provider !== provider) continue;
      const key = `${c.reference.kind}:${c.reference.id}`;
      if (!byId.has(key)) byId.set(key, c);
    }
    const scored = [...byId.values()]
      .map((detail) => ({ detail, score: score(parsed, detail) }))
      .filter((row) => row.score > 0)
      .sort((a, b) => b.score - a.score);
    const top = scored[0];
    if (top === undefined) continue;
    const second = scored[1];
    if (second !== undefined && second.score === top.score) continue;
    if (best === null || top.score > best.score) {
      best = { detail: top.detail, score: top.score };
    }
  }
  return best?.detail ?? null;
}

export function pickMatch(
  parsed: ParsedRelease,
  candidates: CatalogDetail[],
): CatalogDetail | null {
  return pickBest(parsed, candidates, matchScore);
}

export function pickLikely(
  parsed: ParsedRelease,
  candidates: CatalogDetail[],
): CatalogDetail | null {
  return pickBest(parsed, candidates, looseScore);
}

// --- lookup: gated provider asks, verdict caching, test seams ---

type StudioArt = { name: string; logoUrl?: string; imageUrl?: string };

type Verdict = {
  match: CatalogDetail | null;
  likely: CatalogDetail | null;
  studio: StudioArt | null;
  /** The providers whose search threw during this verdict's lookups.
   * Only verdicts without a strict match or studio art act on it (the
   * short retry TTL); the rail's posterErrors keeps it only for verdicts
   * that ended without any candidate, so a tile that got its poster never
   * names a provider as failed. */
  failed: readonly CatalogProvider[];
};

const EMPTY_VERDICT: Verdict = {
  match: null,
  likely: null,
  studio: null,
  failed: [],
};

/** One load's TPDB lane, shared by its eager wave and its background fill.
 * Closed for the rest of the load once the matcher's own window is spent
 * or the shared provider gate refused once. */
type MatchBatch = { tpdbOpen: boolean };

/** A load that never finished its lookups: nothing is cached, the release
 * stays pending, and the rail's next ask retries it. Never surfaced as a
 * failed verdict, which would read as a looked-up miss for 2 minutes. */
const DEFERRED = Symbol("verdict deferred");
type MatchOutcome = Verdict | typeof DEFERRED;

// The matcher's own TPDB budget, below the process-wide provider gate (20
// per 10 s, docs/how-it-works.md): one rail load must not spend the shared
// window that other users' TPDB calls need. Timestamps of the matcher's
// own TPDB dispatches, process-wide across loads, pruned per ask.
const MATCHER_TPDB_WINDOW_MS = 10_000;
const MATCHER_TPDB_WINDOW_MAX = 16;
let tpdbStarts: number[] = [];

// The background fill is a bounded queue, not an unbounded backlog: a load
// queues at most this many tail releases, and the rest wait for the rail's
// next ask instead of stacking behind the response.
const BACKGROUND_QUEUE_MAX = 12;

const TITLE_ASKS: SearchAsk[] = [
  { provider: "tpdb", kind: "movie" },
  { provider: "stashdb", kind: "scene" },
];

const STUDIO_ASKS: SearchAsk[] = [
  { provider: "tpdb", kind: "studio" },
  { provider: "stashdb", kind: "studio" },
];

type SearchAsk = {
  provider: "tpdb" | "stashdb";
  kind: "movie" | "scene" | "studio";
};

let catalogSearchForTest:
  ((q: CatalogSearchQuery) => Promise<CatalogSearchPage>) | undefined;
let matchBudgetForTest: number | undefined;

/** Test seam: replaces the catalog search every lookup goes through;
 * undefined restores searchCatalog. */
export function setCatalogSearchForTest(
  fn: ((q: CatalogSearchQuery) => Promise<CatalogSearchPage>) | undefined,
): void {
  catalogSearchForTest = fn;
}

/** Test seam: overrides the match budget releaseVerdicts waits for the
 * foreground tiles; undefined restores the default. */
export function setMatchBudgetForTest(ms: number | undefined): void {
  matchBudgetForTest = ms;
}

/** Test seam: drops every cached verdict, in-flight lookup handle and
 * studio-art entry, and clears the matcher's own TPDB window. The
 * process-wide gate keeps running. */
export function resetMatchCache(): void {
  verdictCache.clear();
  verdictInFlight.clear();
  studioCache.clear();
  tpdbStarts = [];
}

function buildSearchQuery(ask: SearchAsk, query: string): CatalogSearchQuery {
  if (ask.provider === "tpdb") {
    return ask.kind === "movie"
      ? { provider: "tpdb", kind: "movie", query, perPage: SEARCH_PER_PAGE }
      : { provider: "tpdb", kind: "studio", query, perPage: SEARCH_PER_PAGE };
  }
  return ask.kind === "scene"
    ? { provider: "stashdb", kind: "scene", query, perPage: SEARCH_PER_PAGE }
    : { provider: "stashdb", kind: "studio", query };
}

async function searchFor(
  ask: SearchAsk,
  query: string,
): Promise<CatalogSearchPage> {
  const q = buildSearchQuery(ask, query);
  const seam = catalogSearchForTest;
  if (seam !== undefined) return seam(q);
  return searchCatalog(q);
}

/** One catalog search inside a load. A TPDB ask first passes the matcher's
 * own window: a spent window closes the load's TPDB lane and the ask is
 * skipped. Returns null when the ask was skipped — the caller treats that
 * as deferred, never as a failed search. The shared gate's refusal
 * (`upstream_rate_limited`) also closes the lane and comes back as null;
 * every other error propagates to the caller's own handling. */
async function batchSearch(
  batch: MatchBatch,
  ask: SearchAsk,
  query: string,
): Promise<CatalogSearchPage | null> {
  if (ask.provider === "tpdb") {
    if (!batch.tpdbOpen) return null;
    const now = Date.now();
    while (
      tpdbStarts[0] !== undefined &&
      tpdbStarts[0]! <= now - MATCHER_TPDB_WINDOW_MS
    ) {
      tpdbStarts.shift();
    }
    if (tpdbStarts.length >= MATCHER_TPDB_WINDOW_MAX) {
      batch.tpdbOpen = false;
      return null;
    }
    tpdbStarts.push(now);
  }
  try {
    return await searchFor(ask, query);
  } catch (error) {
    if (
      ask.provider === "tpdb" &&
      error instanceof AppError &&
      error.code === "upstream_rate_limited"
    ) {
      batch.tpdbOpen = false;
      return null;
    }
    throw error;
  }
}

// Process-wide gate: at most MATCH_CONCURRENCY lookups run at once, and a
// foreground caller (someone awaits this load) is always admitted ahead of
// the background fill.
let gateActive = 0;
const gateForeground: (() => void)[] = [];
const gateBackground: (() => void)[] = [];

function gatePump(): void {
  while (gateActive < MATCH_CONCURRENCY) {
    const admit = gateForeground.shift() ?? gateBackground.shift();
    if (admit === undefined) return;
    gateActive += 1;
    admit();
  }
}

async function runGated<T>(
  foreground: boolean,
  run: () => Promise<T>,
): Promise<T> {
  const { promise, resolve } = Promise.withResolvers<void>();
  (foreground ? gateForeground : gateBackground).push(resolve);
  gatePump();
  await promise;
  try {
    return await run();
  } finally {
    gateActive -= 1;
    gatePump();
  }
}

const verdictCache = new Map<string, { verdict: Verdict; at: number }>();
const verdictInFlight = new Map<string, Promise<MatchOutcome>>();
const studioCache = new Map<string, { art: StudioArt | null; at: number }>();

function verdictTtlMs(verdict: Verdict): number {
  if (verdict.match !== null || verdict.studio !== null) {
    return VERDICT_TTL_MATCH_MS;
  }
  if (verdict.failed.length > 0) return VERDICT_TTL_ERROR_MS;
  return VERDICT_TTL_MISS_MS;
}

function freshVerdict(key: string): Verdict | undefined {
  const entry = verdictCache.get(key);
  if (entry === undefined) return undefined;
  if (Date.now() - entry.at >= verdictTtlMs(entry.verdict)) return undefined;
  return entry.verdict;
}

function cacheVerdict(key: string, verdict: Verdict): void {
  verdictCache.set(key, { verdict, at: Date.now() });
  while (verdictCache.size > VERDICT_CACHE_MAX) {
    const oldest = verdictCache.keys().next().value;
    if (oldest === undefined) break;
    verdictCache.delete(oldest);
  }
}

function dedupeQueries(queries: (string | undefined)[]): string[] {
  const out: string[] = [];
  for (const query of queries) {
    if (query === undefined) continue;
    if (out.includes(query)) continue;
    out.push(query);
  }
  return out;
}

/** Exact folded-name studio rows only, carrying art; the studio's own wide
 * brand mark (logoUrl) is preferred over its poster. The name echoed back is
 * the catalog entity's published title, not the posted spelling: the tile
 * names the studio as the provider knows it. */
function pickStudioArt(rows: CatalogDetail[], key: string): StudioArt | null {
  const exact = rows.filter((r) => normalizeFacetName(r.title) === key);
  const withLogo = exact.find((r) => r.logoUrl !== undefined);
  if (withLogo !== undefined) {
    return { name: withLogo.title, logoUrl: withLogo.logoUrl };
  }
  const withImage = exact.find((r) => r.imageUrl !== undefined);
  if (withImage !== undefined) {
    return { name: withImage.title, imageUrl: withImage.imageUrl };
  }
  return null;
}

/** Per-studio art lookup: hit 24 h, miss 6 h; a thrown search with no rows
 * is never cached, so the short verdict TTL retries it. A skipped TPDB ask
 * (deferred) is never cached as a miss either: nothing was searched. */
async function studioArt(
  name: string,
  batch: MatchBatch,
): Promise<{
  art: StudioArt | null;
  failed: CatalogProvider[];
  deferred: boolean;
}> {
  const key = normalizeFacetName(name);
  if (key.length < STUDIO_FOLD_MIN) {
    return { art: null, failed: [], deferred: false };
  }
  const cached = studioCache.get(key);
  const now = Date.now();
  if (cached !== undefined) {
    const ttl = cached.art !== null ? STUDIO_TTL_HIT_MS : STUDIO_TTL_MISS_MS;
    if (now - cached.at < ttl) {
      return { art: cached.art, failed: [], deferred: false };
    }
  }
  const rows: CatalogDetail[] = [];
  const threw = new Set<CatalogProvider>();
  let deferred = false;
  for (const ask of STUDIO_ASKS) {
    if (!providerConfigured(ask.provider)) continue;
    let page: CatalogSearchPage | null;
    try {
      page = await batchSearch(batch, ask, name);
    } catch {
      threw.add(ask.provider);
      continue;
    }
    if (page === null) {
      deferred = true;
      continue;
    }
    rows.push(...page.items);
  }
  const art = pickStudioArt(rows, key);
  if (art !== null || (threw.size === 0 && !deferred)) {
    studioCache.set(key, { art, at: now });
  }
  // Art covers the failure: with art to show, no provider is named failed.
  return { art, failed: art === null ? [...threw] : [], deferred };
}

/** One release's verdict: strict match first (searching stops the moment
 * one exists), then the likely tier for non-packs, then the studio-art
 * fallback. A thrown search marks that provider failed but never aborts
 * the release. A skipped TPDB ask (the load's TPDB lane closed) makes an
 * unfinished release come back as DEFERRED once nothing was found. */
async function matchRelease(
  release: ReleaseView,
  batch: MatchBatch,
): Promise<MatchOutcome> {
  const parsed = parseReleaseTitle(release.title);
  if (parsed === null) return EMPTY_VERDICT;

  const found: CatalogDetail[] = [];
  const failed = new Set<CatalogProvider>();
  let strict: CatalogDetail | null = null;
  let deferred = false;

  const queries = dedupeQueries([parsed.tail ?? parsed.title, parsed.alts[0]]);
  lookup: for (const query of queries) {
    for (const ask of TITLE_ASKS) {
      if (!providerConfigured(ask.provider)) continue;
      let page: CatalogSearchPage | null;
      try {
        page = await batchSearch(batch, ask, query);
      } catch {
        failed.add(ask.provider);
        continue;
      }
      if (page === null) {
        deferred = true;
        continue;
      }
      found.push(...page.items);
      strict = pickMatch(parsed, found);
      if (strict !== null) break lookup;
    }
  }

  if (strict !== null) {
    return { match: strict, likely: null, studio: null, failed: [...failed] };
  }

  const likely = parsed.pack ? null : pickLikely(parsed, found);
  if (likely !== null) {
    return { match: null, likely, studio: null, failed: [...failed] };
  }

  const studioFailed = new Set<CatalogProvider>();
  for (const name of parsed.studios.slice(0, STUDIO_NAMES_MAX)) {
    const {
      art,
      failed: artFailed,
      deferred: artDeferred,
    } = await studioArt(name, batch);
    if (art !== null) {
      return { match: null, likely: null, studio: art, failed: [...failed] };
    }
    for (const provider of artFailed) studioFailed.add(provider);
    if (artDeferred) deferred = true;
  }
  // The release never got its real answer: stay pending (DEFERRED, not
  // cached) instead of reading as a clean miss or a failed lookup.
  if (deferred) return DEFERRED;
  return {
    match: null,
    likely: null,
    studio: null,
    failed: [...new Set([...failed, ...studioFailed])],
  };
}

/** matchOne never throws: an unexpected failure is remembered as a failed
 * empty verdict (the short TTL), never surfaced to the shelf. The failing
 * provider is unknown there, so both are named — the rail still degrades
 * honestly instead of reading as complete. */
async function matchOne(
  release: ReleaseView,
  batch: MatchBatch,
): Promise<MatchOutcome> {
  try {
    return await matchRelease(release, batch);
  } catch {
    return {
      match: null,
      likely: null,
      studio: null,
      failed: ["tpdb", "stashdb"],
    };
  }
}

/** Joins the fresh cache, an identical in-flight lookup, or starts one
 * under the gate — one release is never matched twice concurrently. A
 * background start beyond the queue bound comes back DEFERRED at once:
 * the rail's next ask re-queues it. */
function ensureVerdict(
  release: ReleaseView,
  foreground: boolean,
  batch: MatchBatch,
): Promise<MatchOutcome> {
  const fresh = freshVerdict(release.key);
  if (fresh !== undefined) return Promise.resolve(fresh);
  const inFlight = verdictInFlight.get(release.key);
  if (inFlight !== undefined) return inFlight;
  if (!foreground && gateBackground.length >= BACKGROUND_QUEUE_MAX) {
    return Promise.resolve(DEFERRED);
  }
  const pending = runGated(foreground, () => matchOne(release, batch)).then(
    (verdict) => {
      if (verdict !== DEFERRED) cacheVerdict(release.key, verdict);
      return verdict;
    },
  );
  verdictInFlight.set(release.key, pending);
  const settle = (): void => {
    if (verdictInFlight.get(release.key) === pending) {
      verdictInFlight.delete(release.key);
    }
  };
  pending.then(settle, settle);
  return pending;
}

/** Verdicts for one rail load: the first `eager` releases run in the
 * foreground, the rest fill in behind; the foreground wave is awaited only
 * for the budget, and `pending` counts the releases with no fresh verdict
 * yet (the rail retries against it). Both waves share one MatchBatch, so a
 * spent TPDB window or one shared-gate refusal stops the whole load's TPDB
 * lookups. */
async function releaseVerdicts(
  releases: ReleaseView[],
  eager: number,
): Promise<{ verdicts: (Verdict | undefined)[]; pending: number }> {
  const batch: MatchBatch = { tpdbOpen: true };
  const foreground = releases
    .slice(0, eager)
    .map((release) => ensureVerdict(release, true, batch));
  for (const release of releases.slice(eager)) {
    void ensureVerdict(release, false, batch).catch(() => {});
  }
  const budgetMs = matchBudgetForTest ?? DEFAULT_MATCH_BUDGET_MS;
  const { promise: budget, resolve: budgetElapsed } =
    Promise.withResolvers<void>();
  setTimeout(budgetElapsed, budgetMs);
  await Promise.race([Promise.all(foreground), budget]);
  const verdicts: (Verdict | undefined)[] = [];
  let pending = 0;
  for (const release of releases) {
    const verdict = freshVerdict(release.key);
    if (verdict === undefined) pending += 1;
    verdicts.push(verdict);
  }
  return { verdicts, pending };
}

/** Builds the release tiles for one rail load: a strict match shows its
 * poster; a likely-only match shows that candidate's poster labelled
 * "Likely match"; either disappears without a trace (no poster, no studio
 * art) when the account hides the shown detail through personal hidden
 * tags; a studio-art verdict shows the studio's own art; everything else
 * stays plain text. Tiles carry the wire ReleaseView only. `posterErrors`
 * unions the providers that failed across the settled verdicts that ended
 * without a candidate — a tile that got its poster never reads as a
 * failure, even when a provider threw before another one matched. */
export async function releaseTiles(
  releases: ReleaseView[],
  hiddenTags: CatalogTagSelection[],
): Promise<{
  items: ReleaseTile[];
  pending: number;
  posterErrors: CatalogProvider[];
}> {
  const { verdicts, pending } = await releaseVerdicts(releases, PORNOLAB_EAGER);
  const hidden = hiddenTitleMatcher(hiddenTags);
  const items: ReleaseTile[] = releases.map((release, index) => {
    const verdict = verdicts[index];
    const strict = verdict?.match ?? null;
    const likely = verdict?.likely ?? null;
    const shown = strict ?? likely;
    if (shown !== null) {
      if (hidden(shown)) return { release };
      return strict !== null
        ? { release, match: shown }
        : { release, match: shown, likely: true };
    }
    const studio = verdict?.studio ?? null;
    if (studio !== null) return { release, studio };
    return { release };
  });
  const failed = new Set<CatalogProvider>();
  for (let index = 0; index < verdicts.length; index += 1) {
    const verdict = verdicts[index];
    if (verdict === undefined) continue;
    // A verdict that found anything — strict, likely or studio art — left
    // its tile with art, so its provider failures must not read as "some
    // posters may be missing" for hours after the provider recovered.
    if (
      verdict.match !== null ||
      verdict.likely !== null ||
      verdict.studio !== null
    ) {
      continue;
    }
    for (const provider of verdict.failed) failed.add(provider);
  }
  // Fixed provider order keeps the wire stable across loads.
  const posterErrors = (["tpdb", "stashdb"] as const).filter((provider) =>
    failed.has(provider),
  );
  return { items, pending, posterErrors };
}

/** Builds the PornoLab Discover shelf from Prowlarr's newest releases:
 * null when Prowlarr returned none, otherwise the shelf base with matched
 * tiles and the grab readiness (Whisparr delivery). Throws propagate — the
 * route catches and names the outage. */
export async function pornolabShelf(
  config: IntegrationConfig,
  hiddenTags: CatalogTagSelection[],
): Promise<Shelf | null> {
  const { releases } = await latestPornolab(config);
  if (releases.length === 0) return null;
  const { items, pending, posterErrors } = await releaseTiles(
    releases.slice(0, RELEASE_CAP),
    hiddenTags,
  );
  return {
    ...PORNOLAB_SHELF_BASE,
    items,
    pending,
    ...(posterErrors.length > 0 ? { posterErrors } : {}),
    // Either target enables grabs, as the releases route computes it:
    // Transmission takes every grab when it is configured, otherwise
    // Whisparr's push must be ready.
    grabEnabled: transmissionConfigured(config) || releasePushReady(config),
  };
}
