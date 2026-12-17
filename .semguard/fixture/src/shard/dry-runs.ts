// Examples for .semguard/rules/dry-runs-write-nothing.dl: a method named
// dryRunBad... is caught, dryRunGood... is not.

import { ShardBase } from "./base";

declare function callOwner(key: string): number;

export class ShardDryRuns extends ShardBase {
  dryRunGood(): number {
    return this.rehearse(() => this.record());
  }

  dryRunBadWrites(): number {
    return this.write(() => this.record());
  }

  dryRunBadNoRehearsal(): number {
    return this.record();
  }

  dryRunBadReachesOut(): number {
    return this.rehearse(() => callOwner("k"));
  }

  // Not a dry run: may write.
  goodWrite(): number {
    return this.write(() => this.record());
  }
}
