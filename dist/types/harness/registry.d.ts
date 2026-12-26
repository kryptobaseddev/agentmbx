export declare const HARNESSES: readonly [{
    readonly id: "claude";
    readonly setup: true;
    readonly statusline: 0;
    readonly wake: true;
    readonly process: "rebinding";
    readonly detect: {
        readonly rank: 0;
        readonly comm: RegExp;
        readonly args: RegExp;
    };
}, {
    readonly id: "codex";
    readonly setup: true;
    readonly statusline: 1;
    readonly wake: true;
    readonly process: "one-conversation";
    readonly detect: {
        readonly rank: 2;
        readonly args: RegExp;
    };
}, {
    readonly id: "opencode";
    readonly setup: true;
    readonly statusline: 3;
    readonly wake: true;
    readonly process: "shared-transport";
    readonly detect: {
        readonly rank: 3;
        readonly args: RegExp;
    };
}, {
    readonly id: "kimi";
    readonly setup: true;
    readonly statusline: 2;
    readonly wake: true;
    readonly process: "one-conversation";
    readonly detect: {
        readonly rank: 4;
        readonly args: RegExp;
    };
}, {
    readonly id: "hermes";
    readonly setup: true;
    readonly wake: true;
    readonly process: "rebinding";
    readonly detect: {
        readonly rank: 5;
        readonly args: RegExp;
    };
}, {
    readonly id: "grok";
    readonly setup: true;
    readonly statusline: 4;
    readonly wake: false;
    readonly process: "one-conversation";
    readonly detect: {
        readonly rank: 1;
        readonly comm: RegExp;
    };
}, {
    readonly id: "agy";
    readonly setup: true;
    readonly statusline: 8;
    readonly wake: false;
    readonly process: "shared-transport";
    readonly detect: {
        readonly rank: 6;
        readonly comm: RegExp;
    };
}, {
    readonly id: "copilot";
    readonly setup: false;
    readonly statusline: 5;
    readonly wake: false;
    readonly process: "one-conversation";
}, {
    readonly id: "cursor";
    readonly setup: false;
    readonly statusline: 6;
    readonly wake: false;
    readonly process: "one-conversation";
}, {
    readonly id: "gemini";
    readonly setup: false;
    readonly statusline: 7;
    readonly wake: false;
    readonly process: "one-conversation";
}];
type Harness = (typeof HARNESSES)[number];
/** Harnesses `agentmbx setup` installs. */
export type CliId = Extract<Harness, {
    setup: true;
}>["id"];
export declare const SETUP_CLIS: readonly CliId[];
/** Harnesses with a statusline adapter, in `agentmbx statusline <cli>` order. */
export declare const STATUSLINE_CLIS: readonly Harness["id"][];
/** Harnesses with a provider wake adapter; WakeProvider adds the notice-only "desktop". */
export type WakeHarness = Extract<Harness, {
    wake: true;
}>["id"];
export declare const WAKE_HARNESSES: readonly WakeHarness[];
export declare const REBINDING_CLIS: readonly string[];
export declare const sharedConversationCli: (cli: string) => boolean;
/** detectHost's classification of a provider process from its comm (basename) and args; "unknown" when no rule matches. */
export declare function detectCli(comm: string, args: string): string;
/** T1050: where a harness's MCP tool calls name their conversation (design section 2, SessionIdSource "mcp-meta").
 *  keys: the _meta keys, first defined wins; several defined must agree. pattern: a valid session id. root: the
 *  _meta key of the root conversation (Antigravity subagents). Only the per-call metadata names the conversation on
 *  these shared transports: the MCP process's own environment is every conversation's. */
export interface McpMetaSessionIds {
    readonly kind: "mcp-meta";
    readonly keys: readonly string[];
    readonly pattern: RegExp;
    readonly root?: string;
}
export type SessionIdSource = McpMetaSessionIds;
/** Each harness's session-id sources, ordered. Kept beside HARNESSES (not inline) until the open T1080 entry edits land. */
export declare const SESSION_IDS: {
    readonly [K in Harness["id"]]?: readonly SessionIdSource[];
};
/** The harness's MCP _meta session-id source, if its tool calls carry one. */
export declare const mcpMetaSessionIds: (cli: string) => McpMetaSessionIds | undefined;
export {};
