import type { MbxNode } from "./node.ts";
/** A CLEO task id, the only form `task:<id>` addresses. */
export declare const TASK_RE: RegExp;
/** Record task and lane on one session row. An omitted field is left as it is. A rebind does not clear them. */
export declare function setSessionPresence(node: MbxNode, s: {
    cli: string;
    sessionId: string;
    task?: string;
    lane?: string;
}): void;
