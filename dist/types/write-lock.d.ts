/** Test seam: `open` is this thread's open write transactions (Store.tx maintains it); `guard` arms the check. */
export declare const writeLockSeams: {
    open: number;
    guard: boolean;
    violations: string[];
};
/** True while this thread holds the store write lock. Evidence entry points then answer from what was read before the lock (their
 *  caches) or unknown, and never read: unknown still refuses, so a cold cache costs a retry, never a read under the lock. */
export declare const underWriteLock: () => boolean;
/** Called at every process-evidence read. Under the guard, a read while a write transaction is open fails. */
export declare function noteProcRead(what: string): void;
