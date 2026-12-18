// tests-inject-time: the clock through `globalThis`, aliases, `Date()`
// without `new` and `new Date(undefined)`; and a start-early wait in a hook.
import {
  runtimeNow,
  START_EARLY_TIMEOUT_MS,
  startEarlyInBudgetWindow,
} from "./support/clock";

declare const scheduler: { wait(ms: number): Promise<void> };
declare function beforeEach(fn: () => unknown, timeout?: number): void;

export async function caught(): Promise<number> {
  const a = globalThis.Date.now();
  const D = Date;
  const b = D.now();
  const { now } = Date;
  const c = now();
  const clock = Date.now;
  const d = clock();
  const e = Date();
  const f = new Date(undefined);
  const g = globalThis.performance.now();
  const wait = scheduler.wait;
  await wait(1);
  const s = scheduler;
  await s.wait(1);
  return a + b + c + d + e.length + f.getTime() + g;
}

beforeEach(startEarlyInBudgetWindow);
beforeEach(async () => {
  await startEarlyInBudgetWindow();
});

export function allowed(): number {
  const D = Date;
  const parsed = D.parse("2026-01-01");
  const then = new Date(runtimeNow());
  return parsed + then.getTime() + Date.UTC(2026, 0, 1);
}

beforeEach(startEarlyInBudgetWindow, START_EARLY_TIMEOUT_MS);
beforeEach(async () => {
  await startEarlyInBudgetWindow();
}, START_EARLY_TIMEOUT_MS);
