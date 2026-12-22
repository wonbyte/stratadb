/**
 * The base of the Directory (directory.ts): its storage and what every
 * part of it shares. The module comment of directory.ts has the design.
 */

import { FEEDS_MIGRATION_STATEMENTS } from "./feeds-store";
import { SUSPENSIONS_MIGRATION_STATEMENTS } from "./suspensions-store";
import { DurableObject } from "cloudflare:workers";
import { DomainError, unwrap, type Result } from "../core/errors";
import { errorFields, log } from "../core/log";
import { runMigrations, type Migration } from "../core/migrations";
import { ORPHAN_SWEEP_MIGRATION_STATEMENTS } from "./orphan-sweep";
import { SLOT_COUNT } from "../slots/partition";
import { shardStub } from "../cluster/residency";
import { withRetry } from "../core/retry";
import type { Shard } from "../shard/shard";
import {
  INITIAL_SHARD_COUNT,
  initialShardMap,
  SHARD_MAP_KV_KEY,
  encodePlaced,
  slotsByShard,
  type ShardMap,
} from "../cluster/shard-map";
import type { SlotCursor } from "../shard/slot-data";
import {
  publishedSearchOf,
  SEARCH_PREFIXES_KV_KEY,
  type FeedsConfig,
} from "../backup/feeds";

// The name of the one Directory instance, DIRECTORY_NAME, is in shard-map.ts.

/** The stages of one slot move. See the module comment of directory.ts. */
export type MoveState =
  | "pending"
  | "live"
  | "freezing"
  | "frozen"
  | "copying"
  | "committed"
  | "activated"
  | "aborting";

/** One slot move in progress. */
export interface Move {
  readonly slot: number;
  /** Sent with every shard call of this move. */
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly state: MoveState;
  /** Where the copy stands, while `live`, `frozen` or `copying`. */
  readonly cursor: SlotCursor;
  /** The map version that assigns the slot to `to`. Set once committed. */
  readonly commitVersion: number | null;
  /**
   * The fence of the move's current state, sent with every shard call of
   * the step that state starts. See the module comment of directory.ts.
   */
  readonly fence: number;
  /**
   * While aborting: attempts in a row that could not reach the target, by
   * this move or any other aborting move to the same shard.
   */
  readonly abortFailures: number;
  /**
   * For a move of a placement's keys out of the slot (a carve,
   * placements.ts): the placement. Absent for a move of the whole slot.
   */
  readonly placement?: { readonly id: number; readonly prefix: string };
}

/** One placement as the Directory stores it (shard_map.placements). */
export interface StoredPlacement {
  readonly id: number;
  readonly prefix: string;
  readonly shardCount: number;
  /** Per slot, the placement's shard that holds its keys there, or null. */
  readonly slots: readonly (string | null)[];
}

/** The placements column of shard_map. */
export interface StoredPlacements {
  /** The id the next placement gets: ids, and so shard names, never repeat. */
  readonly next: number;
  readonly list: readonly StoredPlacement[];
}

/** What the Directory knows, for operators and tests. */
export interface DirectoryStatus {
  readonly map: ShardMap;
  /** The map version last written to KV. */
  readonly publishedVersion: number;
  readonly moves: readonly Move[];
  /** The promotion in progress, if any. */
  readonly promotion: Promotion | null;
}

/** The stages of a promotion. See {@link Directory.promote}. */
export type PromotionState =
  "fencing" | "activating" | "committing" | "purging";

/** One side of a promotion: a shard and the slots it gives or takes. */
export interface PromotionPart {
  readonly shard: string;
  readonly slots: readonly number[];
  /**
   * For a copy: the restore it was planned from, checked again before it
   * takes over. Absent from a plan stored before this was recorded.
   */
  readonly restoredFrom?: string;
  readonly restoredLsn?: number;
}

/**
 * Restored copies being put into service in place of the shards they were
 * restored from: one copy for one source (`promote`), or a whole restored
 * cluster at once (`promoteCluster`).
 */
