// code-imports-no-tests: shipped code imports nothing from test/.
import { TEST_TOKEN } from "../test/support/faults";
import { DomainError } from "./core/errors";

export function caught(): string {
  return TEST_TOKEN;
}

export function allowed(): DomainError {
  return new DomainError("invalid_request", "no");
}
