import { type ProcessEvidence } from "./identity-leases.ts";
import { type StatusLostTo } from "./status-identity.ts";
import { hudLine } from "./status-render.ts";
import type { StatusV2WithInbox } from "./status-inbox.ts";
import type { MbxNode } from "./node.ts";
export declare const HUD_SCHEMA: "mbx.status/v1";
export declare const HUD_ALIVE_MAX_MS = 10000;
export type HudResolvedBy = "session_id" | "pid" | "none";
export interface HudStatus {
    schema: typeof HUD_SCHEMA;
    mbx_version: string;
    update_available: string | null;
    identity: {
        name: string | null;
        role: string | null;
        state: "bound" | "unbound" | "ambiguous";
        candidates?: string[];
        lost_to?: StatusLostTo;
    };
    /** Every unacked delivery (new + read). Kept with this meaning so existing readers do not change (T650). */
    unread: number;
    /** T650: not yet read (queued, delivered, notified): the status line's headline. Absent in snapshots written before T650. */
    new?: number;
    /** T650: read but not acked, such as mail read and replied to without an ack. Absent before T650. */
    read?: number;
    needs_reply: number;
    from_owner: number;
    /** T913: imported backlog (forwarded or owner-transferred) not read yet. Counted apart from every field above; present only when non-zero. */
    forwarded?: number;
    outbox_unsent: number;
    policy: string[];
    resolved_by: HudResolvedBy;
}
export declare const hudDir: (home: string) => string;
/** Session snapshots are namespaced by CLI so an OpenCode id can never satisfy a Kimi statusline. */
export declare const hudSessionPath: (home: string, cli: string, sessionId: string) => string;
/** Pid snapshots carry cli, pid AND birth time: two processes started in the same second never collide. */
export declare const hudPidPath: (home: string, cli: string, pid: number, start: string) => string;
/** V2 siblings leave the v1 cache contract and one-cat line adapters unchanged. */
export declare const hudSessionV2Path: (home: string, cli: string, sessionId: string) => string;
export declare const hudPidV2Path: (home: string, cli: string, pid: number, start: string) => string;
export declare const hudSessionLinePath: (home: string, cli: string, sessionId: string) => string;
export declare const hudPidLinePath: (home: string, cli: string, pid: number, start: string) => string;
export declare const hudAlivePath: (home: string) => string;
/** T1046: this session's persona as one line, so a custom statusline shows it with a shell `read`, no process spawn. */
export declare const hudSessionNamePath: (home: string, cli: string, sessionId: string) => string;
export declare const HUD_NAME_UNKNOWN = "(unknown)";
/** T1046: the persona line, from an mbx.status/v2 snapshot only: the name when bound (`mailbox` when the snapshot
 *  carries it), `(unbound: <reason>)` when the daemon says unbound, else `(unknown)`. Never "unbound" for unknown.
 *  Names cannot hold parentheses, so the two non-name states can never read as a mailbox. */
export declare function hudNameText(v2: {
    identity: {
        name: string | null;
        state: string;
        lost_to?: StatusLostTo;
    };
    mailbox?: unknown;
}): string;
/** T1154: `<cli>-<session>` to its title text for this tick; null when the row's step failed, so a title is left as it is. */
export type HudTitles = Map<string, string | null>;
/** T1066: the mailbox's unread copies grouped by the CLEO task ids their envelopes reference, bounded to THREADS_BY_TASK_MAX. */
export interface TaskThreadCount {
    task: string;
    unread: number;
    threads: number;
    last_activity: string;
}
export declare const THREADS_BY_TASK_MAX = 10;
/** T1066: `name`'s own unread copies by task: the top THREADS_BY_TASK_MAX tasks by unread count, then latest activity. */
export declare const unreadByTask: (node: MbxNode, name: string) => TaskThreadCount[];
/** Build one mbx.status/v1 snapshot. `from_owner` re-checks authority now, so a revoked grant drops out. */
export declare function hudStatus(node: MbxNode, o: {
    agent: string | null;
    state: HudStatus["identity"]["state"];
    resolvedBy: HudResolvedBy;
    candidates?: string[];
    lostTo?: StatusLostTo;
}): HudStatus;
/** New (unread, not yet read) mail; a snapshot from before T650 only has the unacked total. */
export declare const newCount: (snap: Pick<HudStatus, "unread" | "new">) => number;
/** The pre-rendered statusline segment: the daemon writes it next to each snapshot so the adapter
 *  is one `cat` with no JSON parsing (review: node startup already dominates the render budget).
 *  T1051: rendered by the shared status renderer, so it names the persona as the mod and the sidebar do. */
export { hudLine };
/** T1083: what a statusline prints when the daemon did not report this session's state: a stale or absent heartbeat, or
 *  no line for the session (never bound, bound since the last tick, or a row whose step failed). Never blank, never "unbound". */
export declare const HUD_LINE_UNKNOWN = "mbx (unknown)";
/** T1083: the statusline input named no usable session id, so nothing can say which persona it is. */
export declare const HUD_LINE_NO_SESSION: string;
/**
 * Write snapshots for every bound session and (only when the resolver proves one holder) holder
 * pid+start; drop files whose binding vanished; touch .alive. Per-row failures never abort the
 * pass, and the whole step is wrapped by the caller's own try. Returns each live session's title text (T1154).
 */
export declare function writeHud(node: MbxNode, now?: number): HudTitles;
export declare function hudStatusV2(node: MbxNode, o: {
    cli: string;
    sessionId: string | null;
    agent: string | null;
    state: HudStatus["identity"]["state"];
    resolvedBy: HudResolvedBy;
    candidates?: string[];
    lostTo?: StatusLostTo;
    includeInbox?: boolean;
}, cached?: {
    v1: HudStatus;
    processes: ReadonlyMap<number, ProcessEvidence>;
    now: number;
}): StatusV2WithInbox;
