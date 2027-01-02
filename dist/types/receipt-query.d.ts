import type { MbxNode } from "./node.ts";
import { type DeliveryReceipt, type ReceiptTruth } from "./receipts.ts";
export type WaitState = "delivered" | "read" | "acked" | "replied";
/** A per-message bearer token for lease-free receipt queries. Only its SHA-256 is stored. Must run in the send's transaction.
 *  Without ttlMs a token issued again keeps the end of the earlier one. */
export declare function issueReceiptToken(node: MbxNode, msgId: string, ttlMs?: number): string;
/** True when the message has a receipt token that was not revoked (the token itself is not recoverable: only its hash is stored). */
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
        truth: ReceiptTruth;
        attestation: ReceiptAttestation | null;
    })[];
    summary: {
        total: number;
        delivered: number;
        read: number;
        acked: number;
    };
    /** Direct replies in this message's thread, oldest first: not the sender's own (also under a new name), not notices of AgentMBX itself. */
    replies: {
        id: string;
        from: string;
        ts: string;
    }[];
}
type Access = {
    sender: string;
} | {
    token: string;
};
/** Ends a message's receipt token for its sender, its holder, or the owner at a terminal. False: there was none to end. */
export declare function revokeReceiptToken(node: MbxNode, id: string, access: Access | {
    owner: true;
}, by: string): boolean;
/** Receipts for one message this host sent, and the replies its sender got. */
export declare function messageReceipts(node: MbxNode, id: string, access: Access): MessageReceipts;
/** True once every recipient row reached `state` (read also counts acked); "replied": once one reply came. */
export declare const reached: (x: MessageReceipts, state: WaitState) => boolean;
/**
 * Poll `look` until `state` is reached (see reached) or `waitMs` passes. T782: a store that is locked for a moment
 * mid-wait is not the answer, so a busy poll keeps the last receipts and polls again; any other error still throws.
 */
export declare function waitForReceipts(look: () => MessageReceipts, state: WaitState | undefined, waitMs: number, busy: (e: unknown) => boolean, sleep?: (ms: number) => Promise<void>): Promise<{
    receipts: MessageReceipts;
    done: boolean;
}>;
export declare function receiptsText(x: MessageReceipts): string;
export {};
