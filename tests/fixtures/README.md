# Prose search gold fixtures

Gold evaluation data for the natural-language search (prose search). The eval
script replays these files through the production request path and scores the
replies. The shapes mirror `ProseDraft` in `src/lib/prose-draft.ts` and
`RepairItem` in `src/lib/prose-repair.ts`. `parseProseDraft` rejects missing
and extra keys, so each `expected` object holds exactly the keys below.

## Files

- `prose-gold.jsonl` — draft cases. One JSON object per line, no blank lines.
- `prose-repair-gold.jsonl` — repair cases for missed tag words. One JSON
  object per line, no blank lines.

## Draft line shape

```json
{"text": "<query, max 300 chars>", "today": "2026-06-01", "expected": <ProseDraft>}
```

`ProseDraft` holds exactly these keys:

- `type`: `null` or `{"value": "movie"|"scene"|"all", "source": "<exact substring of text>"}`
- `titleWords`: `null` or `{"value": str, "source": str}`
- `include`: 0..10 terms. One term is `{"alternatives": [{"value": str, "source": str}, ...]}`
  with 1..10 alternatives. The terms AND together; the alternatives of one term OR.
- `exclude`: 0..10 items of `{"value": str, "source": str}`
- `performers`: `{"mode": "all"|"any", "names": [{"value": str, "source": str}]}` with 0..10 names
- `studios`: `{"names": [{"value": str, "source": str}], "withChildren": null | {"source": str}}`
- `followedPerformers`: `null` or `{"source": str}`
- `year`: `null` or `{"from": int, "to": int, "source": str}`. One year has `from === to`.
- `date`: `null` or `{"operation": "<"|"<="|"="|">="|">", "date": "YYYY-MM-DD", "source": str}`
- `sort`: `null` or `{"key": "relevance"|"recency"|"duration"|"title"|"date"|"trending"|"popularity"|"created"|"updated", "direction": "asc"|"desc"|null, "source": str}`
- `skipped`: `[{"text": str, "reason": "not_a_filter"|"unclear"}]`

Every string in a line holds at most 300 characters. Every list holds at most
10 items. The `source` strings copy the exact words of `text`.

## Repair line shape

```json
{"request": "<query, max 300 chars>", "items": [{"phrase": "<missed phrase>", "candidates": [{"name": "<tag name>", "catalogs": ["tpdb"|"stashdb"]}]}], "expected": [{"phrase": "<same phrase>", "tags": ["<exact candidate names>"]}]}
```

- `items` holds at most 6 phrases; one phrase holds at most 25 candidates;
  `tags` holds at most 3 names.
- Every expected tag is an exact candidate name of that same phrase, spelled
  as listed. A phrase with no fitting candidate has `tags: []`.

## Conventions (frozen)

- `today` is always `"2026-06-01"`. Relative dates resolve against it.
- `performers.mode` is `"all"` when the text names no performers.
- Include and exclude values use the usual adult-catalog tag form, not the
  words of the request: `"old men"` becomes `"older man"`, `"assfucked"`
  becomes `"anal"`, `"young guy"` becomes `"twink"`. One concept with several
  usual names gives up to 3 names as the alternatives of one term.
- Performer and studio name values keep the member's spelling, including
  misspellings. The draft extracts; the map does provider matching.
- Every `source` and skipped `text` is an exact contiguous substring of
  `text`. The check is exact: character for character, compared after
  Unicode NFC on both sides — case and whitespace are not folded away.
- Years stay within 1970..2026. A decade is a range: `"the 2010s"` is
  2010..2019, `"the 90s"` is 1990..1999.
- The sort key `"date"` is never an expected value. Release-date wording
  expects `"recency"`.
- `"before March 2020"` is `< 2020-03-01`, `"after 2018"` is `> 2018-12-31`,
  `"since 2020"` is `>= 2020-01-01`. A whole year or a range of whole years
  goes into `year`, never into `date`.
- All performer and studio names are invented. No real member data and no
  real private persons appear here. Well-known mainstream film titles are okay.

These fixtures are hand-written, contain no member data, and are never used
for model training.
