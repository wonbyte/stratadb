// The validators the examples call, as src/core/validation.ts.

export function validatePrefix(prefix: string): void {
  if (prefix.length > 512) {
    throw new Error("prefix too long");
  }
}
