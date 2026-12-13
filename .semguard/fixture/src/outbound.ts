// Examples for .semguard/rules/no-outbound-requests.dl and
// no-cors-headers.dl: a function named bad... is caught, one named
// good... is not.

import { connect } from "cloudflare:sockets";

export async function badFetch(url: string) {
  return fetch(url);
}
export function badSocket(host: string) {
  return connect(host);
}
export function badCors() {
  return new Response("{}", {
    headers: { "Access-Control-Allow-Origin": "*" },
  });
}
export function badCorsSet(response: Response) {
  response.headers.set("access-control-allow-credentials", "true");
}
export function goodHeaders() {
  return new Response("{}", {
    headers: { "x-content-type-options": "nosniff" },
  });
}
export async function badFetchAlias(url: string) {
  const send = fetch;
  return send(url);
}
export async function badFetchReflect(url: string) {
  return Reflect.apply(fetch, null, [url]);
}
export async function badFetchMember(url: string) {
  return (globalThis as { fetch: typeof fetch })["fetch"](url);
}
export default {
  async fetch(request: Request): Promise<Response> {
    return goodHeaders();
  },
};
export function badCorsBuilt(headers: Headers) {
  headers.set(`Access-Control-Allow-Origin`, "*");
  headers.set("Access-" + "Control-Allow-Origin", "*");
}
// Templates with substitutions (semguard 0.10 shows their literal parts).
export function badCorsTemplate(headers: Headers, part: string) {
  headers.set(`Access-${part}-Allow-Origin`, "*");
  headers.set(`${part}Control-Allow-Origin`, "*");
  headers.set(`x-${part}-Access-Control-Max-Age`, "1");
}
export function goodBuilt(headers: Headers, name: string) {
  headers.set(`x-${name}-control`, "1");
  headers.set("x-" + name, "1");
}
// Found in review: the global object searched by a name the rule cannot
// read.
export async function badFetchHidden(url: string, name: string) {
  await (Reflect.get(globalThis, "fet" + "ch") as typeof fetch)(url);
  await (globalThis as Record<string, typeof fetch>)[name]!(url);
  return (self as unknown as Record<string, typeof fetch>)["fe" + "tch"]!(url);
}
export function goodReflect(target: object) {
  return Reflect.ownKeys(target);
}
