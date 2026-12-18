/**
 * The kill switch on the shards: each shard keeps its own copy of the
 * clients' suspensions and refuses a suspended client's writes inside
 * the write's own transaction (THREAT-MODEL.md, I45, I63).
 *
 * Where it comes from. An operator suspends a client in its Budget object
 * (src/budget/gate.ts), which hands the suspension, with a version of its
 * own, to the Directory (src/directory/suspensions.ts), which keeps the
 * one record of every client's and hands it to every shard: the shards of
 * the map and of placements, the targets of moves and carves, the copies
 * of a promotion. A shard keeps the newest version of each client's it
 * was given (`applyRows`): a lifted suspension stays as a row with no
 * scope, so that an older suspension handed late cannot come back.
 *
 * Whose writes. The client a write is attributed to (`by`, THREAT-MODEL.md
 * I28): set by the Worker from the authenticated caller (`ctx.client`),
 * never from anything the caller sends; a minted token's, an OAuth or
 * OIDC caller's writes are their client's. "default" (API_TOKEN) and
 * "admin" are never suspended. A write with no `by` (an older Worker)
 * passes: the Worker's own gate still stands in front of it.
 *
 * What it costs. Nothing per write: the table is read once into memory
 * when the object starts, and read again after each change. A Durable
 * Object runs one event at a time, and the check runs inside the write's
 * synchronous transaction, so it sees every change handed in before the
 * write began and none can land between the check and the write.
 */

import { DomainError } from "../core/errors";

/** What a suspension stops (the Budget's scope); null: lifted. */
export type ShardSuspensionScope = "all" | "writes" | null;

/** One client's suspension as the Budget numbered it. */
export interface ClientSuspensionRow {
  readonly client: string;
  /** The Budget's version: a newer one replaces an older, never the reverse. */
  readonly version: number;
  /** When it was suspended (epoch ms); null when lifted. */
  readonly since: number | null;
  /** When it ends by itself (epoch ms); null: when an operator resumes it. */
  readonly until: number | null;
  /** Null: lifted (a resume, or the client was deleted). */
  readonly scope: ShardSuspensionScope;
}

/** What `applyClientSuspensions` answers. */
export interface AppliedSuspensions {
  /** Rows that replaced an older version here. */
  readonly applied: number;
  /**
   * Prepared parts and transfer legs of `countFor` that wait for their
   * coordinator's decision here: prepared before the suspension arrived,
   * they commit if their coordinator decided so (I45). 0 without
   * `countFor`.
   */
  readonly inDoubt: number;
  /**
   * The Directory's numbering of its rows (its `gen`) this shard holds
   * every row up to: what the Directory hands it next starts there. A
   * shard whose storage was wiped (a discarded copy) answers 0, so the
   * Directory hands it every row again.
   */
  readonly held: number;
}

/** Which of the Directory's rows a hand-over carries: those after `from`, up to `to`. */
export interface SuspensionSpan {
  readonly from: number;
  readonly to: number;
}

/** The most rows one hand-over carries. */
export const MAX_SUSPENSION_ROWS = 1_000;

/** Expand-only: a new table, which code from before it never reads. */
export const SHARD_SUSPENSIONS_MIGRATION_STATEMENTS: readonly string[] = [
  `CREATE TABLE client_suspensions (
     client TEXT PRIMARY KEY,
     version INTEGER NOT NULL,
     since INTEGER,
     until INTEGER,
     scope TEXT CHECK (scope IS NULL OR scope IN ('all', 'writes'))
   ) WITHOUT ROWID`,
  `CREATE TABLE suspension_held (
     id INTEGER PRIMARY KEY CHECK (id = 1),
     gen INTEGER NOT NULL
   )`,
];

/**
 * Notes that the shard now holds the Directory's rows up to `span.to`,
 * if it held every row up to `span.from` (so that nothing between is
 * missing). @returns what it holds. Run in the hand-over's transaction.
 */
