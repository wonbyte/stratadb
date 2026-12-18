/**
 * The client's gate and its activity log, kept in the client's Budget
 * object (budget.ts) beside its budget counters: one object per client,
 * strongly consistent, in the deployment's jurisdiction.
 *
 * Suspension. An operator suspends a client (`POST
 * /admin/clients/<name>/suspend`); from then on the object admits none of
 * its writes. The writes of a client on the exact path (one with a write
 * budget, or `policy.exactSuspension`) are admitted here before they are
 * routed (src/worker/gate.ts), so the flag is seen by the very next one,
 * wherever it comes from: no cache sits between the two. Every other
 * client's Worker reads the flag through a per-isolate cache, at most
 * every 10 seconds, and records its writes here after the fact
 * (`recordEntry`). A suspension
 * stops everything the client does (`scope: "all"`) or only its writes
 * (`"writes"`), and lasts until an operator resumes the client, or until
 * the time it was given (`until`), when it ends by itself: the clock
 * decides only whether it still stands, never an order. Each change of
 * it bumps a version per client (`suspension_push`), and the object hands
 * the newest one to the Directory, which hands it to every shard, before
 * `suspend` or `resume` answers; the shards refuse the client's writes
 * themselves (src/shard/suspensions.ts, I63). A hand-over that fails is
 * retried from the object's alarm.
 *
 * Tickets. An admitted write holds a ticket until the Worker reports how it
 * ended (`finishTicket`). `suspend` sets the flag, then waits (up to
 * `DRAIN_WAIT_MS`) until no ticket is held: when it answers `drained:
 * true`, every write admitted before the suspension has ended, so no write
 * of the client lands after it returns (THREAT-MODEL.md, I45). A ticket
 * the Worker never finishes (its isolate died) lapses after
 * `TICKET_LEASE_MS`.
 *
 * Activity. A finished ticket becomes one entry of the log, as does a write
 * recorded after the fact; a lapsed ticket becomes an entry with an
 * unknown outcome, never a made-up one. A finished write with no
 * Idempotency-Key that repeats the newest entry (same route, method,
 * status, error code, credential, minted token and grant: a lease renewal,
 * an empty claim) is counted into it (`count`, `lastAt`) instead of
 * taking an entry of its own, so polling does not push the rest out. An
 * entry
 * holds only what `ActivityFacts` lists: fixed route names and methods,
 * statuses and error codes, ids the service or the caller generated (the
 * request id, the caller's own `x-request-id`, a minted token's id, an
 * OAuth grant's id), a `logRef` of the Idempotency-Key and a count of
 * keys: never a path, key, prefix, value or account id (G1, I46). The log
 * keeps the newest `ACTIVITY_MAX_ENTRIES` entries of at most
 * `ACTIVITY_MAX_AGE_MS`; it is ordered by its own sequence, never by the
 * clock.
 */

import type { SuspensionFanout } from "../directory/suspensions";
import type { ClientSuspensionRow } from "../shard/suspensions";

/** What the Worker knows of a write when it is admitted (no key, no path). */
export interface ActivityFacts {
  /** The route's fixed metrics name (`routeNameOf`), never the path. */
  readonly route: string;
  readonly method: string;
  /** The request id the Worker generated. */
  readonly requestId: string;
  /** The caller's own `x-request-id`, when well formed. */
  readonly clientRequestId: string | null;
  /** `logRef` of a valid Idempotency-Key; null when none was sent. */
  readonly idempotencyKeyRef: string | null;
  /** The kind of credential (`CredentialKind`). */
  readonly auth: string;
  /** A minted token's id (not a secret), for a minted token's write. */
  readonly tokenId: string | null;
  /** An OAuth grant's id (not a secret), for an OAuth caller's write. */
  readonly grantId: string | null;
  /** How many keys the request names, where its path alone says. */
  readonly keys: number | null;
}

