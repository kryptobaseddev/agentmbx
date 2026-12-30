import { type OpencodeHost } from "./opencode-provider.ts";
import { readDesktopPlugin } from "./kimi-desktop.ts";
import { MbxNode } from "./node.ts";
import { type CliId, type SetupCtx } from "./setup.ts";
import { type MbxProcess } from "./mcp-lifecycle.ts";
export type Level = "ok" | "fail" | "warn" | "info";
/** `id` names the check family and never changes when the label wording does (doctor --json, agentmbx.doctor/v1).
 *  A family that repeats per harness, session, mailbox or peer shares its id and names the instance in `subject`. */
export interface Check {
    id: string;
    subject?: string;
    level: Level;
    label: string;
    fix?: string;
    /** The exact argv of `fix`, set only where the fix is one runnable agentmbx command (never parsed from the prose). */
    fixArgv?: string[];
}
/** How long doctor waits for the store before it reports "store busy" instead (the normal wait is 5 s per statement). */
export declare const DOCTOR_STORE_WAIT_MS = 1500;
export declare const looksBusy: (error: unknown) => boolean;
/**
 * What doctor can still say when the store is locked: that it is busy, who might hold it, and how loaded the machine is.
 * Reads nothing from the database (it is what is locked); every probe is bounded and best effort.
 */
export declare function storeBusyChecks(home: string, error?: unknown): Check[];
export declare function kimiDesktopPluginChecks(desktop?: import("./kimi-desktop.ts").KimiDesktop | null, readPlugin?: typeof readDesktopPlugin): Promise<Check[]>;
/** --processes observes only the process inventory; it never initializes or repairs the host. */
export declare function processChecks(home: string): Check[];
/** T933: an in-process MCP server is 60-150 MiB; one past this has grown (a leak, or an old build's whole-rollout reads). */
export declare const MCP_RSS_WARN_BYTES: number;
/** T933: warn per MCP process above MCP_RSS_WARN_BYTES with its pid, age and the build it reported (connector:<pid>, same birth only). */
export declare function oversizedMcpChecks(node: MbxNode | null, processes: MbxProcess[], now?: number): Check[];
/** Observational only: doctor must never notify, mark deliveries or consume wake reservations. */
export declare function conversationLoopChecks(node: MbxNode, now?: number): Check[];
export declare const CLAIM_CHURN_LIMIT = 5;
/** T481: one session id leased by an MCP under a different OpenCode serve than the published control endpoint. */
export declare function foreignSessionProvider(node: MbxNode): Check[];
/** Ten-minute claim/release storms indicate connector fights, not useful session work. */
export declare function identityClaimChurn(node: MbxNode, now?: number): Check[];
/** T507: rows whose recorded process is positively dead — force-killed MCP processes never run
 *  their cleanup. The daemon sweeps them within 60 s, so a count that stays nonzero means the
 *  daemon is down or the process table is unreadable. Read-only; shares the sweep's census, so
 *  the numbers agree with what the next sweep clears. */
export declare function staleRowCheck(node: MbxNode): Check;
export declare const VERSION: string;
/** True when something answers HTTP on the daemon port (an unsigned request gets 401, which still proves it is up). */
export declare function daemonAnswers(port: number, timeoutMs?: number): Promise<boolean>;
export interface DaemonReadiness extends Check {
    state: "matching" | "unverified" | "unreachable";
    /** The address a matching daemon really listens on (T1177). */
    bind?: string;
}
/** Diagnostic identity comparison, not authentication or proof of message receipt. No pairing side effects. */
export declare function daemonReadiness(node: MbxNode, timeoutMs?: number): Promise<DaemonReadiness>;
/** Binding evidence is separate from configuration and never proves end-to-end delivery. */
export declare function sessionReadiness(node: MbxNode, cli: string): Check;
/** A `kimi web` server reads its hooks once at start: one started before AgentMBX was set up runs none (no bind, no Stop). */
export declare function kimiServerHooks(home: string, kimiHome?: string): Check[];
/** T611: a live bound Kimi session whose process is past the grace period with no hook evidence recorded
 *  (no per-process resume-entry key, no human-prompt at/after the process start) is silently hook-less:
 *  no unread notices, no resume notice, no Stop continuation. Plain-terminal or app-restart-resumed
 *  kimi-code processes may not dispatch configured hooks at all (Orca/desktop-pane sessions do), and
 *  Kimi fails hook errors open, so nothing surfaces. Read-only advisory; mail still reaches the agent
 *  through the MCP fallback and the watcher wake path. */
export declare function kimiHookEvidence(node: MbxNode, kimiHome?: string, now?: number): Check[];
/** T817 (owner decision D055, superseding D045): a non-expiring yolo grant is allowed but stays visible. Report each
 *  one as a standing warn with its id and the kill switch; never revoke here. */
