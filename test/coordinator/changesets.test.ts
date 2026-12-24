/**
 * Change sets in the coordinator (src/coordinator/changesets.ts): of
 * concurrent decisions exactly one takes effect, an approved commit left
 * unfinished is finished by the alarm, and running it again never applies
 * it twice. The routes are in test/routes/changesets.test.ts;
 * specs/changeset.spock models the protocol.
 */
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import { clearConfigCache, DEFAULT_CONFIG } from "../../src/core/config";
import {
  coordinatorFor,
  coordinatorOfChangeset,
  type Coordinator,
} from "../../src/coordinator/coordinator";
import {
  CHANGESET_RESEND_LIMIT_MS,
  ChangesetEngine,
  changesetCommitKey,
} from "../../src/coordinator/changesets";
import { slotOf } from "../../src/slots/partition";
import { liveGrant } from "../support/client-records";
import { shardStub } from "../support/cluster";
import { call, callJson, initialOwner, unique } from "../support/helpers";
import { runtimeNow } from "../support/clock";
import type { Result } from "../../src/core/errors";
import type { KvTxnOutcome } from "../../src/coordinator/kv-commits";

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

/** One statement in the storage of the change set's coordinator. */
async function sql(
  id: string,
  statement: string,
  params: readonly (string | number | null)[],
): Promise<void> {
  await runInDurableObject(
    coordinatorOfChangeset(env, id),
    (_instance: Coordinator, state) => {
      state.storage.sql.exec(statement, ...params);
    },
  );
}

/** Approves a change set; its commit does not run yet. */
async function approveOnly(id: string): Promise<void> {
  await runInDurableObject(
    coordinatorOfChangeset(env, id),
    (instance: Coordinator) => {
      expect(instance["changesets"].decide(id, "approve", null)).toBe(true);
    },
  );
}

/** One run of the approved change set's apply, as the alarm makes it. */
async function runApply(id: string): Promise<void> {
  await runInDurableObject(
    coordinatorOfChangeset(env, id),
    (instance: Coordinator) => instance["changesets"].apply(id, "alarm"),
  );
}

/** The one-key change set's commit made, its answer never seen. */
async function commitUnseen(id: string, key: string): Promise<void> {
  await runInDurableObject(
    coordinatorOfChangeset(env, id),
    async (instance: Coordinator) => {
      const engine = instance["changesets"];
      const row = engine["row"](id);
      if (row === null) {
        throw new Error("no such change set");
      }
      await engine["commit"](
        row,
        changesetCommitKey(id),
        [{ key, version: null }],
        [{ key, value: "v", expiresAt: null }],
        "lost",
      );
    },
  );
  expect(await valueOf(key)).toBe("v");
}

function statusOf(id: string) {
  return coordinatorOfChangeset(env, id).changesetStatus(id, "default");
}

