// The logger the examples log through, as src/core/log.ts.

export function log(level: string, message: string, fields: object = {}) {
  console.log(JSON.stringify({ level, message, ...fields }));
}

export function logRef(id: string): string {
  return id.length.toString(16);
}
export function logRefs(ids: readonly string[]): string[] {
  return ids.map(logRef);
}

export function errorFields(error: unknown): object {
  return { errorName: error instanceof Error ? error.name : typeof error };
}
export function errorNameFields(error: unknown): object {
  return { errorName: error instanceof Error ? error.name : typeof error };
}
