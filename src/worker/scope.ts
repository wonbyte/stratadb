/**
 * Enforcing a token's scope (clients.ts): which keys, how much of the
 * ledger, and which ledger accounts, a request may touch. Checked in the routes, before any shard is
 * called, so a refused request changes nothing and reveals nothing about
 * the data it named.
 */

import type { LedgerAccess } from "./clients";
import { DomainError } from "../core/errors";
import type { RequestContext } from "./http";
import { MAX_ID_BYTES } from "../core/validation";
import { AUTO_KEY_PREFIX, validateClientIdempotencyKey } from "../kv/kv";

/**
 * The `Idempotency-Key` request header: a transfer's id, or the key a
 * key-value, transaction, change-set, undo, saga, branch, lease or queue
 * write is replayed by.
 */
export const IDEMPOTENCY_KEY_HEADER = "idempotency-key";

const LEDGER_RANK: Readonly<Record<LedgerAccess, number>> = {
  none: 0,
  read: 1,
  write: 2,
  system: 3,
};

/**
 * @throws DomainError `forbidden` when a key is outside the token's key
 *   prefixes.
 */
export function requireKeys(ctx: RequestContext, keys: Iterable<string>): void {
  const prefixes = ctx.scope.keys;
  if (prefixes === null) {
    return;
  }
  for (const key of keys) {
    if (!prefixes.some((prefix) => key.startsWith(prefix))) {
      throw new DomainError(
        "forbidden",
        "this token may not use that key: it is outside the token's key prefixes",
      );
    }
  }
}

/**
 * A listing stays inside one of the token's prefixes when its own prefix
 * starts with one.
 * @throws DomainError `forbidden` otherwise.
 */
export function requirePrefix(ctx: RequestContext, prefix: string): void {
  requireKeys(ctx, [prefix]);
}

/**
 * @throws DomainError `forbidden` when the token's ledger access is below
 *   `needed`.
 */
export function requireLedger(
  ctx: RequestContext,
  needed: Exclude<LedgerAccess, "none">,
): void {
  if (LEDGER_RANK[ctx.scope.ledger] < LEDGER_RANK[needed]) {
    throw new DomainError(
      "forbidden",
      needed === "system"
        ? "this token may not open system accounts"
        : `this token's ledger access is ${ctx.scope.ledger}; this needs ${needed}`,
    );
  }
}

/**
 * Opening, reading and transferring out of an account need its id to be
 * under one of the token's account prefixes (when it has any). Crediting
 * an account does not: see `postTransfer` (routes/ledger.ts).
 * @throws DomainError `forbidden` when an account is outside them.
 */
export function requireAccounts(
  ctx: RequestContext,
  accountIds: Iterable<string>,
): void {
  const prefixes = ctx.scope.accounts;
  if (prefixes === null) {
    return;
  }
  for (const accountId of accountIds) {
    if (!prefixes.some((prefix) => accountId.startsWith(prefix))) {
      throw new DomainError(
        "forbidden",
        "this token may not use that account: it is outside the token's account prefixes",
      );
    }
  }
}

/**
 * A transfer id is the idempotency key of a transfer. It is remembered per
 * account, but a coordinator is named after the id alone, so reusing one
 * for other accounts may be refused: transfer ids are best treated as one
 * namespace for the whole deployment (docs/api.md, "Ledger"). A client with account prefixes
 * names its transfers under one of them too, so that it can neither take
 * an id another tenant will use (answering it `idempotency_conflict` or
 * `transfer_in_progress`) nor learn, from such an answer, that another
 * tenant used one.
 * @throws DomainError `forbidden` when the id is outside them.
 */
export function requireTransferId(
  ctx: RequestContext,
  transferId: string,
): void {
  const prefixes = ctx.scope.accounts;
  if (prefixes === null) {
    return;
  }
  if (!prefixes.some((prefix) => transferId.startsWith(prefix))) {
    throw new DomainError(
      "forbidden",
      "this token's transfer ids (Idempotency-Key) must start with one of its account prefixes",
    );
  }
}

