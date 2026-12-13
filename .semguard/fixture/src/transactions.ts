// Examples for .semguard/rules/no-await-in-transactionSync.dl: a method
// named bad... is caught, one named good... is not.

declare const storage: { transactionSync<T>(fn: () => T): T };
declare function apply(): number;

async function save(): Promise<void> {}

export class Example {
  async flush(): Promise<void> {}
  record(): number {
    return apply();
  }

  async goodTransaction(): Promise<number> {
    const n = storage.transactionSync(() => this.record() + apply());
    await this.flush();
    return n;
  }

  async badTransaction(): Promise<void> {
    storage.transactionSync(async () => {
      await save();
    });
    storage.transactionSync(() => {
      void this.flush();
      void save();
    });
  }
}
