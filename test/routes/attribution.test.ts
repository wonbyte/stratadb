/**
 * Attribution (THREAT-MODEL.md, I28): every change records the client
 * whose token made it, from authentication alone: `by` in the change feed
 * (and its `?by=` filter), `by` in ledger entries, `createdBy` on
 * accounts, for single-key writes, commits in one slot and across slots,
 * transfers on one shard and through the two-phase commit.
 */
import { describe, expect, it } from "vitest";
import {
  callAnonymous,
  callJson,
  call,
  unique,
  uniqueOnShard,
  type ErrorBody,
} from "../support/helpers";

interface Change {
  key: string;
  version: number;
  value?: string;
  deleted?: true;
  by: string | null;
}

async function client(
  scope?: unknown,
): Promise<{ name: string; token: string }> {
  const name = unique("att").toLowerCase().slice(0, 32);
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

async function changesOf(
  prefix: string,
  cursor: string,
  by?: string,
): Promise<Change[]> {
  const query = new URLSearchParams({ prefix, cursor, limit: "1000" });
  if (by !== undefined) {
    query.set("by", by);
  }
  const response = await call(`/kv-changes?${query.toString()}`);
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json<{ changes: Change[] }>()).changes;
}

async function ok(response: Response): Promise<void> {
  expect(response.status, await response.clone().text()).toBeLessThan(300);
  await response.body?.cancel();
}

describe("the change feed names who wrote", () => {
  it("records the client of puts, deletes and commits, and filters by it", async () => {
    const agent = await client();
    const tag = unique("att");
    const prefix = `{${tag}}:`;
    const cursor = await cursorOf(prefix);
    await ok(
      await as(
        agent.token,
        "PUT",
        `/kv/${encodeURIComponent(`${prefix}a`)}`,
        "1",
      ),
    );
    await ok(
      await call(`/kv/${encodeURIComponent(`${prefix}b`)}`, {
        method: "PUT",
        body: "2",
      }),
    );
    await ok(
      await as(
        agent.token,
        "POST",
        "/transactions/commit",
        {
          writes: [
            { key: `${prefix}c`, value: "3" },
            { key: `${prefix}a`, value: "4" },
          ],
        },
        { "idempotency-key": unique("c") },
      ),
    );
    await ok(
      await as(
        agent.token,
        "DELETE",
        `/kv/${encodeURIComponent(`${prefix}b`)}`,
      ),
    );

    const all = await changesOf(prefix, cursor);
    expect(
      all.map((change) => [change.key, change.by, change.deleted ?? false]),
    ).toEqual([
      [`${prefix}a`, agent.name, false],
      [`${prefix}b`, "default", false],
      // One commit: one version, in key order.
      [`${prefix}a`, agent.name, false],
      [`${prefix}c`, agent.name, false],
      [`${prefix}b`, agent.name, true],
    ]);
    const mine = await changesOf(prefix, cursor, agent.name);
    expect(mine.every((change) => change.by === agent.name)).toBe(true);
    expect(mine).toHaveLength(4);
    expect(await changesOf(prefix, cursor, "default")).toEqual([all[1]]);
    expect(await changesOf(prefix, cursor, "nobody")).toEqual([]);
  });

  it("records the client of a commit across slots, on every slot", async () => {
    const agent = await client();
    const one = `{${unique("atx")}}:`;
    const two = `{${unique("aty")}}:`;
    const cursors = [await cursorOf(one), await cursorOf(two)];
    await ok(
      await as(
        agent.token,
        "POST",
        "/transactions/commit",
        {
          writes: [
            { key: `${one}k`, value: "1" },
            { key: `${two}k`, value: "2" },
          ],
        },
        { "idempotency-key": unique("c") },
      ),
    );
    for (const [index, prefix] of [one, two].entries()) {
      const changes = await changesOf(prefix, cursors[index] ?? "");
      expect(changes.map((change) => change.by)).toEqual([agent.name]);
    }
  });

  it("refuses a `by` that is not a client name", async () => {
    const prefix = `{${unique("atb")}}:`;
    const cursor = await cursorOf(prefix);
    const response = await call(
      `/kv-changes?prefix=${encodeURIComponent(prefix)}&cursor=${cursor}&by=${encodeURIComponent("Not A Name!")}`,
    );
    expect(response.status).toBe(400);
    expect((await response.json<ErrorBody>()).error).toBe("invalid_request");
  });

  it("is taken from the token, never from the request", async () => {
    const agent = await client();
    const prefix = `{${unique("atf")}}:`;
    const cursor = await cursorOf(prefix);
    await ok(
      await as(
        agent.token,
        "POST",
        "/transactions/commit",
        { writes: [{ key: `${prefix}k`, value: "1" }], by: "default" },
        { "idempotency-key": unique("c") },
      ),
    );
    const changes = await changesOf(prefix, cursor);
    expect(changes.map((change) => change.by)).toEqual([agent.name]);
  });
});

describe("the ledger names who moved money", () => {
  for (const second of ["shard-0", "shard-1"]) {
    it(`records the client on both entries of a transfer (${second === "shard-0" ? "one shard" : "two shards"})`, async () => {
      const agent = await client();
      const mint = unique("atm");
      await ok(
        await callJson("PUT", `/ledger/accounts/${mint}`, { kind: "system" }),
      );
      const from = uniqueOnShard("atfrom", "shard-0");
      const to = uniqueOnShard("atto", second);
      await ok(await as(agent.token, "PUT", `/ledger/accounts/${from}`, {}));
      await ok(await as(agent.token, "PUT", `/ledger/accounts/${to}`, {}));
      const account = await (
        await call(`/ledger/accounts/${from}`)
      ).json<{
        createdBy: string | null;
      }>();
      expect(account.createdBy).toBe(agent.name);
      await ok(
        await callJson(
          "POST",
          "/ledger/transfers",
          { fromAccount: mint, toAccount: from, amount: 100 },
          { "idempotency-key": unique("fund") },
        ),
      );
      await ok(
        await as(
          agent.token,
          "POST",
          "/ledger/transfers",
          { fromAccount: from, toAccount: to, amount: 40 },
          { "idempotency-key": unique("t") },
        ),
      );
      for (const [id, expected] of [
        [from, ["default", agent.name]],
        [to, [agent.name]],
      ] as const) {
        const page = await (
          await call(`/ledger/accounts/${id}/entries`)
        ).json<{
          entries: { by: string | null }[];
        }>();
        expect(page.entries.map((entry) => entry.by)).toEqual(expected);
      }
    });
  }
});
