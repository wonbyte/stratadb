// Examples for .semguard/rules/authenticated-routes.dl: a function named
// bad... is caught, one named good... is not.

import { handleAdmin } from "./routes/admin";
import { handleKv } from "./routes/kv";
import { handleOAuth, isOAuthPath } from "./routes/oauth";
import { handleConsole, isConsolePath } from "./routes/console";

declare function requireBearerToken(
  r: Request,
  scope: "api" | "admin",
): Promise<string>;
const ADMIN_PREFIX = "/admin/";
declare function enforceRateLimit(r: Request): Promise<void>;
declare function dispatch(r: Request, h: object): Response;
declare function refuseWritesWhenReadOnly(r: Request): Promise<void>;

export async function goodRoute(request: Request, path: string) {
  if (path === "/health") {
    return dispatch(request, { GET: () => new Response("ok") });
  }
  await enforceRateLimit(request);
  await requireBearerToken(
    request,
    path.startsWith(ADMIN_PREFIX) ? "admin" : "api",
  );
  await refuseWritesWhenReadOnly(request);
  if (path === "/") return dispatch(request, {});
  return handleKv(request, path);
}
export async function badLate(request: Request, path: string) {
  if (path.startsWith("/kv/")) return handleKv(request, path);
  await enforceRateLimit(request);
  await requireBearerToken(
    request,
    path.startsWith(ADMIN_PREFIX) ? "admin" : "api",
  );
  return null;
}
export async function badWritable(request: Request, path: string) {
  await enforceRateLimit(request);
  await requireBearerToken(
    request,
    path.startsWith(ADMIN_PREFIX) ? "admin" : "api",
  );
  return handleKv(request, path);
}
export function badOpen(request: Request, path: string) {
  return handleKv(request, path);
}
export async function badUnthrottled(request: Request, path: string) {
  await requireBearerToken(
    request,
    path.startsWith(ADMIN_PREFIX) ? "admin" : "api",
  );
  return handleKv(request, path);
}
// Examples for .semguard/rules/admin-token-routes.dl.
export async function goodAdmin(request: Request, path: string) {
  await enforceRateLimit(request);
  await requireBearerToken(
    request,
    path.startsWith(ADMIN_PREFIX) ? "admin" : "api",
  );
  await refuseWritesWhenReadOnly(request);
  if (path.startsWith(ADMIN_PREFIX)) {
    return handleAdmin(request, path.split("/"));
  }
  return null;
}
export async function badAdminScope(request: Request, path: string) {
  await enforceRateLimit(request);
  await requireBearerToken(request, "api");
  await refuseWritesWhenReadOnly(request);
  if (path.startsWith(ADMIN_PREFIX)) {
    return handleAdmin(request, path.split("/"));
  }
  return null;
}
export async function badAdminBranch(request: Request, path: string) {
  await enforceRateLimit(request);
  await requireBearerToken(
    request,
    path.startsWith(ADMIN_PREFIX) ? "admin" : "api",
  );
  await refuseWritesWhenReadOnly(request);
  if (path.startsWith("/admin")) {
    return handleAdmin(request, path.split("/"));
  }
  return null;
}
// Examples of the OAuth exception (authenticated-routes.dl).
export async function goodOAuth(request: Request, path: string) {
  if (path === "/health") {
    return dispatch(request, { GET: () => new Response("ok") });
  }
  if (isOAuthPath(path)) {
    await enforceRateLimit(request);
    return handleOAuth(request);
  }
  await enforceRateLimit(request);
  await requireBearerToken(
    request,
    path.startsWith(ADMIN_PREFIX) ? "admin" : "api",
  );
  await refuseWritesWhenReadOnly(request);
  return handleKv(request, path);
}
export async function badOAuthUnthrottled(request: Request, path: string) {
  if (isOAuthPath(path)) {
    return handleOAuth(request);
  }
  await enforceRateLimit(request);
  await requireBearerToken(
    request,
    path.startsWith(ADMIN_PREFIX) ? "admin" : "api",
  );
  await refuseWritesWhenReadOnly(request);
  return handleKv(request, path);
}
export async function badOAuthOther(request: Request, path: string) {
  if (isOAuthPath(path)) {
    await enforceRateLimit(request);
    return handleKv(request, path);
  }
  await enforceRateLimit(request);
  await requireBearerToken(
    request,
    path.startsWith(ADMIN_PREFIX) ? "admin" : "api",
  );
  await refuseWritesWhenReadOnly(request);
  return handleKv(request, path);
}
// Examples of the console exception (authenticated-routes.dl).
export async function goodConsole(request: Request, path: string) {
  if (isConsolePath(path)) {
    await enforceRateLimit(request);
    return handleConsole(request);
  }
  await enforceRateLimit(request);
  await requireBearerToken(
    request,
    path.startsWith(ADMIN_PREFIX) ? "admin" : "api",
  );
  await refuseWritesWhenReadOnly(request);
  return handleKv(request, path);
}
export async function badConsoleUnthrottled(request: Request, path: string) {
  if (isConsolePath(path)) {
    return handleConsole(request);
  }
  await enforceRateLimit(request);
  await requireBearerToken(
    request,
    path.startsWith(ADMIN_PREFIX) ? "admin" : "api",
  );
  await refuseWritesWhenReadOnly(request);
  return handleKv(request, path);
}
export async function badConsoleOther(request: Request, path: string) {
  if (isConsolePath(path)) {
    await enforceRateLimit(request);
    return handleKv(request, path);
  }
  await enforceRateLimit(request);
  await requireBearerToken(
    request,
    path.startsWith(ADMIN_PREFIX) ? "admin" : "api",
  );
  await refuseWritesWhenReadOnly(request);
  return handleKv(request, path);
}
export async function badConsoleWider(request: Request, path: string) {
  if (isConsolePath(path) || path.startsWith("/admin/")) {
    await enforceRateLimit(request);
    return handleConsole(request);
  }
  await enforceRateLimit(request);
  await requireBearerToken(
    request,
    path.startsWith(ADMIN_PREFIX) ? "admin" : "api",
  );
  await refuseWritesWhenReadOnly(request);
  return handleKv(request, path);
}
