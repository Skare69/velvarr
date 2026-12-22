# Release rail posters: strict matches only (VELV-445)

## Decision

The PornoLab rail pairs a release with a catalog record for display only.
The operator chose option B on 2026-12-22: the rail drops the `likely`
poster tier and the name-based studio-art fallback. The strict tier stays:
a release shows a catalog poster only when its parsed title folds exactly
onto a provider title and one independent fact agrees (a studio, a
performer, or the exact date). Everything else is a text tile.

This is display pairing, not identity: nothing is stored, merged, or linked.
The identity law stands unchanged — cross-provider identity comes only from
links the providers publish (`crossProviderLink`).

## Alternatives considered

- Record the exception in AGENTS.md and PRODUCT.md and keep the loose tiers
  (option A). Rejected by the operator: remove the guess instead of
  documenting it.
- Keep the `likely` and `studio` wire fields always absent. Rejected: dead
  weight; a contract that lies is worse than a smaller one.

## Behavior

- Strict tier unchanged: `matchScore`, `pickMatch`, `studioAgrees`,
  `performerAgrees`, `wantedTitles`.
- Removed: `looseScore`/`pickLikely` and their helpers, the "Likely match"
  label, the studio-art fallback (`pickStudioArt`, `studioArt`, the studio
  cache), and the pack gate. Pack detection had no other consumer, so
  `ParsedRelease.pack` goes too; the "Scene 1-4" suffix still strips whole.
- Verdict cache unchanged: 6 h on a strict match, 30 min on a miss, 2 min
  after a provider error.
- Personal hidden tags still suppress everything: a hidden match shows as a
  text tile with no trace.

## Wire contract (breaking)

`ReleaseTile` loses `likely?: boolean` and
`studio?: { name; logoUrl?; imageUrl? }`. A tile carries `release` and,
on a strict match, `match`. The server and the UI ship in one image; no
stored data holds the removed fields.

## Risks

- Fewer posters on the rail: accepted by the operator; the strict tier
  already refuses title-only pairs, so the dropped tiers were the guessy
  ones.
- A strict pair can still be wrong (equal folded titles across providers):
  accepted residual risk; title equality plus one published fact is the
  evidence bar the operator kept.

## Acceptance

- `rg -n "likely" src/server/release-match.ts` finds no likely tier.
- `tests/release-shelf.test.ts`: a loose candidate and a known studio yield
  text tiles and no studio-kind searches; strict matches keep posters.
- `bun run test` passes; browser proof shows a poster tile and a text tile
  with no likely chip and no studio art.
