// tests-inject-time: a test reads the clock and waits real time only
// through test/support/clock.ts (or with a justified exception).
import { clockPast, runtimeNow } from "./support/clock";

declare const scheduler: { wait(ms: number): Promise<void> };

export async function caught(): Promise<number> {
  const now = Date.now();
  const started = performance.now();
  const today = new Date();
  await new Promise((resolve) => setTimeout(resolve, 5));
  setInterval(() => undefined, 10);
  await scheduler.wait(5);
  return now + started + today.getTime();
}

export async function allowed(): Promise<number> {
  const now = runtimeNow();
  await clockPast(now);
  const then = new Date(now);
  // semguard: -tests-inject-time -- shows that nothing happens over an interval
  await new Promise((resolve) => setTimeout(resolve, 50));
  return then.getTime();
}
