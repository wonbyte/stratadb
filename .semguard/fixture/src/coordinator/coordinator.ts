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

export declare function sagaCoordinatorFor(
  env: object,
  client: string,
): {
  startSaga(request: object, requestId: string): Promise<string>;
  listSagas(client: string, state: string | null): Promise<string[]>;
  listAllSagas(state: string | null): Promise<string[]>;
};

export declare function coordinatorOfSaga(
  env: object,
  id: string,
): {
  sagaStatus(id: string, client: string): Promise<string | null>;
  cancelSaga(id: string, client: string, requestId: string): Promise<string>;
  sagaForReview(id: string): Promise<string | null>;
  resolveSaga(id: string, action: string, requestId: string): Promise<string>;
};

// Examples for migrations-at-start.dl: a constructor migrates; a method
// that may run inside a transaction does not.
declare function runMigrations(storage: object, migrations: object[]): number;

export class MigratingCoordinator {
  constructor(private readonly storage: object) {
    runMigrations(storage, []);
  }
  badEnsureSchema(): void {
    runMigrations(this.storage, []);
  }
}
