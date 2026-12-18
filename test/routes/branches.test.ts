/**
 * Branches through the Worker (src/routes/branches.ts, src/kv/branches.ts,
 * src/shard/branch-rpcs.ts): a branch reads its own writes and the live
 * base for every other key, writes nothing to the base, becomes a change
 * set that an operator approves (applied only if no key moved since the
 * branch wrote it), and is owned by its client, within its scope, under
 * its gate, bounded, and dropped when its slot leaves the shard.
 * specs/branches.spock models isolation and the merge.
 */
import { runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import {
  MAX_BRANCH_KEYS,
  MAX_BRANCHES_PER_CLIENT,
  sweepBranches,
} from "../../src/kv/branches";
import { slotOf } from "../../src/slots/partition";
import { purgeRange, rangeOf } from "../../src/shard/slot-data";
import { clearClientCache } from "../../src/worker/clients";
import { clearSuspensionCache } from "../../src/worker/gate";
import { clearSchemaCache } from "../../src/worker/schemas";
import { shardStub } from "../support/cluster";
import {
  call,
  callAnonymous,
  callJson,
  freshShard,
  initialOwner,
  moveSlot,
  seededRandom,
  unassignedShard,
  unique,
  type ErrorBody,
} from "../support/helpers";
import {
  HistoryRecorder,
  isLinearizable,
  type Operation,
} from "../support/linearizability";

afterEach(() => {
  clearClientCache();
  clearSuspensionCache();
  clearSchemaCache();
});

const BRANCH = "x-stratadb-branch";

interface Branch {
  id: string;
  prefix: string;
  status: string;
  expiresAt: number;
  keys: number;
  changeset: string | null;
}

interface Client {
  readonly name: string;
  readonly token: string;
}

async function createClient(
  scope?: unknown,
  policy?: unknown,
): Promise<Client> {
  const name = unique("br").toLowerCase().slice(0, 32);
  const response = await callJson("POST", "/admin/clients", {
    name,
    scope,
    policy,
  });
  expect(response.status, await response.clone().text()).toBe(201);
  return { name, token: (await response.json<{ token: string }>()).token };
}

function as(
  token: string | null,
  method: string,
  path: string,
  body?: string | object,
  headers: Record<string, string> = {},
): Promise<Response> {
  const init: RequestInit = {
    method,
    headers: {
      ...(typeof body === "object"
        ? { "content-type": "application/json" }
        : {}),
      ...headers,
    },
    ...(body === undefined
      ? {}
      : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  };
  return token === null
    ? call(path, init)
    : callAnonymous(path, {
        ...init,
        headers: {
          authorization: `Bearer ${token}`,
          ...(init.headers as Record<string, string>),
        },
      });
}

const kvPath = (key: string): string => `/kv/${encodeURIComponent(key)}`;

async function makeBranch(
  prefix: string,
  token: string | null = null,
  ttlSeconds?: number,
): Promise<Branch> {
  const response = await as(token, "POST", "/branches", {
    prefix,
    ...(ttlSeconds === undefined ? {} : { ttlSeconds }),
  });
  expect(response.status, await response.clone().text()).toBe(201);
  return response.json<Branch>();
}

async function basePut(key: string, value: string): Promise<number> {
  const response = await call(kvPath(key), { method: "PUT", body: value });
  expect(response.status, await response.clone().text()).toBeLessThan(300);
  return (await response.json<{ version: number }>()).version;
}

async function baseValue(key: string): Promise<string | null> {
  const response = await call(kvPath(key));
  if (response.status === 404) {
    await response.body?.cancel();
    return null;
  }
  expect(response.status).toBe(200);
  return response.text();
}

function branchPut(
  branch: string,
  key: string,
  value: string,
  token: string | null = null,
  headers: Record<string, string> = {},
): Promise<Response> {
  return as(token, "PUT", kvPath(key), value, { [BRANCH]: branch, ...headers });
}

async function branchPutOk(
  branch: string,
  key: string,
  value: string,
): Promise<{ outcome: string; version: number }> {
  const response = await branchPut(branch, key, value);
  expect(response.status, await response.clone().text()).toBeLessThan(300);
  return response.json();
}

function branchGet(
  branch: string,
  key: string,
  token: string | null = null,
): Promise<Response> {
  return as(token, "GET", kvPath(key), undefined, { [BRANCH]: branch });
}

async function errorOf(response: Response): Promise<ErrorBody> {
  expect(response.status).toBeGreaterThanOrEqual(400);
  return response.json<ErrorBody>();
}

function propose(
  branch: Branch,
  key = unique("prop"),
  token: string | null = null,
): Promise<Response> {
  return as(
    token,
    "POST",
    `/branches/${branch.id}/changeset?prefix=${encodeURIComponent(branch.prefix)}`,
    {},
    { "idempotency-key": key },
  );
}

async function approve(id: string): Promise<{ status: string }> {
  const response = await callJson(
    "POST",
    `/admin/changesets/${id}/approve`,
    {},
  );
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json<{ changeset: { status: string } }>()).changeset;
}

describe("reading and writing a branch", () => {
  it("reads its own writes, falls through to the base, and writes nothing there", async () => {
    const tag = unique("rw");
    const prefix = `{${tag}}:`;
    await basePut(`${prefix}a`, "base-a");
    await basePut(`${prefix}b`, "base-b");
    await basePut(`${prefix}c`, "base-c");
    const branch = await makeBranch(prefix);
    expect(branch).toMatchObject({ prefix, status: "open", keys: 0 });

    expect((await branchPutOk(branch.id, `${prefix}a`, "mine-a")).outcome).toBe(
      "updated",
    );
    expect((await branchPutOk(branch.id, `${prefix}d`, "mine-d")).outcome).toBe(
      "created",
    );
    const removed = await as(null, "DELETE", kvPath(`${prefix}b`), undefined, {
      [BRANCH]: branch.id,
    });
    expect(await removed.json()).toMatchObject({ outcome: "deleted" });

    // Through the branch: its writes, and the base for the rest.
    const a = await branchGet(branch.id, `${prefix}a`);
    expect(await a.text()).toBe("mine-a");
    expect(a.headers.get("x-stratadb-branched")).toBe("true");
    expect(a.headers.get("x-stratadb-cache")).toBe("bypass");
    const c = await branchGet(branch.id, `${prefix}c`);
    expect(await c.text()).toBe("base-c");
    expect(c.headers.get("x-stratadb-branched")).toBe("false");
    expect((await branchGet(branch.id, `${prefix}b`)).status).toBe(404);

    // The base is untouched.
    expect(await baseValue(`${prefix}a`)).toBe("base-a");
    expect(await baseValue(`${prefix}b`)).toBe("base-b");
    expect(await baseValue(`${prefix}d`)).toBeNull();

    // A base write lands for keys the branch has not written.
    await basePut(`${prefix}c`, "base-c2");
    expect(await (await branchGet(branch.id, `${prefix}c`)).text()).toBe(
      "base-c2",
    );

    // A listing merges both in key order, pages included.
    const listed = await as(
      null,
      "GET",
      `/kv?prefix=${encodeURIComponent(prefix)}&limit=2`,
      undefined,
      { [BRANCH]: branch.id },
    );
    const first = await listed.json<{
      items: { key: string; value: string; branched?: boolean }[];
      next: string | null;
    }>();
    expect(first.items.map((item) => [item.key, item.value])).toEqual([
      [`${prefix}a`, "mine-a"],
      [`${prefix}c`, "base-c2"],
    ]);
    expect(first.items[0]?.branched).toBe(true);
    const rest = await as(
      null,
      "GET",
      `/kv?prefix=${encodeURIComponent(prefix)}&limit=2&after=${encodeURIComponent(first.next ?? "")}`,
      undefined,
      { [BRANCH]: branch.id },
    );
    const second = await rest.json<{
      items: { key: string; value: string }[];
      next: string | null;
    }>();
    expect(second.items.map((item) => item.key)).toEqual([`${prefix}d`]);
    expect(second.next).toBeNull();

    // A batch read through the branch.
    const batch = await as(
      null,
      "POST",
      "/batch/get",
      { keys: [`${prefix}a`, `${prefix}b`, `${prefix}c`] },
      { [BRANCH]: branch.id },
    );
    const read = await batch.json<{ items: { value: string | null }[] }>();
    expect(read.items.map((item) => item.value)).toEqual([
      "mine-a",
      null,
      "base-c2",
    ]);
  });

  it("checks conditions against what the branch reads, and replays a retried write", async () => {
    const prefix = `{${unique("cond")}}:`;
    const key = `${prefix}k`;
    const base = await basePut(key, "v1");
    const branch = await makeBranch(prefix);
    // Untouched: the condition is the base's version.
    expect(
      (
        await branchPut(branch.id, key, "x", null, {
          "if-match": `"${base + 1}"`,
        })
      ).status,
    ).toBe(412);
    const first = await branchPut(branch.id, key, "x", null, {
      "if-match": `"${base}"`,
      "idempotency-key": "same",
    });
    expect(first.status).toBe(200);
    const { version } = await first.json<{ version: number }>();
    const again = await branchPut(branch.id, key, "x", null, {
      "if-match": `"${base}"`,
      "idempotency-key": "same",
    });
    expect(again.status).toBe(200);
    expect(again.headers.get("idempotent-replayed")).toBe("true");
    const other = await branchPut(branch.id, key, "y", null, {
      "idempotency-key": "same",
    });
    expect((await errorOf(other)).error).toBe("idempotency_conflict");
    // Written: the condition is the branch's own version.
    expect(
      (
        await branchPut(branch.id, key, "z", null, {
          "if-match": `"${version}"`,
        })
      ).status,
    ).toBe(200);
    expect(
      (await branchPut(branch.id, key, "w", null, { "if-none-match": "*" }))
        .status,
    ).toBe(412);
  });

  it("refuses what a branch does not cover", async () => {
    const prefix = `{${unique("no")}}:`;
    const branch = await makeBranch(prefix);
    const headers = { [BRANCH]: branch.id };
    for (const [method, path, body] of [
      ["POST", "/transactions/commit", { writes: [] }],
      ["POST", "/kv-undo", {}],
      ["GET", `/kv-changes?prefix=${encodeURIComponent(prefix)}`, undefined],
      ["PUT", "/ledger/accounts/x", {}],
      ["POST", "/changesets", { writes: [] }],
      ["POST", "/search", { query: "x" }],
    ] as const) {
      const response = await as(null, method, path, body, headers);
      expect(response.status, path).toBe(400);
      await response.body?.cancel();
    }
    // A key outside the branch's prefix.
    const outside = await branchPut(branch.id, `{${unique("other")}}:k`, "v");
    expect((await errorOf(outside)).error).toBe("invalid_request");
    // No dry run, no snapshot, no binary or large value.
    const dry = await branchPut(branch.id, `${prefix}k`, "v", null, {
      "x-stratadb-dry-run": "true",
    });
    expect((await errorOf(dry)).error).toBe("invalid_request");
    const snap = await as(
      null,
      "GET",
      `${kvPath(`${prefix}k`)}?snapshot=1`,
      undefined,
      headers,
    );
    expect(snap.status).toBe(400);
    await snap.body?.cancel();
    const large = await branchPut(
      branch.id,
      `${prefix}big`,
      "x".repeat(70_000),
    );
    expect(large.status).toBe(413);
    await large.body?.cancel();
    // A malformed or unknown id.
    const bad = await branchGet("nope", `${prefix}k`);
    expect((await errorOf(bad)).error).toBe("branch_not_found");
    const unknown = await branchGet(`br_${"0".repeat(24)}`, `${prefix}k`);
    expect((await errorOf(unknown)).error).toBe("branch_not_found");
    // A prefix without a hash tag.
    const untagged = await callJson("POST", "/branches", { prefix: "plain:" });
    expect((await errorOf(untagged)).error).toBe("invalid_request");
  });
});

describe("proposing a branch", () => {
  it("becomes a change set; approved, its writes land as one commit", async () => {
    const prefix = `{${unique("pr")}}:`;
    await basePut(`${prefix}keep`, "old");
    await basePut(`${prefix}gone`, "bye");
    const branch = await makeBranch(prefix);
    await branchPutOk(branch.id, `${prefix}keep`, "new");
    await branchPutOk(branch.id, `${prefix}fresh`, "hello");
    await as(null, "DELETE", kvPath(`${prefix}gone`), undefined, {
      [BRANCH]: branch.id,
    });
    // A delete of a key the base never had changes nothing: left out.
    await as(null, "DELETE", kvPath(`${prefix}never`), undefined, {
      [BRANCH]: branch.id,
    });

    const diff = await call(
      `/branches/${branch.id}?prefix=${encodeURIComponent(prefix)}`,
    );
    const shown = await diff.json<{
      status: string;
      keys: number;
      diff: { key: string; change: string }[];
    }>();
    expect(shown.keys).toBe(4);
    expect(
      Object.fromEntries(shown.diff.map((entry) => [entry.key, entry.change])),
    ).toEqual({
      [`${prefix}keep`]: "updated",
      [`${prefix}fresh`]: "created",
      [`${prefix}gone`]: "deleted",
      [`${prefix}never`]: "none",
    });

    const proposal = await propose(branch, "p1");
    expect(proposal.status, await proposal.clone().text()).toBe(201);
    const changeset = await proposal.json<{
      id: string;
      status: string;
      diff: { key: string }[];
      branch: Branch;
    }>();
    expect(changeset.status).toBe("pending");
    expect(changeset.diff).toHaveLength(3);
    expect(changeset.branch).toMatchObject({
      status: "proposed",
      changeset: changeset.id,
      keys: 0,
    });
    // Nothing on the base yet; the branch takes no more writes.
    expect(await baseValue(`${prefix}keep`)).toBe("old");
    expect(
      (await errorOf(await branchPut(branch.id, `${prefix}keep`, "more")))
        .error,
    ).toBe("branch_closed");
    // The same proposal again answers the same change set.
    const again = await propose(branch, "p1");
    expect(again.status).toBe(200);
    expect((await again.json<{ id: string }>()).id).toBe(changeset.id);
    // Another proposal of it is refused.
    expect((await errorOf(await propose(branch, "p2"))).error).toBe(
      "branch_closed",
    );

    expect((await approve(changeset.id)).status).toBe("applied");
    expect(await baseValue(`${prefix}keep`)).toBe("new");
    expect(await baseValue(`${prefix}fresh`)).toBe("hello");
    expect(await baseValue(`${prefix}gone`)).toBeNull();
  });

  it("refuses a proposal over a base write made since, and opens the branch again", async () => {
    const prefix = `{${unique("cf")}}:`;
    const key = `${prefix}k`;
    await basePut(key, "v1");
    const branch = await makeBranch(prefix);
    await branchPutOk(branch.id, key, "mine");
    const now = await basePut(key, "theirs");
    const refused = await propose(branch);
    const body = await refused.json<
      ErrorBody & { changed: { key: string; now: number }[] }
    >();
    expect(refused.status).toBe(409);
    expect(body.error).toBe("transaction_conflict");
    expect(body.changed).toEqual([expect.objectContaining({ key, now })]);
    // The diff says so too.
    const diff = await call(
      `/branches/${branch.id}?prefix=${encodeURIComponent(prefix)}`,
    );
    expect(
      (await diff.json<{ diff: { baseChanged?: boolean; now?: number }[] }>())
        .diff[0],
    ).toMatchObject({ baseChanged: true, now });
    // Open again: writing the key once more is made over the base now.
    await branchPutOk(branch.id, key, "mine, over theirs");
    const proposal = await propose(branch);
    expect(proposal.status).toBe(201);
    const { id } = await proposal.json<{ id: string }>();
    expect((await approve(id)).status).toBe("applied");
    expect(await baseValue(key)).toBe("mine, over theirs");
  });

  it("never overwrites a base write that lands after the proposal", async () => {
    const prefix = `{${unique("late")}}:`;
    const key = `${prefix}k`;
    const branch = await makeBranch(prefix);
    await branchPutOk(branch.id, key, "mine");
    const proposal = await propose(branch);
    const { id } = await proposal.json<{ id: string }>();
    await basePut(key, "theirs");
    expect((await approve(id)).status).toBe("conflicted");
    expect(await baseValue(key)).toBe("theirs");
  });

  it("refuses an empty proposal and opens the branch again", async () => {
    const prefix = `{${unique("empty")}}:`;
    const branch = await makeBranch(prefix);
    expect((await errorOf(await propose(branch))).error).toBe(
      "invalid_request",
    );
    expect((await branchPut(branch.id, `${prefix}k`, "v")).status).toBe(201);
  });
});

describe("who may use a branch", () => {
  it("stays in the token's scope and with its client", async () => {
    const tag = unique("sc");
    const mine = await createClient({ keys: [`{${tag}}:`] });
    const other = await createClient({ keys: [`{${tag}}:`] });
    const outside = await as(mine.token, "POST", "/branches", {
      prefix: `{${unique("elsewhere")}}:`,
    });
    expect((await errorOf(outside)).error).toBe("forbidden");
    const branch = await makeBranch(`{${tag}}:`, mine.token);
    expect(
      (await branchPut(branch.id, `{${tag}}:k`, "v", mine.token)).status,
    ).toBe(201);
    // Another client: the branch does not exist for it.
    expect(
      (await errorOf(await branchGet(branch.id, `{${tag}}:k`, other.token)))
        .error,
    ).toBe("branch_not_found");
    expect(
      (
        await errorOf(
          await branchPut(branch.id, `{${tag}}:k`, "x", other.token),
        )
      ).error,
    ).toBe("branch_not_found");
    const diff = await as(
      other.token,
      "GET",
      `/branches/${branch.id}?prefix=${encodeURIComponent(`{${tag}}:`)}`,
    );
    expect((await errorOf(diff)).error).toBe("branch_not_found");
    const discard = await as(
      other.token,
      "DELETE",
      `/branches/${branch.id}?prefix=${encodeURIComponent(`{${tag}}:`)}`,
    );
    expect(await discard.json()).toMatchObject({ discarded: false });
    expect(
      await (await branchGet(branch.id, `{${tag}}:k`, mine.token)).text(),
    ).toBe("v");
  });

  it("is refused to a read-only client, and to a suspended one", async () => {
    const tag = unique("ro");
    const reader = await createClient({ keys: [`{${tag}}:`], readOnly: true });
    expect(
      (
        await errorOf(
          await as(reader.token, "POST", "/branches", { prefix: `{${tag}}:` }),
        )
      ).error,
    ).toBe("forbidden");
    const writer = await createClient(
      { keys: [`{${tag}}:`] },
      { exactSuspension: true },
    );
    const branch = await makeBranch(`{${tag}}:`, writer.token);
    const suspended = await callJson(
      "POST",
      `/admin/clients/${writer.name}/suspend`,
      {},
    );
    expect(suspended.status, await suspended.clone().text()).toBe(200);
    expect(
      (
        await errorOf(
          await branchPut(branch.id, `{${tag}}:k`, "v", writer.token),
        )
      ).error,
    ).toBe("client_suspended");
  });

  it("lets a client that must stage change sets write a branch and propose it", async () => {
    const tag = unique("req");
    const prefix = `{${tag}}:`;
    const agent = await createClient(
      { keys: [prefix] },
      { requireChangesets: { prefixes: [prefix] } },
    );
    const direct = await as(agent.token, "PUT", kvPath(`${prefix}k`), "v");
    expect((await errorOf(direct)).error).toBe("changeset_required");
    const branch = await makeBranch(prefix, agent.token);
    expect(
      (await branchPut(branch.id, `${prefix}k`, "v", agent.token)).status,
    ).toBe(201);
    const proposal = await propose(branch, unique("p"), agent.token);
    expect(proposal.status, await proposal.clone().text()).toBe(201);
    const { id } = await proposal.json<{ id: string }>();
    expect((await approve(id)).status).toBe("applied");
    expect(await baseValue(`${prefix}k`)).toBe("v");
  });
});

describe("limits and cleanup", () => {
  it("caps keys per branch and branches per client", async () => {
    const tag = unique("cap");
    const prefix = `{${tag}}:`;
    const client = await createClient({ keys: [prefix] });
    const branch = await makeBranch(prefix, client.token);
    for (let index = 0; index < MAX_BRANCH_KEYS; index++) {
      expect(
        (await branchPut(branch.id, `${prefix}${index}`, "v", client.token))
          .status,
      ).toBe(201);
    }
    const full = await branchPut(branch.id, `${prefix}more`, "v", client.token);
    expect((await errorOf(full)).error).toBe("branch_full");
    // Writing a key it has already written again is fine.
    expect(
      (await branchPut(branch.id, `${prefix}0`, "w", client.token)).status,
    ).toBe(200);
    for (let index = 1; index < MAX_BRANCHES_PER_CLIENT; index++) {
      await makeBranch(prefix, client.token);
    }
    const over = await as(client.token, "POST", "/branches", { prefix });
    expect((await errorOf(over)).error).toBe("branch_full");
    // Discarding one makes room; a second discard finds nothing.
    const path = `/branches/${branch.id}?prefix=${encodeURIComponent(prefix)}`;
    expect(await (await as(client.token, "DELETE", path)).json()).toMatchObject(
      { discarded: true },
    );
    expect(await (await as(client.token, "DELETE", path)).json()).toMatchObject(
      { discarded: false },
    );
    expect(
      (await errorOf(await branchGet(branch.id, `${prefix}0`, client.token)))
        .error,
    ).toBe("branch_not_found");
    await makeBranch(prefix, client.token);
  });

  it("expires: unreadable at once, its rows deleted by the alarm's sweep", async () => {
    const prefix = `{${unique("exp")}}:`;
    const key = `${prefix}k`;
    const branch = await makeBranch(prefix, null, 60);
    await branchPutOk(branch.id, key, "v");
    const shard = shardStub(initialOwner(key));
    const swept = await runInDurableObject(shard, (_instance, state) => {
      const sql = state.storage.sql;
      const deleted = sweepBranches(sql, branch.expiresAt, 1_000);
      return {
        deleted,
        left: sql
          .exec("SELECT 1 FROM kv_branch_keys WHERE branch = ?", branch.id)
          .toArray().length,
      };
    });
    expect(swept.deleted).toBeGreaterThanOrEqual(1);
    expect(swept.left).toBe(0);
    expect((await errorOf(await branchGet(branch.id, key))).error).toBe(
      "branch_not_found",
    );
  });

  it("schedules the alarm for the first expiry", async () => {
    const prefix = `{${unique("alarm")}}:`;
    const branch = await makeBranch(prefix, null, 60);
    const alarm = await runInDurableObject(
      shardStub(initialOwner(prefix)),
      (_instance, state) => state.storage.getAlarm(),
    );
    expect(alarm).not.toBeNull();
    expect(alarm as number).toBeLessThanOrEqual(branch.expiresAt);
  });
});

describe("branches and slots", () => {
  it("does not follow its slot: a move drops it on both sides", async () => {
    const prefix = `{${unique("mv")}}:`;
    const key = `${prefix}k`;
    const source = await freshShard();
    const target = unassignedShard();
    const id = `br_${"a".repeat(24)}`;
    expect(
      (
        await source.createBranch({
          id,
          client: "default",
          prefix,
          ttlMs: 60_000,
        })
      ).ok,
    ).toBe(true);
    const written = await source.branchWrite(
      id,
      "default",
      { key, value: "v", ttlMs: null, condition: { kind: "any" } },
      "write-1",
    );
    expect(written.ok).toBe(true);
    await moveSlot(source, target, slotOf(key), 2);
    const left = await runInDurableObject(source, (_instance, state) =>
      state.storage.sql
        .exec("SELECT 1 FROM kv_branch_keys WHERE branch = ?", id)
        .toArray(),
    );
    expect(left).toEqual([]);
    const there = await target.branchRead(id, "default", [key]);
    expect(there.ok ? null : there.error.code).toBe("branch_not_found");
    // The source, which no longer owns the slot, sends the caller on.
    const here = await source.branchRead(id, "default", [key]);
    expect(here.ok ? null : here.error.code).toBe("stale_map");
  });

  it("is not backed up: a shard rebuilt from R2 has the base, not the branch", async () => {
    const prefix = `{${unique("bk")}}:`;
    const key = `${prefix}k`;
    const shard = await freshShard();
    const id = `br_${"b".repeat(24)}`;
    expect(
      (
        await shard.createBranch({
          id,
          client: "default",
          prefix,
          ttlMs: 60_000,
        })
      ).ok,
    ).toBe(true);
    const written = await shard.branchWrite(
      id,
      "default",
      { key, value: "branched", ttlMs: null, condition: { kind: "any" } },
      "write-1",
    );
    expect(written.ok).toBe(true);
    await shard.flushLog();
    const copy = unassignedShard();
    const name = (await shard.backupStatus()).shard;
    expect((await copy.restoreFrom(name, {})).ok).toBe(true);
    const rows = await runInDurableObject(
      copy,
      (_instance, state) =>
        state.storage.sql
          .exec<{ n: number }>(
            "SELECT (SELECT COUNT(*) FROM kv_branches) + (SELECT COUNT(*) FROM kv_branch_keys) AS n",
          )
          .one().n,
    );
    expect(rows).toBe(0);
    const read = await copy.branchRead(id, "default", [key]);
    expect(read.ok ? null : read.error.code).toBe("branch_not_found");
  });

  it("is dropped with a placement's carve of its range, and only then", async () => {
    const tag = unique("carve");
    const placed = `acme/{${tag}}:`;
    const kept = `{${tag}}:`;
    const inside = await makeBranch(placed);
    const outside = await makeBranch(kept);
    const shard = shardStub(initialOwner(kept));
    expect(slotOf(placed)).toBe(slotOf(kept));
    const left = await runInDurableObject(shard, (_instance, state) => {
      const sql = state.storage.sql;
      purgeRange(sql, slotOf(kept), rangeOf("acme/"));
      return sql
        .exec<{ id: string }>(
          "SELECT id FROM kv_branches WHERE id IN (?, ?)",
          inside.id,
          outside.id,
        )
        .toArray()
        .map((row) => row.id);
    });
    expect(left).toEqual([outside.id]);
  });
});

describe("concurrency", () => {
  it("keeps the base linearizable while branch writes race base writes", async () => {
    const prefix = `{${unique("lin")}}:`;
    const key = `${prefix}k`;
    const branch = await makeBranch(prefix);
    const recorder = new HistoryRecorder();
    const random = seededRandom(7);
    let counter = 0;
    const branchValues = new Set<string>();
    async function worker(): Promise<void> {
      for (let step = 0; step < 12; step++) {
        const roll = random();
        const invokedAt = recorder.tick();
        if (roll < 0.35) {
          counter += 1;
          const value = `base-${counter}`;
          const response = await call(kvPath(key), {
            method: "PUT",
            body: value,
          });
          await response.body?.cancel();
          recorder.record({
            kind: "write",
            value,
            invokedAt,
            returnedAt: response.status < 300 ? recorder.tick() : null,
          });
        } else if (roll < 0.65) {
          counter += 1;
          const value = `branch-${counter}`;
          branchValues.add(value);
          const response = await branchPut(branch.id, key, value);
          await response.body?.cancel();
          recorder.tick();
        } else {
          const response = await call(kvPath(key));
          const value = response.status === 200 ? await response.text() : null;
          if (response.status !== 200) {
            await response.body?.cancel();
          }
          recorder.record({
            kind: "read",
            value,
            invokedAt,
            returnedAt: recorder.tick(),
          });
        }
      }
    }
    await Promise.all([worker(), worker(), worker()]);
    const history: Operation[] = recorder.operations;
    // No base read ever saw a branch's value...
    for (const operation of history) {
      expect(branchValues.has(operation.value ?? "")).toBe(false);
    }
    // ...and the base, alone, is a linearizable register.
    expect(isLinearizable(history)).toBe(true);
    // The branch reads its own last write.
    const last = await branchGet(branch.id, key);
    expect(branchValues.has(await last.text())).toBe(true);
  }, 60_000);

  it("closes a branch to writes while it is proposed", async () => {
    const prefix = `{${unique("race")}}:`;
    const branch = await makeBranch(prefix);
    await branchPutOk(branch.id, `${prefix}a`, "1");
    const [proposal, ...writes] = await Promise.all([
      propose(branch),
      ...Array.from({ length: 4 }, (_, index) =>
        branchPut(branch.id, `${prefix}w${index}`, "x"),
      ),
    ]);
    expect(proposal.status, await proposal.clone().text()).toBe(201);
    const { id, diff } = await proposal.json<{
      id: string;
      diff: { key: string }[];
    }>();
    // Every write either landed before the freeze (and is in the change
    // set) or was refused: none is lost in between.
    const accepted: string[] = [];
    for (const [index, write] of writes.entries()) {
      if (write.status < 300) {
        accepted.push(`${prefix}w${index}`);
      } else {
        expect((await errorOf(write)).error).toBe("branch_closed");
      }
    }
    expect(diff.map((entry) => entry.key).sort()).toEqual(
      [`${prefix}a`, ...accepted].sort(),
    );
    expect((await approve(id)).status).toBe("applied");
  });
});
