import { recordedCodexHome } from "./codex-home.ts";
import { type IdentityLease, type ProcessEvidence } from "./identity-leases.ts";
/**
 * A conversation of a shared provider process (Codex or OpenCode transport, hosted Kimi) that made no mbx call and fired
 * no hook for this long can be taken over by an explicit claim: closing such a conversation does not end its process, so
 * its lease never expires on its own. A dedicated session process (Claude, terminal Kimi) is never taken over this way.
 */
export declare const SHARED_IDLE_MS: number;
/** The MCP lease heartbeat cadence (T343 review nit: one constant shared by mcp.ts, cli.ts's watcher and lead liveness, T593). */
export declare const MCP_HEARTBEAT_MS = 60000;
export declare const activityKey: (name: string) => string;
export interface LeaseActivity {
    at: number;
    shared: boolean;
}
export declare function parseActivity(raw: string | null | undefined): LeaseActivity | null;
export type AvailabilityState = "free" | "offline" | "live" | "idle" | "unknown" | "conflict";
export interface Availability {
    claimable: boolean;
    state: AvailabilityState;
    reason: string;
    /** How a claim takes a still-held lease: from an idle shared-process conversation, or from an older process of the same session. */
    takeover?: "idle-conversation" | "same-session";
    /**
     * T439: the live holder is this same provider session's MCP server under the caller's own provider process, so the caller
     * is a sibling MCP client of that session (OpenCode code mode, a transient Codex connection). It co-uses the holder's
     * lease: it acts as the identity under the holder's lease token without taking, renewing or releasing it.
     */
    coUse?: true;
}
interface HarnessHomes {
    codexStore?: Parameters<typeof recordedCodexHome>[0];
    codexHome?: string;
    grokSessionsFile?: string;
}
interface GrokHolder {
    start: () => string | null;
    providerPid: number;
    session: () => string | null;
}
export declare function trackGrokHolder(pid: number, holder: GrokHolder): () => void;
/** The provider a holder recorded at claim (`mcp-provider:<mcpPid>`). Start is the lease-layer birth time, not a proc-table field. */
export interface RecordedProvider {
    pid: number;
    start: string;
    harness?: true;
}
export declare const providerRecordKey: (mcpPid: number) => string;
/** A kv value is a provider record only when both fields are present and bounded. Anything else is "no record". */
export declare function parseProviderRecord(raw: string | null | undefined): RecordedProvider | null;
/**
 * valid: the recorded pid is still that process (live, same birth, present in the table).
 * dead: the pid is gone. reused: the pid is live but it is a different process. unknown: the evidence cannot decide.
 */
export type RecordedProviderVerdict = "valid" | "reused" | "dead" | "unknown";
export declare function recordedProviderVerdict(table: Map<number, {
    ppid: number;
}>, recorded: RecordedProvider, evidence: ProcessEvidence): RecordedProviderVerdict;
/**
 * The provider process a lease holder serves under. A valid or dead recorded provider wins over the ancestry walk: a
 * reparented server must not look like it moved to launchd, and a reused pid must not be trusted. With no usable record,
 * the answer is the holder's parent, or `callerProvider` when that process is anywhere in the holder's ancestry (a
 * reloaded server is the child of the server it replaced). Null when the holder is not in `table`.
 */
export declare function holderProviderPid(table: Map<number, {
    ppid: number;
}>, holderPid: number, callerProvider?: number, recorded?: RecordedProvider | null, evidence?: ProcessEvidence | null): number | null;
/**
 * The same provider answer for list and claim. A dead record reports that pid with `holderProviderAlive: false` so the
 * caller does not walk up to a live ancestor. A reused or missing record uses the ancestry walk, and a live ancestor is
 * then alive.
 */
export declare function holderProviderView(table: Map<number, {
    ppid: number;
}>, holderPid: number, callerProvider: number | undefined, recorded: RecordedProvider | null, evidence: ProcessEvidence | null, canonicalHarness?: boolean): {
    holderProviderPid: number | null;
    holderProviderAlive: boolean | null;
};
export declare function identityAvailability(o: {
    lease?: IdentityLease;
    evidence: ProcessEvidence;
    activity: LeaseActivity | null;
    conflict?: boolean;
    now: number;
    /**
     * `providerPid`: the caller's provider process. `holderProviderPid`: the provider the live holder serves under.
     * `holderProviderAlive`: false only when that provider was confirmed dead. A pid mismatch without that proof is not takeover (T440).
     * `rootSessionId`: for harnesses like Antigravity that multiplex subagents under a root conversation.
     */
    caller?: {
        cli: string;
        sessionId: string;
        rootSessionId?: string;
        providerPid?: number;
        holderProviderPid?: number | null;
        holderProviderAlive?: boolean | null;
    };
    /** Resolve Codex from the holder's recorded profile. Grok requires the live holder's tracker outside tests. */
    homes?: HarnessHomes;
}): Availability;
export {};
