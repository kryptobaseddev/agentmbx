import { z } from "zod";
import type { NexusSender } from "./nexus-types.ts";
import { type MbxNode } from "./node.ts";
export declare const RECEIPT_STATES: readonly ["delivered", "notified", "read", "acked"];
export type ReceiptState = typeof RECEIPT_STATES[number];
/** One message can't fan out into more receipt rows than this per host (a paired host can't grow our table at will). */
export declare const MAX_RECIPIENTS_PER_HOST = 200;
export declare const RECEIPT_BATCH = 200;
export declare const ReceiptRecord: z.ZodObject<{
    v: z.ZodLiteral<1>;
    type: z.ZodLiteral<"receipt">;
    msg: z.ZodString;
    recipient: z.ZodString;
    state: z.ZodEnum<{
        acked: "acked";
        delivered: "delivered";
        notified: "notified";
        read: "read";
    }>;
    at: z.ZodString;
    note: z.ZodOptional<z.ZodString>;
    did: z.ZodOptional<z.ZodString>;
    seq: z.ZodNumber;
}, z.core.$strict>;
export type ReceiptRecord = z.infer<typeof ReceiptRecord>;
export interface SignedReceipt {
    rec: ReceiptRecord;
    sig: string;
}
interface OutRow {
    seq: number;
    msg_id: string;
    agent: string;
    host: string;
    state: string;
    note: string | null;
    at: string;
    attempts: number;
}
/** Build and sign the receipt for one queued row. */
export declare function signReceipt(node: MbxNode, row: Pick<OutRow, "seq" | "msg_id" | "agent" | "state" | "note" | "at">, host?: string): SignedReceipt;
/** Due receipts, oldest first, grouped by the host they are owed to. Rows past RETRY_HOURS are dropped (receipts are advisory). */
export declare function dueReceipts(node: MbxNode, now?: number): Map<string, OutRow[]>;
/** Delivered receipts leave the outbox, with the bytes kept for the relay if they were signed for it (whichever path
 *  delivered them: LAN or relay, T333). */
export declare const receiptsSent: (node: MbxNode, seqs: number[]) => void;
/** Back off after a failed push; an older peer without the endpoint is retried hourly until its receipts expire. */
export declare function receiptsDeferred(node: MbxNode, host: string, error: string, now?: number, unsupported?: boolean): void;
export type AcceptResult = "accepted" | "duplicate" | "stale" | `rejected:${string}`;
/**
 * Apply one receipt a paired host sent for a message this host sent. `hop` is the host the request came from (LAN): it
 * must be the recipient's host. The signature is checked against that host's pinned key either way, so a relay that
 * forwards the record can't change it. Receipts apply by state rank, then seq; anything else is a duplicate or stale.
 */
export declare function acceptReceipt(node: MbxNode, item: unknown, hop: string | null, nexus?: NexusSender & {
    relay: string;
}): AcceptResult;
export interface RemoteReceiptRow {
    recipient: string;
    state: ReceiptState;
    at: string;
    note: string | null;
    did: string | null;
}
/** What paired hosts reported for a message this host sent, one row per remote recipient. */
export declare const remoteReceipts: (node: MbxNode, msgId: string) => RemoteReceiptRow[];
declare const Waits: z.ZodArray<z.ZodObject<{
    msg: z.ZodString;
    recipient: z.ZodString;
    since: z.ZodString;
}, z.core.$strip>>;
export type RemoteWait = z.infer<typeof Waits>[number];
/** The daemon reports every minute while a session waits; a report older than this says nothing any more. */
export declare const REMOTE_WAIT_FRESH_MS: number;
/** Per paired host of the same owner: which of its newest unread messages here lie with a session that waits for its person. */
export declare function dueWaits(node: MbxNode, now?: number): Map<string, RemoteWait[]>;
/** Keep what `host`, the verified sender of the request, reports about its own mailboxes. Anything malformed is ignored. */
export declare function acceptWaits(node: MbxNode, host: string, raw: unknown, now?: number): void;
/** The last report of `host` while it is fresh and the host is still under this owner; otherwise nothing is claimed. */
export declare function remoteWaits(node: MbxNode, host: string, now?: number): RemoteWait[];
export {};
