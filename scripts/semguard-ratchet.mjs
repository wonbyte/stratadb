// The warning ratchet: `scripts/semguard.sh check` runs this after the
// check itself. The packs' warnings fail nothing on their own, so a new one
// went unseen unless someone diffed the count by hand. Here a warning that
// .semguard/baseline.json does not accept fails the check, and so does an
// accepted one that is gone: the baseline is then rewritten
// (`scripts/semguard.sh baseline`), so it never keeps room for a new
// finding where an old one was fixed. The count can only go down.
// CONTRIBUTING.md, "Security rules".
//
// SEMGUARD names the binary (scripts/semguard.sh passes the pinned one).

import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const bin = process.env.SEMGUARD;
if (bin === undefined || bin === "") {
  console.error("semguard ratchet: set SEMGUARD to the semguard binary");
  process.exit(2);
}

let output;
try {
  output = execFileSync(bin, ["check", "--no-server", "--format", "json"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
} catch (error) {
  // A denying rule exits 1 with its JSON on stdout: the check before this
  // one has already reported it, so only the ratchet's part is read here.
  output = typeof error.stdout === "string" ? error.stdout : "";
  if (output === "") {
    throw error;
  }
}
const report = JSON.parse(output);

const fresh = report.violations.filter(
  (violation) => violation.status === "new" && violation.severity === "warning",
);

/**
 * Whether a new finding is a baselined one whose numbers alone changed:
 * `structure/wide-modules` binds a folder's file count, so one more file
 * in a folder already over the limit is the same finding, not a new one.
 */
function sameButCounted(violation, entry) {
  if (violation.rule !== entry.rule) {
    return false;
  }
  let differs = false;
  for (const [name, value] of Object.entries(entry.bindings)) {
    const now = violation.bindings[name];
    if (typeof value === "number" && typeof now === "number") {
      differs ||= value !== now;
    } else if (value !== now) {
      return false;
    }
  }
  return differs;
}

const gone = [...(report.gone ?? [])];
const added = [];
for (const violation of fresh) {
  const at = gone.findIndex((entry) => sameButCounted(violation, entry));
  if (at < 0) {
    added.push(violation);
  } else {
    gone.splice(at, 1);
  }
}

if (added.length > 0) {
  console.error(
    `\nsemguard ratchet: ${added.length} new warning(s) the baseline does not accept:`,
  );
  for (const violation of added) {
    console.error(`  ${violation.file}:${violation.line}  ${violation.rule}`);
  }
  console.error(
    "Fix them. A justified exception is a `// semguard: -<rule> -- <reason>` comment.",
  );
}
if (gone.length > 0) {
  console.error(
    `\nsemguard ratchet: ${gone.length} baselined warning(s) are gone; run \`scripts/semguard.sh baseline\` and commit .semguard/baseline.json:`,
  );
  for (const entry of gone) {
    console.error(`  ${entry.rule}`);
  }
}
if (added.length > 0 || gone.length > 0) {
  process.exit(1);
}
console.log(
  `semguard ratchet: no new warnings; ${report.counts.baselined} accepted by the baseline.`,
);
