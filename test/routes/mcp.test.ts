import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import packageText from "../../package.json?raw";
import { DEFAULT_CONFIG, type RuntimeConfig } from "../../src/core/config";
import { FULL_SCOPE, NO_POLICY } from "../../src/worker/clients";
import type { RequestContext } from "../../src/worker/http";
import {
  answerMcp,
  MCP_PROTOCOL_VERSIONS,
  MCP_SERVER_VERSION,
  type InnerRoute,
} from "../../src/routes/mcp";
import { runInDurableObject } from "cloudflare:test";
import type { Shard } from "../../src/shard/shard";
import { allShardNames, shardStub } from "../support/cluster";
import { call, callAnonymous, callJson, unique } from "../support/helpers";
import { runtimeNow } from "../support/clock";

/**
 * The MCP endpoint (src/routes/mcp.ts): the protocol, every tool against
 * the real Worker, and that a tool call goes through the data routes'
 * own scope checks, read-only gate and validation, and nowhere else.
 */

const ORIGIN = "https://stratadb.test";

interface RpcBody {
  jsonrpc: string;
  id: string | number | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

interface ToolResult {
  content: { type: string; text: string }[];
  structuredContent: Record<string, unknown>;
  isError?: boolean;
}

let nextId = 0;

function post(
  body: unknown,
  token: string | null = env.API_TOKEN,
  headers: Record<string, string> = {},
): Promise<Response> {
  return callAnonymous("/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function rpc(
  method: string,
  params?: unknown,
  token: string = env.API_TOKEN,
): Promise<RpcBody> {
  nextId += 1;
  const response = await post(
    { jsonrpc: "2.0", id: nextId, method, params },
    token,
  );
  expect(response.headers.get("content-type")).toContain("application/json");
  return response.json<RpcBody>();
}

async function tool(
  name: string,
  args: Record<string, unknown>,
  token: string = env.API_TOKEN,
): Promise<ToolResult> {
  const body = await rpc("tools/call", { name, arguments: args }, token);
  expect(body.error, JSON.stringify(body.error)).toBeUndefined();
  const result = body.result as unknown as ToolResult;
  // The text is the structured content, for clients that show only text.
  expect(JSON.parse(result.content[0]?.text ?? "null")).toEqual(
    result.structuredContent,
  );
  return result;
}

async function ok(
  name: string,
  args: Record<string, unknown>,
  token?: string,
): Promise<Record<string, unknown>> {
  const result = await tool(name, args, token);
  expect(result.isError, JSON.stringify(result.structuredContent)).not.toBe(
    true,
  );
  return result.structuredContent;
}

async function failed(
  name: string,
  args: Record<string, unknown>,
  token?: string,
): Promise<Record<string, unknown>> {
  const result = await tool(name, args, token);
  expect(result.isError, JSON.stringify(result.structuredContent)).toBe(true);
  return result.structuredContent;
}

async function setConfig(config: Partial<RuntimeConfig>): Promise<void> {
  const response = await callJson("PUT", "/admin/config", {
    ...DEFAULT_CONFIG,
    ...config,
  });
  expect(response.status).toBe(200);
  await response.body?.cancel();
}

async function scopedToken(scope: unknown): Promise<string> {
  const name = unique("mcp").toLowerCase().slice(0, 32);
  const response = await callJson("POST", "/admin/clients", { name, scope });
  expect(response.status, await response.clone().text()).toBe(201);
  return (await response.json<{ token: string }>()).token;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("MCP protocol", () => {
  it("initializes, echoing a supported version and offering its own otherwise", async () => {
    const older = await rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    expect(older.result).toMatchObject({
      protocolVersion: "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "stratadb", version: MCP_SERVER_VERSION },
    });
    expect(older.result?.["instructions"]).toContain("whoami");
    expect(older.result?.["instructions"]).toContain("idempotency_key");

    const unknown = await rpc("initialize", { protocolVersion: "1999-01-01" });
    expect(unknown.result?.["protocolVersion"]).toBe(MCP_PROTOCOL_VERSIONS[0]);
    expect(MCP_PROTOCOL_VERSIONS[0]).toBe("2025-11-25");
  });

  it("names the package's version", () => {
    expect(MCP_SERVER_VERSION).toBe(
      (JSON.parse(packageText) as { version: string }).version,
    );
  });

  it("accepts notifications and responses with 202 and no body", async () => {
    for (const message of [
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", method: "notifications/cancelled", params: {} },
      { jsonrpc: "2.0", id: 7, result: {} },
    ]) {
      const response = await post(message);
      expect(response.status).toBe(202);
      expect(await response.text()).toBe("");
    }
  });

  it("answers ping and lists the tools", async () => {
    expect((await rpc("ping")).result).toEqual({});
    const listed = (await rpc("tools/list")).result as {
      tools: {
        name: string;
        description: string;
        inputSchema: { type: string; properties?: Record<string, unknown> };
        annotations: Record<string, boolean>;
      }[];
    };
    const names = listed.tools.map((entry) => entry.name);
    expect(names).toEqual([
      "kv_get",
      "kv_put",
      "kv_delete",
      "kv_list",
      "kv_batch_get",
      "kv_changes",
      "transaction_read",
      "transaction_commit",
      "ledger_create_account",
      "ledger_get_account",
      "ledger_list_entries",
      "ledger_transfer",
      "transfer_status",
      "token_mint",
      "token_list",
      "token_revoke",
      "lease_acquire",
      "lease_renew",
      "lease_release",
      "lease_get",
      "queue_enqueue",
      "queue_claim",
      "queue_ack",
      "queue_release",
      "queue_extend",
      "queue_stats",
      "queue_dead",
      "kv_undo",
      "changeset_propose",
      "changeset_status",
      "branch_create",
      "branch_diff",
      "branch_propose",
      "branch_discard",
      "saga_start",
      "saga_status",
      "saga_list",
      "saga_cancel",
      "schema_get",
      "search",
      "my_activity",
      "whoami",
    ]);
    const reads = new Set([
      "kv_get",
      "kv_list",
      "kv_batch_get",
      "kv_changes",
      "transaction_read",
      "ledger_get_account",
      "ledger_list_entries",
      "lease_get",
      "queue_stats",
      "queue_dead",
      "transfer_status",
      "token_list",
      "my_activity",
      "changeset_status",
      "branch_diff",
      "saga_status",
      "saga_list",
      "schema_get",
      "search",
      "whoami",
    ]);
    for (const entry of listed.tools) {
      expect(entry.inputSchema.type).toBe("object");
      expect(entry.description.length).toBeGreaterThan(40);
      expect(entry.annotations["readOnlyHint"], entry.name).toBe(
        reads.has(entry.name),
      );
      expect(entry.annotations["openWorldHint"]).toBe(false);
    }
    const byName = new Map(listed.tools.map((entry) => [entry.name, entry]));
    expect(byName.get("kv_delete")?.annotations["destructiveHint"]).toBe(true);
    expect(byName.get("ledger_transfer")?.annotations["destructiveHint"]).toBe(
      true,
    );
    expect(
      byName.get("ledger_create_account")?.annotations["destructiveHint"],
    ).toBe(false);
    expect(byName.get("kv_undo")?.annotations["destructiveHint"]).toBe(true);
    // Every key-value and ledger write tool takes a dry run; the lease,
    // queue, token and branch routes have none (a branch is a rehearsal),
    // nor has saga_cancel (saga_start has one).
    for (const entry of listed.tools) {
      expect(
        entry.inputSchema.properties?.["dry_run"] !== undefined,
        entry.name,
      ).toBe(
        !reads.has(entry.name) &&
          !/^(lease|queue|token|branch)_/.test(entry.name) &&
          entry.name !== "saga_cancel",
      );
    }
    expect(
      byName.get("transaction_commit")?.annotations["idempotentHint"],
    ).toBe(false);
  });

  it("answers protocol errors with JSON-RPC errors", async () => {
    expect((await rpc("sampling/createMessage")).error?.code).toBe(-32601);
    expect((await rpc("tools/call", { arguments: {} })).error?.code).toBe(
      -32602,
    );
    expect(
      (await rpc("tools/call", { name: "no_such_tool", arguments: {} })).error
        ?.code,
    ).toBe(-32602);
    expect(
      (await rpc("tools/call", { name: "kv_get", arguments: [] })).error?.code,
    ).toBe(-32602);
    expect((await rpc("tools/call", [1])).error?.code).toBe(-32602);
    expect((await rpc("initialize", {})).error?.code).toBe(-32602);

    const malformed = await post("{not json");
    expect(malformed.status).toBe(400);
    expect((await malformed.json<RpcBody>()).error?.code).toBe(-32700);

    const batch = await post([{ jsonrpc: "2.0", id: 1, method: "ping" }]);
    expect(batch.status).toBe(400);
    expect((await batch.json<RpcBody>()).error?.code).toBe(-32600);

    const notRpc = await post({ id: 1, method: "ping" });
    expect(notRpc.status).toBe(400);
    expect((await notRpc.json<RpcBody>()).error?.code).toBe(-32600);
  });

  it("checks the MCP-Protocol-Version header", async () => {
    const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
    const supported = await post(ping, env.API_TOKEN, {
      "mcp-protocol-version": "2025-11-25",
    });
    expect((await supported.json<RpcBody>()).result).toEqual({});
    const unsupported = await post(ping, env.API_TOKEN, {
      "mcp-protocol-version": "2024-01-01",
    });
    expect(unsupported.status).toBe(400);
    expect((await unsupported.json<RpcBody>()).error?.code).toBe(-32600);
  });

  it("serves no SSE stream: GET answers 405", async () => {
    const response = await call("/mcp");
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("POST");
    await response.body?.cancel();
  });

  it("refuses another origin's browser request", async () => {
    const response = await post(
      { jsonrpc: "2.0", id: 1, method: "ping" },
      env.API_TOKEN,
      { origin: "https://evil.example" },
    );
    expect(response.status).toBe(403);
    await response.body?.cancel();
  });

  it("bounds the request body", async () => {
    const response = await post("x".repeat(9 * 1024 * 1024));
    expect(response.status).toBe(413);
    await response.body?.cancel();
  });
});

describe("MCP authentication", () => {
  it("needs a data token: none, a wrong one and the admin token answer 401", async () => {
    for (const token of [null, "wrong", env.ADMIN_TOKEN]) {
      const response = await post(
        { jsonrpc: "2.0", id: 1, method: "tools/list" },
        token,
      );
      expect(response.status).toBe(401);
      await response.body?.cancel();
    }
  });

  it("keeps a scoped client inside its key prefixes", async () => {
    const tag = unique("mine");
    const token = await scopedToken({ keys: [`{${tag}}:`], ledger: "none" });
    const mine = `{${tag}}:a`;
    const theirs = `{${unique("theirs")}}:a`;
    await ok("kv_put", { key: theirs, value: "secret" });

    expect(await ok("kv_put", { key: mine, value: "1" }, token)).toMatchObject({
      outcome: "created",
    });
    expect(await ok("kv_get", { key: mine }, token)).toMatchObject({
      value: "1",
    });
    for (const [name, args] of [
      ["kv_get", { key: theirs }],
      ["kv_put", { key: theirs, value: "x" }],
      ["kv_delete", { key: theirs }],
      ["kv_list", { prefix: theirs }],
      ["kv_changes", { prefix: theirs }],
      ["kv_batch_get", { keys: [mine, theirs] }],
      ["transaction_read", { keys: [theirs] }],
      ["transaction_commit", { writes: [{ key: theirs, value: "x" }] }],
      ["ledger_get_account", { account_id: unique("acct") }],
    ] as const) {
      const error = await failed(name, args, token);
      expect(error, name).toMatchObject({ error: "forbidden", status: 403 });
      expect(typeof error["requestId"]).toBe("string");
    }
    expect(await ok("kv_get", { key: theirs })).toMatchObject({
      value: "secret",
    });
  });
});

describe("MCP tools", () => {
  it("puts, gets, lists, batch-reads, follows and deletes keys", async () => {
    const tag = unique("t");
    // Slashes, spaces and URL characters are percent-encoded into the path.
    const key = `{${tag}}:a/b c%?#`;
    const other = `{${tag}}:z`;

    const missing = await ok("kv_get", { key });
    expect(missing).toMatchObject({ found: false, value: null, version: null });

    const feed = await ok("kv_changes", { prefix: `{${tag}}:` });
    expect(feed["changes"]).toEqual([]);

    const put = await ok("kv_put", { key, value: "héllo", ttl: 3600 });
    expect(put).toMatchObject({ key, outcome: "created", replayed: false });
    expect(typeof put["idempotencyKey"]).toBe("string");
    const version = put["version"] as number;

    const got = await ok("kv_get", { key });
    expect(got).toMatchObject({ key, found: true, value: "héllo", version });
    expect(got["expiresAt"]).toBeGreaterThan(runtimeNow());

    await ok("kv_put", { key: other, value: "2", if_absent: true });
    const listed = await ok("kv_list", { prefix: `{${tag}}:`, limit: 1 });
    expect(listed["items"]).toEqual([
      expect.objectContaining({ key, value: "héllo" }),
    ]);
    expect(listed["next"]).not.toBeNull();
    const rest = await ok("kv_list", {
      prefix: `{${tag}}:`,
      after: listed["next"],
      snapshot: listed["snapshot"],
      values: false,
    });
    expect(rest["items"]).toEqual([expect.objectContaining({ key: other })]);

    const batch = await ok("kv_batch_get", { keys: [other, `{${tag}}:none`] });
    expect(batch["items"]).toEqual([
      expect.objectContaining({ key: other, value: "2" }),
      { key: `{${tag}}:none`, value: null, version: null },
    ]);

    const changes = await ok("kv_changes", {
      prefix: `{${tag}}:`,
      cursor: feed["cursor"],
      wait: 0,
    });
    expect(
      (changes["changes"] as { key: string }[]).map((change) => change.key),
    ).toEqual([key, other]);

    const deleted = await ok("kv_delete", { key, if_version: version });
    expect(deleted).toMatchObject({ key, deleted: true });
    expect(await ok("kv_get", { key })).toMatchObject({ found: false });
  });

  it("passes a write's conditions on and returns the route's error", async () => {
    const key = `{${unique("c")}}:k`;
    await ok("kv_put", { key, value: "1", if_absent: true });
    const again = await failed("kv_put", { key, value: "2", if_absent: true });
    expect(again).toMatchObject({ error: "precondition_failed", status: 412 });
    expect(typeof again["reason"]).toBe("string");
    expect(typeof again["requestId"]).toBe("string");
    expect(typeof again["idempotencyKey"]).toBe("string");
    const stale = await failed("kv_put", { key, value: "2", if_version: 999 });
    expect(stale["error"]).toBe("precondition_failed");
    expect(await ok("kv_get", { key })).toMatchObject({ value: "1" });
  });

  it("round-trips an idempotency key: a retry replays the first write", async () => {
    const key = `{${unique("i")}}:k`;
    const first = await ok("kv_put", { key, value: "v" });
    const idempotencyKey = first["idempotencyKey"] as string;
    expect(idempotencyKey).toMatch(/^mcp-/);
    const retry = await ok("kv_put", {
      key,
      value: "v",
      idempotency_key: idempotencyKey,
    });
    expect(retry).toMatchObject({
      replayed: true,
      version: first["version"],
      idempotencyKey,
    });
    const reused = await failed("kv_put", {
      key,
      value: "other",
      idempotency_key: idempotencyKey,
    });
    expect(reused["error"]).toBe("idempotency_conflict");
    const reserved = await failed("kv_put", {
      key,
      value: "v",
      idempotency_key: "auto:mine",
    });
    expect(reserved["error"]).toBe("invalid_request");
  });

  it("refuses an idempotency key no header can carry, quoting nothing", async () => {
    const key = `{${unique("hv")}}:k`;
    for (const bad of ["line\nbreak", "nul\u0000", "far\u2028"]) {
      // semguard: -typescript/no-await-in-loop -- one refusal after another
      const refused = await failed("kv_put", {
        key,
        value: "v",
        idempotency_key: bad,
      });
      expect(refused["error"]).toBe("invalid_request");
      expect(String(refused["reason"])).not.toContain(bad);
    }
  });

  it("reads and commits transactions", async () => {
    const tag = unique("x");
    const a = `{${tag}}:a`;
    const b = `{${tag}}:b`;
    const read = await ok("transaction_read", { keys: [a, b] });
    expect(read["items"]).toEqual([
      expect.objectContaining({ key: a, version: null }),
      expect.objectContaining({ key: b, version: null }),
    ]);
    const commit = await ok("transaction_commit", {
      reads: [
        { key: a, version: null },
        { key: b, version: null },
      ],
      writes: [
        { key: a, value: "1" },
        { key: b, value: "2", ttl: 60 },
      ],
    });
    expect(commit).toMatchObject({ replayed: false });
    const replay = await ok("transaction_commit", {
      reads: [
        { key: a, version: null },
        { key: b, version: null },
      ],
      writes: [
        { key: a, value: "1" },
        { key: b, value: "2", ttl: 60 },
      ],
      idempotency_key: commit["idempotencyKey"],
    });
    expect(replay).toMatchObject({ replayed: true });
    const conflict = await failed("transaction_commit", {
      reads: [{ key: a, version: null }],
      writes: [{ key: a, delete: true }],
    });
    expect(conflict).toMatchObject({
      error: "transaction_conflict",
      status: 409,
    });
  });

  it("opens accounts, transfers once per id and lists entries", async () => {
    const mint = unique("mint");
    const alice = unique("alice");
    expect(
      await ok("ledger_create_account", { account_id: mint, kind: "system" }),
    ).toMatchObject({ accountId: mint, kind: "system", created: true });
    expect(
      await ok("ledger_create_account", { account_id: alice }),
    ).toMatchObject({ accountId: alice, kind: "user", created: true });
    expect(
      await ok("ledger_create_account", { account_id: alice }),
    ).toMatchObject({ created: false });

    const transferId = unique("t");
    const args = {
      transfer_id: transferId,
      from_account: mint,
      to_account: alice,
      amount: 250,
    };
    expect(await ok("ledger_transfer", args)).toMatchObject({
      replayed: false,
      idempotencyKey: transferId,
    });
    expect(await ok("ledger_transfer", args)).toMatchObject({ replayed: true });
    expect(await ok("ledger_get_account", { account_id: alice })).toMatchObject(
      { balance: 250 },
    );
    const entries = await ok("ledger_list_entries", {
      account_id: alice,
      limit: 10,
    });
    expect(JSON.stringify(entries)).toContain(transferId);

    const broke = await failed("ledger_transfer", {
      ...args,
      transfer_id: unique("t"),
      from_account: alice,
      to_account: mint,
      amount: 1_000,
    });
    expect(broke).toMatchObject({ error: "insufficient_funds", status: 422 });
  });

  it("acquires, renews and releases a lease, and fences writes with it", async () => {
    const tag = unique("lease");
    const lease = `{${tag}}`;
    const key = `{${tag}}:state`;
    const grant = await ok("lease_acquire", {
      name: lease,
      holder: "agent-a",
      ttl_ms: 60_000,
    });
    expect(grant).toMatchObject({ name: lease, holder: "agent-a" });
    const token = Number(grant["token"]);
    expect(token).toBeGreaterThan(0);
    expect(await ok("lease_get", { name: lease })).toMatchObject({
      held: true,
      holder: "agent-a",
      token,
    });
    expect(
      await failed("lease_acquire", {
        name: lease,
        holder: "agent-b",
        ttl_ms: 60_000,
      }),
    ).toMatchObject({ error: "lease_held", status: 409 });
    expect(
      await ok("kv_put", {
        key,
        value: "v1",
        fence: { lease, token },
      }),
    ).toMatchObject({ outcome: "created" });
    expect(
      await failed("kv_put", {
        key,
        value: "stale",
        fence: { lease, token: token + 1 },
      }),
    ).toMatchObject({ error: "lease_lost" });
    expect(
      await ok("transaction_commit", {
        writes: [{ key, value: "v2" }],
        fence: { lease, token },
      }),
    ).toMatchObject({ replayed: false });
    expect(
      await ok("lease_renew", { name: lease, token, ttl_ms: 120_000 }),
    ).toMatchObject({ token });
    expect(await ok("lease_release", { name: lease, token })).toMatchObject({
      released: true,
    });
    expect(
      await failed("kv_delete", { key, fence: { lease, token } }),
    ).toMatchObject({ error: "lease_lost" });
    expect(
      await failed("lease_renew", { name: lease, token, ttl_ms: 1_000 }),
    ).toMatchObject({ error: "lease_lost" });
    expect(
      await failed("kv_put", {
        key: unique("elsewhere"),
        value: "x",
        fence: { lease, token },
      }),
    ).toMatchObject({ error: "keys_not_colocated" });
  });

  it("enqueues, claims, acks, releases and counts queue items", async () => {
    const queue = unique("queue");
    const enqueued = await ok("queue_enqueue", {
      queue,
      value: { job: 1 },
      idempotency_key: unique("enq"),
    });
    const first = Number(enqueued["id"]);
    // A retry with the same key adds nothing.
    expect(
      await ok("queue_enqueue", {
        queue,
        value: { job: 1 },
        idempotency_key: enqueued["idempotencyKey"],
      }),
    ).toMatchObject({ id: first });
    await ok("queue_enqueue", { queue, value: "two", max_attempts: 1 });
    expect(await ok("queue_stats", { queue })).toMatchObject({
      ready: 2,
      total: 2,
    });
    const claimed = await ok("queue_claim", { queue, max: 2 });
    const items = claimed["items"] as {
      id: number;
      value: unknown;
      claimToken: number;
      attempts: number;
    }[];
    expect(items.map((item) => item.value)).toEqual([{ job: 1 }, "two"]);
    const [one, two] = items;
    expect(
      await ok("queue_extend", {
        queue,
        id: one?.id,
        claim_token: one?.claimToken,
        visibility_timeout_ms: 60_000,
      }),
    ).toMatchObject({ id: one?.id });
    expect(
      await ok("queue_ack", {
        queue,
        id: one?.id,
        claim_token: one?.claimToken,
      }),
    ).toMatchObject({ acked: true });
    expect(
      await failed("queue_ack", {
        queue,
        id: one?.id,
        claim_token: one?.claimToken,
      }),
    ).toMatchObject({ error: "claim_lost" });
    // One attempt only: released, it is dead.
    expect(
      await ok("queue_release", {
        queue,
        id: two?.id,
        claim_token: two?.claimToken,
      }),
    ).toMatchObject({ dead: true });
    expect(await ok("queue_stats", { queue })).toMatchObject({
      ready: 0,
      dead: 1,
      total: 1,
    });
    const dead = await ok("queue_dead", { queue });
    expect(dead["items"]).toEqual([
      expect.objectContaining({ id: two?.id, value: "two" }),
    ]);
  });

  it("checks arguments against the schema before any request", async () => {
    const bad = await failed("kv_put", { key: "k", value: 5 });
    expect(bad).toMatchObject({ error: "invalid_request" });
    expect(bad["reason"]).toBe("arguments.value must be string");
    const extra = await failed("kv_get", { key: "k", sneaky: "x-header" });
    expect(extra["reason"]).toContain("unknown argument");
    expect(extra["reason"]).not.toContain("x-header");
    const missing = await failed("ledger_transfer", { transfer_id: "t" });
    expect(missing["reason"]).toContain("is required");
    const dots = await failed("kv_get", { key: ".." });
    expect(dots["error"]).toBe("invalid_request");
    const route = await failed("ledger_get_account", { account_id: "a b" });
    expect(route["error"]).toBe("invalid_request");
  });

  it("states the routes' own bounds in its schemas", async () => {
    // Review: each of these passed the schema and was refused by the
    // route, so the schema told an agent the wrong limit.
    const key = `{${unique("b")}}:k`;
    for (const [name, args, at] of [
      ["kv_put", { key, value: "v", if_version: 0 }, "if_version"],
      [
        "transaction_commit",
        { reads: [{ key, version: 0 }], writes: [{ key, value: "v" }] },
        "version",
      ],
      ["transaction_commit", { writes: [] }, "writes"],
      [
        "ledger_transfer",
        {
          transfer_id: unique("t"),
          from_account: "a",
          to_account: "b",
          amount: 1_000_000_000_001,
        },
        "amount",
      ],
      ["kv_changes", { prefix: key, by: "a".repeat(33) }, "by"],
      ["kv_undo", { cursors: ["c"], prefix: key, by: "a".repeat(33) }, "by"],
    ] as const) {
      // semguard: -typescript/no-await-in-loop -- one refusal at a time
      const refused = await failed(name, args);
      expect(refused["reason"], name).toMatch(
        new RegExp(`^arguments\\.[a-z_.\\[\\]0-9]*${at}\\b`),
      );
    }
    const prompt = await rpc("prompts/get", {
      name: "reconcile_ledger",
      arguments: { account_id: "acct" },
    });
    expect(JSON.stringify(prompt.result)).toContain("`nextAfter` is null");
    const templates = JSON.stringify(
      (await rpc("resources/templates/list")).result,
    );
    expect(templates).toContain("oldest first");
    expect(templates).not.toContain("newest page");
  });

  it("makes no outbound request", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    const key = `{${unique("o")}}:k`;
    await ok("kv_put", { key, value: "v" });
    await ok("kv_get", { key });
    await ok("kv_list", { prefix: key });
    expect(spy).not.toHaveBeenCalled();
  });

  it("describes the token with whoami, through GET /whoami", async () => {
    const direct = await call("/whoami");
    expect(direct.status).toBe(200);
    expect(await ok("whoami", {})).toEqual(await direct.json());
  });
});

describe("MCP read-only client", () => {
  it("refuses a read-only client's write tools and answers its reads", async () => {
    const tag = unique("ro");
    const key = `{${tag}}:k`;
    await ok("kv_put", { key, value: "v" });
    const token = await scopedToken({
      keys: [`{${tag}}:`],
      ledger: "none",
      readOnly: true,
    });
    for (const [name, args] of [
      ["kv_put", { key, value: "w" }],
      ["kv_delete", { key }],
      ["transaction_commit", { writes: [{ key, value: "w" }] }],
    ] as const) {
      const error = await failed(name, args, token);
      expect(error, name).toMatchObject({
        error: "forbidden",
        status: 403,
        retryable: false,
      });
      expect(typeof error["hint"], name).toBe("string");
    }
    expect(await ok("kv_get", { key }, token)).toMatchObject({ value: "v" });
    expect(await ok("transaction_read", { keys: [key] }, token)).toBeDefined();
    expect(await ok("kv_batch_get", { keys: [key] }, token)).toBeDefined();
    expect(await ok("whoami", {}, token)).toMatchObject({
      auth: "client-token",
      scope: { readOnly: true },
    });
    expect(await ok("kv_get", { key })).toMatchObject({ value: "v" });
  });
});

describe("MCP read-only mode", () => {
  it("refuses write tools and answers read tools", async () => {
    const key = `{${unique("r")}}:k`;
    await ok("kv_put", { key, value: "v" });
    await setConfig({ readOnly: true });
    try {
      expect((await rpc("tools/list")).result).toBeDefined();
      for (const [name, args] of [
        ["kv_put", { key, value: "w" }],
        ["kv_delete", { key }],
        ["transaction_commit", { writes: [{ key, value: "w" }] }],
        ["ledger_create_account", { account_id: unique("a") }],
        [
          "ledger_transfer",
          {
            transfer_id: unique("t"),
            from_account: "a",
            to_account: "b",
            amount: 1,
          },
        ],
      ] as const) {
        expect(await failed(name, args), name).toMatchObject({
          error: "read_only",
          status: 503,
          retryAfter: 1,
        });
      }
      expect(await ok("kv_get", { key })).toMatchObject({ value: "v" });
      expect(await ok("transaction_read", { keys: [key] })).toBeDefined();
      expect(await ok("kv_batch_get", { keys: [key] })).toBeDefined();
    } finally {
      await setConfig({ readOnly: false });
    }
  });
});

describe("MCP trace correlation [I86]", () => {
  const TRACE_ID = "0af7651916cd43dd8448eb211c80319c";
  const PARENT_ID = "b7ad6b7169203331";

  /** The lines logged while `send` runs, parsed, and their raw text. */
  async function logged(
    send: () => Promise<Response>,
  ): Promise<{ lines: Record<string, unknown>[]; raw: string }> {
    const spy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const response = await send();
      await response.text();
      const raw = spy.mock.calls.map((args) => String(args[0])).join("\n");
      return {
        lines: spy.mock.calls.map(
          (args) => JSON.parse(String(args[0])) as Record<string, unknown>,
        ),
        raw,
      };
    } finally {
      spy.mockRestore();
    }
  }

  function line(
    lines: Record<string, unknown>[],
    message: string,
  ): Record<string, unknown> {
    const found = lines.find((entry) => entry["message"] === message);
    if (found === undefined) {
      throw new Error(`no "${message}" line was logged`);
    }
    return found;
  }

  it("logs a tool call and a resource read under the outer request's trace id", async () => {
    const key = unique("mcp-trace");
    const header = `00-${TRACE_ID}-${PARENT_ID}-01`;
    for (const body of [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "kv_put", arguments: { key, value: "v" } },
      },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "resources/read",
        params: { uri: "stratadb://whoami" },
      },
    ]) {
      const { lines, raw } = await logged(() =>
        post(body, env.API_TOKEN, { traceparent: header }),
      );
      const outer = line(lines, "request");
      const inner = line(
        lines,
        body.method === "tools/call" ? "mcp tool call" : "mcp resource read",
      );
      expect(outer["traceId"]).toBe(TRACE_ID);
      expect(inner["traceId"]).toBe(TRACE_ID);
      expect(inner["requestId"]).toBe(outer["requestId"]);
      // The trace id only: never the header whole, nor the key.
      expect(raw).not.toContain(header);
      expect(raw).not.toContain(PARENT_ID);
      expect(raw).not.toContain(key);
    }
  });

  it("logs a tool call under the request's own trace when the header is malformed", async () => {
    const { lines, raw } = await logged(() =>
      post(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "whoami", arguments: {} },
        },
        env.API_TOKEN,
        { traceparent: `00-${TRACE_ID}-${"0".repeat(16)}-01` },
      ),
    );
    const outer = line(lines, "request");
    const inner = line(lines, "mcp tool call");
    expect(outer["status"]).toBe(200);
    expect(inner["traceId"]).toMatch(/^[0-9a-f]{32}$/);
    expect(inner["traceId"]).toBe(outer["traceId"]);
    expect(raw).not.toContain(TRACE_ID);
  });
});

