/**
 * One Idempotency-Key used by a multi-slot transaction, a single-slot
 * write and a lease call, run against the real shard rules and recorded
 * as traces that `spock trace` checks against the model
 * (specs/kv-idempotency.spock, model `traced`), as
 * test/kv/lease-trace.test.ts does for leases.
 *
 * The shard's side is the real code: kv/txn.ts (a part prepared,
 * committed, aborted), kv/kv.ts commitKeys and kv/leases.ts
 * acquireLease, in two slots of a fresh shard. The coordinator's side
 * (begin, decide, give up, finish) is this test's: it hears every answer
 * and decides as kv-commits.ts does. After every step the trace records
 * what the shard stores: the commit record under the key and the
 * prepared part in each slot, and whether each write landed. A step the
 * model does not have (a write or a call under a key that is taken) must
 * be refused by the code, and is not recorded.
 *
 * The recorded run must equal the trace committed under
 * specs/traces/kv-idempotency/, which the check gives to spock
 * (scripts/spock.sh). After a change to the rules or a scenario, copy
 * the trace this test prints into that file.
 */
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { DomainError } from "../../src/core/errors";
import { AUTO_KEY_PREFIX, commitKeys, latestItem } from "../../src/kv/kv";
import { acquireLease } from "../../src/kv/leases";
import { abortKvPart, commitKvPart, prepareKvPart } from "../../src/kv/txn";
import { slotOf } from "../../src/slots/partition";
import committedRun from "../../specs/traces/kv-idempotency/committed.jsonl?raw";
import givenUp from "../../specs/traces/kv-idempotency/given-up.jsonl?raw";
import keyTaken from "../../specs/traces/kv-idempotency/key-taken.jsonl?raw";
import { freshShard, unique } from "../support/helpers";

type Slot = "s1" | "s2";
type Vote = "Yes" | "Applied" | "No";
type Phase =
  "Idle" | "Preparing" | "Committing" | "Committed" | "Aborting" | "Aborted";

type Step =
  | {
      readonly do: "begin" | "decide" | "give_up" | "finish";
    }
  | { readonly do: "single_write" | "keyed_call"; readonly refused?: true }
  | { readonly do: "prepare" | "commit" | "abort"; readonly slot: Slot };

const begin: Step = { do: "begin" };
const decide: Step = { do: "decide" };
const giveUp: Step = { do: "give_up" };
const finish: Step = { do: "finish" };
const singleWrite: Step = { do: "single_write" };
const keyedCall: Step = { do: "keyed_call" };
const refused = (step: "single_write" | "keyed_call"): Step => ({
  do: step,
  refused: true,
});
const prepare = (slot: Slot): Step => ({ do: "prepare", slot });
const commit = (slot: Slot): Step => ({ do: "commit", slot });
const abort = (slot: Slot): Step => ({ do: "abort", slot });

const T = 1_700_000_000_000;
const SLOTS: readonly Slot[] = ["s1", "s2"];
/** The model's Fp, by the fingerprint each request is sent with. */
const FP: Record<string, string> = {
  txn: "Txn",
  other: "Other",
  keyed: "Keyed",
};

/** A value of the model's `Option<T>`, as spock writes it. */
function option<T>(value: T | null): "None" | { Some: T } {
  return value === null ? "None" : { Some: value };
}

