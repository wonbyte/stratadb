/**
 * A cryptographic digest for telling requests apart.
 */

/**
 * Returns the SHA-256 digest of `text` (as UTF-8) in lowercase hex.
 *
 * Used to fingerprint a write together with its idempotency key, so that
 * a retry (same key, same request) can be told from a key reused for a
 * different request. A weak hash would let two different requests collide
 * and be treated as the same one.
 */
export async function sha256Hex(text: string | Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    typeof text === "string" ? new TextEncoder().encode(text) : text,
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}
