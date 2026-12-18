#!/usr/bin/env node
// The client's compatibility check: this release's client (client/src)
// against an older server, inside workerd.
//
//   node scripts/compat-check.mjs                    the oldest supported server
//   node scripts/compat-check.mjs --servers <rev,rev,...>
//   node scripts/compat-check.mjs --servers all      the oldest, and every
//                                                    commit of main since,
//                                                    one in five (nightly)
//
// For each server release it unpacks that revision from git history
// (scripts/release-tree.mjs, as the rollback check does), puts this
// release's client in it in place of its own, and runs, with that
// release's Worker, its bindings and its vitest configuration:
//
//   - test/compat/ from this release: what the client must do against
//     any supported server (key-value, transactions, the ledger, whoami,
//     and `server()` with feature detection);
//   - that release's own test/e2e/client.test.ts: the client's end-to-end
//     tests as they were then, which this client must still pass (no
//     change that breaks an application written for it).
//
// The oldest supported server is OLDEST_SERVER, which client/README.md
// "Server compatibility" names (test/repo/server-version.test.ts checks
// both). Raise it only with a client release that says so. Nothing is
// deployed and nothing leaves the machine.

import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { unpackRelease } from "./release-tree.mjs";

const root = resolve(import.meta.dirname, "..");

/** The oldest server this client supports: main at #67, client 0.5.0. */
const OLDEST_SERVER = "8e561293e03874d18e849e616bf65303f731abcc";

/** This release's files put into the server's tree. */
const HARNESS = ["client/src", "test/compat", "vitest.compat.config.ts"];

function git(...args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}

/** The servers to check against: --servers, else the oldest. */
function servers() {
  const at = process.argv.indexOf("--servers");
  const asked = at < 0 ? undefined : process.argv[at + 1];
  if (asked === undefined) {
    return [OLDEST_SERVER];
  }
  if (asked === "all") {
    // The oldest, then every fifth commit of main's first-parent history
    // since (the newest included), so a nightly run stays bounded.
    const since = git(
      "rev-list",
      "--first-parent",
      "--reverse",
      `${OLDEST_SERVER}..HEAD`,
    )
      .split("\n")
      .filter((rev) => rev !== "");
    const picked = since.filter(
      (_, index) => index % 5 === 4 || index === since.length - 1,
    );
    return [OLDEST_SERVER, ...picked];
  }
  return asked
    .split(",")
    .map((rev) => git("rev-parse", "--verify", `${rev}^{commit}`));
}

function main() {
  const work = mkdtempSync(join(tmpdir(), "stratadb-compat-"));
  const results = [];
  try {
    for (const revision of servers()) {
      const tree = join(work, revision.slice(0, 12));
      execFileSync("mkdir", ["-p", tree]);
      unpackRelease(root, revision, tree, HARNESS);
      console.log(`\ncompat check: this client against server ${revision}`);
      const started = Date.now();
      const run = spawnSync(
        process.execPath,
        [
          join(tree, "node_modules", "vitest", "vitest.mjs"),
          "run",
          "--config",
          "vitest.compat.config.ts",
        ],
        {
          cwd: tree,
          stdio: "inherit",
          env: {
            ...process.env,
            CF_SEND_TELEMETRY: "false",
            WRANGLER_SEND_METRICS: "false",
            DO_NOT_TRACK: "1",
          },
        },
      );
      results.push({
        revision,
        passed: run.status === 0,
        seconds: Math.round((Date.now() - started) / 1000),
      });
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  console.log("\ncompat check:");
  for (const result of results) {
    console.log(
      `  server ${result.revision}: ${result.passed ? "passed" : "FAILED"} (${result.seconds} s)`,
    );
  }
  if (results.some((result) => !result.passed)) {
    process.exit(1);
  }
}

main();
