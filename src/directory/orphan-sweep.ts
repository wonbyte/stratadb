/**
 * The orphan sweep: finds the R2 objects of large values that no version
 * references and puts them in a shard's trash.
 *
 * How orphans arise (large-values.ts, specs/large-values.spock): a write
 * uploads its value to `blobs/<id>` before it asks the key's shard to
 * commit. A Worker that dies in between, a request that gives up after
 * outcomes it cannot know, or one refused after a retry (an earlier attempt
 * may have been applied) leaves an object that no version refers to and
 * that nothing else would delete. So does a promotion, which empties the
 * old shard without trashing anything: the values it took in after the
 * copy's restore point are dropped, their objects with them.
 *
 * Where it runs: in the Directory, driven by the Worker's Cron Trigger
 * (`scheduled` in index.ts) or by POST /admin/orphan-sweep. The Directory
 * is the one place that knows every shard of the map and whether slots
 * are changing hands, which the verdict needs (below).
 *
 * How it decides "unreferenced". Object ids are random, so nothing in a
 * name says which shard could refer to it: every shard of the map is asked
 * about a page of ids at once (`Shard.objectsInUse`, an indexed lookup per
 * id, kv.ts blobIdInUse). An object is in use when a version refers to it
 * (any version the shard keeps: current, superseded or expired but not yet
 * collected, in any slot it holds rows for), when it waits in the shard's
 * trash, or when a shard the shard handed its slots to in a promotion
 * needs it (its heirs, asked in turn). The answers of different shards
 * come at different moments; they still make one consistent verdict
 * because
 *  - an object old enough to be considered can gain no new reference
 *    (next point), so a reference can only move: from a version to the
 *    same shard's trash (garbage collection, one transaction), or to
 *    another shard with a slot (a move, or a promotion);
 *  - slots change hands only through the Directory: the sweep does
 *    nothing while a move or a promotion is under way, and throws a page's
 *    answers away when the map version changed while it asked. A slot's
 *    old owner deletes its rows only after the map version that hands the
 *    slot on, so no reference can slip from a shard not yet asked to one
 *    already asked.
 *
 * The age guard. Only objects uploaded at least ORPHAN_MIN_AGE_MS (a day)
 * ago are considered. Every upload is committed, if at all, by the request
 * that made it: a client's retry under the same Idempotency-Key uploads an
 * object of its own (and deletes it on a replay), a key restore copies the
 * bytes to a new object, and nothing else ever writes a reference. One
 * request's attempts take seconds (callOwner: at most MAX_ROUTING_ATTEMPTS
 * routes of DEFAULT_RETRY_POLICY's 4 attempts with backoff under a second,
 * plus a few seconds of lock waits). A day is thousands of times that, and
 * equal to the longest idempotency record (CLIENT_KEY_RETENTION_MS), so no
 * attempt of a request can still be on its way to a shard, and no replay
 * window is open, when the sweep looks at its object.
 *
 * Into the trash, not deleted. An orphan goes to the trash of a shard of
 * the map (the owner of the slot its id hashes to, to spread the work) and
 * waits out BLOB_GRACE_MS there like the object of a collected version,
 * then that shard's alarm deletes it. The grace period is longer than the
 * backups reach back (BACKUP_RETENTION_MS), and nothing references the
 * object now, so by the time it is deleted no restorable point can refer
 * to it either: the same argument that lets collected values go. A shard
 * checks once more, in the transaction that trashes, that it does not use
 * the object itself; an object already in a trash counts as in use and is
 * left where it is, so sweeping twice changes nothing.
 *
 * Bounded and resumable. A pass lists `blobs/` in key order, a page of
 * ORPHAN_SWEEP_PAGE_SIZE objects at a time. One run does at most
 * ORPHAN_SWEEP_PAGES_PER_RUN pages and stops after ORPHAN_SWEEP_RUN_BUDGET_MS;
 * the last key looked at is saved after each page, and the next run
 * carries on after it (a key, not R2's cursor, which may not stay valid).
 * A finished pass is followed by the next one ORPHAN_SWEEP_INTERVAL_MS
 * later (or at once, from the admin route).
 *
 * Switches. The sweep does nothing while the runtime configuration
 * (config.ts) has `readOnly` on, or `orphanSweepEnabled` off.
 */

