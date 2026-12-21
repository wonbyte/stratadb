/**
 * The Shard's dry runs (src/shard/data-rpcs.ts `dryRun*`, base.ts
 * `rehearse`): each runs the real write path and rolls it back, so it
 * answers what the write would and leaves nothing behind: no row in any
 * table (data, change log, idempotency records, holds, prepared parts),
 * no AUTOINCREMENT counter moved, no alarm armed (THREAT-MODEL.md, I27).
 */
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { ErrorCode, Result } from "../../src/core/errors";
import { slotOf } from "../../src/slots/partition";
import type { Shard } from "../../src/shard/shard";
import {
  autoKey,
  freshShard,
  unassignedShard,
  unique,
} from "../support/helpers";
import { runtimeNow } from "../support/clock";

const REQUEST_ID = "test-request";

function codeOf(result: Result<unknown>): ErrorCode | "ok" {
  return result.ok ? "ok" : result.error.code;
}

function valueOf<T>(result: Result<T>): T {
  if (!result.ok) {
    throw new Error(`expected success, got ${result.error.code}`);
  }
  return result.value;
}

/** Every table's rows, and the alarm: what a dry run must not change. */
async function everything(shard: DurableObjectStub<Shard>): Promise<unknown> {
  return runInDurableObject(shard, async (_instance: Shard, state) => {
    const sql = state.storage.sql;
    const tables = sql
      .exec<{
        name: string;
      }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf_%' ORDER BY name",
      )
      .toArray()
      .map((row) => row.name);
    const rows: Record<string, unknown[]> = {};
    for (const table of tables) {
      rows[table] = sql.exec(`SELECT * FROM "${table}"`).toArray();
    }
    return { rows, alarm: await state.storage.getAlarm() };
  });
}

/** A shard with a key "k" (version known) and funded accounts. */
async function seeded(): Promise<{
  shard: DurableObjectStub<Shard>;
  key: string;
  version: number;
}> {
  const shard = await freshShard();
  const key = unique("{dry}k");
  const put = valueOf(
    await shard.putValue(key, "v1", { kind: "any" }, autoKey(), { by: "app" }),
  );
  valueOf(await shard.createAccount("bank", "system", "app"));
  valueOf(await shard.createAccount("alice", "user", "app"));
  valueOf(
    await shard.transfer(
      {
        transferId: "fund",
        fromAccount: "bank",
        toAccount: "alice",
        amount: 100,
      },
      REQUEST_ID,
      "app",
    ),
  );
  return { shard, key, version: put.version };
}

describe("dry runs write nothing", () => {
  it("leave every table and the alarm as they were, whatever they answer", async () => {
    const { shard, key, version } = await seeded();
    const before = await everything(shard);
    const other = unique("{dry}new");

    // Puts: a create, an update, a refused condition, a replay.
    expect(
      valueOf(
        await shard.dryRunPut(other, "x", { kind: "any" }, autoKey(), {
          by: "agent",
        }),
      ),
    ).toMatchObject({ outcome: "created", replayed: false });
    expect(
      valueOf(await shard.dryRunPut(key, "v2", { kind: "any" }, autoKey())),
    ).toMatchObject({ outcome: "updated" });
    expect(
      codeOf(
        await shard.dryRunPut(
          key,
          "v2",
          { kind: "version", version: version + 99 },
          autoKey(),
        ),
      ),
    ).toBe("precondition_failed");

    // Deletes, a commit, an account, a transfer, a refused transfer.
    expect(
      codeOf(await shard.dryRunDelete(key, { kind: "any" }, autoKey())),
    ).toBe("ok");
    expect(
      codeOf(
        await shard.dryRunCommit({
          reads: [{ key, version }],
          writes: [
            { key, value: "c" },
            { key: other, value: "d" },
          ],
          idempotencyKey: autoKey(),
          fingerprint: "fp",
          by: "agent",
        }),
      ),
    ).toBe("ok");
    expect(
      valueOf(await shard.dryRunCreateAccount("carol", "user", "agent")),
    ).toMatchObject({ created: true });
    expect(
      codeOf(
        await shard.dryRunTransfer(
          {
            transferId: "t1",
            fromAccount: "alice",
            toAccount: "bank",
            amount: 60,
          },
          "agent",
        ),
      ),
    ).toBe("ok");
    expect(
      codeOf(
        await shard.dryRunTransfer(
          {
            transferId: "t2",
            fromAccount: "alice",
            toAccount: "bank",
            amount: 101,
          },
          "agent",
        ),
      ),
    ).toBe("insufficient_funds");

    // The two-phase commit's participants: a hold, a prepared part.
    expect(
      valueOf(
        await shard.dryRunPrepareTransfer({
          transferId: "x1",
          accountId: "alice",
          counterparty: "remote",
          amount: -50,
          attempt: 1,
          by: "agent",
        }),
      ),
    ).toBe("prepared");
    expect(
      valueOf(
        await shard.dryRunKvPart({
          txnId: autoKey(),
          // An attempt is numbered by when it began (transfers.ts nextAttempt).
          attempt: runtimeNow(),
          slot: slotOf(key),
          reads: [{ key, version }],
          writes: [{ key, value: "p" }],
          fingerprint: "fp",
          peers: [slotOf(key), slotOf(key) + 1],
          by: "agent",
        }),
      ),
    ).toBe("prepared");

    expect(await everything(shard)).toEqual(before);
    // And the write a dry run rehearsed is still free to happen for real.
    expect(
      valueOf(
        await shard.putValue(other, "x", { kind: "any" }, autoKey(), {
          by: "agent",
        }),
      ),
    ).toMatchObject({ outcome: "created" });
  });

  it("answers a replay of an earlier write as the write would, writing nothing", async () => {
    const shard = await freshShard();
    const key = unique("{dry}r");
    const idempotencyKey = autoKey();
    const first = valueOf(
      await shard.putValue(key, "v", { kind: "any" }, idempotencyKey),
    );
    const before = await everything(shard);
    const rehearsed = valueOf(
      await shard.dryRunPut(key, "v", { kind: "any" }, idempotencyKey),
    );
    expect(rehearsed).toMatchObject({
      replayed: true,
      version: first.version,
    });
    expect(
      codeOf(
        await shard.dryRunPut(key, "other", { kind: "any" }, idempotencyKey),
      ),
    ).toBe("idempotency_conflict");
    expect(await everything(shard)).toEqual(before);
  });

  it("are refused by a shard that does not own the slot, as the write is", async () => {
    const key = unique("{dry}o");
    // An unassigned shard owns no slot.
    const stranger = unassignedShard();
    expect(
      codeOf(await stranger.dryRunPut(key, "v", { kind: "any" }, autoKey())),
    ).toBe(
      codeOf(await stranger.putValue(key, "v", { kind: "any" }, autoKey())),
    );
  });
});
