/**
 * The cluster simulation (test/sim/run.ts): a few seeds on every check,
 * that every kind of fault fired in them, and the determinism the
 * reproductions rely on.
 *
 * `npm run sim -- --seeds N --from S` runs more (scripts/sim.mjs passes
 * them in through `inject("sim")` and picks the "many seeds" tests by
 * name); a failing seed prints its history and the command that runs it
 * again. The check's seeds run whatever the environment says.
 */

import { describe, expect, inject, it } from "vitest";
import {
  DEFAULT_OPTIONS,
  reproCommand,
  runSeed,
  type SimOptions,
  type SimResult,
} from "./run";
import { freshCluster, type FaultStats } from "./world";

/** The seeds `npm run check` runs. */
const CHECK_SEEDS = [1, 2, 3];
/** A seed past this is halted, and the test fails (see runSeed). */
const SEED_DEADLINE_MS = 100_000;
const TEST_TIMEOUT_MS = 120_000;

declare module "vitest" {
  export interface ProvidedContext {
    sim: {
      readonly seeds: number;
      readonly from: number;
      readonly steps: number;
      readonly concurrency: number;
    } | null;
  }
}

function report(result: SimResult, options: SimOptions): string {
  return [
    `seed ${result.seed}: ${result.violations.length} violation(s)`,
    ...result.violations.slice(0, 20).map((v) => `  - ${v}`),
    `reproduce: ${reproCommand(result.seed, options)}`,
  ].join("\n");
}

async function runChecked(
  seed: number,
  options: SimOptions,
): Promise<SimResult> {
  await freshCluster();
  const result = await runSeed(seed, options, SEED_DEADLINE_MS);
  if (result.violations.length > 0 && result.history.length > 0) {
    // The whole history, for the nightly run's artifact (sim.yml).
    console.log(
      [
        `=== history of seed ${seed} ===`,
        ...result.history,
        `=== end of seed ${seed} ===`,
      ].join("\n"),
    );
  }
  expect(result.violations, report(result, options)).toEqual([]);
  return result;
}

/** Faults that must fire across the check's seeds. */
const MUST_FIRE: readonly (keyof FaultStats)[] = [
  "rpcDroppedRequests",
  "rpcDroppedResponses",
  "rpcOverloaded",
  "rpcAborts",
  "httpDroppedRequests",
  "httpDroppedResponses",
  "kvStaleReads",
  "rateLimited",
  "alarmsRun",
  "alarmsDelayed",
  "sleepsWarped",
  "isolateRestarts",
  "cacheDrops",
];

describe("cluster simulation", () => {
  const results = new Map<number, SimResult>();

  for (const seed of CHECK_SEEDS) {
    it(
      `seed ${seed} holds every invariant`,
      async () => {
        const result = await runChecked(seed, DEFAULT_OPTIONS);
        results.set(seed, result);
        expect(result.requests).toBeGreaterThan(150);
      },
      TEST_TIMEOUT_MS,
    );
  }

  it("fired every kind of fault in those seeds", () => {
    expect(results.size, "the seeds above ran").toBe(CHECK_SEEDS.length);
    const dead = MUST_FIRE.filter(
      (fault) =>
        [...results.values()].reduce(
          (sum, result) => sum + result.stats[fault],
          0,
        ) === 0,
    );
    expect(dead, "faults that never fired").toEqual([]);
  });

  // The first seed above ran first in a fresh isolate (vitest gives each
  // file its own); here it runs again after the others. A repro line must
  // replay a seed whatever ran before it.
  it(
    "runs a seed the same way in a fresh isolate and after other seeds",
    async () => {
      const seed = CHECK_SEEDS[0] ?? 1;
      const first = results.get(seed);
      expect(first, `seed ${seed} ran first`).toBeDefined();
      await freshCluster();
      const again = await runSeed(seed, DEFAULT_OPTIONS, SEED_DEADLINE_MS);
      const history = first?.history ?? [];
      expect(again.history.length).toBeGreaterThan(150);
      const firstDiff = history.findIndex(
        (line, index) => again.history[index] !== line,
      );
      expect(
        firstDiff === -1
          ? null
          : {
              at: firstDiff,
              first: history[firstDiff],
              again: again.history[firstDiff],
            },
        `seed ${seed} ran differently after other seeds`,
      ).toBeNull();
      expect(again.history).toEqual(history);
      expect(again.historyDigest).toBe(first?.historyDigest);
      // The faults and the calls between objects too, which no answer shows.
      expect(again.stats).toEqual(first?.stats);
    },
    TEST_TIMEOUT_MS,
  );
});

const requested = inject("sim");

describe.runIf(requested !== null)("cluster simulation, many seeds", () => {
  const sim = requested ?? { seeds: 0, from: 1, steps: 0, concurrency: 1 };
  const options: SimOptions = {
    ...DEFAULT_OPTIONS,
    steps: sim.steps > 0 ? sim.steps : DEFAULT_OPTIONS.steps,
    concurrency: sim.concurrency,
  };
  for (let seed = sim.from; seed < sim.from + sim.seeds; seed++) {
    it(`seed ${seed}`, async () => {
      const result = await runChecked(seed, options);
      console.log(
        `seed ${seed}: ${result.requests} requests, history ${result.historyDigest}, flows ${JSON.stringify(result.flows)}, faults ${JSON.stringify(result.stats)}`,
      );
    }, 600_000);
  }
});
