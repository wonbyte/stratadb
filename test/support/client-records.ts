/**
 * Client records put as no route makes them, for the tests of a client's
 * identity (src/core/client-id.ts): a client deleted and created again in
 * the same millisecond, and a record made before ids.
 */

import { env } from "cloudflare:workers";
import { CLIENT_RECORD_PREFIX } from "../../src/core/credentials";
import { budgetStub } from "../../src/cluster/residency";
import { clearClientCache, createClient } from "../../src/worker/clients";
import { runtimeNow } from "./clock";
import { unique } from "./helpers";

/** A client record as KV holds it (src/worker/clients.ts ClientRecord). */
export interface StoredClientRecord {
  readonly hash: string;
  readonly id?: string;
  readonly createdAt: number;
  readonly scope?: unknown;
  readonly policy?: unknown;
}

/** An id no client created here has: the shape of one, all zeros. */
export const OTHER_CLIENT_ID = `c${"0".repeat(32)}`;

/** Client `name`'s record as stored. */
export async function storedRecord(name: string): Promise<StoredClientRecord> {
  const record = await env.CONFIG.get<StoredClientRecord>(
    `${CLIENT_RECORD_PREFIX}${name}`,
    { type: "json" },
  );
  if (record === null) {
    throw new Error(`client ${name} has no record`);
  }
  return record;
}

async function putRecord(
  name: string,
  record: StoredClientRecord,
): Promise<void> {
  await env.CONFIG.put(
    `${CLIENT_RECORD_PREFIX}${name}`,
    JSON.stringify(record),
  );
  clearClientCache();
}

/**
 * Client `name` deleted and created again in the same millisecond, with
 * the same scope and policy: a new token and a new id, the old record's
 * `createdAt`. Only the record changes, as when the deletion's revocation
 * of what the old client held (best effort) did not finish: what was
 * bound to the old client is still there, and must not stand for the
 * new one. Returns the new client's token.
 */
export async function createdAgainInSameMillisecond(
  name: string,
): Promise<string> {
  return createdAgain(name, 0);
}

/**
 * Client `name` deleted and created again a millisecond later than it
 * was: as {@link createdAgainInSameMillisecond}, but another creation
 * time, which is what tells a binding from before ids (no id recorded)
 * that its client is gone. Returns the new client's token.
 */
export async function createdAgainLater(name: string): Promise<string> {
  return createdAgain(name, 1);
}

async function createdAgain(name: string, later: number): Promise<string> {
  const old = await storedRecord(name);
  await env.CONFIG.delete(`${CLIENT_RECORD_PREFIX}${name}`);
  clearClientCache();
  const created = await createClient(env, name, old.scope, old.policy);
  const fresh = await storedRecord(name);
  await putRecord(name, { ...fresh, createdAt: old.createdAt + later });
  return created.token;
}

/**
 * Client `name`'s record as the release before ids wrote it: no `id`.
 * Returns its `createdAt`.
 */
export async function asRecordBeforeIds(name: string): Promise<number> {
  const { id: _dropped, ...before } = await storedRecord(name);
  await putRecord(name, before);
  return before.createdAt;
}

/**
 * A live OAuth grant of `client`'s, in its Budget object, as one its
 * token approved. @returns its id, what a recorded credential names.
 */
export async function liveGrant(client: string): Promise<string> {
  const id = unique("grant");
  const later = runtimeNow() + 3_600_000;
  await budgetStub(env, client).oauthImportGrant({
    grantId: id,
    oauthClientId: "oauth-client",
    record: JSON.stringify({ id }),
    tokens: {
      accessHash: `${id}-access`,
      refreshHash: `${id}-refresh`,
      accessExpiresAt: later,
      refreshExpiresAt: later,
    },
  });
  return id;
}
