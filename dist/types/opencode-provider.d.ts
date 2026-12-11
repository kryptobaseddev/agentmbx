/** One argv0 for a pid. Linux uses the procfs exe path. A bare name has no known directory. */
declare function invokedExecutable(pid: number): string;
/** Resolve runtime siblings to their OpenCode server, without crossing an agent's shell or another CLI's runtime. */
export declare function opencodeProviderPid(pid: number, table?: Map<number, {
    ppid: number;
}>, command?: typeof invokedExecutable): number | null;
/** Test seam: production never reassigns it. */
export declare const opencodeServeSeams: {
    exe: (pid: number) => string;
};
/**
 * The TOPMOST opencode executable among `pid`'s ancestors (including `pid` itself), or null when there
 * is none or the ancestry chain breaks before the walk finishes. Unlike `opencodeProviderPid` — which
 * starts from a runtime and fails closed on any other executable — this walk skips arbitrary
 * intermediates (tool shells, session hosts), because the caller proof compares the root computed from
 * two ends of one session's process tree (T550): the descriptor's recorded parent_pid can sit anywhere
 * in the MCP's branch — a raw intermediate when the runtime resolve found nothing, or the first
 * opencode executable on that branch — so only the topmost opencode executable is stable on both sides.
 * Bounded at 64 hops; a chain that never reaches pid 1 is treated as broken (fail closed).
 */
export declare function opencodeServeRoot(pid: number, table?: Map<number, {
    ppid: number;
}>, exeOf?: (pid: number) => string): number | null;
export type OpencodeHost = "service" | "standalone" | "unknown";
/** True when this argv is the shared OpenCode service: a `--service` flag and no private `--stdio` transport. */
export declare const isOpencodeServiceArgv: (argv: readonly string[]) => boolean;
/** Every process's argv from one read: procfs cmdline on Linux, otherwise one `ps -A -o pid=,args=`
 *  (macOS ps cannot keep argument boundaries, so argv here is whitespace-split; a path with spaces
 *  in argv[0] fails closed as `unknown`). An empty map means the read failed. */
export declare function processArgsTable(pids?: readonly number[]): Map<number, string[]>;
/** Test seam: production never reassigns it. */
export declare const opencodeHostSeams: {
    args: (pids: readonly number[]) => Map<number, string[]>;
};
/** Which kind of OpenCode server hosts a binding whose recorded pid is `pid` (the hook's parent: the
 *  serve process the plugin runs in). Walks at most a few node/bun runtime hops up the process tree to
 *  the first `opencode` executable; anything else, or an unreadable process table, is `unknown`. */
export declare function opencodeHostOf(pid: number | null | undefined, args?: Map<number, string[]>, table?: Map<number, {
    ppid: number;
}>): OpencodeHost;
/** A classifier for many bindings from one process read (doctor): macOS/BSD read `ps -A` once and
 *  reuse it; Linux reads only the procfs cmdline files each binding needs (no spawn). */
export declare function opencodeHostClassifier(): (pid: number | null | undefined) => OpencodeHost;
export {};
