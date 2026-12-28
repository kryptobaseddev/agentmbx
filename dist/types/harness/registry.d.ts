export declare const HARNESSES: readonly [{
    readonly id: "claude";
    readonly setup: true;
    readonly statusline: 0;
    readonly wake: true;
    readonly process: "rebinding";
    readonly stopHook: true;
    readonly suggest: true;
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
    readonly mcpTimeout: true;
    readonly push: true;
    readonly sharedProcess: true;
    readonly stopHook: true;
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
    readonly mcpTimeout: true;
    readonly push: true;
    readonly sharedProcess: true;
    readonly stopHook: true;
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
    readonly stopHook: true;
    readonly suggest: true;
    readonly detect: {
        readonly rank: 4;
        readonly args: RegExp;
    };
}, {
    readonly id: "hermes";
    readonly setup: true;
    readonly wake: true;
    readonly process: "rebinding";
    readonly mcpTimeout: true;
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
    readonly mcpTimeout: true;
    readonly stopHook: true;
    readonly suggest: true;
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
    readonly sharedProcess: true;
    readonly stopHook: true;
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
/** Harnesses whose /clear, /new or /resume replace the session id of the same process. `includes` takes any cli string. */
export type RebindingCli = Extract<Harness, {
    process: "rebinding";
}>["id"];
export declare const REBINDING_CLIS: readonly RebindingCli[] & {
    includes(cli: string): boolean;
};
export declare const sharedConversationCli: (cli: string) => boolean;
/** T1080: the per-feature lists below, each from its own per-entry flag. */
export declare const MCP_TIMEOUT_CLIS: readonly CliId[];
export declare const PUSH_CLIS: readonly string[];
export declare const SHARED_PROCESS_CLIS: readonly string[];
export declare const STOP_HOOK_CLIS: readonly string[];
export type SuggestCli = Extract<Harness, {
    suggest: true;
}>["id"];
export declare const SUGGEST_CLIS: readonly SuggestCli[];
/** T1080: the cli values the cloud status and sync projections may carry; anything else goes as "unknown". */
export declare const SYNC_CLIS: ReadonlySet<string>;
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
