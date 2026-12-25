/** One pid's kernel answer: the process (birth in lease format, `ps-utc:` lstart), "gone" (proven: ESRCH from proc_info and
 *  kill 0), or undefined (not decided here, a zombie included: ps reads it). */
export type KernelRead = {
    ppid: number;
    start: string;
} | "gone" | undefined;
/** Test seam: the perl (null: no reader, ps reads) and its script. Production code never reassigns either. */
export declare const kernelReaderSeams: {
    perl: string | null;
    script: string;
};
/** Counts for tests and measurement: queries the reader answered, and readers started. Never reset by production code. */
export declare const kernelReaderStats: {
    answered: number;
    starts: number;
};
/** A birth second as lease evidence: byte-identical to `ps-utc:` + `ps -o lstart=` under TZ=UTC with whitespace collapsed (ps
 *  prints p_starttime's seconds, the same field, at the same one-second precision). */
export declare function psUtcStart(sec: number): string;
/** Read `pids` from the kernel now. Null: no reader, or it failed, hung past `timeoutMs` or answered malformed (it was killed;
 *  the next call starts another). Each pid in the map is either decided or undefined (ps decides). */
export declare function readKernelProcs(pids: number[], timeoutMs: number): Promise<Map<number, KernelRead> | null>;
/** Test seams: the live reader's pid (null: none running), and stopping it so the next read starts one from the seams. */
export declare const kernelReaderPid: () => number | null;
export declare const _stopKernelReader: () => void;
