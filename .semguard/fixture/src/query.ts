// Examples for .semguard/rules/validated-query-params.dl: a function named
// bad... is caught, one named good... is not.

declare function validateKey(key: string): void;
declare function optionalInteger(
  raw: string | null,
  name: string,
): number | null;
declare function scan(prefix: string, after: string | null): Promise<void>;

export async function goodQuery(url: URL) {
  const params = url.searchParams;
  const prefix = params.get("prefix");
  if (prefix === null) {
    throw new Error("a prefix is required");
  }
  validateKey(prefix);
  const after = params.get("after");
  if (after !== null) {
    validateKey(after);
  }
  const limit = optionalInteger(url.searchParams.get("limit"), "limit");
  const values = params.get("values") !== "false";
  return [await scan(prefix, after), limit, values];
}
export async function badQuery(url: URL) {
  const params = url.searchParams;
  await scan("{a}", params.get("after"));
  const cursor = params.get("after");
  await scan("{a}", cursor);
  if (cursor !== null) {
    validateKey(cursor);
  }
  const never = url.searchParams.get("prefix");
  return never;
}
