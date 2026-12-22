/** Test seam: `open` is this thread's open write transactions (Store.tx maintains it); `guard` arms the check. */
export declare const writeLockSeams: {
    open: number;
    guard: boolean;
    violations: string[];
};
/** Called at every process-evidence read. Under the guard, a read while a write transaction is open fails. */
export declare function noteProcRead(what: string): void;
