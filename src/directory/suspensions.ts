/**
 * The clients' suspensions on the shards (src/shard/suspensions.ts): the
 * Directory keeps the one record of every client's suspension a Budget
 * handed it, and hands it to every shard that holds or is about to hold
 * data, which then refuses that client's writes in the write's own
 * transaction (THREAT-MODEL.md, I45, I63). One class of the Directory's
 * chain (see directory.ts).
 *
 * Who gets them, and when (as the feed settings, feeds.ts)
 *  A change is handed at once to every shard of the map and of every
 *  placement (`allShards`), every target of a slot move or a carve, every
 *  copy of a promotion, as far as they answer. A shard that does not is
 *  tried again from the Directory's alarm, about every
 *  SUSPENSION_SYNC_RETRY_MS, until it has them (`syncSuspensions`, which
 *  never throws). Before a move, a carve or a promotion takes its next
 *  step, its target or its copies must have them
 *  (`requireSuspensionsAt`, which throws like a failed step): a shard
 *  refuses a suspended client's writes from the moment it serves a slot,
 *  and a restored copy, which starts with none, has them before it is
 *  promoted. The record lives per shard, not per slot: nothing moves
 *  with a slot, and nothing is lost by a move, a carve, a promotion or a
 *  restore.
 *
 * Until a shard has them, the Worker's gate (src/worker/gate.ts) is what
 * stops the client's writes there, as before: so the guarantee is never
 * weaker than the gate's.
 *
 * Order. Each row carries the Budget's version; the Directory keeps a row
 * only if newer than the one it has, and so does every shard, so that a
 * resume and a suspension handed in the wrong order end as the Budget
 * ordered them. A lifted suspension stays as a row with no scope (one per
 * client ever suspended).
 *
 * Off by default: until a client is suspended this reads one row and
 * calls nobody.
 */

import {
  allShards,
  INITIAL_SHARD_COUNT,
  initialShardMap,
} from "../cluster/shard-map";
import { unwrap, type Result } from "../core/errors";
import { errorFields, log } from "../core/log";
import type {
  AppliedSuspensions,
  ClientSuspensionRow,
  SuspensionSpan,
} from "../shard/suspensions";
import { DirectoryFeeds } from "./feeds";

/** How long before shards that missed a suspension are tried again. */
export const SUSPENSION_SYNC_RETRY_MS = 10_000;
/** How long the alarm waits for the shards it hands the suspensions to. */
export const SUSPENSION_SYNC_DEADLINE_MS = 5_000;
/**
 * How long an operator's suspend or resume waits for one shard (with its
 * retries): a shard slower than that counts as pending, and the alarm
 * reaches it, so one dead shard does not hold up the answer.
 */
export const SUSPENSION_HAND_DEADLINE_MS = 5_000;

/** Rows handed to a shard in one call (below MAX_SUSPENSION_ROWS). */
const SUSPENSION_PAGE = 500;

/** What handing the suspensions to the shards did. */
export interface SuspensionFanout {
  /** Shards that hold, or are about to hold, data. */
  readonly shards: number;
  /** Shards that hold the newest suspensions now. */
  readonly reached: number;
  /** Shards that did not answer: tried again from the alarm. */
  readonly pending: number;
  /**
   * The client's prepared parts and transfer legs waiting for their
   * coordinator's decision, on the shards reached: prepared before the
   * suspension got there, they commit if so decided (I45).
   */
  readonly inDoubt: number;
}

interface StoredRow extends ClientSuspensionRow {
  readonly gen: number;
}

export abstract class DirectorySuspensions extends DirectoryFeeds {
  /**
   * Keeps a client's suspension (or its lifting) if its version is newer
   * than the one held, then hands what each shard has not had to every
   * shard, and says how far it got and how many of the client's prepared
   * parts wait for a decision. Idempotent: the same row again hands
   * nothing new and counts again. Never throws for a shard that does not
   * answer: the alarm tries it again.
   */
  async setClientSuspension(
    row: ClientSuspensionRow,
  ): Promise<SuspensionFanout> {
    this.ctx.storage.transactionSync(() => {
      const gen =
        this.sql
          .exec<{
            gen: number | null;
          }>("SELECT MAX(gen) AS gen FROM client_suspensions")
          .one().gen ?? 0;
      this.sql.exec(
        `INSERT INTO client_suspensions (client, version, since, until, scope, gen)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (client) DO UPDATE SET
           version = excluded.version, since = excluded.since,
           until = excluded.until, scope = excluded.scope, gen = excluded.gen
         WHERE excluded.version > client_suspensions.version`,
        row.client,
        row.version,
        row.since,
        row.until,
        row.scope,
        gen + 1,
      );
    });
    return this.syncSuspensions(false, row.client);
  }

