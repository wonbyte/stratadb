/**
 * Change sets through the Worker (src/routes/changesets.ts, the admin
 * routes in src/routes/admin.ts, the coordinator's side in
 * src/coordinator/changesets.ts): staging writes nothing, an approval
 * applies them as one commit conditioned on the staged versions, each
 * change set has one outcome, a client sees only its own, and a policy's
 * `requireChangesets` routes writes under its prefixes through review,
 * MCP tools included. specs/changeset.spock models the protocol.
 */
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../../src/core/config";
import {
  coordinatorOfChangeset,
  type Coordinator,
} from "../../src/coordinator/coordinator";
import {
  changesetCommitKey,
  type ChangesetReview,
} from "../../src/coordinator/changesets";
import { budgetFor, budgetName } from "../../src/budget/budget";
import { unwrap } from "../../src/core/errors";
import { slotOf } from "../../src/slots/partition";
import { collectGarbage, VERSION_RETENTION_MS } from "../../src/kv/kv";
import { clearClientCache } from "../../src/worker/clients";
import { clearSuspensionCache } from "../../src/worker/gate";
import { clearSchemaCache } from "../../src/worker/schemas";
import {
  call,
  callAnonymous,
  callJson,
  initialOwner,
  unique,
  uniqueOnShard,
  type ErrorBody,
} from "../support/helpers";
import { shardStub } from "../support/cluster";
import { createdAgainInSameMillisecond } from "../support/client-records";
import { runtimeNow, startEarlyInBudgetWindow } from "../support/clock";

afterEach(() => {
  clearClientCache();
  clearSuspensionCache();
  clearSchemaCache();
});

interface Client {
  readonly name: string;
  readonly token: string;
}

interface DiffEntry {
  key: string;
  op: "put" | "delete";
  change: string;
  version: number | null;
  current: { size: number; preview?: string; truncated?: boolean } | null;
  proposed: { size: number; preview?: string; ttl?: number } | null;
  fields?: { changes: { path: string; op: string }[]; truncated: boolean };
  schemaWarnings?: { path: string; keyword: string }[];
}

interface Changeset {
  id: string;
  client: string;
  status: string;
  createdAt: number;
  expiresAt: number;
  decidedAt: number | null;
  diff: DiffEntry[];
  versions?: Record<string, number | null>;
  changed?: { key: string; staged: number | null; now: number | null }[];
  note: string | null;
}

interface Decision {
  decided: boolean;
  changeset: Changeset & { state: string };
}

