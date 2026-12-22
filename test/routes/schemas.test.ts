/**
 * JSON Schemas per key prefix through the Worker (src/worker/schemas.ts,
 * the admin routes in src/routes/admin.ts, discovery in
 * src/routes/schemas.ts): stored by the operator, enforced on every
 * key-value write path (PUT, commits, change sets, dry runs) before any
 * shard is called, candidates reported as warnings, and listed to agents
 * only where their scope reaches. The validator itself is in
 * test/core/json-schema.test.ts.
 */
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import {
  MAX_PATTERN_WORK,
  MAX_REQUEST_PATTERN_WORK,
} from "../../src/core/json-schema";
import { compilePattern } from "../../src/core/safe-regex";
import { clearClientCache } from "../../src/worker/clients";
import {
  clearSchemaCache,
  loadSchemas,
  SCHEMAS_KV_KEY,
} from "../../src/worker/schemas";
import {
  call,
  callAnonymous,
  callJson,
  envWith,
  unique,
  type ErrorBody,
} from "../support/helpers";

afterEach(() => {
  clearClientCache();
  clearSchemaCache();
});

interface Violation {
  key: string;
  path: string;
  keyword: string;
  message: string;
}

interface ViolationError extends ErrorBody {
  violations: Violation[];
}

const USER = {
  type: "object",
  required: ["name"],
  additionalProperties: false,
  properties: {
    name: { type: "string", minLength: 1, maxLength: 8 },
    age: { type: "integer", minimum: 0 },
  },
};

function schemaPath(prefix: string, mode?: string): string {
  return `/admin/schemas/${prefix
    .split("/")
    .map(encodeURIComponent)
    .join("/")}${mode === undefined ? "" : `?mode=${mode}`}`;
}

async function setSchema(
  prefix: string,
  schema: unknown,
  mode?: string,
): Promise<void> {
  const response = await callJson("PUT", schemaPath(prefix, mode), schema);
  expect(response.status, await response.clone().text()).toBe(200);
  await response.body?.cancel();
}

function kvPath(key: string): string {
  return `/kv/${encodeURIComponent(key)}`;
}

function putValue(
  key: string,
  body: string,
  headers: Record<string, string> = {},
): Promise<Response> {
  return call(kvPath(key), { method: "PUT", body, headers });
}

async function violations(response: Response): Promise<Violation[]> {
  expect(response.status, await response.clone().text()).toBe(422);
  const body = await response.json<ViolationError>();
  expect(body.error).toBe("schema_violation");
  expect(body.retryable).toBe(false);
  return body.violations;
}

async function createClient(scope?: unknown): Promise<string> {
  const response = await callJson("POST", "/admin/clients", {
    name: unique("sch").toLowerCase().slice(0, 32),
    scope,
  });
  expect(response.status).toBe(201);
  return (await response.json<{ token: string }>()).token;
}

describe("the operator's routes", () => {
  it("store, list and delete a prefix's schema", async () => {
    const prefix = `${unique("crud")}/`;
    await setSchema(prefix, USER);
    const listed = await (
      await call("/admin/schemas")
    ).json<{ schemas: { prefix: string; schema: unknown }[] }>();
    expect(listed.schemas.find((s) => s.prefix === prefix)).toMatchObject({
      schema: USER,
      candidate: null,
    });
    const deleted = await call(schemaPath(prefix), { method: "DELETE" });
    expect(await deleted.json()).toEqual({ deleted: true });
    const again = await call(schemaPath(prefix), { method: "DELETE" });
    expect(await again.json()).toEqual({ deleted: false });
  });

  it("refuse unsupported keywords, bad JSON, null and bad modes, loudly", async () => {
    const prefix = `${unique("bad")}/`;
    for (const body of [
      JSON.stringify({ anyOf: [{}] }),
      JSON.stringify({ type: "string", format: "email" }),
      JSON.stringify({ pattern: "(a)\\1" }),
      "null",
      "{not json",
      JSON.stringify({ description: "x".repeat(20_000) }),
    ]) {
      const response = await call(schemaPath(prefix), {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body,
      });
      expect(response.status, body.slice(0, 40)).toBe(400);
      await response.body?.cancel();
    }
    const mode = await callJson("PUT", schemaPath(prefix, "loud"), USER);
    expect(mode.status).toBe(400);
    await mode.body?.cancel();
    const data = await callAnonymous(schemaPath(prefix), {
      method: "PUT",
      headers: { authorization: `Bearer ${env.API_TOKEN}` },
      body: "{}",
    });
    expect(data.status).toBe(401);
    await data.body?.cancel();
  });
});

