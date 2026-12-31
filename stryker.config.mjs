import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// tap.testFiles is generated, not hand-picked: every tests/*.test.ts joins
// the gate unless this exclusion set names it. The named suites are the
// effect-heavy ones (sqlite storage, the service worker, the provider
// adapters, notification delivery, the setup script, the shelf error
// boundary, the whisparr large-library fixture). Their production code sits
// outside the mutate set, so running them adds dry-run time and catches
// nothing. A new pure-logic suite needs no config edit.
const tapExcludedSuites = new Set([
  "storage.test.ts",
  "sw.test.ts",
  "whisparr-large-library.test.ts",
  "integrations.test.ts",
  "notify.test.ts",
  "setup-script.test.ts",
  "shelf-error.test.ts",
  // These lifecycle suites exercise no mutated source.
  "mutation-run.test.ts",
  "test-temp.test.ts",
  // Shells out to git (ls-files with cwd at the repo root), which cannot
  // answer in Stryker's git-less sandbox; it guards docs shipping, not
  // mutated source.
  "spec-shipping.test.ts",
]);

const tapTestFiles = readdirSync(new URL("./tests", import.meta.url))
  .filter((name) => name.endsWith(".test.ts") && !tapExcludedSuites.has(name))
  .sort()
  .map((name) => `tests/${name}`);

// Each run owns one unique parent for its sandbox and test data.
// The run removes that parent, including data from children without hooks.
// Cleanup never scans other runs. SIGKILL of this owner prevents cleanup.
export const mutationTempBase = tmpdir();
const mutationRunParent = mkdtempSync(
  join(mutationTempBase, "velvarr-mutation-"),
);
process.on("exit", () =>
  rmSync(mutationRunParent, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 50,
  }),
);
const mutationTestParent = join(mutationRunParent, "tests");
mkdirSync(mutationTestParent);
// os.tmpdir() reads TMPDIR on POSIX but TEMP/TMP on Windows.
process.env.TMPDIR = process.env.TEMP = process.env.TMP = mutationTestParent;
process.env.VELVARR_DATA_DIR = mutationTestParent;

/**
 * Mutation testing over the pure decision logic: the src/lib modules (the
 * provider rate-limit and HTTP-date logic of src/server/http.ts moved to
 * provider-gate.ts to sit under this glob) plus the pure parts of src/server
 * (planBrowseSides/mergeStreams in browse.ts via in-file disable markers,
 * related.ts whole, judgment.ts and discovery.ts whole, tpdb-flaresolverr.ts
 * whole — their effect glue is covered by the faked-fetch suites below or
 * carries in-file disable markers). Effect-heavy adapters stay out.
 * The tap runner runs each suite of the hand-picked list below in its own
 * node process (not all of `bun run test`), perTest coverage narrows every
 * mutant to the suites that executed its line, and forceBail stops a suite
 * at its first failing test — so a mutant survives only when its covering
 * suites cannot catch it, and NoCoverage reports the rest.
 * The sandbox lives outside the repo on purpose: a mutant that wipes cwd or
 * writes into it must never touch a real checkout.
 * @type {import('@stryker-mutator/api/core').StrykerOptions}
 */
