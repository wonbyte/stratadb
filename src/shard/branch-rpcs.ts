/**
 * The Shard's branch RPCs (kv/branches.ts): one class of its chain (see
 * shard.ts). Each is a data RPC of the routes (semguard
 * `data-routes-call-allowed-rpcs`) and safe to repeat (`idempotent-retries`):
 * a branch is made under the id the Worker drew once per request, a write
 * is replayed under its idempotency key, and the proposal's steps are
 * keyed by the proposal's.
 */

import { boundClientId } from "../core/client-id";
import { sha256Hex } from "../core/digest";
import { capture, type Result } from "../core/errors";
import {
  branchContents,
  createBranch,
  discardBranch,
  proposingKey,
  freezeBranch,
  markProposed,
  nextBranchExpiry,
  readBranch,
  reopenBranch,
  scanBranch,
  writeBranch,
  type BranchContents,
  type BranchItem,
  type BranchScanPage,
  type BranchView,
  type CreatedBranch,
  type BranchWrite,
  type BranchWriteOutcome,
} from "../kv/branches";
import { MAX_BATCH_KEYS } from "../core/validation";
import { ShardData } from "./data-rpcs";

/** The shortest wait before an alarm that deletes expired branches. */
const BRANCH_SWEEP_DELAY_MS = 5_000;

/**
 * Branches of key prefixes. One class of the Shard's chain (see
 * shard.ts).
 */
export abstract class ShardBranches extends ShardData {
  /**
   * One synchronous transaction of the branch tables, for the steps that
   * are the proposal's bookkeeping or a discard. Not `write`: they have
   * no change log to ship and wake no reader waiting for a commit. A
   * client's own writes (making a branch, writing it, freezing it for a
   * proposal) go through `writeAs` instead, which refuses a suspended
   * client's (THREAT-MODEL.md I63).
   */
  private branchTxn<T>(apply: () => T): T {
    return this.ctx.storage.transactionSync(apply);
  }

  /** How a branch reads the base: as of now, waiting for commits. */
  private branchReading(): { now: number; waitForCommits: true } {
    return { now: Date.now(), waitForCommits: true };
  }

  /** Makes a branch of `prefix` for `client` (or answers it again). */
  async createBranch(branch: {
    readonly id: string;
    readonly client: string;
    readonly prefix: string;
    readonly ttlMs: number;
    readonly idempotencyKey?: string;
    readonly fingerprint?: string;
    /** The client record's id (kv/branches.ts createBranch); absent from an older Worker. */
    readonly clientId?: string | null;
    /** The client record's creation time (kv/branches.ts createBranch). */
    readonly clientCreatedAt?: number | null;
  }): Promise<Result<CreatedBranch>> {
    const made = capture(() =>
      // As the client's: refused here once its suspension reached the
      // shard (THREAT-MODEL.md I63), whatever the Worker's gate said; a
      // keyed request sent again is answered its branch (it makes
      // nothing), as the data RPCs answer their replays.
      this.writeAs(
        branch.client,
        () => createBranch(this.sql, branch, Date.now()),
        (made) => made.replayed === true,
      ),
    );
    if (made.ok) {
      await this.armBranchExpiry();
    }
    return made;
  }

  /** Reads keys through a branch (at most a batch read's). */
  branchRead(
    id: string,
    client: string,
    keys: readonly string[],
    clientCreatedAt: number | null = null,
    clientId: string | null = null,
  ): Result<{
    readonly snapshot: number;
    readonly items: readonly BranchItem[];
  }> {
    return capture(() =>
      readBranch(
        this.sql,
        id,
        client,
        keys,
        this.branchReading(),
        MAX_BATCH_KEYS,
        boundClientId(clientId, clientCreatedAt),
      ),
    );
  }

  /** One page of a scan through a branch. */
  branchScan(
    id: string,
    client: string,
    scan: {
      readonly prefix: string;
      readonly after: string | null;
      readonly limit: number;
      readonly withValues: boolean;
    },
    clientCreatedAt: number | null = null,
    clientId: string | null = null,
  ): Result<BranchScanPage> {
    return capture(() =>
      scanBranch(
        this.sql,
        id,
        client,
        scan,
        this.branchReading(),
        boundClientId(clientId, clientCreatedAt),
      ),
    );
  }

