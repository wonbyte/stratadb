// Examples for .semguard/rules/authenticated-routes.dl, the console
// exception: the console's module reaches nothing but its page and the
// http helpers.

import { handleKv } from "./kv";

export function isConsolePath(path: string): boolean {
  return path === "/admin/console";
}

export function handleConsole(request: Request): Response {
  return new Response(request.url);
}

// Caught: the console's module reaches a data route.
export function badConsoleReachesData(request: Request, path: string) {
  return handleKv(request, path);
}
