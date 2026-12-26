import { type CliRunner } from "./claude-plugin.ts";
import { type CliId } from "./harness/registry.ts";
export declare const CLIS: readonly ("agy" | "claude" | "codex" | "grok" | "hermes" | "kimi" | "opencode")[];
export type { CliId };
export type Action = "added" | "updated" | "removed" | "unchanged" | "skipped" | "manual" | "error";
export declare const MCP_STARTUP_TIMEOUT_SEC = 30;
export interface SetupCtx {
    home: string;
    cmd: string[];
    which: (bin: string) => string | null;
    useClis: boolean;
    /** T416: tests pass this so plugin install never spawns the real claude binary. */
    runCli?: CliRunner;
}
export interface Row {
    cli: string;
    item: string;
    path: string;
    action: Action;
    backup?: string;
    note?: string;
}
/** One reversible change to one file. `install`/`uninstall` map the current text (null = no file) to the desired text. */
export interface Edit {
    /** `consent` is a CLI's own approval store for hooks we wrote (Hermes shell-hooks-allowlist.json): not a wiring of ours, so the
     *  generic doctor rows ignore it and a CLI-specific check reports it. */
    cli: CliId;
    kind: "mcp" | "hooks" | "sidebar" | "statusline" | "consent";
    item: string;
    path: string;
    install: (cur: string | null) => string | null;
    uninstall: (cur: string | null) => string | null;
    viaCli?: (ctx: SetupCtx, mode: "install" | "uninstall", cur: string | null) => boolean;
    /** T342: a wiring state that is functional but not what install() would write right now (the
     *  pre-fast-path `hook post-tool` command once the skill script exists). Wired, and the next
     *  setup run upgrades it; doctor should not call it "not wired" in between. */
    isWired?: (cur: string | null) => boolean;
    /** T460: why install() leaves this file alone although it is not wired (a layout we cannot edit without risking the user's
     *  content). Setup reports it as a manual row and doctor as not wired; null = install() can proceed. */
    blocked?: (cur: string | null) => string | null;
    /** File mode for a file setup creates (an existing file keeps its own). */
    mode?: number;
}
/** The bundled skill as {relative path: content}: embedded in the single executable (SEA asset), else read from ../skill. */
export declare function skillFiles(): Record<string, string>;
export declare const shJoin: (argv: string[]) => string;
export declare const hookCommand: (cmd: string[], event: string, cli: string) => string;
/** Split a shell command's leading binary part into tokens, resolving '…' and "…" quoting.
 *  Null when quoting is unbalanced — not parseable confidently, so never "ours". */
export declare function shellTokens(s: string): string[] | null;
/** T533: this install's entry script (realpath), or null when there is none on disk (the SEA
 *  single binary has no script; the [node, script] form can never be "current" there). */
export declare function installedEntry(): string | null;
/** T533: an [anyNode, script] MCP/hook pair wired by ANOTHER shell's node still names this install
 *  when the script realpaths to the installed entry. Whether it stays "current" additionally
 *  depends on the node (see callers); the script alone decides what it names. */
export declare function namesInstalledEntry(script: string): boolean;
/** package.json `engines.node` is `>=24`. A wired interpreter below this is too old. */
export declare const NODE_ENGINES_FLOOR = 24;
/** T654: the binary exists and its major version meets the engines floor. */
export declare function nodeMeetsEnginesFloor(bin: string): boolean;
/** T654: the script realpaths to this install and its package version is this build. */
export declare function scriptNamesThisInstall(script: string): boolean;
/** T526/T532/T533: does `bin` run agentmbx? One token ending in agentmbx (bare, mise/asdf shim,
 *  SEA binary); or two tokens — a node-like runtime plus the agentmbx entry script (T504's
 *  node + script form), in any path spelling. A command composed with anything else is someone
 *  else's and is left alone. */