describe("enforcement", () => {
  it("checks PUT values, reporting where and never the value", async () => {
    const prefix = `${unique("put")}/`;
    await setSchema(prefix, USER);
    const ok = await putValue(`${prefix}a`, JSON.stringify({ name: "ann" }), {
      "content-type": "application/json",
    });
    expect(ok.status).toBe(201);
    await ok.body?.cancel();
    const found = await violations(
      await putValue(
        `${prefix}b`,
        JSON.stringify({ name: "a-very-long-secret", age: -1, extra: 1 }),
      ),
    );
    expect(found.map((v) => `${v.path} ${v.keyword}`)).toEqual([
      "/name maxLength",
      "/age minimum",
      "/extra additionalProperties",
    ]);
    expect(JSON.stringify(found)).not.toContain("a-very-long-secret");
    expect(found.every((v) => v.key === `${prefix}b`)).toBe(true);
    expect(
      (await violations(await putValue(`${prefix}c`, "not json")))[0],
    ).toMatchObject({ path: "", keyword: "json" });
    expect(
      (
        await violations(
          await putValue(`${prefix}d`, JSON.stringify({ name: "x" }), {
            "content-type": "application/octet-stream",
          }),
        )
      )[0],
    ).toMatchObject({ keyword: "contentType" });
    // Nothing was written.
    const absent = await call(kvPath(`${prefix}b`));
    expect(absent.status).toBe(404);
    await absent.body?.cancel();
    // Keys under no schema are not checked.
    const free = await putValue(`${unique("free")}/k`, "anything");
    expect(free.status).toBe(201);
    await free.body?.cancel();
  });

  it("uses the longest matching prefix", async () => {
    const outer = `${unique("lp")}/`;
    const inner = `${outer}inner/`;
    await setSchema(outer, { type: "integer" });
    await setSchema(inner, { type: "string" });
    expect((await putValue(`${inner}k`, '"text"')).status).toBe(201);
    await violations(await putValue(`${inner}k2`, "5"));
    expect((await putValue(`${outer}k`, "5")).status).toBe(201);
  });

  it("checks dry runs as the write itself", async () => {
    const prefix = `${unique("dry")}/`;
    await setSchema(prefix, USER);
    const dry = { "x-stratadb-dry-run": "true" };
    await violations(await putValue(`${prefix}k`, '{"age":1}', dry));
    const fine = await putValue(`${prefix}k`, '{"name":"x"}', dry);
    expect(fine.status).toBe(200);
    expect(await fine.json()).toMatchObject({ dryRun: true });
  });

  it("checks a large value (R2) up to its bound, and refuses one past it", async () => {
    const prefix = `${unique("large")}/`;
    await setSchema(prefix, { type: "array", items: { type: "integer" } });
    const big = JSON.stringify(Array.from({ length: 30_000 }, (_, i) => i));
    expect(big.length).toBeGreaterThan(65_536);
    const stored = await putValue(`${prefix}ok`, big);
    expect(stored.status, await stored.clone().text()).toBe(201);
    await stored.body?.cancel();
    const bad = JSON.stringify([
      ...Array.from({ length: 30_000 }, () => 1),
      "x",
    ]);
    expect(
      (await violations(await putValue(`${prefix}bad`, bad)))[0],
    ).toMatchObject({
      path: "/30000",
      keyword: "type",
    });
    const huge = `[${"1,".repeat(600_000)}1]`;
    expect(
      (await violations(await putValue(`${prefix}huge`, huge)))[0],
    ).toMatchObject({
      keyword: "size",
    });
  });

  it("checks commits, across slots, writing nothing on a violation", async () => {
    const prefix = `${unique("txn")}/`;
    await setSchema(prefix, USER);
    const fine = `{${unique("f")}}:free`;
    const commit = (writes: object[], headers: Record<string, string> = {}) =>
      callJson(
        "POST",
        "/transactions/commit",
        { writes },
        { "idempotency-key": unique("c"), ...headers },
      );
    const found = await violations(
      await commit([
        { key: fine, value: "x" },
        { key: `${prefix}a`, value: '{"name":""}' },
      ]),
    );
    expect(found).toEqual([
      expect.objectContaining({ key: `${prefix}a`, path: "/name" }),
    ]);
    const absent = await call(kvPath(fine));
    expect(absent.status).toBe(404);
    await absent.body?.cancel();
    await violations(
      await commit([{ key: `${prefix}a`, value: "1" }], {
        "x-stratadb-dry-run": "true",
      }),
    );
    // Deletes are never checked.
    const removed = await commit([{ key: `${prefix}a`, delete: true }]);
    expect(removed.status).toBe(200);
    await removed.body?.cancel();
  });

  it("checks the values of one commit against one budget of pattern work", async () => {
    // A pattern of some 250 states: each value below is within a value's
    // own allowance, four of them within a request's, six not. (Review:
    // the allowance was per value only, so one commit of many long values
    // could spend seconds of CPU before anything was written.)
    const source = "[a-z]{0,250}$";
    const { size } = compilePattern(source);
    const length = Math.floor(MAX_REQUEST_PATTERN_WORK / 4.5 / size);
    expect((length + 1) * size).toBeLessThan(MAX_PATTERN_WORK);
    const prefix = `{${unique("work")}}/`;
    await setSchema(prefix, { type: "string", pattern: source });
    const value = JSON.stringify("a".repeat(length));
    const commit = (count: number) =>
      callJson(
        "POST",
        "/transactions/commit",
        {
          writes: Array.from({ length: count }, (_, index) => ({
            key: `${prefix}${index}`,
            value,
          })),
        },
        { "idempotency-key": unique("c") },
      );
    const found = await violations(await commit(6));
    expect(found).toEqual([
      expect.objectContaining({ key: `${prefix}4`, keyword: "pattern" }),
      expect.objectContaining({ key: `${prefix}5`, keyword: "pattern" }),
    ]);
    expect(found[0]?.message).toContain("send fewer values at once");
    // Nothing of it was written, and a commit within the budget is.
    const absent = await call(kvPath(`${prefix}0`));
    expect(absent.status).toBe(404);
    await absent.body?.cancel();
    const fits = await commit(4);
    expect(fits.status, await fits.clone().text()).toBe(200);
    await fits.body?.cancel();
  });

  it("checks values when a change set is staged and again when it is approved", async () => {
    const prefix = `${unique("cs")}/`;
    await setSchema(prefix, USER);
    const stage = (value: string) =>
      callJson(
        "POST",
        "/changesets",
        { writes: [{ key: `${prefix}k`, value }] },
        { "idempotency-key": unique("s") },
      );
    await violations(await stage("{}"));
    const staged = await stage('{"name":"x","age":3}');
    expect(staged.status).toBe(201);
    const { id } = await staged.json<{ id: string }>();
    // A stricter schema since: the approval is refused, nothing decided.
    await setSchema(prefix, {
      ...USER,
      properties: { ...USER.properties, age: { type: "integer", maximum: 2 } },
    });
    await violations(
      await callJson("POST", `/admin/changesets/${id}/approve`, {}),
    );
    const seen = await (
      await call(`/changesets/${id}`)
    ).json<{ status: string }>();
    expect(seen.status).toBe("pending");
  });

  it("exempts an undo, which puts back what was accepted before", async () => {
    const tag = unique("un");
    const prefix = `{${tag}}/`;
    const key = `${prefix}k`;
    expect((await putValue(key, "plain text")).status).toBe(201);
    const { cursor } = await (
      await call(`/kv-changes?prefix=${encodeURIComponent(prefix)}`)
    ).json<{ cursor: string }>();
    expect((await putValue(key, '"json"')).status).toBe(200);
    await setSchema(prefix, { type: "string" });
    const undone = await callJson(
      "POST",
      "/kv-undo",
      { cursors: [cursor], prefix },
      { "idempotency-key": unique("u") },
    );
    expect(undone.status, await undone.clone().text()).toBe(200);
    await undone.body?.cancel();
    expect(await (await call(kvPath(key))).text()).toBe("plain text");
  });

  it("fails closed when the schemas were never read", async () => {
    clearSchemaCache();
    const broken = envWith({
      CONFIG: {
        get: () => Promise.reject(new Error("KV down")),
      },
    });
    await expect(loadSchemas(broken)).rejects.toMatchObject({
      code: "unavailable",
    });
    // Once read, a later failure uses the copy.
    await loadSchemas(env);
    expect(await env.CONFIG.get(SCHEMAS_KV_KEY)).not.toBeNull();
  });
});

