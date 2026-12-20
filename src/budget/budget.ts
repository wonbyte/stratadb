/**
 * Budget: the one object per client that must be strongly consistent.
 * It counts the client's budget (below), keeps its gate (suspension, the
 * tickets of its writes in flight) and activity log (gate.ts), and its
 * OAuth codes, grants and tokens (oauth-records.ts). Named after its first
 * use: renaming a Durable Object class would take a migration of its own.
 *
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
 * transfer is counted once per transfer (its id, accounts and amount)
 * and window (`ref`, worker/budget.ts transferBudgetRef), so that a
 * retry of it is not counted again.
 */

import { DurableObject } from "cloudflare:workers";
import { runMigrations, type Migration } from "../core/migrations";
import { budgetStub, directoryStub } from "../cluster/residency";
import { errorFields, log } from "../core/log";
import { withRetry } from "../core/retry";
import type { SuspensionFanout } from "../directory/suspensions";
import { digestsEqual } from "../core/digest";
import {
  clearSuspended,
  DRAIN_WAIT_MS,
  finishTicket,
  GATE_STATEMENTS,
  lapseTickets,
  readActivity,
  recordEntry,
  setSuspended,
  suspensionOf,
  takeTicket,
  ticketsHeld,
  trimActivity,
  type ActivityFacts,
  type ActivityPage,
  type Admission,
  type ActivityFilter,
  type Suspension,
  type SuspensionTerms,
  type DrainOutcome,
  SUSPENSION_PUSH_STATEMENTS,
  bumpSuspension,
  reconcileSuspension,
  suspensionToPush,
  notePushed,
} from "./gate";
import {
  insertGrant,
  liveGrants,
  OAUTH_STATEMENTS,
  pruneOAuth,
  redeemCode as redeemStoredCode,
  refresh as refreshStored,
  grantOfAccess,
  revokeByToken,
  revokeGrants as revokeStoredGrants,
  saveCode as saveStoredCode,
  type CodeToSave,
  type OAuthStep,
  type StoredGrant,
  type TokensToIssue,
} from "./oauth-records";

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
  {
    // Expand only: tables the code before them never reads (a rollback
    // runs it against them unharmed).
    version: 2,
    name: "gate, activity log and OAuth records",
    statements: [...GATE_STATEMENTS, ...OAUTH_STATEMENTS],
  },
  {
    // Expand only: a table the code before it never reads.
    version: 3,
    name: "suspension hand-over to the shards",
    statements: SUSPENSION_PUSH_STATEMENTS,
  },
  {
    // Expand only: a column with a default, which the code before it
    // neither names nor needs.
    version: 4,
    name: "a counted ref another request relies on",
    statements: [
      "ALTER TABLE counted ADD COLUMN shared INTEGER NOT NULL DEFAULT 0",
    ],
  },
  {
    // Expand only: a table the code before it never reads.
    version: 5,
    name: "the client's minted tokens, counted",
    statements: [
      `CREATE TABLE minted (
         id TEXT PRIMARY KEY,
         expires_at INTEGER NOT NULL
       ) WITHOUT ROWID`,
    ],
  },
];

/** How long before a hand-over the Directory did not take is tried again. */
export const SUSPENSION_PUSH_RETRY_MS = 10_000;

