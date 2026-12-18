#!/usr/bin/env node
// The rollback check: proves expand-then-contract mechanically, across
// two releases of the code, in both directions.
//
//   node scripts/rollback-check.mjs [--base <git rev>] [--slice fast|full|none]
//   node scripts/rollback-check.mjs --bases <n | rev,rev,...> [--slice ...]
//   node scripts/rollback-check.mjs --self-test
//
// It unpacks the base release (the pull request's base, or the commit
// before HEAD on main) from git into a temporary directory, then runs
// five phases, each a vitest run inside workerd (vitest.rollback.config.ts,
// test/rollback/):
//
//   1. this release writes the workload into a fresh cluster (every kind
//      of Durable Object, KV, R2, the Cache API's entries) and hands over
//      its storage, the calls it made into its objects and their methods;
//   2. the base release starts on that storage, as after a rollback: it
//      must open every object (its migrations run on the newer schema),
//      read back everything, run every alarm, serve writes on every path,
//      answer this release's recorded calls into its objects, and pass a
//      slice of its own tests on that storage;
//   3. and 4. the same the other way round: the base release writes, and
//      this release starts on its storage, as after a deploy; here a
//      method the base release calls that this one lacks, or an answer
//      missing a field it read, fails the check;
//   5. this release's Worker runs the workload against objects whose
//      methods the base release lacks refuse calls (the mixed phase): a
//      report of which callers tolerate an older object, not a verdict.
//
// A step needs features (test/rollback/workload.ts FEATURES); which a
// release has is read from its tree (FEATURE_MARKERS), and a step whose
// feature the release lacks is skipped and listed. This release has them
// all: a phase of this release that skips anything fails the check.
//
// The phases' files come from this release and are copied into the base
// release's tree, so both releases run the same workload on their own
// code. `--slice fast` (the default, on pull requests) runs a few of each
// release's own test files in the read phases, `--slice full` more.
// `--bases` checks against several base releases in turn: a number takes
// that many commits of main's first-parent history back from the merge
// base (the scheduled run), or a list of revisions. `--self-test` plays a
// contract violation instead (a renamed column, test/rollback/fixtures.ts)
// in this release's tree alone, and passes only if the read phase fails.
// Nothing is deployed and nothing leaves the machine; the base release's
// dependencies are this release's when package-lock.json is the same, else
// installed with `npm ci --ignore-scripts`. CONTRIBUTING.md, "Rollback
// check".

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

const FAST = [
  "test/routes/transactions.test.ts",
  "test/routes/ledger.test.ts",
  "test/kv/coordination.test.ts",
  "test/budget/gate.test.ts",
  "test/routes/kill-switch.test.ts",
  "test/routes/changesets.test.ts",
  "test/routes/search.test.ts",
  "test/backup/search.test.ts",
  "test/backup/backup.test.ts",
];
const SLICES = {
  none: [],
  // Through the Worker, on the cluster's own shards, Directory,
  // coordinators and Budgets: the paths the transplanted storage serves.
  fast: FAST,
  full: [
    ...FAST,
    "test/routes/read-path.test.ts",
    "test/routes/undo.test.ts",
    "test/coordinator/changesets.test.ts",
    "test/budget/budget.test.ts",
    "test/e2e/client.test.ts",
  ],
};

/**
 * Describe blocks of the slice that reset the whole cluster
 * (resetCluster), so they would run on a fresh cluster, not on the
 * transplanted storage, and end it for the tests after them: excluded by
 * name.
 */
const SLICE_EXCLUDED = [
  "leases and queues through a promotion",
  "a whole cluster",
];

/**
 * How the check tells which features a release has: a file of its tree,
 * or a word in one of its source files. test/rollback/workload.ts
 * FEATURES lists the same names.
 */
const FEATURE_MARKERS = {
  clients: { file: "src/routes/admin.ts", text: "/clients" },
  budgets: { file: "src/worker/delegation.ts" },
  approvals: { file: "src/worker/clients.ts", text: "transferOverMinor" },
  exactSuspension: { file: "src/worker/clients.ts", text: "exactSuspension" },
  killSwitch: { file: "src/budget/gate.ts" },
  leases: { file: "src/kv/leases.ts" },
  queues: { file: "src/kv/queues.ts" },
  changesets: { file: "src/coordinator/changesets.ts" },
  schemas: { file: "src/worker/schemas.ts" },
  search: { file: "src/routes/search.ts" },
  whoami: { file: "src/routes/whoami.ts" },
  placements: { file: "src/directory/placements.ts" },
  shardSuspensions: { file: "src/shard/suspensions.ts" },
  branches: { file: "src/kv/branches.ts" },
};