import type { RuntimeConfig } from "../core/config";
import { errorFields, log } from "../core/log";
import type { Migration } from "../core/migrations";
import { BLOB_KEY_PREFIX, blobSize } from "../kv/large-values";

/**
 * How old an object must be before the sweep considers it, in
 * milliseconds. See the module comment for why a day.
 */
export const ORPHAN_MIN_AGE_MS = 24 * 60 * 60 * 1_000;

/** Objects listed, and asked about, at a time. R2 lists at most 1,000. */
export const ORPHAN_SWEEP_PAGE_SIZE = 1_000;

/** Pages one run sweeps at most. */
export const ORPHAN_SWEEP_PAGES_PER_RUN = 10;

/** A run starts no new page after this long, in milliseconds. */
export const ORPHAN_SWEEP_RUN_BUDGET_MS = 30_000;

/** Time from the end of one pass to the start of the next, in milliseconds. */
export const ORPHAN_SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1_000;

/**
 * How much one run may do. Smaller values may be asked for (tests do);
 * larger ones are cut down to the defaults.
 */
export interface SweepLimits {
  readonly pageSize: number;
  readonly pagesPerRun: number;
}

function boundedLimits(asked: Partial<SweepLimits>): SweepLimits {
  const bound = (value: number | undefined, max: number): number =>
    value !== undefined && Number.isSafeInteger(value) && value >= 1
      ? Math.min(value, max)
      : max;
  return {
    pageSize: bound(asked.pageSize, ORPHAN_SWEEP_PAGE_SIZE),
    pagesPerRun: bound(asked.pagesPerRun, ORPHAN_SWEEP_PAGES_PER_RUN),
  };
}

/** Directory migration 7: where the sweep stands. One row. */
export const ORPHAN_SWEEP_MIGRATION_STATEMENTS: Migration["statements"] = [
  // pass_started_at NULL: no pass under way. `after`: the last object key
  // the pass looked at, NULL before its first page. `counts`, `last_pass`
  // and `last_run` are JSON (OrphanSweepCounts and the reports below).
  `CREATE TABLE orphan_sweep (
     id INTEGER PRIMARY KEY CHECK (id = 1),
     pass_started_at INTEGER,
     after TEXT,
     next_pass_at INTEGER NOT NULL,
     counts TEXT NOT NULL,
     last_pass TEXT,
     last_run TEXT
   )`,
  `INSERT INTO orphan_sweep (id, next_pass_at, counts) VALUES (1, 0, '{}')`,
];

/** What the sweep has seen and done. */
export interface OrphanSweepCounts {
  /** Pages listed. */
  readonly pages: number;
  /** Objects listed. */
  readonly scanned: number;
  /** Listed objects younger than ORPHAN_MIN_AGE_MS, left alone. */
  readonly young: number;
  /** Old enough, but some shard uses them. */
  readonly referenced: number;
  /** Put in a shard's trash. */
  readonly trashed: number;
  /** The bytes of those. */
  readonly trashedBytes: number;
}

const NO_COUNTS: OrphanSweepCounts = {
  pages: 0,
  scanned: 0,
  young: 0,
  referenced: 0,
  trashed: 0,
  trashedBytes: 0,
};

/** The counts in stored JSON; a missing or odd field counts as 0. */
function countsIn(stored: unknown): OrphanSweepCounts {
  const fields: Record<string, unknown> =
    typeof stored === "object" && stored !== null ? { ...stored } : {};
  const count = (name: keyof OrphanSweepCounts): number => {
    const value = fields[name];
    return typeof value === "number" ? value : 0;
  };
  return {
    pages: count("pages"),
    scanned: count("scanned"),
    young: count("young"),
    referenced: count("referenced"),
    trashed: count("trashed"),
    trashedBytes: count("trashedBytes"),
  };
}

