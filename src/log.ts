/**
 * Structured logging. Every line is one JSON object so that Workers Logs can
 * filter and group by field (requestId, transferId, shard) instead of
 * searching free text.
 */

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
 */
export function errorFields(error: unknown): LogFields {
  if (error instanceof Error) {
    return {
      errorName: error.name,
      errorMessage: error.message,
      errorStack: error.stack,
    };
  }
  return { errorMessage: String(error) };
}
