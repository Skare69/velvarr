// Spec files must ship with the merge: .gitignore's /docs/* rule excludes
// new files under docs/specs, so a spec only lands in the merge when it is
// force-added (VELV-445 send-back 1: the card spec was written but left
// untracked, and the worktree deletion would have lost the decision record).
// This guard fails while any spec file exists on disk that git does not
// track, so the next spec cannot silently repeat that.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

test("every spec file under docs/specs is tracked by git", () => {
  const specsDir = join(repoRoot, "docs", "specs");
  if (!existsSync(specsDir)) return;
  const tracked = new Set(
    execFileSync("git", ["ls-files", "docs/specs"], {
      cwd: repoRoot,
      encoding: "utf8",
    })
      .split("\n")
      .filter((line) => line !== ""),
  );
  const onDisk = readdirSync(specsDir)
    .filter((name) => name.endsWith(".md"))
    .sort();
  const untracked = onDisk.filter(
    (name) => !tracked.has(`docs/specs/${name}`),
  );
  assert.deepEqual(
    untracked,
    [],
    `spec files exist on disk but git does not track them; force-add with ` +
      `git add -f docs/specs/<file>: ${untracked.join(", ")}`,
  );
});