async function createClient(
  policy?: unknown,
  scope?: unknown,
): Promise<Client> {
  const name = unique("cs").toLowerCase().slice(0, 32);
  const response = await callJson("POST", "/admin/clients", {
    name,
    scope,
    policy,
  });
  expect(response.status, await response.clone().text()).toBe(201);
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

function kvPath(key: string): string {
  return `/kv/${encodeURIComponent(key)}`;
}

async function put(key: string, value: string): Promise<number> {
  const response = await call(kvPath(key), { method: "PUT", body: value });
  expect(response.status, await response.clone().text()).toBeLessThan(300);
  return (await response.json<{ version: number }>()).version;
}

async function valueOf(key: string): Promise<string | null> {
  const response = await call(kvPath(key));
  if (response.status === 404) {
    await response.body?.cancel();
    return null;
  }
  expect(response.status).toBe(200);
  return response.text();
}

function propose(
  body: object,
  options: {
    token?: string;
    key?: string;
    headers?: Record<string, string>;
  } = {},
): Promise<Response> {
  const headers = {
    "idempotency-key": options.key ?? unique("cs"),
    ...options.headers,
  };
  return options.token === undefined
    ? callJson("POST", "/changesets", body, headers)
    : as(options.token, "POST", "/changesets", body, headers);
}

async function staged(
  body: object,
  options: { token?: string; key?: string } = {},
): Promise<Changeset> {
  const response = await propose(body, options);
  expect(response.status, await response.clone().text()).toBe(201);
  return response.json<Changeset>();
}

async function status(id: string, token?: string): Promise<Response> {
  return token === undefined
    ? call(`/changesets/${id}`)
    : as(token, "GET", `/changesets/${id}`);
}

async function decide(
  id: string,
  decision: "approve" | "reject",
  note?: string,
): Promise<Response> {
  return callJson(
    "POST",
    `/admin/changesets/${id}/${decision}`,
    note === undefined ? {} : { note },
  );
}

async function decided(
  id: string,
  decision: "approve" | "reject",
  note?: string,
): Promise<Decision> {
  const response = await decide(id, decision, note);
  expect(response.status, await response.clone().text()).toBe(200);
  return response.json<Decision>();
}

describe("staging", () => {
  it("writes nothing, and answers a diff of every key", async () => {
    const tag = unique("st");
    const [created, updated, removed, absent] = ["a", "b", "c", "d"].map(
      (name) => `{${tag}}:${name}`,
    ) as [string, string, string, string];
    const updatedVersion = await put(
      updated,
      JSON.stringify({ name: "x", tags: ["a"] }),
    );
    await put(removed, "gone soon");
    const changeset = await staged({
      writes: [
        { key: created, value: "new", ttl: 120 },
        { key: updated, value: JSON.stringify({ name: "y", tags: ["a"] }) },
        { key: removed, delete: true },
        { key: absent, delete: true },
      ],
    });
    expect(changeset).toMatchObject({
      status: "pending",
      client: "default",
      decidedAt: null,
      note: null,
    });
    expect(changeset.id).toMatch(/^cs_\d+_[0-9a-f]{24}$/);
    expect(changeset.expiresAt - changeset.createdAt).toBe(86_400_000);
    expect(changeset.diff).toEqual([
      {
        key: created,
        op: "put",
        change: "created",
        version: null,
        current: null,
        proposed: { size: 3, preview: "new", truncated: false, ttl: 120 },
      },
      {
        key: updated,
        op: "put",
        change: "updated",
        version: updatedVersion,
        current: expect.objectContaining({ truncated: false }),
        proposed: expect.objectContaining({ truncated: false }),
        fields: {
          changes: [{ path: "/name", op: "changed" }],
          truncated: false,
        },
      },
      {
        key: removed,
        op: "delete",
        change: "deleted",
        version: expect.any(Number),
        current: { size: 9, preview: "gone soon", truncated: false },
        proposed: null,
      },
      {
        key: absent,
        op: "delete",
        change: "none",
        version: null,
        current: null,
        proposed: null,
      },
    ]);
    expect(await valueOf(created)).toBeNull();
    expect(await valueOf(removed)).toBe("gone soon");
    // Nothing is locked: the key can still be written directly.
    await put(updated, "still writable");
  });

  it("previews a long value without splitting a surrogate pair", async () => {
    const key = `{${unique("pv")}}:k`;
    const value = "x".repeat(199) + "\u{1F600}" + "y".repeat(100);
    const changeset = await staged({ writes: [{ key, value }] });
    const proposed = changeset.diff[0]?.proposed;
    expect(proposed?.preview).toBe("x".repeat(199));
    expect(proposed).toMatchObject({ truncated: true });
  });

  it("replays the same Idempotency-Key, and refuses it for another body", async () => {
    const key = unique("idem");
    const body = { writes: [{ key: `{${unique("r")}}:k`, value: "1" }] };
    const first = await staged(body, { key });
    const again = await propose(body, { key });
    expect(again.status).toBe(200);
    expect(again.headers.get("idempotent-replayed")).toBe("true");
    expect((await again.json<Changeset>()).id).toBe(first.id);
    const other = await propose(
      { writes: [{ key: `{${unique("r")}}:k`, value: "2" }] },
      { key },
    );
    expect(other.status).toBe(409);
    expect((await other.json<ErrorBody>()).error).toBe("idempotency_conflict");
  });

  it("keeps two clients' change sets under one Idempotency-Key apart", async () => {
    const key = unique("shared");
    const [one, two] = [await createClient(), await createClient()];
    const bodyOf = (value: string) => ({
      writes: [{ key: `{${unique("r")}}:k`, value }],
    });
    const [first, second] = [bodyOf("1"), bodyOf("2")];
    const a = await staged(first, { key, token: one.token });
    const b = await staged(second, { key, token: two.token });
    expect(b.id).not.toBe(a.id);
    for (const [client, body, id] of [
      [one, first, a.id],
      [two, second, b.id],
    ] as const) {
      const again = await propose(body, { key, token: client.token });
      expect(again.headers.get("idempotent-replayed")).toBe("true");
      expect((await again.json<Changeset>()).id).toBe(id);
      const other = await propose(bodyOf("3"), { key, token: client.token });
      expect(other.status).toBe(409);
      await other.body?.cancel();
    }
  });

  it("validates the request before reaching a coordinator", async () => {
    const key = `{${unique("v")}}:k`;
    const cases: [object, Record<string, string>][] = [
      [{ writes: [] }, {}],
      [
        {
          writes: Array.from({ length: 17 }, (_, i) => ({
            key: `${key}${i}`,
            value: "v",
          })),
        },
        {},
      ],
      [
        {
          writes: [
            { key, value: "1" },
            { key, value: "2" },
          ],
        },
        {},
      ],
      [{ writes: [{ key, value: "1" }], ttlSeconds: 59 }, {}],
      [{ writes: [{ key, value: "1" }], ttlSeconds: 604_801 }, {}],
      [{ writes: [{ key, value: "1" }], extra: true }, {}],
      [{ writes: [{ key, value: "x".repeat(65_537) }] }, {}],
    ];
    for (const [body, headers] of cases) {
      const response = await propose(body, { headers });
      expect(
        response.status,
        JSON.stringify(body).slice(0, 80),
      ).toBeGreaterThanOrEqual(400);
      expect(response.status).toBeLessThan(500);
      await response.body?.cancel();
    }
    const without = await call("/changesets", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ writes: [{ key, value: "1" }] }),
    });
    expect(without.status).toBe(400);
    await without.body?.cancel();
    const shortest = await staged({
      writes: [{ key, value: "1" }],
      ttlSeconds: 60,
    });
    expect(shortest.expiresAt - shortest.createdAt).toBe(60_000);
  });

  it("checks every key against the token's scope, and refuses read-only clients", async () => {
    const tag = unique("sc");
    const agent = await createClient(undefined, { keys: [`{${tag}}:`] });
    const refused = await propose(
      { writes: [{ key: `{${unique("other")}}:k`, value: "1" }] },
      { token: agent.token },
    );
    expect(refused.status).toBe(403);
    expect((await refused.json<ErrorBody>()).error).toBe("forbidden");
    const reader = await createClient(undefined, { readOnly: true });
    const read = await propose(
      { writes: [{ key: `{${tag}}:k`, value: "1" }] },
      { token: reader.token },
    );
    expect(read.status).toBe(403);
    await read.body?.cancel();
  });

  it("answers a dry run's diff and stages nothing", async () => {
    const key = `{${unique("dr")}}:k`;
    const idem = unique("dry");
    const response = await propose(
      { writes: [{ key, value: "1" }] },
      { key: idem, headers: { "x-stratadb-dry-run": "true" } },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      dryRun: true,
      outcome: "would_stage",
      status: "pending",
      diff: [{ key, change: "created" }],
    });
    // The same key then stages for real: nothing was kept under it.
    const real = await propose(
      { writes: [{ key, value: "2" }] },
      { key: idem },
    );
    expect(real.status).toBe(201);
    await real.body?.cancel();
  });
});

