import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  BucketOwnedElsewhere,
  claimBucket,
  OWNER_KEY,
} from "../../src/core/bucket-owner";
import worker from "../../src/index";
import { unique } from "../support/helpers";

type WorkerRequest = Parameters<typeof worker.fetch>[0];

/** A bucket of one object at a time, with `put`'s "only if absent". */
function memoryBucket(initial: Record<string, string> = {}): {
  bucket: R2Bucket;
  objects: Map<string, string>;
} {
  const objects = new Map(Object.entries(initial));
  const bucket = {
    get: (key: string) =>
      Promise.resolve(
        objects.has(key)
          ? { text: () => Promise.resolve(objects.get(key)) }
          : null,
      ),
    put: (key: string, value: string, options?: { onlyIf?: Headers }) => {
      if (options?.onlyIf?.get("if-none-match") === "*" && objects.has(key)) {
        return Promise.resolve(null);
      }
      objects.set(key, value);
      return Promise.resolve({});
    },
  } as unknown as R2Bucket;
  return { bucket, objects };
}

describe("the backup bucket's owner", () => {
  it("claims an unclaimed bucket for its deployment", async () => {
    const { bucket, objects } = memoryBucket();
    await claimBucket(bucket, "alpha");
    expect(objects.get(OWNER_KEY)).toBe("alpha");
    await claimBucket(bucket, "alpha");
  });

  it("refuses a bucket another deployment claimed", async () => {
    // Before, two deployments given one bucket wrote over each other's
    // backups and swept each other's large values (security audit).
    const { bucket, objects } = memoryBucket({ [OWNER_KEY]: "alpha" });
    await expect(claimBucket(bucket, "beta")).rejects.toBeInstanceOf(
      BucketOwnedElsewhere,
    );
    expect(objects.get(OWNER_KEY)).toBe("alpha");
  });

  it("keeps the first claim when two deployments race", async () => {
    const { bucket } = memoryBucket();
    const results = await Promise.allSettled([
      claimBucket(bucket, "alpha"),
      claimBucket(bucket, "beta"),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual([
      "fulfilled",
      "rejected",
    ]);
  });

  it("stores no large value from a deployment the bucket is not", async () => {
    await claimBucket(env.BACKUPS, env.DEPLOYMENT);
    const key = unique("elsewhere");
    const request = new Request(
      `https://stratadb.test/kv/${encodeURIComponent(key)}`,
      {
        method: "PUT",
        headers: {
          authorization: `Bearer ${env.API_TOKEN}`,
          "content-type": "application/octet-stream",
        },
        body: new Uint8Array([0xff, 0xfe, 0x00]),
      },
    ) as WorkerRequest;
    const response = await worker.fetch(
      request,
      // DEPLOYMENT is typed as cloudflare.config.ts's value; another deployment's
      // is any other name.
      {
        ...env,
        DEPLOYMENT: `other-${env.DEPLOYMENT}`,
      } as unknown as Cloudflare.Env,
      createExecutionContext(),
    );
    expect(response.status).toBe(500);
    await response.body?.cancel();
    const listed = await env.BACKUPS.list({ prefix: "blobs/" });
    const read = await worker.fetch(
      new Request(`https://stratadb.test/kv/${encodeURIComponent(key)}`, {
        headers: { authorization: `Bearer ${env.API_TOKEN}` },
      }) as WorkerRequest,
      env,
      createExecutionContext(),
    );
    expect(read.status).toBe(404);
    await read.body?.cancel();
    expect(listed.objects.length).toBe(0);
  });
});
