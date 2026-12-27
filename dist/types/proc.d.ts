import { type StdioOptions } from "node:child_process";
export interface Proc {
    ppid: number;
    start: string;
}
/** lsof by absolute path: it lives in /usr/sbin on macOS, which a launchd or systemd service's PATH usually lacks (T890). */
export declare const LSOF: string;
/** fstat identity of both client pipe ends; inherited fds and exec keep it. On macOS separate live socket connections can share it, so claimMcpConnection confirms a collision with lsof (T564). */
export declare function stdioEndpoint(): string | null;
/** Count of ps spawns for process evidence (T206 measurement); never reset by production code. */
export declare const processEvidenceSpawns: {
    count: number;
};
type PsOptions = {
    env: NodeJS.ProcessEnv;
    timeout?: number;
    stdio?: StdioOptions;
};
/** Test seam (T332): the platform branch and the ps runners. Production code never reassigns them. */
export declare const procSeams: {
    platform: NodeJS.Platform;
    ps: (args: string[], options: PsOptions) => string;
    psAsync: (args: string[], options: PsOptions) => Promise<string>;
};
/**
 * T997: an MCP tool call runs its synchronous handler on the event loop, where a cold ps read stalls every other call of the
 * process. prefetchProcEvidence reads the tables off the loop first; inside onEventLoop, process reads answer from them (or from
 * a cache still fresh) and a miss is unknown, never a synchronous read. Linux reads /proc files, no spawn, so it is exempt.
 * `guard` (MBX_TEST_PROC_LOOP=1, or set in a test) records each miss in `violations`; `fresh` (tests) makes every prefetch read.
 */
export declare const loopSeams: {
    depth: number;
    sinceWall: number;
    sinceMono: number;
    sinceTable: number;
    sinceCall: number;
    fresh: boolean;
    guard: boolean;
    violations: string[];
};
/** True while an MCP tool handler runs on the event loop (see loopSeams). */
export declare const onProcLoop: () => boolean;
/** Called where a read on the loop answers unknown because the call's prefetch left nothing fresh. */
export declare function noteLoopMiss(what: string): void;
/** Synchronous sleep for retry backoff; evidence paths must stay synchronous. */
export declare const sleepSync: (ms: number) => void;
/**
 * Share one process table across a synchronous operation. The table is read on the first
 * procTable() inside the scope, not before it, so a scope that never asks spawns nothing (T591).
 * A filled table is the module cache, at most 2 s old, and start times do not change within it,
 * so proof decisions (start equality) cannot drift. Expired or escaped scopes fail closed.
 */
export declare function withProcSnapshot<T>(operation: () => T): T;
/** Native Linux evidence works in minimal containers without ps and does not depend on locale/TZ. */
export declare function readLinuxProcess(pid: number, bootId?: string): (Proc & {
    dead: boolean;
}) | null;
export declare function procTable(maxAgeMs?: number): Map<number, Proc>;
/** T969: under the store write lock, true when no process table read before the lock answers (procTable() would be empty and
 *  every recorded start unconfirmed). Reads nothing and records nothing. */
export declare function lockedTableUnknown(): boolean;
/** Birth time in the table's raw lstart format. This process and its parent answer from memory (residentStartOf), never a read:
 *  on the MCP loop (T997) the prefetch reads no table for them, so a table lookup there was empty once the cache aged out (T1000). */
export declare const procStart: (pid: number | null | undefined) => string | null;
/** ps's lstart in the C locale (`%c`: `%a %b %e %H:%M:%S %Y`) for an epoch second, in this process's time zone, as ps prints it. */
export declare function localLstart(sec: number): string;
/** A probed pid's row (or "gone") while it may answer where the cached table would; undefined: not probed, or no longer fresh. */
export declare function probedProc(pid: number): Proc | "gone" | undefined;
/** Remembered birth time when `pid` is this process or its current parent. Null means a table read is still required. */
export declare function residentStartOf(pid: number | null | undefined): string | null;
/** Is this the same live process that was recorded (pid + start time)? Rows without a start time fall back to pid liveness. */
export declare const sameProcess: (pid: number | null | undefined, start: string | null | undefined) => boolean;
/** T1104: sameProcess with "could not be read" kept apart (null), decided by the same single read: a second read that answers
 *  cannot turn a failed one into "gone". Only a recorded start can be null; without one, pid liveness answers. */
export declare function sameProcessState(pid: number | null | undefined, start: string | null | undefined): boolean | null;
/** For authorization: the row must carry a start time and the live process must match it. Unknown = no.
 *  This process and its parent answer from the birth remembered on the first table read and do not spawn (T591 AC3). */
