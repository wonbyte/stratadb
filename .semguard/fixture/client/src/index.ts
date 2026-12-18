// Examples for .semguard/rules/client-encodes-paths.dl: a function named
// bad... is caught, one named good... is not.

declare function send(request: object): Promise<Response>;
declare function segment(value: string, label: string): string;
declare function keyPath(key: string): string;
declare function branchPath(branch: string, path: string): string;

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
  await send({ method: "GET", path: branchPath(id, "/kv") });
}
export async function badRequests(key: string, id: string) {
  await send({ method: "GET", path: `/ledger/accounts/${id}` });
  await send({ method: "DELETE", path: keyPath(key) });
  await send({ method: "POST", path: "/transactions/commit", headers: {} });
  await send({ method: "GET", path: branchPath(id, `/kv/${key}`) });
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
// Ways around a method call (found in review): a body iterated or piped,
// a body method called through call/apply.
export async function badBodyStreams(response: Response) {
  for await (const chunk of response.body!) {
    void chunk;
  }
  const piped = response.body!.pipeThrough(new TextDecoderStream());
  const text = await Response.prototype.text.call(response);
  const fetched = await fetch("https://example.invalid/", {
    redirect: "manual",
  });
  const stream = fetched.body;
  return [piped, text, stream];
}
export async function goodBodyCancel(response: Response) {
  await response.body?.cancel();
  const answer = { body: new Uint8Array(0) };
  return answer.body;
}
// More ways around it (found in review): a method taken without a call,
// through Reflect.apply or by a computed name, and a body destructured.
export async function badBodyIndirect(r: Response, m: string) {
  const text = r.text.bind(r);
  const viaReflect = Reflect.apply(Response.prototype.json, r, []);
  const computed = (r as unknown as Record<string, () => unknown>)[m];
  const { body } = r;
  return [await text(), viaReflect, computed, body];
}

// For .semguard/rules/client-errors-quote-no-input.dl: a caught error's
// message (which quotes the token, a key) copied into the client's error.
declare function transportError(error: unknown): Error;
declare function errorName(error: unknown): string;
export function badQuoted(token: string) {
  try {
    new Headers({ authorization: `Bearer ${token}` });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const text = `cannot build: ${error}`;
    return [reason, text, new Error("cannot build", { cause: error })];
  }
  return [];
}
// Ways around it (found in review): an alias, a cast or `!`, a `+`, a
// computed member, an array joined, a destructured binding, a `.catch`
// callback's parameter, and a mapper quoting what it was handed.
export async function badQuotedIndirect(token: string, done: Promise<void>) {
  try {
    new Headers({ authorization: `Bearer ${token}` });
  } catch (error) {
    const alias = error;
    const cast = (alias as Error)!.stack;
    const plus = "cannot build: " + error;
    const computed = (error as Record<string, unknown>)["message"];
    const joined = [error].join();
    const { message } = error as Error;
    return [cast, plus, computed, joined, message];
  }
  try {
    new Headers({ authorization: `Bearer ${token}` });
  } catch ({ message }) {
    return [message];
  }
  await done.catch((failure: unknown) => {
    throw new Error(`failed: ${failure}`);
  });
  return [];
}
export function transient(error: unknown): string {
  return error instanceof Error ? error.message : "";
}
export function goodQuoted(token: string) {
  try {
    new Headers({ authorization: `Bearer ${token}` });
  } catch (error) {
    const name = error instanceof Error ? error.name : typeof error;
    return [new Error(`the token cannot be sent (${name})`)];
  }
  try {
    new Headers({ authorization: `Bearer ${token}` });
  } catch (error) {
    return [new Error(`the token cannot be sent (${errorName(error)})`)];
  }
  try {
    new Headers({ authorization: `Bearer ${token}` });
  } catch (error) {
    throw transportError(error);
  }
  return [];
}

// For .semguard/rules/client-requests-no-redirect.dl: a request that
// would follow a redirect, with the token, wherever it pointed.
const REDIRECT = "manual";
export async function badRedirects(url: string, headers: Headers) {
  const init = { method: "GET", headers };
  await fetch(new Request(url, init), { redirect: "manual" });
  await fetch(new Request(url, { ...init }), { redirect: "manual" });
  await fetch(new Request(url), { redirect: "manual" });
  await fetch(url);
}
// Ways around it (found in review): another mode, a spread after the
// mode (which overrides it), fetch without an init, Request or fetch
// taken as a value or off the global object.
export async function badRedirectsIndirect(url: string, other: RequestInit) {
  const follow = { redirect: "follow" as const };
  await fetch(url, { ...follow });
  await fetch(url, { redirect: "manual", ...other });
  await fetch(new Request(url, { redirect: REDIRECT }));
  const R = Request;
  const f = fetch;
  await globalThis.fetch(url, { redirect: "manual" });
  return [R, f];
}
export async function goodRedirects(url: string, headers: Headers) {
  const init: RequestInit = { method: "GET", headers, redirect: "manual" };
  const request = new Request(url, { ...init, signal: null });
  await fetch(request, { redirect: REDIRECT });
  await fetch(new Request(url, { method: "GET", redirect: "manual" }), {
    ...init,
  });
}
