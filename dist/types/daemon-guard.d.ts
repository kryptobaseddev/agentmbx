/** Record that a task skipped its tick because the store was busy, and log the first skip and then one line per 5 minutes. */
export declare function noteBusySkip(label: string, write?: (line: string) => void, now?: number): number;
/** How many ticks of each task were skipped for a busy store since this process started (diagnostics and tests). */
export declare const busySkipCounts: () => Record<string, number>;
export declare const resetBusySkips: () => void;
/** Wrap one background task of the daemon: a busy store (sync throw or rejected promise) skips the tick instead of escaping.
 *  Non-busy errors are rethrown / re-rejected exactly as before. */
export declare function tolerateBusy<A extends unknown[]>(label: string, fn: (...args: A) => void | Promise<unknown>, write?: (line: string) => void): (...args: A) => void | Promise<void>;
/** T1060: run a timer's steps one per event-loop turn, in order, so requests that arrive meanwhile are answered between them
 *  instead of after them all. A step that throws ends only itself (its next pass retries); a pass still running is not overlapped. */
export declare function inTurns(steps: (() => void)[]): () => Promise<void>;
