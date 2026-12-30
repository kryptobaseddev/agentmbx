import type { MbxNode } from "./node.ts";
import { type ReceiptTruth } from "./receipts.ts";
export { receiptTruth, type ReceiptTruth, TRUTH_ORDER } from "./receipts.ts";
export declare const PUSH_STATES: readonly ["delivered", "read", "acked"];
export type PushState = (typeof PUSH_STATES)[number];
/** How many of a subscriber's newest sent messages one pass looks at, and how many changes one push lists. */
export declare const PUSH_SCAN = 100;
export declare const PUSH_LINES = 50;
export interface ReceiptSubscription {
    v: 1;
    states: PushState[];
    /** Only mail sent at or after this ULID is covered (a subscription is not a history replay). */
    since: string;
    created_at: string;
    by: string;
    /** "<msg> <recipient>" -> the truth already pushed (bounded to the scanned window). */
    seen: Record<string, ReceiptTruth>;
}
export declare function receiptSubscription(node: MbxNode, agent: string): ReceiptSubscription | null;
/** Opt in (or change states). The caller must be `agent` itself (its own held lease): a subscription is sender-scoped. */
export declare function subscribeReceipts(node: MbxNode, agent: string, o: {
    states?: string[];
    by: string;
    now?: Date;
}): ReceiptSubscription;
export declare function unsubscribeReceipts(node: MbxNode, agent: string, by: string): boolean;
export interface ReceiptChange {
    id: string;
    recipient: string;
    truth: ReceiptTruth;
    at: string | null;
    note: string | null;
    on_behalf_of: string | null;
}
/** Receipt rows of `agent`'s recent mail that rose to a subscribed truth since the last push. Read-only. */
export declare function pendingReceiptChanges(node: MbxNode, agent: string, sub: ReceiptSubscription): {
    changes: ReceiptChange[];
    seen: Record<string, ReceiptTruth>;
};
/**
 * One push pass over every subscriber on this host (the daemon runs it every minute). Per subscriber: the pending changes, one
 * coalesced status from mbx within the T596 budget (channel "receipts"), exactly once per change set (idempotency key), and the
 * seen map advances only after the send. Returns the subscribers pushed to.
 */
export declare function runReceiptPush(node: MbxNode, now?: number): string[];
/** Outstanding receipts of `agent` (not yet read or acked by an agent), newest first, bounded: for the new-lead context. */
export declare function outstandingReceipts(node: MbxNode, agent: string, limit?: number): {
    total: number;
    items: ReceiptChange[];
    truncated: boolean;
};
/** T1175: how long a dialog is open and a request unread before its sender is told. Most dialogs are answered sooner. */
export declare const ANSWER_WAIT_AFTER_MS: number;
/**
 * Tell the sender of an unread request once per message that the recipient's session waits for its person. One status (it wakes
 * nobody and never reaches the owner) lists every such message of a sender, within the T596 budget; what the budget holds back is
 * told later if it is still true. Only a sender on this host or on a paired host of the same owner is told.
 */
export declare function runAnswerWaitNotices(node: MbxNode, now?: number): string[];