/** How often `suspend` looks again for writes still running, in ms. */
const DRAIN_POLL_MS = 20;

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
    this.migrate();
    const now = request.now ?? Date.now();
    return this.ctx.storage.transactionSync(() =>
      this.reserveNow(request, now),
    );
  }

  /** `reserve`'s step, inside the caller's transaction. */
  private reserveNow(request: Reserve, now: number): Reservation {
    const window = windowOf(request.kind, now);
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
      // This request relies on that count and holds nothing itself: from
      // here the request that counted it may not give it back (release),
      // or this one's transfer would move with nothing counted.
      this.sql.exec(
        "UPDATE counted SET shared = 1 WHERE kind = ? AND window_start = ? AND ref = ?",
        request.kind,
        window.start,
        request.ref,
      );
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
  }

  /**
   * Whether this object holds anything: false for one never written to,
   * which a read of it must not create (a client that never wrote, never
   * had a budget or an OAuth grant, has no storage). Migrates one that
   * does. Reading `sqlite_master` writes nothing.
   */
  private ready(client: string | null = null): boolean {
    const stored =
      this.sql
        .exec(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_version'",
        )
        .toArray().length > 0;
    if (stored) {
      this.migrate();
      this.reconcile(client);
    }
    return stored;
  }

  /** Whether this instance brought the schema up to date already. */
  private migrated = false;

  /**
   * Brings the schema up to date, once per instance: a migration is
   * applied by the instance that runs it, so a later call has nothing to
   * check (each check is two statements on every request).
   */
  private migrate(): void {
    if (this.migrated) return;
    runMigrations(this.ctx.storage, MIGRATIONS);
    this.migrated = true;
  }

  /** Whether this instance compared the suspension with the last handed. */
  private reconciled = false;
  /** Whether it did so knowing the client's name. */
  private reconciledNamed = false;

  /**
   * Once an instance (and once more when the client's name is first
   * given): a change the shards were not handed, made by code that hands
   * nothing over (a release before the shards' check: a suspend or resume
   * after a rollback, or a suspension that stood before this release),
   * goes to them from the alarm (gate.ts `reconcileSuspension`).
   */
  private reconcile(client: string | null): void {
    if (this.reconciledNamed || (client === null && this.reconciled)) {
      return;
    }
    this.reconciled = true;
    this.reconciledNamed = client !== null;
    const behind = this.ctx.storage.transactionSync(() =>
      reconcileSuspension(this.sql, client),
    );
    if (behind) {
      void this.ctx.storage.setAlarm(Date.now());
    }
  }

  // The gate and the activity log (gate.ts). The methods are named
  // `gate*` so that semguard's lists of RPCs (idempotent-retries,
  // admin-token-routes) name these and nothing else.

  /**
   * Admits one write of the client, or refuses it: in one synchronous
   * step, so a suspension is seen by every write admitted after it. A
   * suspended client's write is refused, unless it only lets go of what
   * the client holds (`cleanup`: a lease release, a queue ack or release,
   * a minted token's revocation); one over its write budget (`writeLimit`,
   * the client's `writesPerHour`) too; otherwise one write is counted
   * against the budget, if any, and a ticket taken, which the Worker gives
   * back with `gateFinish`. Not idempotent: sent once.
   */
  gateAdmit(request: {
    readonly facts: ActivityFacts;
    readonly writeLimit: number | null;
    readonly cleanup?: boolean;
    readonly now?: number;
    /** The client's name, for `reconcile` (a release before it sends none). */
    readonly client?: string;
  }): Admission {
    this.migrate();
    this.reconcile(request.client ?? null);
    const now = request.now ?? Date.now();
    return this.ctx.storage.transactionSync((): Admission => {
      lapseTickets(this.sql, now);
      const suspended =
        request.cleanup === true ? null : suspensionOf(this.sql, now);
      if (suspended !== null) {
        return {
          admitted: false,
          suspendedSince: suspended.since,
          suspendedUntil: suspended.until,
          suspendedScope: suspended.scope,
          resetAt: null,
        };
      }
      let windowStart: number | null = null;
      if (request.writeLimit !== null) {
        const reservation = this.reserveNow(
          { kind: "write", limit: request.writeLimit, amount: 1 },
          now,
        );
        if (!reservation.granted) {
          return {
            admitted: false,
            suspendedSince: null,
            resetAt: reservation.resetAt,
          };
        }
        windowStart = reservation.windowStart;
      }
      const ticket = takeTicket(this.sql, request.facts, now);
      return { admitted: true, ticket, windowStart };
    });
  }

  /**
   * Ends a ticket with how its write ended: one entry of the activity
   * log. Idempotent: a ticket ended before (or lapsed) is left as it is.
   */
  gateFinish(
    ticket: number,
    outcome: { readonly status: number; readonly error: string | null },
    now?: number,
  ): boolean {
    this.migrate();
    const at = now ?? Date.now();
    return this.ctx.storage.transactionSync(() =>
      finishTicket(this.sql, ticket, outcome, at),
    );
  }

  /**
   * Records a write that took no ticket (a client off the exact path),
   * after its answer. Not idempotent: sent once; lost if it fails.
   */
  gateRecord(entry: {
    readonly facts: ActivityFacts;
    readonly at: number;
    readonly outcome: {
      readonly status: number;
      readonly error: string | null;
    };
    readonly now?: number;
  }): void {
    this.migrate();
    const now = entry.now ?? Date.now();
    this.ctx.storage.transactionSync(() =>
      recordEntry(this.sql, entry.facts, entry.at, entry.outcome, now),
    );
  }

  /**
   * Suspends the client: no write of it is admitted from now on (and,
   * with `scope: "all"`, the Worker answers none of its reads), until an
   * operator resumes it or `until` passes. Then waits, up to `drainMs`,
   * for the writes admitted before to end, and says whether they all
   * have. Idempotent: suspending again keeps the first time, takes the
   * new end and scope (and reason, when one is given), and waits again.
   */
  async gateSuspend(
    terms: SuspensionTerms,
    drainMs: number = DRAIN_WAIT_MS,
    client: string | null = null,
  ): Promise<DrainOutcome> {
    this.migrate();
    const { since, until, scope, version } = this.ctx.storage.transactionSync(
      () => {
        const set = setSuspended(this.sql, terms, Date.now());
        return { ...set, version: bumpSuspension(this.sql, client) };
      },
    );
    // Handed to every shard before the drain, so that the writes not yet
    // applied are refused where they land (src/shard/suspensions.ts).
    const shards = await this.pushSuspension();
    // The clock bounds the wait only.
    const deadline = Date.now() + drainMs;
    for (;;) {
      const held = this.ctx.storage.transactionSync(() => {
        lapseTickets(this.sql, Date.now());
        return ticketsHeld(this.sql);
      });
      if (held === 0 || Date.now() >= deadline) {
        return {
          since,
          until,
          scope,
          drained: held === 0,
          inFlight: held,
          version,
          shards,
        };
      }
      // semguard: -typescript/no-await-in-loop -- waits for the writes in flight to end, a few milliseconds at a time
      await new Promise((resolve) => setTimeout(resolve, DRAIN_POLL_MS));
    }
  }

  /**
   * Lifts the suspension. Idempotent. Creates nothing in an object that
   * holds nothing. @returns whether one stood.
   */
  async gateResume(): Promise<boolean> {
    return (await this.gateLift(null)).was;
  }

  /**
   * Lifts the suspension, as `gateResume`, and hands the lifting to every
   * shard (src/shard/suspensions.ts) before it answers, as far as the
   * Directory got (null: it could not be reached; the alarm tries again).
   * Idempotent. Creates nothing in an object that holds nothing.
   */
  async gateLift(client: string | null): Promise<{
    readonly was: boolean;
    readonly shards: SuspensionFanout | null;
  }> {
    if (!this.ready()) {
      return { was: false, shards: null };
    }
    const was = this.ctx.storage.transactionSync(() => {
      const lifted = clearSuspended(this.sql, Date.now());
      bumpSuspension(this.sql, client);
      return lifted;
    });
    return { was, shards: await this.pushSuspension() };
  }

  /**
   * Hands the suspension as it stands now (or its lifting), with its
   * version, to the Directory, which hands it to every shard. Null when
   * there is nothing to hand (no client name known yet: an older Worker's
   * call) or the Directory could not be reached: then the alarm tries
   * again, until it takes it.
   */
  private async pushSuspension(
    onlyIfBehind = false,
  ): Promise<SuspensionFanout | null> {
    const row = suspensionToPush(this.sql, onlyIfBehind);
    if (row === null) {
      return null;
    }
    try {
      const directory = directoryStub(this.env);
      const fanout = await withRetry(() => directory.setClientSuspension(row));
      this.ctx.storage.transactionSync(() => notePushed(this.sql, row.version));
      const pending: number = fanout.pending;
      if (pending > 0) {
        // The Directory's alarm tries those shards again; nothing here.
        log("warn", "client suspension not yet on every shard", { pending });
      }
      return fanout;
    } catch (error) {
      log(
        "warn",
        "client suspension not handed to the directory; retrying",
        errorFields(error),
      );
      await this.ctx.storage.setAlarm(Date.now() + SUSPENSION_PUSH_RETRY_MS);
      return null;
    }
  }

  /** Tries again a hand-over the Directory did not take. Never throws. */
  override async alarm(): Promise<void> {
    if (!this.ready()) {
      return;
    }
    await this.pushSuspension(true);
  }

  /**
   * The client's suspension, if one stands now, or null. Writes nothing
   * but, once an instance, what `reconcile` finds. `client`: its name (a
   * release before it sends none).
   */
  gateSuspension(
    now?: number,
    client: string | null = null,
  ): Suspension | null {
    if (!this.ready(client)) {
      return null;
    }
    return suspensionOf(this.sql, now ?? Date.now());
  }

  /**
   * A page of the activity log, newest first, as `readActivity` filters
   * it. Ends lapsed tickets first (as unknown outcomes), which a repeat
   * finds done: idempotent. Creates nothing in an object that holds
   * nothing.
   */
  gateActivity(query: {
    readonly cursor: number | null;
    readonly limit: number;
    readonly tokenId: string | null;
    readonly grantId: string | null;
    readonly route?: string | null;
    readonly outcome?: ActivityFilter["outcome"];
    readonly since?: number | null;
    readonly now?: number;
  }): ActivityPage {
    if (!this.ready()) {
      return { entries: [], cursor: null };
    }
    const now = query.now ?? Date.now();
    this.ctx.storage.transactionSync(() => {
      lapseTickets(this.sql, now);
      trimActivity(this.sql, now);
    });
    return readActivity(this.sql, query);
  }

  // OAuth records (oauth-records.ts).

  /** Stores an authorization code the client's token approved. */
  oauthSaveCode(code: CodeToSave): void {
    this.migrate();
    this.ctx.storage.transactionSync(() => {
      pruneOAuth(this.sql, Date.now());
      saveStoredCode(this.sql, code);
    });
  }

  /** Redeems a code exactly once (oauth-records.ts `redeemCode`). */
  oauthRedeemCode(asked: {
    readonly hash: string;
    readonly oauthClientId: string;
    readonly redirectUri: string | null;
    readonly challenge: string | null;
    readonly grantId: string;
    readonly tokens: TokensToIssue;
  }): OAuthStep {
    this.migrate();
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => {
      pruneOAuth(this.sql, now);
      return redeemStoredCode(this.sql, asked, now, digestsEqual);
    });
  }

  /** Rotates a refresh token exactly once (oauth-records.ts `refresh`). */
  oauthRefresh(asked: {
    readonly hash: string;
    readonly oauthClientId: string;
    readonly tokens: TokensToIssue;
  }): OAuthStep {
    this.migrate();
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => {
      pruneOAuth(this.sql, now);
      return refreshStored(this.sql, asked, now);
    });
  }

  /** Stores a grant made elsewhere (a legacy KV grant moved here). */
  oauthImportGrant(grant: {
    readonly grantId: string;
    readonly oauthClientId: string;
    readonly record: string;
    readonly tokens: TokensToIssue;
  }): void {
    this.migrate();
    this.ctx.storage.transactionSync(() => {
      pruneOAuth(this.sql, Date.now());
      insertGrant(
        this.sql,
        grant.grantId,
        grant.oauthClientId,
        grant.record,
        grant.tokens,
      );
    });
  }

  /**
   * The grant of a live access token, or null. Writes only the grant's
   * last use, at most once a minute (`lastUsedAt`); nothing in an object
   * that holds nothing.
   */
  oauthAccess(hash: string): string | null {
    if (!this.ready()) {
      return null;
    }
    return this.ctx.storage.transactionSync(() =>
      grantOfAccess(this.sql, hash, Date.now()),
    );
  }

  /** RFC 7009: revokes the grant of a token issued to that client. */
  oauthRevokeToken(hash: string, oauthClientId: string): boolean {
    this.migrate();
    return this.ctx.storage.transactionSync(() =>
      revokeByToken(this.sql, hash, oauthClientId),
    );
  }

  /** The client's live grants, as stored. Writes nothing. */
  oauthGrants(): StoredGrant[] {
    if (!this.ready()) {
      return [];
    }
    return liveGrants(this.sql, Date.now());
  }

  /** Revokes one grant, or every grant (`grantId` null). @returns how many. */
  oauthRevokeGrants(grantId: string | null): number {
    if (!this.ready()) {
      return 0;
    }
    return this.ctx.storage.transactionSync(() =>
      revokeStoredGrants(this.sql, grantId),
    );
  }

  /**
   * Gives back what one reservation counted, in the window it was counted
   * in (a window since ended is left alone: it is over). With a `ref`,
   * gives back what that ref counted, once (idempotent), unless another
   * reservation of the ref was granted on that count meanwhile; without
   * one, not idempotent: call it once.
   */
  release(release: {
    readonly kind: BudgetKind;
    readonly windowStart: number;
    readonly amount: number;
    readonly ref?: string;
  }): void {
    this.migrate();
    this.ctx.storage.transactionSync(() => {
      let amount = release.amount;
      if (release.ref !== undefined) {
        const row = this.sql
          .exec<{ amount: number; shared: number }>(
            "SELECT amount, shared FROM counted WHERE kind = ? AND window_start = ? AND ref = ?",
            release.kind,
            release.windowStart,
            release.ref,
          )
          .toArray()[0];
        // Relied on by another request of the same ref (reserveNow): it
        // stays counted, which errs on the side of the budget.
        if (row === undefined || row.shared !== 0) {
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

  // Minted tokens (src/worker/delegation.ts).

  /**
   * Counts one more live minted token, `id`, if the client holds fewer
   * than `max` (expired ones are dropped first). Synchronous, so two
   * mints at once never both take the last place, which the Worker's
   * read of the KV list (eventually consistent) cannot ensure. An id
   * counted already is granted again: idempotent.
   */
  mintPlace(request: {
    readonly id: string;
    readonly expiresAt: number;
    readonly max: number;
    readonly now: number;
  }): boolean {
    this.migrate();
    return this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM minted WHERE expires_at <= ?", request.now);
      if (
        this.sql.exec("SELECT 1 FROM minted WHERE id = ?", request.id).toArray()
          .length > 0
      ) {
        return true;
      }
      const held =
        this.sql
          .exec<{ n: number }>("SELECT COUNT(*) AS n FROM minted")
          .toArray()[0]?.n ?? 0;
      if (held >= request.max) {
        return false;
      }
      this.sql.exec(
        "INSERT INTO minted (id, expires_at) VALUES (?, ?)",
        request.id,
        request.expiresAt,
      );
      return true;
    });
  }

  /** Gives back the place of one minted token, or of all (`id` null). */
  mintRelease(id: string | null): void {
    if (!this.ready()) {
      return;
    }
    if (id === null) {
      this.sql.exec("DELETE FROM minted");
    } else {
      this.sql.exec("DELETE FROM minted WHERE id = ?", id);
    }
  }

  /** Where each kind's current window stands. Read-only. */
  usage(kinds: readonly BudgetKind[], at?: number): Usage[] {
    this.migrate();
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