describe("MCP tool requests (injected route)", () => {
  function context(request: Request): RequestContext {
    return {
      request,
      env,
      url: new URL(request.url),
      requestId: "mcp-test",
      waitUntil: () => undefined,
      client: "default",
      auth: "api-token",
      scope: FULL_SCOPE,
      policy: NO_POLICY,
      delegation: null,
    };
  }

  async function callWith(
    inner: InnerRoute,
    name: string,
    args: Record<string, unknown>,
    headers: Record<string, string> = {},
  ): Promise<ToolResult> {
    const request = new Request(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: { authorization: "Bearer caller-token", ...headers },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    const response = await answerMcp(context(request), inner);
    return (await response.json<RpcBody>()).result as unknown as ToolResult;
  }

  it("calls GET /whoami for whoami, and returns its answer", async () => {
    const seen: { method: string; path: string }[] = [];
    const result = await callWith(
      async (ctx) => {
        seen.push({ method: ctx.request.method, path: ctx.url.pathname });
        return Response.json({ client: ctx.client, scope: ctx.scope });
      },
      "whoami",
      {},
    );
    expect(seen).toEqual([{ method: "GET", path: "/whoami" }]);
    expect(result.structuredContent).toEqual({
      client: "default",
      scope: FULL_SCOPE,
    });
  });

  it("hands the tool's request the outer request's trace id, not its header", async () => {
    let traceId: string | undefined;
    let traceparent: string | null = "unset";
    const request = new Request(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        authorization: "Bearer caller-token",
        traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "whoami", arguments: {} },
      }),
    });
    const response = await answerMcp(
      { ...context(request), traceId: "0af7651916cd43dd8448eb211c80319c" },
      async (ctx) => {
        traceId = ctx.traceId;
        traceparent = ctx.request.headers.get("traceparent");
        return Response.json({});
      },
    );
    await response.body?.cancel();
    expect(traceId).toBe("0af7651916cd43dd8448eb211c80319c");
    expect(traceparent).toBeNull();
  });

  it("copies none of the caller's headers but its token", async () => {
    let names: string[] = [];
    let path = "";
    await callWith(
      async (ctx) => {
        names = [...ctx.request.headers.keys()].sort();
        path = ctx.url.pathname + ctx.url.search;
        return Response.json({ key: "k", outcome: "created", version: 1 });
      },
      "kv_put",
      { key: "{a}:b/c", value: "v", ttl: 5 },
      {
        "cf-connecting-ip": "192.0.2.1",
        cookie: "session=1",
        "if-match": '"3"',
        "idempotency-key": "smuggled",
        "x-stratadb-ttl": "1",
        "x-stratadb-min-snapshot": "9",
        "cache-control": "max-stale=60",
      },
    );
    expect(path).toBe("/kv/%7Ba%7D%3Ab%2Fc");
    expect(names).toEqual([
      "authorization",
      "content-type",
      "idempotency-key",
      "x-stratadb-ttl",
    ]);
  });

  it("passes every field of an error body through", async () => {
    const result = await callWith(
      async () =>
        Response.json(
          {
            error: "unavailable",
            reason: "outcome unknown",
            requestId: "r1",
            retryable: true,
            hint: "retry with the same idempotency key",
          },
          { status: 503, headers: { "retry-after": "1" } },
        ),
      "kv_delete",
      { key: "k", idempotency_key: "mine-1" },
    );
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      error: "unavailable",
      reason: "outcome unknown",
      requestId: "r1",
      retryable: true,
      hint: "retry with the same idempotency key",
      status: 503,
      retryAfter: 1,
      idempotencyKey: "mine-1",
    });
  });
});