export declare function runsAgentmbx(bin: string): boolean;
export declare function mcpNodeScriptCurrent(entry: {
    command?: unknown;
    args?: unknown;
}, cmd?: string[]): boolean;
/** T533/T654: the hooks twin of mcpNodeScriptCurrent. [another node, this install's entry] is
 *  current when that node meets the engines floor, so setup leaves the bytes alone. A missing or
 *  too-old node, or a script that resolves elsewhere, is rewritten. */
export declare function hookNamesInstalledEntry(command: string, sub: string, cli: string, cmd?: string[]): boolean;
/** T921: Codex reads $CODEX_HOME (default ~/.codex). Like KIMI_CODE_HOME and GROK_HOME, honored only when `home` is the real homedir. */
export declare const codexDir: (home: string) => string;
export declare const agyMcpConfigPath: (home: string) => string;
export declare const agyHooksConfigPath: (home: string) => string;
export declare const agySettingsPath: (home: string) => string;
export declare const statuslineCommand: (home: string, cli: "claude" | "kimi" | "grok" | "agy", cmd: string[]) => string;
/** The command forms a CURRENT setup writes and recognizes as up to date (T368: doctor warns on
 *  an older recognized form — isOurStatusline also matches those so they upgrade, never read foreign). */
export declare const statuslineForms: (home: string, cli: "claude" | "kimi" | "grok" | "agy", cmd: string[]) => Set<string>;
/** T536: a status line is current when setup would write it, or when it is any existing node
 *  plus this install's entry (the T533 matcher). A mise shim or bare `agentmbx` is ours but not
 *  current, so setup rewrites it and doctor warns — the two never disagree. */
export declare function statuslineCurrent(home: string, cli: "claude" | "kimi" | "grok" | "agy", cmd: string[], command: string): boolean;
/** "absent" = nothing there, "ours" = an exact setup-written command, "foreign" = anything else.
 *  A malformed file is foreign, never a thrown runSetup (review major 2). */
export declare const statuslineState: (home: string, cli: "claude" | "kimi" | "grok" | "agy", cmd: string[]) => "absent" | "ours" | "foreign";
/** The status line command actually configured for a CLI right now (re-review item 2: doctor
 *  checks the configured command, never the one setup would write). Read from the status line
 *  SECTION: grok's config.toml also holds [mcp_servers.mbx] with its own `command = `, and a whole-
 *  file scan would return that one; a status_line key in a non-section form has no command here. */
export declare const statuslineConfiguredCommand: (home: string, cli: "claude" | "kimi" | "grok" | "agy") => string | null;
/** The command configured in `[mcp_servers.mbx]`, not the one setup would write. A missing file,
 *  a non-section form, or invalid TOML has no command to check. */
export declare function grokMcpConfiguredCommand(home: string): string | null;
/** The MCP command argv a CLI's config currently holds for mbx, without the trailing "mcp"
 *  subcommand: [node, script] for what T504's setup writes, [binary] for the older shim/direct
 *  forms (likewise [node, script] through codex/grok's command+args shape). Null when the config
 *  is absent, unparsable, or holds no mbx entry. */
export declare function mcpConfiguredCmd(home: string, cli: CliId): string[] | null;
/** The explicit MCP startup timeout (seconds) a CLI's config currently holds for mbx — T502's
 *  doctor check reads exactly this. Null when it is missing or unparseable; claude and kimi have
 *  no such field in their MCP config shape and always read null (they are never checked). */
export declare function mcpConfiguredTimeout(home: string, cli: CliId): number | null;
/** T654: the node binary of a hook command that is current for this install, else null. */
export declare function currentHookNode(command: string, cli: string, home: string): string | null;
export declare function defaultWhich(bin: string): string | null;
export declare function isSea(): boolean;
/** The argv agents should run (T504): the SEA binary alone, else the absolute node binary running this
 *  process plus the absolute, symlink-resolved agentmbx entry script. The mise/asdf shim is deliberately
 *  not used: a mise upgrade or node pin rewrites or removes the shim and breaks every harness at once,
 *  while node + script stays valid as long as the install directory does. */
