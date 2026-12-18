// Examples for the saga routes, as src/routes/sagas.ts:
// - data-routes-call-allowed-rpcs: a saga's coordinator is asked only to
//   start or list (by client), or for the status or a cancel (by id);
//   an operator's RPC (sagaForReview, resolveSaga, listAllSagas) is
//   caught;
// - scoped-data-routes: handleBadSaga reaches a saga's coordinator with
//   no scope check before it (caught); handleGoodSaga checks first;
// - idempotency-keys-client-scoped: the Idempotency-Key sent as it is
//   (caught), or in its stored form (allowed).

import {
  coordinatorOfSaga,
  sagaCoordinatorFor,
} from "../coordinator/coordinator";
import { requireKeys } from "../worker/scope";

declare const env: object;
const IDEMPOTENCY_KEY_HEADER = "idempotency-key";
declare function dispatch(token: object, h: object): Response;
declare function validateSagaId(id: string): void;
declare function validateClientIdempotencyKey(key: unknown): void;
declare function storedIdempotencyKey(token: object, key: string): string;

export async function badSagaRpcs(id: string) {
  await coordinatorOfSaga(env, id).sagaForReview(id);
  await coordinatorOfSaga(env, id).resolveSaga(id, "abandon", "r");
  await sagaCoordinatorFor(env, "c").listAllSagas(null);
}
export async function goodSagaRpcs(id: string) {
  await sagaCoordinatorFor(env, "c").startSaga({}, "r");
  await sagaCoordinatorFor(env, "c").listSagas("c", null);
  await coordinatorOfSaga(env, id).sagaStatus(id, "c");
  await coordinatorOfSaga(env, id).cancelSaga(id, "c", "r");
}

async function startUnchecked(key: string) {
  return sagaCoordinatorFor(env, key).startSaga({}, "r");
}
async function startChecked(token: object, key: string) {
  requireKeys(token, [key]);
  return sagaCoordinatorFor(env, key).startSaga({}, "r");
}
export function handleBadSaga(token: object, key: string) {
  validateSagaId(key);
  return dispatch(token, { POST: () => startUnchecked(key) });
}
export function handleGoodSaga(token: object, key: string) {
  validateSagaId(key);
  return dispatch(token, { POST: () => startChecked(token, key) });
}

export async function badSagaKey(token: object, request: Request) {
  const supplied = request.headers.get(IDEMPOTENCY_KEY_HEADER);
  if (supplied === null) return null;
  validateClientIdempotencyKey(supplied);
  return sagaCoordinatorFor(env, "c").startSaga({ supplied }, "r");
}
export async function goodSagaKey(token: object, request: Request) {
  const supplied = request.headers.get(IDEMPOTENCY_KEY_HEADER);
  if (supplied === null) return null;
  validateClientIdempotencyKey(supplied);
  const key = storedIdempotencyKey(token, supplied);
  return sagaCoordinatorFor(env, "c").startSaga({ key }, "r");
}
