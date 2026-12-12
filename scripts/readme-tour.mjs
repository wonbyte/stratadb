// Runs the README's Quickstart, API tour and operator commands, exactly as
// written, against a deployment, and checks that each answered what the
// README says it answers. Keeps the README honest: a command that no longer
// works fails this script.
//
// Usage:
//   TOUR_URL=https://... TOUR_TOKEN=... TOUR_ADMIN_TOKEN=... \
//   TOUR_CONFIRM=<host> node scripts/readme-tour.mjs
//
// The tour writes keys, accounts and money and rebalances the cluster, so
// it is for a throwaway deployment or `wrangler dev` only. For any host but
// localhost, TOUR_CONFIRM must repeat the host name, and the domain of
// every deployment in deploy/*.json is refused outright.

import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";

const REFUSED_HOSTS = readdirSync(new URL("../deploy/", import.meta.url))
  .filter((file) => file.endsWith(".json"))
  .map(
    (file) =>
      JSON.parse(readFileSync(new URL(`../deploy/${file}`, import.meta.url)))
        .domain,
  )
  .filter((domain) => domain !== undefined);

const url = requireEnv("TOUR_URL").replace(/\/$/, "");
const token = requireEnv("TOUR_TOKEN");
const admin = requireEnv("TOUR_ADMIN_TOKEN");
const host = new URL(url).hostname;
if (REFUSED_HOSTS.includes(host)) {
  fail(
    `${host} is a deployment in deploy/; the tour writes data and rebalances`,
  );
}
if (host !== "localhost" && process.env.TOUR_CONFIRM !== host) {
  fail(`set TOUR_CONFIRM=${host} to run the tour against it`);
}

function requireEnv(name) {
  const value = process.env[name];
  if (!value) fail(`the ${name} environment variable is required`);
  return value;
}

function fail(message) {
  console.error(`readme-tour: ${message}`);
  process.exit(2);
}

/** The ```bash blocks between two headings of the README. */
function blocks(readme, from, to) {
  const start = readme.indexOf(from);
  const end = readme.indexOf(to, start);
  if (start === -1 || end === -1) fail(`README has no "${from}" section`);
  return [...readme.slice(start, end).matchAll(/```bash\n([\s\S]*?)```/g)].map(
    (match) => match[1],
  );
}

const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
const commands = [
  // The first Quickstart block clones and starts a local copy.
  ...blocks(readme, "## Quickstart", "## Using it from your app").slice(1),
  ...blocks(readme, "## Using it from your app", "## Running it in production"),
  ...blocks(readme, "## Running it in production", "## How it works"),
];

/** Token values never reach the log, including tokens the tour creates. */
function redact(text) {
  return text
    .replaceAll(token, "<token>")
    .replaceAll(admin, "<admin>")
    .replace(/sdb_[a-z0-9-]+_[A-Za-z0-9_-]+/g, "sdb_<new client token>");
}

let output = "";
for (const block of commands) {
  // The README sets URL, TOKEN and ADMIN for a local copy; these point
  // them at the deployment instead.
  const script = block
    .split("\n")
    .filter((line) => !line.startsWith("export "))
    .join("\n");
  console.log(redact(`$ ${script.trim()}`));
  const result = execFileSync("bash", ["-c", `set -u\n${script}`], {
    env: { ...process.env, URL: url, TOKEN: token, ADMIN: admin },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  // Long answers (the shard map) are cut in the log, not in the checks.
  console.log(
    redact(result)
      .split("\n")
      .map((line) => (line.length > 400 ? `${line.slice(0, 400)} ...` : line))
      .join("\n"),
  );
  output += result + "\n";
}

// What the README promises, in its own words. A fresh deployment answers
// these exactly, versions included.
const EXPECTED = [
  "Hello, strata!",
  '"outcome":"updated","version":2',
  '"versions":{"{order:7}:status":1,"{order:7}:total":1}',
  '"accountId":"alice","kind":"user","balance":10000',
  '{"key":"{repo:42}:collab:alan","version":2,"value":"read"}',
  '"value":"Ada Lovelace"',
  '"key":"session:abc","outcome":"created"',
  '"name":"shop","token":"sdb_shop_',
  '"plannedMoves":',
  '"consistent":true',
];
const missing = EXPECTED.filter((expected) => !output.includes(expected));
if (output.includes('"consistent":false'))
  missing.push("an audit without inconsistencies");
if (missing.length > 0) {
  console.error(
    "readme-tour: the README promised, but the deployment did not answer:",
  );
  for (const expected of missing) console.error(`  ${expected}`);
  process.exit(1);
}
console.log(`readme-tour: all ${EXPECTED.length} README promises held`);
