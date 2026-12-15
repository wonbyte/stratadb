// Setup: gets a checkout ready to run locally, or ready to deploy.
//
// Usage:
//   node scripts/setup.mjs --dev
//       Creates .dev.vars from .dev.vars.example if it is missing (npm run
//       dev runs this first), so a fresh clone works without a copy step.
//   npm run setup [-- --secrets-file <path>]
//       Before a first deploy: checks Node.js, the names in wrangler.jsonc
//       and that Wrangler is logged in, writes two new random tokens
//       (API_TOKEN, ADMIN_TOKEN) to a secrets file only you can read
//       (default ~/stratadb.secrets), and prints the commands to deploy.
//
// It never deploys, never changes anything on Cloudflare and never prints
// a token: the tokens exist only in the secrets file, which Wrangler
// uploads with the first deploy (docs/deploying.md).

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Names in wrangler.jsonc that a second deployment in one account must change. */
const DEFAULTS = {
  name: "stratadb",
  bucket: "stratadb-backups",
  dataset: "stratadb_requests",
};

/**
 * JSONC to JSON: drops // and block comments and trailing commas, leaving
 * strings (which may hold "//", as URLs do) untouched.
 */
export function stripJsonc(text) {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 2;
    } else {
      out += c;
      i++;
    }
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

/** Whether version `have` ("v22.19.0") is at least `want` ("22.19.0"). */
export function atLeast(have, want) {
  const a = have.replace(/^v/, "").split(".").map(Number);
  const b = want.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return true;
}

function dev() {
  const vars = join(ROOT, ".dev.vars");
  if (existsSync(vars)) return;
  copyFileSync(join(ROOT, ".dev.vars.example"), vars);
  console.log(
    "setup: created .dev.vars from .dev.vars.example (local tokens: " +
      "API_TOKEN=local-dev-token, ADMIN_TOKEN=local-admin-token)",
  );
}

function fail(message) {
  console.error(`✗ ${message}`);
  process.exit(1);
}

function deploy(args) {
  let secrets = join(homedir(), "stratadb.secrets");
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--secrets-file" && args[i + 1])
      secrets = resolve(args[++i]);
    else
      fail(`unknown argument: ${args[i]} (see the top of scripts/setup.mjs)`);
  }

  const engines = JSON.parse(
    readFileSync(join(ROOT, "package.json"), "utf8"),
  ).engines.node.replace(/^>=/, "");
  if (!atLeast(process.version, engines)) {
    fail(`Node.js ${engines} or newer is needed; this is ${process.version}`);
  }
  console.log(`✓ Node.js ${process.version}`);

  const config = JSON.parse(
    stripJsonc(readFileSync(join(ROOT, "wrangler.jsonc"), "utf8")),
  );
  const name = config.name;
  if (config.vars?.DEPLOYMENT !== name) {
    fail(
      `wrangler.jsonc: vars.DEPLOYMENT (${config.vars?.DEPLOYMENT}) must ` +
        `equal name (${name}): it namespaces the read cache`,
    );
  }
  const bucket = config.r2_buckets?.[0]?.bucket_name;
  const dataset = config.analytics_engine_datasets?.[0]?.dataset;
  console.log(
    `✓ wrangler.jsonc: Worker ${name}, bucket ${bucket}, dataset ${dataset}`,
  );
  if (
    name === DEFAULTS.name ||
    bucket === DEFAULTS.bucket ||
    dataset === DEFAULTS.dataset
  ) {
    console.log(
      "  The default names are fine for the first stratadb in an account; " +
        "a second one must change name, vars.DEPLOYMENT, the bucket, the " +
        "dataset and the rate limits' namespace_ids (docs/deploying.md).",
    );
  }

  const wrangler = join(ROOT, "node_modules", ".bin", "wrangler");
  if (!existsSync(wrangler))
    fail("Wrangler is not installed: run npm ci first");
  const who = spawnSync(wrangler, ["whoami"], { encoding: "utf8" });
  if (who.status !== 0 || /not authenticated/i.test(who.stdout + who.stderr)) {
    fail(
      "Wrangler is not logged in: run `npx wrangler login` (or export " +
        "CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID), then run this again",
    );
  }
  console.log(
    "✓ Wrangler is logged in (`npx wrangler whoami` shows the account)",
  );

  if (existsSync(secrets)) {
    console.log(`✓ ${secrets} already exists: kept as it is, no new tokens`);
  } else {
    // Two different random values: a data token equal to an admin token
    // makes the Worker refuse every request.
    const api = randomBytes(32).toString("hex");
    const admin = randomBytes(32).toString("hex");
    writeFileSync(secrets, `API_TOKEN=${api}\nADMIN_TOKEN=${admin}\n`, {
      mode: 0o600,
      flag: "wx",
    });
    console.log(
      `✓ wrote API_TOKEN and ADMIN_TOKEN to ${secrets} (readable only by you)`,
    );
  }

  console.log(`
Next, from this directory:

  1. See what would be deployed, without deploying:
       npx wrangler deploy --dry-run
  2. Deploy, uploading both tokens with the code:
       npx wrangler deploy --secrets-file ${secrets}
  3. Save both tokens from ${secrets} in a password manager, then delete
     the file. Later deploys are a plain \`npx wrangler deploy\`.
  4. Check it, read-only:
       SMOKE_URL=https://<your address> SMOKE_API_TOKEN=... SMOKE_ADMIN_TOKEN=... \\
         node scripts/smoke.mjs --read-only

R2 must be enabled on the account once (dashboard, R2 Object Storage)
before the first deploy. docs/deploying.md has the details.`);
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const args = process.argv.slice(2);
  if (args[0] === "--dev") dev();
  else deploy(args);
}
