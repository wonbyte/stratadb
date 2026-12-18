// Examples for .semguard/rules/mcp-reaches-data-routes-only.dl (and
// admin-token-routes.dl): the data routing reaches no /admin handler.
// A function named bad... is caught, one named good... is not.

import { handleAdmin } from "./admin";
import { handleKv } from "./kv";

export function refuseWritesWhenReadOnly(ctx: object): void {
  void ctx;
}
// For gated-data-routes: the one way in to the data routing sends a
// write through its gate and a read through the suspension check.
declare const gatedWrite: (ctx: object, go: () => object) => object;
declare function refuseSuspended(ctx: object): Promise<void>;
export function handleData(ctx: object) {
  if (ctx === null) return gatedWrite(ctx, () => handleKv(ctx, "k"));
  return refuseSuspended(ctx).then(() => handleKv(ctx, "k"));
}
export function badDataToAdmin(request: Request) {
  return handleAdmin(request, []);
}
