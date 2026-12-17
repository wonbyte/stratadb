// Examples for .semguard/rules/no-await-in-transactionSync.dl: the
// `transaction` parameter of restoreFromBackup runs its argument in one
// transaction, as in src/backup/backup.ts. Found in review: a callback
// passed to it was not seen. The call after a "bad" comment is caught;
// the others are not.

declare function readSegment(): Promise<string[]>;
declare function applyRow(row: string): void;

export async function restoreFromBackup(
  transaction: (apply: () => void) => void,
): Promise<void> {
  const rows = await readSegment();
  // good: runs to completion.
  transaction(() => rows.forEach((row) => applyRow(row)));
  // bad: the rows read after the wait land outside the transaction.
  transaction(async () => {
    (await readSegment()).forEach((row) => applyRow(row));
  });
}

// Another function's parameter of the same name is not a transaction.
export async function goodOtherTransaction(
  transaction: (apply: () => Promise<void>) => Promise<void>,
): Promise<void> {
  await transaction(async () => {
    await readSegment();
  });
}
