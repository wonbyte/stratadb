// Checks that stratadb's semguard rules (.semguard/rules) still catch what
// they are for: runs them over .semguard/fixture, whose files hold a
// violating and an allowed example of each, and compares the findings
// with .semguard/fixture/expected.txt. Run with --update to rewrite it.
// Every rule must catch at least one example, so that a rule cannot pass
// by matching nothing. And the two rules that keep the list of
// promise-returning methods inherited across files must list the same
// names (each rule file is evaluated on its own, so they cannot share it).
// scripts/semguard.sh runs it, with SEMGUARD naming the binary.

import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const root = ".semguard/fixture";
const expectedPath = `${root}/expected.txt`;

let output;
try {
  output = execFileSync(
    process.env["SEMGUARD"] ?? "semguard",
    ["check", "--no-server", "--no-cache", "--root", root],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      // The fixture has no node_modules: the *-typed rules' type facts come
      // from the repository's scip-typescript.
      env: {
        ...process.env,
        SEMGUARD_SCIP_TYPESCRIPT: resolve("node_modules/.bin/scip-typescript"),
      },
    },
  );
} catch (error) {
  // Exit 1 is the violations this fixture exists to have.
  if (error.status !== 1) throw error;
  output = error.stdout;
}
const found = [
  ...new Set(
    output
      .split("\n")
      .map((line) => line.match(/^(\S+:\d+)\s+error\[([^\]]+)\]/))
      .filter((match) => match !== null)
      .map((match) => `${match[1]} ${match[2]}`),
  ),
].sort();
const text = `${found.join("\n")}\n`;

const caught = new Set(found.map((line) => line.split(" ")[1]));
const idle = readdirSync(".semguard/rules")
  .filter((name) => name.endsWith(".dl"))
  .map((name) => name.slice(0, -".dl".length))
  .filter((rule) => !caught.has(rule));
if (idle.length > 0) {
  console.error(
    `semguard fixture: no example in ${root} is caught by ${idle.join(", ")}; add one`,
  );
  process.exit(1);
}

const inheritedAsync = (rule) =>
  new Set(
    Array.from(
      readFileSync(`.semguard/rules/${rule}.dl`, "utf8").matchAll(
        /\binherited_async\(([a-z]\w*)\)\./g,
      ),
      (match) => match[1],
    ),
  );
const listed = inheritedAsync("no-await-in-transactionSync");
const typedListed = inheritedAsync("inherited-async-listed-typed");
if (
  listed.size === 0 ||
  listed.size !== typedListed.size ||
  [...listed].some((name) => !typedListed.has(name))
) {
  console.error(
    "semguard fixture: inherited_async differs between no-await-in-transactionSync.dl and inherited-async-listed-typed.dl",
  );
  process.exit(1);
}

if (process.argv.includes("--update")) {
  writeFileSync(expectedPath, text);
  console.log(`wrote ${expectedPath}`);
} else if (readFileSync(expectedPath, "utf8") !== text) {
  console.error(
    `semguard fixture: findings differ from ${expectedPath}\n\n${text}`,
  );
  process.exit(1);
} else {
  console.log(`semguard fixture: ${found.length} findings as expected`);
}
