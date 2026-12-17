/**
 * Which deployment the backup bucket belongs to.
 *
 * The bucket is named in cloudflare.config.ts, not derived from the Worker's
 * name, and its keys carry no deployment: change logs and snapshots are
 * `shards/<shard>/...` and every deployment names its shards `shard-<n>`,
 * large values are `blobs/<id>`. Two deployments given one bucket would
 * write over each other's backups, and each one's pruning and orphan
 * sweep would delete the other's history and live large values.
 *
 * So the first write claims the bucket: an object at {@link OWNER_KEY}
 * holding `DEPLOYMENT`. A deployment that finds another name there writes
 * and deletes nothing in it (an infrastructure error, logged by the
 * caller) until an operator gives it a bucket of its own. Reads, for a
 * restore, are not checked: a restore names its source explicitly.
 */

/** The object that names the bucket's deployment. */
export const OWNER_KEY = "stratadb/deployment";

/** Thrown when the bucket belongs to another deployment. */
export class BucketOwnedElsewhere extends Error {
  constructor() {
    super(
      "the backup bucket belongs to another deployment: give this one a bucket of its own (cloudflare.config.ts env.BACKUPS)",
    );
    this.name = "BucketOwnedElsewhere";
  }
}

/**
 * Buckets this isolate has seen claimed for its deployment. Only the
 * answer is remembered, never a pending check.
 */
const claimed = new WeakMap<R2Bucket, string>();

/**
 * Claims `bucket` for `deployment` if no deployment has, and checks that
 * it is this one's.
 *
 * @throws BucketOwnedElsewhere when another deployment claimed it.
 */
export async function claimBucket(
  bucket: R2Bucket,
  deployment: string,
): Promise<void> {
  if (deployment.trim().length === 0) {
    throw new Error("DEPLOYMENT must be a non-empty string");
  }
  if (claimed.get(bucket) === deployment) {
    return;
  }
  let owner = await readOwner(bucket);
  if (owner === null) {
    // Only if still unclaimed (`If-None-Match: *`, a conditional header
    // R2 supports): of two first writers, one wins and the other reads
    // its name below.
    await bucket.put(OWNER_KEY, deployment, {
      onlyIf: new Headers({ "if-none-match": "*" }),
    });
    owner = await readOwner(bucket);
  }
  if (owner !== deployment) {
    throw new BucketOwnedElsewhere();
  }
  claimed.set(bucket, deployment);
}

async function readOwner(bucket: R2Bucket): Promise<string | null> {
  const object = await bucket.get(OWNER_KEY);
  return object === null ? null : await object.text();
}

/**
 * `bucket`, once it is known to be `deployment`'s: every write and delete
 * goes through here.
 *
 * @throws BucketOwnedElsewhere when another deployment claimed it.
 */
export async function ownedBucket(
  bucket: R2Bucket,
  deployment: string,
): Promise<R2Bucket> {
  await claimBucket(bucket, deployment);
  return bucket;
}