describe("MCP resources", () => {
  interface Contents {
    uri: string;
    mimeType?: string;
    text?: string;
    blob?: string;
  }

  async function read(uri: string, token: string = env.API_TOKEN) {
    return rpc("resources/read", { uri }, token);
  }

  async function contents(
    uri: string,
    token: string = env.API_TOKEN,
  ): Promise<Contents> {
    const body = await read(uri, token);
    expect(body.error, JSON.stringify(body.error)).toBeUndefined();
    const list = body.result?.["contents"] as Contents[];
    expect(list).toHaveLength(1);
    expect(list[0]?.uri).toBe(uri);
    return list[0]!;
  }

  it("advertises resources and prompts, without subscriptions", async () => {
    const body = await rpc("initialize", { protocolVersion: "2025-11-25" });
    expect(body.result?.["capabilities"]).toEqual({
      tools: { listChanged: false },
      resources: { subscribe: false, listChanged: false },
      prompts: { listChanged: false },
    });
    for (const method of ["resources/subscribe", "resources/unsubscribe"]) {
      const refused = await rpc(method, { uri: "stratadb://whoami" });
      expect(refused.error?.code, method).toBe(-32601);
      expect(refused.error?.message).toContain("kv_changes");
    }
  });

  it("lists whoami and the scope's key prefixes as roots, and no keys", async () => {
    const full = await rpc("resources/list");
    expect(full.result?.["resources"]).toEqual([
      expect.objectContaining({ uri: "stratadb://whoami", name: "whoami" }),
      expect.objectContaining({
        uri: "stratadb://me/activity",
        name: "my-activity",
      }),
    ]);
    const tag = unique("res");
    const token = await scopedToken({ keys: [`{${tag}}:`, `{${tag}}/b`] });
    const scoped = await rpc("resources/list", {}, token);
    const uris = (scoped.result?.["resources"] as { uri: string }[]).map(
      (resource) => resource.uri,
    );
    expect(uris).toEqual([
      "stratadb://whoami",
      "stratadb://me/activity",
      `stratadb://kv-list/${encodeURIComponent(`{${tag}}:`)}`,
      `stratadb://kv-list/${encodeURIComponent(`{${tag}}/b`)}`,
    ]);
  });

  it("lists the templates", async () => {
    const body = await rpc("resources/templates/list");
    const templates = (
      body.result?.["resourceTemplates"] as { uriTemplate: string }[]
    ).map((template) => template.uriTemplate);
    expect(templates).toEqual([
      "stratadb://kv/{key}",
      "stratadb://kv-list/{prefix}",
      "stratadb://schema/{prefix}",
      "stratadb://ledger/accounts/{account_id}",
      "stratadb://ledger/accounts/{account_id}/entries",
    ]);
  });

  it("reads whoami, a text value, a binary value and a listing through the data routes", async () => {
    const whoami = await contents("stratadb://whoami");
    expect(whoami.mimeType).toBe("application/json");
    expect(JSON.parse(whoami.text!)).toEqual(
      await (await call("/whoami")).json(),
    );
    // The shared API token's activity is not recorded: the route says so.
    const activity = await contents("stratadb://me/activity");
    expect(JSON.parse(activity.text!)).toEqual({
      entries: [],
      cursor: null,
      recorded: false,
    });

    const tag = unique("rd");
    const key = `{${tag}}:a/b c`;
    await ok("kv_put", { key, value: "héllo" });
    const text = await contents(`stratadb://kv/${encodeURIComponent(key)}`);
    expect(text.text).toBe("héllo");
    expect(text.mimeType).toContain("text/plain");

    const binaryKey = `{${tag}}:bin`;
    const put = await call(`/kv/${encodeURIComponent(binaryKey)}`, {
      method: "PUT",
      headers: { "content-type": "application/octet-stream" },
      body: new Uint8Array([0, 1, 2, 255]),
    });
    expect(put.status).toBeLessThan(300);
    const binary = await contents(
      `stratadb://kv/${encodeURIComponent(binaryKey)}`,
    );
    expect(binary.blob).toBe(btoa(String.fromCharCode(0, 1, 2, 255)));
    expect(binary.text).toBeUndefined();

    const listing = await contents(
      `stratadb://kv-list/${encodeURIComponent(`{${tag}}:`)}`,
    );
    const items = JSON.parse(listing.text!).items as { key: string }[];
    expect(items.map((item) => item.key).sort()).toEqual(
      [key, binaryKey].sort(),
    );
  });

  it("reads ledger accounts and their entries", async () => {
    const account = unique("racct");
    await ok("ledger_create_account", { account_id: account });
    const read = await contents(`stratadb://ledger/accounts/${account}`);
    expect(JSON.parse(read.text!)).toMatchObject({
      accountId: account,
      balance: 0,
    });
    const entries = await contents(
      `stratadb://ledger/accounts/${account}/entries`,
    );
    expect(JSON.parse(entries.text!)).toHaveProperty("entries");
  });

  it("answers a missing key, an unknown URI and a bad one with JSON-RPC errors", async () => {
    const missing = await read(
      `stratadb://kv/${encodeURIComponent(`{${unique("m")}}:none`)}`,
    );
    expect(missing.error?.code).toBe(-32002);
    for (const uri of [
      "https://example.com/x",
      "stratadb://nothing",
      "stratadb://kv/",
      "stratadb://kv/%E0%A4%A",
      "stratadb://ledger/accounts/a/b/c",
    ]) {
      expect((await read(uri)).error?.code, uri).toBe(-32002);
    }
    expect((await read("stratadb://kv/..")).error?.code).toBe(-32602);
    expect((await rpc("resources/read", { uri: 5 })).error?.code).toBe(-32602);
  });

  it("refuses a lone surrogate in an argument or a URI, as the routes do", async () => {
    // Review: a path or a header cannot be built with one, and the whole
    // request answered 500 "retry" for what can never succeed.
    const lone = "a\ud800";
    for (const [name, args] of [
      ["kv_get", { key: lone }],
      ["kv_list", { prefix: lone }],
      [
        "kv_put",
        { key: unique("sur"), value: "v", fence: { lease: lone, token: 1 } },
      ],
    ] as const) {
      // semguard: -typescript/no-await-in-loop -- one call after another
      const refused = await failed(name, args);
      expect(refused, name).toMatchObject({ error: "invalid_request" });
      expect(JSON.stringify(refused)).toContain("well-formed Unicode");
    }
    for (const uri of [`stratadb://kv/${lone}`, `stratadb://kv-list/${lone}`]) {
      // semguard: -typescript/no-await-in-loop -- as above
      const body = await rpc("resources/read", { uri });
      expect(body.error?.code, uri).toBe(-32002);
    }
  });

  it("refuses a resource outside the token's scope, as the route does", async () => {
    const tag = unique("sc");
    const other = `{${unique("other")}}:k`;
    await ok("kv_put", { key: other, value: "secret" });
    const token = await scopedToken({ keys: [`{${tag}}:`], ledger: "none" });
    const refused = await read(
      `stratadb://kv/${encodeURIComponent(other)}`,
      token,
    );
    expect(refused.error?.code).toBe(-32602);
    expect(refused.error).toMatchObject({
      data: { error: "forbidden", status: 403 },
    });
    expect(JSON.stringify(refused)).not.toContain("secret");
    const ledger = await read(
      `stratadb://ledger/accounts/${unique("acct")}`,
      token,
    );
    expect(ledger.error).toMatchObject({ data: { error: "forbidden" } });
  });

  it("describes a value over the bound instead of inlining it", async () => {
    const request = new Request(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: { authorization: "Bearer caller-token" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "resources/read",
        params: { uri: "stratadb://kv/big" },
      }),
    });
    const seen: string[] = [];
    const response = await answerMcp(
      {
        request,
        env,
        url: new URL(request.url),
        requestId: "mcp-test",
        waitUntil: () => undefined,
        client: "default",
        auth: "api-token",
        scope: FULL_SCOPE,
        policy: NO_POLICY,
        delegation: null,
      },
      async (ctx) => {
        seen.push(`${ctx.request.method} ${ctx.url.pathname}`);
        return new Response("x", {
          headers: {
            "content-type": "text/plain",
            "content-length": String(2 * 1024 * 1024),
          },
        });
      },
    );
    expect(seen).toEqual(["GET /kv/big"]);
    const body = await response.json<RpcBody>();
    const list = body.result?.["contents"] as Contents[];
    expect(list[0]?.blob).toBeUndefined();
    expect(JSON.parse(list[0]!.text!)).toMatchObject({
      omitted: true,
      size: 2 * 1024 * 1024,
    });
  });
});

