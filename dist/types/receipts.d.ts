import { type ProcessEvidence } from "./identity-leases.ts";
import { type AnswerWait } from "./answer-wait.ts";
import { type LivenessState } from "./liveness.ts";
import { type MbxNode, type RouteTarget } from "./node.ts";
import { type MessageRow, type Store } from "./store.ts";
export type RecipientState = "live-wake" | "live-next-prompt" | "offline" | "queued-no-holder" | "forwarded" | "remote";
export interface RecipientReceipt {
    to: string;
    address: string;
    state: RecipientState;
    detail: string;
}
export interface MailboxLiveness {
    /** True when a session will eventually see mail for this mailbox (live, idle, or an unverified holder). */
    live: boolean;
    state: "live" | "idle" | "unknown" | "offline" | "conflict";
    /** The shared T699 answer, identical on every surface (roster, agent list, receipt). */
    reason: string;
    /** Receipt prose: the holder it last knew, plus this surface's own context. */
    detail: string;
    /** The idle came from a released or expired lease whose session is still running (T699). */
    released?: boolean;
    /** A proven wake path exists for that binding (T688 shared service, or a registered T659 poller). */
    wakeable?: boolean;
}
/** Delivery liveness for a bounded set of member mailboxes (never project slots).
 * Keep the receipt polling deadline even when the process and lease are still live. */
export declare function memberMailboxStates(node: MbxNode, names: readonly string[], now: number): Map<string, LivenessState>;
/** Is a session holding `name` right now — or still there with its lease released? One answer from liveness.ts
 *  (T699), so a receipt cannot call a wakeable session "offline" while the agent list calls it "live". */
export declare function mailboxLiveness(node: MbxNode, name: string, now?: number, o?: {
    inspect?: (pid: number) => ProcessEvidence;
}): MailboxLiveness;
/** One receipt per resolved target of a stored message. */
export declare function recipientReceipts(node: MbxNode, msgId: string, targets: RouteTarget[], now?: number): RecipientReceipt[];
/** T642: what an OpenCode recipient in the middle of a turn sees, and when. */
export declare const OPENCODE_MIDTURN_NOTE = "an OpenCode session in the middle of a turn sees it with its next tool result; the wake follows once that turn ends, if the mail is still unhandled";
export declare const OPENCODE_BEHIND_TURN_NOTE = "wake queued behind the session's running turn: the model sees a notice with its next tool result, the wake when the turn ends";
/** Warning lines for recipients nobody will read soon. */
export declare const offlineWarnings: (rs: RecipientReceipt[]) => string[];
/** Up to 3 existing local names close to `name` (prefix match or edit distance <= 2). */
export declare function suggestNames(node: MbxNode, name: string): string[];
/** Refuse a send to a local name that never existed instead of silently creating a mailbox (T205). Checked before
 *  anything is stored; `name@otherhost` is the other host's business. */
export declare function assertKnownRecipients(node: MbxNode, to: string[]): void;
export interface DeliveryReceipt {
    /** When present, qualifies the raw transport state without altering a signed receipt. */
    truth?: ReceiptTruth;
    address: string;
    state: string;
    updated_at: string | null;
    note: string | null;
    did: string | null;
    liveness: string;
    /** T642: the wake was admitted into a turn already running, so it waits for that turn (or the session's next tool result). */
    wake?: string;
    /** T1175: unread while the session waits for its person; "unknown" only on untaken mail whose harness does not say.
     *  T1184: for a paired host of the same owner it is that host's last report, not part of its signed receipt. */
    waiting?: AnswerWait;
    outbox?: {
        attempts: number;
        last_error_code: string | null;
        next_at: string;
    };
}
/** The truth ladder for sender queries, waits and push. inspected and returned sit below read and acked: they are never reported as either. */
export declare const TRUTH_ORDER: readonly ["queued", "handed-over", "delivered", "notified", "inspected", "returned", "read", "acked"];
export type ReceiptTruth = (typeof TRUTH_ORDER)[number];
export declare const receiptRank: (s: ReceiptTruth) => number;
/** What a receipt row proves, never more: metadata reads and administrative returns are named for what they are. */
export declare function receiptTruth(r: Pick<DeliveryReceipt, "state" | "note">): ReceiptTruth;
/** `live` shares each mailbox's liveness between the messages of one answer: working it out can read processes and files. */
export declare function deliveryReceipts(node: MbxNode, m: MessageRow, now?: number, live?: Map<string, Pick<MailboxLiveness, "detail" | "state"> & {
    waiting?: AnswerWait;
}>): DeliveryReceipt[];
/** One line per recipient, for thread views. */
export declare const receiptLine: (r: DeliveryReceipt) => string;
export declare const OWN_DELIVERY_LIMIT = 100;
export declare const DELIVERY_GUIDANCE: string[];
export interface OwnDeliveryItem {
    id: string;
    peer: string;
    state: "accepted" | Exclude<ReceiptTruth, "handed-over">;
    /** Receipt evidence only. Never copy arbitrary recipient notes into the summary. */
    wake?: "untaken";
    /** T1184: the same statement the receipts carry. */
    waiting?: AnswerWait;
    failure: {
        code: string | null;
        attempts: number;
        next_retry_at: string;
    } | null;
}
export interface OwnDelivery {
    items: OwnDeliveryItem[];
    truncated: boolean;
    drafts: null;
    draft_reason: "no draft store";
    task_completion: "not-reported";
}
/** This identity's outgoing rows only. A paired host that has taken the push, with no delivery rank yet, is accepted. */
export declare function ownDelivery(node: MbxNode, agent: string, now?: number, limit?: number): OwnDelivery;
/** Reconnect text when this identity's own connector report is missing or stale. Reads the lease; writes nothing. */
export declare function connectorGuidance(store: Store, agent: string, now?: number): string[];
export interface SentItem {
    id: string;
    ts: string;
    kind: string;
    subject: string;
    thread: string;
    to: string[];
    recipients: DeliveryReceipt[];
}
export interface SentPage {
    messages: SentItem[];
    next_cursor: string;
    has_more: boolean;
}
/** Mail `agent` sent from this host, oldest first, paged by an opaque cursor that mirrors replay: a frame over a finite
 *  snapshot (message ids are ULIDs, so id order is send order and survives VACUUM); a completed cursor polls for newer. */
export declare function sentPage(node: MbxNode, agent: string, o?: {
    cursor?: string;
    limit?: number;
}): SentPage;
