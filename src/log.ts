/**
 * Structured logging. Every line is one JSON object so that Workers Logs can
 * filter and group by field (requestId, transferId, shard) instead of
 * searching free text.
 */

import { DomainError } from "./errors";

/** Severity of a log line. */
export type LogLevel = "info" | "warn" | "error";

/** Extra fields attached to a log line. Values must be JSON-serializable. */
export type LogFields = Readonly<Record<string, unknown>>;

/**
 * Writes one structured log line.
 *
 * `Date.now()` is not included: Workers Logs timestamps every line itself,
 * and wall-clock time must never be used for ordering across objects.
 */
export function log(
  level: LogLevel,
  message: string,
  fields: LogFields = {},
): void {
  const line = JSON.stringify({ level, message, ...fields });
  if (level === "error") {
    console.error(line);
  } else if (level === "warn") {
    console.warn(line);
  } else {
    console.log(line);
  }
}

/**
 * Reduces an unknown thrown value to loggable fields. The stack is logged
 * (server side only) because it is the fastest way to find a bug; it is
 * never sent to clients.
 *
 * A {@link DomainError} is logged by its code alone: its message is the
 * reason told to the client, and names what the client named (a key, a
 * transfer or transaction id), which no log line may carry [G1]. Its
 * stack, which repeats the message, is left out with it.
 */
export function errorFields(error: unknown): LogFields {
  if (error instanceof DomainError) {
    return { errorName: error.name, errorCode: error.code };
  }
  if (error instanceof Error) {
    return {
      errorName: error.name,
      errorMessage: error.message,
      errorStack: error.stack,
    };
  }
  return { errorMessage: String(error) };
}

/**
 * Names an id that may carry an account's id (an account id, a transfer
 * id: the client's default is `<from>.<uuid>`) in a log line without
 * writing it: the first 16 hex digits of the SHA-256 of its UTF-8. An
 * operator who has the id finds its lines with
 * `printf %s "$ID" | sha256sum | cut -c1-16`. Synchronous, so that it can
 * be called where no `await` may be (inside `transactionSync`, say).
 * Account ids are guessable, so this hides them from a reader of the
 * logs who does not already have a candidate; it is not a secret.
 */
export function logRef(id: string): string {
  return sha256(new TextEncoder().encode(id)).slice(0, 16);
}

/** `logRef` of each id. */
export function logRefs(ids: readonly string[]): string[] {
  return ids.map(logRef);
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/**
 * SHA-256 (FIPS 180-4) in lowercase hex, synchronously: crypto.subtle's
 * is a promise. For short ids in log lines; test/log.test.ts checks it
 * against crypto.subtle.
 */
function sha256(message: Uint8Array): string {
  const length = message.byteLength;
  // The message, a 1 bit, zeros, and its length in bits (64 bits).
  const blocks = Math.ceil((length + 9) / 64);
  const padded = new Uint8Array(blocks * 64);
  padded.set(message);
  padded[length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(length / 0x20000000));
  view.setUint32(padded.length - 4, (length * 8) >>> 0);
  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c,
    0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);
  const word = (array: Uint32Array, i: number): number => array[i] ?? 0;
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  for (let block = 0; block < blocks; block++) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(block * 64 + i * 4);
    }
    for (let i = 16; i < 64; i++) {
      const x = word(w, i - 15);
      const y = word(w, i - 2);
      const s0 = rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3);
      const s1 = rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10);
      w[i] = word(w, i - 16) + s0 + word(w, i - 7) + s1;
    }
    const v = Uint32Array.from(h);
    for (let i = 0; i < 64; i++) {
      const [a, b, c, d, e, f, g, hh] = [0, 1, 2, 3, 4, 5, 6, 7].map((j) =>
        word(v, j),
      ) as [number, number, number, number, number, number, number, number];
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const choice = (e & f) ^ (~e & g);
      const t1 = hh + s1 + choice + word(SHA256_K, i) + word(w, i);
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const majority = (a & b) ^ (a & c) ^ (b & c);
      // Uint32Array stores each modulo 2^32.
      v.set([t1 + s0 + majority, a, b, c, d + t1, e, f, g]);
    }
    for (let j = 0; j < 8; j++) {
      h[j] = word(h, j) + word(v, j);
    }
  }
  return [...h].map((word) => word.toString(16).padStart(8, "0")).join("");
}