describe("MCP prompts", () => {
  it("lists and gets the prompts", async () => {
    const list = await rpc("prompts/list");
    const names = (list.result?.["prompts"] as { name: string }[]).map(
      (prompt) => prompt.name,
    );
    expect(names).toEqual(["safe_write", "reconcile_ledger", "work_queue"]);
    const got = await rpc("prompts/get", {
      name: "safe_write",
      arguments: { key: "{user:1}:profile", change: "add a field" },
    });
    const messages = got.result?.["messages"] as {
      role: string;
      content: { type: string; text: string };
    }[];
    expect(messages[0]?.role).toBe("user");
    expect(messages[0]?.content.text).toContain('"{user:1}:profile"');
    expect(messages[0]?.content.text).toContain("if_version");
  });

  it("refuses an unknown prompt and missing or bad arguments", async () => {
    for (const params of [
      { name: "nope" },
      { name: "reconcile_ledger" },
      { name: "reconcile_ledger", arguments: { account_id: 5 } },
      { name: "reconcile_ledger", arguments: [] },
      { name: "work_queue", arguments: { queue: "x".repeat(513) } },
    ]) {
      expect(
        (await rpc("prompts/get", params)).error?.code,
        JSON.stringify(params),
      ).toBe(-32602);
    }
  });
});

