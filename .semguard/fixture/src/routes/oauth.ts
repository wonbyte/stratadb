// Examples for .semguard/rules/authenticated-routes.dl, the OAuth
// exception: the public paths are a Set of the listed literals, read only
// by isOAuthPath, and this module reaches no other route module.

import { handleKv } from "./kv";

const OAUTH_PATHS: ReadonlySet<string> = new Set([
  "/.well-known/oauth-authorization-server",
  "/oauth/token",
  // Caught: not one of the OAuth paths.
  "/kv/open",
]);

export function isOAuthPath(path: string): boolean {
  return OAUTH_PATHS.has(path);
}

export function handleOAuth(request: Request): Response {
  return new Response(request.url);
}

// Caught: the OAuth module reaches a data route.
export function badOAuthReachesData(request: Request, path: string) {
  return handleKv(request, path);
}
