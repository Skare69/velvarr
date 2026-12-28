# PornoLab public pages: endpoints and a client candidate

Date: 2026-12-28. Card: VELV-456.

This note is research. Velvarr does not use this client. **A PornoLab adapter
needs the operator's sign-off before any of this code goes into `src/`.**

## Result

- PornoLab has no JSON API for release lists or screenshots. The pages are
  server-rendered HTML in windows-1251.
- Two public pages supply the data. They need no login and no cookie.
- A guest does not see seeders, leechers, download counts, or a post date.
- Velvarr already reads the topic page (`src/server/release-images.ts`).
  Seven of ten topics in a sample got no screenshot, because that reader
  accepts only `https` image URLs. See "Finding for the current reader".

## Endpoints

| Page | Parameters | Data |
| --- | --- | --- |
| `GET /forum/viewforum.php` | `f` = forum id, `start` = row offset | 50 rows for each page, page count |
| `GET /forum/viewtopic.php` | `t` = topic id | the images of the first post |

Behavior that a caller must know:

- `start` is a multiple of 50. Forum 1718 had 199 pages. Its last page
  (`start=9900`) had 17 rows.
- A `start` after the last page answers 302 to the first page.
- A forum or topic that does not exist answers 200 with a message page.
- `tracker.php` (search) answers 302 to `login.php` for a guest.
- The rows include announcements. An announcement is not a release.

No rate limit was found: no response was a 429, and no page named a limit. The
test did not look for the limit. The client starts at most one request in each
1.1 seconds.

## Field coverage

Forum 1718, first page, 50 rows (2 announcements, 11 sticky, 37 normal):

| Field | Rows | Remark |
| --- | --- | --- |
| Topic id, URL, title, kind | 50 of 50 | |
| Size | 48 of 50 | The 2 announcements show no size |
| Replies | 50 of 50 | |
| Last post date | 50 of 50 | The page names no time zone |
| Seeders, leechers, downloads | 0 of 50 | Not on the page for a guest |

First post of a topic:

| Topic | Images | Aligned (often the cover) | With a link |
| --- | --- | --- | --- |
| 1735424 | 17 | 2 | 14 |
| 2143217 | 2 | 1 | 1 |

The first post shows no date to a guest.

## The reverse-api-engineer run

