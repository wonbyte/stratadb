// Examples for .semguard/rules/client-encodes-paths.dl: a function named
// bad... is caught, one named good... is not.

declare function send(request: object): Promise<Response>;
declare function segment(value: string, label: string): string;
declare function keyPath(key: string): string;

export async function goodRequests(key: string, id: string) {
  await send({ method: "GET", path: "/kv" });
  await send({
    method: "PUT",
    path: keyPath(key),
    headers: { "idempotency-key": crypto.randomUUID() },
  });
  await send({ method: "PUT", path: `/ledger/accounts/${segment(id, "id")}` });
  await send({
    method: "POST",
    path: "/ledger/transfers",
    headers: { "idempotency-key": id },
  });
}
export async function badRequests(key: string, id: string) {
  await send({ method: "GET", path: `/ledger/accounts/${id}` });
  await send({ method: "DELETE", path: keyPath(key) });
  await send({ method: "POST", path: "/transactions/commit", headers: {} });
}

// For .semguard/rules/error-codes-complete.dl: a union missing codes of
// the rule's list is caught on its declaration's line.
export type StrataErrorCode = "invalid_request" | "network" | (string & {});

// For .semguard/rules/console-only-in-log.dl: the client never logs.
export function badLogging(error: unknown) {
  console.warn("request failed", error);
}

// For .semguard/rules/client-bodies-typed.dl: a body read anywhere but
// readBody (found in review: json() and get() read it after the attempt's
// time limit, where a dropped connection was a raw TypeError).
export async function readBody(response: Response): Promise<Uint8Array> {
  const reader = response.body!.getReader();
  const chunks = await Promise.all([reader.read()]);
  return chunks[0]!.value ?? new Uint8Array(0);
}
export async function badBodies(response: Response) {
  const text = await response.text();
  const parsed: unknown = await response.clone().json();
  const bytes = new Uint8Array(await response.arrayBuffer());
  return [text, parsed, bytes];
}
