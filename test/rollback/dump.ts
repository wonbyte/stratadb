/** What a write phase hands the other release (write.phase.ts). */
import type { CacheEntry } from "./cache";
import type { RecordedCall, Replayed } from "./rpc";
import type { Snapshot } from "./snapshot";
import type { Manifest } from "./workload";

export interface Dump {
  readonly manifest: Manifest;
  readonly snapshot: Snapshot;
  /** Every call into an object the writing release made. */
  readonly calls?: readonly RecordedCall[];
  /** Those calls replayed by the writing release on `snapshot`. */
  readonly replayed?: readonly Replayed[];
  /** The writing release's objects' methods, by binding. */
  readonly methods?: Readonly<Record<string, readonly string[]>>;
  /** The Cache API entries it put. */
  readonly cache?: readonly CacheEntry[];
}
