// Examples for .semguard/rules/scoped-data-routes.dl: a handler named
// handleBad... reaches a shard without a scope check, one named
// handleGood... does not (unchecked is caught once, through
// handleBadLedger; handleGoodKv checks before it hands it on).
// And for ledger-account-scope: readAccount checks the ledger level but not
// the account prefixes (caught); postTransfer checks both before
// moveMoney reaches a shard (allowed). The examples without any check are
// caught by both rules.

import { callOwner } from "./router";
import { requireAccounts, requireKeys, requireLedger } from "./scope";

declare function dispatch(ctx: object, h: object): Response;
declare function validateId(id: string): void;
declare const env: { SHARD: { getByName(name: string): object } };

async function readAccount(ctx: object, id: string) {
  requireLedger(ctx, "read");
  return callOwner(ctx, [id], (shard) => shard.getValue(id));
}
async function postTransfer(ctx: object) {
  requireLedger(ctx, "write");
  requireAccounts(ctx, ["from"]);
  return moveMoney(ctx, "from");
}
async function moveMoney(ctx: object, from: string) {
  return callOwner(ctx, [from], (shard) => shard.getValue(from));
}
async function unchecked(ctx: object, id: string) {
  return callOwner(ctx, [id], (shard) => shard.getValue(id));
}
async function checkedTooLate(ctx: object, id: string) {
  const read = await callOwner(ctx, [id], (shard) => shard.getValue(id));
  requireKeys(ctx, [id]);
  return read;
}
export function handleGoodLedger(ctx: object, id: string) {
  validateId(id);
  return dispatch(ctx, {
    GET: () => readAccount(ctx, id),
    POST: postTransfer,
  });
}
export function handleGoodKv(ctx: object, key: string) {
  validateId(key);
  requireKeys(ctx, [key]);
  return dispatch(ctx, { GET: () => unchecked(ctx, key) });
}
export function handleBadLedger(ctx: object, id: string) {
  validateId(id);
  return dispatch(ctx, { GET: () => unchecked(ctx, id) });
}
export function handleBadLate(ctx: object, id: string) {
  validateId(id);
  return dispatch(ctx, { GET: () => checkedTooLate(ctx, id) });
}
export function handleBadStub(ctx: object, name: string) {
  validateId(name);
  const stub = env.SHARD.getByName(name);
  requireKeys(ctx, [name]);
  return stub;
}
declare const directory: { rebalance(n: number): Promise<void> };
export async function badOperatorCall() {
  return directory.rebalance(4);
}
