// Examples for .semguard/rules/mcp-reaches-data-routes-only.dl (and
// admin-token-routes.dl): the data routing reaches no /admin handler.
// A function named bad... is caught, one named good... is not.

import { handleAdmin } from "./admin";
import { handleKv } from "./kv";

export function refuseWritesWhenReadOnly(ctx: object): void {
  void ctx;
}
export function handleData(ctx: object) {
  return handleKv(ctx, "k");
}
export function badDataToAdmin(request: Request) {
  return handleAdmin(request, []);
}