/** A time in stored JSON. */
function timeIn(stored: unknown, name: string): number {
  const value: unknown =
    typeof stored === "object" && stored !== null
      ? Object.entries(stored).find(([field]) => field === name)?.[1]
      : undefined;
  return typeof value === "number" ? value : 0;
}

const OUTCOMES: readonly OrphanSweepOutcome[] = [
  "swept",
  "pass_finished",
  "idle",
  "read_only",
  "disabled",
  "busy",
  "waiting_for_moves",
  "failed",
];

function passIn(text: string): OrphanSweepPass {
  const stored: unknown = JSON.parse(text);
  return {
    startedAt: timeIn(stored, "startedAt"),
    finishedAt: timeIn(stored, "finishedAt"),
    ...countsIn(stored),
  };
}

function runIn(text: string): OrphanSweepRun {
  const stored: unknown = JSON.parse(text);
  const outcome =
    typeof stored === "object" && stored !== null && "outcome" in stored
      ? OUTCOMES.find((candidate) => candidate === stored.outcome)
      : undefined;
  return {
    outcome: outcome ?? "failed",
    at: timeIn(stored, "at"),
    ...countsIn(stored),
  };
}

function addCounts(
  a: OrphanSweepCounts,
  b: OrphanSweepCounts,
): OrphanSweepCounts {
  return {
    pages: a.pages + b.pages,
    scanned: a.scanned + b.scanned,
    young: a.young + b.young,
    referenced: a.referenced + b.referenced,
    trashed: a.trashed + b.trashed,
    trashedBytes: a.trashedBytes + b.trashedBytes,
  };
}

/**
 * How a run ended:
 *  - `swept`: it did its share of pages; the pass goes on next run;
 *  - `pass_finished`: it reached the end of the listing;
 *  - `idle`: no pass is due yet;
 *  - `read_only`, `disabled`: switched off (config.ts);
 *  - `busy`: another run is under way in the Directory;
 *  - `waiting_for_moves`: slots are changing hands; the page is done again
 *    once they have;
 *  - `failed`: a call failed (logged); the page is done again next run.
 */
export type OrphanSweepOutcome =
  | "swept"
  | "pass_finished"
  | "idle"
  | "read_only"
  | "disabled"
  | "busy"
  | "waiting_for_moves"
  | "failed";

/** One run. */
export interface OrphanSweepRun extends OrphanSweepCounts {
  readonly outcome: OrphanSweepOutcome;
  readonly at: number;
}

/** The report of a run turned away because another is under way. */
export function busyRun(at: number): OrphanSweepRun {
  return { outcome: "busy", at, ...NO_COUNTS };
}

/** A finished pass. */
export interface OrphanSweepPass extends OrphanSweepCounts {
  readonly startedAt: number;
  readonly finishedAt: number;
}

/** Where the sweep stands, for GET /admin/orphan-sweep. */
export interface OrphanSweepStatus {
  /** When the pass under way started; null between passes. */
  readonly passStartedAt: number | null;
  /** What the pass under way has done so far. */
  readonly current: OrphanSweepCounts | null;
  /** Whether the pass under way has gone past its first page. */
  readonly resumed: boolean;
  /** When the next pass is due, between passes. */
  readonly nextPassAt: number | null;
  readonly lastPass: OrphanSweepPass | null;
  readonly lastRun: OrphanSweepRun | null;
  /** Objects younger than this are never touched. */
  readonly minAgeMs: number;
}

/** The shard map as the sweep sees it at one moment. */
export interface SweepFence {
  readonly version: number;
  /** Whether a slot move or a promotion is under way. */
  readonly changing: boolean;
  /** Every shard of the map. */
  readonly shards: readonly string[];
  /** The shard whose trash takes an orphan with this id. */
  readonly trashOf: (id: string) => string;
}

