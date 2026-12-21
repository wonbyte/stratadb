// Examples for .semguard/rules/domain-errors-not-thrown-over-rpc.dl on a
// class of the Coordinator's chain (src/coordinator/transfers.ts): a
// method named bad... is caught, one named good... is not.

type Result<T> = { ok: true; value: T } | { ok: false; error: object };
declare function settle(): number;

export abstract class CoordinatorTransfers {
  goodRefusal(): Result<number> {
    if (settle() < 0) {
      return { ok: false, error: { code: "insufficient_funds" } };
    }
    return { ok: true, value: settle() };
  }
  badThrow(): Result<number> {
    if (settle() < 0) {
      throw new Error("insufficient funds");
    }
    return { ok: true, value: settle() };
  }
}
