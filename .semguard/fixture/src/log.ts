// The logger the examples log through, as src/log.ts.

export function log(level: string, message: string, fields: object = {}) {
  console.log(JSON.stringify({ level, message, ...fields }));
}
