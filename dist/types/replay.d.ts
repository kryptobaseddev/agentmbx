import type { Store, MessageRow } from "./store.ts";
export interface ReplayOptions {
    cursor?: string;
    limit?: number;
    maxBytes?: number;
    scanLimit?: number;
    project?: string;
    project_host?: string;
    topic?: string;
    thread?: string;
    /** Additive outline projection. Default full replay is unchanged. */
    view?: "full" | "thread-outline-v1";
}
/** T962/T963: a replay row carries no envelope text (its body would appear twice) and no hash of it; read by id returns the envelope. */
export type ReplayRow = Omit<MessageRow, "envelope">;
export type ReplayOutlineItem = {
    id: string;
    content_omitted: true;
    reason: "THREAD_OUTLINE_V1";
    open: {
        tool: "mbx_read";
        ids: [string];
    };
};
export type ReplayItem = ReplayRow | ReplayOutlineItem | {
    id: string;
    content_omitted: true;
    reason: "REPLAY_ITEM_TOO_LARGE";
};
/** `history_pruned` (present only when nonzero): retention-pruned positions this page passed over (T031). */
export interface ReplayPage {
    messages: ReplayItem[];
    next_cursor: string;
    has_more: boolean;
    history_pruned?: number;
}
interface Frame {
    v: 1;
    epoch: string;
    mailbox: string;
    filter: string;
    position: number;
    end: number;
}
export declare function initializeReplay(store: Store): void;
/** Explicit restore/reset write. Stop all writers before restoring and rotating this generation.
 * From the installed package directory, with MBX_HOME explicitly set to the restored store:
 * node --input-type=module -e 'import { MbxNode } from "./dist/node.js"; import { resetReplayEpoch } from "./dist/replay.js"; const n=new MbxNode(); resetReplayEpoch(n.store); n.close();'
 * Reopen daemon/connectors only after this operation succeeds. This is an operator write, never replay.
 */
export declare function resetReplayEpoch(store: Store): void;
declare const encode: (frame: Frame) => string;
/** Frame encoding for callers that build a cursor from a stored position (catch-up). */
export declare const encodeReplayFrame: typeof encode;
/** Highest retained or pruned visibility position for a mailbox; the replay snapshot's end bound. */
export declare function replayMaximum(store: Store, mailbox: string): number;
/** Strict structural validation and decode of one replay frame; scope, epoch and end checks are the caller's. */
export declare function parseReplayFrame(cursor: string): Frame;
/** Caller MUST wrap this query in its actual held-lease read operation; visibility is checked again here. */
export declare function replayQuery(store: Store, mailbox: string, options: ReplayOptions, visible: (row: MessageRow) => boolean, projectHost: (row: MessageRow) => string, project: (row: MessageRow) => MessageRow): ReplayPage;
export {};
