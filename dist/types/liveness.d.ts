import { identityAvailability, type LeaseActivity } from "./identity-availability.ts";
import { type IdentityLease, type ProcessEvidence } from "./identity-leases.ts";
import { type MbxNode } from "./node.ts";
import { type WakeBinding } from "./opencode-poller.ts";
import type { OpencodeHost } from "./opencode-provider.ts";
export type LivenessState = "live" | "idle" | "unknown" | "offline" | "conflict";
/** A bound session of this name that is still running (the display rule `sessionRowLive`). */
export interface SessionBinding {
    cli: string;
    session_id: string;
    pid: number;
}
export interface AgentLiveness {
    state: LivenessState;
    reason: string;
    claimable: boolean;
    /**
     * `idle` has two causes, and the receipt treats them differently: `held` still has a current lease (a quiet
     * shared conversation, T608/T383) so the ordinary capture/wake path applies; `released` has no usable lease
     * and the session is only reachable through its live binding (T659/T688).
     */
    idleKind?: "held" | "released";
    binding?: SessionBinding;
    /** T659/T688: a wake path is proven for that binding (shared service, or a registered standalone poller). */
    wakeable?: boolean;
    takeover?: "idle-conversation" | "same-session";
    coUse?: true;
}
type AvailabilityInput = Parameters<typeof identityAvailability>[0];
export interface LivenessInput extends AvailabilityInput {
    /** A live binding of this name, when one exists. Without it a released lease is plainly offline. */
    binding?: SessionBinding | null;
    /** The proven serve hosting that binding (opencode only). */
    serve?: WakeBinding | null;
}
/**
 * The one mapping from lease availability + a live binding to a liveness answer. Pure: callers pass the evidence
 * they already read, so the same rows always produce the same token and reason.
 */
export declare function livenessOf(o: LivenessInput): AgentLiveness;
/** One session row as read for a liveness snapshot (process evidence is checked separately). */
export interface SessionRow {
    agent: string;
    cli: string;
    session_id: string;
    pid: number | null;
    pid_start: string | null;
    updated_at: string;
}
export interface LivenessOptions {
    now?: number;
    /** Injected evidence (tests, and identity inventory's own snapshot). Omitted, one batched process read per call. */
    inspect?: (pid: number) => ProcessEvidence;
    /** Injected serve classification (tests). Omitted, one argv read per batch. */
    host?: (pid: number | null | undefined) => OpencodeHost;
    /** Injected poller registration (tests). Omitted, this process's wake queue. */
    waiting?: (sessionID: string, pid: number) => boolean;
}
/** Everything a liveness answer needs, already read. The identity inventory builds one from its own snapshot. */
export interface LivenessSnapshot {
    homes?: AvailabilityInput["homes"];
    /** Names the caller wants answered. */
    names: readonly string[];
    leases: readonly IdentityLease[];
    sessions: readonly SessionRow[];
    now: number;
    activity: (name: string) => LeaseActivity | null;
    conflicts: ReadonlySet<string>;
    evidence: (pid: number) => ProcessEvidence;
    caller?: AvailabilityInput["caller"];
    host?: (pid: number | null | undefined) => OpencodeHost;
    waiting?: (sessionID: string, pid: number) => boolean;
    /** Distinguishes stores in the wake memo (a home path). */
    scope?: string;
}
/**
 * The one liveness mapping for a whole page of names: bindings and wake verdicts are derived here, so the agent
 * list, the roster and the send receipt cannot drift apart again. The wake verdict is reused for one second so a
 * receipt page costs one process read, not one per line.
 */
export declare function livenessSnapshot(o: LivenessSnapshot): Map<string, AgentLiveness>;
/** The same liveness answer for many names, read from one store (and one process snapshot). */
export declare function agentLivenessBatch(node: MbxNode, names: readonly string[], o?: LivenessOptions): Map<string, AgentLiveness>;
/** The same answer for one name; every surface uses this or the batch, never its own rule. */
export declare function agentLiveness(node: MbxNode, name: string, o?: LivenessOptions): AgentLiveness;
/** T1004: the CLI and MCP append the same warning to a held row. The explicit
 * unacked predicate permits the deliveries_pending partial index on large stores. */
export declare function untakenWakeWarnings(node: MbxNode): Map<string, string>;
/**
 * The `agentmbx agents` display for this host's directory: local names carry the shared liveness token and reason.
 * A shell participant (`agentmbx send --as`) has no session and no lease; it stays visible as live for two hours
 * after its last send, exactly as before (T699 decision).
 */
export declare function agentDirectoryStates(node: MbxNode, o?: LivenessOptions): Map<string, {
    state: LivenessState;
    reason: string;
}>;
export {};
