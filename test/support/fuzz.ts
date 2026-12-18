/**
 * A small seeded generator for property tests: each property runs a fixed
 * number of cases from a fixed list of seeds, so a run is the same every
 * time, and a failure names its seed, its case and the input, enough to
 * replay it (put the seed first in the list, or alone).
 */

import { seededRandom } from "./helpers";

/** Draws values from one seed. */
export class Gen {
  private readonly next: () => number;

  constructor(readonly seed: number) {
    this.next = seededRandom(seed);
  }

  /** A whole number in [0, below). */
  int(below: number): number {
    return Math.floor(this.next() * below);
  }

  /** A whole number in [low, high]. */
  between(low: number, high: number): number {
    return low + this.int(high - low + 1);
  }

  /** True with probability `p`. */
  chance(p: number): boolean {
    return this.next() < p;
  }

  pick<T>(items: readonly T[]): T {
    return items[this.int(items.length)] as T;
  }

  /** `count` draws of `make`, joined. */
  join(count: number, make: () => string): string {
    let text = "";
    for (let index = 0; index < count; index++) {
      text += make();
    }
    return text;
  }

  /** Up to `max` draws of `make`. */
  list<T>(max: number, make: () => T): T[] {
    return Array.from({ length: this.int(max + 1) }, make);
  }
}

/** Shows an input in a failure: JSON escapes lone surrogates. */
function show(value: unknown): string {
  const text = JSON.stringify(value) ?? String(value);
  return text.length > 2_000 ? `${text.slice(0, 2_000)}...` : text;
}

/**
 * Checks `property` on `cases` inputs from each seed. A failure throws
 * with the property's name, the seed, the case number and the input.
 */
export async function forAll<T>(
  name: string,
  options: { seeds: readonly number[]; cases: number },
  generate: (gen: Gen) => T,
  property: (input: T) => void | Promise<void>,
): Promise<void> {
  for (const seed of options.seeds) {
    const gen = new Gen(seed);
    for (let index = 0; index < options.cases; index++) {
      const input = generate(gen);
      try {
        // semguard: -typescript/no-await-in-loop -- the cases of one seed run in order, so a failure replays
        await property(input);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(
          `${name}: failed at seed ${seed}, case ${index}, input ${show(input)}: ${message}`,
          { cause: error },
        );
      }
    }
  }
}
