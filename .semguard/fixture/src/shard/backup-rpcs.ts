// Example for .semguard/rules/storage-deleteAll-sanctioned.dl: the one
// sanctioned deleteAll, in the class of the Shard's chain that holds it
// in src/shard/backup-rpcs.ts, is not caught (shard.ts has one that is).

type Result<T> = { ok: true; value: T } | { ok: false; error: object };

export class ShardBackup {
  constructor(
    private readonly ctx: { storage: { deleteAll(): Promise<void> } },
  ) {}

  async discardCopy(): Promise<Result<void>> {
    await this.ctx.storage.deleteAll();
    return { ok: true, value: undefined };
  }
}
