// T1049: the one harness list (design: cleo docs fetch harness-adapter-contract, section 2). Every per-feature
// harness list (setup's CLIS, the statusline adapters, REBINDING_CLIS, sharedConversationCli, WakeProvider and
// detectHost's classification) is derived from HARNESSES. Imports nothing, so the statusline and post-tool fast
// paths that read it never load node.ts or mcp.ts (test/harness-registry.test.ts).

interface HarnessEntry {
  readonly id: string;
  /** `agentmbx setup` installs it (setup's CLIS, CliId). */
  readonly setup: boolean;
  /** Its position in `agentmbx statusline <cli>`, when it has a statusline adapter (T313). */
  readonly statusline?: number;
  /** A provider wake adapter exists (WakeProvider, wake-contract.ts). */
  readonly wake: boolean;
  /** One conversation per process; rebinding: /clear, /new, /resume replace the session id of the same process;
   *  shared-transport: one MCP transport multiplexes conversations (cli-identity.ts). */
  readonly process: "one-conversation" | "rebinding" | "shared-transport";
  /** detectHost: rules tried by rank, first match wins; a rule matches on the provider's comm or its args. */
  readonly detect?: { readonly rank: number; readonly comm?: RegExp; readonly args?: RegExp };
  /** T1080: its MCP config format has a real startup-timeout field (T502; doctor's TIMEOUT_CLIS). */
  readonly mcpTimeout?: true;
  /** T1080: provider push opens a turn in an idle session (node.ts WAKEABLE, mcp.ts noPush). */
  readonly push?: true;
  /** T1080: one provider process may serve several conversations, so a hook neither records a per-pid
   *  session hint nor treats its activity as the process's own (cli.ts hook handler). */
  readonly sharedProcess?: true;
  /** T1080: the Stop hook may continue a turn for new mail (cli.ts stop handler). */
  readonly stopHook?: true;
  /** T1080: `agentmbx statusline suggest` can compose its status line (statusline-suggest.ts). */
  readonly suggest?: true;
}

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
] as const satisfies readonly HarnessEntry[];

type Harness = (typeof HARNESSES)[number];
const ids = <H extends Harness>(pick: (h: Harness) => h is H): readonly H["id"][] => HARNESSES.filter(pick).map((h) => h.id);

/** Harnesses `agentmbx setup` installs. */
export type CliId = Extract<Harness, { setup: true }>["id"];
export const SETUP_CLIS: readonly CliId[] = ids((h): h is Extract<Harness, { setup: true }> => h.setup);

/** Harnesses with a statusline adapter, in `agentmbx statusline <cli>` order. */
export const STATUSLINE_CLIS: readonly Harness["id"][] = HARNESSES.filter((h) => "statusline" in h)
  .sort((a, b) => ("statusline" in a ? a.statusline : 0) - ("statusline" in b ? b.statusline : 0)).map((h) => h.id);

/** Harnesses with a provider wake adapter; WakeProvider adds the notice-only "desktop". */
export type WakeHarness = Extract<Harness, { wake: true }>["id"];
export const WAKE_HARNESSES: readonly WakeHarness[] = ids((h): h is Extract<Harness, { wake: true }> => h.wake);

/** Harnesses whose /clear, /new or /resume replace the session id of the same process. `includes` takes any cli string. */
export type RebindingCli = Extract<Harness, { process: "rebinding" }>["id"];
export const REBINDING_CLIS: readonly RebindingCli[] & { includes(cli: string): boolean } =
  ids((h): h is Extract<Harness, { process: "rebinding" }> => h.process === "rebinding");
const SHARED: readonly string[] = HARNESSES.filter((h) => h.process === "shared-transport").map((h) => h.id);
export const sharedConversationCli = (cli: string): boolean => SHARED.includes(cli);

/** T1080: the per-feature lists below, each from its own per-entry flag. */
export const MCP_TIMEOUT_CLIS: readonly CliId[] = ids((h): h is Extract<Harness, { mcpTimeout: true }> => "mcpTimeout" in h);
export const PUSH_CLIS: readonly string[] = ids((h): h is Extract<Harness, { push: true }> => "push" in h);
export const SHARED_PROCESS_CLIS: readonly string[] = ids((h): h is Extract<Harness, { sharedProcess: true }> => "sharedProcess" in h);
export const STOP_HOOK_CLIS: readonly string[] = ids((h): h is Extract<Harness, { stopHook: true }> => "stopHook" in h);
export type SuggestCli = Extract<Harness, { suggest: true }>["id"];
export const SUGGEST_CLIS: readonly SuggestCli[] = ids((h): h is Extract<Harness, { suggest: true }> => "suggest" in h);
/** T1080: the cli values the cloud status and sync projections may carry; anything else goes as "unknown". */
export const SYNC_CLIS: ReadonlySet<string> = new Set([...SETUP_CLIS, "cli", "unknown"]);

const DETECT = HARNESSES.flatMap((h) => "detect" in h ? [{ id: h.id, ...h.detect }] : []).sort((a, b) => a.rank - b.rank);
/** detectHost's classification of a provider process from its comm (basename) and args; "unknown" when no rule matches. */
export function detectCli(comm: string, args: string): string {
  for (const d of DETECT) if (("comm" in d && d.comm.test(comm)) || ("args" in d && d.args.test(args))) return d.id;
  return "unknown";
}

/** T1050: where a harness's MCP tool calls name their conversation (design section 2, SessionIdSource "mcp-meta").
 *  keys: the _meta keys, first defined wins; several defined must agree. pattern: a valid session id. root: the
 *  _meta key of the root conversation (Antigravity subagents). Only the per-call metadata names the conversation on
 *  these shared transports: the MCP process's own environment is every conversation's. */
export interface McpMetaSessionIds { readonly kind: "mcp-meta"; readonly keys: readonly string[]; readonly pattern: RegExp; readonly root?: string }
export type SessionIdSource = McpMetaSessionIds;

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
/** Each harness's session-id sources, ordered. Kept beside HARNESSES (not inline) until the open T1080 entry edits land. */
export const SESSION_IDS: { readonly [K in Harness["id"]]?: readonly SessionIdSource[] } = {
  // Codex threadId is the resumable thread. Its sessionId is a distinct execution ID.
  codex: [{ kind: "mcp-meta", keys: ["threadId"], pattern: UUID }],
  // OpenCode 2.0.15 uses the namespaced key; current docs also describe sessionID.
  opencode: [{ kind: "mcp-meta", keys: ["ai.opencode/sessionID", "sessionID"], pattern: /^ses_[a-zA-Z0-9]{1,128}$/ }],
  agy: [{ kind: "mcp-meta", keys: ["antigravity.google/conversation_id"], pattern: UUID, root: "antigravity.google/root_conversation_id" }],
};

/** The harness's MCP _meta session-id source, if its tool calls carry one. */
export const mcpMetaSessionIds = (cli: string): McpMetaSessionIds | undefined =>
  (Object.hasOwn(SESSION_IDS, cli) ? SESSION_IDS[cli as Harness["id"]] : undefined)?.find((s): s is McpMetaSessionIds => s.kind === "mcp-meta");
