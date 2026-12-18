// Example for .semguard/rules/approvals-decided-by-operators.dl: an
// approval decided anywhere but the admin route (src/routes/admin.ts) is
// caught, as an agent approving its own transfer would be.

declare const coordinator: {
  decideApproval(id: string, decision: string, requestId: string): object;
};
export function badSelfApproval(id: string) {
  return coordinator.decideApproval(id, "approve", "request");
}

// A change set decided anywhere but the admin route is caught too.
declare const changesets: {
  decideChangeset(id: string, decision: string, requestId: string): object;
};
export function badSelfReview(id: string) {
  return changesets.decideChangeset(id, "approve", "request");
}