export declare function resolveCommand(home?: string, which?: typeof defaultWhich): string[];
/** macOS: `scutil --get LocalHostName`; elsewhere the short hostname. Lowercased, a-z0-9-. */
export declare function defaultHostName(): string;
/** Claude and Codex also take a Stop hook that can keep the turn going ({"decision":"block"}) when mail arrived mid-turn. */
export declare const STOP_EVENTS: [string, string][];
export declare const SETUP_HOOK_TIMEOUT_SEC = 10;
export declare const opencodePluginPath: (home: string) => string;
/** The exact plugin source setup writes. `cmd` is embedded as a JSON string[] and executed with
 *  node:child_process execFile (each element a literal argv entry — B3); AGENTMBX_DEV is stripped
 *  from the child env because the npm-installed launcher runs src/*.ts under it and Node refuses
 *  type-stripping under node_modules (an env leak into an OpenCode server process silently killed
 *  every hook call on 2026-10-06). */
export declare function opencodePluginSource(cmd: string[], ver: string): string;
/** True when `cur` differs from the current template `content` only in the managed version header
 *  (first marker line's ` (agentmbx x.y.z)` suffix). Both must be OUR files with the same marker. */
export declare const headerOnlyDiff: (cur: string | null, content: string) => boolean;
/** True when two package.json texts we generated differ only in the "version" field. */
export declare const versionOnlyPackageDiff: (cur: string | null, content: string) => boolean;
/** T654: the node embedded in an OpenCode plugin that is current for this install, else null.
 *  The template text is unchanged; only the comparison treats another good node as the same file. */
export declare function opencodeWiredNode(cur: string | null, ver: string): string | null;
/** The OpenCode hooks edit: one whole file we own. Foreign content is left alone and reported.
 *  T486: a header-only (release-version) difference is ours and wired — install leaves the file
 *  byte-for-byte alone, so no backup row, no rewrite, and no OpenCode service restart.
 *  T654: a plugin whose only difference is a node that meets the engines floor is also current. */
export declare function opencodeHooks(cmd: string[], ver: string): {
    install: (cur: string | null) => string | null;
    uninstall: (cur: string | null) => string | null;
    isWired: (cur: string | null) => boolean;
};
export declare const opencodeSidebarDir: (home: string) => string;
export declare const opencodeTuiConfig: (home: string) => string;
/** T671: how many of AgentMBX's own pre-edit images to keep per file. */
export declare const BACKUP_KEEP = 2;
/**
 * T671: `<file>.bak-agentmbx-<stamp>` images accumulate one per release, because each setup run writes a new one and
 * nothing ever removes the old ones. Keep the newest `keep` for this exact file and remove the rest. Only names we
 * wrote are considered (`<basename>.bak-agentmbx-`, whose stamp sorts as time), so a user's own file or their own
 * backup name is never touched. Returns the removed paths; a backup that cannot be removed is not a setup failure.
 */
export declare function pruneAgentmbxBackups(path: string, keep?: number): string[];
/** T671: the OpenCode sidebar package's pre-edit images, per managed file. The package is rewritten on every release,
 *  which is where its accumulation comes from; only our own backup names inside that directory are considered. */
export declare function pruneSidebarBackups(home: string, keep?: number): string[];
/** T671: the write-time prune, gated to the sidebar package directory. The images AgentMBX keeps of other managed
 *  files (the owner's claude settings, codex hooks, …) are recovery points of files we edit, so they are never
 *  dropped here — only the OpenCode sidebar package is bounded. */
export declare function pruneSidebarFileBackups(home: string, path: string, keep?: number): string[];
/** The tui.json registration edit: adds ONLY our directory to the "plugin" array — the TUI's
 *  plugin list — leaving every other entry, key, comment and formatting byte-for-byte intact.
 *  Uninstall removes only our entry. */
