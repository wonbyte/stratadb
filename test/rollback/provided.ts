/** What test/rollback/global-setup.mjs hands the phases of the check. */
declare module "vitest" {
  interface ProvidedContext {
    /** The check's server: `/snapshot` takes the snapshot, `/skipped` steps skipped. */
    rollbackSink: string;
    /** The read phase: the other release's snapshot, as JSON. */
    rollbackDump: string;
    /** Whether steps whose route this release lacks may be skipped. */
    rollbackLenient: boolean;
    /** This release's own test files the read phase runs too. */
    rollbackSlice: string[];
    /** A fixtures.ts contract violation to play (the self-test), or "". */
    rollbackMutation: string;
  }
}

export {};
