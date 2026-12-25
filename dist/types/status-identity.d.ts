import type { MbxNode } from "./node.ts";
export type StatusIdentityState = "bound" | "unbound" | "ambiguous";
/** T723: this session's binding names a mailbox whose live lease another holder (another key) has: it is not this session's. */
export interface StatusLostTo {
    name: string;
    cli: string;
    session: string;
}
export interface StatusIdentity {
    name: string | null;
    state: StatusIdentityState;
    resolved_by: "session_id" | "pid" | null;
    candidates?: string[];
    lost_to?: StatusLostTo;
}
/** Birth evidence for one pid in lease format (`start` null when dead or unknown). */
export type StatusBirth = (pid: number) => {
    start: string | null;
};
/**
 * T1045: the provider pids whose own hooks reported `sid` (a session hint naming it) when no binding row names it: a
 * provider that continued under a new id (`claude --resume`) while its MCP server holds the old one. Reads no process,
 * so the daemon can read these pids' births off its loop first. Hint freshness and birth are checked by the resolver.
 */
export declare function statusHintPids(node: MbxNode, cli: string, sid: string): number[];
export declare function resolveStatusIdentity(node: MbxNode, cli: string, o?: {
    sessionId?: string | null;
    pid?: number | null;
    birth?: StatusBirth;
}): StatusIdentity;
