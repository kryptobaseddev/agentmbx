import type { MbxNode } from "./node.ts";
import type { ProcessEvidence } from "./identity-leases.ts";
export declare const DEFAULT_RETURN_DAYS = 7;
export interface Phantom {
    name: string;
    messages: string[];
    hosts: string[];
}
/** Mailboxes created here only by mail from paired hosts that know the name themselves: never held, registered or
 *  aliased here, and every unacked message came from a host where an agent of that name exists. */
export declare function phantomMailboxes(node: MbxNode): Phantom[];
/** Retire phantom mailboxes: their copies are marked handled with a note naming where the real recipient got it. */
export declare function retirePhantoms(node: MbxNode, apply: boolean): Phantom[];
/** Days before never-claimed mail is returned (config `stranded_return_days`; 0 turns it off). */
export declare function returnDays(node: MbxNode): number;
/**
 * Return mail that waited `days` in a mailbox that is not established here (no agents row, lease, registration or alias:
 * an explicit name@thishost typo, or a legacy delivery-only name). Real mailboxes that never hold a lease (CLI/shell
 * senders, backfilled identities, aliases) are never returned. The sender gets an alert in the same thread and the copy
 * is marked handled with a "returned to sender" note, which the sender's mbx_sent shows. Exactly once: a kv marker is
 * written before the notice, so a crash between the notice and the ack never returns the same copy twice. Only mail
 * delivered after this feature first ran is returned; older stranded mail stays for its owner to decide (doctor lists it).
 */
export declare function returnNeverClaimed(node: MbxNode, now?: number, days?: number): {
    id: string;
    mailbox: string;
    sender: string;
}[];
export interface EscalatedCopy {
    id: string;
    mailbox: string;
    from: string;
    subject: string;
    urgent: "alert" | "needs-reply";
}
/** Escalate unacked urgent copies (T491) in established local mailboxes with no live holder: one desktop
 *  notice to the owner per copy, exactly once (a kv marker written before the notice). `notify` is injected
 *  so tests capture the notice and the daemon passes notifyDesktop; without it the marker and audit row
 *  still record the escalation. Returns the copies escalated by this pass. */
export declare function escalateUnheldMail(node: MbxNode, now?: number, notify?: (subtitle: string, body: string) => void): EscalatedCopy[];
/** How many unacked copies of `mailbox` the T491 pass has escalated (doctor's stranded row names it). */
export declare function escalatedCount(node: MbxNode, mailbox: string): number;
export declare const SURFACE_LIST_MAX = 50;
export declare const surfacedKey: (mailbox: string) => string;
/** True while a T835 digest holds this copy's owner notice. */
export declare function surfacedHold(node: MbxNode, id: string, mailbox: string, now: number): boolean;
export interface SurfacedMailbox {
    mailbox: string;
    office: string;
    project: string;
    unread: number;
    urgent: number;
    newest: string;
    digest: string;
}
export declare function surfaceStrandedToLead(node: MbxNode, now?: number, o?: {
    inspect?: (pid: number) => ProcessEvidence;
}): SurfacedMailbox[];
