import type { MbxNode } from "./node.ts";
import { type DeliveryReceipt } from "./receipts.ts";
export declare const RECEIPT_ORDER: readonly ["queued", "handed-over", "delivered", "notified", "read", "acked"];
export type WaitState = "delivered" | "read" | "acked";
/** A per-message bearer token for lease-free receipt queries. Only its SHA-256 is stored. Must run in the send's transaction. */
export declare function issueReceiptToken(node: MbxNode, msgId: string): string;
/** True when the message was given a receipt token (the token itself is not recoverable: only its hash is stored). */
export declare function hasReceiptToken(node: MbxNode, msgId: string): boolean;
/**
 * scope: "recipient-host" = signed by the recipient's own (paired) host, so it is evidence to a third party.
 * scope: "self" = signed by this host, which is also the sender's host, about a recipient on this host. It shows this host's
 * own delivery state and attests nothing to anyone else, even though its signature checks out (verified: true).
 */
export interface ReceiptAttestation {
    record: Record<string, unknown>;
    sig: string;
    signer: string;
    verified: boolean;
    scope: "recipient-host" | "self";
}
export interface MessageReceipts {
    id: string;
    from: string;
    ts: string;
    kind: string;
    thread: string;
    to: string[];
    recipients: (DeliveryReceipt & {
        attestation: ReceiptAttestation | null;
    })[];
    summary: {
        total: number;
        delivered: number;
        read: number;
        acked: number;
    };
}
/** Receipts for one message this host sent, for its sender (by lease) or the holder of its receipt token. Unknown or foreign: NOT_FOUND. */
export declare function messageReceipts(node: MbxNode, id: string, access: {
    sender: string;
} | {
    token: string;
}): MessageReceipts;
/** True once every recipient row reached `state` (read also counts acked). */
export declare const reached: (x: MessageReceipts, state: WaitState) => boolean;
/**
 * Poll `look` until every recipient reaches `state` or `waitMs` passes. T782: a store that is locked for a moment
 * mid-wait is not the answer, so a busy poll keeps the last receipts and polls again; any other error still throws.
 */
export declare function waitForReceipts(look: () => MessageReceipts, state: WaitState | undefined, waitMs: number, busy: (e: unknown) => boolean, sleep?: (ms: number) => Promise<void>): Promise<{
    receipts: MessageReceipts;
    done: boolean;
}>;
export declare function receiptsText(x: MessageReceipts): string;
