// Examples for .semguard/rules/bounded-body-reads.dl: a function named
// bad... is caught, one named good... is not.

declare function readBodyBytes(r: Request, maxBytes?: number): Promise<void>;
declare const object: { text(): Promise<string> };

export async function goodBody(ctx: { request: Request }, response: Response) {
  await readBodyBytes(ctx.request, 1024);
  await response.arrayBuffer();
  await object.text();
}
export async function badBody(ctx: { request: Request }, incoming: Request) {
  await ctx.request.json();
  await incoming.text();
  ctx.request.body?.getReader();
  await readBodyBytes(ctx.request);
}