async function record(steps: readonly Step[]): Promise<string> {
  const shard = await freshShard();
  const tag = unique("idem");
  // The transaction's key in each slot; in the first, the single write's
  // key and the lease beside it.
  const keys: Record<Slot, string> = {
    s1: `{${tag}-1}:txn`,
    s2: `{${tag}-2}:txn`,
  };
  const singleKey = `{${tag}-1}:single`;
  const lease = `{${tag}-1}:lease`;
  expect(slotOf(keys.s1)).not.toBe(slotOf(keys.s2));
  const idempotencyKey = `${AUTO_KEY_PREFIX}${crypto.randomUUID()}`;
  const attempt = T;
  return runInDurableObject(shard, (_instance, state) => {
    const sql = state.storage.sql;
    let phase: Phase = "Idle";
    const votes: Record<Slot, Vote | null> = { s1: null, s2: null };
    const acks = new Set<Slot>();
    /** The rule's value, or null when it answered idempotency_conflict. */
    const run = <V>(rule: () => V): { value: V } | null => {
      try {
        return { value: state.storage.transactionSync(rule) };
      } catch (error) {
        if (
          error instanceof DomainError &&
          error.code === "idempotency_conflict"
        ) {
          return null;
        }
        throw error;
      }
    };
    const written = (key: string): boolean =>
      latestItem(sql, key, T).value !== null;
    const observed = (): Record<string, unknown> => ({
      record: SLOTS.map((slot) => {
        const row = sql
          .exec<{ fingerprint: string }>(
            `SELECT fingerprint FROM kv_commits
             WHERE slot = ? AND idempotency_key = ?`,
            slotOf(keys[slot]),
            idempotencyKey,
          )
          .toArray()[0];
        return [slot, option(row === undefined ? null : FP[row.fingerprint])];
      }),
      part: SLOTS.map((slot) => [
        slot,
        sql
          .exec(
            "SELECT 1 FROM kv_parts WHERE txn_id = ? AND slot = ?",
            idempotencyKey,
            slotOf(keys[slot]),
          )
          .toArray().length > 0,
      ]),
      txn_wrote: SLOTS.map((slot) => [slot, written(keys[slot])]),
      single_wrote: written(singleKey),
      keyed_done:
        sql.exec("SELECT 1 FROM leases WHERE name = ?", lease).toArray()
          .length > 0,
      phase,
      votes: SLOTS.map((slot) => [slot, option(votes[slot])]),
      acks: SLOTS.filter((slot) => acks.has(slot)),
    });
    const ref = (slot: Slot) => ({
      txnId: idempotencyKey,
      attempt,
      slot: slotOf(keys[slot]),
      fingerprint: "txn",
    });
    const lines = [
      JSON.stringify({ action: "State::init", state: observed() }),
    ];
    for (const step of steps) {
      if (step.do === "single_write" || step.do === "keyed_call") {
        const done = run(() =>
          step.do === "single_write"
            ? commitKeys(
                sql,
                {
                  reads: [],
                  writes: [{ key: singleKey, value: '"single"' }],
                  idempotencyKey,
                  fingerprint: "other",
                },
                "precondition_failed",
                T,
              )
            : acquireLease(
                sql,
                { name: lease, holder: "a", ttlMs: 60_000 },
                { idempotencyKey, fingerprint: "keyed" },
                T,
              ),
        );
        if (step.refused === true) {
          // The model has no such step here: the code must refuse it.
          expect(done, `${step.do} under a taken key`).toBeNull();
          continue;
        }
        expect(done, `${step.do} was refused`).not.toBeNull();
      } else if (step.do === "prepare") {
        const slot = step.slot;
        const outcome = run(() =>
          prepareKvPart(
            sql,
            {
              ...ref(slot),
              reads: [],
              writes: [{ key: keys[slot], value: '"txn"' }],
              peers: SLOTS.map((each) => slotOf(keys[each])),
            },
            T,
            T,
          ),
        );
        votes[slot] =
          outcome === null
            ? "No"
            : outcome.value === "applied"
              ? "Applied"
              : "Yes";
      } else if (step.do === "commit") {
        const slot = step.slot;
        state.storage.transactionSync(() => commitKvPart(sql, ref(slot), T));
        acks.add(slot);
      } else if (step.do === "abort") {
        const slot = step.slot;
        state.storage.transactionSync(() => abortKvPart(sql, ref(slot), null));
        acks.add(slot);
      } else if (step.do === "begin") {
        phase = "Preparing";
      } else if (step.do === "give_up") {
        phase = "Aborting";
      } else if (step.do === "decide") {
        // As kv-commits.ts decides: any refusal aborts; else it commits.
        phase = SLOTS.some((slot) => votes[slot] === "No")
          ? "Aborting"
          : "Committing";
      } else {
        phase = phase === "Committing" ? "Committed" : "Aborted";
      }
      lines.push(
        JSON.stringify({
          action: `State::${step.do}`,
          ...("slot" in step ? { args: [step.slot] } : {}),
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
    // The transaction commits in both slots; a write and a lease call
    // under its key are refused while it is prepared, and after.
    file: "committed.jsonl",
    committed: committedRun,
    steps: [
      begin,
      prepare("s1"),
      refused("single_write"),
      refused("keyed_call"),
      prepare("s2"),
      decide,
      commit("s1"),
      commit("s2"),
      finish,
      refused("single_write"),
      refused("keyed_call"),
    ],
  },
  {
    // A single write took the key first: the transaction's part in that
    // slot is refused, and it aborts everywhere.
    file: "key-taken.jsonl",
    committed: keyTaken,
    steps: [
      singleWrite,
      begin,
      prepare("s2"),
      prepare("s1"),
      decide,
      abort("s2"),
      abort("s1"),
      finish,
    ],
  },
  {
    // A lease call took the key in the first slot; the transaction,
    // prepared in the second only, is given up and aborted.
    file: "given-up.jsonl",
    committed: givenUp,
    steps: [
      keyedCall,
      begin,
      prepare("s2"),
      giveUp,
      abort("s2"),
      abort("s1"),
      finish,
    ],
  },
];

describe("one idempotency key's rules, recorded for spock trace", () => {
  it.each(SCENARIOS)(
    "runs as specs/traces/kv-idempotency/$file records",
    async ({ file, committed, steps }) => {
      const trace = await record(steps);
      if (trace !== committed) {
        console.log(
          `specs/traces/kv-idempotency/${file}, as the code runs now:\n${trace}`,
        );
      }
      expect(trace, `specs/traces/kv-idempotency/${file} is out of date`).toBe(
        committed,
      );
    },
  );
});