  /** Writes (or deletes) one key on a branch. */
  async branchWrite(
    id: string,
    client: string,
    write: BranchWrite,
    idempotencyKey: string,
    clientCreatedAt: number | null = null,
    clientId: string | null = null,
  ): Promise<Result<BranchWriteOutcome>> {
    const fingerprint = await sha256Hex(
      JSON.stringify([
        "branch-write",
        write.key,
        write.value,
        write.ttlMs,
        write.condition,
      ]),
    );
    return capture(() =>
      this.writeAs(
        client,
        () =>
          writeBranch(
            this.sql,
            id,
            client,
            write,
            idempotencyKey,
            fingerprint,
            this.branchReading(),
            boundClientId(clientId, clientCreatedAt),
          ),
        // A suspended client may still learn what an earlier write did.
        (outcome) => outcome.replayed,
      ),
    );
  }

  /** What a branch wrote, and the base's items of those keys now. */
  branchDiff(
    id: string,
    client: string,
    prefix: string,
    clientCreatedAt: number | null = null,
    clientId: string | null = null,
  ): Result<BranchContents> {
    return capture(() =>
      branchContents(
        this.sql,
        id,
        client,
        prefix,
        this.branchReading(),
        boundClientId(clientId, clientCreatedAt),
      ),
    );
  }

  /** Closes a branch to writes for a proposal (see freezeBranch). */
  freezeBranch(
    id: string,
    client: string,
    prefix: string,
    proposalKey: string,
    clientCreatedAt: number | null = null,
    clientId: string | null = null,
  ): Result<BranchContents> {
    return capture(() =>
      this.writeAs(client, () =>
        freezeBranch(
          this.sql,
          id,
          client,
          prefix,
          proposalKey,
          this.branchReading(),
          boundClientId(clientId, clientCreatedAt),
        ),
      ),
    );
  }

  /** Opens a branch again after its proposal was refused. */
  reopenBranch(
    id: string,
    client: string,
    prefix: string,
    proposalKey: string,
    clientCreatedAt: number | null = null,
    clientId: string | null = null,
  ): Result<boolean> {
    return capture(() =>
      this.branchTxn(() =>
        reopenBranch(
          this.sql,
          id,
          client,
          prefix,
          proposalKey,
          boundClientId(clientId, clientCreatedAt),
        ),
      ),
    );
  }

  /** Records the change set a branch became; drops what it wrote. */
  markBranchProposed(
    id: string,
    client: string,
    prefix: string,
    proposalKey: string,
    changeset: string,
    clientCreatedAt: number | null = null,
    clientId: string | null = null,
  ): Result<BranchView> {
    return capture(() =>
      this.branchTxn(() =>
        markProposed(
          this.sql,
          id,
          client,
          prefix,
          proposalKey,
          changeset,
          Date.now(),
          boundClientId(clientId, clientCreatedAt),
        ),
      ),
    );
  }

  /**
   * Throws a branch away. One being proposed goes only with `unstaged`,
   * its proposal's key, which the Worker found nothing staged under (a
   * shard from before it ignores the argument and refuses).
   */
  discardBranch(
    id: string,
    client: string,
    prefix: string,
    unstaged?: string,
    clientCreatedAt: number | null = null,
    clientId: string | null = null,
  ): Result<boolean> {
    return capture(() =>
      this.branchTxn(() =>
        discardBranch(
          this.sql,
          id,
          client,
          prefix,
          Date.now(),
          unstaged,
          boundClientId(clientId, clientCreatedAt),
        ),
      ),
    );
  }

  /** The key a branch is being proposed under; null when it is not. */
  branchProposalKey(
    id: string,
    client: string,
    prefix: string,
    clientCreatedAt: number | null = null,
    clientId: string | null = null,
  ): Result<string | null> {
    return capture(() =>
      proposingKey(
        this.sql,
        id,
        client,
        prefix,
        Date.now(),
        boundClientId(clientId, clientCreatedAt),
      ),
    );
  }

  /**
   * Brings the alarm forward to the next branch's expiry, when it is due
   * later or not set. Run when a branch is made and after each alarm run
   * (shard.ts), never on another path: a shard without branches pays
   * nothing for them.
   */
  protected async armBranchExpiry(): Promise<void> {
    const next = nextBranchExpiry(this.sql);
    if (next === null) {
      return;
    }
    // Expired branches left over (a batch's worth at a time) come back
    // after a short wait, never in a spin.
    const at = Math.max(next, Date.now() + BRANCH_SWEEP_DELAY_MS);
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > at) {
      this.alarmAt = at;
      await this.ctx.storage.setAlarm(at);
    }
  }
}
