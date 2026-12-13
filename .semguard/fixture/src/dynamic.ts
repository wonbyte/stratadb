// Examples for .semguard/rules/no-dynamic-code.dl: a function named bad...
// is caught, one named good... is not.

export function badEval(text: string): unknown {
  return eval(text);
}
export function badFunction(body: string): unknown {
  const made = new Function("x", body);
  return [made, Function(body), globalThis.eval(body)];
}
export function goodParse(text: string): unknown {
  return JSON.parse(text);
}
