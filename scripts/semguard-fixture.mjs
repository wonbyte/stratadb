// Checks that stratadb's semguard rules (.semguard/rules) still catch what
// they are for: runs them over .semguard/fixture, whose files hold a
// violating and an allowed example of each, and compares the findings
// with .semguard/fixture/expected.txt. Run with --update to rewrite it.
// scripts/semguard.sh runs it, with SEMGUARD naming the binary.

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const root = ".semguard/fixture";
const expectedPath = `${root}/expected.txt`;

let output;
try {
  output = execFileSync(
    process.env["SEMGUARD"] ?? "semguard",
    ["check", "--no-server", "--no-cache", "--root", root],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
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