describe("deciding", () => {
  it("applies an approved change set as one commit, attributed to its proposer, with the note", async () => {
    const agent = await createClient();
    const tag = unique("ap");
    const keys = [`{${tag}}:a`, `{${tag}}:b`, `{${unique("far")}}:c`];
    const cursor = await (
      await call(`/kv-changes?prefix=${encodeURIComponent(`{${tag}}:`)}`)
    ).json<{ cursor: string }>();
    const changeset = await staged(
      { writes: keys.map((key, i) => ({ key, value: `v${i}` })) },
      { token: agent.token },
    );
    expect(changeset.client).toBe(agent.name);
    // Listed for the operator, with the staged values in the review.
    const listed = await (
      await call("/admin/changesets")
    ).json<{ changesets: { id: string; status: string; state: string }[] }>();
    expect(listed.changesets.map((c) => c.id)).toContain(changeset.id);
    // The admin routes say `status`, as the data routes do; `state` is
    // its deprecated earlier name, kept for one release.
    expect(listed.changesets.find((c) => c.id === changeset.id)).toMatchObject({
      status: "pending",
      state: "pending",
    });
    const review = await (
      await call(`/admin/changesets/${changeset.id}`)
    ).json<{
      changeset: {
        status: string;
        state: string;
        writes: { key: string; value: string }[];
      };
    }>();
    expect(review.changeset).toMatchObject({
      status: "pending",
      state: "pending",
    });
    expect(review.changeset.writes.map((w) => w.value)).toEqual([
      "v0",
      "v1",
      "v2",
    ]);

    const decision = await decided(changeset.id, "approve", "looks right");
    expect(decision.decided).toBe(true);
    expect(decision.changeset.state).toBe("applied");
    expect(decision.changeset.status).toBe("applied");
    expect(await Promise.all(keys.map(valueOf))).toEqual(["v0", "v1", "v2"]);
    const seen = await (
      await status(changeset.id, agent.token)
    ).json<Changeset>();
    expect(seen).toMatchObject({ status: "applied", note: "looks right" });
    expect(Object.keys(seen.versions ?? {})).toEqual(keys);
    // The writes are the proposer's, in the change feed.
    const feed = await (
      await call(
        `/kv-changes?prefix=${encodeURIComponent(`{${tag}}:`)}&cursor=${cursor.cursor}`,
      )
    ).json<{ changes: { key: string; by: string | null }[] }>();
    expect(feed.changes.map((change) => change.by)).toEqual([
      agent.name,
      agent.name,
    ]);
    // A second decision changes nothing.
    const again = await decided(changeset.id, "reject");
    expect(again).toMatchObject({
      decided: false,
      changeset: { state: "applied" },
    });
    // No longer waiting: not listed.
    const after = await (
      await call("/admin/changesets")
    ).json<{ changesets: { id: string }[] }>();
    expect(after.changesets.map((c) => c.id)).not.toContain(changeset.id);
  });

  it.each([
    ["in one slot", (tag: string) => [`{${tag}}:a`, `{${tag}}:b`], true],
    ["across slots", (tag: string) => [`{${tag}-1}:a`, `{${tag}-2}:b`], false],
  ] as const)(
    "answers a deleted key's version as its commit's sequence, as POST /transactions/commit does (%s)",
    async (_name, keysOf, oneSlot) => {
      const [written, removed] = keysOf(unique("versions"));
      const before = await put(removed!, "old");
      const changeset = await staged({
        writes: [
          { key: written, value: "new" },
          { key: removed, delete: true },
        ],
      });
      expect((await decided(changeset.id, "approve")).changeset.status).toBe(
        "applied",
      );
      const seen = await (await status(changeset.id)).json<Changeset>();
      // A delete is a commit too: its slot's sequence, never null (null
      // means decided, not confirmed), as client 0.5.0 reads it.
      const deletedAt = seen.versions?.[removed!];
      expect(deletedAt).toEqual(expect.any(Number));
      expect(deletedAt!).toBeGreaterThan(before);
      expect(seen.versions?.[written!]).toEqual(expect.any(Number));
      if (oneSlot) {
        expect(deletedAt).toBe(seen.versions?.[written!]);
      }
      expect(await valueOf(removed!)).toBeNull();
    },
  );

  it("conflicts when a key changed since it was staged, writing nothing", async () => {
    const tag = unique("cf");
    const [a, b] = [`{${tag}}:a`, `{${tag}}:b`];
    await put(a, "a0");
    const changeset = await staged({
      writes: [
        { key: a, value: "a1" },
        { key: b, value: "b1" },
      ],
    });
    const now = await put(a, "a-direct");
    const decision = await decided(changeset.id, "approve");
    expect(decision.changeset).toMatchObject({
      state: "conflicted",
      changed: [{ key: a, staged: expect.any(Number), now }],
    });
    expect(await valueOf(a)).toBe("a-direct");
    expect(await valueOf(b)).toBeNull();
  });

  it("answers a change set outside a minted token's scope as one that does not exist", async () => {
    // Review: 403 told the narrower token that the id is a change set.
    const tag = unique("nar");
    const parent = await createClient({ delegation: true });
    const changeset = await staged(
      { writes: [{ key: `{${tag}}:secret:k`, value: "v" }] },
      { token: parent.token },
    );
    const minted = await as(parent.token, "POST", "/tokens", {
      ttlSeconds: 600,
      scope: { keys: [`{${tag}}:other:`] },
    });
    expect(minted.status, await minted.clone().text()).toBe(201);
    const child = await minted.json<{ token: string }>();
    const hidden = await as(child.token, "GET", `/changesets/${changeset.id}`);
    expect(hidden.status).toBe(404);
    expect((await hidden.json<ErrorBody>()).error).toBe("not_found");
    const own = await as(parent.token, "GET", `/changesets/${changeset.id}`);
    expect(own.status).toBe(200);
    await own.body?.cancel();
  });

  it("applies nothing once the credential that proposed it no longer stands", async () => {
    const parent = await createClient({ delegation: true });
    const minted = await as(parent.token, "POST", "/tokens", {
      ttlSeconds: 600,
    });
    expect(minted.status, await minted.clone().text()).toBe(201);
    const child = await minted.json<{ id: string; token: string }>();
    const key = `{${unique("lapse")}}:k`;
    const changeset = await staged(
      { writes: [{ key, value: "v" }] },
      { token: child.token },
    );
    const revoked = await as(parent.token, "DELETE", `/tokens/${child.id}`);
    expect(revoked.status).toBeLessThan(300);
    await revoked.body?.cancel();
    const decision = await decided(changeset.id, "approve");
    expect(decision.changeset).toMatchObject({
      state: "conflicted",
      failure: {
        code: "forbidden",
        reason: expect.stringContaining("token_revoked"),
      },
    });
    expect(await valueOf(key)).toBeNull();
  });

  it("applies nothing once its client is made again in the same millisecond", async () => {
    const proposer = await createClient();
    const key = `{${unique("same")}}:k`;
    const changeset = await staged(
      { writes: [{ key, value: "v" }] },
      { token: proposer.token },
    );
    // Another client of the same name and creation time: only its id
    // differs from the one that proposed it.
    await createdAgainInSameMillisecond(proposer.name);
    const decision = await decided(changeset.id, "approve");
    expect(decision.changeset).toMatchObject({
      state: "conflicted",
      failure: {
        code: "forbidden",
        reason: expect.stringContaining("client_deleted"),
      },
    });
    expect(await valueOf(key)).toBeNull();
  });

  it("conflicts when a staged-absent key was created meanwhile, across slots too", async () => {
    const one = `{${unique("x1")}}:k`;
    const two = `{${unique("x2")}}:k`;
    const changeset = await staged({
      writes: [
        { key: one, value: "1" },
        { key: two, value: "2" },
      ],
    });
    await put(two, "first");
    const decision = await decided(changeset.id, "approve");
    expect(decision.changeset.state).toBe("conflicted");
    expect(decision.changeset.changed?.map((c) => c.key)).toEqual([two]);
    expect(await valueOf(one)).toBeNull();
    expect(await valueOf(two)).toBe("first");
  });

  it("conflicts when a staged-absent key was created and deleted again meanwhile", async () => {
    const tag = unique("aba");
    const [key, other] = [`{${tag}}:k`, `{${tag}}:o`];
    const changeset = await staged({
      writes: [
        { key, value: "mine" },
        { key: other, value: "o" },
      ],
    });
    await put(key, "theirs");
    const removed = await call(kvPath(key), { method: "DELETE" });
    expect(removed.status).toBeLessThan(300);
    await removed.body?.cancel();
    const decision = await decided(changeset.id, "approve");
    expect(decision.changeset.state).toBe("conflicted");
    expect(await valueOf(key)).toBeNull();
    expect(await valueOf(other)).toBeNull();
  });

  it("keeps a staged-absent key's tombstone from collection, so the conflict holds after it", async () => {
    const tag = unique("abg");
    const key = `{${tag}}:k`;
    const changeset = await staged({ writes: [{ key, value: "mine" }] });
    await put(key, "theirs");
    const removed = await call(kvPath(key), { method: "DELETE" });
    await removed.body?.cancel();
    const shard = shardStub(initialOwner(key));
    await runInDurableObject(shard, (_instance, state) => {
      const sql = state.storage.sql;
      // Long after the delete: without the hold, both versions would go.
      const later = runtimeNow() + VERSION_RETENTION_MS + 60_000;
      state.storage.transactionSync(() => {
        collectGarbage(sql, slotOf(key), later);
        collectGarbage(sql, slotOf(key), later);
      });
      const kept = sql
        .exec<{
          value: string | null;
        }>(
          "SELECT value FROM kv_versions WHERE key = ? AND superseded_seq IS NULL",
          key,
        )
        .toArray();
      expect(kept).toEqual([{ value: null }]);
    });
    const decision = await decided(changeset.id, "approve");
    expect(decision.changeset.state).toBe("conflicted");
    expect(await valueOf(key)).toBeNull();
  });

  it("conflicts rather than guess when a staged-absent key's hold is gone and its slot was collected", async () => {
    const tag = unique("abn");
    const [key, busy] = [`{${tag}}:k`, `{${tag}}:busy`];
    const changeset = await staged({ writes: [{ key, value: "mine" }] });
    await put(busy, "1");
    await put(busy, "2");
    const shard = shardStub(initialOwner(key));
    await runInDurableObject(shard, (_instance, state) => {
      const sql = state.storage.sql;
      // As after a slot move, or a rollback to code without holds.
      sql.exec("DELETE FROM kv_absent_holds WHERE key = ?", key);
      const later = runtimeNow() + VERSION_RETENTION_MS + 60_000;
      state.storage.transactionSync(() =>
        collectGarbage(sql, slotOf(key), later),
      );
    });
    const decision = await decided(changeset.id, "approve");
    expect(decision.changeset.state).toBe("conflicted");
    expect(await valueOf(key)).toBeNull();
  });

  it("applies over a staged-absent key never written, though its slot was collected since", async () => {
    const tag = unique("abk");
    const [key, busy] = [`{${tag}}:k`, `{${tag}}:busy`];
    const changeset = await staged({ writes: [{ key, value: "mine" }] });
    await put(busy, "1");
    await put(busy, "2");
    const shard = shardStub(initialOwner(key));
    await runInDurableObject(shard, (_instance, state) => {
      const sql = state.storage.sql;
      const later = runtimeNow() + VERSION_RETENTION_MS + 60_000;
      state.storage.transactionSync(() =>
        collectGarbage(sql, slotOf(key), later),
      );
      expect(
        sql
          .exec("SELECT since FROM kv_absent_holds WHERE key = ?", key)
          .toArray(),
      ).toHaveLength(1);
    });
    const decision = await decided(changeset.id, "approve");
    expect(decision.changeset.state).toBe("applied");
    expect(await valueOf(key)).toBe("mine");
  });

  it("replaces a hold past its time rather than widen it to its old sequence", async () => {
    const key = `{${unique("abx")}}:k`;
    const shard = shardStub(initialOwner(key));
    await staged({ writes: [{ key, value: "first" }] });
    const old = await runInDurableObject(shard, (_i, state) => {
      const sql = state.storage.sql;
      // As if its time were up, and not swept yet.
      sql.exec("UPDATE kv_absent_holds SET until = 1 WHERE key = ?", key);
      return sql
        .exec<{
          since: number;
        }>("SELECT since FROM kv_absent_holds WHERE key = ?", key)
        .one().since;
    });
    await put(`{${key.slice(1, key.indexOf("}"))}}:other`, "x");
    await staged({ writes: [{ key, value: "second" }] });
    await runInDurableObject(shard, (_i, state) => {
      const row = state.storage.sql
        .exec<{
          since: number;
          until: number;
        }>("SELECT since, until FROM kv_absent_holds WHERE key = ?", key)
        .one();
      expect(row.since).toBeGreaterThan(old);
      expect(row.until).toBeGreaterThan(runtimeNow());
    });
  });

  it("holds nothing for a dry run", async () => {
    const key = `{${unique("abd")}}:k`;
    const response = await propose(
      { writes: [{ key, value: "1" }] },
      { headers: { "x-stratadb-dry-run": "true" } },
    );
    expect(response.status, await response.clone().text()).toBe(200);
    await response.body?.cancel();
    await runInDurableObject(shardStub(initialOwner(key)), (_i, state) => {
      expect(
        state.storage.sql
          .exec("SELECT 1 FROM kv_absent_holds WHERE key = ?", key)
          .toArray(),
      ).toHaveLength(0);
    });
  });

  it("rejects with a note, writing nothing; an approval after it decides nothing", async () => {
    const key = `{${unique("rj")}}:k`;
    const changeset = await staged({ writes: [{ key, value: "1" }] });
    const rejected = await decided(changeset.id, "reject", "not this key");
    expect(rejected).toMatchObject({
      decided: true,
      changeset: { state: "rejected", note: "not this key" },
    });
    const late = await decided(changeset.id, "approve", "ignored");
    expect(late).toMatchObject({
      decided: false,
      changeset: { state: "rejected", note: "not this key" },
    });
    expect(await valueOf(key)).toBeNull();
  });

  it("refuses a bad note, and an unknown change set", async () => {
    const changeset = await staged({
      writes: [{ key: `{${unique("nt")}}:k`, value: "1" }],
    });
    for (const body of [
      { note: "x".repeat(1_001) },
      { note: 5 },
      { reason: "x" },
    ]) {
      const response = await callJson(
        "POST",
        `/admin/changesets/${changeset.id}/approve`,
        body,
      );
      expect(response.status).toBe(400);
      await response.body?.cancel();
    }
    const missing = await decide(`cs_3_${"0".repeat(24)}`, "approve");
    expect(missing.status).toBe(404);
    await missing.body?.cancel();
    const malformed = await call("/admin/changesets/nope/approve", {
      method: "POST",
    });
    expect(malformed.status).toBe(404);
    await malformed.body?.cancel();
    // Still pending: nothing was decided.
    const seen = await (await status(changeset.id)).json<Changeset>();
    expect(seen.status).toBe("pending");
  });

  it("expires: an approval at or after expiresAt, and the alarm", async () => {
    const key = `{${unique("ex")}}:k`;
    const late = await staged({
      writes: [{ key, value: "1" }],
      ttlSeconds: 60,
    });
    const lapsed = await staged({
      writes: [{ key: `${key}2`, value: "1" }],
      ttlSeconds: 60,
    });
    for (const id of [late.id, lapsed.id]) {
      await runInDurableObject(
        coordinatorOfChangeset(env, id),
        (instance: Coordinator) => {
          instance["ctx"].storage.sql.exec(
            "UPDATE changesets SET expires_at = ?, due_at = ? WHERE id = ?",
            runtimeNow() - 1,
            runtimeNow() - 1,
            id,
          );
        },
      );
    }
    const decision = await decided(late.id, "approve");
    expect(decision).toMatchObject({
      decided: false,
      changeset: { state: "expired" },
    });
    expect(await valueOf(key)).toBeNull();
    await runDurableObjectAlarm(coordinatorOfChangeset(env, lapsed.id));
    const seen = await (await status(lapsed.id)).json<Changeset>();
    expect(seen.status).toBe("expired");
  });

  it("refuses an approval in maintenance mode, deciding nothing", async () => {
    const changeset = await staged({
      writes: [{ key: `{${unique("ro")}}:k`, value: "1" }],
    });
    const set = await callJson("PUT", "/admin/config", {
      ...DEFAULT_CONFIG,
      readOnly: true,
    });
    expect(set.status).toBe(200);
    await set.body?.cancel();
    try {
      const refused = await decide(changeset.id, "approve");
      expect(refused.status).toBe(503);
      expect((await refused.json<ErrorBody>()).error).toBe("read_only");
    } finally {
      const back = await callJson("PUT", "/admin/config", DEFAULT_CONFIG);
      await back.body?.cancel();
    }
    expect((await (await status(changeset.id)).json<Changeset>()).status).toBe(
      "pending",
    );
  });

  it("takes only the admin token", async () => {
    const changeset = await staged({
      writes: [{ key: `{${unique("ad")}}:k`, value: "1" }],
    });
    const viaData = await callAnonymous(
      `/admin/changesets/${changeset.id}/approve`,
      { method: "POST", headers: { authorization: `Bearer ${env.API_TOKEN}` } },
    );
    expect(viaData.status).toBe(401);
    await viaData.body?.cancel();
  });
});

