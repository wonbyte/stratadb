/**
 * A small linearizability checker for a single register (one key).
 *
 * A history is linearizable if every operation can be placed at one
 * instant between its invocation and its response so that, in that order,
 * each read returns the value of the latest write before it. That is the
 * guarantee a client naturally expects from "a key with a value", and what
 * confirmed (non-stale) reads of stratadb promise.
 *
 * The algorithm is the classic search by Wing and Gong: repeatedly pick an
 * operation that could have happened first (one invoked before every
 * remaining operation's response), apply it to a model register, and
 * recurse; memoize on (operations done, register value). It is exponential
 * in the worst case, which is fine for the few dozen operations of a test.
 */

/** One operation as a client observed it. */
export interface Operation {
  /** "write" sets the register (null deletes); "read" observes it. */
  readonly kind: "write" | "read";
  /** The value written, or the value the read returned. */
  readonly value: string | null;
  /** Logical time just before the request was sent. */
  readonly invokedAt: number;
  /**
   * Logical time just after the response arrived, or null when the client
   * never got a definite answer. Such an operation may have taken effect at
   * any time after its invocation, or not at all. Only writes may be open.
   */
  readonly returnedAt: number | null;
}

/** Records operations with a logical clock. */
export class HistoryRecorder {
  private clock = 0;
  readonly operations: Operation[] = [];

  /** Returns the next logical time. Call before sending and after receiving. */
  tick(): number {
    this.clock += 1;
    return this.clock;
  }

  record(operation: Operation): void {
    this.operations.push(operation);
  }
}

/**
 * Decides whether `history` is linearizable for a register that starts out
 * absent (null).
 */
export function isLinearizable(history: readonly Operation[]): boolean {
  const failed = new Set<string>();

  /** `done` is a bitmask of the operations already placed. */
  function search(done: bigint, state: string | null): boolean {
    const remaining = history
      .map((operation, index) => ({ operation, index }))
      .filter(({ index }) => (done & (1n << BigInt(index))) === 0n);
    const definite = remaining.filter(
      ({ operation }) => operation.returnedAt !== null,
    );
    // Open writes need not have happened at all.
    if (definite.length === 0) {
      return true;
    }
    const memoKey = `${done}|${state === null ? "\u0000" : `v${state}`}`;
    if (failed.has(memoKey)) {
      return false;
    }
    // An operation can be placed first only if it was invoked before every
    // remaining operation had returned.
    const earliestReturn = Math.min(
      ...definite.map(({ operation }) => operation.returnedAt as number),
    );
    for (const { operation, index } of remaining) {
      if (operation.invokedAt > earliestReturn) {
        continue;
      }
      const placed = done | (1n << BigInt(index));
      if (operation.kind === "write") {
        if (search(placed, operation.value)) {
          return true;
        }
      } else if (operation.value === state && search(placed, state)) {
        return true;
      }
    }
    failed.add(memoKey);
    return false;
  }

  return search(0n, null);
}
