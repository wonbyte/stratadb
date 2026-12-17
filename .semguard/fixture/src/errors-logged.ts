// Examples for .semguard/rules/domain-errors-logged-by-code.dl: a
// function named bad... is caught, one named good... is not.

import { log } from "./core/log";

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
// Ways around it (found in review): the stack, String(), a template, a
// local set to the message, a destructured message.
export function badTextOfErrors(error: Error) {
  log("warn", "a", { detail: error.stack });
  log("warn", "b", { detail: String(error) });
  log("warn", "c", { detail: `${error}` });
  log("warn", "d", { detail: error.toString() });
  const why = error.message;
  log("warn", "e", { why });
  const { message } = error;
  log("warn", "f", { text: message });
}
export function badCaught() {
  try {
    JSON.parse("x");
  } catch (caught) {
    log("warn", "g", { detail: `parse: ${caught}` });
  }
}
export function goodTemplates(error: DomainError, count: number) {
  log("warn", "h", { code: error.code, outcome: `${count} rows` });
}
