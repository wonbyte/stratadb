// Examples for .semguard/rules/validated-path-params.dl and
// worker-holds-no-storage.dl: a function named bad... is caught, one
// named good... (or a handler that isn't) is not.

declare function validateKey(key: string): void;
declare function validateId(id: unknown, label: string): asserts id is string;
declare function dispatch(ctx: object, h: object): Response;
declare function callOwner(k: string[], f: () => void): Response;
declare function readValue(ctx: object, key: string): Response;

export function handleKv(ctx: object, key: string) {
  validateKey(key);
  return dispatch(ctx, { GET: () => readValue(ctx, key) });
}
export function handleLedger(ctx: object, segments: readonly string[]) {
  const [collection, id] = segments;
  if (collection !== "accounts" || id === undefined) return null;
  validateId(id, "accountId");
  return callOwner([id], () => undefined);
}
export function handleAdmin(ctx: object, segments: readonly string[]) {
  const [first, name] = segments;
  if (first === "shards" && name !== undefined) return handleShard(ctx, name);
  return null;
}
export function handleShard(ctx: object, name: string) {
  validateId(name, "shard name");
  return readValue(ctx, name);
}
export function handleBadKv(ctx: object, key: string) {
  return dispatch(ctx, { GET: () => readValue(ctx, key) });
}
export function handleBadLedger(ctx: object, segments: readonly string[]) {
  const [, id] = segments;
  const response = callOwner([`${id}`], () => undefined);
  validateId(id, "accountId");
  return response;
}
export function badStorage(ctx: { storage: { sql: object } }) {
  return ctx.storage.sql;
}

// Examples for .semguard/rules/idempotency-keys-client-scoped.dl.
declare const IDEMPOTENCY_KEY_HEADER: string;
declare function validateClientIdempotencyKey(key: unknown): void;
declare function storedIdempotencyKey(ctx: object, key: string): string;
declare function commit(key: string): Response;
export function goodStoredKey(ctx: object, request: Request) {
  const supplied = request.headers.get(IDEMPOTENCY_KEY_HEADER);
  if (supplied === null) return null;
  validateClientIdempotencyKey(supplied);
  return commit(storedIdempotencyKey(ctx, supplied));
}
export function badRawKey(ctx: object, request: Request) {
  const supplied = request.headers.get(IDEMPOTENCY_KEY_HEADER);
  if (supplied === null) return null;
  validateClientIdempotencyKey(supplied);
  storedIdempotencyKey(ctx, supplied);
  return commit(supplied);
}
export function badNeverStored(request: Request) {
  const sent = request.headers.get("Idempotency-Key");
  validateClientIdempotencyKey(sent);
  const alias = sent as string;
  return alias;
}
// Found in review: an alias of the header's name, and a name built at run
// time, each read the raw key past the rule.
export async function badAliasedHeader(ctx: object, request: Request) {
  const H2 = IDEMPOTENCY_KEY_HEADER;
  const raw = request.headers.get(H2)!;
  validateClientIdempotencyKey(raw);
  return commit(storedIdempotencyKey(ctx, "x") && raw);
}
export function badBuiltHeaderName(request: Request) {
  const joined = request.headers.get("idempotency" + "-key");
  const templated = request.headers.get(`idempotency-key`);
  return commit(`${joined}${templated}`);
}
const KEY_HEADER = IDEMPOTENCY_KEY_HEADER;
export function goodAliasedHeader(ctx: object, request: Request) {
  const supplied = request.headers.get(KEY_HEADER);
  if (supplied === null) return null;
  validateClientIdempotencyKey(supplied);
  return commit(storedIdempotencyKey(ctx, supplied));
}