/** One entry of the activity log. */
export interface ActivityEntry extends ActivityFacts {
  /** Its place in the log: increasing, never reused. */
  readonly seq: number;
  /** When it was admitted, by the object's clock (epoch ms). */
  readonly at: number;
  /** When its outcome was recorded; null for an unknown outcome. */
  readonly finishedAt: number | null;
  /** The HTTP status answered; null when the outcome is unknown. */
  readonly status: number | null;
  /** The error code answered, if any. */
  readonly error: string | null;
  /** "done": the status is what was answered; "unknown": never reported. */
  readonly outcome: "done" | "unknown";
  /** How many like writes in a row it stands for (1 but for repeats). */
  readonly count: number;
  /** When the last of them was admitted (`at` for a single write). */
  readonly lastAt: number;
}

/** A page of the log, newest first. */
export interface ActivityPage {
  readonly entries: ActivityEntry[];
  /** Pass back as `cursor` for older entries; null at the end. */
  readonly cursor: string | null;
}

/** What a suspension stops: every request, or only writes. */
export type SuspensionScope = "all" | "writes";

/** What an operator suspends a client with. */
export interface SuspensionTerms {
  /** For operators only; null when none was given. */
  readonly reason: string | null;
  /** When it ends by itself (epoch ms); null: when an operator resumes it. */
  readonly until: number | null;
  readonly scope: SuspensionScope;
}

/** A client's suspension. */
export interface Suspension extends SuspensionTerms {
  /** When it was suspended (epoch ms). */
  readonly since: number;
}

/** How a write's admission went. */
export type Admission =
  | {
      readonly admitted: true;
      readonly ticket: number;
      /** The write budget reserved, when one was asked for. */
      readonly windowStart: number | null;
    }
  | {
      readonly admitted: false;
      /** Set when the client is suspended: since when, until when, what. */
      readonly suspendedSince: number | null;
      readonly suspendedUntil?: number | null;
      readonly suspendedScope?: SuspensionScope;
      /** Set when the write budget is used up: when it resets. */
      readonly resetAt: number | null;
    };

/** What `suspend` answers. */
export interface DrainOutcome {
  readonly since: number;
  readonly until: number | null;
  readonly scope: SuspensionScope;
  /** Whether no admitted write was still running when it answered. */
  readonly drained: boolean;
  /** Writes admitted before the suspension and still running. */
  readonly inFlight: number;
  /**
   * The suspension's version (`suspension_push`): every change of it takes
   * a new one. Absent from an older object.
   */
  readonly version?: number;
  /**
   * How far its hand-over to the shards got (src/directory/suspensions.ts):
   * null when the Directory could not be reached (the object's alarm tries
   * again), or no client name was given (an older Worker). Absent from an
   * older object.
   */
  readonly shards?: SuspensionFanout | null;
}

/** What `POST /admin/clients/<name>/suspend` answers (src/worker/gate.ts). */
export interface SuspendOutcome extends DrainOutcome {
  /** How far the hand-over to the shards got (see DrainOutcome). */
  readonly shards: SuspensionFanout | null;
  /** Whether the client's writes are admitted here (the exact path). */
  readonly exact: boolean;
  /**
   * When no write of the client is running any more, as far as the
   * service can tell: now when `drained`; else, on the exact path, null;
   * else now plus the isolates' cache time and the longest write.
   */
  readonly effectiveBy: number | null;
}

/** The most entries one client's log keeps. */
export const ACTIVITY_MAX_ENTRIES = 10_000;
/** The oldest entry kept, in milliseconds (30 days). */
export const ACTIVITY_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1_000;
/** How long a ticket is held without news before it lapses. */
export const TICKET_LEASE_MS = 60_000;
/** How long `suspend` waits for admitted writes to end. */
export const DRAIN_WAIT_MS = 10_000;
/** The longest reason an operator may give, in characters. */
export const MAX_SUSPEND_REASON_LENGTH = 500;
/** The longest suspension with an end, in milliseconds (a year). */
export const MAX_SUSPENSION_MS = 365 * 24 * 60 * 60 * 1_000;
/** The most entries one page holds. */
export const MAX_ACTIVITY_PAGE = 100;