  /** Every client's suspension as held here, for operators and tests. */
  clientSuspensions(): ClientSuspensionRow[] {
    return this.rowsAfter(0).map(({ gen: _gen, ...row }) => row);
  }

  /**
   * Hands every shard the rows it has not had. `countFor`: the operator's
   * call, which asks every shard (those up to date too) how many of that
   * client's parts are in doubt; the alarm's (`fromAlarm`) asks only the
   * shards behind, one try each within SUSPENSION_SYNC_DEADLINE_MS. Never
   * throws; sets the alarm again when a shard did not answer.
   */
  async syncSuspensions(
    fromAlarm = false,
    countFor: string | null = null,
  ): Promise<SuspensionFanout> {
    const newest = this.newestGen();
    if (newest === 0) {
      return { shards: 0, reached: 0, pending: 0, inDoubt: 0 };
    }
    const shards = this.suspensionTargets();
    const asked = shards.filter(
      (shard) => countFor !== null || this.genAt(shard) < newest,
    );
    const giveUp = this.suspensionHandGiveUp();
    const answers = await Promise.all(
      asked.map((shard) =>
        (fromAlarm
          ? this.handSuspensions(shard, countFor, true)
          : this.withinDeadline(
              this.handSuspensions(shard, countFor, false),
              this.suspensionHandDeadlineMs(),
              giveUp,
            )
        ).catch((error: unknown) => {
          log(
            "warn",
            "client suspensions not handed to a shard",
            errorFields(error),
          );
          return null;
        }),
      ),
    );
    const pending: number = answers.filter((answer) => answer === null).length;
    if (pending > 0) {
      log("warn", "client suspensions not handed to every shard; retrying", {
        pending,
      });
      if (!fromAlarm && (await this.ctx.storage.getAlarm()) === null) {
        await this.ctx.storage.setAlarm(Date.now() + SUSPENSION_SYNC_RETRY_MS);
      }
    }
    return {
      shards: shards.length,
      reached: shards.length - pending,
      pending,
      inDoubt: answers.reduce((sum, answer) => sum + (answer?.inDoubt ?? 0), 0),
    };
  }

  /**
   * Makes sure `shards` have the suspensions before a step that makes them
   * serve: a move's or a carve's target, a promotion's copies.
   * @throws when one cannot be reached, as the step itself would.
   */
  protected override async requireSuspensionsAt(
    shards: readonly string[],
    ask = false,
  ): Promise<void> {
    const newest = this.newestGen();
    if (newest === 0) {
      return;
    }
    // `ask`: a promotion's copies, whose storage may have been wiped
    // since they were handed the rows (a discarded copy restored again):
    // each is asked what it holds, and handed what it lacks.
    await Promise.all(
      shards
        .filter((shard) => ask || this.genAt(shard) < newest)
        .map((shard) => this.handSuspensions(shard, null, false)),
    );
  }

  /** The shards that hold or are about to hold data (as feeds.ts). */
  private suspensionTargets(): string[] {
    const map =
      this.sql.exec("SELECT 1 FROM shard_map").toArray().length === 0
        ? initialShardMap(INITIAL_SHARD_COUNT)
        : this.readMap();
    const shards = new Set<string>(allShards(map));
    for (const move of this.readMoves()) {
      shards.add(move.to);
    }
    for (const part of this.readPromotion()?.copies ?? []) {
      shards.add(part.shard);
    }
    return [...shards];
  }