export interface Promotion {
  readonly id: string;
  /** The copy, or for a cluster the copies joined with ", ". */
  readonly copy: string;
  /** The source, or for a cluster the sources joined with ", ". */
  readonly source: string;
  /** Every slot that changes hands. */
  readonly slots: readonly number[];
  /** The copies and the slots each takes over. */
  readonly copies: readonly PromotionPart[];
  /** The live shards and the slots each gives up. */
  readonly sources: readonly PromotionPart[];
  /** The map version that hands the slots to the copy. */
  readonly version: number;
  readonly state: PromotionState;
  /** Per slot, the highest commit sequence of any source once fenced. */
  readonly sequences: Readonly<Record<number, number>> | null;
  /** Being abandoned: no copy may take over in it any more. */
  readonly abandoning: boolean;
  /**
   * When it began fencing (ms), for its deadline; null for a row stored
   * by code from before the column.
   */
  readonly fencingSince: number | null;
}

/**
 * Least time between two KV writes of the map during a rebalance, in
 * milliseconds. Workers KV accepts about one write per second to one key.
 */
const MIN_PUBLISH_INTERVAL_MS = 1_100;

/** Delay before the alarm retries after a failed step, in milliseconds. */
export const ALARM_RETRY_DELAY_MS = 2_000;

