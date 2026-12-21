/**
 * A client deleted and created again under its name is another client:
 * what the old one staged and started (change sets, sagas) answers the
 * new one as another client's does, while the operator still sees it.
 */
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { coordinatorFor } from "../../src/coordinator/coordinator";
import { bindingOf } from "../../src/core/client-id";
import { clearClientCache } from "../../src/worker/clients";
import { storedRecord } from "../support/client-records";
import { call, callAnonymous, callJson, unique } from "../support/helpers";

async function create(name: string): Promise<string> {
  const response = await callJson("POST", "/admin/clients", { name });
  expect(response.status).toBe(201);
  return (await response.json<{ token: string }>()).token;
}

/** The client deleted and created again: the new one's token. */
async function createAgain(name: string): Promise<string> {
  const deleted = await call(`/admin/clients/${name}`, { method: "DELETE" });
  expect(deleted.status).toBe(204);
  clearClientCache();
  return create(name);
}

async function as(
  token: string,
  method: string,
  path: string,
  body?: unknown,
  idempotencyKey?: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await callAnonymous(path, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      ...(idempotencyKey === undefined
        ? {}
        : { "idempotency-key": idempotencyKey }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return {
    status: response.status,
    body: await response.json<Record<string, unknown>>(),
  };
}

describe("a client created again", () => {
  let name = "";
  let old = "";
  let key = "";
  let idempotencyKey = "";

  beforeEach(async () => {
    name = unique("again").toLowerCase();
    old = await create(name);
    key = `{${unique("again")}}:k`;
    idempotencyKey = unique("again-ik");
  });

  it("does not see, replay or hold back over the old one's change set", async () => {
    const body = { writes: [{ key, value: "secret" }] };
    const staged = await as(old, "POST", "/changesets", body, idempotencyKey);
    expect(staged.status).toBe(201);
    const id = String(staged.body["id"]);
    // The old one's own: read, and replayed.
    expect((await as(old, "GET", `/changesets/${id}`)).status).toBe(200);
    const replayed = await as(old, "POST", "/changesets", body, idempotencyKey);
    expect(replayed).toMatchObject({ status: 200, body: { id } });
    const made = await storedRecord(name);
    const fresh = await createAgain(name);
    expect(await as(fresh, "GET", `/changesets/${id}`)).toMatchObject({
      status: 404,
      body: { error: "not_found" },
    });
    expect(
      await as(fresh, "POST", "/changesets", body, idempotencyKey),
    ).toMatchObject({ status: 409, body: { error: "idempotency_conflict" } });
    expect(
      (await as(fresh, "POST", "/changesets", body, unique("again-ik"))).status,
    ).toBe(201);
    // The operator still sees it.
    const listed = await call(`/admin/changesets/${id}`);
    expect(listed.status).toBe(200);
    await listed.body?.cancel();
    // A discard is held back by the client's own only.
    const coordinator = coordinatorFor(env, idempotencyKey);
    const again = await storedRecord(name);
    const reserve = (caller?: ReturnType<typeof bindingOf>) =>
      coordinator.reserveBranchDiscard(idempotencyKey, name, undefined, caller);
    expect(await reserve()).toBe(false);
    expect(await reserve(bindingOf(made.id, made.createdAt))).toBe(false);
    expect(await reserve(bindingOf(again.id, again.createdAt))).toBe(true);
  });

  it("does not see, list, cancel or replay the old one's saga", async () => {
    const plan = { steps: [{ kv: { writes: [{ key, value: "v" }] } }] };
    const started = await as(old, "POST", "/sagas", plan, idempotencyKey);
    expect(started.status, JSON.stringify(started.body)).toBeLessThan(300);
    const id = String(started.body["id"]);
    expect((await as(old, "GET", `/sagas/${id}`)).status).toBe(200);
    expect((await as(old, "GET", "/sagas")).body["sagas"]).toHaveLength(1);
    const replayed = await as(old, "POST", "/sagas", plan, idempotencyKey);
    expect(replayed.body["id"]).toBe(id);
    const fresh = await createAgain(name);
    expect((await as(fresh, "GET", `/sagas/${id}`)).status).toBe(404);
    expect((await as(fresh, "GET", "/sagas")).body["sagas"]).toEqual([]);
    expect((await as(fresh, "POST", `/sagas/${id}/cancel`, {})).status).toBe(
      404,
    );
    expect(
      await as(fresh, "POST", "/sagas", plan, idempotencyKey),
    ).toMatchObject({ status: 409, body: { error: "idempotency_conflict" } });
    const listed = await call(`/admin/sagas/${id}`);
    expect(listed.status).toBe(200);
    await listed.body?.cancel();
  });
});
