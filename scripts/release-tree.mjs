// Unpacks another release of stratadb from git history into a directory,
// with dependencies, for the checks that run two releases side by side:
// the rollback check (scripts/rollback-check.mjs) and the client's
// compatibility check (scripts/compat-check.mjs). Nothing is deployed and
// nothing leaves the machine but `npm ci --ignore-scripts` when the
// release's lock file differs.

import { execFileSync } from "node:child_process";
import { cpSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";

/**
 * A lock file's dependencies, without the root package's own version: a
 * bump of package.json's version (src/core/version.ts) changes nothing
 * that is installed.
 */
function dependenciesOf(lockText) {
  const lock = JSON.parse(lockText);
  delete lock.version;
  if (lock.packages?.[""] !== undefined) {
    delete lock.packages[""].version;
  }
  return JSON.stringify(lock);
}

/** Whether two trees install the same dependencies. */
export function sameDependencies(root, dir) {
  return (
    dependenciesOf(readFileSync(join(root, "package-lock.json"), "utf8")) ===
    dependenciesOf(readFileSync(join(dir, "package-lock.json"), "utf8"))
  );
}

/**
 * Unpacks `revision` of the repository at `root` into `dir` (which must
 * exist), links or installs its dependencies, and copies `harness` (paths
 * of `root`'s tree) over its own.
 */
export function unpackRelease(root, revision, dir, harness) {
  execFileSync("sh", ["-c", `git archive "${revision}" | tar -x -C "${dir}"`], {
    cwd: root,
    stdio: "inherit",
  });
  if (sameDependencies(root, dir)) {
    symlinkSync(join(root, "node_modules"), join(dir, "node_modules"), "dir");
  } else {
    console.log("the other release's dependencies differ; npm ci");
    execFileSync("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], {
      cwd: dir,
      stdio: "inherit",
    });
  }
  for (const path of harness) {
    rmSync(join(dir, path), { recursive: true, force: true });
    cpSync(join(root, path), join(dir, path), { recursive: true });
  }
}