export declare function provenProcess(pid: number | null | undefined, start: string | null | undefined): boolean;
/** This process's ancestors, nearest first (the shell, the agent CLI, its parents …). */
export declare function ancestors(pid?: number, max?: number): number[];
/** Lease-format evidence from one full process table: BSD one-second birth resolution, rendered in UTC. */
export type PsEvidence = {
    zombie: boolean;
    start: string;
};
/**
 * Every process's lease evidence from one `ps -A` (T332). On macOS `ps -p <a,b,…>` costs 0.3-0.7 s (it hit the 1 s
 * timeout under load), while the full table costs about 30 ms; filtering in process answers any number of pids from one read
 * (T954: a cold lookup of one or two pids reads one `ps -p <pid>` each instead, in identity-leases.ts). Start strings are byte-identical to the former `ps -p` read: `ps-utc:` plus lstart in UTC with whitespace collapsed.
 * Returns null when ps fails or times out; that failure is not cached, so the next call reads again.
 */
export declare function psEvidenceTable(maxAgeMs?: number, timeoutMs?: number): {
    at: number;
    table: Map<number, PsEvidence>;
} | null;
/** The evidence table while it is still fresh (on the MCP loop, also the one this call's prefetch relied on), else null. Never reads ps. */
export declare const warmPsEvidenceTable: () => {
    at: number;
    table: Map<number, PsEvidence>;
} | null;
export declare const _resetPsEvidenceCache: () => void;
/**
 * T997: read the process table and the ps evidence table off the event loop, for an MCP tool call about to run its synchronous
 * handler under onEventLoop. `pids` are the processes the handler may judge (lease holders, sessions); `settled(pid)` is true when
 * that pid's lease evidence is already cached. A pid that is gone, or that this process answers from memory, needs no read, so a
 * steady call spawns nothing (T591 AC3). Otherwise a table near the end of its cache window is read again, and the evidence table
 * is too when it misses a live pid, as psEvidenceTable(0) would for a process born since. Concurrent calls share one read. Returns
 * the call's start, from which reads answer on the loop; T1030: its `mono` is no later than the start of the evidence read the call
 * awaited (its own or a shared one) or of the table it judged fresh, so that table answers on the loop however slow the read was.
 * T1037: likewise its `table` is no later than the process table it judged fresh, so a session's birth answers from that table
 * when the call waits past the table's 2 s window (a slow evidence read under load); `wall` stays the call's start (loopArgv0).
 * A process born since is absent from it and so stays unknown (probed alive, no start), never dead. Never rejects: a failed or timed-out read is unknown. `argv` (a takeover's
 * provider walk) also reads every process's argv0 (loopArgv0) and a process table near the end of its window.
 */
export declare function prefetchProcEvidence(pids?: () => number[], settled?: (pid: number) => boolean, opts?: {
    argv?: boolean;
    probe?: boolean;
}): Promise<{
    wall: number;
    mono: number;
    table: number;
    call: number;
}>;
/** T1077: where a prefetch keeps lease evidence the kernel reader answered (identity-leases.ts registers its per-pid cache). */
export declare const leaseEvidenceSink: {
    keep: ((pid: number, at: number, p: {
        start: string;
    } | "gone") => boolean) | null;
};
/** T997: on the MCP loop, every process's argv0 as this call's prefetch read it (`ps -ww -o args=`, first word); null when the call
 *  read none or the read failed, which callers treat as unknown. */
export declare const loopArgv0: () => Map<number, string> | null;
/** T997: run an MCP tool's synchronous handler on the loop: process reads answer from what was read since `since`, or unknown. */
export declare function onEventLoop<T>(since: {
    wall: number;
    mono: number;
    table?: number;
    call?: number;
}, fn: () => T): T;
/** One process from a targeted read: its parent, and its birth in lease format (`ps-utc:` lstart, or Linux `linux:` ticks). */
export type FreshProc = {
    ppid: number;
    start: string;
};
/** A read's answer for one pid: the process, "gone" (proven: ESRCH or a zombie), or null (unknown: the read failed). */
export type FreshRead = FreshProc | "gone" | null;
/** T935: on the RPC worker, reads several pids in parallel on the daemon thread while the worker waits; unset elsewhere. */
export declare const procParallel: {
    readSync: ((pids: number[], timeoutMs: number) => Map<number, FreshRead>) | null;
};
/** Read `pids` now, synchronously. Nothing is cached: every call reads. */
export declare const readProcsFresh: (pids: Iterable<number>, timeoutMs?: number) => Map<number, FreshRead>;
/** Read `pids` now, in parallel. Nothing is cached: every call reads. */
export declare const readProcsFreshAsync: (pids: Iterable<number>, timeoutMs?: number) => Promise<Map<number, FreshRead>>;
/** Test seam: the platform's targeted readers, as one interface on every platform. Production code never reassigns them. */
export declare const procReadSeams: {
    readSync: (pids: number[], timeoutMs: number) => Map<number, FreshRead>;
    readAsync: (pids: number[], timeoutMs: number) => Promise<Map<number, FreshRead>>;
};
/**
 * T935: the process evidence of one MBXRPC1 request, read after the request arrived and never shared with another request,
 * connection or peer. A lookup answers from this request's read until VIEW_MAX_AGE_MS after it arrived (T1106: counted from its
 * start, a read slower than that was already stale, and a slow host read every pid of a walk again), else reads again; an
 * unknown answer is never kept, so the next lookup (a retry) reads again. `asked` is every pid the request looked up, so the
 * connection's next request can read them up front, in parallel.
 */