const config = {
  packageManager: "npm",
  testRunner: "tap",

  // Per-test coverage with the tap runner means per test FILE: each suite in
  // tap.testFiles runs as the main module of its own node process, its
  // coverage lands in one pid-keyed stryker-output dump on process exit, and
  // Stryker runs a mutant only against the files that executed its line. The
  // suite list is generated above, so a new pure-logic suite joins the gate
  // without a config edit.
  // The invocation must NOT wrap the file in `node --test`: that spawns
  // grandchild processes, so the hook's pid-keyed coverage dump never
  // reaches the runner (every mutant came back NoCoverage when tried).
  // Standalone execution needs --test-reporter=tap (piped standalone
  // node:test emits the spec reporter otherwise, which the TAP parser
  // cannot read, so every kill was miscategorized as an error when tried).
  coverageAnalysis: "perTest",
  tap: {
    testFiles: tapTestFiles,
    nodeArgs: [
      "--experimental-strip-types",
      "--import",
      "./tests/setup.ts",
      "--test-reporter=tap",
      "-r",
      "{{hookFile}}",
      "{{testFile}}",
    ],
    forceBail: true,
  },
  // The tap dry run nets 26.3 s on the Linux worker with the first 19
  // suites (5.4 s of it process overhead); judgment-editor and
  // provider-settings add two ~0.15 s suites. Stryker's per-run budget is
  // timeoutFactor × net + timeoutMS (default factor 1.5); a per-mutant
  // selection of one to a few suites stays far inside it. timeoutMS is the
  // fixed slack on top of the measured net time, never the sole kill clock.
  timeoutMS: 60000,
  concurrency: 8,
  mutate: [
    "src/lib/**/*.ts",
    "src/server/browse.ts",
    "src/server/related.ts",
    "src/server/update.ts",
    "src/server/judgment.ts",
    "src/server/discovery.ts",
    // tpdb-flaresolverr.ts whole: the solve/reuse/replay decisions (cache
    // validity, single-flight join, the solver's 429) are the logic; its
    // fetch calls are faked in tests/tpdb-flaresolverr.test.ts.
    "src/server/tpdb-flaresolverr.ts",
    // admission.ts via in-file disable markers: only the per-account
    // rate-budget section is under mutation — the session-cache and
    // requireSession glue carries disable markers like the effect adapters.
    // The globstar dodges the "[...path]" segment on purpose: as a glob it
    // is a character class (one char from {.,p,a,t,h}), and Stryker's
    // matcher rejects the backslash-escaped literal, so the raw or escaped
    // name matches no file at all.
    "src/app/api/**/admission.ts",
  ],
  // TypeScript 7 (typescript-go) dropped the JS config API Stryker's tsconfig
  // preprocessor needs. Pointing at a nonexistent file skips its rewrite,
  // which only fixes extends/references paths for monorepo sandboxes — this
  // tsconfig has none, and nothing in the sandbox runs tsc. Revisit when
  // Stryker gains a TS7-compatible preprocessor.
  tsconfigFile: "tsconfig.sandbox-unused.json",
  tempDirName: join(mutationRunParent, "sandbox"),
  // `incremental` reuses the per-mutant verdicts of the last run from
  // reports/stryker-incremental.json (gitignored, never committed). It
  // was kept off under the old full-list command runner: a stale cache
  // once replayed statuses from an older run (one replay reported
  // decisions.ts at 0% that the current suites kill completely). With the
  // tap runner's perTest coverage the cache also tracks changed test
  // suites, not only changed sources, so a changed suite no longer
  // replays stale verdicts. The differ cannot see fixture, config,
  // dependency or Stryker-version changes, so the delta gate
  // (scripts/mutation-delta.mjs) runs Stryker with --force: a release
  // review never reuses a cached verdict.
  incremental: true,
  incrementalFile: "reports/stryker-incremental.json",
  // Measured on this commit (2026-11-04, Linux worker,
  // concurrency 8): the old full-list command 142.8 min wall, static
  // per-file import-closure selection 49.6 min, the tap runner 15.9 min for
  // the same 3417 mutants (2177 tested; 1962 killed + 5 timeout detected,
  // 181 survived + 29 NoCoverage undetected). Against the full-list run the
  // killed set is identical; one admission.ts mutant flipped Killed →
  // Timeout (both detected), 30 mutants flipped Survived → NoCoverage (see
  // below), and discovery.ts's dropped-sort mutant flipped the other way —
  // its kill rides a same-millisecond Date.now() tie in
  // tests/discovery.test.ts whose random-uuid row ids make the order a coin
  // flip, so either verdict is a fair sample.
  reporters: ["clear-text", "progress", "json"],
  // Keep structured results outside both the checkout and the removed sandbox.
  jsonReporter: {
    fileName: join(mutationTempBase, `velvarr-mutation-${process.pid}.json`),
  },
  // stryker.log captures worker failures. The JSON report retains every
  // mutant's location and status, including survivors and uncovered code.
  fileLogLevel: "trace",
  // break sits at 90: both post-triage full-gate runs on 2026-12-15
  // measured 98.68 (5887 mutants, Linux worker, concurrency 8), so the
  // floor keeps both runs green with ~8.7 points of drift margin. It is
  // deliberately not re-floored to each new measurement:
  // the score drifts between runs (one exact-millisecond
  // boundary mutant can flip either way), and a re-floored break would
  // fail clean runs on that drift — which is how the 88.2 gate went red
  // at v0.38.1. Earlier clean-run reference points: 88.92 measured
  // 2026-10-18 (1890 killed, 4 timeout, 236 survived, 2078 tested, first
  // run with admission.ts's rate-budget section in the set, +51 mutants,
  // 47 of them killed); 90.31/90.35 measured 2026-11-04 (old full-list
  // command / tap runner); 85.84 measured 2026-12-14 at this card's
  // baseline, with the auto-wired src/lib suites in the set untriaged
  // (693 survived, 176 NoCoverage) — the triage this floor protects.
  // A 0-survivor result — or every mutant reading NoCoverage — means a
  // broken environment, not a perfect one: the accepted survivors below are
  // the floor of a healthy run. A
  // vacuous 100.00 was once produced by all 8 workers sharing one exported
  // VELVARR_DATA_DIR and failing on its locks; tests/setup.ts now gives
  // every test process its own dir.
  // With perTest coverage, mutants that no test executes report as
  // NoCoverage instead of Survived; both count as undetected, so the score
  // is unaffected (on the 2026-11-04 related.ts + browse.ts benchmark
  // scopes, 16 of 752 mutants flipped that way).
  // status.ts and browse-includes.ts are fully killed: the badge and
  // acquisition-line tests pin every status branch, the sorts suite pins
  // the capability table, and tests/browse.test.ts pins the include
  // criteria, the soft-ceiling predicate and the ceiling outcome directly.
  // Accepted survivors (the 2026-12-15 full-gate triage: every surviving
  // or uncovered mutant outside these rows was killed by a new test, and
  // every row below was justified against the running code, most with a
  // scratch-replica probe of the exact mutant):
  // - sorts.ts's defensive `?.`/`?? []` chains (the typed provider/kind
  //   unions always hit present keys, and Object.values never yields
  //   undefined arrays),
  // - api-get.ts's always-true eviction guard (`oldest !== undefined`:
  //   the map is non-empty on the over-cap path),
  // - discord-settings.ts's webhook anchors: the stage-1 `$` removal and
  //   the second check's `^`/`$` removals (trailing junk either
  //   normalizes into a path the anchored sibling rejects or breaks the
  //   pathname equality, probed over 60k inputs) and its unreachable
  //   catch (every stage-1-passing raw parses),
  // - redact.ts's `<=` loop bounds (the extra iteration reads a NaN
  //   char code and pushes no span, probed against a brute-force
  //   oracle),
  // - request-all.ts's two `typeof ... === "number"` guards in the
  //   count-label builder (the counts object is constructed internally
  //   and only ever holds numbers),
  // - lib/update.ts's `i <= max` loop bound (the extra iteration reads
  //   `undefined ?? 0` on both sides and exits with the same verdict),
  // - prose-repair.ts's stop-word separator regex's dropped `+` (splitting
  //   without it inserts empty pieces between separator runs and at the
  //   ends, and the `w.length >= 3` filter drops exactly those, probed on
  //   16 separator-run cases against the real module),
  // - prose-draft.ts's year integer check's dropped typeof arm
  //   (Number.isInteger is type-strict and rejects every non-number),
  // - prose-map.ts's note-order comparator signs (same-field notes emit
  //   in item order, so a same-field sign cannot reorder them), its
  //   case-fold toUpperCase (citation matching folds both sides the
  //   same way), the `?? ""` fallback and the `length >= 1` term of the
  //   tag-anchor guard (an exact folded match guarantees a non-empty
  //   trimmed name, and the `tpdbRow !== undefined` conjunct rejects
  //   the fallback before it can surface), resolveTag's dead
  //   include/exclude early return (its only caller passes those keys),
  //   the one-match branch's `> 1` (the length-1 case is taken by the
  //   plain-selection branch above), the counterpart provider's
  //   "stashdb" literal (searchCatalog folds every non-tpdb provider
  //   onto the StashDB path), the type note's out-key array (the note
  //   is always emitted first and sorts first by sequence), and the
  //   sort-twin substitution's first operand and both `&&` flips (no
  //   browse tab co-offers a sort key and its twin: All offers
  //   recency+duration, tpdb movie recency, stashdb scene date, and
  //   SORT_TWIN pairs recency with date),
  // - browse-url.ts's date-range conditionals (`from`/`to` come from
  //   native date inputs, so the mutant literals are unreachable, equal
  //   bounds swap into the identical pair, and the whole-condition flip
  //   is pinned by the ordered-bounds property), the four
  //   `x !== undefined` ternaries that spread named keys
  //   (JSON.stringify drops the undefined key, so the wire string is
  //   identical), and the tag/include re-write whose condition reduces
  //   to `tag !== undefined` (the include branch already wrote the same
  //   value, and `param !== ""` holds for every real param),
  // - contracts.ts's tag-count name comparator `<` → `<=` (equal names
  //   merge into one map entry upstream, so the tie branch is
  //   unreachable),
  // - server/browse.ts's date-sort refusal guard (TPDB refuses the date
  //   sort before resolveDateBound runs), the date-pair and year-range
  //   guards' first operands (parseBrowseQuery pairs date with
  //   date_operation and refuses yearTo without year, both with 400s,
  //   so the unpaired states are unreachable), the ascending-range stop
  //   objects' `side: "upper"` literals and emptied stop objects (the
  //   stop consumer only branches on "lower", and the demand-driven
  //   merge fills its page before the stop binds on the pinned paths;
  //   the killable stop mutants on the same lines are pinned by the
  //   duration-order scan tests), the year/sort include-spread
  //   conditionals (`{ year: undefined }` and `{ sort: undefined }`
  //   serialize to the same wire as absent, and sort is always defined
  //   on these paths), the StashDB exclude guard's `> 0` (an empty
  //   exclude list serializes to no criterion: cleanTagIds normalizes
  //   [] to undefined), the merged-recency direction's `?? "desc"`
  //   fallback (the merge branches only on "asc"), and the
  //   plan-kind ternary (tpdb's movie and scene capability lists are
  //   identical, so the kind flip refuses nothing),
  // - server/related.ts's not_found, invalid_reference and
  //   performer-tags message copies, the counterpart error guard's
  //   `some(() => true)` flip (during the counterpart loop `errors`
  //   only holds entries for the other provider), the shortlist
  //   comparator's `<=` and inner-ternary mutants (dedupe makes equal
  //   reference keys unreachable, so the tie branches never evaluate),
  //   the jev shortlist gate's `> 1` (rankRelatedTitles returns null
  //   for ≤ 1 candidates before any caller reaches it), the
  //   credit-name comparator's `<` → `<=` (guarded by a name-differ
  //   check), and the tag-overview name comparator's `<` → `<=` (the
  //   counts map keys on normalized tag names, so distinct entries
  //   never share a name),
  // - server/judgment.ts's redundant error-guard re-route (`settings.error`
  //   implies `!configured`), the client-cache rebuild (a same-config
  //   rebuild constructs an identical client), the ready guard's `||` →
  //   `&&` flip and dropped typeof arm (answers arrive through
  //   JSON.parse, so NaN/Infinity and non-number values that
  //   Number.isFinite accepts cannot co-occur), the per-backend
  //   failure-gate `<=` boundary (the gate timestamp is always
  //   failure + 15000 ms, so the flip needs an exact-millisecond hit),
  //   and its emptied defensive catch (the fall-through still answers
  //   false via `!backend`),
  // - server/update.ts's backoff-guard `&&` → `||` flip and its
  //   `resetEpochS > 0` rewrites (NaN skips both ways, and a finite
  //   non-positive reset only computes a candidate the final
  //   `max(hint, 0)` clamp erases),
  //   and performer-merge.ts's linkKey strips and uniform case folds,
  //   credential-card.ts's pristine-state identity return, and
  //   prose-score.ts's unreachable "no metric for bar" throw, all disabled
  //   in source next to the lines (a "www." label never occurs mid-host
  //   in provider links, the whole-string case fold keeps every pair's
  //   equality, the reset branch spreads the same values, and zeroBarCounts
  //   and the rates map always supply every bar metric).
  // Two mutants sit outside the score: prose-repair.ts's stop-word table
  // build crashes at module load under its mutant (every suite dies on
  // import, so it can only ever report as a RuntimeError, which the
  // score excludes), and the gate treats Timeout as detected, which
  // covers the emptied-while and `i--` loop mutants whose distinguishing
  // inputs hang the run instead of failing it.
  // and, from the VELV-357 coverage (2026-12-11): provider-gate.ts's
  // validity-chain true-flips, parseRetryAfter boundary flips, the
  // asctime probe flip and the retryAfter 0-delay gate flips are now
  // disabled in source next to their lines (an unknown month composes
  // into the previous year and the hour/minute/second overflows roll the
  // date, so the neighbor conjunct rejects what the flipped one would
  // accept; 0 falls through to Math.min(0, MAX_SAFE_INTEGER), and a
  // 0-length cooldown at now refuses no dispatch), and the redundant
  // window-prune length guard and the waitMs === 0 dispatch shortcut are
  // deleted (an empty list stops on the undefined boundary either way,
  // and with a 0 budget the wait deadline is now, so the first check
  // charges or refuses in the same step take() would). VELV-398 killed
  // the rest: the dispatch wait's waited path (sleep-tick pacing, both
  // deadline exits at their exact boundaries, the armed-cooldown exits,
  // the exact refusal copies) is pinned by the unit harness in
  // tests/http.test.ts, and the provider-gate default sleep runs one
  // real-timer dispatch. Still accepted:
  // tpdb-flaresolverr.ts's response-line flips (an empty response string
  // fails JSON.parse and falls through to the same reconstruct), the
  // cookies fallback (a seeded non-object cookie entry can never match
  // cf_clearance, so find returns the same entry as with []), the cookie
  // predicate's true-flip (a non-object entry has no name property, so the
  // next conjunct rejects it anyway) and the last-resort guard (the
  // JSON.parse try/catch also swallows the null dereference).
  thresholds: { high: 85, low: 75, break: 90 },
};

export default config;
