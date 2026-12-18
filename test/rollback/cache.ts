/**
 * The Cache API's entries, carried from one release's run of the
 * rollback check to the other's: the Workers Cache API cannot list what
 * it holds, so the write phase records every `put` into the default
 * cache (`recordCachePuts`), and the read phase puts the same entries
 * back (`restoreCache`) before it reads anything. The release reading
 * then meets the other release's read-cache entries (value and pointer
 * entries, src/kv/read-cache.ts) as it would after a deploy or a
 * rollback, while the cached copies are still fresh.
 *
 * Copied into the other release's tree as it is: imports nothing from
 * src/.
 */

export interface CacheEntry {
  readonly url: string;
  readonly status: number;
  readonly headers: readonly (readonly [string, string])[];
  /** The body, as base64. */
  readonly body: string;
}

const entries = new Map<string, CacheEntry>();
let installed = false;

function base64(bytes: Uint8Array): string {
  let text = "";
  for (let at = 0; at < bytes.length; at += 0x8000) {
    text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  }
  return btoa(text);
}

/** Records every put into the default cache from now on, the last per URL. */
export function recordCachePuts(): void {
  if (installed) {
    return;
  }
  installed = true;
  const proto = Object.getPrototypeOf(caches.default) as {
    put: (request: RequestInfo | URL, response: Response) => Promise<void>;
  };
  const put = proto.put;
  proto.put = async function (
    this: Cache,
    request: RequestInfo | URL,
    response: Response,
  ): Promise<void> {
    if (this === caches.default) {
      const url =
        typeof request === "string"
          ? request
          : request instanceof URL
            ? request.href
            : request.url;
      const copy = response.clone();
      const body = base64(new Uint8Array(await copy.arrayBuffer()));
      entries.set(url, {
        url,
        status: response.status,
        headers: [...response.headers],
        body,
      });
    }
    return put.call(this, request, response);
  };
}

/** The entries recorded so far. */
export function recordedCache(): CacheEntry[] {
  return [...entries.values()];
}

/** Puts recorded entries back into the default cache. */
export async function restoreCache(
  recorded: readonly CacheEntry[],
): Promise<void> {
  for (const entry of recorded) {
    const body = Uint8Array.from(atob(entry.body), (c) => c.charCodeAt(0));
    // semguard: -typescript/no-await-in-loop -- a few entries, in order
    await caches.default.put(
      entry.url,
      new Response(body, {
        status: entry.status,
        headers: new Headers([...entry.headers]),
      }),
    );
  }
}
