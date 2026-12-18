// The coordinator the examples reach, as src/coordinator/coordinator.ts.

export declare function coordinatorFor(
  env: object,
  id: string,
): {
  run(request: object, requestId: string): Promise<string>;
  runKv(request: object, requestId: string): Promise<string>;
  purge(id: string): Promise<void>;
  reserveBranchDiscard(key: string, client: string): Promise<boolean>;
};
