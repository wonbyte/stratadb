/**
 * Large values: values above the 64 KiB a shard row holds, up to
 * MAX_LARGE_VALUE_BYTES, kept in R2.
 *
 * The bytes go to R2 first, under a name unique to this one write; the
 * shard then commits a normal version whose value is "" and whose `blob`
 * column holds the reference. Everything else (versions, conditions,
 * idempotency, snapshots, slot moves, backups) works exactly as for small
 * values, because to the shard it is a small value. Readers fetch the bytes
 * from R2 by the reference.
 *
 * Lifetime of an object
 *  - A write that fails (a failed condition, say) or turns out to be a
 *    replay of an earlier request's deletes the object it uploaded at
 *    once, unless some send of it ended without an answer: that send may
 *    have been applied, and its version then refers to the object.
 *  - When garbage collection drops the last version that refers to an
 *    object, the shard schedules its deletion for BLOB_GRACE_MS later,
 *    beyond the reach of backups, so a point-in-time restore still finds
 *    it.
 *  - A Worker that dies between upload and commit, or a request that
 *    ends without knowing whether its write applied, leaves an object no
 *    version refers to (an orphan). The Directory's orphan sweep
 *    (orphan-sweep.ts) finds objects older than a day that no shard
 *    references and puts them in a shard's trash, with the same grace
 *    period.
 *
 * A reference reads `<size>:<id>`: the byte size, for listings, and the id
 * of the object (`blobs/<id>` in the backup bucket).
 */

import { DomainError } from "../core/errors";
import { sha256Hex } from "../core/digest";

/** The largest value accepted, in bytes. */
export const MAX_LARGE_VALUE_BYTES = 25 * 1024 * 1024;

/** Where the objects of large values are, in the backup bucket. */
export const BLOB_KEY_PREFIX = "blobs/";

/** The id of a reference's R2 object: what follows the first ":". */
export function blobObjectId(blob: string): string {
  return blob.slice(blob.indexOf(":") + 1);
}

/** The R2 object of a reference. */
export function blobObjectKey(blob: string): string {
  return `${BLOB_KEY_PREFIX}${blobObjectId(blob)}`;
}

/** The byte size a reference records. */
export function blobSize(blob: string): number {
  return Number(blob.slice(0, blob.indexOf(":")));
}

/** A value uploaded to R2, ready to be committed. */
export interface UploadedBlob {
  /** The reference to store with the version. */
  readonly blob: string;
  /**
   * A digest of the bytes, standing in for the value in the request
   * fingerprint: a retry uploads again, under a new id, but the same bytes
   * must count as the same request.
   */
  readonly digest: string;
}

/** How a value's bytes are served: text, or (not valid UTF-8) binary. */
export const TEXT_TYPE = "text/plain; charset=utf-8";
export const BINARY_TYPE = "application/octet-stream";

/**
 * The reference and digest a large value would be committed with, without
 * uploading it: what a dry run of its write sends (the digest is what the
 * request is fingerprinted by; the reference, unique as always, names no
 * object and is never kept).
 * @throws DomainError `payload_too_large` above MAX_LARGE_VALUE_BYTES.
 */
export async function describeBlob(
  bytes: ArrayBuffer | Uint8Array,
): Promise<UploadedBlob> {
  if (bytes.byteLength > MAX_LARGE_VALUE_BYTES) {
    throw new DomainError(
      "payload_too_large",
      `a value can be at most ${MAX_LARGE_VALUE_BYTES} bytes`,
    );
  }
  const blob = `${bytes.byteLength}:${crypto.randomUUID()}`;
  const digest = await sha256Hex(
    bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes),
  );
  return { blob, digest: `blob:${digest}` };
}

/**
 * Uploads a large value to R2 (or a binary one, of any size).
 * @throws DomainError `payload_too_large` above MAX_LARGE_VALUE_BYTES.
 */
export async function uploadBlob(
  bucket: R2Bucket,
  bytes: ArrayBuffer | Uint8Array,
  binary = false,
): Promise<UploadedBlob> {
  const described = await describeBlob(bytes);
  await bucket.put(blobObjectKey(described.blob), bytes, {
    httpMetadata: { contentType: binary ? BINARY_TYPE : TEXT_TYPE },
  });
  return described;
}

/**
 * Copies a stored value's object to a new one of its own (references are
 * one write's own), as a stream: a value can be 25 MiB, and a request can
 * copy several. R2 checks the copy against the source's MD5, and refuses
 * a body that ends short of its length. Returns the copy's reference, or
 * null when the object is gone or is not of the size `blob` records.
 */
export async function copyBlob(
  bucket: R2Bucket,
  blob: string,
): Promise<string | null> {
  const source = await bucket.get(blobObjectKey(blob));
  if (source === null) {
    return null;
  }
  if (source.size !== blobSize(blob)) {
    await source.body.cancel();
    return null;
  }
  const copy = `${source.size}:${crypto.randomUUID()}`;
  const md5 = source.checksums.md5;
  await bucket.put(blobObjectKey(copy), source.body, {
    httpMetadata: {
      contentType:
        source.httpMetadata?.contentType === BINARY_TYPE
          ? BINARY_TYPE
          : TEXT_TYPE,
    },
    ...(md5 === undefined ? {} : { md5 }),
  });
  return copy;
}

/** Deletes an uploaded object a write did not keep. Never throws. */
export async function discardBlob(
  bucket: R2Bucket,
  blob: string,
): Promise<void> {
  try {
    await bucket.delete(blobObjectKey(blob));
  } catch {
    // An orphan costs storage only, and the orphan sweep collects it; the
    // next attempt is no better.
  }
}

/**
 * Reads a large value's bytes.
 * @throws DomainError `internal` when the object is missing, which would
 *   mean a reference outlived its object: a bug, not a client error.
 */
export async function readBlob(
  bucket: R2Bucket,
  blob: string,
): Promise<R2ObjectBody> {
  const object = await bucket.get(blobObjectKey(blob));
  if (object === null) {
    throw new DomainError("internal", "a large value's bytes are missing");
  }
  return object;
}