export declare class ProcView {
    static readonly VIEW_MAX_AGE_MS = 250;
    readonly asked: Set<number>;
    private readonly seen;
    private readonly deadlineAt;
    /** Reads older than this (performance.now()) never answer: a re-check sets it to its own start (since). */
    private notBefore;
    /** deadlineAt (Date.now() ms): each read gets only the time left, at most 1 s; past it a lookup is unknown and reads nothing. */
    constructor(deadlineAt?: number);
    private left;
    private keep;
    prefetch(pids: Iterable<number>): Promise<void>;
    /** Until the returned restore runs, only reads taken from now on answer (a lease re-check reads fresh, never reuses). */
    since(): () => void;
    lookupMany(pids: Iterable<number>): Map<number, FreshRead>;
    lookup(pid: number): FreshRead;
    /** T958: the parents this request's reads so far show between `from` and `until` (both excluded), nearest first, at most `max`;
     *  none when `from` is `until` (a walk that visits no parent).
     *  Reads nothing: a re-check passes them to its own fresh lookupMany, so its ancestry walk costs one parallel read. */
    readChain(from: number, until: number, max: number): number[];
    /** A process table over this view for an ancestry walk: get/has read on demand. `unknown` turns true once a lookup could not
     *  be answered, so a walk broken by a failed read is unknown, never a refusal. Only get and has are served. */
    table(): Map<number, Proc> & {
        unknown: boolean;
    };
}
/** The request view process evidence answers from, when an MBXRPC1 request is running; else null (the CLI's own reads). */
export declare const currentProcView: () => ProcView | null;
export declare const withProcView: <T>(view: ProcView, fn: () => T) => T;
/** T929: the cached process table when a read answered (not empty) at most maxAgeMs ago, else null. Never reads ps. */
export declare const cachedProcTable: (maxAgeMs: number) => Map<number, Proc> | null;
/** T957: drop the cached tables (not this process's remembered birth), so the next lookup reads a process born since: the daemon's
 *  relay proves a new shim without a full table and then calls this, as its full read used to refresh the cache. */
export declare const expireProcTables: () => void;
export declare const _resetProcCache: () => void;
/**
 * The session id Claude Code currently records for its process `pid` (<config dir>/sessions/<pid>.json). /clear, /resume
 * and compaction rewrite it while the same process (and its mbx MCP server) lives on, so it is read fresh each time.
 * T1045: the config dir is CLAUDE_CONFIG_DIR when set (Orca's profiles set it; the file is never under ~/.claude then),
 * else ~/.claude. Every child of that Claude (this MCP server, its hooks, the statusline) inherits the variable.
 */
export declare function claudeSessionId(pid: number, start?: string | null, profile?: ClaudeProfile): string | null;
type ClaudeProfile = {
    env: NodeJS.ProcessEnv;
    cwd: string;
};
/** Epoch ms for any recorded start format: `linux:boot:ticks`, `ps-utc:` (UTC lstart), or procTable's
 *  raw local-zone lstart. Null when the string is none of those — unparseable is never proof of reuse. */
export declare function recordedStartEpochMs(start: string): number | null;
/** The same recorded process birth across formats: mcp-process rows record procStart's raw lstart (or
 *  linux: ticks) while lease evidence is ps-utc. Returns false only when both starts parse and name
 *  different moments (a reused pid); an unparseable start is not proof of reuse, so the row keeps. */
export declare function recordedStartMatches(recorded: string, live: string): boolean;
/** The process start as epoch ms, comparable with ISO timestamps (T337 review: reject a session row older than its process). */
export declare function procStartEpochMs(pid: number): number | null;
/** Resolve a Grok registry in the calling shim's profile, never in the relay's home. */
export declare function grokSessionsFile(env?: NodeJS.ProcessEnv, cwd?: string): string | null;
/** The grok CLI tracks live sessions in active_sessions.json: [{session_id, pid, cwd, opened_at}].
 *  T337: this MCP server is that grok process's child, so a pid match names its session. Review:
 *  one process can host several sessions (forks, "+ New Agent") — never guess unless exactly one
 *  row matches; a row older than the process is a reused pid's leftover, never its session. */
export declare function grokSessionId(pid: number, file?: string | null): string | null;
/** grok switches sessions in-process (/new, /clear, /resume): re-read the registry when it changes (review med 7). */
export declare function grokSessionTracker(pid: number, file?: string | null): () => string | null;
/**
 * claudeSessionId for a caller that asks on every tool call and heartbeat (T326): the file is parsed again only when its
 * inode, size or modification time changed.
 */
export declare function claudeSessionTracker(pid: number, birth?: () => string | null, profile?: ClaudeProfile): () => string | null;
export {};
