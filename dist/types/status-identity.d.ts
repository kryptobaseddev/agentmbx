import type { MbxNode } from "./node.ts";
export type StatusIdentityState = "bound" | "unbound" | "ambiguous";
/** T723: this session's binding names a mailbox whose live lease another holder (another key) has: it is not this session's. */
export interface StatusLostTo {
    name: string;
    cli: string;
    session: string;
}
/** `via` (pid resolution only): the provider pid and the binding row whose live lease proved the name. */
export interface StatusIdentity {
    name: string | null;
    state: StatusIdentityState;
    resolved_by: "session_id" | "pid" | null;
    candidates?: string[];
    lost_to?: StatusLostTo;
    via?: {
        pid: number;
        session_id: string;
    };
}
/** Birth evidence for one pid in lease format (`start` null when dead or unknown). */
export type StatusBirth = (pid: number) => {
    start: string | null;
};
/**
 * T1045: the Claude pids whose own hooks reported `sid` (a session hint naming it) when no binding row names it: a
 * provider that continued under a new id (`claude --resume`) while its MCP server holds the old one. Reads no process,
 * so the daemon can read these pids' births off its loop first. Hint freshness and birth are checked by the resolver.
 */
export declare function statusHintPids(node: MbxNode, cli: string, sid: string): number[];
/** T1065: where a proven session.join records the CLEO session id beside a harness session's binding (kv). */
export declare const cleoSessionKey: (cli: string, harnessSessionId: string) => string;
/** T1066: the CLEO session id a proven join recorded for this harness session, else null. Read-only. */
export declare function cleoSessionOf(node: MbxNode, cli: string, harnessSessionId: string): string | null;
export declare function resolveStatusIdentity(node: MbxNode, cli: string, o?: {
    sessionId?: string | null;
    pid?: number | null;
    birth?: StatusBirth;
}): StatusIdentity;