Tool: [reverse-api-engineer](https://github.com/kalil0321/reverse-api-engineer)
0.20.0 with the `opencode` SDK, the free `big-pickle` model, `--headless`, and
`--max-cost 2`. Version 0.20.0 was less than one day old. The card needs
`--max-cost`, `report`, and `purge`, and version 0.18.0 does not have them.

| Run | `outcome` | Items | Cost |
| --- | --- | --- | --- |
| `5606d69fad20` | no report: `provider.content-filter: Provider blocked the response` | 0 | $0.00 |
| `4b86baf70805` | `ok` | 50 (`limited: true`, `complete: false`) | $0.00 |

The model provider refused the adult text in the first run. The second goal told
the agent to keep titles and post text out of the model context. Thus the titles
in its report are `[redacted]`.

The three items in `report.sample`:

```json
[
  { "topicId": 2299049, "title": "[redacted]", "downloads": 0, "lastPostDate": "2017-03-23 16:15", "sticky": false, "topicType": "announcement" },
  { "topicId": 2197387, "title": "[redacted]", "downloads": 0, "lastPostDate": "2016-07-03 21:40", "sticky": false, "topicType": "announcement" },
  { "topicId": 1735424, "title": "[redacted]", "downloads": 10, "lastPostDate": "2026-09-11 08:40", "sticky": true, "topicType": "sticky", "size": "1.84 GB" }
]
```

(`topicUrl` is omitted here. It is `viewtopic.php?t=` plus the topic id.)

Limits of the run:

- **The report has an error.** `downloads` is the reply count. The page labels
  that column `Ответов` ("Replies"). The candidate below names it `replies`.
- The tool's browser did not start (`Chromium sandboxing failed!`). The agent
  read the pages with plain HTTP, and the tool saved no HAR file.
- A separate headless Chrome load of one forum page and one topic page showed
  no data request to `pornolab.net`. That load blocked all other hosts, thus
  scripts from other hosts did not run.
- `purge` removed the recordings and the conversations of both runs.

## Client check

The candidate is a new, shorter version of the generated client. A throwaway run
of it against the site gave this output (start, page, page count, rows):

```text
0 1 199 50 {"announcement":2,"sticky":11,"normal":37} size 48 replies 50 last 50
50 2 199 50 {"normal":50} size 50 replies 50 last 50
9900 199 199 17 {"normal":17} size 17 replies 17 last 17
distinct 117
```

One row of that run, with the title removed from this note:

```json
{ "topicId": 1735424, "topicUrl": "https://pornolab.net/forum/viewtopic.php?t=1735424", "kind": "sticky", "size": "1.84 GB", "replies": 10, "lastPost": "2026-09-11 08:40" }
```

The same run gave `not_found` for an unknown forum and an unknown topic, and
`http` for a `start` after the last page. A forum with one page only was not
tested.

## Finding for the current reader

`imageUrlOk` in `src/server/release-images.ts` refuses `http` image URLs. The
first ten normal topics of forum 1718 gave this result:

- All ten topics had images.
- Seven topics had only `http` image URLs, thus Velvarr shows no screenshot.
- For these seven topics, the first image answered 200 `image/jpeg` when the
  scheme changed to `https`. All seven were on `fastpic.org` hosts.

A change of the scheme to `https` before the check can recover these
screenshots. It keeps the `https`-only transport. The sample is small and comes
from one forum.

## Terms and robots.txt

- `robots.txt` has `User-agent: *` with `Disallow: /`. It permits
  `viewforum.php?f=` and `viewtopic.php?t=` only for named search bots.
- The user agreement (`/forum/info.php?show=user_agreement`) has no clause that
  names automated access. It forbids commercial use of information when that use
  violates the rights of other users or harms them. The administration can refuse
  access to any user without a reason.
- This is a reading of the pages, not legal advice. Only the operator can decide
  if Velvarr may read more of this site.

## Client candidate

Run it with
`node --experimental-strip-types pornolab-client.ts <forum id> [start]`.

```ts
// Candidate only: public PornoLab forum pages as typed data (guest view, no
// login). The site has no JSON API here; this parses windows-1251 HTML.
// Run: node --experimental-strip-types pornolab-client.ts <forum id> [start]

const BASE = "https://pornolab.net/forum/";
const PAGE_SIZE = 50;
const SPACING_MS = 1100;
const TIMEOUT_MS = 10_000;
const MAX_BYTES = 2 * 1024 * 1024;

/** One forum row. `size`, `replies` and `lastPost` are absent when the row
 * does not show them. Announcements are rows, but not releases. */
export type ForumRow = {
  topicId: number;
  topicUrl: string;
  title: string;
  kind: "announcement" | "sticky" | "normal";
  size?: string;
  replies?: number;
  /** As shown: "YYYY-MM-DD HH:MM". The page names no time zone. */
  lastPost?: string;
};

export type ForumPage = {
  forumId: number;
  page: number;
  totalPages: number;
  rows: ForumRow[];
};

/** `aligned` marks a float-left or float-right image, often the cover. */
export type PostImage = { url: string; aligned: boolean; link?: string };

export class PornolabError extends Error {
  readonly code: "http" | "login" | "not_found" | "too_large" | "unparsable";
  constructor(code: PornolabError["code"], message: string) {
    super(message);
    this.name = "PornolabError";
    this.code = code;
  }
}

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

function decode(text: string): string {
  return text.replace(
    /&(?:#(\d{1,7})|#x([\da-f]{1,6})|([a-z]+));/gi,
    (raw, dec, hex, name) => {
      if (name) return ENTITIES[name.toLowerCase()] ?? raw;
      const code = dec ? Number(dec) : parseInt(hex, 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : raw;
    },
  );
}

const textOf = (html: string) =>
  decode(html.replace(/<[^>]*>/g, ""))
    .replace(/\s+/g, " ")
    .trim();

export function parseForumPage(html: string, forumId: number): ForumPage {
  const count =
    /id="pagination"[\s\S]{0,200}?<b>(\d+)<\/b>[^<]*<b>(\d+)<\/b>/.exec(html);
  if (!count)
    throw new PornolabError("unparsable", `forum ${forumId}: no page count`);
  const rows: ForumRow[] = [];
  for (const [, id = "", attrs = "", body = ""] of html.matchAll(
    /<tr id="tr-(\d+)"([^>]*)>([\s\S]*?)<\/tr>/g,
  )) {
    // Cells: icon, title, size, replies, last post. Guests get no seeders,
    // leechers or download counts.
    const cells = [...body.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g)].map((m) =>
      textOf(m[1] ?? ""),
    );
    const [, title, size, replies, last] = cells;
    if (cells.length !== 5 || !title)
      throw new PornolabError(
        "unparsable",
        `forum ${forumId}: row ${id} has another shape`,
      );
    const type = /data-t-type="(\d)"/.exec(attrs)?.[1];
    const row: ForumRow = {
      topicId: Number(id),
      topicUrl: `${BASE}viewtopic.php?t=${id}`,
      title,
      kind: type === "2" ? "announcement" : type === "1" ? "sticky" : "normal",
    };
    if (size) row.size = size;
    if (replies && /^\d+$/.test(replies)) row.replies = Number(replies);
    if (last && /^\d{4}-\d\d-\d\d \d\d:\d\d$/.test(last)) row.lastPost = last;
    rows.push(row);
  }
  if (!rows.length)
    throw new PornolabError("unparsable", `forum ${forumId}: no rows`);
  return {
    forumId,
    page: Number(count[1]),
    totalPages: Number(count[2]),
    rows,
  };
}

/** The first post's images in page order. The URLs are untrusted and many
 * are http: a caller must gate them before it fetches one. */
export function parseTopicImages(html: string): PostImage[] {
  const [, first] = html.split('class="post_body"', 2);
  if (first === undefined)
    throw new PornolabError("unparsable", "topic: no first post");
  const images: PostImage[] = [];
  let link: string | undefined;
  for (const [tag] of first.matchAll(/<a\b[^>]*>|<\/a>|<var\b[^>]*>/g)) {
    if (tag === "</a>") link = undefined;
    else if (tag.startsWith("<a")) link = /\bhref="([^"]*)"/.exec(tag)?.[1];
    else {
      const classes = /\bclass="([^"]*)"/.exec(tag)?.[1]?.split(/\s+/) ?? [];
      const url = /\btitle="([^"]*)"/.exec(tag)?.[1];
      if (!classes.includes("postImg") || !url) continue;
      images.push({
        url: decode(url),
        aligned: classes.includes("postImgAligned"),
        ...(link ? { link: decode(link) } : {}),
      });
    }
  }
  return images;
}

let nextStart = 0;

async function getPage(path: string): Promise<string> {
  const wait = nextStart - Date.now();
  nextStart = Math.max(Date.now(), nextStart) + SPACING_MS;
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  const res = await fetch(BASE + path, {
    redirect: "manual",
    headers: { accept: "text/html" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (res.headers.get("location")?.includes("login.php"))
    throw new PornolabError("login", `${path} needs a login`);
  // A start past the last page answers 302 to the first page.
  if (res.status !== 200 || !res.body)
    throw new PornolabError("http", `${path} answered ${res.status}`);
  const decoder = new TextDecoder("windows-1251");
  let html = "";
  let bytes = 0;
  for await (const chunk of res.body) {
    bytes += chunk.byteLength;
    if (bytes > MAX_BYTES)
      throw new PornolabError("too_large", `${path} is over 2 MiB`);
    html += decoder.decode(chunk, { stream: true });
  }
  // A missing forum or topic is a 200 page with only a message table.
  if (
    html.includes('class="forumline message"') &&
    !/id="pagination"|class="post_body"/.test(html)
  )
    throw new PornolabError("not_found", `${path} shows only a message page`);
  return html;
}

export async function forumPage(
  forumId: number,
  start = 0,
): Promise<ForumPage> {
  if (!Number.isSafeInteger(forumId) || forumId < 1)
    throw new RangeError("forumId");
  if (!Number.isSafeInteger(start) || start < 0 || start % PAGE_SIZE)
    throw new RangeError("start");
  return parseForumPage(
    await getPage(`viewforum.php?f=${forumId}&start=${start}`),
    forumId,
  );
}

export async function topicImages(topicId: number): Promise<PostImage[]> {
  if (!Number.isSafeInteger(topicId) || topicId < 1)
    throw new RangeError("topicId");
  return parseTopicImages(await getPage(`viewtopic.php?t=${topicId}`));
}

if (import.meta.main) {
  const page = await forumPage(
    Number(process.argv[2]),
    Number(process.argv[3] ?? 0),
  );
  const release = page.rows.find((row) => row.kind !== "announcement");
  const images = release ? await topicImages(release.topicId) : [];
  console.log(JSON.stringify({ ...page, images }, null, 2));
}
```
