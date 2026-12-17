// Setup: gets a checkout ready to run locally, or ready to deploy.
//
// Usage:
//   node scripts/setup.mjs --dev
//       Creates .dev.vars from .dev.vars.example if it is missing (npm run
//       dev runs this first), so a fresh clone works without a copy step.
//   npm run setup [-- --secrets-file <path>]
//       Before a first deploy: checks Node.js, the names in
//       cloudflare.config.ts and that cf is logged in, writes two new random tokens
//       (API_TOKEN, ADMIN_TOKEN) to a secrets file only you can read
//       (default ~/stratadb.secrets), and prints the commands to deploy.
//
// It never deploys, never changes anything on Cloudflare and never prints
// a token: the tokens exist only in the secrets file, which `cf deploy`
// uploads with the first deploy (docs/deploying.md).

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Names in cloudflare.config.ts that a second deployment in one account must change. */
const DEFAULTS = {
  name: "stratadb",
  bucket: "stratadb-backups",
  dataset: "stratadb_requests",
};

/** Whether version `have` ("v22.23.0") is at least `want` ("22.23.0"). */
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

async function deploy(args) {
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

  // Loaded the way cf loads it, which also checks it.
  const { loadAndParseConfig } = await import("@cloudflare/config");
  const { config } = await loadAndParseConfig(
    join(ROOT, "cloudflare.config.ts"),
    { mode: "production" },
  );
  const worker = config.worker;
  const name = worker.name;
  const env = worker.env ?? {};
  if (env.DEPLOYMENT?.value !== name) {
    fail(
      `cloudflare.config.ts: env.DEPLOYMENT (${env.DEPLOYMENT?.value}) must ` +
        `equal name (${name}): it namespaces the read cache`,
    );
  }
  // A Durable Object binding names the Worker that exports its class: one
  // naming another Worker binds that Worker's objects and data.
  for (const [binding, value] of Object.entries(env)) {
    if (value?.type === "durable-object" && value.worker !== name) {
      fail(
        `cloudflare.config.ts: env.${binding} binds the Durable Objects of ` +
          `Worker ${value.worker}, not of this one (${name}): it would read ` +
          `and write that Worker's data`,
      );
    }
  }
  const bucket = env.BACKUPS?.name;
  const dataset = env.METRICS?.name;
  console.log(
    `✓ cloudflare.config.ts: Worker ${name}, bucket ${bucket}, dataset ${dataset}`,
  );
  if (
    name === DEFAULTS.name ||
    bucket === DEFAULTS.bucket ||
    dataset === DEFAULTS.dataset
  ) {
    console.log(
      "  The default names are fine for the first stratadb in an account; " +
        "a second one must change NAME (the Worker's name), the bucket, the " +
        "dataset and the rate limits' namespaces (docs/deploying.md).",
    );
  }

  const cf = join(ROOT, "node_modules", ".bin", "cf");
  if (!existsSync(cf)) fail("cf is not installed: run npm ci first");
  const who = spawnSync(cf, ["auth", "whoami"], { encoding: "utf8" });
  if (
    who.status !== 0 ||
    /not (authenticated|logged in)/i.test(who.stdout + who.stderr)
  ) {
    fail(
      "cf is not logged in: run `npx cf auth login` (or export " +
        "CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID), then run this again",
    );
  }
  console.log("✓ cf is logged in (`npx cf auth whoami` shows the account)");

  // `cf deploy --secrets-file` lets a variable of the same name in the
  // environment override the file's value, which would upload a token
  // nobody saved.
  for (const name of ["API_TOKEN", "ADMIN_TOKEN"]) {
    if (process.env[name] !== undefined) {
      fail(
        `${name} is set in this shell's environment, and \`cf deploy ` +
          "--secrets-file` would upload it instead of the file's value: " +
          `unset ${name}, then run this again`,
      );
    }
  }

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
       npx cf deploy --dry-run
  2. Deploy, uploading both tokens with the code:
       npx cf deploy --secrets-file ${secrets} \\
         --durable-objects-code-update-mode deferred \\
         --durable-objects-code-update-max-delay 300
  3. Save both tokens from ${secrets} in a password manager, then delete
     the file. Later deploys leave out --secrets-file (docs/runbook.md,
     "Deploying").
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
  else await deploy(args);
}
