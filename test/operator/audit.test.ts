import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  findUnpairedTransfers,
  MAX_AUDIT_LEGS,
} from "../../src/operator/audit";
import { auditCopies } from "../../src/operator/cluster-restore";
import { CLIENT_KEY_RETENTION_MS } from "../../src/kv/kv";
import type { EntryLeg, EntryLegPage } from "../../src/ledger/ledger";
import type { Shard } from "../../src/shard/shard";
import { ALL_SLOTS, envWith, unique } from "../support/helpers";
import { runtimeNow } from "../support/clock";

/**
 * An environment whose shards answer `listEntryLegs` from `pages`, one page
 * per call, in order. Only `SHARD.getByName(...).listEntryLegs` is used by
 * `findUnpairedTransfers`.
 */
function shardsWith(pages: Record<string, EntryLegPage[]>): Cloudflare.Env {
  const served: Record<string, number> = {};
  const SHARD = {
    getByName: (name: string) => ({
      listEntryLegs: () => {
        const index = served[name] ?? 0;
        served[name] = index + 1;
        return Promise.resolve(pages[name]?.[index]);
      },
    }),
  };
  // A stand-in for the namespace: only the one method the audit calls.
  return envWith({ SHARD });
}

/** `count` legs, both halves of `count / 2` paired transfers. */
function pairedLegs(prefix: string, count: number): EntryLeg[] {
  return Array.from({ length: count }, (_, index) => {
    const pair = Math.floor(index / 2);
    const debit = index % 2 === 0;
    return {
      transferId: `${prefix}-${pair}`,
      accountId: debit ? "payer" : "payee",
      counterparty: debit ? "payee" : "payer",
      amount: debit ? -1 : 1,
    };
  });
}

describe("findUnpairedTransfers", () => {
  it("is not truncated when the last shard ends exactly at the limit", async () => {
    const half = MAX_AUDIT_LEGS / 2;
    const result = await findUnpairedTransfers(
      shardsWith({
        a: [{ legs: pairedLegs("a", half), next: null }],
        b: [{ legs: pairedLegs("b", half), next: null }],
      }),
      ["a", "b"],
    );
    expect(result).toEqual({ unpaired: [], truncated: false });
  });

  it("is truncated when shards remain past the limit", async () => {
    const half = MAX_AUDIT_LEGS / 2;
    const result = await findUnpairedTransfers(
      shardsWith({
        a: [{ legs: pairedLegs("a", half), next: null }],
        b: [{ legs: pairedLegs("b", half), next: null }],
        c: [{ legs: pairedLegs("c", 2), next: null }],
      }),
      ["a", "b", "c"],
    );
    expect(result).toEqual({ unpaired: [], truncated: true });
  });

  it("is truncated when the last shard has more past the limit", async () => {
    const result = await findUnpairedTransfers(
      shardsWith({
        a: [
          {
            legs: pairedLegs("a", MAX_AUDIT_LEGS),
            next: { accountId: "payer", version: 1 },
          },
          { legs: pairedLegs("a2", 2), next: null },
        ],
      }),
      ["a"],
    );
    expect(result).toEqual({ unpaired: [], truncated: true });
  });
});

describe("auditCopies", () => {
  /** A shard that owns every slot and holds the given commit records. */
  async function copyWith(
    records: {
      slot: number;
      txnId: string;
      expiresAt: number;
      peers: number[] | null;
    }[],
  ): Promise<string> {
    const name = unique("audit-copy");
    const stub = env.SHARD.getByName(name);
    await stub.assignSlots(ALL_SLOTS, 1);
    await runInDurableObject(stub, (_instance: Shard, state) => {
      for (const record of records) {
        state.storage.sql.exec(
          `INSERT INTO kv_commits
             (slot, idempotency_key, fingerprint, seq, expires_at, existed, peers)
           VALUES (?, ?, 'f', 1, ?, NULL, ?)`,
          record.slot,
          record.txnId,
          record.expiresAt,
          record.peers === null ? null : JSON.stringify(record.peers),
        );
      }
    });
    return name;
  }

  it("does not ask an expired transaction record for peers a write collected", async () => {
    const now = runtimeNow();
    const copy = await copyWith([
      // Its peer's record in slot 6 expired too and was collected.
      { slot: 5, txnId: "old", expiresAt: now - 1_000, peers: [6] },
      // The latest write, a day ago at most.
      {
        slot: 9,
        txnId: unique("w"),
        expiresAt: now + CLIENT_KEY_RETENTION_MS,
        peers: null,
      },
    ]);
    const audit = await auditCopies(env, [copy]);
    expect(audit.unpairedKvTxns).toEqual([]);
    expect(audit.consistent).toBe(true);
  });

  it("still finds a recent transaction that lost a part", async () => {
    const now = runtimeNow();
    const copy = await copyWith([
      {
        slot: 5,
        txnId: "cut",
        expiresAt: now + CLIENT_KEY_RETENTION_MS,
        peers: [7],
      },
    ]);
    const audit = await auditCopies(env, [copy]);
    expect(audit.unpairedKvTxns).toEqual(["cut"]);
    expect(audit.consistent).toBe(false);
  });
});