describe("MCP dry runs, attribution and undo", () => {
  it("dry-runs every write tool, writing nothing", async () => {
    const tag = unique("mdry");
    const key = `{${tag}}:k`;
    expect(
      await ok("kv_put", { key, value: "v", dry_run: true }),
    ).toMatchObject({ dryRun: true, key, outcome: "created" });
    expect(await ok("kv_get", { key })).toMatchObject({ found: false });
    await ok("kv_put", { key, value: "v" });
    expect(await ok("kv_delete", { key, dry_run: true })).toMatchObject({
      dryRun: true,
      outcome: "deleted",
    });
    expect(
      await ok("transaction_commit", {
        writes: [{ key, value: "2" }],
        dry_run: true,
      }),
    ).toMatchObject({ dryRun: true, outcome: "committed" });
    expect(await ok("kv_get", { key })).toMatchObject({ value: "v" });
    // A refusal is the write's own.
    expect(
      (
        await failed("kv_put", {
          key,
          value: "3",
          if_absent: true,
          dry_run: true,
        })
      )["error"],
    ).toBe("precondition_failed");

    const mint = unique("mdm");
    const alice = unique("mda");
    expect(
      await ok("ledger_create_account", {
        account_id: alice,
        dry_run: true,
      }),
    ).toMatchObject({ dryRun: true, outcome: "created" });
    expect(
      (await failed("ledger_get_account", { account_id: alice }))["error"],
    ).toBe("account_not_found");
    await ok("ledger_create_account", { account_id: mint, kind: "system" });
    await ok("ledger_create_account", { account_id: alice });
    expect(
      await ok("ledger_transfer", {
        transfer_id: unique("mdt"),
        from_account: mint,
        to_account: alice,
        amount: 5,
        dry_run: true,
      }),
    ).toMatchObject({ dryRun: true, outcome: "committed" });
    expect(await ok("ledger_get_account", { account_id: alice })).toMatchObject(
      { balance: 0 },
    );
  });

  it("lets a read-only client dry-run a write tool", async () => {
    const token = await scopedToken({ readOnly: true });
    const key = `{${unique("mro")}}:k`;
    expect(
      await ok("kv_put", { key, value: "v", dry_run: true }, token),
    ).toMatchObject({ dryRun: true, outcome: "created" });
    expect((await failed("kv_put", { key, value: "v" }, token))["error"]).toBe(
      "forbidden",
    );
  });

  it("filters the feed by client and undoes one client's changes", async () => {
    const prefix = `{${unique("mun")}}:`;
    await ok("kv_put", { key: `${prefix}a`, value: "0" });
    const feed = await ok("kv_changes", { prefix });
    const point = feed["cursor"];
    const token = await scopedToken({ keys: [prefix] });
    await ok("kv_put", { key: `${prefix}a`, value: "1" }, token);
    await ok("kv_put", { key: `${prefix}b`, value: "1" }, token);
    const whoami = await ok("whoami", {}, token);
    const changes = await ok("kv_changes", {
      prefix,
      cursor: point,
      by: whoami["client"],
    });
    expect(changes["changes"]).toEqual([
      expect.objectContaining({ key: `${prefix}a`, by: whoami["client"] }),
      expect.objectContaining({ key: `${prefix}b`, by: whoami["client"] }),
    ]);

    const planned = await ok(
      "kv_undo",
      { cursors: [point], prefix, by: whoami["client"], dry_run: true },
      token,
    );
    expect(planned).toMatchObject({ dryRun: true, outcome: "undone" });
    expect(await ok("kv_get", { key: `${prefix}b` })).toMatchObject({
      found: true,
    });
    const undone = await ok(
      "kv_undo",
      { cursors: [point], prefix, by: whoami["client"] },
      token,
    );
    expect(undone).toMatchObject({ outcome: "undone", replayed: false });
    expect(typeof undone["idempotencyKey"]).toBe("string");
    expect(await ok("kv_get", { key: `${prefix}a` })).toMatchObject({
      value: "0",
    });
    expect(await ok("kv_get", { key: `${prefix}b` })).toMatchObject({
      found: false,
    });
    // Outside the token's prefix: refused, nothing read.
    expect(
      (
        await failed(
          "kv_undo",
          { cursors: [point], keys: [`{${unique("x")}}:k`] },
          token,
        )
      )["error"],
    ).toBe("forbidden");
  });
});