/** The migration that adds these tables (budget.ts MIGRATIONS). */
export const GATE_STATEMENTS: readonly string[] = [
  `CREATE TABLE suspension (
     id INTEGER PRIMARY KEY CHECK (id = 1),
     since INTEGER NOT NULL,
     reason TEXT,
     until INTEGER,
     scope TEXT NOT NULL DEFAULT 'all' CHECK (scope IN ('all', 'writes'))
   )`,
  `CREATE TABLE gate_counters (
     name TEXT PRIMARY KEY,
     value INTEGER NOT NULL
   ) WITHOUT ROWID`,
  `CREATE TABLE tickets (
     ticket INTEGER PRIMARY KEY,
     admitted_at INTEGER NOT NULL,
     lease_until INTEGER NOT NULL,
     facts TEXT NOT NULL
   )`,
  `CREATE TABLE activity (
     seq INTEGER PRIMARY KEY,
     at INTEGER NOT NULL,
     finished_at INTEGER,
     status INTEGER,
     error TEXT,
     token_id TEXT,
     grant_id TEXT,
     facts TEXT NOT NULL,
     count INTEGER NOT NULL DEFAULT 1,
     last_at INTEGER
   )`,
  "CREATE INDEX activity_token ON activity (token_id, seq)",
  "CREATE INDEX activity_grant ON activity (grant_id, seq)",
  // Trimming by age and lapsing tickets read these, not the whole table.
  "CREATE INDEX activity_at ON activity (at)",
  "CREATE INDEX tickets_lease ON tickets (lease_until)",
];

/**
 * The suspension's hand-over to the shards (src/shard/suspensions.ts): the
 * client's name (the object does not know it otherwise), the version of
 * the suspension as it stands (each change takes the next), and the
 * newest version the Directory took.
 */
export const SUSPENSION_PUSH_STATEMENTS: readonly string[] = [
  `CREATE TABLE suspension_push (
     id INTEGER PRIMARY KEY CHECK (id = 1),
     client TEXT,
     version INTEGER NOT NULL,
     pushed INTEGER NOT NULL DEFAULT 0,
     state TEXT NOT NULL DEFAULT ''
   )`,
];

/** The suspension as stored, as one string: '' when none stands. */
function suspensionState(sql: SqlStorage): string {
  const row = sql
    .exec<{
      since: number;
      until: number | null;
      scope: string;
    }>("SELECT since, until, scope FROM suspension WHERE id = 1")
    .toArray()[0];
  return row === undefined ? "" : `${row.since}|${row.until}|${row.scope}`;
}

/**
 * A change of the suspension (set or lifted): the next version, and the
 * client's name when given. Run in the change's own transaction.
 */
export function bumpSuspension(sql: SqlStorage, client: string | null): number {
  return sql
    .exec<{ version: number }>(
      `INSERT INTO suspension_push (id, client, version, state)
       VALUES (1, ?, 1, ?)
       ON CONFLICT (id) DO UPDATE SET
         version = version + 1, client = COALESCE(excluded.client, client),
         state = excluded.state
       RETURNING version`,
      client,
      suspensionState(sql),
    )
    .one().version;
}

/**
 * A change the last version handed over does not stand for: one made by
 * code that hands nothing over (a release before the shards' check, after
 * a rollback: its resume would leave the shards refusing, its suspend
 * leave them open), or an end that passed and was cleared. Bumps the
 * version, so that the alarm hands the suspension as it stands to the
 * shards. `client`: the name, when the caller knows it (without one, a
 * change can be handed over only if an earlier version named it).
 * @returns whether it did. Run in a transaction.
 */
export function reconcileSuspension(
  sql: SqlStorage,
  client: string | null,
): boolean {
  const push = sql
    .exec<{
      client: string | null;
      state: string;
    }>("SELECT client, state FROM suspension_push WHERE id = 1")
    .toArray()[0];
  const state = suspensionState(sql);
  // Nothing was ever handed over: only a standing suspension (set by a
  // release before the shards' check) needs handing, and only once the
  // client's name is known.
  const behind = push === undefined ? state !== "" : push.state !== state;
  if (!behind || (client === null && (push?.client ?? null) === null)) {
    return false;
  }
  bumpSuspension(sql, client);
  return true;
}

/**
 * The suspension as it stands, with its version, to hand to the shards;
 * null when no client name is known yet, or (`onlyIfBehind`) when the
 * Directory took this version already.
 */
