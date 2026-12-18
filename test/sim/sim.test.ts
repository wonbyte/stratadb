/**
 * The cluster simulation (test/sim/run.ts): a few seeds on every check,
 * and the determinism the reproductions rely on.
 *
 * `npm run sim -- --seeds N --from S` runs more (scripts/sim.mjs passes
 * them in through `inject("sim")`); a failing seed prints the command
 * that runs it again.
 */

import { describe, expect, inject, it } from "vitest";
import {
  DEFAULT_OPTIONS,
  reproCommand,
  runSeed,
  type SimOptions,
  type SimResult,
} from "./run";
import { freshCluster } from "./world";

/** The seeds `npm run check` runs. */
const CHECK_SEEDS = [1, 2, 3];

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
  const result = await runSeed(seed, options);
  expect(result.violations, report(result, options)).toEqual([]);
  return result;
}

const requested = inject("sim");

describe.runIf(requested === null)("cluster simulation", () => {
  for (const seed of CHECK_SEEDS) {
    it(`seed ${seed} holds every invariant`, async () => {
      const result = await runChecked(seed, DEFAULT_OPTIONS);
      // The faults must have bitten.
      expect(
        result.stats.rpcDroppedResponses + result.stats.httpDroppedResponses,
      ).toBeGreaterThan(0);
      expect(result.requests).toBeGreaterThan(150);
    }, 120_000);
  }

  it("runs a seed the same way twice", async () => {
    const seed = CHECK_SEEDS[0] ?? 1;
    await freshCluster();
    const first = await runSeed(seed, { ...DEFAULT_OPTIONS, steps: 60 });
    await freshCluster();
    const second = await runSeed(seed, { ...DEFAULT_OPTIONS, steps: 60 });
    expect(second.history.length).toBeGreaterThan(60);
    const firstDiff = first.history.findIndex(
      (line, index) => second.history[index] !== line,
    );
    expect(
      firstDiff === -1
        ? null
        : {
            at: firstDiff,
            first: first.history[firstDiff],
            second: second.history[firstDiff],
          },
      `seed ${seed} ran differently the second time`,
    ).toBeNull();
    expect(second.history).toEqual(first.history);
  }, 120_000);
});

describe.runIf(requested !== null)("cluster simulation, many seeds", () => {
  const sim = requested ?? { seeds: 0, from: 1, steps: 0, concurrency: 1 };
  const options: SimOptions = {
    ...DEFAULT_OPTIONS,
    steps: sim.steps > 0 ? sim.steps : DEFAULT_OPTIONS.steps,
    concurrency: sim.concurrency,
    record: false,
  };
  for (let seed = sim.from; seed < sim.from + sim.seeds; seed++) {
    it(`seed ${seed}`, async () => {
      const result = await runChecked(seed, options);
      console.log(
        `seed ${seed}: ${result.requests} requests, flows ${JSON.stringify(result.flows)}, faults ${JSON.stringify(result.stats)}`,
      );
    }, 600_000);
  }
});
