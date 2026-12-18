/**
 * Change sets in the coordinator (src/coordinator/changesets.ts): of
 * concurrent decisions exactly one takes effect, an approved commit left
 * unfinished is finished by the alarm, and running it again never applies
 * it twice. The routes are in test/routes/changesets.test.ts;
 * specs/changeset.spock models the protocol.
 */
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  coordinatorFor,
  coordinatorOfChangeset,
  type Coordinator,
} from "../../src/coordinator/coordinator";
import { call, callJson, unique } from "../support/helpers";
import { runtimeNow } from "../support/clock";

async function stage(
  writes: object[],
): Promise<{ id: string; diff: { version: number | null }[] }> {
  const response = await callJson(
    "POST",
    "/changesets",
    { writes },
    { "idempotency-key": unique("cs") },
  );
  expect(response.status, await response.clone().text()).toBe(201);
  return response.json();
}

async function valueOf(key: string): Promise<string | null> {
  const response = await call(`/kv/${encodeURIComponent(key)}`);
  if (response.status === 404) {
    await response.body?.cancel();
    return null;
  }
  return response.text();
}

describe("change set decisions", () => {
  it("take effect exactly once when they race", async () => {
    for (let round = 0; round < 5; round++) {
      const key = `{${unique("race")}}:k`;
      const { id } = await stage([{ key, value: "v" }]);
      const stub = coordinatorOfChangeset(env, id);
      const results = await Promise.all([
        stub.decideChangeset(id, "approve", "race-a"),
        stub.decideChangeset(id, "reject", "race-r"),
        stub.decideChangeset(id, "approve", "race-b"),
      ]);
      const decided = results.filter(
        (result) => result.ok && result.value.decided,
      );
      expect(decided).toHaveLength(1);
      // A loser may see the winner's approval still being applied.
      const final = (await stub.changesetForReview(id))?.state;
      expect(final === "applied" || final === "rejected").toBe(true);
      for (const result of results) {
        const seen = result.ok ? result.value.changeset.state : "";
        expect(
          final === "applied" ? ["approved", "applied"] : ["rejected"],
        ).toContain(seen);
      }
      const state = final;
      expect(await valueOf(key)).toBe(state === "applied" ? "v" : null);
    }
  });

  it("finishes an approved commit by the alarm, and applies it once", async () => {
    const key = `{${unique("rec")}}:k`;
    const { cursor } = await (
      await call(`/kv-changes?prefix=${encodeURIComponent(key)}`)
    ).json<{ cursor: string }>();
    const { id } = await stage([{ key, value: "once" }]);
    const stub = coordinatorOfChangeset(env, id);
    // Approved, then the request went away before the commit ran.
    await runInDurableObject(stub, (instance: Coordinator) => {
      expect(instance["changesets"].decide(id, "approve", null)).toBe(true);
      instance["ctx"].storage.sql.exec(
        "UPDATE changesets SET due_at = ? WHERE id = ?",
        runtimeNow() - 1,
        id,
      );
    });
    expect(await valueOf(key)).toBeNull();
    // The alarm and a late repeat of the commit, at once.
    await Promise.all([
      runDurableObjectAlarm(stub),
      runInDurableObject(stub, (instance: Coordinator) =>
        instance["changesets"].apply(id, "again"),
      ),
    ]);
    const seen = await stub.changesetStatus(id, "default");
    expect(seen?.state).toBe("applied");
    expect(await valueOf(key)).toBe("once");
    const feed = await (
      await call(
        `/kv-changes?prefix=${encodeURIComponent(key)}&cursor=${cursor}`,
      )
    ).json<{ changes: { key: string }[] }>();
    expect(feed.changes).toHaveLength(1);
  });

  it("deletes a decided change set's record after it is kept", async () => {
    const { id } = await stage([{ key: `{${unique("gc")}}:k`, value: "1" }]);
    const stub = coordinatorOfChangeset(env, id);
    const rejected = await stub.decideChangeset(id, "reject", "gc");
    expect(rejected.ok && rejected.value.decided).toBe(true);
    await runInDurableObject(stub, (instance: Coordinator) => {
      instance["ctx"].storage.sql.exec(
        "UPDATE changesets SET due_at = ? WHERE id = ?",
        runtimeNow() - 1,
        id,
      );
    });
    await runDurableObjectAlarm(stub);
    expect(await stub.changesetForReview(id)).toBeNull();
  });
});

describe("a pool coordinator started without its name", () => {
  // An alarm set before the platform kept names with alarms (2026-03-15),
  // or a stub made from the id's string, starts an instance whose ctx.id
  // has no name; calls by name then reach that same instance, and it
  // must still know its index to name approvals and change sets.
  it("still knows its pool index", async () => {
    const named = env.COORDINATOR.getByName("pool#7");
    await runInDurableObject(named, (_instance, state) => {
      state.abort("a new instance");
    }).catch(() => undefined);
    const nameless = env.COORDINATOR.get(
      env.COORDINATOR.idFromString(named.id.toString()),
    );
    const index = await runInDurableObject(
      nameless,
      (instance: Coordinator, state) => {
        expect(state.id.name).toBeUndefined();
        return instance["poolIndex"]();
      },
    );
    expect(index).toBe(7);
  });
});

describe("a branch discard's reservation", () => {
  function proposal(client: string, idempotencyKey: string) {
    const key = `{${unique("rsv")}}:k`;
    return {
      client,
      idempotencyKey,
      fingerprint: "f",
      ttlMs: 60_000,
      writes: [{ key, value: "v", ttlMs: null, version: null }],
      diff: [],
    };
  }

  it("is refused over the client's own change set, not another client's", async () => {
    const key = unique("rsv-key");
    const stub = coordinatorFor(env, key);
    const staged = await stub.proposeChangeset(proposal("other", key));
    expect(staged.ok).toBe(true);
    // Another client's change set under the key: this client's proposal
    // could never stage or replay it, so its branch may go.
    expect(await stub.reserveBranchDiscard(key, "mine")).toBe(true);
    expect(await stub.reserveBranchDiscard(key, "other")).toBe(false);
  });

  it("holds the key: a proposal under it afterwards stages nothing", async () => {
    const key = unique("rsv-hold");
    const stub = coordinatorFor(env, key);
    expect(await stub.reserveBranchDiscard(key, "mine")).toBe(true);
    // Repeated, it answers the same.
    expect(await stub.reserveBranchDiscard(key, "mine")).toBe(true);
    const refused = await stub.proposeChangeset(proposal("mine", key));
    expect(refused.ok ? "staged" : refused.error.code).toBe(
      "idempotency_conflict",
    );
    // Another client is not held.
    const theirs = await stub.proposeChangeset(
      proposal("theirs", unique("rsv-other")),
    );
    expect(theirs.ok).toBe(true);
    const rows = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql
        .exec(
          "SELECT COUNT(*) AS n FROM changesets WHERE idempotency_key = ?",
          key,
        )
        .one(),
    );
    expect(rows.n).toBe(0);
  });

  it("lets the key go once its hold is over", async () => {
    const key = unique("rsv-expiry");
    const stub = coordinatorFor(env, key);
    expect(await stub.reserveBranchDiscard(key, "mine")).toBe(true);
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE changeset_discards SET expires_at = 0 WHERE idempotency_key = ?",
        key,
      );
    });
    const staged = await stub.proposeChangeset(proposal("mine", key));
    expect(staged.ok).toBe(true);
  });
});