export function suspensionToPush(
  sql: SqlStorage,
  onlyIfBehind: boolean,
): ClientSuspensionRow | null {
  const push = sql
    .exec<{
      client: string | null;
      version: number;
      pushed: number;
    }>("SELECT client, version, pushed FROM suspension_push WHERE id = 1")
    .toArray()[0];
  if (
    push === undefined ||
    push.client === null ||
    (onlyIfBehind && push.pushed >= push.version)
  ) {
    return null;
  }
  // The row as stored, even one whose end has passed: a shard decides by
  // the same clock whether it still stands (`stands`).
  const row = sql
    .exec<{
      since: number;
      until: number | null;
      scope: string;
    }>("SELECT since, until, scope FROM suspension WHERE id = 1")
    .toArray()[0];
  return row === undefined
    ? {
        client: push.client,
        version: push.version,
        since: null,
        until: null,
        scope: null,
      }
    : {
        client: push.client,
        version: push.version,
        since: row.since,
        until: row.until,
        scope: row.scope === "writes" ? "writes" : "all",
      };
}

/** Notes that the Directory took `version`. */
export function notePushed(sql: SqlStorage, version: number): void {
  sql.exec(
    "UPDATE suspension_push SET pushed = MAX(pushed, ?) WHERE id = 1",
    version,
  );
}

/** The next value of a counter: 1, 2, 3... never reused. */
function next(sql: SqlStorage, name: "ticket" | "seq"): number {
  const row = sql
    .exec<{ value: number }>(
      `INSERT INTO gate_counters (name, value) VALUES (?, 1)
       ON CONFLICT (name) DO UPDATE SET value = value + 1
       RETURNING value`,
      name,
    )
    .one();
  return row.value;
}

/** Whether a suspension still stands at `now`. */
export function stands(
  suspension: { readonly until: number | null },
  now: number,
): boolean {
  return suspension.until === null || suspension.until > now;
}

/** The client's suspension standing at `now`, or null. */
export function suspensionOf(sql: SqlStorage, now: number): Suspension | null {
  const row = sql
    .exec<{
      since: number;
      reason: string | null;
      until: number | null;
      scope: string;
    }>("SELECT since, reason, until, scope FROM suspension WHERE id = 1")
    .toArray()[0];
  if (row === undefined) {
    return null;
  }
  const suspension: Suspension = {
    since: row.since,
    reason: row.reason,
    until: row.until,
    scope: row.scope === "writes" ? "writes" : "all",
  };
  return stands(suspension, now) ? suspension : null;
}

/**
 * Suspends the client on these terms. If it is suspended already, its
 * first suspension's time stands, the end and scope given replace the
 * earlier ones, and so does a reason given; one that has ended is
 * replaced whole.
 * @returns the suspension as it now stands.
 */
export function setSuspended(
  sql: SqlStorage,
  terms: SuspensionTerms,
  now: number,
): Suspension {
  sql.exec(
    "DELETE FROM suspension WHERE id = 1 AND until IS NOT NULL AND until <= ?",
    now,
  );
  const row = sql
    .exec<{ since: number; reason: string | null }>(
      `INSERT INTO suspension (id, since, reason, until, scope) VALUES (1, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         reason = COALESCE(excluded.reason, reason),
         until = excluded.until,
         scope = excluded.scope
       RETURNING since, reason`,
      now,
      terms.reason,
      terms.until,
      terms.scope,
    )
    .one();
  return {
    since: row.since,
    reason: row.reason,
    until: terms.until,
    scope: terms.scope,
  };
}

/** Lifts the suspension. @returns whether one stood. */
export function clearSuspended(sql: SqlStorage, now: number): boolean {
  const removed = sql
    .exec<{
      until: number | null;
    }>("DELETE FROM suspension WHERE id = 1 RETURNING until")
    .toArray()[0];
  return removed !== undefined && stands(removed, now);
}

/** How many admitted writes are still running. */
export function ticketsHeld(sql: SqlStorage): number {
  return sql
    .exec<{ held: number }>("SELECT COUNT(*) AS held FROM tickets")
    .one().held;
}

/** Takes a ticket for an admitted write. */
export function takeTicket(
  sql: SqlStorage,
  facts: ActivityFacts,
  now: number,
): number {
  const ticket = next(sql, "ticket");
  sql.exec(
    "INSERT INTO tickets (ticket, admitted_at, lease_until, facts) VALUES (?, ?, ?, ?)",
    ticket,
    now,
    now + TICKET_LEASE_MS,
    JSON.stringify(factsOnly(facts)),
  );
  return ticket;
}

