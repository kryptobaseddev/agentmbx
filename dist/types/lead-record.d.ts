import type { MbxNode } from "./node.ts";
import { type LeadAppointment } from "./lead-seat.ts";
export declare const LEAD_DEFAULT_TTL_MS: number;
export declare const LEAD_MAX_TTL_MS: number;
export type LeadRecord = {
    v: 1;
    type: "lead";
    id: string;
    project: string;
    agent: string;
    host: string;
    iat: string;
    exp: string;
    owner_fp: string;
};
export type LeadRevocation = {
    v: 1;
    type: "lead-revoke";
    id: string;
    target: string;
    iat: string;
    owner_fp: string;
};
/** The current lead: a v1 owner-signed record, or a v2 appointment made automatically under a signed mode (T592). */
export type EffectiveLead = LeadRecord | LeadAppointment;
export declare function makeLead(o: {
    project: string;
    agent: string;
    host: string;
    ownerPub: string;
    ttlMs?: number;
    now?: Date;
}): LeadRecord;
export declare function makeLeadRevocation(target: string, ownerPub: string, now?: Date): LeadRevocation;
export declare const leadSummary: (r: LeadRecord) => string;
/** Owner keys this host trusts: its own, plus adopted owners (paired-device principals). */
export declare const trustedOwners: (node: MbxNode) => string[];
export declare function signedBy(node: MbxNode, rec: unknown, sig: string, owner_fp: string): boolean;
/** Read a coherent local snapshot for a guarded owner appointment. */
export declare function readLeadGuard(node: MbxNode, project: string, now?: Date): {
    token: string;
    project: string;
    epoch: number;
    ref: string | null;
    state: string;
};
/** Store a signed lead record (verified here and again on every read). Later records for the same project supersede. */
export declare function storeLead(node: MbxNode, rec: unknown, sig: string, expectedSeat?: string): LeadRecord;
/** Revoke a stored lead record with a signed revocation. */
export declare function revokeLead(node: MbxNode, rev: unknown, sig: string): LeadRevocation;
/** The current lead of `project`, re-verified now: the newest authenticated record supersedes older ones even when it ends. A record belongs to the
 *  folder it was signed for, or to any other checkout of the same CLEO project (T543: the stored key matches). The owner's
 *  signature is checked exactly as before; the key only decides which signed records are candidates for this project. */
export declare function activeLead(node: MbxNode, project: string, now?: Date): EffectiveLead | null;
export declare function leadFor(node: MbxNode, project: string, key: string, now: Date): EffectiveLead | null;
/** The newest authenticated v1 record of `project` (or exactly record `id`), with its validity now. Never skips a terminal head. */
export declare function legacyHead(node: MbxNode, project: string, key: string, now: Date, id?: string): {
    record: LeadRecord;
    validity: LeadValidity;
} | null;
type LeadValidity = "active" | "revoked" | "expired";
export declare const LEAD_HISTORY_LIMIT = 20;
export interface LeadHistoryEntry {
    id: string;
    record: LeadRecord | null;
    state: "head" | "shadowed" | "invalid" | "unverified";
    reason: LeadValidity | "invalid" | "oversized";
}
export interface LeadHistory {
    head: LeadRecord | null;
    active: LeadRecord | null;
    state: LeadValidity | "none" | "unknown";
    records: LeadHistoryEntry[];
    truncated: boolean;
}
/** Bounded diagnostic history, not a new authority/liveness source. Unknown coverage never means vacant. */
export declare function leadHistory(node: MbxNode, project: string, key?: string, now?: Date, limit?: number): LeadHistory;
/** Every project's current lead, each re-verified now like `activeLead` (T496). A project whose head is
 *  expired/revoked, or has no authenticated record, has no entry. One entry per project, however many checkouts have
 *  records (T543). Ordered by project folder. */
export declare function activeLeads(node: MbxNode, now?: Date): EffectiveLead[];
export declare const isLead: (node: MbxNode, agent: string, project: string | undefined) => boolean;
export interface ProjectLeadView {
    project: string | null;
    address: string | null;
    exp: string | null;
}
/** What `agentmbx status` and `agentmbx whoami` show for the owner-designated lead. */
export declare function projectLeadView(node: MbxNode, project: string | undefined, now?: Date): ProjectLeadView;
export declare function projectLeadLine(view: ProjectLeadView): string;
/** The expanded `to` plus the address `lead`/`role:lead` resolved to (null when no lead token was
 *  present), so the caller can mark exactly the targets the tokens produced (T491). */
export interface LeadResolution {
    to: string[];
    leadAddress: string | null;
}
/** Expand `lead` and `role:lead` to the project's current lead before the envelope is signed: its project office on this host
 *  (T594), else the lead's address on its paired host.
 *  Any other role stays a fan-out. Both tokens are one address and are de-duplicated. A prebuilt
 *  envelope is not passed here: its signature already commits to `to`. Holder liveness is NOT
 *  consulted here (that graph belongs to receipts); the returned leadAddress lets the caller mark
 *  the resolved targets for the send-time receipt check. */
export declare function resolveLeadRecipients(node: MbxNode, fromName: string, to: string[], project?: string): LeadResolution;
/** T892: an owner lead record is reminded 7 days and again 48 hours before it lapses (a policy gets one reminder at 48 h). */
export declare const LEAD_REMINDER_STAGES: readonly [{
    readonly stage: "7d";
    readonly ms: number;
}, {
    readonly stage: "48h";
    readonly ms: number;
}];
/**
 * T892 (axiom-app: a 30-day record lapsed with no warning): the owner-signed lead records still current for their project whose
 * expiry falls inside a reminder stage not yet sent (sendLeadReminders); only the latest stage due is returned, so a daemon that
 * was down does not send both. A superseded or revoked record is never reminded.
 */
export declare function dueLeadReminders(node: MbxNode, now?: Date): {
    record: LeadRecord;
    stage: string;
}[];
/** Send each due reminder with `send`, then mark it sent. T1117: one whose send throws stays due for the next pass, and never
 *  stops the others. A later stage covers the earlier one, so every stage up to it is marked. */
export declare function sendLeadReminders(node: MbxNode, send: (due: {
    record: LeadRecord;
    stage: string;
}) => void, now?: Date): void;
export {};
