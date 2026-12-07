/**
 * Named API clients, each with its own data token, created and revoked by
 * an operator without a deploy.
 *
 * A client token looks like `sdb_<client>_<secret>`. The name in it says
 * which record to check, so authenticating is one lookup; the secret part
 * (32 random bytes) is what proves it. Only the SHA-256 of the whole token
 * is stored, in the CONFIG namespace under `client:<name>`, so neither KV
 * nor its backups hold a usable token. The token is shown once, when the
 * client is created.
 *
 * Revoking deletes the record. Workers KV is eventually consistent and
 * each Worker keeps what it read for a short while, so a revoked token can
 * keep working for up to about two minutes.
 *
 * `API_TOKEN` keeps working alongside these, as the client "default".
 *
 * Every lookup runs whether or not the presented token is well formed, and
 * the comparison is constant-time, so timing reveals nothing about which
 * clients exist.
 */

import { DomainError } from "./errors";

/** Allowed client names: the same shape as caller names (see http.ts). */
export const CLIENT_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** The client name of the shared `API_TOKEN`. Not available for clients. */
export const DEFAULT_CLIENT = "default";

const TOKEN_PATTERN = /^sdb_([a-z0-9][a-z0-9-]{0,31})_([A-Za-z0-9_-]{43})$/;
const KV_PREFIX = "client:";
/** How long a Worker keeps a client record it read, in milliseconds. */
const CACHE_TTL_MS = 30_000;
/** Workers KV edge cache for client records, in seconds (its minimum). */
const KV_CACHE_TTL_SECONDS = 60;

/** A client as operators see it. Never includes a token or its hash. */
export interface ClientInfo {
  readonly name: string;
  readonly createdAt: number;
}

interface ClientRecord {
  readonly hash: string;
  readonly createdAt: number;
}

const encoder = new TextEncoder();

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(text));
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

/** Per-isolate copies of client records (null: known not to exist). */
const cache = new Map<
  string,
  { readonly record: ClientRecord | null; readonly until: number }
>();

async function readRecord(
  env: Cloudflare.Env,
  name: string,
): Promise<ClientRecord | null> {
  const cached = cache.get(name);
  if (cached !== undefined && cached.until > Date.now()) {
    return cached.record;
  }
  const record = await env.CONFIG.get<ClientRecord>(`${KV_PREFIX}${name}`, {
    type: "json",
    cacheTtl: KV_CACHE_TTL_SECONDS,
  });
  cache.set(name, { record, until: Date.now() + CACHE_TTL_MS });
  return record;
}

/**
 * The name of the client a token belongs to, or null when it is not a
 * valid client token.
 */
export async function clientOfToken(
  env: Cloudflare.Env,
  presented: string,
): Promise<string | null> {
  const match = TOKEN_PATTERN.exec(presented);
  const name = match?.[1] ?? DEFAULT_CLIENT;
  // The default name never has a record: a malformed token costs the same
  // lookup and hash as a well-formed one.
  const [record, hash] = await Promise.all([
    readRecord(env, name),
    sha256Hex(presented),
  ]);
  if (match === null || record === null) {
    return null;
  }
  // Both are 64 hex digits; the length check only guards a corrupt record.
  const [mine, stored] = [encoder.encode(hash), encoder.encode(record.hash)];
  return mine.byteLength === stored.byteLength &&
    crypto.subtle.timingSafeEqual(mine, stored)
    ? name
    : null;
}

function validateName(name: unknown): string {
  if (
    typeof name !== "string" ||
    !CLIENT_NAME_PATTERN.test(name) ||
    name === DEFAULT_CLIENT
  ) {
    throw new DomainError(
      "invalid_request",
      `a client name is 1 to 32 lowercase letters, digits and dashes, not "${DEFAULT_CLIENT}"`,
    );
  }
  return name;
}

/**
 * Creates a client and returns its token, which is not stored and cannot
 * be shown again.
 * @throws DomainError `conflict` when the name is taken.
 */
export async function createClient(
  env: Cloudflare.Env,
  rawName: unknown,
): Promise<{ readonly name: string; readonly token: string }> {
  const name = validateName(rawName);
  if ((await env.CONFIG.get(`${KV_PREFIX}${name}`)) !== null) {
    throw new DomainError(
      "client_exists",
      `client ${name} exists; delete it first to issue a new token`,
    );
  }
  const token = `sdb_${name}_${base64url(crypto.getRandomValues(new Uint8Array(32)))}`;
  const createdAt = Date.now();
  const record: ClientRecord = { hash: await sha256Hex(token), createdAt };
  await env.CONFIG.put(`${KV_PREFIX}${name}`, JSON.stringify(record), {
    metadata: { createdAt },
  });
  cache.delete(name);
  return { name, token };
}

/**
 * Revokes a client. Idempotent: the key is deleted whether or not this
 * Worker sees it, since a read here may be served from a cached "absent"
 * (KV caches misses at the edge), which must not leave the token valid.
 */
export async function deleteClient(
  env: Cloudflare.Env,
  rawName: unknown,
): Promise<void> {
  const name = validateName(rawName);
  await env.CONFIG.delete(`${KV_PREFIX}${name}`);
  cache.delete(name);
}

/** Lists every client, by name. */
export async function listClients(env: Cloudflare.Env): Promise<ClientInfo[]> {
  const clients: ClientInfo[] = [];
  let cursor: string | undefined;
  do {
    const page = await env.CONFIG.list<{ createdAt: number }>({
      prefix: KV_PREFIX,
      ...(cursor === undefined ? {} : { cursor }),
    });
    for (const key of page.keys) {
      clients.push({
        name: key.name.slice(KV_PREFIX.length),
        createdAt: key.metadata?.createdAt ?? 0,
      });
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor !== undefined);
  return clients;
}

/** For tests: forget cached records. */
export function clearClientCache(): void {
  cache.clear();
}
