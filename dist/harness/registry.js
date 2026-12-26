// T1049: the one harness list (design: cleo docs fetch harness-adapter-contract, section 2). Every per-feature
// harness list (setup's CLIS, the statusline adapters, REBINDING_CLIS, sharedConversationCli, WakeProvider and
// detectHost's classification) is derived from HARNESSES. Imports nothing, so the statusline and post-tool fast
// paths that read it never load node.ts or mcp.ts (test/harness-registry.test.ts).
export const HARNESSES = [
    { id: "claude", setup: true, statusline: 0, wake: true, process: "rebinding", detect: { rank: 0, comm: /claude/i, args: /claude/ } },
    { id: "codex", setup: true, statusline: 1, wake: true, process: "one-conversation", detect: { rank: 2, args: /codex/i } },
    { id: "opencode", setup: true, statusline: 3, wake: true, process: "shared-transport", detect: { rank: 3, args: /opencode/i } },
    { id: "kimi", setup: true, statusline: 2, wake: true, process: "one-conversation", detect: { rank: 4, args: /kimi/i } },
    { id: "hermes", setup: true, wake: true, process: "rebinding", detect: { rank: 5, args: /hermes/i } },
    // T337 review: ^grok$ on the binary name, right after Claude's check — before any args rule, because
    // `grok "fix the claude hook"` and `--cwd …/kimi-tools` would otherwise misclassify; and ngrok is not grok.
    { id: "grok", setup: true, statusline: 4, wake: false, process: "one-conversation", detect: { rank: 1, comm: /^grok$/i } },
    { id: "agy", setup: true, statusline: 8, wake: false, process: "shared-transport", detect: { rank: 6, comm: /^agy$/i } },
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
export const REBINDING_CLIS = HARNESSES.filter((h) => h.process === "rebinding").map((h) => h.id);
const SHARED = HARNESSES.filter((h) => h.process === "shared-transport").map((h) => h.id);
export const sharedConversationCli = (cli) => SHARED.includes(cli);
const DETECT = HARNESSES.flatMap((h) => "detect" in h ? [{ id: h.id, ...h.detect }] : []).sort((a, b) => a.rank - b.rank);
/** detectHost's classification of a provider process from its comm (basename) and args; "unknown" when no rule matches. */
export function detectCli(comm, args) {
    for (const d of DETECT)
        if (("comm" in d && d.comm.test(comm)) || ("args" in d && d.args.test(args)))
            return d.id;
    return "unknown";
}
