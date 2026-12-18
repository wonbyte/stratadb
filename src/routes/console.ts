/**
 * The operator console: `GET /admin/console`, one static HTML page with
 * its script and styles inline, for an operator to see the cluster and
 * act in an incident without writing curl (THREAT-MODEL.md, S20).
 *
 * Served only when the deployment's `ADMIN_CONSOLE` variable is "on"
 * (cloudflare.config.ts; off unless an operator sets it, and no request
 * can turn it on). Otherwise `isConsolePath` is false and the path is
 * routed like any other: a bearer token first, then 404, exactly as a
 * release without the console answers it.
 *
 * The page itself is public, like /health: it holds no data and no
 * secret, so it is served before authentication, rate limited per address
 * first (`route`, src/index.ts; semguard `authenticated-routes`). It is
 * the bytes `scripts/build-console.mjs` builds from `operator-console/`
 * into `console-page.ts`, which the check keeps up to date. Everything it
 * shows comes from the existing `/admin` routes, which it calls with the
 * admin token the operator pastes in: that token stays in the script's
 * memory, never in storage, a cookie or the URL (semguard
 * `console-token-in-memory`), and every request of the console is as
 * authenticated as one sent by curl. The page widens nothing: it is a
 * client of the API, and an attacker who can load it learns only that
 * the console is on.
 *
 * Its Content-Security-Policy lets the inline script and style run only
 * by their SHA-256 (computed by the build), connects only to this origin,
 * refuses framing, `<base>`, forms and every other source, and requires
 * Trusted Types, so that no string can reach an HTML sink in Chromium
 * even by mistake; the script writes text only (`textContent`).
 *
 * This module reaches nothing but its own page: no Durable Object, KV, R2
 * or other route (semguard `authenticated-routes`).
 */

import { dispatch, type RequestContext } from "../worker/http";
import { CONSOLE_CSP, CONSOLE_HEADERS, CONSOLE_HTML } from "./console-page";

/** Where the console is served. */
export const CONSOLE_PATH = "/admin/console";

/** The value of `ADMIN_CONSOLE` that turns the console on. */
const CONSOLE_ON = "on";

/**
 * Whether this request is for the console and the deployment serves it:
 * `ADMIN_CONSOLE` is "on", the path is exactly /admin/console and the
 * method reads. A string comparison: free when the console is off.
 */
export function isConsolePath(
  path: string,
  method: string,
  env: Cloudflare.Env,
): boolean {
  return (
    env.ADMIN_CONSOLE === CONSOLE_ON &&
    path === CONSOLE_PATH &&
    (method === "GET" || method === "HEAD")
  );
}

/**
 * The page's headers and its Content-Security-Policy are built with it
 * (scripts/build-console.mjs), so that the browser test serves the very
 * same; test/routes/console.test.ts pins their values.
 */
export { CONSOLE_CSP, CONSOLE_HEADERS };

/** GET (and HEAD) /admin/console: the page, with no lookup of any kind. */
export function handleConsole(
  ctx: RequestContext,
): Promise<Response> | Response {
  return dispatch(ctx, {
    GET: () => new Response(CONSOLE_HTML, { headers: CONSOLE_HEADERS }),
  });
}