const DIRECTORY_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "shard map and moves",
    statements: [
      // Exactly one row. `state` is 'assigning' until every shard has been
      // told which slots it owns at bootstrap.
      `CREATE TABLE shard_map (
         id INTEGER PRIMARY KEY CHECK (id = 1),
         version INTEGER NOT NULL,
         slots TEXT NOT NULL,
         state TEXT NOT NULL CHECK (state IN ('assigning', 'ready')),
         published_version INTEGER NOT NULL
       )`,
      `CREATE TABLE moves (
         slot INTEGER PRIMARY KEY,
         from_shard TEXT NOT NULL,
         to_shard TEXT NOT NULL,
         state TEXT NOT NULL
           CHECK (state IN ('pending', 'copying', 'committed', 'activated')),
         cursor TEXT NOT NULL,
         commit_version INTEGER
       )`,
    ],
  },
  {
    version: 2,
    name: "rebalance request",
    statements: [
      // Exactly one row: the most recent rebalance request and the plan it
      // got, so that a retry of the same request gets the same answer.
      `CREATE TABLE rebalance (
         id INTEGER PRIMARY KEY CHECK (id = 1),
         shard_count INTEGER NOT NULL,
         version INTEGER NOT NULL,
         planned_moves INTEGER NOT NULL
       )`,
    ],
  },
  {
    version: 3,
    name: "move ids and the live copy",
    statements: [
      // SQLite cannot change a CHECK constraint in place: rebuild the
      // table. Moves already under way keep their state and get an id
      // derived from their slot; shards with no record of a move id accept
      // it. A pending move has not touched a shard yet, so it takes the
      // live-copy path; a later one finishes the old, fully frozen way.
      `CREATE TABLE moves_v3 (
         slot INTEGER PRIMARY KEY,
         move_id TEXT NOT NULL,
         from_shard TEXT NOT NULL,
         to_shard TEXT NOT NULL,
         state TEXT NOT NULL
           CHECK (state IN ('pending', 'live', 'freezing', 'frozen',
                            'copying', 'committed', 'activated')),
         cursor TEXT NOT NULL,
         commit_version INTEGER
       )`,
      `INSERT INTO moves_v3
         (slot, move_id, from_shard, to_shard, state, cursor, commit_version)
       SELECT slot, 'legacy-' || slot, from_shard, to_shard, state, cursor,
              commit_version
       FROM moves`,
      "DROP TABLE moves",
      "ALTER TABLE moves_v3 RENAME TO moves",
    ],
  },
  {
    version: 4,
    name: "promotion of a restored copy",
    statements: [
      // At most one row: the promotion in progress (see promote()).
      `CREATE TABLE promotion (
         id INTEGER PRIMARY KEY CHECK (id = 1),
         promotion_id TEXT NOT NULL,
         copy TEXT NOT NULL,
         source TEXT NOT NULL,
         slots TEXT NOT NULL,
         version INTEGER NOT NULL,
         state TEXT NOT NULL
           CHECK (state IN ('fencing', 'activating', 'committing', 'purging')),
         sequences TEXT
       )`,
    ],
  },
  {
    version: 5,
    name: "aborting a move",
    statements: [
      // Rebuild to admit the 'aborting' state (see abortMoves()).
      `CREATE TABLE moves_v5 (
         slot INTEGER PRIMARY KEY,
         move_id TEXT NOT NULL,
         from_shard TEXT NOT NULL,
         to_shard TEXT NOT NULL,
         state TEXT NOT NULL
           CHECK (state IN ('pending', 'live', 'freezing', 'frozen',
                            'copying', 'committed', 'activated', 'aborting')),
         cursor TEXT NOT NULL,
         commit_version INTEGER
       )`,
      `INSERT INTO moves_v5
         (slot, move_id, from_shard, to_shard, state, cursor, commit_version)
       SELECT slot, move_id, from_shard, to_shard, state, cursor,
              commit_version
       FROM moves`,
      "DROP TABLE moves",
      "ALTER TABLE moves_v5 RENAME TO moves",
    ],
  },
  {
    version: 6,
    name: "promoting several copies at once",
    statements: [
      // JSON lists of PromotionPart. Null in a row written before this
      // migration, which promoted exactly `copy` in place of `source`.
      "ALTER TABLE promotion ADD COLUMN copies TEXT",
      "ALTER TABLE promotion ADD COLUMN sources TEXT",
    ],
  },
  {
    version: 7,
    name: "where the orphan sweep stands",
    statements: ORPHAN_SWEEP_MIGRATION_STATEMENTS,
  },
  {
    version: 8,
    name: "fences of slot moves",
    statements: [
      // Exactly one row: the last fence handed out (see the module
      // comment). Moves already under way take fence 1: every shard's
      // record starts at 0 (shard migration 18), so their next calls are
      // accepted, and every later state change takes 2 or more. A call a
      // Directory of the previous version left in flight carries no fence
      // and counts as 0, below all of these.
      `CREATE TABLE move_fence (
         id INTEGER PRIMARY KEY CHECK (id = 1),
         last INTEGER NOT NULL
       )`,
      "INSERT INTO move_fence (id, last) VALUES (1, 1)",
      "ALTER TABLE moves ADD COLUMN fence INTEGER NOT NULL DEFAULT 1",
      "ALTER TABLE moves ADD COLUMN abort_failures INTEGER NOT NULL DEFAULT 0",
    ],
  },
  {
    version: 9,
    name: "abandoning a promotion",
    statements: [
      // 1 once the promotion is being abandoned (see abandonPromotion):
      // no copy may take over in it any more.
      "ALTER TABLE promotion ADD COLUMN abandoning INTEGER NOT NULL DEFAULT 0",
    ],
  },
  {
    version: 10,
    name: "rounds of abandoning a promotion",
    statements: [
      // Raised each time abandoning goes from 0 to 1. The copies' ends and
      // reopens carry it, so a late end of a round that was called off is
      // ignored (see abandonPromotion).
      "ALTER TABLE promotion ADD COLUMN abandon_round INTEGER NOT NULL DEFAULT 0",
    ],
  },
  {
    version: 11,
    name: "feed settings: search and push prefixes",
    statements: FEEDS_MIGRATION_STATEMENTS,
  },
  {
    version: 12,
    name: "tenant placements",
    statements: [
      // JSON StoredPlacements; null while no placement was ever made. In
      // the map's row, so that the map and its placements change in one
      // write under one version, and reading the map costs no statement
      // more. Code from before it never names the column.
      "ALTER TABLE shard_map ADD COLUMN placements TEXT",
      // The moves of placements' keys (placements.ts): a table of their
      // own, which code from before placements never reads, so that a
      // rollback cannot take one for a move of a whole slot.
      `CREATE TABLE placement_moves (
         slot INTEGER PRIMARY KEY,
         placement_id INTEGER NOT NULL,
         prefix TEXT NOT NULL,
         move_id TEXT NOT NULL,
         from_shard TEXT NOT NULL,
         to_shard TEXT NOT NULL,
         state TEXT NOT NULL
           CHECK (state IN ('pending', 'live', 'freezing', 'frozen',
                            'committed', 'activated', 'aborting')),
         cursor TEXT NOT NULL,
         commit_version INTEGER,
         fence INTEGER NOT NULL,
         abort_failures INTEGER NOT NULL DEFAULT 0
       )`,
    ],
  },
  {
    version: 13,
    name: "client suspensions handed to shards",
    statements: SUSPENSIONS_MIGRATION_STATEMENTS,
  },
  {
    version: 14,
    name: "when a promotion began fencing",
    statements: [
      // Milliseconds since the epoch, for the fencing deadline
      // (PROMOTION_FENCE_DEADLINE_MS); null in a row from before it, whose
      // deadline counts from when this code first steps it. Code from
      // before it never names the column.
      "ALTER TABLE promotion ADD COLUMN fencing_since INTEGER",
    ],
  },
];

type MapRow = {
  version: number;
  slots: string;
  state: string;
  published_version: number;
  placements: string | null;
};

