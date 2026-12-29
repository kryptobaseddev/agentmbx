import type { MbxNode } from "./node.ts";
/** A CLEO task id, the only form `task:<id>` addresses. */
export declare const TASK_RE: RegExp;
/** The mailbox and lease token a caller held when it started; a write that carries them changes nothing once that lease is gone (T1156). */
export interface HeldAs {
    agent: string;
    token: string;
}
/** Record task and lane on one session row. An omitted field is left as it is. A rebind does not clear them. */
export declare function setSessionPresence(node: MbxNode, s: {
    cli: string;
    sessionId: string;
    task?: string;
    lane?: string;
    held?: HeldAs;
}): void;
