// Examples for .semguard/rules/idempotency-header-validated.dl: a function
// named bad... is caught, one named good... is not.

declare const IDEMPOTENCY_KEY_HEADER: string;
declare function validateId(id: unknown, label: string): asserts id is string;
declare function send(key: string): Promise<void>;

export async function goodKey(request: Request) {
  const key = request.headers.get(IDEMPOTENCY_KEY_HEADER);
  if (key === null) {
    return;
  }
  validateId(key, "Idempotency-Key");
  await send(key);
}
export async function badKeys(request: Request) {
  const unchecked = request.headers.get("Idempotency-Key");
  await send(unchecked ?? "");
  const late = request.headers.get(IDEMPOTENCY_KEY_HEADER);
  await send(late ?? "");
  validateId(late, "Idempotency-Key");
  await send(request.headers.get(IDEMPOTENCY_KEY_HEADER) ?? "");
}
const IDEMPOTENCY = "idempotency-key";
export async function badKeysAround(request: Request) {
  const renamed = request.headers.get(IDEMPOTENCY);
  await send(renamed ?? "");
  await send(Object.fromEntries(request.headers)["idempotency-key"] ?? "");
}
export async function goodRenamed(request: Request) {
  const key = request.headers.get(IDEMPOTENCY);
  validateId(key, "Idempotency-Key");
  return [key, request.headers.has("if-match")];
}
// Found in review: an alias of the constant was not followed.
export async function badAliased(request: Request) {
  const H2 = IDEMPOTENCY_KEY_HEADER;
  const raw = request.headers.get(H2);
  await send(raw ?? "");
}
export const EXPORTED_ALIAS = IDEMPOTENCY;
export async function goodAliased(request: Request) {
  const H2 = IDEMPOTENCY_KEY_HEADER;
  const key = request.headers.get(H2);
  validateId(key, "Idempotency-Key");
  await send(key);
}
