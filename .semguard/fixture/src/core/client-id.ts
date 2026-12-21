// client-identity-by-id: the one module that compares a client's
// identity (by id, else by creation time); a creation time compared here
// is not caught.

export function sameClient(a: string | null, b: string | null): boolean {
  return a !== null && b !== null && a === b;
}

export function derivedSame(
  binding: { readonly clientCreatedAt: number },
  record: { readonly createdAt: number },
): boolean {
  return binding.clientCreatedAt === record.createdAt;
}

// Allowed here, the column in SQL too.
export const SAME = "client_created_at = ?";
