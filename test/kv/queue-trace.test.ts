/**
 * The real queue rules, run step by step and recorded as traces that
 * `spock trace` checks against the model (specs/queue.spock, model
 * `traced`), as test/kv/lease-trace.test.ts does for leases.
 *
 * Each scenario enqueues one item in a fresh shard and runs
 * kv/queues.ts on it with time injected (a claim's visibility timeout
 * passes in one step, the model's `lapse`). After every step it records
 * the item's row as stored and the claim token each worker holds from
 * the answers it got. Tokens are recorded as the model counts them, from
 * the item's id (the slot's counter gave the id first, then the tokens).
 * The recorded run must equal the trace committed under
 * specs/traces/queue/, which the check gives to spock (scripts/spock.sh).
 * After a change to the rules or a scenario, copy the trace this test
 * prints into that file.
 */
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { DomainError } from "../../src/core/errors";
import { AUTO_KEY_PREFIX } from "../../src/kv/kv";
import type { KeyedOp } from "../../src/kv/keyed";
import {
  ackItem,
  claimItems,
  enqueueItem,
  releaseItem,
} from "../../src/kv/queues";
import deadLetter from "../../specs/traces/queue/dead-letter.jsonl?raw";
import lateAck from "../../specs/traces/queue/late-ack.jsonl?raw";
import released from "../../specs/traces/queue/released.jsonl?raw";
import { freshShard, unique } from "../support/helpers";

type Worker = "A" | "B";

type Step =
  | { readonly do: "lapse" }
  | { readonly do: "claim" | "ack" | "release"; readonly by: Worker };

const lapse: Step = { do: "lapse" };
const claim = (by: Worker): Step => ({ do: "claim", by });
const ack = (by: Worker): Step => ({ do: "ack", by });
const release = (by: Worker): Step => ({ do: "release", by });

const T = 1_700_000_000_000;
const VISIBILITY_MS = 1_000;
/** The model's MAX_ATTEMPTS. */
const MAX_ATTEMPTS = 3;

function op(): KeyedOp {
  return {
    idempotencyKey: `${AUTO_KEY_PREFIX}${crypto.randomUUID()}`,
    fingerprint: "trace",
  };
}

/** A value of the model's `Option<T>`, as spock writes it. */
function option<T>(value: T | null): "None" | { Some: T } {
  return value === null ? "None" : { Some: value };
}

/**
 * Runs the steps against the real rules and answers the trace: one line
 * of JSON per step taken, the first for the start.
 */
async function record(steps: readonly Step[]): Promise<string> {
  const shard = await freshShard();
  const queue = unique("{queue}:work");
  return runInDurableObject(shard, (_instance, state) => {
    const sql = state.storage.sql;
    let now = T;
    const id = state.storage.transactionSync(
      () =>
        enqueueItem(
          sql,
          { queue, value: '"job"', delayMs: 0, maxAttempts: MAX_ATTEMPTS },
          op(),
          now,
        ).id,
    );
    const holding: Record<Worker, number | null> = { A: null, B: null };
    /** Whether the rule was applied (true) or answered claim_lost. */
    const applied = (rule: () => void): boolean => {
      try {
        state.storage.transactionSync(rule);
        return true;
      } catch (error) {
        if (error instanceof DomainError && error.code === "claim_lost") {
          return false;
        }
        throw error;
      }
    };
    const observed = (): Record<string, unknown> => {
      const row = sql
        .exec<{
          attempts: number;
          visible_at: number;
          claim_token: number | null;
          dead: number;
        }>(
          `SELECT attempts, visible_at, claim_token, dead FROM queue_items
           WHERE queue = ? AND id = ?`,
          queue,
          id,
        )
        .toArray()[0];
      const held = (worker: Worker): "None" | { Some: number } => {
        const token = holding[worker];
        return option(token === null ? null : token - id);
      };
      return {
        ...(row === undefined
          ? { phase: "Acked", claim: "None", hidden: false }
          : {
              phase: row.dead === 1 ? "Dead" : "Stored",
              attempts: row.attempts,
              claim: option(
                row.claim_token === null ? null : row.claim_token - id,
              ),
              hidden: row.dead === 0 && row.visible_at > now,
            }),
        holding: [
          ["A", held("A")],
          ["B", held("B")],
        ],
      };
    };
    const lines = [
      JSON.stringify({ action: "State::init", state: observed() }),
    ];
    for (const step of steps) {
      if (step.do === "lapse") {
        now += VISIBILITY_MS;
      } else if (step.do === "claim") {
        const taken = state.storage.transactionSync(() =>
          claimItems(
            sql,
            { queue, visibilityMs: VISIBILITY_MS, max: 1 },
            op(),
            now,
          ),
        )[0];
        // Nothing handed out: the item was dead-lettered by this claim.
        if (taken !== undefined) {
          holding[step.by] = taken.claimToken;
        }
      } else {
        const by = step.by;
        const claimToken = holding[by];
        if (claimToken === null) {
          throw new Error(`${by} holds no claim to ${step.do} with`);
        }
        applied(() => {
          if (step.do === "ack") {
            ackItem(sql, { queue, id, claimToken }, op(), now);
          } else {
            releaseItem(sql, { queue, id, claimToken, delayMs: 0 }, op(), now);
          }
        });
        // Acked, released or told claim_lost: the worker lets go.
        holding[by] = null;
      }
      lines.push(
        JSON.stringify({
          action: `State::${step.do}`,
          ...(step.do === "lapse" ? {} : { args: [step.by] }),
          state: observed(),
        }),
      );
    }
    return `${lines.join("\n")}\n`;
  });
}

const SCENARIOS: readonly {
  readonly file: string;
  readonly committed: string;
  readonly steps: readonly Step[];
}[] = [
  {
    // A worker stalls past its timeout and acks late: refused, and the
    // worker that claimed the item since acks it.
    file: "late-ack.jsonl",
    committed: lateAck,
    steps: [claim("A"), lapse, claim("B"), ack("A"), ack("B")],
  },
  {
    // Released and claimed again; a release after the timeout is
    // refused; the release after the last attempt dead-letters the item.
    file: "released.jsonl",
    committed: released,
    steps: [
      claim("A"),
      release("A"),
      claim("B"),
      lapse,
      release("B"),
      claim("A"),
      release("A"),
    ],
  },
  {
    // Every claim lapses: the claim after the last attempt dead-letters
    // the item and hands out nothing.
    file: "dead-letter.jsonl",
    committed: deadLetter,
    steps: [
      claim("A"),
      lapse,
      claim("B"),
      lapse,
      claim("A"),
      lapse,
      claim("B"),
    ],
  },
];

describe("the queue rules, recorded for spock trace", () => {
  it.each(SCENARIOS)(
    "runs as specs/traces/queue/$file records",
    async ({ file, committed, steps }) => {
      const trace = await record(steps);
      if (trace !== committed) {
        console.log(
          `specs/traces/queue/${file}, as the code runs now:\n${trace}`,
        );
      }
      expect(trace, `specs/traces/queue/${file} is out of date`).toBe(
        committed,
      );
    },
  );
});