describe("a suspended proposer", () => {
  it("cannot have its change set applied until resumed, and the applied set is in its log", async () => {
    for (const scope of ["all", "writes"] as const) {
      // semguard: -typescript/no-await-in-loop -- one scope at a time
      const agent = await createClient();
      const key = `{${unique("susp")}}:a`;
      // semguard: -typescript/no-await-in-loop -- as above
      const changeset = await staged(
        { writes: [{ key, value: "v" }] },
        { token: agent.token },
      );
      // semguard: -typescript/no-await-in-loop -- as above
      const suspended = await callJson(
        "POST",
        `/admin/clients/${agent.name}/suspend`,
        { scope },
      );
      expect(suspended.status).toBe(200);
      // semguard: -typescript/no-await-in-loop -- as above
      await suspended.body?.cancel();
      // semguard: -typescript/no-await-in-loop -- as above
      const refused = await decide(changeset.id, "approve");
      expect(refused.status, scope).toBe(403);
      // semguard: -typescript/no-await-in-loop -- as above
      expect((await refused.json<ErrorBody>()).error).toBe("client_suspended");
      // semguard: -typescript/no-await-in-loop -- as above
      expect(await valueOf(key)).toBeNull();
      // Rejecting it stays possible; here the operator resumes instead.
      // semguard: -typescript/no-await-in-loop -- as above
      const resumed = await call(`/admin/clients/${agent.name}/resume`, {
        method: "POST",
      });
      expect(resumed.status).toBe(200);
      // semguard: -typescript/no-await-in-loop -- as above
      await resumed.body?.cancel();
      // semguard: -typescript/no-await-in-loop -- as above
      const decision = await decided(changeset.id, "approve");
      expect(decision.changeset.state).toBe("applied");
      // semguard: -typescript/no-await-in-loop -- as above
      await vi.waitFor(async () => {
        const log = await (
          await call(`/admin/clients/${agent.name}/activity`)
        ).json<{
          entries: { route: string; status: number; keys: number | null }[];
        }>();
        expect(log.entries).toContainEqual(
          expect.objectContaining({ status: 200, keys: 1 }),
        );
      });
    }
  });

  it("can still have its change set rejected", async () => {
    const agent = await createClient();
    const changeset = await staged(
      { writes: [{ key: `{${unique("rej")}}:a`, value: "v" }] },
      { token: agent.token },
    );
    const suspended = await callJson(
      "POST",
      `/admin/clients/${agent.name}/suspend`,
      {},
    );
    await suspended.body?.cancel();
    const decision = await decided(changeset.id, "reject");
    expect(decision.changeset.state).toBe("rejected");
  });
});

