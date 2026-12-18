import { describe, expect, it } from "vitest";
import { awaitHalted } from "./run";

// A seed halted at its deadline is awaited for a bounded time only: a run
// that never settles must still have its world's patches undone, or
// Date.now, setTimeout and the rest would stay replaced for every later
// test of the file.
describe("a halted seed", () => {
  it("has its world uninstalled when its run never settles", async () => {
    let uninstalled = 0;
    const world = {
      uninstall: () => {
        uninstalled += 1;
      },
    };
    const never = new Promise<never>(() => undefined);
    expect(await awaitHalted(never, world, 0)).toBe(false);
    expect(uninstalled).toBe(1);
  });

  it("leaves the world to its run when the run settles", async () => {
    let uninstalled = 0;
    const world = {
      uninstall: () => {
        uninstalled += 1;
      },
    };
    expect(
      await awaitHalted(Promise.reject(new Error("halted")), world, 60_000),
    ).toBe(true);
    expect(uninstalled).toBe(0);
  });
});
