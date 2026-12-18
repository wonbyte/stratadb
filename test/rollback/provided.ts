/** What test/rollback/global-setup.mjs hands the phases of the check. */
declare module "vitest" {
  interface ProvidedContext {
    /** The check's server: `/snapshot` takes the snapshot, `/skipped` steps skipped. */
    rollbackSink: string;
    /** The read phase: the other release's snapshot, as JSON. */
    rollbackDump: string;
    /**
     * The features of the release running the phase (workload.ts
     * `FEATURES`), from its tree; absent outside the check (all).
     */
    rollbackFeatures?: string[];
    /** This release's own test files the read phase runs too. */
    rollbackSlice: string[];
    /**
     * Whether this read phase is a rollback (the older release reading
     * the newer's storage) or a deploy (the newer reading the older's).
     */
    rollbackDirection: "rollback" | "deploy";
    /** A fixtures.ts contract violation to play (the self-test), or "". */
    rollbackMutation: string;
  }
}

export {};
