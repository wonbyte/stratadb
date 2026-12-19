/**
 * The example consumer of the change push (examples/queue-consumer),
 * against this Worker: its D1 tables are kept in a scratch Durable
 * Object's SQLite (the same engine as D1), and its fetch goes to the
 * Worker. Not the push itself (test/backup/push.test.ts): the messages
 * here are made by hand, as the queue would deliver them.
 */
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import consumer from "../../examples/queue-consumer/src/index";
import type { Shard } from "../../src/shard/shard";
import { slotOf } from "../../src/slots/partition";
import { call, unassignedShard, unique } from "../support/helpers";

const ORIGIN = "https://stratadb.test";

afterEach(() => {
  vi.unstubAllGlobals();
});

/** D1's statement API over a Durable Object's SQLite. */
function d1Over(sql: SqlStorage): D1Database {
  const prepare = (query: string) => {
    let values: unknown[] = [];
    const statement = {
      bind(...bound: unknown[]) {
        values = bound;
        return statement;
      },
      async run() {
        sql.exec(query, ...values);
        return { success: true, results: [], meta: {} };
      },
      async all() {
        return {
          success: true,
          results: sql.exec(query, ...values).toArray(),
          meta: {},
        };
      },
    };
    return statement;
  };
  return { prepare } as unknown as D1Database;
}

type Row = { key: string; seq: number; value: string | null; deleted: number };

/**
 * Runs `body` with a consumer whose D1 is a fresh scratch object's SQLite
 * and whose fetch reaches the Worker; `deliver` hands it one message.
 */
async function withConsumer(
  body: (
    deliver: (message: object) => Promise<"ack" | "retry">,
    rows: (key: string) => Row[],
  ) => Promise<void>,
): Promise<void> {
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
    exports.default.fetch(new Request(input, init)),
  );
  await runInDurableObject(
    unassignedShard(),
    async (_instance: Shard, state) => {
      const sql = state.storage.sql;
      for (const statement of [
        `CREATE TABLE items (key TEXT PRIMARY KEY, slot INTEGER NOT NULL,
           seq INTEGER NOT NULL, high INTEGER NOT NULL, value TEXT,
           deleted INTEGER NOT NULL DEFAULT 0)`,
        "CREATE TABLE floors (slot INTEGER PRIMARY KEY, seq INTEGER NOT NULL)",
      ]) {
        sql.exec(statement);
      }
      const consumerEnv = {
        DB: d1Over(sql),
        STRATADB_URL: ORIGIN,
        STRATADB_TOKEN: env.API_TOKEN,
      };
      const deliver = async (message: object): Promise<"ack" | "retry"> => {
        let answer: "ack" | "retry" = "retry";
        await consumer.queue(
          {
            messages: [
              {
                body: message,
                ack: () => {
                  answer = "ack";
                },
                retry: () => {
                  answer = "retry";
                },
              },
            ],
          } as unknown as MessageBatch<never>,
          consumerEnv as never,
          {} as ExecutionContext,
        );
        return answer;
      };
      const rows = (key: string): Row[] =>
        sql
          .exec<Row>(
            "SELECT key, seq, value, deleted FROM items WHERE key = ?",
            key,
          )
          .toArray();
      await body(deliver, rows);
    },
  );
}

const kvPath = (key: string): string => `/kv/${encodeURIComponent(key)}`;

async function put(key: string, value: string): Promise<number> {
  const response = await call(kvPath(key), { method: "PUT", body: value });
  expect(response.status).toBeLessThan(300);
  return (await response.json<{ version: number }>()).version;
}

function change(key: string, seq: number, fields: object): object {
  return {
    v: 1,
    type: "change",
    shard: "shard-0",
    lsn: seq,
    at: 0,
    key,
    slot: slotOf(key),
    seq,
    expiresAt: null,
    writtenAt: 0,
    by: null,
    ...fields,
  };
}

describe("the example queue consumer", () => {
  it("applies a delete made during a gap, at the sequence it read the key absent at", async () => {
    const key = unique("consumer-gap");
    const version = await put(key, "v1");
    await withConsumer(async (deliver, rows) => {
      expect(
        await deliver(change(key, version, { op: "put", value: "v1" })),
      ).toBe("ack");
      expect(rows(key)).toEqual([
        { key, seq: version, value: "v1", deleted: 0 },
      ]);
      // Deleted on stratadb, and the change lost: a gap names its slot.
      const removed = await call(kvPath(key), { method: "DELETE" });
      expect(removed.status).toBeLessThan(300);
      await removed.body?.cancel();
      const gap = {
        v: 1,
        type: "gap",
        shard: "shard-0",
        lsn: 9,
        at: 0,
        fromLsn: 1,
        toLsn: 8,
        slots: [slotOf(key)],
      };
      expect(await deliver(gap)).toBe("ack");
      const [row] = rows(key);
      expect(row).toMatchObject({ value: null, deleted: 1 });
      expect(row?.seq).toBeGreaterThan(version);
      // The put, delivered again late, is older: nothing changes.
      expect(
        await deliver(change(key, version, { op: "put", value: "v1" })),
      ).toBe("ack");
      expect(rows(key)[0]).toMatchObject({ value: null, deleted: 1 });
    });
  });

  it("stores a large value deleted since its change as deleted", async () => {
    const key = unique("consumer-large");
    await withConsumer(async (deliver, rows) => {
      // The value is not in the message, and the key is gone already.
      expect(
        await deliver(change(key, 3, { op: "put", large: true, size: 1 })),
      ).toBe("ack");
      expect(rows(key)).toEqual([{ key, seq: 3, value: null, deleted: 1 }]);
    });
  });

  it("stores a large value as it reads now", async () => {
    const key = unique("consumer-read");
    const version = await put(key, "now");
    await withConsumer(async (deliver, rows) => {
      expect(
        await deliver(
          change(key, version, { op: "put", large: true, size: 3 }),
        ),
      ).toBe("ack");
      expect(rows(key)).toEqual([
        { key, seq: version, value: "now", deleted: 0 },
      ]);
    });
  });
});
