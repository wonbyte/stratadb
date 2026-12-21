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
 * created again (another client, with a new id: src/core/client-id.ts),
 * and a minted token's scope is fixed when it is minted. So "the same
 * credential is still live" is also "its scope is still the one checked
 * when the request was made".
 *
 * A credential records its client's id (`clientId`) and, for the release
 * before ids, its creation time (`clientCreatedAt`). It is compared with
 * the client by id when it recorded one, else by creation time, as before
 * ids (`sameClient`): one recorded before ids, or by the release before
 * during a rollback, stands as it did. A later release can stop writing
 * `clientCreatedAt` (the contract step) once no credential without an id
 * can be live.
 */

import {
  bindingOf,
  namesClient,
  rowStandsFor,
  sameClient,
  type ClientBinding,
} from "./client-id";
import { sha256Hex } from "./digest";
import { secretFor } from "./secrets";
import { isObject } from "./validation";

/** The CONFIG key prefix of a client's record (worker/clients.ts). */
export const CLIENT_RECORD_PREFIX = "client:";

/** The CONFIG key prefix of a minted token's record (worker/delegation.ts). */
export const CHILD_RECORD_PREFIX = "token:";

/**
 * What a request's credential was, recorded so that it can be checked
 * again later: the client's id and creation time (null for API_TOKEN,
 * which has no record), and a minted token's id or an OAuth grant's id.
 */
export interface RecordedCredential {
  /**
   * The client record's id (client-id.ts); null for a client with no
   * record, null or absent in a credential recorded before ids.
   */
  readonly clientId?: string | null;
  /**
   * The client record's `createdAt`; null for a client with no record.
   * Kept for the release before ids (expand-then-contract).
   */
  readonly clientCreatedAt: number | null;
  /** A minted token's id; null for any other credential. */
  readonly tokenId: string | null;
  /** An OAuth grant's id; null for any other credential. */
  readonly grantId: string | null;
  /**
   * For `API_TOKEN` (or its `_NEXT`), the {@link secretFingerprint} of the
   * value presented; null or absent for any other credential, and in a
   * record made before it was kept (which stands).
   */
  readonly secretFingerprint?: string | null;
}

/**
 * A recorded credential read back from storage. A field of the wrong type
 * reads as none (null), as in a record made before it was kept.
 * @throws SyntaxError when the text is not JSON.
 */
export function parseRecordedCredential(text: string): RecordedCredential {
  const value: unknown = JSON.parse(text);
  const record = isObject(value) ? value : {};
  const numberOr = (field: unknown): number | null =>
    typeof field === "number" ? field : null;
  const stringOr = (field: unknown): string | null =>
    typeof field === "string" ? field : null;
  return {
    clientId: stringOr(record["clientId"]),
    clientCreatedAt: numberOr(record["clientCreatedAt"]),
    tokenId: stringOr(record["tokenId"]),
    grantId: stringOr(record["grantId"]),
    secretFingerprint: stringOr(record["secretFingerprint"]),
  };
}

/**
 * Whether what a credential recorded as `recorded` started (a change
 * set, a saga) is the caller's: started by the client as it is now, not
 * by one of the same name deleted since (`rowStandsFor`). For the rows of
 * one client name: the name is the caller's to compare first. One with no
 * credential recorded (from before they were), or a caller that says
 * nothing of its client ("default", a Worker from before), is matched by
 * the name alone.
 */
export function startedBy(
  recorded: string | null | undefined,
  caller: ClientBinding | undefined,
): boolean {
  if (typeof recorded !== "string" || caller === undefined) {
    return true;
  }
  const { clientId, clientCreatedAt } = parseRecordedCredential(recorded);
  return rowStandsFor(bindingOf(clientId, clientCreatedAt), caller);
}

/**
 * A short fingerprint of a shared secret, kept with what a request
 * started so that it can be checked again after a rotation: the first 64
 * bits of a SHA-256 under a label of its own. A 256-bit secret cannot be
 * recovered from it, and it is compared only with the fingerprints of
 * the secrets set now.
 */
export async function secretFingerprint(secret: string): Promise<string> {
  return (await sha256Hex(`stratadb secret fingerprint:${secret}`)).slice(
    0,
    16,
  );
}

/** Why a recorded credential no longer stands, or null when it does. */
export type CredentialLapse =
  | "client_deleted"
  | "token_revoked"
  | "grant_revoked"
  | "secret_rotated"
  | null;

/**
 * Whether `client`'s credential still stands: its client record is the
 * one it was (the same id, client-id.ts), and, unless `clientOnly`, its minted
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
  const bound = bindingOf(credential.clientId, credential.clientCreatedAt);
  // The client record as it stands, once found to be the credential's;
  // null for a credential of no record ("default").
  let standing: { readonly id: unknown; readonly createdAt: number } | null =
    null;
  if (namesClient(bound)) {
    const record = await env.CONFIG.get<unknown>(
      `${CLIENT_RECORD_PREFIX}${client}`,
      { type: "json", cacheTtl: 60 },
    );
    const createdAt = isObject(record) ? record["createdAt"] : undefined;
    if (
      !isObject(record) ||
      typeof createdAt !== "number" ||
      !sameClient(bound, { id: record["id"], createdAt })
    ) {
      return "client_deleted";
    }
    standing = { id: record["id"], createdAt };
  }
  if (clientOnly) {
    return null;
  }
  const fingerprint = credential.secretFingerprint ?? null;
  if (fingerprint !== null) {
    const { value, next } = secretFor(env, "api");
    const standing = await Promise.all(
      [value, next]
        .filter(
          (secret): secret is string =>
            typeof secret === "string" && secret !== "",
        )
        .map(secretFingerprint),
    );
    if (!standing.includes(fingerprint)) {
      return "secret_rotated";
    }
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
      // Minted under the client as it stands (the credential's).
      standing === null ||
      !sameClient(
        bindingOf(child["parentClientId"], child["parentCreatedAt"]),
        standing,
      )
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
