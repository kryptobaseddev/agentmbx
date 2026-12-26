import type { MbxNode } from "./node.ts";
export interface SessionJoin {
    mailbox: string | null;
    seat_epoch: number | null;
    harness_session_id: string;
    cleo_session_id: string;
}
export declare function sessionJoin(node: MbxNode, cli: string, harnessSessionId: string, cleoSessionId: string): SessionJoin;
