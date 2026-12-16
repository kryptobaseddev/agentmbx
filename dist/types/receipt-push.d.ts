import type { MbxNode } from "./node.ts";
import { type DeliveryReceipt } from "./receipts.ts";
export declare const PUSH_STATES: readonly ["delivered", "read", "acked"];
export type PushState = (typeof PUSH_STATES)[number];
/** The truth ladder a push reports. inspected and returned sit below read and acked: they are never reported as either. */
export declare const TRUTH_ORDER: readonly ["queued", "handed-over", "delivered", "notified", "inspected", "returned", "read", "acked"];
export type ReceiptTruth = (typeof TRUTH_ORDER)[number];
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
/** What a receipt row proves, never more: metadata reads and administrative returns are named for what they are. */
export declare function receiptTruth(r: Pick<DeliveryReceipt, "state" | "note">): ReceiptTruth;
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
