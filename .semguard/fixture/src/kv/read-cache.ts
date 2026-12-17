// Examples for .semguard/rules/cache-namespace.dl, as src/kv/read-cache.ts: a
// function named bad... is caught, one named good... is not.

interface Store {
  match(url: string): Promise<Response | undefined>;
  put(url: string, response: Response): Promise<void>;
}

export function goodStore(): Store {
  return {
    match: (url) => caches.default.match(url),
    put: (url, response) => caches.default.put(url, response),
  };
}
function pointerUrl(origin: string, key: string): string {
  return `${origin}/pointer/${encodeURIComponent(key)}`;
}
export async function goodRead(store: Store, origin: string, key: string) {
  return store.match(pointerUrl(origin, key));
}
export async function badRead(store: Store, request: Request) {
  return store.match(request.url);
}
