import type { MbxNode } from "./node.ts";
/** Whether the plugin inside a standalone OpenCode serve may set effect "allow".
 *  Allow only for a live `ses_` binding whose pid matches, whose lease still matches that
 *  process, and whose agent has an active permissions-class policy. Anything else is an
 *  explicit skip. This never calls the shared OpenCode service. */
export declare function opencodePermissionDecision(node: MbxNode, sessionID: string, pid: number): {
    decision: "allow";
} | {
    skip: true;
};
