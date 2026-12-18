/**
 * Budget: counts one client's spend and writes against the budget its
 * operator gave it (`policy.budget`, src/worker/clients.ts), one object
 * per client (and one per child token with a budget of its own,
 * src/worker/delegation.ts), named by `budgetName`.
 *
 * Why an object of its own. Every write of a budgeted client goes through
 * its counter, so the counter must be one place that orders them: a
 * Durable Object. One per client keeps a busy client from slowing anyone
 * else, which a shared object (the Directory) would; clients without a
 * budget never reach one, so they pay no latency for it.
 *
 * Windows are fixed and UTC: a day (00:00 to 00:00) for the money a
 * client's transfers move out, an hour (hh:00 to hh:00) for its write
 * requests. A fixed window is simple to state and to check ("at most N
 * per UTC hour"), and the caller knows when it resets: `Retry-After` is
 * the seconds until then. The clock here is used for windows only, never
 * to order anything.
 *
 * A reservation is made before the write is routed and counts at once. The
 * Worker gives it back (`release`) only when it knows nothing was done: a
 * refused request (any 4xx), or a transfer refused for a definite reason
 * (insufficient funds, an unknown account...). An unknown outcome (a 5xx,
 * a timeout, an approval left pending) keeps it: it may have been done. A
 * transfer is counted once per transfer id and window (`ref`), so that a
 * retry of it is not counted again.
 */

import { DurableObject } from "cloudflare:workers";
import { runMigrations, type Migration } from "../core/migrations";
import { budgetStub } from "../cluster/residency";

/** What is counted: money moved out, or write requests. */
export type BudgetKind = "transfer" | "write";

/** The length of each kind's window, in milliseconds. */
export const BUDGET_WINDOW_MS: Readonly<Record<BudgetKind, number>> = {
  transfer: 24 * 60 * 60 * 1_000,
  write: 60 * 60 * 1_000,
};

/** One reservation asked of a client's budget. */
export interface Reserve {
  readonly kind: BudgetKind;
  /** The most the window may hold. */
  readonly limit: number;
  readonly amount: number;
  /** A transfer id: counted once per window, so a retry is not. */
  readonly ref?: string;
  /** For tests: the time to count at; the object's clock otherwise. */
  readonly now?: number;
}

/** How a reservation went. */
export interface Reservation {
  readonly granted: boolean;
  /** Whether this call added to the count (false for a ref counted before). */
  readonly counted: boolean;
  readonly windowStart: number;
  /** What the window holds now. */
  readonly used: number;
  /** When the window ends, epoch milliseconds. */
  readonly resetAt: number;
}

/** Where one kind's window stands. */
export interface Usage {
  readonly kind: BudgetKind;
  readonly used: number;
  readonly resetAt: number;
}

const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "budget windows",
    statements: [
      `CREATE TABLE windows (
         kind TEXT NOT NULL,
         window_start INTEGER NOT NULL,
         used INTEGER NOT NULL,
         PRIMARY KEY (kind, window_start)
       ) WITHOUT ROWID`,
      `CREATE TABLE counted (
         kind TEXT NOT NULL,
         window_start INTEGER NOT NULL,
         ref TEXT NOT NULL,
         amount INTEGER NOT NULL,
         PRIMARY KEY (kind, window_start, ref)
       ) WITHOUT ROWID`,
    ],
  },
];

/** The object counting `client`'s budget (a child token's: `<client>/<id>`). */
export function budgetName(client: string, childId?: string): string {
  return childId === undefined ? client : `${client}/${childId}`;
}

/** The Budget object of that name, in the deployment's jurisdiction. */
export function budgetFor(
  env: Cloudflare.Env,
  name: string,
): DurableObjectStub<Budget> {
  return budgetStub(env, name);
}

/** The window `now` falls in, for one kind. */
export function windowOf(
  kind: BudgetKind,
  now: number,
): { readonly start: number; readonly end: number } {
  const length = BUDGET_WINDOW_MS[kind];
  const start = now - (now % length);
  return { start, end: start + length };
}

