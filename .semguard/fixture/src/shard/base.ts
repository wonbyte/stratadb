// Examples for .semguard/rules/no-await-in-transactionSync.dl and
// inherited-async-listed-typed.dl across files, as in src/shard/: the
// base of a class chain. data-rpcs.ts extends it; its methods named
// bad... are caught, those named good... are not.

export type Sync<T> = (() => T) &
  (T extends PromiseLike<unknown> ? never : unknown);

export abstract class ShardBase {
  constructor(
    protected readonly ctx: {
      storage: { transactionSync<T>(fn: () => T): T };
    },
  ) {}

  /** Runs `apply` in one transaction, as the Shard's `write` does. */
  protected write<T>(apply: Sync<T>): T {
    return this.ctx.storage.transactionSync(() => apply());
  }

  /** Runs `apply` and rolls it back, as the Shard's `rehearse` does. */
  protected rehearse<T>(apply: Sync<T>): T {
    return apply();
  }

  /** On the rules' `inherited_async` list. */
  protected async scheduleAlarm(): Promise<void> {}

  /** Not on the list: a call of it from data-rpcs.ts is caught. */
  protected async refreshLater(): Promise<void> {}

  protected record(): number {
    return 1;
  }
}
