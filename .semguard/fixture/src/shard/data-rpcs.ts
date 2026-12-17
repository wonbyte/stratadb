// Examples for .semguard/rules/no-await-in-transactionSync.dl and
// inherited-async-listed-typed.dl: a method named bad... is caught, one
// named good... is not. Found in review: a promise-returning method
// inherited from another file (base.ts), and a callback passed to
// `this.write`, were not seen.

import { ShardBase } from "./base";

export class ShardData extends ShardBase {
  async flushHere(): Promise<void> {}

  async goodInherited(): Promise<number> {
    const n = this.write(() => this.record());
    const m = this.ctx.storage.transactionSync(() => this.record() + n);
    await this.scheduleAlarm();
    return m;
  }

  badInherited(): void {
    this.ctx.storage.transactionSync(() => {
      void this.scheduleAlarm();
    });
    this.write(() => {
      void this.scheduleAlarm();
      void this.flushHere();
    });
  }

  async badUnlisted(): Promise<void> {
    await this.refreshLater();
  }
}
