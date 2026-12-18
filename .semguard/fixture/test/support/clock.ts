// tests-inject-time: the one module of test/ that reads the clock.
export function runtimeNow(): number {
  return Date.now();
}

export async function clockPast(time: number): Promise<void> {
  while (Date.now() <= time) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

export const START_EARLY_TIMEOUT_MS = 30_000;

export async function startEarlyInBudgetWindow(): Promise<number> {
  await clockPast(Date.now());
  return Date.now();
}
