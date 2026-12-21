// The warning ratchet: `scripts/semguard.sh check` runs this after the
// check itself. The packs' warnings (`typescript/`, `structure/`) fail
// nothing on their own. Here their number may only go down:
// .semguard/warnings.json keeps how many each rule reports in each file,
// and a count above it fails the check, wherever in the file the new
// warning is. One below it fails too, until the counts are rewritten, so
// that they keep no room for a new warning where an old one was fixed.
// What a `structure/` rule measures (a folder's files, a type's members) is
// kept as a size, which may not grow unseen either. An edit that only
// moves code changes neither.
//
// No other rule's finding is ever accepted: they deny, and an entry of one
// in semguard's own baseline (.semguard/baseline.json, which only keeps
// the accepted warnings out of `semguard check`'s output) fails the check.
//
//   node scripts/semguard-ratchet.mjs            compares (the check)
//   node scripts/semguard-ratchet.mjs --update   rewrites both files
//     (`scripts/semguard.sh baseline`); refused while a rule that denies is
//     violated, which `semguard baseline` alone would accept
//
// CONTRIBUTING.md, "Security rules". SEMGUARD names the binary
// (scripts/semguard.sh passes the pinned one).

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const COUNTS = resolve(root, ".semguard/warnings.json");
const BASELINE = resolve(root, ".semguard/baseline.json");
const WARNING_PACKS = /^(typescript|structure)\//;
const bin = process.env.SEMGUARD;
if (bin === undefined || bin === "") {
  console.error("semguard ratchet: set SEMGUARD to the semguard binary");
  process.exit(2);
}

/** What `semguard check` finds, whether or not it exits 0. */
function findings() {
  let output;
  try {
    output = execFileSync(bin, ["check", "--no-server", "--format", "json"], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    });
  } catch (error) {
    // A rule that denies exits 1 with its JSON on stdout.
    output = typeof error.stdout === "string" ? error.stdout : "";
    if (output === "") {
      throw error;
    }
  }
  return JSON.parse(output).violations;
}

/** `{ "<rule>": { "<file, or what is measured>": <count, or size> } }`, sorted. */
function countsOf(violations) {
  const counts = {};
  for (const { rule, file, bindings } of violations) {
    const size = rule.startsWith("structure/")
      ? Object.entries(bindings).find(
          ([name, value]) => name !== "Line" && typeof value === "number",
        )?.[1]
      : undefined;
    const of = (counts[rule] ??= {});
    if (size === undefined) {
      of[file] = (of[file] ?? 0) + 1;
    } else {
      // Reported at any one file of a folder: named by what it measures.
      const measured = Object.entries(bindings)
        .filter(([name, value]) => name !== "File" && typeof value === "string")
        .map(([, value]) => value)
        .join(" ");
      of[measured] = Math.max(of[measured] ?? 0, size);
    }
  }
  const sorted = (object) =>
    Object.fromEntries(
      Object.entries(object).sort(([a], [b]) => (a < b ? -1 : 1)),
    );
  return sorted(
    Object.fromEntries(
      Object.entries(counts).map(([rule, of]) => [rule, sorted(of)]),
    ),
  );
}

/** The rules semguard's own baseline accepts though they are not a pack's. */
function deniedInBaseline() {
  const { violations } = JSON.parse(readFileSync(BASELINE, "utf8"));
  return [...new Set(violations.map((entry) => entry.rule))].filter(
    (rule) => !WARNING_PACKS.test(rule),
  );
}

function update() {
  const violations = findings();
  const denied = violations.filter(
    (violation) =>
      violation.severity !== "warning" || !WARNING_PACKS.test(violation.rule),
  );
  if (denied.length > 0) {
    console.error(
      `semguard baseline: refused, ${denied.length} finding(s) of rules that deny; only the packs' warnings can be accepted:`,
    );
    for (const { file, line, rule } of denied) {
      console.error(`  ${file}:${line}  ${rule}`);
    }
    process.exit(1);
  }
  execFileSync(bin, ["baseline"], { cwd: root, stdio: "inherit" });
  writeFileSync(
    COUNTS,
    `${JSON.stringify(countsOf(violations), undefined, 2)}\n`,
  );
}

function compare() {
  const violations = findings();
  const now = countsOf(
    violations.filter((violation) => violation.severity === "warning"),
  );
  const accepted = JSON.parse(readFileSync(COUNTS, "utf8"));
  const risen = [];
  const fallen = [];
  for (const rule of new Set([...Object.keys(now), ...Object.keys(accepted)])) {
    const [here, there] = [now[rule] ?? {}, accepted[rule] ?? {}];
    for (const of of new Set([...Object.keys(here), ...Object.keys(there)])) {
      const [count, before] = [here[of] ?? 0, there[of] ?? 0];
      if (count !== before) {
        const lines = violations
          .filter((found) => found.rule === rule && found.file === of)
          .map((found) => found.line);
        (count > before ? risen : fallen).push(
          `  ${of}  ${rule}: ${count}, accepted ${before}${lines.length > 0 ? ` (lines ${lines.join(", ")})` : ""}`,
        );
      }
    }
  }
  const denied = [
    ...new Set([
      ...deniedInBaseline(),
      ...violations
        .filter(
          (violation) =>
            violation.severity !== "warning" &&
            violation.status === "baselined",
        )
        .map((violation) => violation.rule),
    ]),
  ];
  if (denied.length > 0) {
    console.error(
      `\nsemguard ratchet: .semguard/baseline.json accepts findings of rules that deny, which it never may: ${denied.join(", ")}. Fix them, then run \`scripts/semguard.sh baseline\`.`,
    );
  }
  if (risen.length > 0) {
    console.error(
      `\nsemguard ratchet: more warnings than accepted:\n${risen.join("\n")}\nFix the new ones. A justified exception is a \`// semguard: -<rule> -- <reason>\` comment. A size that has to grow (a folder's files, a type's members) is accepted with \`scripts/semguard.sh baseline\`, for the review to see.`,
    );
  }
  if (fallen.length > 0) {
    console.error(
      `\nsemguard ratchet: fewer warnings than accepted: run \`scripts/semguard.sh baseline\` and commit .semguard/:\n${fallen.join("\n")}`,
    );
  }
  if (denied.length + risen.length + fallen.length > 0) {
    process.exit(1);
  }
  console.log(
    `semguard ratchet: no warnings beyond the ${violations.length} accepted.`,
  );
}

if (process.argv.includes("--update")) {
  update();
} else {
  compare();
}