export declare function nonExpiringYoloPolicies(node: MbxNode): Check[];
/** T790: a device certificate that lapses within 30 days stops that machine counting as yours (wakes, policies). */
export declare function deviceExpiryChecks(node: MbxNode, now?: number): Check[];
/** Mailboxes with unhandled mail no live session will see (T211). Read-only; never claims, forwards or prunes.
 *  Phantom mailboxes (S2) get their own line and the `doctor --fix` hint. */
export declare function strandedMail(node: MbxNode): Check[];
/** T596: the owner-visible project-lead signal, one check per project office homed here (subject = the project). warn: stale,
 *  expired or revoked lead, no lead with office mail waiting, or office mail unread past the notice rung under a live lead;
 *  info: no lead and nothing waiting. Read-only: it never appoints, moves or notifies. */
export declare function projectLeadChecks(node: MbxNode, now?: Date): Check[];
/** Antigravity keeps a conversation's tool list when it restarts an MCP instance (T967), so a conversation opened before the
 *  restart may show no mbx tools. agy names no conversation's start: an mbx instance born after its agy process is the evidence
 *  (conversations open since before the instance started), and unreadable births say so. Read-only. */
export declare function agyMcpRestarts(node: MbxNode, graceMs?: number): Check[];
/** Live sessions waiting for the remembered identity another session currently holds (T211). Read-only. */
export declare function pendingIdentities(node: MbxNode): Check[];
/** T837: store size and how much of it is free pages; the daemon returns them once the store is INCREMENTAL. Read-only. */
export declare function storeSpaceCheck(node: MbxNode): Check;
/** One line on how much `agentmbx identity prune` would retire (T211). Read-only. */
export declare function pruneSummary(node: MbxNode): Check;
/** How many project bindings are older than another project for the same identity (T515). Read-only. */
export declare function staleBindingSummary(node: MbxNode): Check;
/**
 * Which key names this folder's project, and where it came from (T543). A CLEO id from `.cleo/project-id` is shared by every
 * checkout and host; without one the folder path is the key and nothing else matches it. A key that this host has seen on
 * folders with different git origins means a `.cleo` directory was copied, which would merge two unrelated projects.
 */
export declare function projectKeyChecks(node: MbxNode, cwd?: string): Check[];
interface AuditReader {
    prepare(sql: string): {
        all(since: string): unknown[];
    };
}
/** Info when an OpenCode holder's audit shows the hourly release/claim signature. Silent otherwise. Not an install failure. */
export declare function opencodeEvictionCheck(db: AuditReader): Check | null;
export declare function opencodeServiceCheck(node: MbxNode, service?: () => Promise<{
    url: string;
    auth: string;
} | null>, host?: (pid: number | null) => OpencodeHost, waiting?: (sessionID: string, pid: number) => boolean): Promise<Check | null>;
/** Observes wiring, server polls and producer freshness; these do not prove a TUI read or render. */
export declare function opencodePluginChecks(ctx: SetupCtx, node: MbxNode, options?: {
    now?: number;
    fetch?: typeof fetch;
}): Promise<Check[]>;
/** Wiring proves neither Codex runtime hook support nor consent; doctor never changes either. */
export declare function codexHooksChecks(ctx: SetupCtx): Check[];
/** T460: Hermes runs a shell hook only after its (event, command) pair was approved, and in the TUI (no tty) it silently skips an
 *  unapproved one: hooks that are wired but not approved look installed and do nothing. Reads the same state setup writes. A warn
 *  never fails doctor. Silent until the hooks are wired, because the generic hooks row already says so then. */
export declare function hermesHooksChecks(ctx: SetupCtx): Check[];
/** T502: the minimum explicit startup timeout setup writes and doctor accepts (seconds). */
export declare const MCP_STARTUP_TIMEOUT_MIN_SEC = 30;
/** T502: a wired MCP entry should carry the explicit startup timeout setup writes (>= 30s; codex and
 *  grok startup_timeout_sec, opencode timeout in ms, hermes connect_timeout). A config an older setup
 *  wrote has none: a warning row, never a fail — the next `agentmbx setup` repairs the line. Silent
 *  until the entry is wired (the generic row already says not wired) and for CLIs with no such field. */
export declare function mcpTimeoutChecks(ctx: SetupCtx, cli: CliId): Check[];
/** T504: what setup writes is [node, script, "mcp"]. Fail when the node binary or the script path no
 *  longer exists, or when the script's package version differs from this install (a stale path, or a
 *  second older install the harness would actually start). Bare-binary and shim forms (older setups,
 *  and the SEA single binary) are resolved by the harness on its own PATH or are not version-checkable
 *  here, so they stay silent — grok's single-path check (T384) already covers its missing-path case. */
