// For .semguard/rules/feed-bindings-confined.dl: pushBatch, the one
// sender to the changes queue, is not caught.
import type { Queue } from "./feeds";

export async function pushBatch(queue: Queue): Promise<void> {
  await queue.sendBatch([]);
}