describe("a proposer suspended after the operator's check", () => {
  /**
   * Suspends as an operator's call served elsewhere would, before the
   * shards hear of it (no client name: nothing handed over), so only the
   * coordinator's own gate can catch it.
   */
  async function suspendAtGateOnly(name: string): Promise<void> {
    await budgetFor(env, budgetName(name)).gateSuspend(
      { reason: null, until: null, scope: "all" },
      0,
    );
  }

  /** Runs a coordinator's alarm until the change set has an outcome. */
  async function recover(id: string): Promise<ChangesetReview> {
    const stub = coordinatorOfChangeset(env, id);
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE changesets SET due_at = 0 WHERE id = ?",
        id,
      );
    });
    await runDurableObjectAlarm(stub);
    const view = await stub.changesetForReview(id);
    if (view === null) {
      throw new Error("no change set");
    }
    return view;
  }

  /**
   * Marks a staged change set approved and runs its commit (the same one
   * `apply` runs: its key, fingerprint and writer) behind its back: a
   * commit decided and applied whose change set's record was left
   * approved, as when the operator's request went away after the commit.
   */
  async function commitLeftApproved(
    id: string,
    writes: readonly { key: string; value: string }[],
    client: string,
  ): Promise<void> {
    const stub = coordinatorOfChangeset(env, id);
    const fingerprint = await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE changesets SET state = 'approved' WHERE id = ?",
        id,
      );
      return state.storage.sql
        .exec<{
          fingerprint: string;
        }>("SELECT fingerprint FROM changesets WHERE id = ?", id)
        .one().fingerprint;
    });
    const txnId = changesetCommitKey(id);
    const reads = writes.map((write) => ({ key: write.key, version: null }));
    const kvWrites = writes.map((write) => ({
      key: write.key,
      value: write.value,
      expiresAt: null,
    }));
    if (new Set(writes.map((write) => slotOf(write.key))).size === 1) {
      unwrap(
        await shardStub(initialOwner(writes[0]?.key ?? "")).commitKeys(
          {
            reads,
            writes: kvWrites,
            idempotencyKey: txnId,
            fingerprint,
            by: client,
          },
          "test",
        ),
      );
      return;
    }
    unwrap(
      await stub.runKv(
        {
          txnId,
          fingerprint,
          parts: writes.map((write, index) => ({
            slot: slotOf(write.key),
            reads: [reads[index] ?? { key: write.key, version: null }],
            writes: [kvWrites[index] ?? { key: write.key, value: null }],
            by: client,
          })),
        },
        "test",
      ),
    );
  }

  it("is not missed by the approval: the apply is admitted at the proposer's gate", async () => {
    for (const slots of ["one slot", "two slots"] as const) {
      // semguard: -typescript/no-await-in-loop -- one shape at a time
      const agent = await createClient();
      const tag = unique("race");
      const keys =
        slots === "one slot"
          ? [`{${tag}}:a`]
          : [
              uniqueOnShard("race-a", "shard-0"),
              uniqueOnShard("race-b", "shard-1"),
            ];
      // semguard: -typescript/no-await-in-loop -- as above
      const changeset = await staged(
        { writes: keys.map((key) => ({ key, value: "v" })) },
        { token: agent.token },
      );
      // The route's check passed; the suspension comes before the commit.
      // semguard: -typescript/no-await-in-loop -- as above
      await suspendAtGateOnly(agent.name);
      // semguard: -typescript/no-await-in-loop -- as above
      const decision = unwrap(
        await coordinatorOfChangeset(env, changeset.id).decideChangeset(
          changeset.id,
          "approve",
          "race",
        ),
      );
      expect(decision.changeset.state, slots).toBe("conflicted");
      expect(decision.changeset.failure?.code, slots).toBe("client_suspended");
      for (const key of keys) {
        // semguard: -typescript/no-await-in-loop -- as above
        expect(await valueOf(key), slots).toBeNull();
      }
    }
  });

  it("is not applied by the recovery alarm, but a commit decided before is finished", async () => {
    const agent = await createClient();
    // Approved, its commit left for the alarm; then suspended.
    const key = `{${unique("rec")}}:a`;
    const pending = await staged(
      { writes: [{ key, value: "v" }] },
      { token: agent.token },
    );
    await runInDurableObject(
      coordinatorOfChangeset(env, pending.id),
      (_instance, state) => {
        state.storage.sql.exec(
          `UPDATE changesets SET state = 'approved' WHERE id = ?`,
          pending.id,
        );
      },
    );
    // A multi-slot one whose commit was decided and applied before the
    // suspension, its change set's record left approved.
    const pair = [
      uniqueOnShard("rec-a", "shard-0"),
      uniqueOnShard("rec-b", "shard-1"),
    ];
    const pairWrites = pair.map((k) => ({ key: k, value: "w" }));
    const done = await staged({ writes: pairWrites }, { token: agent.token });
    await commitLeftApproved(done.id, pairWrites, agent.name);
    // A single-slot one, the same way.
    const one = `{${unique("rec1")}}:a`;
    const oneWrites = [{ key: one, value: "u" }];
    const doneOne = await staged({ writes: oneWrites }, { token: agent.token });
    await commitLeftApproved(doneOne.id, oneWrites, agent.name);
    // A multi-slot one whose commit was begun and not decided.
    const half = [
      uniqueOnShard("rec-c", "shard-0"),
      uniqueOnShard("rec-d", "shard-1"),
    ];
    const undecided = await staged(
      { writes: half.map((k) => ({ key: k, value: "x" })) },
      { token: agent.token },
    );
    await runInDurableObject(
      coordinatorOfChangeset(env, undecided.id),
      (_instance, state) => {
        state.storage.sql.exec(
          `UPDATE changesets SET state = 'approved' WHERE id = ?`,
          undecided.id,
        );
      },
    );
    const txnId = changesetCommitKey(undecided.id);
    await coordinatorOfChangeset(env, undecided.id).beginKv(
      {
        txnId,
        fingerprint: "f",
        parts: half.map((k) => ({
          slot: slotOf(k),
          reads: [],
          writes: [{ key: k, value: "x" }],
          by: agent.name,
        })),
      },
      "test",
    );

    await suspendAtGateOnly(agent.name);

    const recovered = await recover(pending.id);
    expect(recovered.state).toBe("conflicted");
    expect(recovered.failure?.code).toBe("client_suspended");
    expect(await valueOf(key)).toBeNull();
    // Its commit, sent before and still on its way, arrives now at a shard
    // the suspension has not reached: refused for good, since the release
    // settled its key on the shard (review, I64: a dry run had said "not
    // in" and left the key free for it to land).
    const fingerprint = await runInDurableObject(
      coordinatorOfChangeset(env, pending.id),
      (_instance, state) =>
        state.storage.sql
          .exec<{
            fingerprint: string;
          }>("SELECT fingerprint FROM changesets WHERE id = ?", pending.id)
          .one().fingerprint,
    );
    const late = await shardStub(initialOwner(key)).commitKeys(
      {
        reads: [{ key, version: null }],
        writes: [{ key, value: "v", expiresAt: null }],
        idempotencyKey: changesetCommitKey(pending.id),
        fingerprint,
        by: agent.name,
      },
      "late",
    );
    expect(late).toMatchObject({
      ok: false,
      error: { code: "idempotency_conflict" },
    });
    expect(await valueOf(key)).toBeNull();

    // Decided before: finished, and the record says so.
    expect((await recover(done.id)).state).toBe("applied");
    expect((await recover(doneOne.id)).state).toBe("applied");
    expect(await valueOf(pair[0] ?? "")).toBe("w");
    expect(await valueOf(one)).toBe("u");

    // Not decided: decided abort now, nothing applied, locks let go.
    const aborted = await recover(undecided.id);
    expect(aborted.state).toBe("conflicted");
    expect(aborted.failure?.code).toBe("client_suspended");
    expect(
      (await coordinatorOfChangeset(env, undecided.id).kvStatus(txnId))?.state,
    ).toBe("aborted");
    for (const k of half) {
      expect(await valueOf(k)).toBeNull();
    }
  });
});

