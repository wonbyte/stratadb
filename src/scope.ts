/**
 * Enforcing a token's scope (clients.ts): which keys, how much of the
 * ledger, and which ledger accounts, a request may touch. Checked in the routes, before any shard is
 * called, so a refused request changes nothing and reveals nothing about
 * the data it named.
 */

import type { LedgerAccess } from "./clients";
import { DomainError } from "./errors";
import type { RequestContext } from "./http";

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
 * an account does not: see `postTransfer` (routes-ledger.ts).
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
