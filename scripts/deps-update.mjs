#!/usr/bin/env node
// Weekly dependency updates for a repository on ore: what Dependabot's
// version updates did on GitHub. Run as a CI step with a schedule of its
// own (docs/how-it-works.md, "Scheduled CI runs"):
//
//   {
//     "name": "deps",
//     "run": "node scripts/deps-update.mjs wonbyte/ore",
//     "on": { "schedule": ["29 6 * * 1"] },
//     "secrets": ["DEPS_TOKEN"],
//     "fresh": true
//   }
//
// It clones the default branch, moves every npm dependency pinned to a
// version (exact, ^ or ~) to the registry's latest stable release, keeping
// the pin's prefix, refreshes package-lock.json with `npm install`, and
// force-pushes the result as the branch deps/update. It opens a pull
// request from that branch, or updates the open one; with nothing to
// update it leaves both alone. The pull request goes through review and
// the merge queue like any other: nothing merges on its own.
//
// .ore/deps.json, all optional:
//
//   {
//     "directories": [".", "ci"],   // folders with a package.json
//     "ignore": ["playwright"]      // packages never updated here
//   }
//
// Environment:
//   DEPS_TOKEN  a personal access token with write on the repository
//                   (sent only to ORE_URL, in a header, never printed);
//                   not needed with --dry-run, which clones a public
//                   repository, prints what it would change, and pushes
//                   nothing
//   ORE_URL         ore's address (default https://git.wonbyte.dev)

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BRANCH = "deps/update";
const SECTIONS = ["dependencies", "devDependencies", "optionalDependencies"];
const PIN = /^([~^]?)(\d+)\.(\d+)\.(\d+)$/;
const STABLE = /^(\d+)\.(\d+)\.(\d+)$/;

const dryRun = process.argv.includes("--dry-run");
const repo = process.argv.slice(2).find((arg) => arg !== "--dry-run") ?? "";
if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repo)) {
  console.error("usage: node scripts/deps-update.mjs <owner/name> [--dry-run]");
  process.exit(2);
}
const ORE_URL = (process.env.ORE_URL ?? "https://git.wonbyte.dev").replace(
  /\/+$/,
  "",
);
const TOKEN = process.env.DEPS_TOKEN ?? "";
if (TOKEN === "" && !dryRun) {
  console.error("deps-update: DEPS_TOKEN is not set");
  process.exit(2);
}
const auth =
  TOKEN === "" ? [] : ["-c", `http.extraHeader=Authorization: Bearer ${TOKEN}`];

function run(command, args, cwd, quiet = false) {
  return execFileSync(command, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", quiet ? "pipe" : "inherit"],
  }).trim();
}