/**
 * The idempotency key a key-value write or transaction is stored under.
 *
 * Idempotency records are kept per slot, keyed by the key alone, so two
 * clients writing keys of one slot would share them: one could answer the
 * other `idempotency_conflict`, or learn that it used a key. A client with
 * key prefixes, which may touch only its own keys, gets keys of its own:
 * `@<client>:<key>`, or `@<client>.<SHA-256 of the key>` when that would
 * be longer than an id may be. Client names have neither `:` nor `.`, so
 * no two clients' keys meet. `API_TOKEN` and clients without key prefixes
 * may write every key anyway and keep the key as sent; a key sent with a
 * leading `@` is refused (`validateClientIdempotencyKey`, kv.ts), so such
 * a key can never be one stored for a scoped client.
 *
 * Which form a client's keys take follows its scope: a client deleted and
 * created again with key prefixes added or removed looks for the other
 * form, and a retry across that change does not find its first attempt.
 *
 * A retry that spans the deploy of this change (or a rollback of it) looks
 * for the other form and does not find the first attempt's record.
 */
export async function storedIdempotencyKey(
  ctx: RequestContext,
  key: string,
): Promise<string> {
  if (ctx.scope.keys === null) {
    return key;
  }
  const plain = `@${ctx.client}:${key}`;
  if (plain.length <= MAX_ID_BYTES) {
    return plain;
  }
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)),
  );
  const encoded = btoa(String.fromCharCode(...digest))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
  return `@${ctx.client}.${encoded}`;
}

/**
 * The request's `Idempotency-Key`, which the route requires: checked
 * (`validateClientIdempotencyKey`) and in the form stored for the client
 * (`storedIdempotencyKey`). The one place the routes that need a key read
 * the header (semguard `idempotency-keys-client-scoped`).
 * @throws DomainError `invalid_request` when it is missing or malformed.
 */
export async function requiredIdempotencyKey(
  ctx: RequestContext,
): Promise<string> {
  const supplied = ctx.request.headers.get(IDEMPOTENCY_KEY_HEADER);
  if (supplied === null) {
    throw new DomainError(
      "invalid_request",
      "the Idempotency-Key header is required",
    );
  }
  validateClientIdempotencyKey(supplied);
  return storedIdempotencyKey(ctx, supplied);
}

/**
 * The idempotency key of a write whose `Idempotency-Key` is optional
 * (a key, lease or queue write; a branch's key write): the client's, in
 * its stored form, or one made for this request (`auto:<uuid>`), so that
 * the Worker's own retries of the request replay rather than act twice.
 * @throws DomainError `invalid_request` when the one sent is malformed.
 */
export async function optionalIdempotencyKey(
  ctx: RequestContext,
): Promise<string> {
  const supplied = ctx.request.headers.get(IDEMPOTENCY_KEY_HEADER);
  if (supplied === null) {
    return `${AUTO_KEY_PREFIX}${crypto.randomUUID()}`;
  }
  validateClientIdempotencyKey(supplied);
  return storedIdempotencyKey(ctx, supplied);
}

/**
 * Refuses a direct write of a key under one of the prefixes the client's
 * policy reserves for change sets (`policy.requireChangesets`,
 * clients.ts): those writes need an operator's review, so the client
 * stages them (POST /changesets, routes/changesets.ts) instead. Checked
 * with the scope, before any shard call, on every route that writes keys
 * (PUT and DELETE /kv/<key>, /transactions/commit, /kv-undo) and their
 * dry runs; MCP tool calls reach those routes (THREAT-MODEL.md, I52).
 * @throws DomainError `changeset_required`.
 */
export function requireDirectWrites(
  ctx: RequestContext,
  keys: Iterable<string>,
): void {
  const prefixes = ctx.policy.requireChangesets?.prefixes ?? null;
  if (prefixes === null) {
    return;
  }
  for (const key of keys) {
    if (prefixes.some((prefix) => key.startsWith(prefix))) {
      throw new DomainError(
        "changeset_required",
        "writes under this key prefix need an operator's review: stage them as a change set (POST /changesets)",
      );
    }
  }
}

/**
 * The key prefixes a search may look under (src/routes/search.ts): the
 * request's `prefix`, which must lie inside the token's key prefixes as a
 * listing's must (requirePrefix), or, without one, the token's own key
 * prefixes ("" for a token that may read every key). A search reaches
 * nothing outside them: they bound the shards' and the vector index's
 * queries, and every hit is checked against them again.
 * @throws DomainError `forbidden` for a prefix outside the token's.
 */
export function requireSearchScope(
  ctx: RequestContext,
  prefix: string | null,
): readonly string[] {
  if (prefix !== null) {
    requireKeys(ctx, [prefix]);
    return [prefix];
  }
  return ctx.scope.keys ?? [""];
}