type MoveRow = {
  slot: number;
  move_id: string;
  from_shard: string;
  to_shard: string;
  state: string;
  cursor: string;
  commit_version: number | null;
  fence: number;
  abort_failures: number;
  placement_id?: number | null;
  prefix?: string | null;
};

const MOVE_STATES: readonly MoveState[] = [
  "pending",
  "live",
  "freezing",
  "frozen",
  "copying",
  "committed",
  "activated",
  "aborting",
];

function toMove(row: MoveRow): Move {
  const state = MOVE_STATES.find((candidate) => candidate === row.state);
  if (state === undefined) {
    // Unreachable: the CHECK constraint only admits these states.
    throw new Error(`move of slot ${row.slot} has unknown state ${row.state}`);
  }
  return {
    slot: row.slot,
    id: row.move_id,
    from: row.from_shard,
    to: row.to_shard,
    state,
    // Written only by this class, always from a SlotCursor.
    cursor: JSON.parse(row.cursor) as SlotCursor,
    commitVersion: row.commit_version,
    fence: row.fence,
    abortFailures: row.abort_failures,
    ...(row.placement_id === undefined ||
    row.placement_id === null ||
    row.prefix === undefined ||
    row.prefix === null
      ? {}
      : { placement: { id: row.placement_id, prefix: row.prefix } }),
  };
}

/** The columns of a move, in both move tables. */
const MOVE_COLUMNS = `slot, move_id, from_shard, to_shard, state, cursor,
                commit_version, fence, abort_failures`;

/** Reads the placements column (written only by writePlacements). */
function parseStoredPlacements(json: string | null): StoredPlacements {
  return json === null
    ? { next: 1, list: [] }
    : (JSON.parse(json) as StoredPlacements);
}

/**
 * The base of the Directory Durable Object, one class in a chain:
 * DirectoryStore (this: storage, the shard map, publishing it to KV, shard
 * calls) -> DirectoryMoves (moves.ts: rebalancing and slot moves) ->
 * DirectoryPromotions (promotions.ts: promotion of restored copies) ->
 * Directory (directory.ts: the alarm and the orphan sweep). The chain
 * keeps one object with one RPC surface, every public method callable on
 * a Directory stub, while each area of it is a class and a file of its
 * own. Only Directory is bound (cloudflare.config.ts).
 */
export abstract class DirectoryStore extends DurableObject<Cloudflare.Env> {
  protected readonly sql: SqlStorage;

  /**
   * When this instance last wrote the map to KV. In memory only, for
   * throttling: losing it on eviction just allows one early write.
   */
  private lastPublishAt = 0;

