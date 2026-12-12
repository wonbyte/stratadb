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