/** One client's counters. See the module comment. */
export class Budget extends DurableObject<Cloudflare.Env> {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
  }

  /**
   * Counts `amount` in the current window if it fits under `limit`.
   * Synchronous, so two reservations never both take the last of it.
   * With a `ref` counted in this window already, grants without counting
   * again (idempotent); without one, each call counts.
   */
  reserve(request: Reserve): Reservation {
    runMigrations(this.ctx.storage, MIGRATIONS);
    const window = windowOf(request.kind, request.now ?? Date.now());
    return this.ctx.storage.transactionSync(() => {
      // Earlier windows are over: nothing reads them again.
      this.sql.exec(
        "DELETE FROM windows WHERE kind = ? AND window_start < ?",
        request.kind,
        window.start,
      );
      this.sql.exec(
        "DELETE FROM counted WHERE kind = ? AND window_start < ?",
        request.kind,
        window.start,
      );
      const used = this.used(request.kind, window.start);
      const seen =
        request.ref !== undefined &&
        this.sql
          .exec(
            "SELECT 1 FROM counted WHERE kind = ? AND window_start = ? AND ref = ?",
            request.kind,
            window.start,
            request.ref,
          )
          .toArray().length > 0;
      if (seen) {
        return {
          granted: true,
          counted: false,
          windowStart: window.start,
          used,
          resetAt: window.end,
        };
      }
      if (used + request.amount > request.limit) {
        return {
          granted: false,
          counted: false,
          windowStart: window.start,
          used,
          resetAt: window.end,
        };
      }
      this.sql.exec(
        `INSERT INTO windows (kind, window_start, used) VALUES (?, ?, ?)
         ON CONFLICT (kind, window_start) DO UPDATE SET used = used + excluded.used`,
        request.kind,
        window.start,
        request.amount,
      );
      if (request.ref !== undefined) {
        this.sql.exec(
          "INSERT INTO counted (kind, window_start, ref, amount) VALUES (?, ?, ?, ?)",
          request.kind,
          window.start,
          request.ref,
          request.amount,
        );
      }
      return {
        granted: true,
        counted: true,
        windowStart: window.start,
        used: used + request.amount,
        resetAt: window.end,
      };
    });
  }

  /**
   * Gives back what one reservation counted, in the window it was counted
   * in (a window since ended is left alone: it is over). With a `ref`,
   * gives back what that ref counted, once (idempotent); without one, not
   * idempotent: call it once.
   */
  release(release: {
    readonly kind: BudgetKind;
    readonly windowStart: number;
    readonly amount: number;
    readonly ref?: string;
  }): void {
    runMigrations(this.ctx.storage, MIGRATIONS);
    this.ctx.storage.transactionSync(() => {
      let amount = release.amount;
      if (release.ref !== undefined) {
        const row = this.sql
          .exec<{ amount: number }>(
            "SELECT amount FROM counted WHERE kind = ? AND window_start = ? AND ref = ?",
            release.kind,
            release.windowStart,
            release.ref,
          )
          .toArray()[0];
        if (row === undefined) {
          return;
        }
        amount = row.amount;
        this.sql.exec(
          "DELETE FROM counted WHERE kind = ? AND window_start = ? AND ref = ?",
          release.kind,
          release.windowStart,
          release.ref,
        );
      }
      this.sql.exec(
        "UPDATE windows SET used = MAX(0, used - ?) WHERE kind = ? AND window_start = ?",
        amount,
        release.kind,
        release.windowStart,
      );
    });
  }

  /** Where each kind's current window stands. Read-only. */
  usage(kinds: readonly BudgetKind[], at?: number): Usage[] {
    runMigrations(this.ctx.storage, MIGRATIONS);
    const now = at ?? Date.now();
    return kinds.map((kind) => {
      const window = windowOf(kind, now);
      return {
        kind,
        used: this.used(kind, window.start),
        resetAt: window.end,
      };
    });
  }

  private used(kind: BudgetKind, windowStart: number): number {
    return (
      this.sql
        .exec<{ used: number }>(
          "SELECT used FROM windows WHERE kind = ? AND window_start = ?",
          kind,
          windowStart,
        )
        .toArray()[0]?.used ?? 0
    );
  }
}
