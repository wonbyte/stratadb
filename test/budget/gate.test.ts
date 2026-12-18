/**
 * A client's gate and activity log in its Budget object
 * (src/budget/gate.ts): admission refused while suspended, tickets ended
 * once (or lapsed into an unknown outcome, never a made-up one), the log
 * paged newest first and filtered by token or grant, its retention by
 * count and by age (time is passed in), and `suspend` waiting for the
 * writes admitted before it. The request path is in
 * test/routes/kill-switch.test.ts.
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { budgetFor, budgetName, type Budget } from "../../src/budget/budget";
import {
  ACTIVITY_MAX_AGE_MS,
  ACTIVITY_MAX_ENTRIES,
  TICKET_LEASE_MS,
  type ActivityFacts,
  type SuspensionTerms,
} from "../../src/budget/gate";
import { unique } from "../support/helpers";
import { runtimeNow, clockPast } from "../support/clock";

const T = Date.UTC(2026, 2, 4, 10, 15);

function gate(): DurableObjectStub<Budget> {
  return budgetFor(env, budgetName(unique("gate")));
}

function facts(overrides: Partial<ActivityFacts> = {}): ActivityFacts {
  return {
    route: "/kv",
    method: "PUT",
    requestId: crypto.randomUUID(),
    clientRequestId: null,
    idempotencyKeyRef: null,
    auth: "client-token",
    tokenId: null,
    grantId: null,
    keys: 1,
    ...overrides,
  };
}

async function admitted(
  stub: DurableObjectStub<Budget>,
  over: Partial<ActivityFacts> = {},
  now = T,
): Promise<number> {
  const admission = await stub.gateAdmit({
    facts: facts(over),
    writeLimit: null,
    now,
  });
  if (!admission.admitted) {
    throw new Error("expected the write to be admitted");
  }
  return admission.ticket;
}

function terms(
  reason: string | null,
  more: Partial<SuspensionTerms> = {},
): SuspensionTerms {
  return { reason, until: null, scope: "all", ...more };
}

describe("the client's gate", () => {
  it("admits writes until suspended, refuses them after, and again after a resume", async () => {
    const stub = gate();
    await admitted(stub, {}, runtimeNow());
    expect(await stub.gateSuspension()).toBeNull();
    const suspended = await stub.gateSuspend(terms("rogue loop"), 0);
    expect(suspended).toMatchObject({ drained: false, inFlight: 1 });
    const refused = await stub.gateAdmit({
      facts: facts(),
      writeLimit: null,
      now: T,
    });
    expect(refused).toEqual({
      admitted: false,
      suspendedSince: suspended.since,
      suspendedUntil: null,
      suspendedScope: "all",
      resetAt: null,
    });
    // Suspending again keeps the first time; a reason replaces the old one.
    const again = await stub.gateSuspend(terms("still rogue"), 0);
    expect(again.since).toBe(suspended.since);
    expect(await stub.gateSuspension()).toEqual({
      since: suspended.since,
      reason: "still rogue",
      until: null,
      scope: "all",
    });
    expect(await stub.gateResume()).toBe(true);
    expect(await stub.gateResume()).toBe(false);
    expect(
      (await stub.gateAdmit({ facts: facts(), writeLimit: null })).admitted,
    ).toBe(true);
  });

  it("counts an admitted write against the write budget in the same step", async () => {
    const stub = gate();
    const first = await stub.gateAdmit({
      facts: facts(),
      writeLimit: 1,
      now: T,
    });
    expect(first).toMatchObject({
      admitted: true,
      windowStart: Date.UTC(2026, 2, 4, 10),
    });
    const second = await stub.gateAdmit({
      facts: facts(),
      writeLimit: 1,
      now: T,
    });
    expect(second).toEqual({
      admitted: false,
      suspendedSince: null,
      resetAt: Date.UTC(2026, 2, 4, 11),
    });
    const [usage] = await stub.usage(["write"], T);
    expect(usage?.used).toBe(1);
  });

  it("waits for the writes admitted before a suspension, and answers drained once they end", async () => {
    const stub = gate();
    const ticket = await admitted(stub, {}, runtimeNow());
    // Asked not to wait, it says the write is still in flight.
    expect(await stub.gateSuspend(terms(null), 0)).toMatchObject({
      drained: false,
      inFlight: 1,
    });
    let settled = false;
    const suspending = stub.gateSuspend(terms(null), 5_000).finally(() => {
      settled = true;
    });
    // Polled, not slept: once the suspension stands again and the object
    // has answered other calls meanwhile, it is still waiting, for as
    // long as the ticket is held (only the 5 s limit could end it).
    for (let round = 0; round < 3; round++) {
      // semguard: -typescript/no-await-in-loop -- calls one after another, so that the suspension's own call runs between them
      expect(await stub.gateSuspension()).not.toBeNull();
    }
    expect(settled).toBe(false);
    // While it waits, the write it waits for ends.
    expect(await stub.gateFinish(ticket, { status: 201, error: null })).toBe(
      true,
    );
    const outcome = await suspending;
    expect(outcome).toMatchObject({ drained: true, inFlight: 0 });
  });

  it("ends a suspension with an end by itself, and a later one starts afresh", async () => {
    const stub = gate();
    const until = runtimeNow() + 60_000;
    const suspended = await stub.gateSuspend(
      terms("cool off", { until, scope: "writes" }),
      0,
    );
    expect(suspended).toMatchObject({ until, scope: "writes", drained: true });
    const during = await stub.gateAdmit({
      facts: facts(),
      writeLimit: null,
      now: until - 1,
    });
    expect(during).toMatchObject({
      admitted: false,
      suspendedUntil: until,
      suspendedScope: "writes",
    });
    expect(await stub.gateSuspension(until - 1)).toMatchObject({ until });
    // At its end it stops nothing, with no operator and no alarm.
    expect(await stub.gateSuspension(until)).toBeNull();
    expect(
      (await stub.gateAdmit({ facts: facts(), writeLimit: null, now: until }))
        .admitted,
    ).toBe(true);
    // While it stands, a new suspension takes the end and scope given,
    // and keeps its time and reason.
    await stub.gateSuspend(terms(null, { scope: "all" }), 0);
    expect(await stub.gateSuspension()).toMatchObject({
      since: suspended.since,
      reason: "cool off",
      scope: "all",
      until: null,
    });
  });

  it("starts afresh once a suspension has ended by itself, and resumes as false", async () => {
    const stub = gate();
    const ended = await stub.gateSuspend(
      terms("first", { until: runtimeNow() + 1 }),
      0,
    );
    await clockPast(runtimeNow() + 1);
    expect(await stub.gateSuspension()).toBeNull();
    // A new suspension replaces the ended one whole: a new time, and no
    // reason carried over.
    const later = await stub.gateSuspend(terms(null), 0);
    expect(later.since).toBeGreaterThan(ended.since);
    expect(await stub.gateSuspension()).toMatchObject({
      reason: null,
      until: null,
    });
    await stub.gateResume();
    const until = runtimeNow() + 1;
    await stub.gateSuspend(terms(null, { until }), 0);
    await clockPast(until);
    expect(await stub.gateResume()).toBe(false);
  });
});

describe("the activity log", () => {
  it("filters by route name, outcome and admission time, paging the same way", async () => {
    const stub = gate();
    const shapes: [string, number | null, number][] = [
      ["/kv", 201, T],
      ["/kv", 409, T + 1],
      ["/ledger/transfers", 201, T + 2],
      ["/kv", null, T + 3],
      ["/kv", 503, T + 4],
    ];
    for (const [route, status, at] of shapes) {
      // semguard: -typescript/no-await-in-loop -- in order, so the sequence is known
      const ticket = await admitted(stub, { route }, at);
      if (status !== null) {
        // semguard: -typescript/no-await-in-loop -- as above
        await stub.gateFinish(ticket, { status, error: null }, at);
      }
    }
    const base = {
      cursor: null,
      limit: 10,
      tokenId: null,
      grantId: null,
      // The unfinished ticket lapses: an unknown outcome.
      now: T + 4 + TICKET_LEASE_MS,
    };
    const statuses = async (more: object): Promise<(number | null)[]> =>
      (await stub.gateActivity({ ...base, ...more })).entries.map(
        (entry) => entry.status,
      );
    expect(await statuses({ route: "/kv" })).toEqual([null, 503, 409, 201]);
    expect(await statuses({ outcome: "ok" })).toEqual([201, 201]);
    expect(await statuses({ outcome: "failed" })).toEqual([503, 409]);
    expect(await statuses({ outcome: "unknown" })).toEqual([null]);
    expect(await statuses({ since: T + 2 })).toEqual([null, 503, 201]);
    expect(
      await statuses({ route: "/kv", outcome: "failed", since: T + 2 }),
    ).toEqual([503]);
    // A full filtered page gives a cursor that continues the filter.
    const first = await stub.gateActivity({ ...base, limit: 1, route: "/kv" });
    expect(first.cursor).not.toBeNull();
    const next = await stub.gateActivity({
      ...base,
      limit: 2,
      route: "/kv",
      cursor: Number(first.cursor),
    });
    expect(next.entries.map((entry) => entry.status)).toEqual([503, 409]);
  });

  it("records each finished write once, newest first, with only its facts", async () => {
    const stub = gate();
    const one = await admitted(stub, {
      route: "/kv",
      clientRequestId: "agent-1",
    });
    const two = await admitted(stub, { route: "/ledger/transfers" });
    expect(
      await stub.gateFinish(
        two,
        { status: 409, error: "approval_refused" },
        T + 5,
      ),
    ).toBe(true);
    expect(
      await stub.gateFinish(one, { status: 201, error: null }, T + 9),
    ).toBe(true);
    // A ticket is ended once.
    expect(await stub.gateFinish(one, { status: 500, error: "internal" })).toBe(
      false,
    );
    const page = await stub.gateActivity({
      cursor: null,
      limit: 10,
      tokenId: null,
      grantId: null,
      now: T + 10,
    });
    expect(page.cursor).toBeNull();
    expect(page.entries).toHaveLength(2);
    const [newest, oldest] = page.entries;
    expect(newest).toMatchObject({
      route: "/kv",
      status: 201,
      error: null,
      outcome: "done",
      clientRequestId: "agent-1",
      at: T,
      finishedAt: T + 9,
      keys: 1,
    });
    expect(oldest).toMatchObject({
      route: "/ledger/transfers",
      status: 409,
      error: "approval_refused",
    });
    expect(newest!.seq).toBeGreaterThan(oldest!.seq);
    expect(Object.keys(newest!).sort()).toEqual(
      [
        "at",
        "auth",
        "clientRequestId",
        "count",
        "error",
        "finishedAt",
        "grantId",
        "idempotencyKeyRef",
        "keys",
        "lastAt",
        "method",
        "outcome",
        "requestId",
        "route",
        "seq",
        "status",
        "tokenId",
      ].sort(),
    );
  });

  it("folds a repeat of the newest entry into it, with a count and the last time", async () => {
    const stub = gate();
    const page = async () =>
      (
        await stub.gateActivity({
          cursor: null,
          limit: 10,
          tokenId: null,
          grantId: null,
          now: T + 100,
        })
      ).entries;
    const done = { status: 201, error: null };
    stub.gateRecord({ facts: facts(), at: T, outcome: done, now: T });
    stub.gateRecord({ facts: facts(), at: T + 3, outcome: done, now: T + 3 });
    // The exact path folds the same way once a ticket ends.
    const ticket = await admitted(stub, {}, T + 5);
    expect(await stub.gateFinish(ticket, done, T + 6)).toBe(true);
    let entries = await page();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ count: 3, at: T, lastAt: T + 5 });
    // A different outcome, route or token starts a new entry; so does any
    // request with an Idempotency-Key, whose entry must stay its own.
    stub.gateRecord({
      facts: facts(),
      at: T + 7,
      outcome: { status: 409, error: "conflict" },
      now: T + 7,
    });
    stub.gateRecord({
      facts: facts({ idempotencyKeyRef: "k1" }),
      at: T + 8,
      outcome: done,
      now: T + 8,
    });
    stub.gateRecord({
      facts: facts({ idempotencyKeyRef: "k1" }),
      at: T + 9,
      outcome: done,
      now: T + 9,
    });
    stub.gateRecord({
      facts: facts({ tokenId: "t1" }),
      at: T + 10,
      outcome: done,
      now: T + 10,
    });
    entries = await page();
    expect(entries.map((entry) => entry.count)).toEqual([1, 1, 1, 1, 3]);
    // An entry of unknown outcome is never folded into.
    const lapsed = await admitted(stub, { tokenId: "t1" }, T + 11);
    expect(lapsed).toBeGreaterThan(0);
    entries = (
      await stub.gateActivity({
        cursor: null,
        limit: 10,
        tokenId: "t1",
        grantId: null,
        now: T + 11 + TICKET_LEASE_MS + 1,
      })
    ).entries;
    expect(entries.map((entry) => entry.outcome)).toEqual(["unknown", "done"]);
  });

  it("creates no storage when only read: an unknown client's object stays empty", async () => {
    const stub = gate();
    expect(await stub.gateSuspension()).toBeNull();
    expect(
      await stub.gateActivity({
        cursor: null,
        limit: 10,
        tokenId: null,
        grantId: null,
        now: T,
      }),
    ).toEqual({ entries: [], cursor: null });
    expect(await stub.gateResume()).toBe(false);
    expect(await stub.oauthGrants()).toEqual([]);
    const tables = await runInDurableObject(
      stub,
      (_instance, state) =>
        state.storage.sql
          .exec("SELECT name FROM sqlite_master WHERE type = 'table'")
          .toArray().length,
    );
    expect(tables).toBe(0);
  });

  it("keeps only the listed facts of what it is handed", async () => {
    const stub = gate();
    const ticket = await admitted(stub, {
      // Fields an entry has no place for are dropped, not stored.
      ...({ path: "/kv/secret-key", value: "secret" } as object),
    });
    await stub.gateFinish(ticket, { status: 204, error: null }, T);
    const page = await stub.gateActivity({
      cursor: null,
      limit: 1,
      tokenId: null,
      grantId: null,
      now: T,
    });
    expect(page.entries).toHaveLength(1);
    expect(JSON.stringify(page)).not.toContain("secret");
  });

  it("turns a ticket never finished into an unknown outcome, never a made-up one", async () => {
    const stub = gate();
    const ticket = await admitted(stub, {}, T);
    const before = await stub.gateActivity({
      cursor: null,
      limit: 10,
      tokenId: null,
      grantId: null,
      now: T + TICKET_LEASE_MS - 1,
    });
    expect(before.entries).toEqual([]);
    const after = await stub.gateActivity({
      cursor: null,
      limit: 10,
      tokenId: null,
      grantId: null,
      now: T + TICKET_LEASE_MS,
    });
    expect(after.entries).toHaveLength(1);
    expect(after.entries[0]).toMatchObject({
      outcome: "unknown",
      status: null,
      finishedAt: null,
    });
    // Its late answer does not add a second entry.
    expect(await stub.gateFinish(ticket, { status: 201, error: null })).toBe(
      false,
    );
  });

  it("pages by sequence and filters by minted token or grant", async () => {
    const stub = gate();
    for (let i = 0; i < 5; i++) {
      // semguard: -typescript/no-await-in-loop -- in order, so the sequence is known
      const ticket = await admitted(stub, {
        tokenId: i % 2 === 0 ? "00000000000000aa" : null,
        grantId: i === 3 ? "g".repeat(22) : null,
      });
      // semguard: -typescript/no-await-in-loop -- as above
      await stub.gateFinish(ticket, { status: 200 + i, error: null }, T);
    }
    const query = { tokenId: null, grantId: null, now: T };
    const first = await stub.gateActivity({ cursor: null, limit: 2, ...query });
    expect(first.entries.map((entry) => entry.status)).toEqual([204, 203]);
    expect(first.cursor).not.toBeNull();
    const second = await stub.gateActivity({
      cursor: Number(first.cursor),
      limit: 2,
      ...query,
    });
    expect(second.entries.map((entry) => entry.status)).toEqual([202, 201]);
    const third = await stub.gateActivity({
      cursor: Number(second.cursor),
      limit: 2,
      ...query,
    });
    expect(third.entries.map((entry) => entry.status)).toEqual([200]);
    expect(third.cursor).toBeNull();

    const token = await stub.gateActivity({
      cursor: null,
      limit: 10,
      tokenId: "00000000000000aa",
      grantId: null,
      now: T,
    });
    expect(token.entries.map((entry) => entry.status)).toEqual([204, 202, 200]);
    const grant = await stub.gateActivity({
      cursor: null,
      limit: 10,
      tokenId: null,
      grantId: "g".repeat(22),
      now: T,
    });
    expect(grant.entries.map((entry) => entry.status)).toEqual([203]);
  });

  it("keeps the newest entries, and none older than its age limit", async () => {
    const stub = gate();
    const old = await admitted(stub, {}, T);
    await stub.gateFinish(old, { status: 201, error: null }, T);
    const fresh = await admitted(stub, {}, T + ACTIVITY_MAX_AGE_MS);
    await stub.gateFinish(
      fresh,
      { status: 204, error: null },
      T + ACTIVITY_MAX_AGE_MS,
    );
    const page = await stub.gateActivity({
      cursor: null,
      limit: 10,
      tokenId: null,
      grantId: null,
      now: T + ACTIVITY_MAX_AGE_MS + 1,
    });
    expect(page.entries.map((entry) => entry.status)).toEqual([204]);

    // By count: the oldest make way once the log holds its most.
    await runInDurableObject(stub, (_instance: Budget, state) => {
      state.storage.sql.exec(
        "UPDATE gate_counters SET value = value + ? WHERE name = 'seq'",
        ACTIVITY_MAX_ENTRIES,
      );
    });
    const last = await admitted(stub, {}, T + ACTIVITY_MAX_AGE_MS);
    await stub.gateFinish(
      last,
      { status: 202, error: null },
      T + ACTIVITY_MAX_AGE_MS + 2,
    );
    const trimmed = await stub.gateActivity({
      cursor: null,
      limit: 10,
      tokenId: null,
      grantId: null,
      now: T + ACTIVITY_MAX_AGE_MS + 3,
    });
    expect(trimmed.entries.map((entry) => entry.status)).toEqual([202]);
  });
});
