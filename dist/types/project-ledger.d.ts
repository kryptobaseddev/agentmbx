import type { MbxNode } from "./node.ts";
import { type DeliveryReceipt } from "./receipts.ts";
import type { Store } from "./store.ts";
export { LEAD_DEFAULT_TTL_MS, LEAD_MAX_TTL_MS, leadSummary, makeLead, makeLeadRevocation, storeLead, revokeLead, activeLead, isLead, projectLeadView, projectLeadLine, resolveLeadRecipients, } from "./lead-record.ts";
export type { LeadRecord, LeadRevocation, ProjectLeadView } from "./lead-record.ts";
export interface LedgerRecipient extends DeliveryReceipt {
    role: string | null;
}
export interface LedgerItem {
    id: string;
    ts: string;
    from: string;
    to: string[];
    kind: string;
    subject: string;
    thread: string;
    project: string | null;
    /** the project key the sender stamped (its CLEO id, else its normalized git origin): how mail from another checkout or a paired host's own folder joins this ledger (T219, T543) */
    project_key: string | null;
    body: string | null;
    body_withheld?: string;
    recipients: LedgerRecipient[];
    forwarded_by?: string[];
}
export interface LedgerPage {
    project: string;
    lead: string | null;
    messages: LedgerItem[];
    next_cursor: string;
    has_more: boolean;
}
/** Is `id` a message of `project`'s ledger? */
export declare function inLedger(node: {
    store: Pick<Store, "db">;
    host: string;
}, project: string, id: string): boolean;
/** The project ledger for `caller` working in `project`. Bodies: the caller's own mail, or everything for the lead. */
export declare function ledgerPage(node: MbxNode, caller: string, project: string, o?: {
    cursor?: string;
    limit?: number;
}): LedgerPage;
/** Leads who forwarded message `msg` (to anyone). */
export declare function forwardedBy(node: MbxNode, msg: string): string[];
/** The lead who forwarded `msg` to `agent`, for that recipient's header. */
export declare const forwardedTo: (node: MbxNode, msg: string, agent: string) => string | null;
/** Lead-only: re-deliver a project message to another local identity, audited. The recipient's policy for it is still
 *  computed from the original sender: forwarding never adds authority. */
export declare function forwardMessage(node: MbxNode, lead: string, project: string | undefined, id: string, to: string): {
    id: string;
    to: string;
};
