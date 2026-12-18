#!/usr/bin/env node
// The rollback check: proves expand-then-contract mechanically, across
// two releases of the code, in both directions.
//
//   node scripts/rollback-check.mjs [--base <git rev>] [--slice fast|full|none]
//   node scripts/rollback-check.mjs --self-test
//
// It unpacks the base release (the pull request's base, or the commit
// before HEAD on main) from git into a temporary directory, then runs
// four phases, each a vitest run inside workerd (vitest.rollback.config.ts,
// test/rollback/):
//
//   1. this release writes the workload into a fresh cluster (every kind
//      of Durable Object, KV, R2) and hands over its whole storage;
//   2. the base release starts on that storage, as after a rollback: it
//      must open every object (its migrations run on the newer schema),
//      read back everything, run every alarm, serve writes on every path,
//      and pass a slice of its own tests on that storage;
//   3. and 4. the same the other way round: the base release writes, and
//      this release starts on its storage, as after a deploy.
//
// The phases' files come from this release and are copied into the base
// release's tree, so both releases run the same workload on their own
// code. `--slice fast` (the default, on pull requests) runs a few of each
// release's own test files in the read phases, `--slice full` (on main)
// more. `--self-test` plays a contract violation instead (a renamed
// column, test/rollback/fixtures.ts) in this release's tree alone, and
// passes only if the read phase fails. Nothing is deployed and nothing
// leaves the machine; the base release's dependencies are this release's
// when package-lock.json is the same, else installed with `npm ci
// --ignore-scripts`. CONTRIBUTING.md, "Rollback check".

import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");

const SLICES = {
  none: [],
  // Through the Worker, on the cluster's own shards, Directory and
  // coordinators: the paths the transplanted storage serves.
  fast: [
    "test/routes/transactions.test.ts",
    "test/routes/ledger.test.ts",
    "test/kv/coordination.test.ts",
  ],
  full: [
    "test/routes/transactions.test.ts",
    "test/routes/ledger.test.ts",
    "test/kv/coordination.test.ts",
    "test/routes/read-path.test.ts",
    "test/routes/undo.test.ts",
    "test/routes/kill-switch.test.ts",
    "test/routes/changesets.test.ts",
    "test/budget/budget.test.ts",
    "test/e2e/client.test.ts",
  ],
};

/** The files that make the check, copied into the base release's tree. */
const HARNESS = ["test/rollback", "vitest.rollback.config.ts"];

function option(name) {
  const at = process.argv.indexOf(name);
  return at < 0 ? undefined : process.argv[at + 1];
}

function git(...args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}

/** The base release: --base, ROLLBACK_BASE, else main's merge base. */
function baseRevision() {
  const asked = option("--base") ?? process.env["ROLLBACK_BASE"];
  // A push that created the branch names no commit before it (all zeros).
  if (asked !== undefined && asked !== "" && !/^0+$/.test(asked)) {
    return git("rev-parse", "--verify", `${asked}^{commit}`);
  }
  const head = git("rev-parse", "HEAD");
  let base = head;
  try {
    base = git("merge-base", "HEAD", "origin/main");
  } catch {
    // No origin/main here: the commit before.
  }
  return base === head ? git("rev-parse", "HEAD~1") : base;
}

/** Unpacks `revision` into `dir`, with dependencies and the harness. */
function prepare(revision, dir) {
  execFileSync("sh", ["-c", `git archive "${revision}" | tar -x -C "${dir}"`], {
    cwd: root,
    stdio: "inherit",
  });
  const sameLock =
    readFileSync(join(root, "package-lock.json"), "utf8") ===
    readFileSync(join(dir, "package-lock.json"), "utf8");
  if (sameLock) {
    symlinkSync(join(root, "node_modules"), join(dir, "node_modules"), "dir");
  } else {
    console.log(
      "rollback check: the base release's dependencies differ; npm ci",
    );
    execFileSync("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], {
      cwd: dir,
      stdio: "inherit",
    });
  }
  for (const path of HARNESS) {
    rmSync(join(dir, path), { recursive: true, force: true });
    cpSync(join(root, path), join(dir, path), { recursive: true });
  }
}

/** Runs one phase in `tree`; returns whether it passed, and its time. */
function phase(label, tree, settings) {
  console.log(`\nrollback check: ${label}`);
  const started = Date.now();
  const run = spawnSync(
    process.execPath,
    [
      join(tree, "node_modules", "vitest", "vitest.mjs"),
      "run",
      "--config",
      "vitest.rollback.config.ts",
    ],
    {
      cwd: tree,
      stdio: "inherit",
      env: {
        ...process.env,
        CF_SEND_TELEMETRY: "false",
        WRANGLER_SEND_METRICS: "false",
        ...settings,
      },
    },
  );
  const seconds = Math.round((Date.now() - started) / 1000);
  return { label, passed: run.status === 0, seconds };
}

/** Only the slice files a tree has (a test may be newer than the base). */
function sliceOf(tree, files) {
  return files.filter((file) => existsSync(join(tree, file))).join(",");
}

function main() {
  const work = mkdtempSync(join(tmpdir(), "stratadb-rollback-"));
  const results = [];
  try {
    if (process.argv.includes("--self-test")) {
      const dump = join(work, "self.json");
      results.push(
        phase("this release writes", root, {
          ROLLBACK_PHASE: "write",
          ROLLBACK_DUMP: dump,
        }),
      );
      const broken = phase("this release reads a renamed column", root, {
        ROLLBACK_PHASE: "read",
        ROLLBACK_DUMP: dump,
        ROLLBACK_MUTATION: "rename-column",
      });
      results.push({ ...broken, passed: !broken.passed, expectFailure: true });
    } else {
      const slice = SLICES[option("--slice") ?? "fast"];
      if (slice === undefined) {
        throw new Error("--slice is fast, full or none");
      }
      const revision = baseRevision();
      const base = join(work, "base");
      execFileSync("mkdir", ["-p", base]);
      prepare(revision, base);
      console.log(`rollback check: base release ${revision}`);
      const newer = join(work, "newer.json");
      const older = join(work, "older.json");
      const steps = [
        [
          "this release writes",
          root,
          { ROLLBACK_PHASE: "write", ROLLBACK_DUMP: newer },
        ],
        [
          "the base release starts on it (a rollback)",
          base,
          {
            ROLLBACK_PHASE: "read",
            ROLLBACK_DUMP: newer,
            ROLLBACK_LENIENT: "1",
            ROLLBACK_SLICE: sliceOf(base, slice),
          },
        ],
        [
          "the base release writes",
          base,
          {
            ROLLBACK_PHASE: "write",
            ROLLBACK_DUMP: older,
            ROLLBACK_LENIENT: "1",
          },
        ],
        [
          "this release starts on it (a deploy)",
          root,
          {
            ROLLBACK_PHASE: "read",
            ROLLBACK_DUMP: older,
            ROLLBACK_LENIENT: "1",
            ROLLBACK_SLICE: sliceOf(root, slice),
          },
        ],
      ];
      for (const [label, tree, settings] of steps) {
        const result = phase(label, tree, settings);
        results.push(result);
        if (!result.passed) {
          break;
        }
      }
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  console.log("\nrollback check:");
  for (const result of results) {
    const verdict = result.passed
      ? result.expectFailure
        ? "failed, as it must"
        : "passed"
      : result.expectFailure
        ? "PASSED, but a contract violation must fail it"
        : "FAILED";
    console.log(`  ${result.label}: ${verdict} (${result.seconds} s)`);
  }
  if (!results.every((result) => result.passed)) {
    process.exit(1);
  }
}

main();
