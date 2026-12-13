// Examples for .semguard/rules/domain-errors-logged-by-code.dl: a
// function named bad... is caught, one named good... is not.

import { log } from "./log";

declare class DomainError extends Error {
  readonly code: string;
  constructor(code: string, reason: string);
}

export function goodErrorFields(error: unknown): object {
  if (error instanceof DomainError) {
    return { errorName: error.name, errorCode: error.code };
  }
  if (error instanceof Error) {
    return { errorName: error.name, errorMessage: error.message };
  }
  return { errorMessage: String(error) };
}
export function badErrorFields(error: unknown): object {
  if (error instanceof Error) {
    return { errorName: error.name, errorMessage: error.message };
  }
  return { errorMessage: String(error) };
}
export function badErrorFieldsLate(error: unknown): object {
  const fields = { errorMessage: String(error) };
  if (error instanceof DomainError) {
    return { errorCode: error.code };
  }
  return fields;
}
export function badLogged(error: DomainError, failure: { reason: string }) {
  log("error", "request failed", { code: error.code, why: error.message });
  log("error", "transfer failed", { reason: failure.reason });
  log("error", "transfer failed", { reason: `${error.code}` });
}
export function goodLogged(error: DomainError) {
  log("error", "request failed", { code: error.code, reason: "aborted" });
}
