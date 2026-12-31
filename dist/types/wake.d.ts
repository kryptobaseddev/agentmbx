import { type KimiServer } from "./kimi-web.ts";
import { desktopRpc, type KimiDesktop } from "./kimi-desktop.ts";
import { MbxNode } from "./node.ts";
export { isWakePrompt, WAKE_PROMPT_RE } from "./prompt-hook.ts";
import { type OpencodeHost } from "./opencode-provider.ts";
import type { WakeOutcome } from "./wake-contract.ts";
import { type MessageRow, type Store } from "./store.ts";
import { type CodexQueueContext } from "./codex-queue.ts";
/** `ok` is true only for an admitted wake or a shown notice. Provider adapters also report the typed `outcome` (T178,
 *  docs/spec/provider-wake-contract.md); the dispatcher decides from the outcome, never from error text. */
export type WakeResult = ({
    ok: true;
    via: string;
} | {
    ok: false;
    via: string;
    error: string;
    retry?: boolean;
}) & {
    outcome?: WakeOutcome;
    failure?: {
        exitCode: number | null;
        stderrClass: string;
        rpcCode?: number;
    };
};
type Fetch = typeof fetch;
/** A wake starts agent work, so a downgraded message cannot borrow the mailbox's broad policy. An owner wake-only policy
 *  (TBD-WAKE) admits named senders within its rate without raising the message's level. */
export declare const hasWakeAuthority: (node: MbxNode, agent: string, message: MessageRow) => boolean;
/** kv key: when the owner last typed a prompt in a session holding `agent` (hook "prompt"; ends relay chains, T104). */
export declare const humanPromptKey: (agent: string) => string;
export declare const isHumanPrompt: (prompt: unknown) => boolean;
/** One wake entry per message: id (T195: lets a session spot a stale hint for mail it already handled), sender, the
 *  owner marker only when owner authority verifies NOW, and the kind with "?" when a reply is wanted. Never a body or a
 *  subject: a wake is submitted as a prompt, and sender-written text there would be an injection path (THREAT-MODEL E2). */
export type WakeTextOptions = {
    owner?: (m: MessageRow) => string | null;
};
/** The wake line: `[mbx] N new: <id> <from> [owner:<fp>] <kind>[?] [T123,T456]; ...`, at most 5 entries then "+k".
 *  The trust and handling rules live in the MCP instructions, the session-start note and every mbx_read header.
 *  Hooks recognise this line with WAKE_PROMPT_RE (which also matches the legacy form during a rolling upgrade). */
export declare function wakeText(agent: string, msgs: MessageRow[], project?: string, o?: WakeTextOptions): string;
/** The owner marker for wake lines: the owner key fingerprint when the message's owner authority verifies against the
 *  CURRENT pairing, grants and revocations (a cached receipt never counts), else null. */
export declare const ownerMarker: (node: MbxNode) => (m: MessageRow) => string | null;
/** A delivered row with the mailbox it sits in: the agent's own, or a project mailbox slot (T557). */
export type PendingRow = MessageRow & {
    agent: string;
};
/** The hint for one wake: the usual sentence for the agent's personal mail, plus one per project mailbox it leads. Ids only, never content. */
export declare function wakeTextFor(node: MbxNode, agent: string, rows: PendingRow[]): string;
export declare const which: (bin: string) => string | null;
/** Grok's interactive session cannot be handed a prompt from outside. Nothing is spawned or written.
 *  `unsupported` holds: retrying cannot grow a path the CLI does not have. */
export declare function wakeGrok(_sessionId: string, _text: string, o?: {
    recheck?: () => boolean;
}): Promise<WakeResult>;
export declare function wakeCodex(threadId: string, text: string, o?: {
    recheck?: () => boolean;
    queue?: CodexQueueContext;
}): Promise<WakeResult>;
export declare function opencodeService(): Promise<{
    url: string;
    auth: string;
} | null>;
/** T642: an OpenCode wake admitted while the session's turn was running. Delivery "queue" holds it until the turn ends. */
export declare const OPENCODE_QUEUED_BEHIND_TURN = "queued-behind-turn";
/** T647: the standalone plugin declined the wake because its session is mid-turn; the mail stays delivered for a later pass. */
export declare const OPENCODE_MIDTURN_BUSY = "session is mid-turn; the wake waits for the turn to end (mail handled meanwhile is not re-alerted)";
/** Remember which of `agent`'s messages were woken into a running turn, newest last (bounded). */
export declare function noteQueuedBehindTurn(store: Store, agent: string, messageIds: readonly string[], at: string): void;
/** When this message's wake was admitted behind `agent`'s running turn, else null. */
export declare function queuedBehindTurnAt(store: Store, agent: string, messageId: string): string | null;
/** T667: the watcher printed a wake hint naming these deliveries. Observation is unconfirmed: the harness
 *  drops a background-task completion that lands mid-turn. If nothing ever surfaces the mail, the daemon
 *  requeues it once (requeueWatchReported); the Stop hook reconciles the marker for mail a turn surfaced. */
