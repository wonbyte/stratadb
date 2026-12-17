// Examples for .semguard/rules/errors-carry-no-internals.dl: a function
// named bad... is caught, one named good... is not.

declare class DomainError extends Error {
  constructor(code: string, reason: string);
}
declare function errorResponse(code: string, reason: string): Response;
declare function jsonResponse(status: number, body: unknown): Response;
declare function apply(): void;

export function goodErrors(): Response | null {
  try {
    apply();
  } catch (error) {
    if (error instanceof DomainError) {
      return errorResponse("invalid_request", error.message);
    }
    return errorResponse("internal", "internal error");
  }
  return null;
}
export function badErrors(): Response | null {
  try {
    apply();
  } catch (error) {
    if (error instanceof Error) {
      return jsonResponse(500, { reason: error.stack });
    }
    throw new DomainError("backup_incomplete", `not applied: ${error}`);
  }
  try {
    apply();
  } catch (e) {
    return errorResponse("internal", String(e));
  }
  return null;
}

// For .semguard/rules/error-codes-complete.dl: "made_up_code" is not on
// the rule's list (caught on its line), and the codes of the list missing
// here are caught on the declaration's line. "invalid_request" is listed
// and present (allowed); src/core/errors.ts itself is the complete case.
export const ERROR_CODES = ["invalid_request", "made_up_code"] as const;
