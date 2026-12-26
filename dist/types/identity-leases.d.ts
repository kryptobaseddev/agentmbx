import type { Store } from "./store.ts";
/** T929: the process a mailbox operation acts for. The CLI acts for itself; the daemon's MBXRPC1 acts for its socket peer, whose
 *  pid comes from peer credentials. pid is the requester whose ancestry and birth prove a lease (the CLI's process.pid); invoker is
 *  the process that asked (the CLI's process.ppid); env is the requester's environment (the daemon cannot read a peer's: empty). */
export interface Caller {
    pid: number;
    invoker: number;
    env: NodeJS.ProcessEnv;
}
export declare const currentCaller: () => Caller;
/** Run fn (and everything it awaits) for another caller: every lease check inside proves that caller, never this process. */
export declare const withCaller: <T>(caller: Caller, fn: () => T) => T;
export declare function hasHeldIdentity(store: Store, name: string): boolean;
/**
 * Is the current synchronous operation running inside `name`'s own held lease (read or write), with that lease still the current,
 * unreleased one? This is the proof that a caller may READ what only `name` may read (a project mailbox, T493). Unlike
 * hasHeldIdentity it accepts a read-only scope; it never attests a sender, which stays write-only.
 */
export declare function hasHeldScope(store: Store, name: string): boolean;
export declare const DEFAULT_IDENTITY_IDLE_TTL_MS: number;
export interface LeaseHolder {
    pid: number;
    start: string;
    keyFp: string;
    cli: string;
    sessionId: string;
}
export interface IdentityLease {
    name: string;
    token: string;
    holder_pid: number;
    holder_start: string;
    key_fp: string;
    cli: string;
    session_id: string;
    claimed_at: number;
    heartbeat_at: number;
    idle_ttl: number;
    released_at: number | null;
    release_reason: string | null;
}
export type ProcessEvidence = {
    alive: boolean | null;
    start: string | null;
};
declare const UNKNOWN_PROCESS: ProcessEvidence;
export { UNKNOWN_PROCESS };
/** Unknown evidence is retried with this backoff before an operation fails (T206). */
export declare const UNKNOWN_RETRY_DELAYS_MS: number[];
/**
 * Repeat `attempt` while its answer is unknown, sleeping UNKNOWN_RETRY_DELAYS_MS between attempts (T340). A definite answer,
 * a proof or a refusal, returns at once, so a legitimate refusal costs no backoff. Never sleeps while `store` holds an open
 * transaction (an outer write lock): there the first answer stands.
 */
export declare function retryUnknown<T>(store: Store, attempt: () => T, unknown: (answer: T) => boolean): T;
/** A point-in-time assessment, not authority to claim or operate as this holder. */
export declare function identityLeaseStatus(row: IdentityLease, now: number, p: ProcessEvidence): {
    state: "live" | "unknown" | "expired";
    reason: string | null;
};
/** Missing ps data is unknown, not evidence that a process died. */
export declare function inspectLeaseProcess(pid: number): ProcessEvidence;
/** T997: true when `pid`'s lease evidence answers from a cache now, with no read (this process, its parent, or a fresh entry). */
export declare function evidenceSettled(pid: number): boolean;
/** Batched, cached process evidence for other pids: one inventory read per cache-miss set (T954: or one `ps -p` per pid for one or two). */
export declare function inspectLeaseProcesses(pids: number[]): Map<number, ProcessEvidence>;
export declare const _resetEvidenceCacheForTests: () => void;
/** Positive-death verdict shared by the stale-row sweeps: ESRCH, or a live pid whose birth time
 *  differs from the recorded one. Starts may be recorded in either format (mcp-process rows carry
 *  procStart's raw lstart; lease evidence is ps-utc), so the comparison is epoch-based.
 *  Unknown evidence and a live pid with no readable start keep the row: a live process's rows are
 *  never swept (T507 AC2), and unknown never acts (T340). */
export declare const processGone: (recordedStart: string | null, p: ProcessEvidence) => boolean;
export interface DeadHolderCensus {
    leases: IdentityLease[];
    unknown: number;
}
/** Unreleased leases whose holder process is positively dead or reborn. Read-only; doctor's row and
 *  the sweep share this census, so the count doctor reports is exactly what the sweep will clear. */
export declare function deadHolderLeases(store: Store, options?: {
    inspect?: (pid: number) => ProcessEvidence;
}): DeadHolderCensus;
/** Release the leases deadHolderLeases counts (reason "dead" or "pid-reused"): the holder is gone
 *  or its pid was reused, and a force-killed process never ran mbx_identity release. Rows are
 *  marked released, never deleted, so history (hasHeldIdentity, recovery) survives. */
export declare function sweepDeadHolderLeases(store: Store, options?: {
    now?: number;
    inspect?: (pid: number) => ProcessEvidence;
}): {
    name: string;
    reason: string;
}[];
export declare class IdentityLeases {
    #private;
    private store;
    private clock;
    private inspect;
    private customInspect;
    private ttl;
    constructor(store: Store, options?: {
        idleTtlMs?: number;
        clock?: () => number;
        inspect?: (pid: number) => ProcessEvidence;
    });
    private now;
    private row;
    private evidence;
    /** Prepare immutable observations before an outer transaction; nested operations reuse them. */
    prepare<T>(names: string[], pids: number[], operation: () => T): T;
    processEvidence(pid: number): ProcessEvidence;
    private observe;
    private observedProcess;
    private status;
    private expire;
    private holder;
    claim(name: string, holder: LeaseHolder): IdentityLease;
    private validateClaim;
    private claimPrepared;
    /** No automatic reacquisition: callers must explicitly claim after losing a lease. */
    renew(name: string, token: string): IdentityLease;
    release(name: string, token: string): boolean;
    /**
     * T1082: the same live holder (pid, birth, cli and session) takes its own held lease under a new key, same token. A daemon that
     * died hard left no carried keys, so the next server of that very process re-keys the lease instead of release-then-claim.
     * False when any part of the holder differs, the lease moved on, or the process is not that live birth.
     */
    adopt(name: string, token: string, holder: LeaseHolder): boolean;
    /** The same holder, process and key under the provider's new session id (Claude replaces it within one process, T326). */
    moveSession(name: string, token: string, sessionId: string): IdentityLease;
    /** Move ownership atomically with a fresh generation; a failed destination claim restores the source. */
    rename(name: string, token: string, nextName: string): IdentityLease;
    /** Hold the SQLite write lock through the operation, so a successor cannot claim halfway through it. */
    withHeld<T>(name: string, token: string, operation: () => T): T;
    /** Authorize a read at one WAL snapshot; concurrent writers need not wait for its result. */
    withHeldRead<T>(name: string, token: string, operation: () => T): T;
    private withObserved;
    /** One authorize-and-run attempt. Unknown process status is the caller's retry signal. */
    private withObservedOnce;
    /** Re-collect evidence for one name outside any prepared snapshot; retries must see fresh data. */
    private freshObservation;
}