  /**
   * Hands one shard the rows it has not had, a page at a time (rows newer
   * than the newest it was given, in the order they came), and notes how
   * far it got after each page.
   */
  private async handSuspensions(
    shard: string,
    countFor: string | null,
    once: boolean,
  ): Promise<AppliedSuspensions> {
    for (;;) {
      const newest = this.newestGen();
      const from = this.genAt(shard);
      const page = this.rowsAfter(from, SUSPENSION_PAGE);
      const last = page.length < SUSPENSION_PAGE;
      const rows = page.map(({ gen: _gen, ...row }) => row);
      const span = {
        from,
        to: last ? newest : (page[page.length - 1]?.gen ?? newest),
      };
      const call = (): Promise<AppliedSuspensions> =>
        once
          ? this.handOnce(shard, rows, last ? countFor : null, span)
          : this.callShard(shard, (stub) =>
              stub.applyClientSuspensions(rows, last ? countFor : null, span),
            );
      // semguard: -typescript/no-await-in-loop -- pages go in order: each one's place is noted before the next
      const answer = await call();
      // What the shard says it holds (a release before `held` says
      // nothing: then what it was handed). Below what it was handed, its
      // storage lost rows (a discarded copy): hand them again from there.
      const held: number =
        typeof answer.held === "number" ? answer.held : span.to;
      if (held < span.to) {
        this.sql.exec(
          `INSERT INTO suspension_synced (shard, gen) VALUES (?, ?)
           ON CONFLICT (shard) DO UPDATE SET gen = excluded.gen`,
          shard,
          held,
        );
        continue;
      }
      this.sql.exec(
        `INSERT INTO suspension_synced (shard, gen) VALUES (?, ?)
         ON CONFLICT (shard) DO UPDATE SET gen = MAX(gen, excluded.gen)`,
        shard,
        span.to,
      );
      if (last) {
        return answer;
      }
    }
  }

  /** One try, no retry, given up after SUSPENSION_SYNC_DEADLINE_MS. */
  private async handOnce(
    shard: string,
    rows: readonly ClientSuspensionRow[],
    countFor: string | null,
    span: SuspensionSpan,
  ): Promise<AppliedSuspensions> {
    const answer: Promise<Result<AppliedSuspensions>> = this.shard(
      shard,
    ).applyClientSuspensions(rows, countFor, span);
    return unwrap(
      await this.withinDeadline(answer, this.suspensionSyncDeadlineMs()),
    );
  }

  /** `work`, or a rejection once `ms` passed (`work` goes on, unawaited). */
  private async withinDeadline<T>(
    work: Promise<T>,
    ms: number,
    giveUp: Promise<void> | null = null,
  ): Promise<T> {
    let timer: number | null = null;
    const late = (): Error =>
      new Error("client suspensions: no answer in time");
    try {
      return await Promise.race([
        work,
        new Promise<never>((_, reject) => {
          if (giveUp === null) {
            timer = setTimeout(() => reject(late()), ms);
          } else {
            void giveUp.then(() => reject(late()));
          }
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** The alarm's wait for a shard (a method, so that a test can shorten it). */
  protected suspensionSyncDeadlineMs(): number {
    return SUSPENSION_SYNC_DEADLINE_MS;
  }

  /** The operator's wait for a shard (a method, so that a test can shorten it). */
  protected suspensionHandDeadlineMs(): number {
    return SUSPENSION_HAND_DEADLINE_MS;
  }

  /**
   * When the operator's call stops waiting, in place of the deadline: null
   * for the deadline (a method, so that a test can decide the moment).
   */
  protected suspensionHandGiveUp(): Promise<void> | null {
    return null;
  }

  private newestGen(): number {
    return (
      this.sql
        .exec<{
          gen: number | null;
        }>("SELECT MAX(gen) AS gen FROM client_suspensions")
        .one().gen ?? 0
    );
  }

  private genAt(shard: string): number {
    return (
      this.sql
        .exec<{
          gen: number;
        }>("SELECT gen FROM suspension_synced WHERE shard = ?", shard)
        .toArray()[0]?.gen ?? 0
    );
  }

  private rowsAfter(gen: number, limit = -1): StoredRow[] {
    return this.sql
      .exec<{
        client: string;
        version: number;
        since: number | null;
        until: number | null;
        scope: string | null;
        gen: number;
      }>(
        `SELECT client, version, since, until, scope, gen
         FROM client_suspensions WHERE gen > ? ORDER BY gen LIMIT ?`,
        gen,
        limit,
      )
      .toArray()
      .map((row) => ({
        client: row.client,
        version: row.version,
        since: row.since,
        until: row.until,
        scope: row.scope === "all" || row.scope === "writes" ? row.scope : null,
        gen: row.gen,
      }));
  }
}