describe("candidates (warn mode)", () => {
  it("report violations without refusing, until enforced", async () => {
    const prefix = `${unique("warn")}/`;
    await setSchema(prefix, USER, "warn");
    const response = await putValue(`${prefix}a`, '{"name":""}');
    expect(response.status).toBe(201);
    expect(response.headers.get("x-stratadb-schema-warnings")).toBe("1");
    expect(await response.json()).toMatchObject({
      schemaWarnings: [
        { key: `${prefix}a`, path: "/name", keyword: "minLength" },
      ],
    });
    const commit = await callJson(
      "POST",
      "/transactions/commit",
      { writes: [{ key: `${prefix}b`, value: "1" }] },
      { "idempotency-key": unique("c") },
    );
    expect(commit.status).toBe(200);
    expect(commit.headers.get("x-stratadb-schema-warnings")).toBe("1");
    expect(await commit.json()).toMatchObject({
      schemaWarnings: [{ keyword: "type" }],
    });
    const staged = await callJson(
      "POST",
      "/changesets",
      { writes: [{ key: `${prefix}c`, value: "{}" }] },
      { "idempotency-key": unique("s") },
    );
    expect(staged.status).toBe(201);
    expect(await staged.json()).toMatchObject({
      diff: [{ schemaWarnings: [{ path: "", keyword: "required" }] }],
    });
    const clean = await putValue(`${prefix}d`, '{"name":"ok"}');
    expect(clean.headers.get("x-stratadb-schema-warnings")).toBeNull();
    await clean.body?.cancel();
    // Enforced: the same write is refused.
    await setSchema(prefix, USER, "enforce");
    await violations(await putValue(`${prefix}e`, '{"name":""}'));
  });

  it("keep the enforced schema while a new one is tried, and are deleted alone", async () => {
    const prefix = `${unique("both")}/`;
    await setSchema(prefix, { type: "object" });
    await setSchema(prefix, USER, "warn");
    await violations(await putValue(`${prefix}a`, "1"));
    const warned = await putValue(`${prefix}b`, "{}");
    expect(warned.status).toBe(201);
    expect(warned.headers.get("x-stratadb-schema-warnings")).toBe("1");
    await warned.body?.cancel();
    const dropped = await call(schemaPath(prefix, "warn"), {
      method: "DELETE",
    });
    expect(await dropped.json()).toEqual({ deleted: true });
    const listed = await (
      await call("/admin/schemas")
    ).json<{
      schemas: { prefix: string; schema: unknown; candidate: unknown }[];
    }>();
    expect(listed.schemas.find((s) => s.prefix === prefix)).toMatchObject({
      schema: { type: "object" },
      candidate: null,
    });
  });

  it("never lift a shorter prefix's schema", async () => {
    const outer = `${unique("lift")}/`;
    await setSchema(outer, { type: "integer" });
    await setSchema(`${outer}inner/`, { type: "string" }, "warn");
    await violations(await putValue(`${outer}inner/k`, '"text"'));
    const ok = await putValue(`${outer}inner/k`, "5");
    expect(ok.status).toBe(201);
    expect(ok.headers.get("x-stratadb-schema-warnings")).toBe("1");
    await ok.body?.cancel();
  });
});

