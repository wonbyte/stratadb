// Examples for .semguard/rules/cache-namespace.dl: a function named
// bad... is caught, one named good... is not; this cacheOrigin reads the
// request's Host header, which is caught too.

declare function readThroughCache(deps: object): Promise<Response>;
declare const env: { DEPLOYMENT: string };

export function cacheOrigin(request: Request): string {
  return `https://stratadb-cache/${encodeURIComponent(env.DEPLOYMENT)}/${request.headers.get("host")}`;
}
export async function goodCached() {
  return readThroughCache({ origin: cacheOrigin(new Request("x")) });
}
export async function badCached(request: Request) {
  await caches.default.delete(request.url);
  return readThroughCache({ origin: new URL(request.url).origin });
}