export function noteHeld(sql: SqlStorage, span: unknown): number {
  const held =
    sql
      .exec<{ gen: number }>("SELECT gen FROM suspension_held WHERE id = 1")
      .toArray()[0]?.gen ?? 0;
  if (span === null || span === undefined) {
    return held;
  }
  const s = span as Partial<SuspensionSpan>;
  if (
    typeof s.from !== "number" ||
    typeof s.to !== "number" ||
    !Number.isSafeInteger(s.from) ||
    !Number.isSafeInteger(s.to) ||
    s.from < 0 ||
    s.to < s.from
  ) {
    throw new DomainError("invalid_request", "malformed suspensions");
  }
  if (held < s.from || s.to <= held) {
    return held;
  }
  sql.exec(
    `INSERT INTO suspension_held (id, gen) VALUES (1, ?)
     ON CONFLICT (id) DO UPDATE SET gen = excluded.gen`,
    s.to,
  );
  return s.to;
}

/** The clients whose suspensions a shard holds: client -> until (null: none). */
export type SuspendedWriters = ReadonlyMap<string, number | null>;

/** Reads the standing (not lifted) suspensions into memory. */
export function loadSuspendedWriters(sql: SqlStorage): SuspendedWriters {
  const map = new Map<string, number | null>();
  for (const row of sql
    .exec<{
      client: string;
      until: number | null;
    }>("SELECT client, until FROM client_suspensions WHERE scope IS NOT NULL")
    .toArray()) {
    map.set(row.client, row.until);
  }
  return map;
}

/** Whether `by`'s writes are refused at `now`. */
export function writerSuspended(
  writers: SuspendedWriters,
  by: string | null | undefined,
  now: number,
): boolean {
  if (by === null || by === undefined || !writers.has(by)) {
    return false;
  }
  const until = writers.get(by) ?? null;
  // The clock decides only whether it still stands, as the Budget's does.
  return until === null || until > now;
}

/**
 * What a suspended client is told when its request did nothing; the
 * Worker's gate (src/worker/gate.ts `suspendedError`) says the same.
 */
export const SUSPENDED_MESSAGE =
  "an operator suspended this client: nothing was done, and nothing will be until an operator resumes it or the suspension ends (GET /whoami says when)";

/** The refusal of a suspended client's write, as the Worker's gate words it. */
export function suspendedWrite(): DomainError {
  return new DomainError("client_suspended", SUSPENDED_MESSAGE);
}

function isValidRow(row: unknown): row is ClientSuspensionRow {
  if (typeof row !== "object" || row === null) {
    return false;
  }
  const r = row as Record<string, unknown>;
  const time = (value: unknown): boolean =>
    value === null ||
    (typeof value === "number" && Number.isSafeInteger(value));
  return (
    typeof r["client"] === "string" &&
    r["client"].length > 0 &&
    r["client"].length <= 64 &&
    typeof r["version"] === "number" &&
    Number.isSafeInteger(r["version"]) &&
    r["version"] > 0 &&
    time(r["since"]) &&
    time(r["until"]) &&
    (r["scope"] === null || r["scope"] === "all" || r["scope"] === "writes")
  );
}

/**
 * Keeps each row whose version is newer than the one held. Synchronous:
 * run inside the caller's transaction. Idempotent.
 * @throws DomainError `invalid_request` for a malformed hand-over.
 */
export function applyRows(sql: SqlStorage, rows: unknown): number {
  if (!Array.isArray(rows) || rows.length > MAX_SUSPENSION_ROWS) {
    throw new DomainError("invalid_request", "malformed suspensions");
  }
  let applied = 0;
  for (const row of rows) {
    if (!isValidRow(row)) {
      throw new DomainError("invalid_request", "malformed suspensions");
    }
    const { rowsWritten } = sql.exec(
      `INSERT INTO client_suspensions (client, version, since, until, scope)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (client) DO UPDATE SET
         version = excluded.version, since = excluded.since,
         until = excluded.until, scope = excluded.scope
       WHERE excluded.version > client_suspensions.version`,
      row.client,
      row.version,
      row.since,
      row.until,
      row.scope,
    );
    if (rowsWritten > 0) {
      applied += 1;
    }
  }
  return applied;
}

/**
 * The prepared parts and transfer legs of `client` here that wait for a
 * decision. Both tables hold only undecided ones, a handful at most.
 */
export function inDoubtOf(sql: SqlStorage, client: string): number {
  return sql
    .exec<{ n: number }>(
      `SELECT (SELECT COUNT(*) FROM kv_parts WHERE written_by = ?)
            + (SELECT COUNT(*) FROM holds WHERE written_by = ?) AS n`,
      client,
      client,
    )
    .one().n;
}
