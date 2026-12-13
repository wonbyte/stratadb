// Examples for .semguard/rules/kv-writers.dl: the owner of CONFIG writes
// it.

declare const env: { CONFIG: { put(k: string, v: string): Promise<void> } };
export async function goodConfigWrite(config: object) {
  await env.CONFIG.put("config", JSON.stringify(config));
}
export const IMPORTED_HEADER = "x-stratadb-caller";