/** What the sweep needs from the Directory. */
export interface SweepCluster {
  /** Synchronous: read in one step, with no await. */
  readonly fence: () => SweepFence;
  /** Shard.objectsInUse on one shard. */
  readonly objectsInUse: (
    shard: string,
    ids: readonly string[],
  ) => Promise<readonly string[]>;
  /** Shard.trashOrphans on one shard: the references it trashed. */
  readonly trashOrphans: (
    shard: string,
    refs: readonly string[],
  ) => Promise<readonly string[]>;
}

type SweepRow = {
  pass_started_at: number | null;
  after: string | null;
  next_pass_at: number;
  counts: string;
  last_pass: string | null;
  last_run: string | null;
};

function readRow(sql: SqlStorage): SweepRow {
  return sql
    .exec<SweepRow>(
      `SELECT pass_started_at, after, next_pass_at, counts, last_pass, last_run
       FROM orphan_sweep`,
    )
    .one();
}

/** Reads where the sweep stands. */
export function orphanSweepStatus(sql: SqlStorage): OrphanSweepStatus {
  const row = readRow(sql);
  const underWay = row.pass_started_at !== null;
  return {
    passStartedAt: row.pass_started_at,
    current: underWay ? countsIn(JSON.parse(row.counts)) : null,
    resumed: underWay && row.after !== null,
    nextPassAt: underWay ? null : row.next_pass_at,
    lastPass: row.last_pass === null ? null : passIn(row.last_pass),
    lastRun: row.last_run === null ? null : runIn(row.last_run),
    minAgeMs: ORPHAN_MIN_AGE_MS,
  };
}

/** What one page found. */
interface PageResult {
  readonly counts: OrphanSweepCounts;
  /** The last key listed; null for an empty page. */
  readonly last: string | null;
  readonly truncated: boolean;
}

/** The fence moved while the page was asked about. */
class FenceMoved extends Error {}

/**
 * Sweeps one page of `blobs/` after `after`: lists it, asks every shard
 * about the objects old enough, and trashes those nobody uses.
 * @throws FenceMoved when slots changed hands meanwhile; nothing was
 *   trashed and the page is to be done again.
 */
async function sweepPage(
  bucket: R2Bucket,
  cluster: SweepCluster,
  after: string | null,
  now: number,
  pageSize: number,
): Promise<PageResult> {
  const before = cluster.fence();
  if (before.changing) {
    throw new FenceMoved();
  }
  const page = await bucket.list({
    prefix: BLOB_KEY_PREFIX,
    limit: pageSize,
    ...(after === null ? {} : { startAfter: after }),
  });
  const cutoff = now - ORPHAN_MIN_AGE_MS;
  const old = page.objects.filter(
    (object) => object.uploaded.getTime() <= cutoff,
  );
  const ids = old.map((object) => object.key.slice(BLOB_KEY_PREFIX.length));
  const used = new Set(
    ids.length === 0
      ? []
      : (
          await Promise.all(
            before.shards.map((shard) => cluster.objectsInUse(shard, ids)),
          )
        ).flat(),
  );
  // The verdict holds only if no slot changed hands while the shards
  // answered (see the module comment).
  const afterwards = cluster.fence();
  if (afterwards.changing || afterwards.version !== before.version) {
    throw new FenceMoved();
  }
  // A reference reads `<size>:<id>` (large-values.ts).
  const byShard = new Map<string, string[]>();
  for (const object of old) {
    const id = object.key.slice(BLOB_KEY_PREFIX.length);
    if (!used.has(id)) {
      const shard = afterwards.trashOf(id);
      let mine = byShard.get(shard);
      if (mine === undefined) {
        mine = [];
        byShard.set(shard, mine);
      }
      mine.push(`${object.size}:${id}`);
    }
  }
  const refs = (
    await Promise.all(
      [...byShard].map(([shard, mine]) => cluster.trashOrphans(shard, mine)),
    )
  ).flat();
  const trashed = refs.length;
  const trashedBytes = refs.reduce((sum, ref) => sum + blobSize(ref), 0);
  return {
    counts: {
      pages: 1,
      scanned: page.objects.length,
      young: page.objects.length - old.length,
      referenced: old.length - trashed,
      trashed,
      trashedBytes,
    },
    last: page.objects.at(-1)?.key ?? null,
    truncated: page.truncated,
  };
}

