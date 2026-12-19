// The admin routes the examples hand requests to, as src/routes/admin.ts.

export declare function handleAdmin(r: Request, s: string[]): Response;

// For admin-decisions-refuse-read-only: a decision that can write calls
// refuseWhenReadOnly first (allowed), itself or around a closure;
// badDecideApprovalRoute does not (caught).
declare function refuseWhenReadOnly(later: string): Promise<void>;
declare function withRetry<T>(run: () => T): T;

// For approvals-decided-by-operators: the admin route's decision is
// allowed; the same call anywhere else (src/approvals.ts) is caught.
declare const coordinator: {
  decideApproval(id: string, decision: string, requestId: string): object;
};
export async function decideApprovalRoute(id: string) {
  await refuseWhenReadOnly("approve the transfer");
  return coordinator.decideApproval(id, "approve", "request");
}

// The admin route's change set decision is allowed.
declare const changesets: {
  decideChangeset(id: string, decision: string, requestId: string): object;
};
export async function decideChangesetRoute(id: string) {
  await refuseWhenReadOnly("approve the change set");
  return changesets.decideChangeset(id, "approve", "request");
}

// A saga decision guarded around a closure is allowed too.
declare const sagas: {
  resolveSaga(id: string, action: string, requestId: string): object;
};
export async function sagaActionRoute(id: string) {
  await refuseWhenReadOnly("retry the saga");
  return withRetry(() => sagas.resolveSaga(id, "retry", "request"));
}

// An approval that commits a transfer in maintenance mode.
export function badDecideApprovalRoute(id: string) {
  return coordinator.decideApproval(id, "approve", "request");
}
