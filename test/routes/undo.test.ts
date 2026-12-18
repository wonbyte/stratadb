/**
 * POST /kv-undo (src/routes/undo.ts): keys back as they were at a point
 * of the change feed, as one conditional commit (THREAT-MODEL.md, I29).
 */
import { createExecutionContext, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../../src/index";
import { blobObjectKey } from "../../src/kv/large-values";
import type { Shard } from "../../src/shard/shard";
import {
  call,
  callAnonymous,
  callJson,
  envWith,
  initialOwner,
  unique,
  type ErrorBody,
} from "../support/helpers";

type WorkerRequest = Parameters<typeof worker.fetch>[0];

interface UndoAnswer {
  dryRun?: boolean;
  outcome: string;
  keys: {
    key: string;
    action: string;
    restoredVersion: number | null;
    fromVersion: number | null;
    version?: number | null;
  }[];
}

interface UndoError extends ErrorBody {
  changed?: { key: string; planned: number | null; now: number | null }[];
  changedKeys?: string[];
  unrestorableKeys?: string[];
}

const kvPath = (key: string): string => `/kv/${encodeURIComponent(key)}`;

async function client(
  scope?: unknown,
): Promise<{ name: string; token: string }> {
  const name = unique("und").toLowerCase().slice(0, 32);
  const response = await callJson("POST", "/admin/clients", { name, scope });
  expect(response.status).toBe(201);
  return { name, token: (await response.json<{ token: string }>()).token };
}

function as(
  token: string,
  method: string,
  path: string,
  body?: string | object,
  headers: Record<string, string> = {},
): Promise<Response> {
  return callAnonymous(path, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(typeof body === "object"
        ? { "content-type": "application/json" }
        : {}),
      ...headers,
    },
    ...(body === undefined
      ? {}
      : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
}

async function cursorOf(prefix: string): Promise<string> {
  const response = await call(
    `/kv-changes?prefix=${encodeURIComponent(prefix)}`,
  );
  expect(response.status).toBe(200);
  return (await response.json<{ cursor: string }>()).cursor;
}

async function put(key: string, value: string, token?: string): Promise<void> {
  const response =
    token === undefined
      ? await call(kvPath(key), { method: "PUT", body: value })
      : await as(token, "PUT", kvPath(key), value);
  expect(response.status, await response.clone().text()).toBeLessThan(300);
  await response.body?.cancel();
}

async function remove(key: string, token?: string): Promise<void> {
  const response =
    token === undefined
      ? await call(kvPath(key), { method: "DELETE" })
      : await as(token, "DELETE", kvPath(key));
  expect(response.status).toBe(204);
}

/** Every key's value now, read from its shard (null: absent). */
async function values(keys: readonly string[]): Promise<(string | null)[]> {
  const response = await callJson("POST", "/batch/get", { keys });
  const body = await response.json<{ items: { value: string | null }[] }>();
  return body.items.map((item) => item.value);
}

function undo(
  body: object,
  headers: Record<string, string> = {},
  token?: string,
): Promise<Response> {
  const all = { "idempotency-key": unique("undo"), ...headers };
  return token === undefined
    ? callJson("POST", "/kv-undo", body, all)
    : as(token, "POST", "/kv-undo", body, all);
}

/** Replaces some Shard RPCs, as the Worker sees them. */
type ShardHooks = Record<
  string,
  (shard: DurableObjectStub<Shard>, ...args: never[]) => Promise<unknown>
>;

/** Sends an undo through the Worker, its shard calls going through `hooks`. */
function undoThrough(
  hooks: ShardHooks,
  body: object,
  idempotencyKey = unique("undo"),
): Promise<Response> {
  const shards = new Proxy(env.SHARD, {
    get(target, property) {
      if (property !== "getByName") {
        return Reflect.get(target, property);
      }
      return (name: string) => {
        const stub = target.getByName(name);
        return new Proxy(stub, {
          get(inner, method) {
            const hook = typeof method === "string" ? hooks[method] : undefined;
            return hook === undefined
              ? Reflect.get(inner, method)
              : (...args: never[]) => hook(stub, ...args);
          },
        });
      };
    },
  });
  // The handler uses only standard Request features, not the Cloudflare
  // properties its parameter type also describes for incoming requests.
  const request = new Request("https://stratadb.test/kv-undo", {
    method: "POST",
    headers: {
      authorization: `Bearer ${env.API_TOKEN}`,
      "content-type": "application/json",
      "idempotency-key": idempotencyKey,
    },
    body: JSON.stringify(body),
  }) as WorkerRequest;
  return worker.fetch(
    request,
    envWith({ SHARD: shards }),
    createExecutionContext(),
  );
}

describe("POST /kv-undo", () => {
  it("puts back what one client changed under a prefix, and nothing else", async () => {
    const agent = await client();
    const prefix = `{${unique("u")}}:`;
    const created = `${prefix}a`;
    const updated = `${prefix}b`;
    const removed = `${prefix}c`;
    const others = `${prefix}d`;
    await put(updated, "b0");
    await put(removed, "c0");
    const point = await cursorOf(prefix);
    await put(created, "a1", agent.token);
    await put(updated, "b1", agent.token);
    await remove(removed, agent.token);
    await put(others, "d1");

    const response = await undo(
      { cursors: [point], prefix, by: agent.name },
      {},
      agent.token,
    );
    expect(response.status, await response.clone().text()).toBe(200);
    const answer = await response.json<UndoAnswer>();
    expect(answer.outcome).toBe("undone");
    expect(answer.keys.map((key) => [key.key, key.action])).toEqual([
      [created, "deleted"],
      [updated, "restored"],
      [removed, "restored"],
    ]);
    expect(await values([created, updated, removed, others])).toEqual([
      null,
      "b0",
      "c0",
      "d1",
    ]);
    // The undo is itself a change, made by the client that sent it.
    const feed = await (
      await call(
        `/kv-changes?prefix=${encodeURIComponent(prefix)}&cursor=${point}&by=${agent.name}`,
      )
    ).json<{ changes: { key: string; by: string }[] }>();
    expect(feed.changes.length).toBeGreaterThan(3);
  });

  it("puts back listed keys of several slots in one commit", async () => {
    const one = `{${unique("ua")}}:k`;
    const two = `{${unique("ub")}}:k`;
    await put(one, "1");
    const cursors = [await cursorOf(one), await cursorOf(two)];
    await put(one, "changed");
    await put(two, "new");
    const response = await undo({ cursors, keys: [one, two] });
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await values([one, two])).toEqual(["1", null]);
  });

  it("answers the plan on a dry run, and changes nothing", async () => {
    const prefix = `{${unique("ud")}}:`;
    const point = await cursorOf(prefix);
    await put(`${prefix}k`, "v");
    const response = await undo(
      { cursors: [point], prefix },
      { "x-stratadb-dry-run": "true" },
    );
    expect(response.status).toBe(200);
    const answer = await response.json<UndoAnswer>();
    expect(answer).toMatchObject({
      dryRun: true,
      outcome: "undone",
      keys: [{ key: `${prefix}k`, action: "deleted", restoredVersion: null }],
    });
    expect(await values([`${prefix}k`])).toEqual(["v"]);
  });

  it("answers nothing_to_undo when nothing changed", async () => {
    const prefix = `{${unique("un")}}:`;
    const point = await cursorOf(prefix);
    const response = await undo({ cursors: [point], prefix });
    expect(await response.json()).toMatchObject({
      outcome: "nothing_to_undo",
      keys: [],
    });
  });

  it("replays a retry with the same Idempotency-Key, and requires one", async () => {
    const prefix = `{${unique("ur")}}:`;
    await put(`${prefix}k`, "v0");
    const point = await cursorOf(prefix);
    await put(`${prefix}k`, "v1");
    await put(`${prefix}new`, "x");
    const headers = { "idempotency-key": unique("undo") };
    const first = await undo({ cursors: [point], prefix }, headers);
    expect(first.status).toBe(200);
    const answer = await first.json<UndoAnswer & { snapshots: unknown }>();
    // The retry answers from the first attempt's record: the same keys,
    // undone and unchanged, and the same versions (it does not plan
    // again from the data its own commit changed).
    const again = await undo({ cursors: [point], prefix }, headers);
    expect(again.status).toBe(200);
    expect(again.headers.get("idempotent-replayed")).toBe("true");
    expect(await again.json()).toEqual(answer);
    expect(await values([`${prefix}k`, `${prefix}new`])).toEqual(["v0", null]);
    // A dry run of it says it would replay, with the same keys.
    const dry = await undo(
      { cursors: [point], prefix },
      {
        ...headers,
        "x-stratadb-dry-run": "true",
      },
    );
    expect(await dry.json()).toMatchObject({
      outcome: "would_replay",
      keys: answer.keys,
    });
    // An undo that only deleted keys: its retry finds them absent, which
    // a plan made again would read as nothing to undo (review: it then
    // answered "nothing_to_undo", with no replayed header).
    const deletedOnly = `{${unique("ur2")}}:`;
    const second = await cursorOf(deletedOnly);
    await put(`${deletedOnly}k`, "v");
    const once = { "idempotency-key": unique("undo") };
    const deleted = await (
      await undo({ cursors: [second], prefix: deletedOnly }, once)
    ).json<UndoAnswer>();
    expect(deleted).toMatchObject({
      outcome: "undone",
      keys: [{ key: `${deletedOnly}k`, action: "deleted" }],
    });
    const replayed = await undo(
      { cursors: [second], prefix: deletedOnly },
      once,
    );
    expect(replayed.headers.get("idempotent-replayed")).toBe("true");
    expect(await replayed.json()).toEqual(deleted);
    const without = await call("/kv-undo", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cursors: [point], prefix }),
    });
    expect(without.status).toBe(400);
    await without.body?.cancel();
  });

  it("replays an undo across slots, and one whose history is gone, from its record", async () => {
    const [a, b] = [`{${unique("ux")}}:k`, `{${unique("uy")}}:k`];
    const cursors = [await cursorOf(a), await cursorOf(b)];
    await put(a, "x");
    await put(b, "y");
    const key = unique("undo");
    const first = await undo(
      { cursors, keys: [a, b] },
      { "idempotency-key": key },
    );
    expect(first.status, await first.clone().text()).toBe(200);
    const answer = await first.json<UndoAnswer>();
    expect(answer.keys.map((item) => item.action)).toEqual([
      "deleted",
      "deleted",
    ]);
    expect(await values([a, b])).toEqual([null, null]);
    // The retry comes after the five minutes of history: a read at the
    // point is refused. Review: it answered cursor_expired, "nothing was
    // undone", though the first attempt had undone both keys.
    const late = await undoThrough(
      {
        readKeys: (shard, ...args: Parameters<Shard["readKeys"]>) =>
          args[1] === null
            ? shard.readKeys(...args)
            : Promise.resolve({
                ok: false,
                error: { code: "snapshot_expired", reason: "injected" },
              }),
      },
      { cursors, keys: [a, b] },
      key,
    );
    expect(late.status, await late.clone().text()).toBe(200);
    expect(late.headers.get("idempotent-replayed")).toBe("true");
    expect(await late.json()).toEqual(answer);
  });

  it("never overwrites a write made while it planned: it lists the key instead", async () => {
    const prefix = `{${unique("uc")}}:`;
    const key = `${prefix}k`;
    await put(key, "before");
    const point = await cursorOf(prefix);
    await put(key, "mistake");
    // A commit that lets another write in first.
    let raced = false;
    const response = await undoThrough(
      {
        commitKeys: async (shard, ...args: Parameters<Shard["commitKeys"]>) => {
          raced = true;
          await put(key, "later");
          return shard.commitKeys(...args);
        },
      },
      { cursors: [point], prefix },
    );
    expect(raced).toBe(true);
    expect(response.status).toBe(409);
    const body = await response.json<UndoError>();
    expect(body.error).toBe("transaction_conflict");
    expect(body.changed?.map((change) => change.key)).toEqual([key]);
    expect(await values([key])).toEqual(["later"]);
  });

  it("refuses more keys than one commit takes, and lists them", async () => {
    const prefix = `{${unique("um")}}:`;
    const point = await cursorOf(prefix);
    const keys = Array.from({ length: 17 }, (_, index) => `${prefix}${index}`);
    await callJson(
      "POST",
      "/transactions/commit",
      {
        writes: keys.slice(0, 16).map((key) => ({ key, value: "v" })),
      },
      { "idempotency-key": unique("c") },
    ).then((r) => r.body?.cancel());
    await put(keys[16] ?? "", "v");
    const response = await undo({ cursors: [point], prefix });
    expect(response.status).toBe(400);
    const body = await response.json<UndoError>();
    expect(body.error).toBe("invalid_request");
    expect(body.changedKeys).toHaveLength(17);
  });

  it("refuses keys outside the token's scope before reading anything", async () => {
    const scoped = await client({ keys: ["{mine"] });
    const prefix = `{${unique("theirs")}}:`;
    const point = await cursorOf(prefix);
    for (const body of [
      { cursors: [point], prefix },
      { cursors: [point], keys: [`${prefix}k`] },
    ]) {
      const response = await undo(body, {}, scoped.token);
      expect(response.status).toBe(403);
      expect((await response.json<ErrorBody>()).error).toBe("forbidden");
    }
  });

  it("refuses a read-only client's undo, and answers its dry run", async () => {
    const reader = await client({ readOnly: true });
    const prefix = `{${unique("uro")}}:`;
    const point = await cursorOf(prefix);
    await put(`${prefix}k`, "v");
    const real = await undo({ cursors: [point], prefix }, {}, reader.token);
    expect(real.status).toBe(403);
    await real.body?.cancel();
    const dry = await undo(
      { cursors: [point], prefix },
      { "x-stratadb-dry-run": "true" },
      reader.token,
    );
    expect(dry.status).toBe(200);
    await dry.body?.cancel();
    expect(await values([`${prefix}k`])).toEqual(["v"]);
  });

  it("refuses malformed requests", async () => {
    const prefix = `{${unique("ub")}}:`;
    const point = await cursorOf(prefix);
    const other = await cursorOf(`{${unique("uo")}}:`);
    for (const body of [
      {},
      { cursors: [], prefix },
      { cursors: ["nonsense"], prefix },
      { cursors: [point] },
      { cursors: [point], prefix, keys: [`${prefix}k`] },
      { cursors: [point, other], prefix },
      { cursors: [other], prefix },
      { cursors: [point], keys: [`${prefix}k`], by: "someone" },
      { cursors: [point], prefix, by: "Not A Name" },
    ]) {
      const response = await undo(body);
      expect(response.status, JSON.stringify(body)).toBe(400);
      await response.body?.cancel();
    }
  });

  it("answers cursor_expired when the history back to the point is gone", async () => {
    const prefix = `{${unique("ue")}}:`;
    const point = await cursorOf(prefix);
    await put(`${prefix}k`, "v");
    // A shard whose history before now is gone, as after five minutes.
    const response = await undoThrough(
      {
        readKeys: async (shard, keys: string[], snapshot: number | null) =>
          snapshot === null
            ? shard.readKeys(keys, null)
            : {
                ok: false,
                error: { code: "snapshot_expired", reason: "gone" },
              },
      },
      { cursors: [point], prefix },
    );
    expect(response.status).toBe(410);
    expect((await response.json<ErrorBody>()).error).toBe("cursor_expired");
    expect(await values([`${prefix}k`])).toEqual(["v"]);
  });

  it("restores a large value as a copy, and refuses one whose object is gone", async () => {
    const prefix = `{${unique("ul")}}:`;
    const key = `${prefix}k`;
    const large = "L".repeat(70 * 1024);
    await put(key, large);
    const point = await cursorOf(prefix);
    await put(key, "small");
    const restored = await undo({ cursors: [point], prefix });
    expect(restored.status, await restored.clone().text()).toBe(200);
    await restored.body?.cancel();
    expect(await (await call(kvPath(key))).text()).toBe(large);

    // Again, with the object of the version to restore deleted.
    const second = await cursorOf(prefix);
    await put(key, "small again");
    const blob = await runInDurableObject(
      env.SHARD.getByName(initialOwner(key)),
      (_instance: Shard, state) =>
        state.storage.sql
          .exec<{ blob: string }>(
            "SELECT blob FROM kv_versions WHERE key = ? AND blob IS NOT NULL ORDER BY seq DESC LIMIT 1",
            key,
          )
          .one().blob,
    );
    await env.BACKUPS.delete(blobObjectKey(blob));
    const refused = await undo({ cursors: [second], prefix });
    expect(refused.status).toBe(400);
    const body = await refused.json<UndoError>();
    expect(body.unrestorableKeys).toEqual([key]);
    expect(await values([key])).toEqual(["small again"]);
  });
});