/**
 * Only the fields `ActivityFacts` lists, whatever else the object handed
 * in carries: an entry never stores more than they say.
 */
function factsOnly(facts: ActivityFacts): ActivityFacts {
  const text = (value: unknown, max: number): string | null =>
    typeof value === "string" ? value.slice(0, max) : null;
  return {
    route: text(facts.route, 64) ?? "other",
    method: text(facts.method, 16) ?? "",
    requestId: text(facts.requestId, 64) ?? "",
    clientRequestId: text(facts.clientRequestId, 64),
    idempotencyKeyRef: text(facts.idempotencyKeyRef, 16),
    auth: text(facts.auth, 32) ?? "",
    tokenId: text(facts.tokenId, 32),
    grantId: text(facts.grantId, 32),
    keys:
      typeof facts.keys === "number" && Number.isSafeInteger(facts.keys)
        ? facts.keys
        : null,
  };
}

/** Appends one entry for a ticket's write, and trims the log. */
function append(
  sql: SqlStorage,
  admittedAt: number,
  factsJson: string,
  outcome: { status: number; error: string | null } | null,
  now: number,
): void {
  const facts = JSON.parse(factsJson) as ActivityFacts;
  if (outcome !== null && facts.idempotencyKeyRef === null) {
    const newest = sql
      .exec<{
        seq: number;
        finished_at: number | null;
        status: number | null;
        error: string | null;
        facts: string;
      }>(
        "SELECT seq, finished_at, status, error, facts FROM activity ORDER BY seq DESC LIMIT 1",
      )
      .toArray()[0];
    if (
      newest !== undefined &&
      newest.finished_at !== null &&
      newest.status === outcome.status &&
      newest.error === outcome.error &&
      repeats(JSON.parse(newest.facts) as ActivityFacts, facts)
    ) {
      sql.exec(
        `UPDATE activity SET count = count + 1, last_at = MAX(COALESCE(last_at, at), ?),
           finished_at = ? WHERE seq = ?`,
        admittedAt,
        now,
        newest.seq,
      );
      return;
    }
  }
  const seq = next(sql, "seq");
  sql.exec(
    `INSERT INTO activity (seq, at, finished_at, status, error, token_id, grant_id, facts)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    seq,
    admittedAt,
    outcome === null ? null : now,
    outcome?.status ?? null,
    outcome?.error ?? null,
    facts.tokenId,
    facts.grantId,
    factsJson,
  );
  sql.exec("DELETE FROM activity WHERE seq <= ?", seq - ACTIVITY_MAX_ENTRIES);
}

/** Whether a write repeats an entry: the same kind of request, by the same caller. */
function repeats(entry: ActivityFacts, write: ActivityFacts): boolean {
  return (
    entry.idempotencyKeyRef === null &&
    entry.route === write.route &&
    entry.method === write.method &&
    entry.auth === write.auth &&
    entry.tokenId === write.tokenId &&
    entry.grantId === write.grantId
  );
}

/**
 * Records a write that took no ticket (the Worker's path for a client
 * without a write budget), as one entry, or counted into the newest.
 * Not idempotent: sent once, and lost if it does not arrive.
 */
export function recordEntry(
  sql: SqlStorage,
  facts: ActivityFacts,
  admittedAt: number,
  outcome: { status: number; error: string | null },
  now: number,
): void {
  append(
    sql,
    admittedAt,
    JSON.stringify(factsOnly(facts)),
    outcomeOnly(outcome),
    now,
  );
  trimActivity(sql, now);
}

/** Only a status and a known-length code of what the Worker reports. */
function outcomeOnly(outcome: { status: number; error: string | null }): {
  status: number;
  error: string | null;
} {
  return {
    status: Number.isSafeInteger(outcome.status) ? outcome.status : 0,
    error:
      typeof outcome.error === "string" ? outcome.error.slice(0, 64) : null,
  };
}

/** Trims entries older than the log keeps. */
export function trimActivity(sql: SqlStorage, now: number): void {
  sql.exec("DELETE FROM activity WHERE at < ?", now - ACTIVITY_MAX_AGE_MS);
}

/**
 * Ends a ticket with the write's outcome, as one entry of the log.
 * @returns false when the ticket was not held (finished before, or lapsed:
 *   its entry then says the outcome is unknown, and stays so).
 */
export function finishTicket(
  sql: SqlStorage,
  ticket: number,
  outcome: { status: number; error: string | null },
  now: number,
): boolean {
  const row = sql
    .exec<{
      admitted_at: number;
      facts: string;
    }>(
      "DELETE FROM tickets WHERE ticket = ? RETURNING admitted_at, facts",
      ticket,
    )
    .toArray()[0];
  if (row === undefined) {
    return false;
  }
  append(sql, row.admitted_at, row.facts, outcomeOnly(outcome), now);
  trimActivity(sql, now);
  return true;
}

/** Ends every ticket whose lease has passed, as an unknown outcome. */
export function lapseTickets(sql: SqlStorage, now: number): number {
  const lapsed = sql
    .exec<{
      ticket: number;
      admitted_at: number;
      facts: string;
    }>(
      "DELETE FROM tickets WHERE lease_until <= ? RETURNING ticket, admitted_at, facts",
      now,
    )
    .toArray()
    // In the order they were admitted: by ticket, never by the clock.
    .sort((a, b) => a.ticket - b.ticket);
  for (const row of lapsed) {
    append(sql, row.admitted_at, row.facts, null, now);
  }
  if (lapsed.length > 0) {
    trimActivity(sql, now);
  }
  return lapsed.length;
}

/** The operator's filters of a log (all optional). */
export interface ActivityFilter {
  /** A route's fixed name: entries of that route only. */
  readonly route: string | null;
  /** "ok" (below 400), "failed" (400 or above), "unknown" (never reported). */
  readonly outcome: "ok" | "failed" | "unknown" | null;
  /** Entries admitted at or after this time (epoch ms) only. */
  readonly since: number | null;
}

/**
 * A page of the log, newest first: of one token's or grant's entries if
 * named, and only those the filters keep. The time filter selects; the
 * order is the log's own sequence.
 */
export function readActivity(
  sql: SqlStorage,
  query: {
    readonly cursor: number | null;
    readonly limit: number;
    readonly tokenId: string | null;
    readonly grantId: string | null;
  } & Partial<ActivityFilter>,
): ActivityPage {
  const route = query.route ?? null;
  const outcome = query.outcome ?? null;
  const limit = Math.max(1, Math.min(MAX_ACTIVITY_PAGE, query.limit));
  const before = query.cursor ?? Number.MAX_SAFE_INTEGER;
  const rows = sql
    .exec<{
      seq: number;
      at: number;
      finished_at: number | null;
      status: number | null;
      error: string | null;
      facts: string;
      count: number;
      last_at: number | null;
    }>(
      `SELECT seq, at, finished_at, status, error, facts, count, last_at FROM activity
       WHERE seq < ?
         AND (? IS NULL OR token_id = ?)
         AND (? IS NULL OR grant_id = ?)
         AND (? IS NULL OR json_extract(facts, '$.route') = ?)
         AND (? IS NULL OR at >= ?)
         AND (? IS NULL
           OR (? = 'unknown' AND finished_at IS NULL)
           OR (? = 'ok' AND finished_at IS NOT NULL AND status < 400)
           OR (? = 'failed' AND finished_at IS NOT NULL AND status >= 400))
       ORDER BY seq DESC LIMIT ?`,
      before,
      query.tokenId,
      query.tokenId,
      query.grantId,
      query.grantId,
      route,
      route,
      query.since ?? null,
      query.since ?? null,
      outcome,
      outcome,
      outcome,
      outcome,
      limit,
    )
    .toArray();
  const entries = rows.map((row): ActivityEntry => {
    const facts = factsOnly(JSON.parse(row.facts) as ActivityFacts);
    return {
      seq: row.seq,
      at: row.at,
      ...facts,
      finishedAt: row.finished_at,
      status: row.status,
      error: row.error,
      outcome: row.finished_at === null ? "unknown" : "done",
      count: row.count,
      lastAt: row.last_at ?? row.at,
    };
  });
  const last = entries[entries.length - 1];
  return {
    entries,
    cursor:
      entries.length === limit && last !== undefined ? String(last.seq) : null,
  };
}