describe("listing change sets", () => {
  it("answers the oldest 100 of a coordinator, and of the operator's listing", async () => {
    const { id } = await stage([{ key: `{${unique("many")}}:k`, value: "v" }]);
    const stub = coordinatorOfChangeset(env, id);
    // 150 more waiting on the same coordinator, copies of the first.
    await runInDurableObject(stub, (_instance: Coordinator, state) => {
      const sql = state.storage.sql;
      const columns = sql
        .exec<{ name: string }>(
          "SELECT name FROM pragma_table_info('changesets')",
        )
        .toArray()
        .map((row) => row.name);
      const others = columns.filter(
        (name) => name !== "id" && name !== "idempotency_key",
      );
      for (let index = 0; index < 150; index++) {
        sql.exec(
          `INSERT INTO changesets (id, idempotency_key, ${others.join(", ")})
           SELECT ?, ?, ${others.join(", ")} FROM changesets WHERE id = ?`,
          `${id}x${index}`,
          `copy-${index}`,
          id,
        );
      }
    });
    const listed = await stub.listChangesets();
    expect(listed).toHaveLength(100);
    const answer = await call("/admin/changesets");
    expect(answer.status).toBe(200);
    const { changesets } = await answer.json<{ changesets: unknown[] }>();
    expect(changesets.length).toBeLessThanOrEqual(100);
  });
});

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

  it("stays approved, to be tried again, when another transaction held a key", async () => {
    const tag = unique("contended");
    const [a, b] = [`{${tag}-a}:k`, `{${tag}-b}:k`];
    const { id } = await stage([
      { key: a, value: "v" },
      { key: b, value: "v" },
    ]);
    const stub = coordinatorOfChangeset(env, id);
    await runInDurableObject(stub, async (instance: Coordinator, state) => {
      const engine = new ChangesetEngine(
        state.storage,
        env,
        () => instance["poolIndex"](),
        // As kv-commits answers a part refused for a lock (kv/txn.ts).
        () =>
          Promise.resolve({
            ok: false,
            error: {
              code: "transaction_conflict",
              reason:
                "contended: key k is held by a transaction being committed; retry shortly",
            },
          }),
        () => Promise.resolve(null),
      );
      expect(engine.decide(id, "approve", null)).toBe(true);
      await engine.apply(id, "test");
    });
    // Review: it ended conflicted, for good, though no key had changed.
    expect((await stub.changesetStatus(id, "default"))?.state).toBe("approved");
    // The alarm's run, the lock gone: applied.
    await runInDurableObject(stub, (instance: Coordinator) =>
      instance["changesets"].apply(id, "alarm"),
    );
    expect((await stub.changesetStatus(id, "default"))?.state).toBe("applied");
    expect(await valueOf(a)).toBe("v");
    expect(await valueOf(b)).toBe("v");
  });

  it("is not due for the alarm while its commit is running", async () => {
    const tag = unique("lease");
    const { id } = await stage([
      { key: `{${tag}-a}:k`, value: "v" },
      { key: `{${tag}-b}:k`, value: "v" },
    ]);
    const stub = coordinatorOfChangeset(env, id);
    await runInDurableObject(stub, async (instance: Coordinator, state) => {
      let entered: () => void = () => undefined;
      const running = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let answer: (result: Result<KvTxnOutcome>) => void = () => undefined;
      const engine = new ChangesetEngine(
        state.storage,
        env,
        () => instance["poolIndex"](),
        () => {
          entered();
          return new Promise<Result<KvTxnOutcome>>((resolve) => {
            answer = resolve;
          });
        },
        () => Promise.resolve(null),
      );
      expect(engine.decide(id, "approve", null)).toBe(true);
      const first = engine.apply(id, "test");
      await running;
      // The commit outlives the delay the approval set for the alarm.
      const sql = state.storage.sql;
      sql.exec(
        "UPDATE changesets SET due_at = ? WHERE id = ?",
        runtimeNow() - 1,
        id,
      );
      // The alarm's run finds it being applied: it must not stay due in
      // the past, or the alarm fires again at once, in a loop.
      await engine.apply(id, "alarm");
      const due = sql
        .exec<{ due_at: number }>(
          "SELECT due_at FROM changesets WHERE id = ?",
          id,
        )
        .one().due_at;
      expect(due).toBeGreaterThan(runtimeNow());
      answer({ ok: false, error: { code: "unavailable", reason: "test" } });
      await first;
    });
    expect((await stub.changesetStatus(id, "default"))?.state).toBe("approved");
  });

  it("ends applied, with the failure, when a commit across slots was decided but its parts' records are gone", async () => {
    const tag = unique("np");
    const [a, b] = [`{${tag}-a}:k`, `{${tag}-b}:k`];
    const { id } = await stage([
      { key: a, value: "v" },
      { key: b, value: "v" },
    ]);
    const stub = coordinatorOfChangeset(env, id);
    let commits = 0;
    await runInDurableObject(stub, async (instance: Coordinator, state) => {
      // kv-commits' answer for a transaction it decided committed whose
      // parts' prepared rows and records are gone: every resend gets it.
      const engine = new ChangesetEngine(
        state.storage,
        env,
        () => instance["poolIndex"](),
        () => {
          commits += 1;
          return Promise.resolve({
            ok: false,
            error: {
              code: "transaction_not_prepared",
              reason: "committed; the part in slot 1 had no prepared part",
            },
          });
        },
        () => Promise.resolve(null),
      );
      expect(engine.decide(id, "approve", null)).toBe(true);
      await engine.apply(id, "test");
      // Review: it stayed approved, tried again by the alarm without end.
      await engine.apply(id, "again");
    });
    expect(commits).toBe(1);
    const seen = await stub.changesetStatus(id, "default");
    expect(seen).toMatchObject({
      state: "applied",
      versions: { [a]: null, [b]: null },
      failure: { code: "transaction_not_prepared" },
    });
  });

  it("ends applied, with the failure, when only some parts' records are gone", async () => {
    const tag = unique("np-some");
    const [a, b] = [`{${tag}-a}:k`, `{${tag}-b}:k`];
    const { id } = await stage([
      { key: a, value: "v" },
      { key: b, value: "v" },
    ]);
    const stub = coordinatorOfChangeset(env, id);
    await runInDurableObject(stub, async (instance: Coordinator, state) => {
      // kv-commits' answer for a transaction decided committed whose part
      // in a's slot had no prepared row and no record left: b's sequence
      // only, and why a's is missing.
      const engine = new ChangesetEngine(
        state.storage,
        env,
        () => instance["poolIndex"](),
        () =>
          Promise.resolve({
            ok: true,
            value: {
              sequences: { [slotOf(b)]: 7 },
              replayed: false,
              incomplete: {
                code: "transaction_not_prepared",
                reason: "committed; the part in slot 1 had no prepared part",
              },
            },
          }),
        () => Promise.resolve(null),
      );
      expect(engine.decide(id, "approve", null)).toBe(true);
      await engine.apply(id, "test");
    });
    const seen = await stub.changesetStatus(id, "default");
    // Review: it ended applied with a null version and no failure, which
    // read as written.
    expect(seen).toMatchObject({
      state: "applied",
      versions: { [a]: null, [b]: 7 },
      failure: { code: "transaction_not_prepared" },
    });
  });

  it("ends conflicted as suspended, when its commit was settled on its shard before a resume", async () => {
    const key = `{${unique("settled")}}:k`;
    const { id } = await stage([{ key, value: "v" }]);
    const stub = coordinatorOfChangeset(env, id);
    const fingerprint = await runInDurableObject(
      stub,
      (_instance, state) =>
        state.storage.sql
          .exec<{
            fingerprint: string;
          }>("SELECT fingerprint FROM changesets WHERE id = ?", id)
          .one().fingerprint,
    );
    // A release while the client was suspended left its stand-in on the
    // shard, and the change set stayed approved (the coordinator went away
    // before ending it); the client was resumed before the alarm.
    expect(
      await shardStub(initialOwner(key)).settleCommitKey(
        key,
        changesetCommitKey(id),
        fingerprint,
      ),
    ).toEqual({ ok: true, value: false });
    await runInDurableObject(stub, async (instance: Coordinator, state) => {
      const engine = new ChangesetEngine(
        state.storage,
        env,
        () => instance["poolIndex"](),
        () => Promise.reject(new Error("one slot: no coordinator commit")),
        () => Promise.resolve(null),
      );
      expect(engine.decide(id, "approve", null)).toBe(true);
      await engine.apply(id, "test");
    });
    // Review: it read `idempotency_conflict`, which tells the agent
    // nothing true; the release meant client_suspended.
    expect(await stub.changesetStatus(id, "default")).toMatchObject({
      state: "conflicted",
      failure: { code: "client_suspended" },
    });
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
    // never replays it, so its branch may go.
    expect(await stub.reserveBranchDiscard(key, "mine")).toBe(true);
    expect(await stub.reserveBranchDiscard(key, "other")).toBe(false);
  });

  it("is refused over a change set staged beside another client's", async () => {
    const key = unique("rsv-both");
    const stub = coordinatorFor(env, key);
    for (const client of ["other", "mine"]) {
      // semguard: -typescript/no-await-in-loop -- the second finds the key taken
      const staged = await stub.proposeChangeset(proposal(client, key));
      expect(staged.ok).toBe(true);
    }
    expect(await stub.reserveBranchDiscard(key, "mine")).toBe(false);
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

describe("a change set an OAuth grant proposed", () => {
  /** OAuth turned on or off, as an operator does. */
  async function oauth(on: boolean): Promise<void> {
    const response = await callJson("PUT", "/admin/config", {
      ...DEFAULT_CONFIG,
      oauthEnabled: on,
    });
    expect(response.status).toBe(200);
    await response.body?.cancel();
    clearConfigCache();
  }

  afterEach(async () => {
    await oauth(false);
  });

  /** The change set as one staged through `grantId` records it. */
  async function throughGrant(id: string, grantId: string): Promise<void> {
    await sql(id, "UPDATE changesets SET credential = ? WHERE id = ?", [
      JSON.stringify({ grantId }),
      id,
    ]);
  }

  it("cannot be approved while OAuth is off, stays pending, and can once it is on", async () => {
    const key = `{${unique("oauth-off")}}:k`;
    const { id } = await stage([{ key, value: "v" }]);
    const stub = coordinatorOfChangeset(env, id);
    await throughGrant(id, await liveGrant("default"));
    await oauth(false);
    const refused = await callJson(
      "POST",
      `/admin/changesets/${id}/approve`,
      {},
    );
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({
      error: "forbidden",
      reason: expect.stringContaining("turn OAuth on first"),
    });
    expect((await stub.changesetStatus(id, "default"))?.state).toBe("pending");
    expect(await valueOf(key)).toBeNull();
    await oauth(true);
    const approved = await callJson(
      "POST",
      `/admin/changesets/${id}/approve`,
      {},
    );
    expect(await approved.json()).toMatchObject({
      decided: true,
      changeset: { state: "applied" },
    });
    expect(await valueOf(key)).toBe("v");
  });

  it("can be rejected while OAuth is off", async () => {
    const { id } = await stage([{ key: `{${unique("rej")}}:k`, value: "v" }]);
    await throughGrant(id, await liveGrant("default"));
    await oauth(false);
    const rejected = await callJson(
      "POST",
      `/admin/changesets/${id}/reject`,
      {},
    );
    expect(await rejected.json()).toMatchObject({
      decided: true,
      changeset: { state: "rejected" },
    });
  });

  it("ends conflicted, OAuth off or not, once its grant is revoked", async () => {
    const key = `{${unique("oauth-gone")}}:k`;
    const { id } = await stage([{ key, value: "v" }]);
    await throughGrant(id, unique("never-made"));
    await oauth(false);
    const decided = await callJson(
      "POST",
      `/admin/changesets/${id}/approve`,
      {},
    );
    expect(await decided.json()).toMatchObject({
      decided: true,
      changeset: {
        state: "conflicted",
        failure: { reason: expect.stringContaining("grant_revoked") },
      },
    });
    expect(await valueOf(key)).toBeNull();
  });

  it("is settled at once when OAuth went off after its approval", async () => {
    // Approved while OAuth was on; the commit never sent, then sent and
    // its answer lost.
    for (const sent of [false, true]) {
      const key = `{${unique("oauth-settle")}}:k`;
      const { id } = await stage([{ key, value: "v" }]);
      await throughGrant(id, await liveGrant("default"));
      await approveOnly(id);
      if (sent) {
        await commitUnseen(id, key);
      }
      await oauth(false);
      await runApply(id);
      const ended = await statusOf(id);
      if (sent) {
        expect(ended?.state).toBe("applied");
        expect(ended?.failure).toBeUndefined();
        expect(ended?.versions?.[key]).toBeGreaterThan(0);
        expect(await valueOf(key)).toBe("v");
      } else {
        expect(ended?.state).toBe("conflicted");
        expect(ended?.failure).toMatchObject({
          code: "forbidden",
          reason: expect.stringContaining("OAuth is off"),
        });
        expect(await valueOf(key)).toBeNull();
      }
      await oauth(true);
    }
  });
});

describe("a change set whose commit's record may be gone", () => {
  it("ends applied and unconfirmed, never conflicted, and is not sent again", async () => {
    // Its credential standing, unreadable, lapsed: the same end.
    for (const credential of [null, { grantId: unique("never-made") }]) {
      const key = `{${unique("late")}}:k`;
      const { id } = await stage([{ key, value: "v" }]);
      await approveOnly(id);
      await commitUnseen(id, key);
      // A day later: the shard has forgotten the commit.
      await runInDurableObject(
        shardStub(initialOwner(key)),
        (_instance, state) => {
          state.storage.sql.exec(
            "DELETE FROM kv_commits WHERE slot = ? AND idempotency_key = ?",
            slotOf(key),
            changesetCommitKey(id),
          );
        },
      );
      await sql(
        id,
        "UPDATE changesets SET decided_at = ?, credential = ? WHERE id = ?",
        [
          runtimeNow() - CHANGESET_RESEND_LIMIT_MS,
          credential === null ? null : JSON.stringify(credential),
          id,
        ],
      );
      await runApply(id);
      const ended = await statusOf(id);
      expect(ended?.state).toBe("applied");
      expect(ended?.failure?.code).toBe("transaction_not_prepared");
      expect(ended?.versions).toEqual({ [key]: null });
      expect(ended?.changed).toBeUndefined();
    }
  });

  it("is still sent, and a real conflict is one, before that", async () => {
    const key = `{${unique("in-time")}}:k`;
    const { id } = await stage([{ key, value: "v" }]);
    await approveOnly(id);
    await sql(id, "UPDATE changesets SET decided_at = ? WHERE id = ?", [
      runtimeNow() - CHANGESET_RESEND_LIMIT_MS + 60_000,
      id,
    ]);
    const other = await call(`/kv/${encodeURIComponent(key)}`, {
      method: "PUT",
      body: "other",
    });
    expect(other.ok).toBe(true);
    await other.body?.cancel();
    await runApply(id);
    expect((await statusOf(id))?.state).toBe("conflicted");
    expect(await valueOf(key)).toBe("other");
  });
});
