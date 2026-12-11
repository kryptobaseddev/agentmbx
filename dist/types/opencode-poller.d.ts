import { type OpencodeHost } from "./opencode-provider.ts";
import type { MbxNode } from "./node.ts";
type WakeSession = ReturnType<MbxNode["sessionsFor"]>[number];
type Hosts = (pid: number | null | undefined) => OpencodeHost;
/** A wakeable target with the same shape captureWakeIdentity returns, so dispatchWakes treats both alike. */
export interface PollerTarget {
    session: WakeSession;
    run: <T>(operation: () => T, readOnly?: boolean) => T;
}
/** True while this row still names a live standalone serve for this exact session, whatever it is polling. */
export declare const serveBindingLive: (node: MbxNode, session: WakeSession, host?: Hosts) => boolean;
/**
 * True while this row names a live standalone serve that is polling the wake queue for this exact session. Selection
 * needs the registration (it is the live evidence that the serve can take a wake); re-verification of a handoff must
 * not, because a successful handoff consumes the slot before its result is settled.
 */
export declare function pollerTargetLive(node: MbxNode, session: WakeSession, host?: Hosts): boolean;
/**
 * T699: one bound session the dispatcher can still wake with no lease held. `kind` is the serve that hosts it;
 * `wakeable` says a wake path is proven (a shared service needs no poller, T688; a standalone serve needs its
 * plugin poll registered in THIS process, T659).
 */
export interface WakeBinding {
    cli: string;
    session_id: string;
    pid: number;
    kind: "service" | "standalone";
    wakeable: boolean;
    via: "service" | "standalone-poller" | null;
}
/** The session fields wake classification needs; a full session row is assignable to this. */
export interface WakeRow {
    agent: string;
    cli: string;
    session_id: string;
    pid: number | null;
    pid_start: string | null;
}
/**
 * T699: the wake bindings behind many agents from one process snapshot (and one argv read with the batched host
 * classifier), for the liveness surfaces. This is the same evidence `pollerWakeTargets` uses, without its run
 * closures: display never takes mail or leases. A standalone poller registration is per-process, so a caller
 * outside the daemon sees the binding (`kind`, `wakeable: false`) but cannot claim the wake path.
 */
export declare function wakeBindingsByAgent(sessionsByAgent: ReadonlyMap<string, readonly WakeRow[]>, host?: Hosts, waiting?: (sessionID: string, pid: number) => boolean): Map<string, WakeBinding>;
/**
 * Poller targets for `agent`: bound standalone OpenCode sessions whose MCP is gone but whose plugin still polls, and (T688)
 * bound sessions of the shared service, which still hosts them.
 * Only exact rows of this agent count, and only when no lease-based holder exists for it (the caller decides that).
 * A lease that is still current for a DIFFERENT session (the agent moved, or a sibling holds it) excludes every
 * target: that stale row must not be woken for a mailbox it can no longer claim (T659 review).
 */
export declare function pollerWakeTargets(node: MbxNode, agent: string, sessions: readonly WakeSession[], host?: Hosts): PollerTarget[];
export {};
