// Examples for .semguard/rules/feed-bindings-confined.dl: the feeds'
// bindings are read only in src/backup/feed-bindings.ts, and a queue's
// sendBatch is called only in pushBatch (./push.ts). A function named
// bad... is caught, one named good... is not.

export interface Queue {
  sendBatch(messages: readonly unknown[]): Promise<void>;
}

export function badQueueRead(env: { CHANGES_QUEUE?: Queue }): unknown {
  return env.CHANGES_QUEUE;
}
export function badVectorsRead(env: Record<string, unknown>): unknown {
  return env["SEARCH_VECTORS"];
}
export function badAiDestructured(env: { AI?: unknown }): unknown {
  const { AI } = env;
  return AI;
}

export async function badSend(queue: Queue): Promise<void> {
  await queue.sendBatch([]);
}
export function goodOtherMember(item: { ai: number }): number {
  return item.ai;
}
