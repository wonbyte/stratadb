// Examples for .semguard/rules/mcp-reaches-data-routes-only.dl in the
// tools' file: a tool describes a request and calls no route, so even a
// gated handleData is caught here. A function named bad... is caught, one
// named good... is not.

import { handleData, refuseWritesWhenReadOnly } from "./data";
import { callOwner } from "../cluster/router";

export function goodTool(key: string) {
  return { method: "GET", path: `/kv/${encodeURIComponent(key)}` };
}
export function badGatedCall(ctx: object) {
  refuseWritesWhenReadOnly(ctx);
  return handleData(ctx);
}
export function badRouter() {
  return callOwner;
}
