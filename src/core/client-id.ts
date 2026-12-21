/**
 * A client's identity: which one version of a named client a credential
 * or a binding stands for.
 *
 * A client is deleted and created again under the same name to change
 * its scope or policy, or to revoke everything it held; the new one is
 * another client. Each client record has an id for that (`createClient`,
 * src/worker/clients.ts): "c" and 32 random hex digits, 128 bits, so two
 * versions are never the same client, even when they were created in the
 * same millisecond. A record made before ids has none, and reads as the
 * id "t" and its creation time (`clientIdOf`), which no random id equals.
 *
 * Whatever is bound to one version (a minted token, an OIDC binding, an
 * OAuth grant, a saga's or a change set's recorded credential, a branch)
 * records the id of the record its request authenticated with, and its
 * creation time. It is compared with the client here and nowhere else
 * (`sameClient`; semguard `client-identity-by-id`):
 *
 * - by id, when it recorded one: every binding this release makes;
 * - else by creation time, as before ids: a binding made before this
 *   release, or by the release before during a rollback, which still
 *   stands for its client (whether or not that client's record has an id)
 *   and stops once the client is created again at another time;
 * - else not at all: a binding with neither matches no client (callers
 *   that bind "default", which has no record, check for that first).
 *
 * So this is never weaker than comparing creation times, and the id
 * decides wherever it was recorded. The bindings keep recording the
 * creation time for the release before (expand-then-contract).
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

/** A stored creation time, or null for none. */
function storedTime(createdAt: unknown): number | null {
  return typeof createdAt === "number" && Number.isSafeInteger(createdAt)
    ? createdAt
    : null;
}

/**
 * A client record's id: its own, or, for a record made before ids,
 * `t<createdAt>`. What a binding made now records.
 */
export function clientIdOf(record: {
  readonly id?: unknown;
  readonly createdAt: number;
}): string {
  return storedId(record.id) ?? `t${record.createdAt}`;
}

/** What a binding recorded of the client it was made for. */
export interface ClientBinding {
  /** The client's id (`clientIdOf`); null when none was recorded. */
  readonly id: string | null;
  /** The client's creation time; null when none was recorded. */
  readonly createdAt: number | null;
}

/** A binding from what was stored: a field of the wrong shape is none. */
export function bindingOf(id: unknown, createdAt: unknown): ClientBinding {
  return { id: storedId(id), createdAt: storedTime(createdAt) };
}

/** Whether a binding recorded anything of its client (not "default"). */
export function namesClient(binding: ClientBinding): boolean {
  return binding.id !== null || binding.createdAt !== null;
}

/**
 * Whether `binding` stands for the client of `record`: by id when the
 * binding recorded one, else by creation time, else not.
 */
export function sameClient(
  binding: ClientBinding,
  record: { readonly id?: unknown; readonly createdAt: number | null },
): boolean {
  if (binding.id !== null) {
    const id =
      storedId(record.id) ??
      (record.createdAt === null ? null : `t${record.createdAt}`);
    return id === binding.id;
  }
  return binding.createdAt !== null && binding.createdAt === record.createdAt;
}

/**
 * The binding an operator carried back from GET /admin/oidc, which shows
 * a binding's creation time and never its id: the stored binding, id and
 * all, when the time carried is the one it shows; else the time alone.
 */
export function carriedBinding(
  createdAt: number,
  stored: ClientBinding | null,
): ClientBinding {
  return stored !== null && stored.createdAt === createdAt
    ? stored
    : { id: null, createdAt };
}

/**
 * The SQL condition that a row's `client_id` and `client_created_at`
 * stand for the caller, as `sameClient` decides, or that either recorded
 * nothing (a row from before both, a caller with no record or a Worker
 * from before): by id when both have one, else by creation time. Its
 * parameters are {@link sameClientSqlParams}.
 */
export const SAME_CLIENT_SQL = `(
  (client_id IS NULL AND client_created_at IS NULL)
  OR (? IS NULL AND ? IS NULL)
  OR (client_id IS NOT NULL AND ? IS NOT NULL AND client_id = ?)
  OR ((client_id IS NULL OR ? IS NULL) AND client_created_at = ?)
)`;

/** The parameters of {@link SAME_CLIENT_SQL} for the caller. */
export function sameClientSqlParams(
  caller: ClientBinding,
): readonly (string | number | null)[] {
  const { id, createdAt } = caller;
  return [id, createdAt, id, id, id, createdAt];
}

/**
 * Whether a row's binding stands for the caller, as {@link SAME_CLIENT_SQL}
 * decides: a row or a caller that recorded nothing matches; a caller
 * that sent no id (a Worker from before ids) is compared by creation time.
 */
export function rowStandsFor(
  row: ClientBinding,
  caller: ClientBinding,
): boolean {
  if (!namesClient(row) || !namesClient(caller)) {
    return true;
  }
  return sameClient(caller.id === null ? { ...row, id: null } : row, caller);
}
