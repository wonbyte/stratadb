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
  const admission = await stub.admit({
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
    await admitted(stub, {}, Date.now());
    expect(await stub.suspension()).toBeNull();
    const suspended = await stub.suspend(terms("rogue loop"), 0);
    expect(suspended).toMatchObject({ drained: false, inFlight: 1 });
    const refused = await stub.admit({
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
    const again = await stub.suspend(terms("still rogue"), 0);
    expect(again.since).toBe(suspended.since);
    expect(await stub.suspension()).toEqual({
      since: suspended.since,
      reason: "still rogue",
      until: null,
      scope: "all",
    });
    expect(await stub.resume()).toBe(true);
    expect(await stub.resume()).toBe(false);
    expect(
      (await stub.admit({ facts: facts(), writeLimit: null })).admitted,
    ).toBe(true);
  });

  it("counts an admitted write against the write budget in the same step", async () => {
    const stub = gate();
    const first = await stub.admit({ facts: facts(), writeLimit: 1, now: T });
    expect(first).toMatchObject({
      admitted: true,
      windowStart: Date.UTC(2026, 2, 4, 10),
    });
    const second = await stub.admit({ facts: facts(), writeLimit: 1, now: T });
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
    const ticket = await admitted(stub, {}, Date.now());
    const suspending = stub.suspend(terms(null), 5_000);
    // While it waits, the write it waits for ends.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await stub.finish(ticket, { status: 201, error: null })).toBe(true);
    const outcome = await suspending;
    expect(outcome).toMatchObject({ drained: true, inFlight: 0 });
  });

  it("ends a suspension with an end by itself, and a later one starts afresh", async () => {
    const stub = gate();
    const until = Date.now() + 60_000;
    const suspended = await stub.suspend(
      terms("cool off", { until, scope: "writes" }),
      0,
    );
    expect(suspended).toMatchObject({ until, scope: "writes", drained: true });
    const during = await stub.admit({
      facts: facts(),
      writeLimit: null,
      now: until - 1,
    });
    expect(during).toMatchObject({
      admitted: false,
      suspendedUntil: until,
      suspendedScope: "writes",
    });
    expect(await stub.suspension(until - 1)).toMatchObject({ until });
    // At its end it stops nothing, with no operator and no alarm.
    expect(await stub.suspension(until)).toBeNull();
    expect(
      (await stub.admit({ facts: facts(), writeLimit: null, now: until }))
        .admitted,
    ).toBe(true);
    // While it stands, a new suspension takes the end and scope given,
    // and keeps its time and reason.
    await stub.suspend(terms(null, { scope: "all" }), 0);
    expect(await stub.suspension()).toMatchObject({
      since: suspended.since,
      reason: "cool off",
      scope: "all",
      until: null,
    });
  });

  it("starts afresh once a suspension has ended by itself, and resumes as false", async () => {
    const stub = gate();
    const ended = await stub.suspend(
      terms("first", { until: Date.now() + 1 }),
      0,
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await stub.suspension()).toBeNull();
    // A new suspension replaces the ended one whole: a new time, and no
    // reason carried over.
    const later = await stub.suspend(terms(null), 0);
    expect(later.since).toBeGreaterThan(ended.since);
    expect(await stub.suspension()).toMatchObject({
      reason: null,
      until: null,
    });
    await stub.resume();
    await stub.suspend(terms(null, { until: Date.now() + 1 }), 0);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await stub.resume()).toBe(false);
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
        await stub.finish(ticket, { status, error: null }, at);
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
      (await stub.activity({ ...base, ...more })).entries.map(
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
    const first = await stub.activity({ ...base, limit: 1, route: "/kv" });
    expect(first.cursor).not.toBeNull();
    const next = await stub.activity({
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
      await stub.finish(two, { status: 409, error: "approval_refused" }, T + 5),
    ).toBe(true);
    expect(await stub.finish(one, { status: 201, error: null }, T + 9)).toBe(
      true,
    );
    // A ticket is ended once.
    expect(await stub.finish(one, { status: 500, error: "internal" })).toBe(
      false,
    );
    const page = await stub.activity({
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
        "error",
        "finishedAt",
        "grantId",
        "idempotencyKeyRef",
        "keys",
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

  it("keeps only the listed facts of what it is handed", async () => {
    const stub = gate();
    const ticket = await admitted(stub, {
      // Fields an entry has no place for are dropped, not stored.
      ...({ path: "/kv/secret-key", value: "secret" } as object),
    });
    await stub.finish(ticket, { status: 204, error: null }, T);
    const page = await stub.activity({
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
    const before = await stub.activity({
      cursor: null,
      limit: 10,
      tokenId: null,
      grantId: null,
      now: T + TICKET_LEASE_MS - 1,
    });
    expect(before.entries).toEqual([]);
    const after = await stub.activity({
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
    expect(await stub.finish(ticket, { status: 201, error: null })).toBe(false);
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
      await stub.finish(ticket, { status: 200 + i, error: null }, T);
    }
    const query = { tokenId: null, grantId: null, now: T };
    const first = await stub.activity({ cursor: null, limit: 2, ...query });
    expect(first.entries.map((entry) => entry.status)).toEqual([204, 203]);
    expect(first.cursor).not.toBeNull();
    const second = await stub.activity({
      cursor: Number(first.cursor),
      limit: 2,
      ...query,
    });
    expect(second.entries.map((entry) => entry.status)).toEqual([202, 201]);
    const third = await stub.activity({
      cursor: Number(second.cursor),
      limit: 2,
      ...query,
    });
    expect(third.entries.map((entry) => entry.status)).toEqual([200]);
    expect(third.cursor).toBeNull();

    const token = await stub.activity({
      cursor: null,
      limit: 10,
      tokenId: "00000000000000aa",
      grantId: null,
      now: T,
    });
    expect(token.entries.map((entry) => entry.status)).toEqual([204, 202, 200]);
    const grant = await stub.activity({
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
    await stub.finish(old, { status: 201, error: null }, T);
    const fresh = await admitted(stub, {}, T + ACTIVITY_MAX_AGE_MS);
    await stub.finish(
      fresh,
      { status: 204, error: null },
      T + ACTIVITY_MAX_AGE_MS,
    );
    const page = await stub.activity({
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
    await stub.finish(
      last,
      { status: 202, error: null },
      T + ACTIVITY_MAX_AGE_MS + 2,
    );
    const trimmed = await stub.activity({
      cursor: null,
      limit: 10,
      tokenId: null,
      grantId: null,
      now: T + ACTIVITY_MAX_AGE_MS + 3,
    });
    expect(trimmed.entries.map((entry) => entry.status)).toEqual([202]);
  });
});
