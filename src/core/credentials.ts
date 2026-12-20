/**
 * Where the credentials' records live in the CONFIG namespace, and a
 * read-only check that a credential recorded earlier still stands.
 *
 * The records themselves are made and read by src/worker/clients.ts (a
 * client: `client:<name>`) and src/worker/delegation.ts (a token a client
 * minted: `token:<client>:<id>`). Their prefixes are named here, before
 * every folder, so that a Durable Object that acts later on a request's
 * behalf (a saga's steps, src/coordinator/sagas.ts) can ask whether the
 * credential it was given is still live, with no copy of the names to
 * drift from them.
 *
 * A scope and a policy cannot change in place: a client is deleted and
 * created again (a new `createdAt`), and a minted token's scope is fixed
 * when it is minted. So "the same credential is still live" is also "its
 * scope is still the one checked when the request was made".
 */

import { isObject } from "./validation";

/** The CONFIG key prefix of a client's record (worker/clients.ts). */
export const CLIENT_RECORD_PREFIX = "client:";

/** The CONFIG key prefix of a minted token's record (worker/delegation.ts). */
export const CHILD_RECORD_PREFIX = "token:";

/**
 * What a request's credential was, recorded so that it can be checked
 * again later: the client's creation time (null for API_TOKEN, which has
 * no record), and a minted token's id or an OAuth grant's id.
 */
export interface RecordedCredential {
  /** The client record's `createdAt`; null for a client with no record. */
  readonly clientCreatedAt: number | null;
  /** A minted token's id; null for any other credential. */
  readonly tokenId: string | null;
  /** An OAuth grant's id; null for any other credential. */
  readonly grantId: string | null;
}

/** Why a recorded credential no longer stands, or null when it does. */
export type CredentialLapse =
  "client_deleted" | "token_revoked" | "grant_revoked" | null;

/**
 * Whether `client`'s credential still stands: its client record is the
 * one it was (same `createdAt`), and, unless `clientOnly`, its minted
 * token's record is there and unexpired, or its OAuth grant is among the
 * client's live grants (`grants`, read only for an OAuth credential).
 * Reads Workers KV (cached at the edge for 60 seconds, as every
 * authentication's read is), so a revocation is seen within about two
 * minutes, as it is by the Worker. "default" (API_TOKEN) has no record to
 * check, so it stands unless it came through an OAuth grant since revoked:
 * a grant made with API_TOKEN is checked like any other.
 * @throws when KV or the grants cannot be read (the caller tries later).
 */
export async function credentialLapse(
  env: Cloudflare.Env,
  client: string,
  credential: RecordedCredential,
  now: number,
  clientOnly: boolean,
  grants: () => Promise<readonly string[]>,
): Promise<CredentialLapse> {
  if (credential.clientCreatedAt !== null) {
    const record = await env.CONFIG.get<unknown>(
      `${CLIENT_RECORD_PREFIX}${client}`,
      { type: "json", cacheTtl: 60 },
    );
    if (
      !isObject(record) ||
      record["createdAt"] !== credential.clientCreatedAt
    ) {
      return "client_deleted";
    }
  }
  if (clientOnly) {
    return null;
  }
  if (credential.tokenId !== null) {
    const child = await env.CONFIG.get<unknown>(
      `${CHILD_RECORD_PREFIX}${client}:${credential.tokenId}`,
      { type: "json", cacheTtl: 60 },
    );
    if (
      !isObject(child) ||
      typeof child["expiresAt"] !== "number" ||
      child["expiresAt"] <= now ||
      child["parentCreatedAt"] !== credential.clientCreatedAt
    ) {
      return "token_revoked";
    }
  }
  if (credential.grantId !== null) {
    if (!(await grants()).includes(credential.grantId)) {
      return "grant_revoked";
    }
  }
  return null;
}
