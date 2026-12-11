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
export declare function resolveStatusIdentity(node: MbxNode, cli: string, o?: {
    sessionId?: string | null;
    pid?: number | null;
}): StatusIdentity;