  /**
   * The KV write of the map under way, if any: one at a time, so that an
   * older map's write never lands after a newer one's (KV keeps the last
   * write, and published_version would then claim the newer). In memory
   * only.
   */
  private publishing: Promise<void> | null = null;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    runMigrations(ctx.storage, DIRECTORY_MIGRATIONS);
  }

  /**
   * Returns the authoritative shard map, creating and distributing version
   * 1 on the very first call.
   *
   * Bootstrap is safe to run more than once and concurrently: the map row
   * is created by a synchronous check-then-insert, and telling a shard its
   * initial slots is idempotent (see `assignSlots` in slots/ownership.ts).
   */
  async getMap(): Promise<ShardMap> {
    if (this.sql.exec("SELECT 1 FROM shard_map").toArray().length === 0) {
      // Check and insert are synchronous, so only one caller creates it.
      this.sql.exec(
        `INSERT INTO shard_map (id, version, slots, state, published_version)
         VALUES (1, 1, ?, 'assigning', 0)`,
        JSON.stringify(initialShardMap(INITIAL_SHARD_COUNT).slots),
      );
    }
    if (this.readMapRow().state === "assigning") {
      await this.assignInitialSlots();
    }
    return this.readMap();
  }

  /** Reports the map, the published version and all moves in progress. */
  async status(): Promise<DirectoryStatus> {
    const map = await this.getMap();
    return {
      map,
      publishedVersion: this.readMapRow().published_version,
      moves: this.readMoves(),
      promotion: this.readPromotion(),
    };
  }

  // Bootstrap

  private async assignInitialSlots(): Promise<void> {
    const map = this.readMap();
    await Promise.all(
      [...slotsByShard(map)].map(([shard, slots]) =>
        withRetry(() => this.shard(shard).assignSlots(slots, map.version)),
      ),
    );
    // Compare-and-set: harmless if a concurrent bootstrap got here first.
    this.sql.exec(
      "UPDATE shard_map SET state = 'ready' WHERE state = 'assigning'",
    );
    // Best effort. If KV is unavailable the alarm publishes later; until
    // then Workers simply ask the Directory.
    try {
      await this.publishIfBehind();
    } catch (error) {
      log("warn", "initial shard map publish failed", errorFields(error));
      await this.ctx.storage.setAlarm(Date.now() + ALARM_RETRY_DELAY_MS);
    }
  }

  protected readPromotion(): Promotion | null {
    const row = this.sql
      .exec<{
        promotion_id: string;
        copy: string;
        source: string;
        slots: string;
        version: number;
        state: PromotionState;
        sequences: string | null;
        copies: string | null;
        sources: string | null;
        abandoning: number;
        fencing_since: number | null;
      }>(
        `SELECT promotion_id, copy, source, slots, version, state, sequences,
                copies, sources, abandoning, fencing_since
         FROM promotion`,
      )
      .toArray()[0];
    if (row === undefined) {
      return null;
    }
    // Written only by this class, from the types below.
    const slots = JSON.parse(row.slots) as number[];
    return {
      id: row.promotion_id,
      copy: row.copy,
      source: row.source,
      slots,
      copies:
        row.copies === null
          ? [{ shard: row.copy, slots }]
          : (JSON.parse(row.copies) as PromotionPart[]),
      sources:
        row.sources === null
          ? [{ shard: row.source, slots }]
          : (JSON.parse(row.sources) as PromotionPart[]),
      version: row.version,
      state: row.state,
      sequences:
        row.sequences === null
          ? null
          : (JSON.parse(row.sequences) as Record<number, number>),
      abandoning: row.abandoning === 1,
      fencingSince: row.fencing_since,
    };
  }

  // KV publishing

  /**
   * Publishes during a rebalance, as a courtesy that shortens the time
   * Workers spend being bounced off old owners. It must never hold the
   * rebalance up: KV allows about one write per second to a key, small
   * slot moves finish faster than that, and KV may be unavailable. So it is
   * throttled, and a failure is logged and ignored. The idle step publishes
   * the final map in any case.
   */
  protected async publishOpportunistically(): Promise<void> {
    // Date.now() is used for throttling only, never for ordering.
    if (Date.now() - this.lastPublishAt < MIN_PUBLISH_INTERVAL_MS) {
      return;
    }
    try {
      await this.publishIfBehind();
    } catch (error) {
      log("warn", "shard map publish failed; will retry", errorFields(error));
    }
  }

  /**
   * Writes the map to KV if KV has an older version. KV is a routing hint
   * only (it is eventually consistent), so this never gates correctness.
   * @returns whether a write happened.
   */
  protected async publishIfBehind(): Promise<boolean> {
    // One write at a time: wait for the one under way, then look again,
    // since the map may have changed while it was written.
    while (this.publishing !== null) {
      // semguard: -typescript/no-await-in-loop -- publishes are serialised: each waits for the write before it
      await this.publishing.catch(() => undefined);
    }
    const map = this.readMap();
    if (this.readMapRow().published_version >= map.version) {
      return false;
    }
    this.lastPublishAt = Date.now();
    const write = this.env.SHARD_MAP.put(
      SHARD_MAP_KV_KEY,
      JSON.stringify(map),
    ).then(() => {
      // MAX: published_version never goes back.
      this.sql.exec(
        "UPDATE shard_map SET published_version = MAX(published_version, ?)",
        map.version,
      );
    });
    this.publishing = write;
    try {
      await write;
    } finally {
      if (this.publishing === write) {
        this.publishing = null;
      }
    }
    // A change made while this one was written is published too.
    await this.publishIfBehind();
    return true;
  }

  /**
   * Writes the search prefixes of `config` to KV (SEARCH_PREFIXES_KV_KEY),
   * for Workers to refuse a search no index covers without asking every
   * shard (src/worker/search-coverage.ts). A hint like the map: a failure
   * is logged, and a Worker that reads an old record still asks the
   * shards at least every SEARCH_REFUSAL_TTL_MS, so it serves a newly
   * indexed prefix within that time whatever the record says.
   */
  protected async publishSearchPrefixes(config: FeedsConfig): Promise<void> {
    try {
      await this.env.SHARD_MAP.put(
        SEARCH_PREFIXES_KV_KEY,
        JSON.stringify(publishedSearchOf(config)),
      );
    } catch (error) {
      log("warn", "search prefixes publish failed", errorFields(error));
    }
  }

  // Storage and RPC helpers

  private readMapRow(): MapRow {
    return this.sql
      .exec<MapRow>(
        "SELECT version, slots, state, published_version, placements FROM shard_map",
      )
      .one();
  }

  protected readMap(): ShardMap {
    const row = this.readMapRow();
    // Written only by this class, always as a string array of SLOT_COUNT.
    const slots = JSON.parse(row.slots) as string[];
    if (slots.length !== SLOT_COUNT) {
      throw new Error("stored shard map has the wrong number of slots");
    }
    const placements = parseStoredPlacements(row.placements).list;
    return placements.length === 0
      ? { version: row.version, slots }
      : {
          version: row.version,
          slots,
          placements: placements.map(
            ({ id, prefix, shardCount, slots: placed }) => ({
              id,
              prefix,
              shards: shardCount,
              placed: encodePlaced((slot) => (placed[slot] ?? null) !== null),
            }),
          ),
        };
  }

  /**
   * Whether any placement holds keys of some slot: what promotions refuse
   * (promotions.ts), as the copies of a shard would not carry its
   * placement restrictions.
   */
  protected hasPlacedSlots(): boolean {
    return this.readPlacements().list.some((placement) =>
      placement.slots.some((owner) => owner !== null),
    );
  }

  /** The stored placements (none: an empty list). */
  protected readPlacements(): StoredPlacements {
    return parseStoredPlacements(this.readMapRow().placements);
  }

  /**
   * Writes the placements and a new map version, in the caller's
   * transaction: every change of a placement is a change of the map, so
   * that Workers' caches learn of it as of any other.
   * Refused while a promotion runs: it planned the map version it will
   * write, and a version taken here would pass for its own commit (review:
   * the promotion then ended with its copies outside the map).
   * @returns the new map version.
   * @throws DomainError `rebalance_in_progress` during a promotion.
   */
  protected writePlacements(placements: StoredPlacements): number {
    if (this.readPromotion() !== null) {
      throw new DomainError(
        "rebalance_in_progress",
        "a promotion of a restored copy is in progress: change placements once it has ended",
      );
    }
    const version = this.readMapRow().version + 1;
    this.sql.exec(
      "UPDATE shard_map SET version = ?, placements = ?",
      version,
      JSON.stringify(placements),
    );
    return version;
  }

  /**
   * Every move in progress, of whole slots (`moves`) and of placements'
   * keys (`placement_moves`, placements.ts), ordered by slot: at most one
   * per slot, as the two never run together.
   */
  protected readMoves(): Move[] {
    return this.sql
      .exec<MoveRow>(
        `SELECT ${MOVE_COLUMNS}, NULL AS placement_id, NULL AS prefix FROM moves
         UNION ALL
         SELECT ${MOVE_COLUMNS}, placement_id, prefix FROM placement_moves
         ORDER BY slot`,
      )
      .toArray()
      .map(toMove);
  }

  /** The move of a placement's keys of `slot`, if any. */
  protected readPlacementMove(slot: number): Move | undefined {
    const row = this.sql
      .exec<MoveRow>(
        `SELECT ${MOVE_COLUMNS}, placement_id, prefix FROM placement_moves
         WHERE slot = ?`,
        slot,
      )
      .toArray()[0];
    return row === undefined ? undefined : toMove(row);
  }

  protected readMove(slot: number): Move | undefined {
    const row = this.sql
      .exec<MoveRow>(
        `SELECT slot, move_id, from_shard, to_shard, state, cursor,
                commit_version, fence, abort_failures
         FROM moves WHERE slot = ?`,
        slot,
      )
      .toArray()[0];
    return row === undefined ? undefined : toMove(row);
  }

  /** A fresh stub per call: a stub may be broken after an exception. */
  protected shard(name: string): DurableObjectStub<Shard> {
    return shardStub(this.env, name);
  }

  /**
   * Calls an idempotent shard method with the shared retry policy and
   * unwraps its Result. A domain failure here means the shard's state does
   * not match the Directory's; it is thrown so the step is retried and the
   * mismatch shows up in the logs.
   */
  protected async callShard<T>(
    name: string,
    call: (shard: DurableObjectStub<Shard>) => Promise<Result<T>>,
  ): Promise<T> {
    return unwrap(await withRetry(() => call(this.shard(name))));
  }
}