async function api(method, path, payload) {
  const response = await fetch(`${ORE_URL}/api/repos/${repo}${path}`, {
    method,
    headers: {
      accept: "application/json",
      ...(TOKEN !== "" ? { authorization: `Bearer ${TOKEN}` } : {}),
      ...(payload !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: payload === undefined ? undefined : JSON.stringify(payload),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  let data = null;
  try {
    data = text === "" ? null : JSON.parse(text);
  } catch {
    data = { raw: text.slice(0, 300) };
  }
  if (response.status >= 300)
    throw new Error(
      `${method} ${path}: ${response.status} ${JSON.stringify(data)}`,
    );
  return data;
}

function newer(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}

// The latest stable version of a package, or null when the registry has
// none (a private package, a removed one) or only prereleases.
function latest(name, cwd) {
  try {
    const version = JSON.parse(
      run("npm", ["view", `${name}@latest`, "version", "--json"], cwd, true),
    );
    return typeof version === "string" && STABLE.test(version) ? version : null;
  } catch {
    return null;
  }
}

const repoInfo = await api("GET", "");
const base = repoInfo.defaultBranch ?? "main";
const dir = mkdtempSync(join(tmpdir(), "deps-"));
run(
  "git",
  [
    ...auth,
    "clone",
    "--quiet",
    "--depth=1",
    `--branch=${base}`,
    `${ORE_URL}/${repo}.git`,
    dir,
  ],
  undefined,
);

const configPath = join(dir, ".ore", "deps.json");
const config = existsSync(configPath)
  ? JSON.parse(readFileSync(configPath, "utf8"))
  : {};
const directories = config.directories ?? ["."];
const ignore = new Set(config.ignore ?? []);

const changes = [];
for (const folder of directories) {
  const cwd = join(dir, folder);
  const manifestPath = join(cwd, "package.json");
  if (!existsSync(manifestPath)) {
    console.error(`deps-update: no package.json in ${folder}`);
    process.exit(1);
  }
  const text = readFileSync(manifestPath, "utf8");
  const manifest = JSON.parse(text);
  // Overrides pin what another package depends on: a version written
  // there was chosen on purpose, so it is moved only by hand.
  const overridden = new Set(Object.keys(manifest.overrides ?? {}));
  let changed = false;
  for (const section of SECTIONS) {
    for (const [name, spec] of Object.entries(manifest[section] ?? {})) {
      if (ignore.has(name) || overridden.has(name)) continue;
      const pin = PIN.exec(spec);
      if (pin === null) continue;
      const found = latest(name, cwd);
      if (found === null) continue;
      const current = pin.slice(2, 5).map(Number);
      const next = found.split(".").map(Number);
      if (!newer(next, current)) continue;
      manifest[section][name] = `${pin[1]}${found}`;
      changes.push({ folder, name, from: spec, to: `${pin[1]}${found}` });
      changed = true;
    }
  }
  if (!changed) continue;
  const indent = /^\{\n(\s+)/.exec(text)?.[1] ?? "  ";
  writeFileSync(
    manifestPath,
    `${JSON.stringify(manifest, null, indent)}${text.endsWith("\n") ? "\n" : ""}`,
  );
  if (existsSync(join(cwd, "package-lock.json")))
    run("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund"], cwd);
}

if (changes.length === 0) {
  console.log("deps-update: everything is up to date");
  process.exit(0);
}

const lines = changes.map(
  ({ folder, name, from, to }) =>
    `- \`${name}\` ${from} -> ${to}${folder === "." ? "" : ` (${folder})`}`,
);
const title =
  changes.length === 1
    ? `Update ${changes[0].name} to ${changes[0].to.replace(/^[~^]/, "")}`
    : `Update ${changes.length} dependencies`;
const body = [
  "Dependencies with newer releases on npm:",
  "",
  ...lines,
  "",
  "Opened by `scripts/deps-update.mjs`, the weekly `deps` CI step. Read each",
  "package's release notes before merging; a new major version may need",
  "code changes, which go on this branch.",
].join("\n");

if (dryRun) {
  console.log(`deps-update: would push ${BRANCH} and open "${title}":`);
  for (const line of lines) console.log(line);
  process.exit(0);
}

run("git", ["checkout", "--quiet", "-B", BRANCH], dir);
run("git", ["add", "-A"], dir);
run(
  "git",
  [
    "-c",
    "user.name=ore deps",
    "-c",
    "user.email=deps@ore.invalid",
    "commit",
    "--quiet",
    "-m",
    `${title}\n\n${lines.join("\n")}`,
  ],
  dir,
);
run(
  "git",
  [
    ...auth,
    "push",
    "--force",
    "--quiet",
    "origin",
    `HEAD:refs/heads/${BRANCH}`,
  ],
  dir,
);
console.log(`deps-update: pushed ${BRANCH}:`);
for (const line of lines) console.log(line);

const open = await api("GET", `/pulls?state=open&base=${base}&limit=100`);
const existing = (open.pulls ?? []).find(
  (pull) => pull.head === BRANCH && pull.headRepo === undefined,
);
if (existing !== undefined) {
  await api("PATCH", `/pulls/${existing.number}`, { title, body });
  console.log(`deps-update: updated pull request #${existing.number}`);
} else {
  const pull = await api("POST", "/pulls", {
    title,
    body,
    head: BRANCH,
    base,
  });
  console.log(`deps-update: opened pull request #${pull.number}`);
}
