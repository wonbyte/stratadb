/**
 * The real lease rules, run step by step and recorded as traces that
 * `spock trace` checks against the model (specs/lease.spock, model
 * `traced`): what the code did is a behavior the model allows, so the
 * model's invariants say something about this code.
 *
 * Each scenario runs kv/leases.ts in a fresh shard with time injected
 * (one tick is the lease's time to live), and after every step records
 * the lease's row as stored and the token each agent holds from the
 * answers it got. The recorded run must equal the trace committed under
 * specs/traces/lease/, which the check gives to spock
 * (scripts/spock.sh). After a change to the rules or a scenario, copy
 * the trace this test prints into that file: spock then says whether
 * the new behavior is one the model has.
 */
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { DomainError } from "../../src/core/errors";
import { AUTO_KEY_PREFIX } from "../../src/kv/kv";
import {
  acquireLease,
  releaseLease,
  renewLease,
  requireFence,
} from "../../src/kv/leases";
import type { KeyedOp } from "../../src/kv/keyed";
import { slotOf } from "../../src/slots/partition";
import expiry from "../../specs/traces/lease/expiry.jsonl?raw";
import staleRelease from "../../specs/traces/lease/stale-release.jsonl?raw";
import takeover from "../../specs/traces/lease/takeover.jsonl?raw";
import { autoKey, freshShard, unique } from "../support/helpers";

type Agent = "A" | "B";

type Step =
  | { readonly do: "tick" }
  | {
      readonly do: "acquire" | "renew" | "release" | "write";
      readonly by: Agent;
    };

const tick: Step = { do: "tick" };
const acquire = (by: Agent): Step => ({ do: "acquire", by });
const renew = (by: Agent): Step => ({ do: "renew", by });
const release = (by: Agent): Step => ({ do: "release", by });
const write = (by: Agent): Step => ({ do: "write", by });

const T = 1_700_000_000_000;
/** One tick of the model: the lease's time to live. */
const TTL_MS = 1_000;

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
  const name = unique("{lease}:lock");
  const slot = slotOf(name);
  return runInDurableObject(shard, (_instance, state) => {
    const sql = state.storage.sql;
    const known: Record<Agent, number | null> = { A: null, B: null };
    let now = 0;
    const at = (): number => T + now * TTL_MS;
    /** Whether the rule was applied (true) or answered lease_lost. */
    const applied = (rule: () => void): boolean => {
      try {
        state.storage.transactionSync(rule);
        return true;
      } catch (error) {
        if (error instanceof DomainError && error.code === "lease_lost") {
          return false;
        }
        throw error;
      }
    };
    const observed = (): Record<string, unknown> => {
      const row = sql
        .exec<{ holder: string; token: number; expires_at: number }>(
          "SELECT holder, token, expires_at FROM leases WHERE name = ?",
          name,
        )
        .toArray()[0];
      return {
        known: [
          ["A", option(known.A)],
          ["B", option(known.B)],
        ],
        now,
        row: option(
          row === undefined
            ? null
            : {
                expires: (row.expires_at - T) / TTL_MS,
                holder: row.holder,
                token: row.token,
              },
        ),
      };
    };
    const lines = [
      JSON.stringify({ action: "State::init", state: observed() }),
    ];
    for (const step of steps) {
      if (step.do === "tick") {
        now += 1;
      } else if (step.do === "acquire") {
        const by = step.by;
        known[by] = state.storage.transactionSync(
          () =>
            acquireLease(sql, { name, holder: by, ttlMs: TTL_MS }, op(), at())
              .token,
        );
      } else {
        const by = step.by;
        const fencingToken = known[by];
        if (fencingToken === null) {
          throw new Error(`${by} holds no token to ${step.do} with`);
        }
        const done = applied(() => {
          if (step.do === "renew") {
            renewLease(sql, { name, fencingToken, ttlMs: TTL_MS }, op(), at());
          } else if (step.do === "release") {
            releaseLease(sql, { name, fencingToken }, op(), at());
          } else {
            requireFence(sql, slot, { name, fencingToken }, autoKey(), at());
          }
        });
        // An agent told lease_lost, or one that released, drops its token.
        if (!done || step.do === "release") {
          known[by] = null;
        }
      }
      lines.push(
        JSON.stringify({
          action: `State::${step.do}`,
          ...(step.do === "tick" ? {} : { args: [step.by] }),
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
    // A lease expires under its holder, whose fenced write is refused;
    // another agent takes it, renews it and gives it up.
    file: "expiry.jsonl",
    committed: expiry,
    steps: [
      acquire("A"),
      write("A"),
      tick,
      write("A"),
      acquire("B"),
      renew("B"),
      write("B"),
      release("B"),
    ],
  },
  {
    // The first holder comes back after another took the lease: its
    // renewal is refused, the new holder's writes pass, and the lease is
    // granted a third time with a third token, and expires again.
    file: "takeover.jsonl",
    committed: takeover,
    steps: [
      acquire("A"),
      tick,
      acquire("B"),
      renew("A"),
      write("B"),
      release("B"),
      acquire("A"),
      renew("A"),
      tick,
      write("A"),
    ],
  },
  {
    // A release with a replaced token changes nothing; a holder renewing
    // too late loses the lease, and releases its own expired row.
    file: "stale-release.jsonl",
    committed: staleRelease,
    steps: [
      acquire("A"),
      tick,
      acquire("B"),
      release("A"),
      write("B"),
      tick,
      renew("B"),
      acquire("A"),
      tick,
      release("A"),
    ],
  },
];

describe("the lease rules, recorded for spock trace", () => {
  it.each(SCENARIOS)(
    "runs as specs/traces/lease/$file records",
    async ({ file, committed, steps }) => {
      const trace = await record(steps);
      if (trace !== committed) {
        console.log(
          `specs/traces/lease/${file}, as the code runs now:\n${trace}`,
        );
      }
      expect(trace, `specs/traces/lease/${file} is out of date`).toBe(
        committed,
      );
    },
  );
});
