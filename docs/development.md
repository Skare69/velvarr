# Development

Requires Node 24.21+ and Bun 1.3.14+. The commands are the same on Linux, macOS, and Windows.

```sh
git clone https://github.com/Skare69/velvarr.git && cd velvarr
bun install
bun run setup   # writes .env.local with fresh secrets; never overwrites it
bun run dev     # http://127.0.0.1:6699
```

Checks before a commit:

```sh
bun run format && bun run check && bun run test && bun run build
```

## Commits and release notes

Release notes come from the Conventional Commits since the last tag: `feat`
gives a New features bullet, `fix` gives a Bug fixes bullet, and `perf`,
`refactor` and `revert` go under Changes. Every other type stays out of the
notes. Notes describe the app, never the landing page (`docs(site)`,
`ci(pages)`).

A change that only a contributor can observe — build, test and mutation
tooling, CI, contributor docs — uses `chore`, `docs`, `test` or `ci`, so it
stays out of the notes. When a commit replaces an earlier commit's change
instead of fixing it, its body carries a `Supersedes: <sha>` line. Ottr
composes the notes, and `scripts/release.mjs --ottr` creates the GitHub
release from that notes file unchanged. The composer applies the drop
itself: when the superseding and superseded commits are in the same
release range, the superseded commit gets no bullet. A target outside the
range is ignored, and its bullet ships in the earlier release that already
carries it. Notes that you write or edit by hand keep the manual step:
remove the superseded commit's bullet yourself.

[`docs/how-it-works.md`](how-it-works.md) explains how the code is
put together: the architecture map, the request-to-playback flow, and
the acquisition life cycle, each tied to its source paths.

[Testing](testing.md) covers the unit/API suite and production-build settings browser regressions.

[`scripts/screenshots/README.md`](../scripts/screenshots/README.md) explains how to
make the landing-page screenshots in `site/shots/` again from the
current app (`bun run shots`).

The landing page in `site/` has no build step. Its hero figure uses
anime.js 5.1.0 (MIT), vendored in `site/vendor/`. To update it, run
`npm pack animejs@<version>` in a temporary folder. Then copy
`dist/bundles/anime.umd.min.js` and `LICENSE.md` (as `anime.LICENSE.md`)
from the package, change the version here, and run
`node --test site/accessibility.test.mjs`.