/** The features `tree` has. */
function featuresOf(tree) {
  return Object.entries(FEATURE_MARKERS)
    .filter(([, marker]) => {
      const path = join(tree, marker.file);
      return (
        existsSync(path) &&
        (marker.text === undefined ||
          readFileSync(path, "utf8").includes(marker.text))
      );
    })
    .map(([feature]) => feature);
}

/** The files that make the check, copied into the base release's tree. */
const HARNESS = ["test/rollback", "vitest.rollback.config.ts"];

function option(name) {
  const at = process.argv.indexOf(name);
  return at < 0 ? undefined : process.argv[at + 1];
}

function git(...args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}

/** Main's merge base with HEAD, else the commit before HEAD. */
function mergeBase() {
  const head = git("rev-parse", "HEAD");
  let base = head;
  try {
    base = git("merge-base", "HEAD", "origin/main");
  } catch {
    // No origin/main here: the commit before.
  }
  return base === head ? git("rev-parse", "HEAD~1") : base;
}

/**
 * The base releases: --bases (a count back along main's first parents
 * from the merge base, or a list), else --base or ROLLBACK_BASE, else
 * the merge base.
 */
function baseRevisions() {
  const many = option("--bases");
  if (many !== undefined) {
    if (/^[0-9]+$/.test(many)) {
      return git(
        "rev-list",
        "--first-parent",
        `--max-count=${many}`,
        mergeBase(),
      ).split("\n");
    }
    return many
      .split(",")
      .map((rev) => git("rev-parse", "--verify", `${rev}^{commit}`));
  }
  const asked = option("--base") ?? process.env["ROLLBACK_BASE"];
  // A push that created the branch names no commit before it (all zeros).
  if (asked !== undefined && asked !== "" && !/^0+$/.test(asked)) {
    return [git("rev-parse", "--verify", `${asked}^{commit}`)];
  }
  return [mergeBase()];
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

/**
 * Runs one phase in `tree`; returns whether it passed, its time, and what
 * its global setup reported (skips, the replay, the mixed run).
 */
function phase(label, tree, settings, work) {
  console.log(`\nrollback check: ${label}`);
  const started = Date.now();
  const reportFile = join(work, `report-${Date.now()}.json`);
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
        DO_NOT_TRACK: "1",
        ROLLBACK_REPORT: reportFile,
        ROLLBACK_EXCLUDE: SLICE_EXCLUDED.join("|"),
        ...settings,
      },
    },
  );
  const seconds = Math.round((Date.now() - started) / 1000);
  const report = existsSync(reportFile)
    ? JSON.parse(readFileSync(reportFile, "utf8"))
    : { skipped: [], rpc: [], mixed: [] };
  return { label, passed: run.status === 0, seconds, report };
}

/** Only the slice files a tree has (a test may be newer than the base). */
function sliceOf(tree, files) {
  return files.filter((file) => existsSync(join(tree, file))).join(",");
}

/** The five phases against one base release; answers their results. */
function againstBase(revision, slice, work) {
  const base = join(work, `base-${revision.slice(0, 12)}`);
  execFileSync("mkdir", ["-p", base]);
  prepare(revision, base);
  console.log(`rollback check: base release ${revision}`);
  const mine = featuresOf(root);
  const missing = Object.keys(FEATURE_MARKERS).filter(
    (feature) => !mine.includes(feature),
  );
  if (missing.length > 0) {
    throw new Error(
      `this release lacks the marker of ${missing.join(", ")}: update FEATURE_MARKERS`,
    );
  }
  const theirs = featuresOf(base).join(",");
  const ours = mine.join(",");
  const newer = join(work, `newer-${revision}.json`);
  const older = join(work, `older-${revision}.json`);
  const steps = [
    [
      "this release writes",
      root,
      {
        ROLLBACK_PHASE: "write",
        ROLLBACK_DUMP: newer,
        ROLLBACK_FEATURES: ours,
      },
      true,
    ],
    [
      "the base release starts on it (a rollback)",
      base,
      {
        ROLLBACK_PHASE: "read",
        ROLLBACK_DUMP: newer,
        ROLLBACK_FEATURES: theirs,
        ROLLBACK_DIRECTION: "rollback",
        ROLLBACK_SLICE: sliceOf(base, slice),
      },
      false,
    ],
    [
      "the base release writes",
      base,
      {
        ROLLBACK_PHASE: "write",
        ROLLBACK_DUMP: older,
        ROLLBACK_FEATURES: theirs,
      },
      false,
    ],
    [
      "this release starts on it (a deploy)",
      root,
      {
        ROLLBACK_PHASE: "read",
        ROLLBACK_DUMP: older,
        ROLLBACK_FEATURES: ours,
        ROLLBACK_DIRECTION: "deploy",
        ROLLBACK_SLICE: sliceOf(root, slice),
      },
      true,
    ],
    [
      "this release's Worker before the base release's objects (mixed)",
      root,
      {
        ROLLBACK_PHASE: "mixed",
        ROLLBACK_DUMP: older,
        ROLLBACK_FEATURES: ours,
      },
      true,
    ],
  ];
  const results = [];
  for (const [label, tree, settings, ours] of steps) {
    const result = phase(label, tree, settings, work);
    // This release has every feature: a skip in its phase is unexpected.
    if (ours && result.report.skipped.length > 0) {
      result.passed = false;
      result.note = `skipped unexpectedly: ${result.report.skipped.join("; ")}`;
    } else if (!ours && result.report.skipped.length > 0) {
      result.note = `skipped (the base release lacks the feature): ${result.report.skipped.length}`;
    }
    results.push(result);
    if (!result.passed) {
      break;
    }
  }
  return results;
}

