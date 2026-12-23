import { afterEach, describe, expect, it, vi } from "vitest";
import { Directory } from "../../src/index";
import { Model } from "./model";
import { Order } from "./order";

// The simulation's own mistakes, each found by a nightly seed that failed
// though stratadb had done nothing wrong. A seed runs another way after
// any change, so none of them guards against its mistake by itself.

describe("Model.heldBy", () => {
  const suspension = {
    answeredAt: 1,
    drained: true,
    scope: "all",
    resumedAt: null,
    readsUntil: null,
  } as const;

  it("is the earliest suspension's in force, not the latest's", () => {
    const model = new Model();
    expect(model.heldBy("worker")).toBe(Infinity);
    model.suspended("worker", { ...suspension, effectiveBy: 100 });
    model.suspended("worker", { ...suspension, effectiveBy: 200 });
    expect(model.heldBy("worker")).toBe(100);
    model.resumed("worker", 5);
    model.suspended("worker", { ...suspension, effectiveBy: 300 });
    expect(model.heldBy("worker")).toBe(300);
  });
});

describe("Order.leftovers", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Seed 4134: the Directory's promote called a shard, which called the
  // Directory back, where a fault aborted it.
  it.each(["status", "alarm"] as const)(
    "does not wait for a call whose caller, a %s, was aborted",
    async (method) => {
      const order = new Order(true);
      const never = (): Promise<never> => new Promise(() => undefined);
      vi.spyOn(Directory.prototype, method).mockImplementation(() =>
        order.run({ kind: "shard", name: "s", method: "promoteCopy" }, never),
      );
      const undo = order.wrapObjects();
      try {
        const directory = { ctx: { id: { name: "d" } } };
        const start = (): Promise<unknown> =>
          Promise.resolve(
            Reflect.apply(Directory.prototype[method], directory, []),
          );
        void (method === "alarm"
          ? start()
          : order.run({ kind: "directory", name: "d", method }, async () => {
              void start();
            }));
        await order.aborting({ kind: "directory", name: "d" }, async () =>
          Promise.resolve(),
        );
        await order.leftovers();
      } finally {
        undo();
      }
    },
  );
});