describe("discovery", () => {
  it("lists schemas a token's scope reaches, with summaries", async () => {
    const tag = unique("disc");
    const mine = `{${tag}}:mine/`;
    const theirs = `{${unique("theirs")}}:x/`;
    await setSchema(mine, USER);
    await setSchema(theirs, { type: "string" });
    const token = await createClient({ keys: [`{${tag}}:`] });
    const listed = await (
      await callAnonymous("/schemas", {
        headers: { authorization: `Bearer ${token}` },
      })
    ).json<{ schemas: { prefix: string; summary: string[] }[] }>();
    expect(listed.schemas.map((s) => s.prefix)).toEqual([mine]);
    expect(listed.schemas[0]?.summary[0]).toBe(
      "(value): object; requires name; no properties but name, age",
    );
    const under = await callAnonymous(
      `/schemas?prefix=${encodeURIComponent(`${mine}k`)}`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    expect(
      (await under.json<{ schemas: { prefix: string }[] }>()).schemas,
    ).toHaveLength(1);
    const outside = await callAnonymous(
      `/schemas?prefix=${encodeURIComponent(theirs)}`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    expect(outside.status).toBe(403);
    await outside.body?.cancel();
    // A token with every key sees both.
    const all = await (
      await call("/schemas")
    ).json<{ schemas: { prefix: string }[] }>();
    expect(all.schemas.map((s) => s.prefix)).toEqual(
      expect.arrayContaining([mine, theirs]),
    );
  });

  it("answers the MCP tool and resource", async () => {
    const prefix = `{${unique("mcp")}}:`;
    await setSchema(prefix, USER);
    const rpc = async (method: string, params: object) =>
      (
        await (
          await callAnonymous("/mcp", {
            method: "POST",
            headers: {
              authorization: `Bearer ${env.API_TOKEN}`,
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
          })
        ).json<{ result: Record<string, unknown> }>()
      ).result;
    const viaTool = await rpc("tools/call", {
      name: "schema_get",
      arguments: { prefix },
    });
    expect(viaTool["structuredContent"]).toMatchObject({
      schemas: [{ prefix, schema: USER, summary: expect.any(Array) }],
    });
    const viaResource = await rpc("resources/read", {
      uri: `stratadb://schema/${encodeURIComponent(prefix)}`,
    });
    const [content] = viaResource["contents"] as { text: string }[];
    expect(JSON.parse(content?.text ?? "{}")).toMatchObject({
      schemas: [{ prefix }],
    });
  });
});
