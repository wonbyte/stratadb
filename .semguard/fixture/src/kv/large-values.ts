// Examples for .semguard/rules/r2-writers.dl: the owner of large values'
// objects writes them, and deletes them only in `discardBlob`.

export async function goodUpload(bucket: R2Bucket, bytes: ArrayBuffer) {
  await bucket.put(`blobs/${crypto.randomUUID()}`, bytes);
}
export async function discardBlob(bucket: R2Bucket, id: string) {
  await bucket.delete(`blobs/${id}`);
}
export async function badDelete(bucket: R2Bucket, id: string) {
  await bucket.delete(`blobs/${id}`);
}