describe("MCP branches", () => {
  it("branches, writes, reads through, proposes and discards", async () => {
    const prefix = `{${unique("mcpbr")}}:`;
    const key = `${prefix}k`;
    await ok("kv_put", { key: `${prefix}base`, value: "base" });
    const branch = await ok("branch_create", { prefix });
    const id = branch["id"] as string;
    expect(branch).toMatchObject({ prefix, status: "open" });
    expect(
      await ok("kv_put", { key, value: "mine", branch: id }),
    ).toMatchObject({ outcome: "created" });
    const read = await ok("kv_get", { key, branch: id });
    expect(read).toMatchObject({ found: true, value: "mine", branched: true });
    // if_version on a branch is the branch's own version of the key.
    expect(
      await ok("kv_put", {
        key,
        value: "mine2",
        branch: id,
        if_version: read["version"],
      }),
    ).toMatchObject({ outcome: "updated" });
    const base = await ok("kv_get", { key: `${prefix}base`, branch: id });
    expect(base).toMatchObject({ value: "base", branched: false });
    // if_base_version names the live version (a rebase): a wrong one fails.
    expect(
      await failed("kv_put", {
        key: `${prefix}base`,
        value: "x",
        branch: id,
        if_base_version: (base["version"] as number) + 1,
      }),
    ).toMatchObject({ error: "precondition_failed" });
    expect(await ok("kv_get", { key })).toMatchObject({ found: false });
    const listed = await ok("kv_list", { prefix, branch: id });
    expect(
      (listed["items"] as { key: string }[]).map((item) => item.key),
    ).toEqual([`${prefix}base`, key]);
    expect(
      await ok("kv_delete", { key: `${prefix}base`, branch: id }),
    ).toMatchObject({ outcome: "deleted" });
    const diff = await ok("branch_diff", { id, prefix });
    expect((diff["diff"] as unknown[]).length).toBe(2);
    expect(
      await failed("kv_put", { key, value: "x", branch: id, dry_run: true }),
    ).toMatchObject({ error: "invalid_request" });
    const proposed = await ok("branch_propose", { id, prefix });
    expect(proposed).toMatchObject({ status: "pending" });
    expect(
      await failed("kv_put", { key, value: "x", branch: id }),
    ).toMatchObject({ error: "branch_closed" });
    expect(await ok("branch_discard", { id, prefix })).toMatchObject({
      discarded: true,
    });
    expect(await failed("kv_get", { key, branch: id })).toMatchObject({
      error: "branch_not_found",
    });
  });
});