export declare function opencodeTuiPlugins(entry: string): {
    install: (cur: string | null) => string;
    uninstall: (cur: string | null) => string | null;
    isWired: (cur: string | null) => boolean;
    blocked: (cur: string | null) => "\"plugin\" is not an array" | "tui.json does not parse as JSONC" | "tui.json is not a JSON object" | null;
};
export declare const HERMES_HOOK_EVENTS: readonly [readonly ["on_session_start", "session-start"], readonly ["pre_llm_call", "prompt"]];
/** Hermes asks for each unseen (event, command) pair before it runs a shell hook, and in the TUI (no tty) it silently skips an
 *  unapproved one. The owner chose that setup writes our pairs into ~/.hermes/shell-hooks-allowlist.json (the documented manual
 *  allowlist format): a guarded JSON edit that adds and removes only entries of ours and leaves every other entry byte-for-byte. */
export declare const hermesAllowlistPath: (home: string) => string;
export declare const hermesConfigPath: (home: string) => string;
/** Are the hooks setup wrote approved to run? `auto` when hooks_auto_accept is on in config.yaml; HERMES_ACCEPT_HOOKS / --accept-hooks
 *  are per-process and cannot be seen from here. Read-only: doctor reports it, setup writes it.
 *  T547: an allowlist entry matches by this install's entry script and the hook arguments, under any
 *  node binary that still exists (hookNamesInstalledEntry, the same rule as mcpNodeScriptCurrent).
 *  The node path inside ctx.cmd is not part of that match, so doctor run from a different node than
 *  the one that wrote the allowlist still reports approved. An exact command match stays, for the
 *  single-binary form that has no entry script. A foreign script does not match. */
export declare function hermesConsent(ctx: SetupCtx): {
    state: "approved" | "auto" | "missing" | "unreadable";
    missing: string[];
};
export interface Detected {
    cli: CliId;
    found: boolean;
    why: string;
}
export declare function detect(ctx: SetupCtx): Detected[];
export declare const opencodeConfig: (home: string) => string;
export declare function edits(ctx: SetupCtx, cli: CliId): Edit[];
/** Is this edit already in its installed state? (Used by doctor.) */
export declare function wired(e: Edit): boolean;
export declare const skillDest: (home: string) => string;
export type SkillState = "current" | "outdated" | "modified" | "missing" | "skills-cli";
export declare function skillState(home: string): {
    state: SkillState;
    detail: string;
};
/** Refresh our own outdated copy; never install a removed skill, touch an edited one, or one `npx skills` manages. */
export declare function selfHealSkill(home: string, env?: NodeJS.ProcessEnv): SkillState;
export declare function skillStatus(home: string): {
    installed: boolean;
    state: SkillState;
    detail: string;
    links: {
        cli: CliId;
        path: string;
        ok: boolean;
    }[];
};
export interface RunOpts {
    mode: "install" | "uninstall";
    only?: string[];
    dryRun?: boolean;
    stamp?: string;
}
export declare const timestamp: (d?: Date) => string;
export declare function runSetup(ctx: SetupCtx, o: RunOpts): Row[];
export declare function formatRows(rows: Row[], home?: string): string;
export declare const MANUAL_HINTS: Record<CliId, string>;
export interface OwnerStepOpts {
    mbxHome: string;
    cmd: string[];
    dryRun?: boolean;
    helper?: string | null;
    create?: (home: string, helper: string) => Promise<{
        publicKey: string;
        adopted: boolean;
    }>;
    canPrompt?: (helper: string) => Promise<{
        ok: boolean;
        reason: string;
    }>;
    log?: (line: string) => void;
}
/**
 * The owner step of `agentmbx setup`. An agent may run it: with the macOS Keychain helper, creating the key only needs the
 * human to approve a Touch ID / password prompt. Without the helper (Linux, SSH, no AgentMBX.app) the passphrase must be
 * typed on a terminal, so it prints the exact command for the human instead. Never fails setup.
 */
export declare function ownerStep(o: OwnerStepOpts): Promise<"present" | "created" | "manual" | "failed" | "dry-run">;
