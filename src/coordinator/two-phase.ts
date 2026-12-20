/**
 * The driver both two-phase commits share: a transfer's (coordinator.ts)
 * and a multi-slot key-value commit's (kv-commits.ts). Each engine keeps
 * its own record, tables and phases; this runs them in order. The models
 * of the protocol are specs/transfer.spock and specs/kv-txn.spock.
 */

/** Where a two-phase commit stands. */
export type TwoPhaseState =
  "preparing" | "committing" | "committed" | "aborting" | "aborted";

/** Whether a commit has ended, committed or aborted. */
export function isTerminal(state: TwoPhaseState): boolean {
  return state === "committed" || state === "aborted";
}

/** What the driver reads of an engine's record. */
export interface PhaseRecord {
  readonly attempt: number;
  readonly state: TwoPhaseState;
}

/** One engine's part of the driver, for one commit. */
export interface TwoPhaseEngine<R extends PhaseRecord> {
  /** The commit's record as stored now. */
  read(): R;
  /** Phase one: the votes, then the decision. */
  prepare(record: R): Promise<void>;
  /** Phase two: the decision delivered, the commit ended `terminal`. */
  finish(record: R, terminal: "committed" | "aborted"): Promise<void>;
  /** Marks the ended commit due again only for its deletion. */
  ended(): void;
  /**
   * Whether the commit is held where it is and only something else (an
   * operator's decision, an expiry) moves it on. None by default.
   */
  held?(record: R): boolean;
}

/**
 * Performs the phase `record` is in and returns the record as it is
 * afterwards: one read per phase. Repeatable (each phase is idempotent).
 * @throws when a shard cannot be reached. The phase can be repeated.
 */
export async function runPhase<R extends PhaseRecord>(
  engine: TwoPhaseEngine<R>,
  record: R,
): Promise<R> {
  switch (record.state) {
    case "preparing":
      await engine.prepare(record);
      break;
    case "committing":
      await engine.finish(record, "committed");
      break;
    case "aborting":
      await engine.finish(record, "aborted");
      break;
    case "committed":
    case "aborted":
      return record;
  }
  return engine.read();
}

/**
 * Runs phases until the commit has ended, then marks it due only for its
 * deletion, and returns its record. Each phase starts from the record the
 * one before it left, read once.
 *
 * With `attempt`, stops as soon as the stored commit is no longer that
 * attempt (a newer request reused the aborted id) and returns the newer
 * record, so the caller can tell its own attempt was superseded. A held
 * commit (`held`) is returned as it is.
 */
export async function drive<R extends PhaseRecord>(
  engine: TwoPhaseEngine<R>,
  attempt?: number,
): Promise<R> {
  let record = engine.read();
  for (;;) {
    if (attempt !== undefined && record.attempt !== attempt) {
      return record;
    }
    if (isTerminal(record.state)) {
      break;
    }
    if (engine.held?.(record) === true) {
      return record;
    }
    // semguard: -typescript/no-await-in-loop -- two-phase commit steps run in order: each phase starts from the state the previous one stored
    record = await runPhase(engine, record);
  }
  engine.ended();
  return engine.read();
}
