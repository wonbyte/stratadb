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
export function badFunctionAlias(body: string): unknown {
  const Make = Function;
  return new Make(body);
}
export function badFunctionReflect(body: string): unknown {
  return Reflect.construct(Function, [body]);
}
export function badEvalIndirect(text: string): unknown {
  return (0, eval)(text);
}
export function goodType(callback: Function): string {
  return typeof callback;
}