describe("following a change set", () => {
  it("shows a client only its own", async () => {
    const owner = await createClient();
    const other = await createClient();
    const changeset = await staged(
      { writes: [{ key: `{${unique("own")}}:k`, value: "1" }] },
      { token: owner.token },
    );
    const mine = await status(changeset.id, owner.token);
    expect(mine.status).toBe(200);
    await mine.body?.cancel();
    for (const token of [other.token, env.API_TOKEN]) {
      const theirs = await status(changeset.id, token);
      expect(theirs.status).toBe(404);
      await theirs.body?.cancel();
    }
    const malformed = await status("cs_1_zz");
    expect(malformed.status).toBe(404);
    await malformed.body?.cancel();
  });
});

describe("requireChangesets", () => {
  it("refuses direct writes under the prefixes, by every route, and stages them", async () => {
    const tag = unique("rq");
    const reviewed = `{${tag}}:reviewed/`;
    const agent = await createClient({
      requireChangesets: { prefixes: [reviewed] },
    });
    const key = `${reviewed}k`;
    const free = `{${tag}}:free`;
    const { cursor } = await (
      await call(`/kv-changes?prefix=${encodeURIComponent(`{${tag}}:`)}`)
    ).json<{ cursor: string }>();
    const refusals = [
      await as(agent.token, "PUT", kvPath(key), "1"),
      await as(agent.token, "DELETE", kvPath(key)),
      await as(
        agent.token,
        "POST",
        "/transactions/commit",
        {
          writes: [
            { key: free, value: "1" },
            { key, value: "1" },
          ],
        },
        { "idempotency-key": unique("c") },
      ),
      await as(
        agent.token,
        "POST",
        "/kv-undo",
        { cursors: [cursor], prefix: `{${tag}}:` },
        { "idempotency-key": unique("u") },
      ),
    ];
    for (const response of refusals) {
      expect(response.status, await response.clone().text()).toBe(403);
      expect((await response.json<ErrorBody>()).error).toBe(
        "changeset_required",
      );
    }
    // Other keys are written directly.
    const direct = await as(agent.token, "PUT", kvPath(free), "1");
    expect(direct.status).toBe(201);
    await direct.body?.cancel();
    // The MCP tool goes through the same route.
    const mcp = await callAnonymous("/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${agent.token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "kv_put", arguments: { key, value: "1" } },
      }),
    });
    const result = await mcp.json<{
      result: { isError?: boolean; structuredContent: { error: string } };
    }>();
    expect(result.result.isError).toBe(true);
    expect(result.result.structuredContent.error).toBe("changeset_required");
    // Staged and approved instead.
    const changeset = await staged(
      { writes: [{ key, value: "reviewed" }] },
      { token: agent.token },
    );
    await decided(changeset.id, "approve");
    expect(await valueOf(key)).toBe("reviewed");
  });

  it("is listed in whoami, and validated when the client is created", async () => {
    const prefixes = [`{${unique("w")}}:`];
    const agent = await createClient({ requireChangesets: { prefixes } });
    const who = await (
      await as(agent.token, "GET", "/whoami")
    ).json<{ policy: { requireChangesets: unknown } }>();
    expect(who.policy.requireChangesets).toEqual({ prefixes });
    for (const policy of [
      { requireChangesets: { prefixes: [] } },
      { requireChangesets: { prefixes: [""] } },
      { requireChangesets: { prefixes: ["a"], extra: 1 } },
      { requireChangesets: ["a"] },
    ]) {
      const response = await callJson("POST", "/admin/clients", {
        name: unique("bad").toLowerCase().slice(0, 32),
        policy,
      });
      expect(response.status, JSON.stringify(policy)).toBe(400);
      await response.body?.cancel();
    }
  });
});

