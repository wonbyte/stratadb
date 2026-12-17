// Examples for .semguard/rules/mcp-reaches-data-routes-only.dl: a tool
// call reaches the data only through handleData, after the read-only
// gate. A function named bad... is caught, one named good... is not.

import { handleData, refuseWritesWhenReadOnly } from "./data";
import { handleKv } from "./kv";
import { callOwner } from "../cluster/router";

export function goodToolCall(ctx: object) {
  refuseWritesWhenReadOnly(ctx);
  return handleData(ctx);
}
export function badUngated(ctx: object) {
  return handleData(ctx);
}
export function badLateGate(ctx: object) {
  const response = handleData(ctx);
  refuseWritesWhenReadOnly(ctx);
  return response;
}
export function badOtherHandler(ctx: object) {
  return handleKv(ctx, "k");
}
export function badRouter() {
  return callOwner;
}
