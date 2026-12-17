// Builds the body of PUT /admin/oidc from Cloudflare's published keys.
//
//   node scripts/oidc-keys.mjs --account=<ACCOUNT_ID> --audience=<aud>
//     [--settings=current.json] [--jwks=keys.json] > body.json
//
// stratadb pins the keys that sign Workers OIDC tokens (src/worker/oidc.ts): the
// Worker makes no outbound requests, so it never fetches them. This
// script does, for the operator: it reads the issuer's discovery document
// (https://oidc.cloudflare.com/accounts/<ACCOUNT_ID>/.well-known/
// openid-configuration), follows its jwks_uri, keeps the EC P-256 signing
// keys and prints the settings. Run it again when stratadb logs a token
// signed by a key that is not pinned.
//
// --settings is the `oidc` of GET /admin/oidc, saved to a file: its
// subject bindings are kept. --jwks reads the keys from a file instead of
// fetching them. It sends nothing to stratadb and reads no token: the
// operator reviews body.json and sends it with the admin token.
//
// Exit status: 0 when it printed the body, 2 on bad usage or a failure.

import { readFileSync } from "node:fs";

const args = Object.fromEntries(
  process.argv
    .slice(2)
    .filter((arg) => arg.startsWith("--"))
    .map((arg) => {
      const [name, ...rest] = arg.slice(2).split("=");
      return [name, rest.length > 0 ? rest.join("=") : "true"];
    }),
);

function fail(message) {
  console.error(`oidc-keys: ${message}`);
  process.exit(2);
}

const account = args["account"] ?? "";
const audience = args["audience"] ?? "";
if (!/^[0-9a-f]{32}$/.test(account)) {
  fail("--account must be the Cloudflare account id (32 hex digits)");
}
if (!/^[\x21-\x7e]{1,256}$/.test(audience)) {
  fail("--audience must be the oidc_tokens binding's audience");
}
const issuer = `https://oidc.cloudflare.com/accounts/${account}`;

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    fail(`cannot read JSON from ${path}`);
  }
}

async function fetchJson(url) {
  const response = await fetch(url, { redirect: "error" });
  if (!response.ok) fail(`${url} answered ${response.status}`);
  return response.json();
}

async function publishedKeys() {
  if (args["jwks"] !== undefined) return readJson(args["jwks"]);
  const discovery = await fetchJson(
    `${issuer}/.well-known/openid-configuration`,
  );
  if (discovery.issuer !== issuer) {
    fail("the discovery document names another issuer");
  }
  const jwksUri = new URL(String(discovery.jwks_uri));
  if (
    jwksUri.protocol !== "https:" ||
    jwksUri.hostname !== "oidc.cloudflare.com"
  ) {
    fail(
      "the discovery document's jwks_uri is not on https://oidc.cloudflare.com",
    );
  }
  return fetchJson(jwksUri);
}

const jwks = await publishedKeys();
const keys = (Array.isArray(jwks?.keys) ? jwks.keys : [])
  .filter(
    (key) =>
      key.kty === "EC" &&
      key.crv === "P-256" &&
      (key.alg === undefined || key.alg === "ES256") &&
      (key.use === undefined || key.use === "sig") &&
      key.d === undefined,
  )
  .map(({ kid, x, y }) => ({ kty: "EC", crv: "P-256", kid, x, y }));
if (keys.length === 0) {
  fail("the issuer publishes no EC P-256 signing key");
}
if (keys.length > 4) {
  fail(`the issuer publishes ${keys.length} keys; stratadb pins at most 4`);
}

const current =
  args["settings"] === undefined ? null : readJson(args["settings"]);
const settings = current?.oidc ?? current;
const subjects = Array.isArray(settings?.subjects) ? settings.subjects : [];

console.log(JSON.stringify({ issuer, audience, keys, subjects }, null, 2));
console.error(
  `oidc-keys: ${keys.length} key(s), ${subjects.length} subject binding(s); review, then PUT it to /admin/oidc`,
);