describe("the saga tools", () => {
  it("start, follow, list and cancel a saga", async () => {
    const tag = unique("mcpsaga");
    const [a, b] = [`{${tag}}:a`, `{${tag}}x:b`];
    const steps = [
      { kv: { writes: [{ key: a, value: "1" }] } },
      { kv: { writes: [{ key: b, value: "2" }] } },
    ];
    expect(await ok("saga_start", { steps, dry_run: true })).toMatchObject({
      dryRun: true,
      outcome: "would_run",
    });
    const started = await ok("saga_start", {
      steps,
      idempotency_key: `${tag}-k`,
    });
    expect(started).toMatchObject({
      status: "completed",
      replayed: false,
      idempotencyKey: `${tag}-k`,
    });
    const id = started["id"] as string;
    expect(await ok("saga_status", { id })).toMatchObject({
      id,
      status: "completed",
    });
    const listed = await ok("saga_list", { status: "completed" });
    expect(
      (listed["sagas"] as { id: string }[]).map((one) => one.id),
    ).toContain(id);
    expect(await ok("saga_cancel", { id })).toMatchObject({
      cancelled: false,
    });
    expect(
      await failed("saga_start", {
        steps: [
          { kv: { writes: [{ key: a, value: "1" }] }, compensation: "none" },
          ...steps,
        ],
      }),
    ).toMatchObject({ error: "invalid_request" });
  });
});