/** Prints what the replays and the mixed run found. */
function printFindings(results) {
  for (const result of results) {
    for (const found of result.report.rpc) {
      console.log(
        `  ${result.label}: replayed ${found.calls} calls on ${found.cacheEntries} carried cache entries; lacks ${found.lacking.length ? found.lacking.join(", ") : "nothing"}; ` +
          `threw on ${found.threw.length}; answers missing fields: ${found.drifted.length ? found.drifted.join("; ") : "none"}`,
      );
    }
    for (const mixed of result.report.mixed) {
      const lacking = Object.values(mixed.lacking).flat().length;
      console.log(
        `  ${result.label}: the base release's objects lack ${lacking} of this release's methods; ${mixed.refused.length} of them called by the workload` +
          (mixed.refused.length === 0 ? "" : ":"),
      );
      for (const refused of mixed.refused) {
        const failed = refused.steps.filter((step) =>
          mixed.failures.some((failure) => failure.step === step),
        );
        console.log(
          `    ${refused.method}: called by ${refused.steps.join(", ")}; ` +
            (failed.length === 0
              ? "every caller tolerates its absence"
              : `not tolerated by ${failed.join(", ")}`),
        );
      }
      const unexplained = mixed.failures.filter(
        (failure) =>
          !mixed.refused.some((refused) =>
            refused.steps.includes(failure.step),
          ),
      );
      for (const failure of unexplained) {
        console.log(`    also failed: ${failure.step}: ${failure.message}`);
      }
    }
  }
}

function main() {
  const work = mkdtempSync(join(tmpdir(), "stratadb-rollback-"));
  const runs = [];
  try {
    if (process.argv.includes("--self-test")) {
      const dump = join(work, "self.json");
      const written = phase(
        "this release writes",
        root,
        {
          ROLLBACK_PHASE: "write",
          ROLLBACK_DUMP: dump,
          ROLLBACK_FEATURES: featuresOf(root).join(","),
        },
        work,
      );
      const broken = phase(
        "this release reads a renamed column",
        root,
        {
          ROLLBACK_PHASE: "read",
          ROLLBACK_DUMP: dump,
          ROLLBACK_DIRECTION: "deploy",
          ROLLBACK_FEATURES: featuresOf(root).join(","),
          ROLLBACK_MUTATION: "rename-column",
        },
        work,
      );
      runs.push({
        revision: "self-test",
        results: [
          written,
          { ...broken, passed: !broken.passed, expectFailure: true },
        ],
      });
    } else {
      const slice = SLICES[option("--slice") ?? "fast"];
      if (slice === undefined) {
        throw new Error("--slice is fast, full or none");
      }
      for (const revision of baseRevisions()) {
        runs.push({ revision, results: againstBase(revision, slice, work) });
      }
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  let passed = true;
  for (const { revision, results } of runs) {
    console.log(`\nrollback check against ${revision}:`);
    for (const result of results) {
      const verdict = result.passed
        ? result.expectFailure
          ? "failed, as it must"
          : "passed"
        : result.expectFailure
          ? "PASSED, but a contract violation must fail it"
          : "FAILED";
      console.log(
        `  ${result.label}: ${verdict} (${result.seconds} s)${result.note ? `; ${result.note}` : ""}`,
      );
      passed &&= result.passed;
    }
    printFindings(results);
    passed &&= results.length === 5 || revision === "self-test";
  }
  if (!passed) {
    process.exit(1);
  }
}

main();