export declare const watchReportedKey: (mailbox: string) => string;
export declare function noteWatchReported(store: Store, mailbox: string, ids: readonly string[], at?: string): void;
/** Drop marker ids a turn surfaced (the Stop continuation takes them) or that are no longer unread. */
export declare function reconcileWatchReported(node: MbxNode, agent: string, surfacedIds: readonly string[]): void;
/** One re-drive per message: a watcher-reported delivery nothing surfaced goes back to 'delivered' once,
 *  so the normal dispatch checks (brake, mute, liveWatcher, wantsWake) drive it again instead of leaving it
 *  stranded as 'notified' after the dropped exit. Gated so the usual surfaces never double-fire: a live
 *  watcher re-reports delivered mail itself, a mute forbids hints and notices, and the wake brake paces the
 *  requeue past the batching window the watcher's own exit spent. Exactly once: the id leaves the marker
 *  with the requeue, so a handled (read/acked) message is never woken again. */
export declare function requeueWatchReported(node: MbxNode, now?: number): void;
/** T524: why a session that the shared service does not host is never pushed through it. */
/** T646: the same session is also loaded in a standalone serve whose plugin could not take the wake right now. */
export declare const OPENCODE_DUAL_HOST_NO_PUSH = "session is loaded by a standalone OpenCode serve as well as the shared service; not posting to the service, which would start a duplicate agent loop";
export declare const OPENCODE_STANDALONE_NO_PUSH = "session is hosted by a standalone OpenCode serve; the shared service would start a duplicate agent loop (next-prompt delivery only)";
/** Push a wake into an OpenCode session. A service-hosted binding (its provider pid is
 *  `opencode serve --service`) keeps the direct synthetic POST below. A standalone serve
 *  (`opencode --standalone` → `opencode serve --stdio`) has no shared push channel: the plugin
 *  in that serve polls a loopback queue and admits the text with `ctx.session.synthetic` (T519).
 *  No waiting plugin is not_submitted/no-target and this function does not call the service, so
 *  the service starts no turn and takes no snapshot (T524). An unknown host stays not_submitted. */
export declare function wakeOpencode(sessionId: string, text: string, o?: {
    recheck?: () => boolean;
    service?: typeof opencodeService;
    fetch?: Fetch;
    pid?: number | null;
    host?: (pid: number | null | undefined) => OpencodeHost;
    waiters?: () => {
        sessionID: string;
        pid: number;
    }[];
}): Promise<WakeResult>;
/** One bound session row as the kimi adapter needs it. */
export interface KimiSessionRef {
    session_id: string;
    pid: number | null;
}
/**
 * Wake a kimi web-hosted session by submitting the wake text as a user prompt through the server's REST API
 * (POST /api/v1/sessions/{id}/prompts, bearer server.token). A binding counts as hosted only when its pid is a live
 * `kimi web` server instance ($KIMI_CODE_HOME/server/instances); terminal TUI sessions have no instances row and
 * are never woken. A hosted session that is busy returns `retry: true` so the dispatcher leaves the mail queued
 * for its next pass instead of spending wake budget (its Stop hook also surfaces new mail mid-turn).
 */
export declare function wakeKimi(s: KimiSessionRef, text: string, o?: {
    server?: KimiServer | null;
    fetch?: Fetch;
    model?: string | null;
    recheck?: () => boolean;
}): Promise<WakeResult>;
type DesktopRpc = typeof desktopRpc;
/**
 * Wake a Kimi desktop conversation through the app's control socket (T033): conversations.list maps the bound kernel
 * session id to its conversation, conversations.getBusy skips a turn in progress, conversations.send starts the turn.
 * A session counts as desktop-hosted only when its recorded pid is the live daimon of runner.state.json.
 */