describe("the search tool", () => {
  it("searches through POST /search, within the token's scope", async () => {
    const base = unique("mcpsearch");
    const enabled = await callJson("PUT", `/admin/search/${base}/`, {});
    expect(enabled.status).toBe(200);
    await enabled.body?.cancel();
    await ok("kv_put", { key: `${base}/a/1`, value: "marigold notes" });
    await ok("kv_put", { key: `${base}/b/1`, value: "marigold notes" });
    for (const name of allShardNames()) {
      await runInDurableObject(shardStub(name), (instance: Shard) =>
        instance["runFeeds"](),
      );
    }
    const all = await ok("search", { query: "marigold", prefix: `${base}/` });
    expect(all["results"]).toHaveLength(2);
    const token = await scopedToken({ keys: [`${base}/a/`] });
    const scoped = await ok("search", { query: "marigold" }, token);
    expect(
      (scoped["results"] as { key: string }[]).map((hit) => hit.key),
    ).toEqual([`${base}/a/1`]);
    const refused = await failed(
      "search",
      { query: "marigold", prefix: `${base}/b/` },
      token,
    );
    expect(refused["error"]).toBe("forbidden");
    const unavailable = await failed("search", {
      query: "marigold",
      prefix: `${base}/`,
      mode: "semantic",
    });
    expect(unavailable["error"]).toBe("search_unavailable");
  });
});
