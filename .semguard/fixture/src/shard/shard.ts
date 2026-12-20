// Examples for .semguard/rules/authenticated-routes.dl, kv-writers.dl
// and worker-holds-no-storage.dl: a function named bad... is caught, one
// named good... is not.

import { exportBatch, type ExportSink } from "../backup/export";
import { errorFields, errorNameFields, log } from "../core/log";
import { handleKv } from "../routes/kv";

declare const env: {
  CONFIG: { put(k: string, v: string): Promise<void> };
  SHARD_MAP: { delete(k: string): Promise<void> };
};
export function badHandler(request: Request) {
  return handleKv(request, "k");
}
export async function badConfigWrite(name: string) {
  await env.CONFIG.put(`client:${name}`, "{}");
  await env.SHARD_MAP.delete("map");
}
export function goodStorage(ctx: { storage: { sql: object } }) {
  return ctx.storage.sql;
}

// Examples for storage-deleteAll-sanctioned.dl, domain-errors-not-thrown-
// over-rpc.dl, clock-orders-nothing.dl and r2-writers.dl (deletes):
// a method named bad... is caught, one named good... (or the one
// sanctioned method) is not. The sanctioned deleteAll is in
// backup-rpcs.ts, as in src/shard/.
type Result<T> = { ok: true; value: T } | { ok: false; error: object };
declare function capture<T>(fn: () => T): Result<T>;
declare function apply(): number;

export class Shard {
  constructor(
    private readonly ctx: { storage: { deleteAll(): Promise<void> } },
    private readonly env: { BACKUPS: R2Bucket; EXPORT?: ExportSink },
  ) {}

  async badWipe(): Promise<Result<void>> {
    await this.ctx.storage.deleteAll();
    return { ok: true, value: undefined };
  }

  goodResult(): Result<number> {
    return capture(() => {
      if (apply() < 0) {
        throw new Error("thrown inside capture, which is fine");
      }
      return apply();
    });
  }
  badThrow(): Result<number> {
    if (apply() < 0) {
      throw new Error("insufficient funds");
    }
    return { ok: true, value: apply() };
  }
  async badRethrow(): Promise<Result<number>> {
    try {
      return { ok: true, value: apply() };
    } catch (error) {
      throw error;
    }
  }
  badUnbracedThrow(): Result<number> {
    if (apply() < 0) throw new Error("insufficient funds");
    return { ok: true, value: apply() };
  }
  goodException(): Result<number> {
    try {
      return { ok: true, value: apply() };
    } catch (error) {
      // semguard: -domain-errors-not-thrown-over-rpc -- an infrastructure error, as src/shard/shard.ts re-throws one
      throw error;
    }
  }

  async sweepExpired(doomed: string[]): Promise<void> {
    await this.env.BACKUPS.delete(doomed);
  }
  async badTrash(doomed: string[]): Promise<void> {
    await this.env.BACKUPS.delete(doomed);
  }

  goodClock(previousVersion: number) {
    const expiresAt = Date.now() + 1_000;
    const version = previousVersion + 1;
    return { version, expiresAt, startedAt: Date.now() };
  }
  badClock() {
    const commitSeq = Date.now();
    const fence = { fenceVersion: Math.max(1, Date.now()) };
    let lsn = 0;
    lsn = Date.now();
    const state = { version: 0 };
    state.version = Date.now();
    return { commitSeq, fence, lsn, state };
  }
  nextAttempt(previous: number): number {
    return Math.max(previous + 1, Date.now());
  }

  // Examples for export-sink-confined.dl and export-errors-logged-by-
  // name.dl: the binding is read in exportBinding, exportBatch is called
  // from exportChanges, and a failed export is logged by its name.
  exportBinding(): ExportSink | null {
    return this.env.EXPORT ?? null;
  }
  badExportBinding(): ExportSink | null {
    return this.env.EXPORT ?? null;
  }
  async exportChanges(sink: ExportSink): Promise<void> {
    try {
      await exportBatch(sink, ["record"]);
    } catch (error) {
      if (apply() < 0) {
        log("warn", "export failed", errorNameFields(error));
      }
      throw error;
    }
  }
  async badExportPath(sink: ExportSink): Promise<void> {
    await exportBatch(sink, ["record"]);
  }
  async goodExportLogged(sink: ExportSink): Promise<void> {
    try {
      await this.exportChanges(sink);
    } catch (error) {
      log("error", "export failed", { ...errorNameFields(error) });
    }
  }
  async goodExportRethrownUnbraced(sink: ExportSink): Promise<void> {
    try {
      await this.exportChanges(sink);
    } catch (error) {
      if (apply() < 0) throw error;
      log("error", "export failed", errorNameFields(error));
    }
  }
  async badExportLogged(sink: ExportSink): Promise<void> {
    try {
      await this.exportChanges(sink);
    } catch (error) {
      log("error", "export failed", { ...errorFields(error) });
    }
  }
  async badExportHandedOn(sink: ExportSink): Promise<void> {
    try {
      await exportBatch(sink, []);
    } catch (failure) {
      log("error", "export failed", describe(failure));
    }
  }
  async goodOtherCatch(): Promise<void> {
    try {
      await this.sweepExpired([]);
    } catch (error) {
      log("error", "sweep failed", errorFields(error));
    }
  }
}

declare function describe(error: unknown): object;

// Examples for alarm-writes-when-due.dl: the alarm of BadAlarmShard
// writes on every run, GoodAlarmShard's only when something is due.
declare function sweep(): number;
declare function due(): boolean;

export class BadAlarmShard {
  write<T>(apply: () => T): T {
    return apply();
  }
  async alarm(): Promise<void> {
    this.write(() => sweep());
  }
}

export class GoodAlarmShard {
  write<T>(apply: () => T): T {
    return apply();
  }
  async alarm(): Promise<void> {
    if (due()) {
      this.write(() => sweep());
    }
    for (const _ of [1]) {
      this.write(() => sweep());
    }
  }
}
