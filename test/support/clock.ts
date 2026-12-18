/**
 * The one place tests read the wall clock or wait for real time (semguard
 * `tests-inject-time`).
 *
 * A test's outcome must not depend on when it runs: what time of day, how
 * close to the end of an hour or a rate limit window, how loaded the
 * machine is. So a test hands the code under test its time where the code
 * takes one (`now`, a `RetryPolicy`, `ReadDeps`, `vi.spyOn(Date, "now")`),
 * and otherwise goes through these helpers, each of which says what it is
 * for. A real wait that none of them covers carries a
 * `// semguard: -tests-inject-time -- <reason>` comment a reviewer can
 * judge. The motivating flake: a budget test failed in the last 30
 * seconds of every UTC hour, because its client slept into the next
 * window (07bf9ae).
 *
 * workerd moves `Date.now()` only across I/O, and the Durable Objects of
 * a test run read the same clock as the test.
 */

import { env } from "cloudflare:workers";

/**
 * The runtime's clock: the `Date.now()` the code under test reads. Only
 * for times the code itself compares with its own clock: an alarm due now
 * (`setAlarm(runtimeNow())`), a stamp or deadline the code set from its
 * clock (`expiresAt > runtimeNow()`), a token's `iat`/`exp`, a record aged
 * into the past. Never to decide what a test expects of a window or a
 * boundary: for that, `startEarlyInWindow`.
 */
export function runtimeNow(): number {
  return Date.now();
}

let probes = 0;

/**
 * Resolves once `runtimeNow()` is past `time`. workerd moves its clock only
 * across I/O, so each turn reads a KV key that is not there: no timer.
 */
export async function clockPast(time: number): Promise<void> {
  probes += 1;
  const probe = `clock-probe-${probes}`;
  while (Date.now() <= time) {
    // semguard: -typescript/no-await-in-loop -- each read moves workerd's clock
    await env.CONFIG.get(probe);
  }
}

/**
 * An instant strictly after everything done before the call and strictly
 * before everything done after it: a point-in-time restore's `time`
 * between two writes, with no sleep.
 */
export async function instantBetween(): Promise<number> {
  await clockPast(Date.now());
  const time = Date.now();
  await clockPast(time);
  return time;
}

/**
 * Measures how long something took on the runtime's clock: for an upper
 * bound on a bounded operation (a long poll returning early, a check that
 * must stay fast), never for an exact duration.
 */
export function stopwatch(): () => number {
  const started = Date.now();
  return () => Date.now() - started;
}

/**
 * Waits, if needed, until at least `minRemainingMs` are left of the
 * current window of `periodMs` (fixed windows from the epoch, as the rate
 * limiter and the write budgets count), so that a test's burst of
 * requests falls inside one window whenever it runs. Returns that
 * window's number. The one real wait here: at most `minRemainingMs` plus
 * a little, and only when a run starts near the end of a window.
 */
export async function startEarlyInWindow(
  periodMs: number,
  minRemainingMs: number,
): Promise<number> {
  const remaining = periodMs - (Date.now() % periodMs);
  if (remaining < minRemainingMs) {
    // A little past the boundary, so clock skew between this isolate and
    // whatever counts the window cannot leave the burst in the old one.
    await scheduler.wait(remaining + 100);
  }
  return Math.floor(Date.now() / periodMs);
}

/** One hour: the write budgets' window; a day's window ends on an hour. */
const HOUR_MS = 60 * 60 * 1_000;

/**
 * For a test that counts writes or spend against a client's budget: its
 * requests fall in one budget window (an hour, or a day, whose ends are
 * ends of hours too), however close to the hour it starts.
 */
export function startEarlyInBudgetWindow(): Promise<number> {
  return startEarlyInWindow(HOUR_MS, 15_000);
}
