// domain-errors-not-thrown-over-rpc on a class of the Directory's chain
// that no list of files names: a method named bad... is caught, one named
// good... is not.

type Result<T> = { ok: true; value: T } | { ok: false; error: object };
declare function settle(): number;

export abstract class DirectoryPlacements {
  goodRefusal(): Result<number> {
    if (settle() < 0) {
      return { ok: false, error: { code: "invalid_request" } };
    }
    return { ok: true, value: settle() };
  }
  async badThrow(): Promise<Result<number>> {
    if (settle() < 0) {
      throw new Error("invalid request");
    }
    return { ok: true, value: settle() };
  }
}