/**
 * One bounded run of the sweep: starts a pass when one is due (or when
 * `force`), then sweeps pages until the pass ends or the run's share is
 * done, saving its place after every page. Never throws; a failure is
 * logged and reported, and the next run repeats the page.
 *
 * The caller (the Directory) makes sure only one run is under way.
 */
export async function runOrphanSweep(
  sql: SqlStorage,
  bucket: R2Bucket,
  cluster: SweepCluster,
  config: RuntimeConfig,
  force: boolean,
  asked: Partial<SweepLimits> = {},
): Promise<OrphanSweepRun> {
  const limits = boundedLimits(asked);
  const startedAt = Date.now();
  const finish = (
    outcome: OrphanSweepOutcome,
    counts: OrphanSweepCounts = NO_COUNTS,
  ): OrphanSweepRun => {
    const report: OrphanSweepRun = { outcome, at: startedAt, ...counts };
    sql.exec("UPDATE orphan_sweep SET last_run = ?", JSON.stringify(report));
    log(outcome === "failed" ? "warn" : "info", "orphan sweep run", {
      prefix: BLOB_KEY_PREFIX,
      // semguard: -log-fields-flat -- an OrphanSweepRun: an outcome, a time and counts
      ...report,
    });
    return report;
  };
  if (config.readOnly) {
    return finish("read_only");
  }
  if (!config.orphanSweepEnabled) {
    return finish("disabled");
  }
  let row = readRow(sql);
  if (row.pass_started_at === null) {
    if (!force && startedAt < row.next_pass_at) {
      return finish("idle");
    }
    sql.exec(
      `UPDATE orphan_sweep
       SET pass_started_at = ?, after = NULL, counts = ?`,
      startedAt,
      JSON.stringify(NO_COUNTS),
    );
    row = readRow(sql);
  }
  const passStartedAt = row.pass_started_at ?? startedAt;
  let after = row.after;
  let pass = countsIn(JSON.parse(row.counts));
  let run = NO_COUNTS;
  try {
    for (let pages = 0; pages < limits.pagesPerRun; pages++) {
      if (pages > 0 && Date.now() - startedAt >= ORPHAN_SWEEP_RUN_BUDGET_MS) {
        break;
      }
      // semguard: -typescript/no-await-in-loop -- each page starts after the previous page's last object, and a run stops at its time budget
      const page = await sweepPage(
        bucket,
        cluster,
        after,
        Date.now(),
        limits.pageSize,
      );
      run = addCounts(run, page.counts);
      pass = addCounts(pass, page.counts);
      after = page.last ?? after;
      if (!page.truncated) {
        const finished: OrphanSweepPass = {
          startedAt: passStartedAt,
          finishedAt: Date.now(),
          ...pass,
        };
        sql.exec(
          `UPDATE orphan_sweep
           SET pass_started_at = NULL, after = NULL, counts = '{}',
               next_pass_at = ?, last_pass = ?`,
          finished.finishedAt + ORPHAN_SWEEP_INTERVAL_MS,
          JSON.stringify(finished),
        );
        log("info", "orphan sweep pass finished", {
          prefix: BLOB_KEY_PREFIX,
          // semguard: -log-fields-flat -- an OrphanSweepPass: two times and counts
          ...finished,
        });
        return finish("pass_finished", run);
      }
      sql.exec(
        "UPDATE orphan_sweep SET after = ?, counts = ?",
        after,
        JSON.stringify(pass),
      );
    }
    return finish("swept", run);
  } catch (error) {
    if (error instanceof FenceMoved) {
      return finish("waiting_for_moves", run);
    }
    log("error", "orphan sweep failed", errorFields(error));
    return finish("failed", run);
  }
}
