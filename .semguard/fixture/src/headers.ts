// Examples for .semguard/rules/header-reads-by-constant.dl: a function
// named bad... is caught, one named good... is not.

import { IMPORTED_HEADER } from "./core/config";

const TTL_HEADER = "x-stratadb-ttl";
const ALIAS = TTL_HEADER;
const BUILT_HEADER = "x-stratadb-" + "ttl";

export function goodHeaderNames(request: Request) {
  return [
    request.headers.get("if-match"),
    request.headers.get(TTL_HEADER),
    request.headers.get(ALIAS),
    request.headers.get(IMPORTED_HEADER),
    request.headers.has("cache-control"),
  ];
}
// Found in review: a header name built at run time reads any header past
// the rules that follow one by its name.
export function badHeaderNames(request: Request, name: string) {
  const local = "idempotency-key";
  return [
    request.headers.get("idempotency" + "-key"),
    request.headers.get(`idempotency-key`),
    request.headers.get(name),
    request.headers.get(local),
    request.headers.has(name.toLowerCase()),
    request.headers.get(BUILT_HEADER),
  ];
}
// Found in review: an UPPER_CASE parameter or `let` is no constant.
export function badUpperNames(request: Request, HEADER_NAME: string) {
  let LATER_HEADER = "if-match";
  LATER_HEADER = HEADER_NAME;
  return [request.headers.get(HEADER_NAME), request.headers.get(LATER_HEADER)];
}
// Ways around `.headers.get` (found in review): the headers aliased,
// declared Headers, or copied into a new Headers.
export function badHeaderObjects(request: Request, name: string, h: Headers) {
  const hs = request.headers;
  return [hs.get(name), h.get(name), new Headers(request.headers).get(name)];
}
export function goodHeaderObjects(h: Headers) {
  const fresh = new Headers();
  return [h.get("if-match"), h.has(TTL_HEADER), fresh.get("if-match")];
}
