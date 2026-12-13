// For .semguard/rules/sql-text-from-constants.dl: the one `placeholders`
// whose text is SQL, as src/changelog.ts has it.

export function placeholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}
