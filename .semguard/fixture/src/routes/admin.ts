// The admin routes the examples hand requests to, as src/routes/admin.ts.

export declare function handleAdmin(r: Request, s: string[]): Response;

// For approvals-decided-by-operators: the admin route's decision is
// allowed; the same call anywhere else (src/approvals.ts) is caught.
declare const coordinator: {
  decideApproval(id: string, decision: string, requestId: string): object;
};
export function decideApprovalRoute(id: string) {
  return coordinator.decideApproval(id, "approve", "request");
}

// The admin route's change set decision is allowed.
declare const changesets: {
  decideChangeset(id: string, decision: string, requestId: string): object;
};
export function decideChangesetRoute(id: string) {
  return changesets.decideChangeset(id, "approve", "request");
}