describe("budgets", () => {
  it("counts staging as the write, and the approval not again", async () => {
    await startEarlyInBudgetWindow();
    const agent = await createClient({ budget: { writesPerHour: 2 } });
    const tag = unique("bg");
    const changeset = await staged(
      { writes: [{ key: `{${tag}}:a`, value: "1" }] },
      { token: agent.token },
    );
    await decided(changeset.id, "approve");
    const second = await as(agent.token, "PUT", kvPath(`{${tag}}:b`), "2");
    expect(second.status).toBe(201);
    await second.body?.cancel();
    const over = await as(agent.token, "PUT", kvPath(`{${tag}}:c`), "3");
    expect(over.status).toBe(429);
    expect((await over.json<ErrorBody>()).error).toBe("budget_exceeded");
  });
});

describe("MCP tools", () => {
  it("stage and follow a change set", async () => {
    const key = `{${unique("mcp")}}:k`;
    const call = async (name: string, args: object) => {
      const response = await callAnonymous("/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${env.API_TOKEN}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      });
      return (
        await response.json<{
          result: {
            isError?: boolean;
            structuredContent: Record<string, unknown>;
          };
        }>()
      ).result;
    };
    const dry = await call("changeset_propose", {
      writes: [{ key, value: "1" }],
      dry_run: true,
    });
    expect(dry.structuredContent).toMatchObject({
      dryRun: true,
      outcome: "would_stage",
    });
    const proposed = await call("changeset_propose", {
      writes: [{ key, value: "1" }],
      ttl_seconds: 600,
    });
    expect(proposed.isError).not.toBe(true);
    expect(proposed.structuredContent).toMatchObject({
      status: "pending",
      replayed: false,
      idempotencyKey: expect.any(String),
    });
    const id = proposed.structuredContent["id"] as string;
    await decided(id, "approve", "ok");
    const followed = await call("changeset_status", { id });
    expect(followed.structuredContent).toMatchObject({
      id,
      status: "applied",
      note: "ok",
    });
  });
});
