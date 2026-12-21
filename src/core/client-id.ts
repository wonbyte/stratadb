/**
 * A client's identity: which one version of a named client a credential
 * or a binding stands for.
 *
 * A client is deleted and created again under the same name to change
 * its scope or policy, or to revoke everything it held; the new one is
 * another client. Each client record has an id for that (`createClient`,
 * src/worker/clients.ts): "c" and 32 random hex digits, 128 bits, so two
 * versions are never the same client, even when they were created in the
 * same millisecond. Whatever is bound to one version (a minted token, an
 * OIDC binding, an OAuth grant, a saga's or a change set's recorded
 * credential, a branch) records the id, and is compared with the client
 * by it, here and nowhere else (semguard `client-identity-by-id`).
 *
 * A record made before ids (or by the release before, during a rollback)
 * has none: it reads as "t" and its creation time, which no random id
 * can equal. A binding that recorded only a creation time reads the same
 * way, so an old binding of an old client still stands for it, and one
 * of a deleted client never stands for the client created again. The
 * bindings keep recording the creation time too, for the release before
 * (expand-then-contract); nothing here reads it when an id is there.
 *
 * "default" (API_TOKEN) has no record and no id: null.
 */

import { randomHex } from "./ids";

/**
 * An id as a record or a binding keeps it: one `newClientId` made, or one
 * derived from a creation time (a binding of a client from before ids).
 */
const CLIENT_ID_PATTERN = /^(c[0-9a-f]{32}|t[0-9]{1,16})$/;

/** A new client's id: "c" and 128 random bits as lower-case hex. */
export function newClientId(): string {
  return `c${randomHex(16)}`;
}

/** A stored id, or null for none (absent, or not of either form). */
function storedId(id: unknown): string | null {
  return typeof id === "string" && CLIENT_ID_PATTERN.test(id) ? id : null;
}

/** The id derived from a creation time, for a record or binding without one. */
function derivedId(createdAt: unknown): string | null {
  return typeof createdAt === "number" && Number.isSafeInteger(createdAt)
    ? `t${createdAt}`
    : null;
}

/**
 * A client record's id: its own, or, for a record made before ids,
 * `t<createdAt>`.
 */
export function clientIdOf(record: {
  readonly id?: unknown;
  readonly createdAt: number;
}): string {
  return storedId(record.id) ?? `t${record.createdAt}`;
}

/**
 * The id of the client a binding was made for: the id it recorded, else
 * `t<createdAt>` from the creation time it recorded (a binding made
 * before ids), else null: none recorded ("default", or a binding from
 * before either was kept).
 */
export function boundClientId(id: unknown, createdAt: unknown): string | null {
  return storedId(id) ?? derivedId(createdAt);
}

/**
 * Whether two ids are the same client. Null (no record, nothing
 * recorded) is the same as nothing: a caller decides what it means.
 */
export function sameClient(a: string | null, b: string | null): boolean {
  return a !== null && b !== null && a === b;
}

/**
 * The SQL expression of a row's bound id (`boundClientId`) from its
 * `client_id` and `client_created_at` columns: SQLite's `||` of NULL is
 * NULL, and an INTEGER column reads as its digits, as `t${createdAt}`
 * writes them.
 */
export const BOUND_CLIENT_ID_SQL =
  "COALESCE(client_id, 't' || client_created_at)";