export declare function mcpCommandChecks(ctx: SetupCtx, cli: CliId): Check[];
/**
 * T187: OpenCode's plugin has no resume or re-attach event to consume — session.created fires only for a new
 * conversation — so a revisited conversation is entered through the provider-process generation instead
 * (resume-notice.ts takeServeEntry) and noticed once per generation; the manual fallback is the mailbox itself.
 * A harness fact, like the grok push-path row: info only, and it never fails doctor (T435).
 */
export declare function opencodeResumeSurfaceChecks(): Check[];
export declare function statuslineChecks(ctx: SetupCtx, cli: string): Check[];
/**
 * T314: a legacy `mbx` that is not AgentMBX and sits in an earlier PATH directory than `agentmbx`.
 * The old NAS mailbox shim is that case. The same file reached through another name is not foreign.
 * A warn does not fail doctor. Null means there is nothing to flag.
 */
export declare function legacyMbxShim(pathEnv?: string): Check | null;
/** `into`: the caller's own list, filled as doctor goes, so that if the store locks part way through the checks already made are not lost (cli.ts). */
export declare function doctor(ctx: SetupCtx, mbxHome: string, opts?: {
    peerTimeoutMs?: number;
    into?: Check[];
}): Promise<Check[]>;
export declare const failed: (checks: Check[]) => boolean;
/** agentmbx.doctor/v1 (T803, ADR-100 2.1): the machine contract of `doctor --json`, stable across 0.5.x. Fields are only
 *  ever added. `status` is the worst severity; info counts as ok. Exit code: 0 ok, 1 any fail, 2 worst is warn. */
export declare const DOCTOR_SCHEMA = "agentmbx.doctor/v1";
export type DoctorStatus = "ok" | "warn" | "fail";
export declare const doctorStatus: (checks: Check[]) => DoctorStatus;
export declare const doctorExitCode: (status: DoctorStatus) => number;
export declare function doctorJson(checks: Check[], host: string | null): {
    schema: string;
    version: string;
    host: string | null;
    status: DoctorStatus;
    checks: {
        id: string;
        subject?: string | undefined;
        severity: Level;
        label: string;
        fix?: string | undefined;
        fix_command?: string[] | undefined;
    }[];
};
/** This host's mailbox name from config.json, without opening the store (a locked store must not hide it). */
export declare function configuredHost(mbxHome: string): string | null;
/** T804: per-harness setup state for `version --json`, from the same edits and checks doctor reports. Read-only. */
export interface HarnessState {
    detected: boolean;
    mcp_registered: boolean;
    hooks_installed: boolean;
    current: boolean;
}
export declare function harnessStates(ctx: SetupCtx): Record<string, HarnessState>;
/** T804: every other agentmbx install reachable on PATH or in a known global location (install.sh's ~/.local/bin,
 *  npm's bin beside node, Homebrew and /usr/local), deduplicated, excluding this one. Nothing is executed. */
export declare function otherInstalls(opts?: {
    pathEnv?: string;
    home?: string;
    self?: string;
    extraDirs?: string[];
}): {
    path: string;
    version: string | null;
}[];
/** agentmbx.version/v1 (T804, ADR-100 2.2). Bounded and read-only: the daemon is observed over HTTP, never started. */
export declare const VERSION_SCHEMA = "agentmbx.version/v1";
export declare function versionJson(ctx: SetupCtx, mbxHome: string, daemon: {
    running: boolean;
    reachable: boolean;
    version: string | null;
    pid: number | null;
}): {
    schema: string;
    version: string;
    protocol: string;
    install_kind: import("./version.ts").InstallKind;
    bin: string;
    node: string;
    platform: string;
    daemon: {
        running: boolean;
        reachable: boolean;
        version: string | null;
        pid: number | null;
    };
    store: {
        path: string;
        schema_version: number | null;
    };
    harnesses: Record<string, HarnessState>;
    other_installs: {
        path: string;
        version: string | null;
    }[];
};
/** The store's layout version (PRAGMA user_version), read-only and without opening an MbxNode: no migration, no daemon.
 *  Null when the store does not exist, or stays locked past doctor's bounded store wait. */
export declare function storeVersion(mbxHome: string): {
    path: string;
    schema_version: number | null;
};
/** The pid listening on the daemon port (lsof, bounded). Null when it cannot be told. */
export declare function listenerPid(port: number): number | null;
export declare function formatChecks(checks: Check[]): string;
/** The first word of a POSIX shell command line, unquoted: setup writes paths with shJoin (single quotes, `'\\''` for a
 *  quote); a hand-written command may use double quotes or a bare word. Null when the word is unterminated. */
export declare function firstShellWord(line: string): string | null;
export {};
