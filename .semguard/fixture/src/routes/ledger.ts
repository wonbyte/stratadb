// Examples for .semguard/rules/scoped-data-routes.dl: a handler named
// handleBad... reaches a shard without a scope check, one named
// handleGood... does not (unchecked is caught once, through
// handleBadLedger; handleGoodKv checks before it hands it on).
// And for ledger-account-scope: readAccount checks the ledger level but not
// the account prefixes (caught); postTransfer checks both before
// moveMoney reaches a shard (allowed). The examples without any check are
// caught by both rules.
// And for transfer-id-scoped: transferChecked checks the transfer id
// before its one-shard transfer (allowed); transferUnchecked does not
// (caught).

import { callOwner, callSharedOwner } from "../cluster/router";
import {
  requireAccounts,
  requireKeys,
  requireLedger,
  requireTransferId,
} from "../worker/scope";

declare function dispatch(ctx: object, h: object): Response;
declare function validateId(id: string): void;
declare const env: {
  SHARD: { getByName(name: string): object };
  COORDINATOR: {
    getByName(name: string): { run(id: string): Promise<object> };
  };
};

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
async function transferChecked(ctx: object) {
  requireLedger(ctx, "write");
  requireAccounts(ctx, ["from"]);
  requireTransferId(ctx, "from.1");
  return callSharedOwner(ctx, ["from", "to"], (shard) =>
    shard.transfer("from.1"),
  );
}
async function transferUnchecked(ctx: object) {
  requireLedger(ctx, "write");
  requireAccounts(ctx, ["from"]);
  return callSharedOwner(ctx, ["from", "to"], (shard) =>
    shard.transfer("other.1"),
  );
}
// Found in review: the money-moving RPCs called by name, not through
// callSharedOwner or coordinatorFor, before the check.
async function transferThroughCallOwner(ctx: object) {
  requireLedger(ctx, "write");
  requireAccounts(ctx, ["from"]);
  const moved = await callOwner(ctx, ["from"], (shard) =>
    shard.transfer("other.2"),
  );
  requireTransferId(ctx, "other.2");
  return moved;
}
async function transferThroughCoordinator(ctx: object) {
  requireLedger(ctx, "write");
  requireAccounts(ctx, ["from"]);
  return env.COORDINATOR.getByName("pool#1").run("other.3");
}
// Accepted: the check is by line, not by branch (review judges a
// conditional check).
async function transferCheckedInBranch(ctx: object, strict: boolean) {
  requireLedger(ctx, "write");
  requireAccounts(ctx, ["from"]);
  if (strict) requireTransferId(ctx, "from.4");
  return env.COORDINATOR.getByName("pool#1").run("from.4");
}
export function handleTransfers(ctx: object, which: string) {
  validateId(which);
  return dispatch(ctx, {
    POST: which === "checked" ? transferChecked : transferUnchecked,
    PUT: which === "owner" ? transferThroughCallOwner : transferCheckedInBranch,
    PATCH: transferThroughCoordinator,
  });
}

// Examples for .semguard/rules/server-timing-api-token-only.dl: a
// function named bad... is caught, one named good... is not.
declare const DEFAULT_CLIENT: string;
const SERVER_TIMING_HEADER = "server-timing";
export function goodTiming(client: string) {
  return client === DEFAULT_CLIENT ? { [SERVER_TIMING_HEADER]: "x" } : {};
}
export function goodTimingIf(client: string, headers: Headers) {
  if (client === DEFAULT_CLIENT) {
    headers.set("Server-Timing", "x");
  }
}
export function badTiming(client: string, headers: Headers) {
  headers.set(SERVER_TIMING_HEADER, "x");
  if (client !== DEFAULT_CLIENT) {
    headers.set("server-timing", "x");
  }
  return client === DEFAULT_CLIENT ? {} : { [SERVER_TIMING_HEADER]: "x" };
}
// Found in review: a test that only contains the comparison.
export function badTimingTests(client: string, headers: Headers) {
  if (!(client === DEFAULT_CLIENT)) {
    headers.set("server-timing", "x");
  }
  if (client === DEFAULT_CLIENT || client !== "") {
    headers.set("server-timing", "x");
  }
}
export function goodTimingConjunct(client: string, on: boolean) {
  return on && client === DEFAULT_CLIENT ? { [SERVER_TIMING_HEADER]: "x" } : {};
}
// Found in review: the header as an object literal's key.
export function badTimingKey() {
  return new Response(null, { headers: { "Server-Timing": "x" } });
}
export function goodTimingKey(client: string) {
  if (client === DEFAULT_CLIENT) {
    return new Response(null, { headers: { "Server-Timing": "x" } });
  }
  return new Response(null, { headers: { "content-type": "text/plain" } });
}

// Examples for .semguard/rules/data-routes-reach-objects-via-router.dl
// (with handleBadStub and the transfers through env.COORDINATOR above).
declare function coordinatorFor(
  env: object,
  id: string,
): { run(id: string): Promise<object> };
export function badNamespaces(ctx: { env: Record<string, object> }) {
  const { DIRECTORY } = ctx.env;
  return [DIRECTORY, ctx.env["SHARD"]];
}
export function goodHelper(ctx: { env: object }) {
  return coordinatorFor(ctx.env, "from.5");
}

// For scoped-data-routes (found in review): a call on the bucket itself
// before the scope check is caught; after it, allowed.
declare const objects: {
  BACKUPS: { head(key: string): Promise<object | null> };
};
export async function handleBadObject(ctx: object, key: string) {
  validateId(key);
  const head = await objects.BACKUPS.head(key);
  requireKeys(ctx, [key]);
  return head;
}
export async function handleGoodObject(ctx: object, key: string) {
  validateId(key);
  requireKeys(ctx, [key]);
  return objects.BACKUPS.head(key);
}
