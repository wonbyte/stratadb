// Examples for .semguard/rules/r2-writers.dl: the owner of large values'
// objects writes and deletes them.

export async function goodUpload(bucket: R2Bucket, bytes: ArrayBuffer) {
  await bucket.put(`blobs/${crypto.randomUUID()}`, bytes);
}
export async function goodDiscard(bucket: R2Bucket, id: string) {
  await bucket.delete(`blobs/${id}`);
}
