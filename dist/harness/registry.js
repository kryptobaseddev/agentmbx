// T1049: the one harness list (design: cleo docs fetch harness-adapter-contract, section 2). Every per-feature
// harness list (setup's CLIS, the statusline adapters, REBINDING_CLIS, sharedConversationCli, WakeProvider and
// detectHost's classification) is derived from HARNESSES. Imports nothing, so the statusline and post-tool fast
// paths that read it never load node.ts or mcp.ts (test/harness-registry.test.ts).
export const HARNESSES = [
    { id: "claude", setup: true, statusline: 0, wake: true, process: "rebinding", stopHook: true, suggest: true, detect: { rank: 0, comm: /claude/i, args: /claude/ } },
    { id: "codex", setup: true, statusline: 1, wake: true, process: "one-conversation", mcpTimeout: true, push: true, sharedProcess: true, stopHook: true, detect: { rank: 2, args: /codex/i } },
    { id: "opencode", setup: true, statusline: 3, wake: true, process: "shared-transport", mcpTimeout: true, push: true, sharedProcess: true, stopHook: true, detect: { rank: 3, args: /opencode/i } },
    { id: "kimi", setup: true, statusline: 2, wake: true, process: "one-conversation", stopHook: true, suggest: true, detect: { rank: 4, args: /kimi/i } },
    { id: "hermes", setup: true, wake: true, process: "rebinding", mcpTimeout: true, detect: { rank: 5, args: /hermes/i } },
    // T337 review: ^grok$ on the binary name, right after Claude's check — before any args rule, because
    // `grok "fix the claude hook"` and `--cwd …/kimi-tools` would otherwise misclassify; and ngrok is not grok.
    { id: "grok", setup: true, statusline: 4, wake: false, process: "one-conversation", mcpTimeout: true, stopHook: true, suggest: true, detect: { rank: 1, comm: /^grok$/i } },
    { id: "agy", setup: true, statusline: 8, wake: false, process: "shared-transport", sharedProcess: true, stopHook: true, detect: { rank: 6, comm: /^agy$/i } },
    { id: "copilot", setup: false, statusline: 5, wake: false, process: "one-conversation" },
    { id: "cursor", setup: false, statusline: 6, wake: false, process: "one-conversation" },
    { id: "gemini", setup: false, statusline: 7, wake: false, process: "one-conversation" },
];
const ids = (pick) => HARNESSES.filter(pick).map((h) => h.id);
export const SETUP_CLIS = ids((h) => h.setup);
/** Harnesses with a statusline adapter, in `agentmbx statusline <cli>` order. */
export const STATUSLINE_CLIS = HARNESSES.filter((h) => "statusline" in h)
    .sort((a, b) => ("statusline" in a ? a.statusline : 0) - ("statusline" in b ? b.statusline : 0)).map((h) => h.id);
export const WAKE_HARNESSES = ids((h) => h.wake);
export const REBINDING_CLIS = ids((h) => h.process === "rebinding");
const SHARED = HARNESSES.filter((h) => h.process === "shared-transport").map((h) => h.id);
export const sharedConversationCli = (cli) => SHARED.includes(cli);
/** T1080: the per-feature lists below, each from its own per-entry flag. */
export const MCP_TIMEOUT_CLIS = ids((h) => "mcpTimeout" in h);
export const PUSH_CLIS = ids((h) => "push" in h);
export const SHARED_PROCESS_CLIS = ids((h) => "sharedProcess" in h);
export const STOP_HOOK_CLIS = ids((h) => "stopHook" in h);
export const SUGGEST_CLIS = ids((h) => "suggest" in h);
/** T1080: the cli values the cloud status and sync projections may carry; anything else goes as "unknown". */
export const SYNC_CLIS = new Set([...SETUP_CLIS, "cli", "unknown"]);
const DETECT = HARNESSES.flatMap((h) => "detect" in h ? [{ id: h.id, ...h.detect }] : []).sort((a, b) => a.rank - b.rank);
/** detectHost's classification of a provider process from its comm (basename) and args; "unknown" when no rule matches. */
export function detectCli(comm, args) {
    for (const d of DETECT)
        if (("comm" in d && d.comm.test(comm)) || ("args" in d && d.args.test(args)))
            return d.id;
    return "unknown";
}
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
/** Each harness's session-id sources, ordered. Kept beside HARNESSES (not inline) until the open T1080 entry edits land. */
export const SESSION_IDS = {
    // Codex threadId is the resumable thread. Its sessionId is a distinct execution ID.
    codex: [{ kind: "mcp-meta", keys: ["threadId"], pattern: UUID }],
    // OpenCode 2.0.15 uses the namespaced key; current docs also describe sessionID.
    opencode: [{ kind: "mcp-meta", keys: ["ai.opencode/sessionID", "sessionID"], pattern: /^ses_[a-zA-Z0-9]{1,128}$/ }],
    agy: [{ kind: "mcp-meta", keys: ["antigravity.google/conversation_id"], pattern: UUID, root: "antigravity.google/root_conversation_id" }],
};
/** The harness's MCP _meta session-id source, if its tool calls carry one. */
export const mcpMetaSessionIds = (cli) => (Object.hasOwn(SESSION_IDS, cli) ? SESSION_IDS[cli] : undefined)?.find((s) => s.kind === "mcp-meta");
