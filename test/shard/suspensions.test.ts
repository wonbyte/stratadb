/**
 * A shard's copy of the clients' suspensions (src/shard/suspensions.ts,
 * THREAT-MODEL.md I63): newer versions replace older ones only; a
 * suspended client's fresh writes and prepares are refused in the write's
 * own transaction, its replays answered; a part it prepared before the
 * suspension is counted in doubt, and its commit, a decision taken, is
 * never refused; "default" and writes without a client pass.
 */
import { describe, expect, it } from "vitest";
import type { Result } from "../../src/core/errors";
import type { ClientSuspensionRow } from "../../src/shard/suspensions";
import { slotOf } from "../../src/slots/partition";
import { freshShard, unique } from "../support/helpers";
import { runtimeNow } from "../support/clock";

function valueOf<T>(result: Result<T>): T {
  if (!result.ok) {
    throw new Error(`${result.error.code}: ${result.error.reason}`);
  }
  return result.value;
}

function codeOf<T>(result: Result<T>): string | null {
  return result.ok ? null : result.error.code;
}

function row(
  client: string,
  version: number,
  scope: ClientSuspensionRow["scope"],
  until: number | null = null,
): ClientSuspensionRow {
  return {
    client,
    version,
    since: scope === null ? null : 1,
    until,
    scope,
  };
}

describe("a shard's suspensions", () => {
  it("refuses a suspended client's writes, answers its replays, and lets others write", async () => {
    const shard = await freshShard();
    const client = unique("sus");
    const key = unique("sus/k");
    valueOf(
      await shard.putValue(key, "v1", { kind: "any" }, "idem-1", {
        by: client,
      }),
    );
    expect(
      valueOf(await shard.applyClientSuspensions([row(client, 1, "writes")])),
    ).toEqual({ applied: 1, inDoubt: 0, held: 0 });
    expect(
      codeOf(
        await shard.putValue(key, "v2", { kind: "any" }, "idem-2", {
          by: client,
        }),
      ),
    ).toBe("client_suspended");
    // A replay changes nothing and is answered.
    expect(
      valueOf(
        await shard.putValue(key, "v1", { kind: "any" }, "idem-1", {
          by: client,
        }),
      ).replayed,
    ).toBe(true);
    // Another client, "default", and a write with no client (an older
    // Worker) write on.
    valueOf(
      await shard.putValue(key, "x", { kind: "any" }, "idem-3", {
        by: "default",
      }),
    );
    valueOf(await shard.putValue(key, "y", { kind: "any" }, "idem-4"));
    // A dry run is not refused: a rehearsal writes nothing (I27).
    valueOf(
      await shard.dryRunPut(key, "z", { kind: "any" }, "idem-5", {
        by: client,
      }),
    );
    // Leases and queues too, cleanup aside.
    expect(
      codeOf(
        await shard.acquireLease(
          { name: `${key}-lease`, holder: "h", ttlMs: 1_000 },
          "idem-6",
          client,
        ),
      ),
    ).toBe("client_suspended");
    expect(
      codeOf(
        await shard.enqueueItem(
          { queue: "q", value: "v", delayMs: 0, maxAttempts: 3 },
          "idem-7",
          client,
        ),
      ),
    ).toBe("client_suspended");
  });

  it("keeps the newest version only, and lifts by a newer one or by its end", async () => {
    const shard = await freshShard();
    const client = unique("sus");
    const put = (idem: string) =>
      shard.putValue(unique("sus/v"), "v", { kind: "any" }, idem, {
        by: client,
      });
    valueOf(await shard.applyClientSuspensions([row(client, 2, null)]));
    // An older suspension, handed late, does not come back.
    expect(
      valueOf(await shard.applyClientSuspensions([row(client, 1, "all")])),
    ).toEqual({ applied: 0, inDoubt: 0, held: 0 });
    valueOf(await put(unique("i")));
    valueOf(await shard.applyClientSuspensions([row(client, 3, "all")]));
    expect(codeOf(await put(unique("i")))).toBe("client_suspended");
    // Idempotent.
    expect(
      valueOf(await shard.applyClientSuspensions([row(client, 3, "all")])),
    ).toEqual({ applied: 0, inDoubt: 0, held: 0 });
    // One whose end has passed stops nothing (the clock decides only
    // whether it stands).
    valueOf(
      await shard.applyClientSuspensions([
        row(client, 4, "all", runtimeNow() - 1),
      ]),
    );
    valueOf(await put(unique("i")));
    // Malformed hand-overs are refused whole.
    expect(
      codeOf(
        await shard.applyClientSuspensions([
          { client, version: -1, since: null, until: null, scope: null },
        ]),
      ),
    ).toBe("invalid_request");
  });

  it("counts a part prepared before the suspension in doubt, commits it as decided, and refuses a new prepare", async () => {
    const shard = await freshShard();
    const client = unique("sus");
    const key = unique("sus/p");
    const attempt = runtimeNow();
    const part = (txnId: string) => ({
      txnId,
      attempt,
      slot: slotOf(key),
      reads: [],
      writes: [{ key, value: txnId }],
      fingerprint: "f",
      peers: [slotOf(key)],
      by: client,
    });
    valueOf(await shard.prepareKvPart(part("t-before"), "r"));
    expect(
      valueOf(
        await shard.applyClientSuspensions([row(client, 1, "all")], client),
      ),
    ).toEqual({ applied: 1, inDoubt: 1, held: 0 });
    // Its coordinator decided commit: the decision is applied.
    valueOf(
      await shard.commitKvPart(
        { txnId: "t-before", attempt, slot: slotOf(key) },
        "r",
      ),
    );
    // Asked again, a committed part answers "applied": the coordinator
    // must learn it was, not take a refusal for a no.
    expect(valueOf(await shard.prepareKvPart(part("t-before"), "r"))).toBe(
      "applied",
    );
    // A new one is refused: its coordinator aborts the transaction.
    expect(codeOf(await shard.prepareKvPart(part("t-after"), "r"))).toBe(
      "client_suspended",
    );
    expect(
      valueOf(
        await shard.applyClientSuspensions([row(client, 1, "all")], client),
      ),
    ).toEqual({ applied: 0, inDoubt: 0, held: 0 });
  });

  it("says which of the Directory's rows it holds, and never skips a gap", async () => {
    const shard = await freshShard();
    const client = unique("sus");
    const apply = async (from: number, to: number) =>
      valueOf(
        await shard.applyClientSuspensions([row(client, to, "all")], null, {
          from,
          to,
        }),
      ).held;
    expect(await apply(0, 3)).toBe(3);
    // Rows after 5 to a shard that holds up to 3: rows 4 and 5 are
    // missing, so it still says 3, and is handed them again from there.
    expect(await apply(5, 8)).toBe(3);
    expect(await apply(3, 8)).toBe(8);
    // An older span changes nothing.
    expect(await apply(0, 2)).toBe(8);
    expect(
      codeOf(await shard.applyClientSuspensions([], null, { from: 4, to: 2 })),
    ).toBe("invalid_request");
  });
});
