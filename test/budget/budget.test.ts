/**
 * The Budget object (src/budget/budget.ts): fixed UTC windows, one
 * reservation never taking more than is left, a transfer counted once per
 * window, and what was counted given back. Time is passed in, so a test
 * crosses a window without waiting. The request path is in
 * test/routes/guard-rails.test.ts.
 */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  BUDGET_WINDOW_MS,
  budgetFor,
  budgetName,
  windowOf,
} from "../../src/budget/budget";
import { unique } from "../support/helpers";

const HOUR = BUDGET_WINDOW_MS.write;
const DAY = BUDGET_WINDOW_MS.transfer;
/** 2026-03-04T10:15:00Z: in the middle of an hour and of a day. */
const T = Date.UTC(2026, 2, 4, 10, 15);

function budget(): DurableObjectStub<import("../../src/budget/budget").Budget> {
  return budgetFor(env, budgetName(unique("budget")));
}

describe("budget windows", () => {
  it("are whole UTC hours and days", () => {
    expect(windowOf("write", T)).toEqual({
      start: Date.UTC(2026, 2, 4, 10),
      end: Date.UTC(2026, 2, 4, 11),
    });
    expect(windowOf("transfer", T)).toEqual({
      start: Date.UTC(2026, 2, 4),
      end: Date.UTC(2026, 2, 5),
    });
    expect(budgetName("agent")).toBe("agent");
    expect(budgetName("agent", "00ff")).toBe("agent/00ff");
  });

  it("grants up to the limit, refuses past it, and resets with the window", async () => {
    const stub = budget();
    const ask = (now: number) =>
      stub.reserve({ kind: "write", limit: 2, amount: 1, now });
    expect(await ask(T)).toMatchObject({
      granted: true,
      counted: true,
      used: 1,
    });
    expect(await ask(T + 1)).toMatchObject({ granted: true, used: 2 });
    const refused = await ask(T + 2);
    expect(refused).toMatchObject({
      granted: false,
      counted: false,
      used: 2,
      resetAt: Date.UTC(2026, 2, 4, 11),
    });
    // The next hour starts empty.
    expect(await ask(Date.UTC(2026, 2, 4, 11))).toMatchObject({
      granted: true,
      used: 1,
    });
    expect(await stub.usage(["write"], Date.UTC(2026, 2, 4, 11, 30))).toEqual([
      { kind: "write", used: 1, resetAt: Date.UTC(2026, 2, 4, 12) },
    ]);
  });

  it("refuses an amount that would pass the limit, whatever is left", async () => {
    const stub = budget();
    const ask = (amount: number) =>
      stub.reserve({ kind: "transfer", limit: 100, amount, now: T });
    expect((await ask(70)).granted).toBe(true);
    expect((await ask(31)).granted).toBe(false);
    expect((await ask(30)).granted).toBe(true);
  });

  it("counts a transfer once per window, and gives it back once", async () => {
    const stub = budget();
    const ask = (now: number) =>
      stub.reserve({
        kind: "transfer",
        limit: 100,
        amount: 60,
        ref: "t1",
        now,
      });
    const first = await ask(T);
    expect(first).toMatchObject({ granted: true, counted: true, used: 60 });
    await stub.release({
      kind: "transfer",
      windowStart: first.windowStart,
      amount: 60,
      ref: "t1",
    });
    await stub.release({
      kind: "transfer",
      windowStart: first.windowStart,
      amount: 60,
      ref: "t1",
    });
    expect((await stub.usage(["transfer"], T))[0]?.used).toBe(0);
    // The same id the next day is counted in that day.
    expect(await ask(T + DAY)).toMatchObject({ counted: true, used: 60 });
  });

  it("keeps a count another request of the same transfer was granted on", async () => {
    const stub = budget();
    const ask = () =>
      stub.reserve({
        kind: "transfer",
        limit: 100,
        amount: 60,
        ref: "t1",
        now: T,
      });
    const first = await ask();
    expect(first).toMatchObject({ granted: true, counted: true, used: 60 });
    // A retry, or a concurrent request of the same transfer: granted on
    // the first one's count, holding nothing itself.
    expect(await ask()).toMatchObject({
      granted: true,
      counted: false,
      used: 60,
    });
    // The first gives its reservation back (it was refused, or answered
    // as a replay of the second's commit): the second's transfer may
    // have moved on that count, so it stays.
    await stub.release({
      kind: "transfer",
      windowStart: first.windowStart,
      amount: 60,
      ref: "t1",
    });
    expect((await stub.usage(["transfer"], T))[0]?.used).toBe(60);
    expect(await ask()).toMatchObject({ granted: true, counted: false });
  });

  it("never lets racing reservations take more than the limit", async () => {
    const stub = budget();
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        stub.reserve({ kind: "write", limit: 7, amount: 1, now: T }),
      ),
    );
    expect(results.filter((one) => one.granted)).toHaveLength(7);
    expect((await stub.usage(["write"], T))[0]?.used).toBe(7);
  });

  it("leaves a window that has ended alone when giving back", async () => {
    const stub = budget();
    const old = await stub.reserve({
      kind: "write",
      limit: 5,
      amount: 1,
      now: T,
    });
    await stub.reserve({ kind: "write", limit: 5, amount: 1, now: T + HOUR });
    await stub.release({
      kind: "write",
      windowStart: old.windowStart,
      amount: 1,
    });
    expect((await stub.usage(["write"], T + HOUR))[0]?.used).toBe(1);
  });
});

describe("minted tokens' places", () => {
  it("grant at most `max` at once, however many mints race for the last", async () => {
    const stub = budget();
    const asked = Array.from({ length: 10 }, (_, index) =>
      stub.mintPlace({
        id: `t${index}`,
        expiresAt: T + HOUR,
        max: 3,
        now: T,
      }),
    );
    const granted = (await Promise.all(asked)).filter(Boolean);
    expect(granted).toHaveLength(3);
  });

  it("grant an id again, drop expired ones, and free a place on release", async () => {
    const stub = budget();
    const place = (id: string, now = T, expiresAt = T + HOUR) =>
      stub.mintPlace({ id, expiresAt, max: 2, now });
    expect(await place("a")).toBe(true);
    expect(await place("b", T, T + 10)).toBe(true);
    expect(await place("a")).toBe(true);
    expect(await place("c")).toBe(false);
    // "b" has expired by T + 10: its place is free.
    expect(await place("c", T + 10)).toBe(true);
    expect(await place("d", T + 10)).toBe(false);
    await stub.mintRelease("a");
    expect(await place("d", T + 10)).toBe(true);
    await stub.mintRelease(null);
    expect(await place("e", T + 10)).toBe(true);
    expect(await place("f", T + 10)).toBe(true);
  });
});
