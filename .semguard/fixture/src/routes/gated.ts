// Examples for .semguard/rules/gated-data-routes.dl: the data routing
// is reached only from `handleData`, and `gatedWrite` takes a ticket on
// the exact path and checks the cached answer on the other.
// A function named bad... is caught, one named good... is not.

declare function routeData(ctx: object): object;
declare function admitWrite(ctx: object): Promise<object>;

export function badRouteAround(ctx: object) {
  return routeData(ctx);
}
export async function gatedWrite(ctx: object, go: () => object) {
  void ctx;
  return go();
}
export function goodAdmit(ctx: object) {
  return admitWrite(ctx);
}
