// Examples for .semguard/rules/authenticated-routes.dl: a function named
// bad... is caught, one named good... is not.

import { handleKv } from "./routes-kv";

declare function requireBearerToken(r: Request): Promise<string>;
declare function enforceRateLimit(r: Request): Promise<void>;
declare function dispatch(r: Request, h: object): Response;

export async function goodRoute(request: Request, path: string) {
  if (path === "/health") {
    return dispatch(request, { GET: () => new Response("ok") });
  }
  await enforceRateLimit(request);
  await requireBearerToken(request);
  if (path === "/") return dispatch(request, {});
  return handleKv(request, path);
}
export async function badLate(request: Request, path: string) {
  if (path.startsWith("/kv/")) return handleKv(request, path);
  await enforceRateLimit(request);
  await requireBearerToken(request);
  return null;
}
export function badOpen(request: Request, path: string) {
  return handleKv(request, path);
}
export async function badUnthrottled(request: Request, path: string) {
  await requireBearerToken(request);
  return handleKv(request, path);
}