export declare function wakeKimiDesktop(s: KimiSessionRef, text: string, o?: {
    desktop?: KimiDesktop | null;
    rpc?: DesktopRpc;
    recheck?: () => boolean;
}): Promise<WakeResult>;
export type DesktopNote = {
    title?: string;
    subtitle?: string;
    body: string;
    id?: string;
    openCmd?: string;
};
type Cmd = {
    via: string;
    file: string;
    args: string[];
    timeout: number;
};
/** The branded notifier inside AgentMBX.app, if installed (MBX_NOTIFIER overrides, e.g. for tests). */
export declare function macNotifierPath(home?: string, env?: NodeJS.ProcessEnv): string | null;
/** Shell command a click on a wake notification runs (in a new Terminal window): this agent's inbox. */
export declare function inboxCommand(agent: string, node?: string, bin?: string): string;
/** Ordered notification commands for this platform: the first that succeeds wins. Pure, so it is testable. */
export declare function desktopCommands(n: DesktopNote, o?: {
    platform?: NodeJS.Platform;
    home?: string;
    env?: NodeJS.ProcessEnv;
}): Cmd[];
export declare function notifyDesktop(n: DesktopNote): Promise<WakeResult>;
/** T756: stalled work mail alerts the stuck agent's project lead (desktop notices stay off by owner decision 2026-10-28).
 *  Request/task/decision/alert only, at most once per agent per STALL_ALERT_MS, never for the lead's own mail or system
 *  mail. Ids and senders only, never content. T1184: a session that waits for its person is reported as that, never as stuck, and
 *  within its own window, so it cannot hold back the alert of a real stall. Returns the lead it alerted, or null. */
export declare const STALL_ALERT_MS: number;
export declare function alertLeadOfStall(node: MbxNode, agent: string, rows: PendingRow[], now?: number, why?: "stalled" | "untaken"): string | null;
/** An `unknown` attempt is held this long before its mail may be woken once more (still within WAKE_LIMITS). */
export declare const UNKNOWN_HOLD_MS: number;
/** Owner control: no wake hints or desktop notices for `agent` until `until` (mail stays unread and searchable). */
export declare function muteWakes(node: MbxNode, agent: string, until: Date | null): void;
export declare const wakeMutedUntil: (node: MbxNode, agent: string, now?: number) => string | null;
/** A successful wake still unread after this long counts as untaken (the session may be wedged while its process lives). */
export declare const UNTAKEN_AFTER_MS: number;
/**
 * Work mail that a session wake reached (state notified, no note) but that is still unread after UNTAKEN_AFTER_MS is
 * marked `untaken`, audited, and reported to the agent's project lead once per STALL_ALERT_MS, so a session that shows
 * live while stuck does not hide its mail behind "dispatcher admission pending". A later read moves it on as usual.
 * T1184: mail flagged while the session waited for its person was reported as that. If it is still untaken UNTAKEN_AFTER_MS after
 * the wait ended, the session may be stuck after all, and the lead hears that too.
 */
export declare function flagUntakenWakes(node: MbxNode, now?: number): {
    agent: string;
    count: number;
}[];
/** A live `agentmbx watch` process for this agent (T033): the session wakes itself when it exits, so the daemon defers. */
export declare const watcherKey: (agent: string) => string;
export declare const WATCHER_FRESH_MS = 15000;
export declare function liveWatcher(node: MbxNode, agent: string, now?: number): boolean;
/** T1123: waiting mail a wake pass reads before it lets the event loop answer whatever arrived meanwhile. */
export declare const READ_PAGE = 200;
/** T1060: false when a message `m` can wake nobody: an ordinary kind that needs no reply and mentions no one, by its envelope, as wantsWake
 *  reads it. Anything else, a missing field or an unknown kind included, is left to wantsWake. */
export declare const MAY_WAKE_SQL: string;
/** T966: delivered rows marked notified per transaction by a wake pass. T1060: each commit makes the next status answer count the
 *  mailbox again, so few large batches: one statement marks 1,000 rows in the time 500 took one by one. */
export declare const MARK_BATCH = 1000;
/** One pass of the wake dispatcher: every delivered-but-not-notified message is either woken, batched or skipped. */
export declare function dispatchWakes(node: MbxNode, now?: number): Promise<{
    agent: string;
    result: WakeResult | {
        ok: false;
        via: "brake";
        error: string;
    };
}[]>;
