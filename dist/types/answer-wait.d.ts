import type { MbxNode } from "./node.ts";
import type { Store } from "./store.ts";
export type AnswerWait = {
    state: "waiting";
    since: string;
} | {
    state: "not-waiting";
} | {
    state: "unknown";
    reason: string;
};
/** The daemon does not share a session's CLAUDE_CONFIG_DIR, so the session's MCP server records it for the Claude process. */
export declare function rememberClaudeDir(store: Store, pid: number, env: NodeJS.ProcessEnv, cwd: string): void;
/** Read-only. A project mailbox answers for its lead's session. */
export declare function answerWait(node: MbxNode, name: string, now?: number): AnswerWait;
/** One wording for receipts and `doctor wake`. */
export declare const answerWaitText: (w: AnswerWait) => string;
