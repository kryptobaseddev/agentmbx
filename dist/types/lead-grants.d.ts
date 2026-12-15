import { z } from "zod";
import { type EffectiveLead, type LeadRecord } from "./lead-record.ts";
import type { MbxNode } from "./node.ts";
import type { Lookup, PermissionClass } from "./permission.ts";
import type { Store } from "./store.ts";
/** What an owner can delegate through a lead record. read and edit are enforced on the policy line (T551).
 *  A stored outward-reversible-only blob does not gain those classes; they appear only on a fresh signature.
 *  `outward` and `permissions` are never delegated. */
export declare const DELEGABLE_CLASSES: readonly ["outward-reversible", "read", "edit"];
export type DelegableClass = (typeof DELEGABLE_CLASSES)[number];
/** A grant lives at most as long as a collaborate policy (720 h) and never past the lead record it hangs on. */
export declare const GRANT_MAX_TTL_MS: number;
declare const LeadGrantsSchema: z.ZodObject<{
    v: z.ZodLiteral<1>;
    type: z.ZodLiteral<"lead-grants">;
    id: z.ZodString;
    lead: z.ZodString;
    classes: z.ZodArray<z.ZodString>;
    agents: z.ZodArray<z.ZodString>;
    iat: z.ZodString;
    exp: z.ZodString;
    owner_fp: z.ZodString;
}, z.core.$strict>;
export type LeadGrants = z.infer<typeof LeadGrantsSchema>;
export declare function makeLeadGrants(o: {
    lead: LeadRecord;
    classes: string[];
    agents: string[];
    ownerPub: string;
    ttlMs?: number;
    now?: Date;
}): LeadGrants;
/** One plain line: what the owner is signing. Shown before the signature. */
export declare function leadGrantsSummary(g: LeadGrants, lead: LeadRecord): string;
/** Store a signed grants blob on the lead's current record. One immutable blob per record: to change grants the owner signs a new lead record. */
export declare function storeLeadGrants(node: MbxNode, rec: unknown, sig: string, now?: Date): LeadGrants;
/** The grants on `lead`'s row, re-verified now: parse, owner signature, bound to this very record, lifetime. Null otherwise. */
export declare function verifiedLeadGrants(node: MbxNode, lead: EffectiveLead, now?: Date): LeadGrants | null;
export type LeadLiveness = "ok" | "lead-not-live" | "lead-tainted";
/**
 * Is the lead there to approve, and clean? Live = an unreleased lease whose heartbeat is inside its own idle TTL (database
 * evidence, no process inspection; a killed lead keeps its grants until the heartbeat ages out). Clean = every conversation the
 * store knows for the lead, the lease's and each `sessions` row's, passes sessionUntainted (corrupt or unreadable taint is not clean).
 */
export declare function leadLiveness(store: Store, lead: Pick<EffectiveLead, "agent">, now?: number): LeadLiveness;
export type GrantState = "none" | "expired" | "killed" | "active" | "suspended: lead not live" | "suspended: lead tainted";
/** What `lead show` prints for a lead record's grants. */
export declare function leadGrantsView(node: MbxNode, lead: EffectiveLead, now?: Date): {
    grants: LeadGrants | null;
    state: GrantState;
};
export interface LeadGrantUse {
    lead: string;
    record: string;
    grants: string;
    exp: string;
}
/**
 * Does a lead-carried grant cover `agent`'s outward-reversible request in `cwd`? Every condition is a database read:
 * the persona is an explicit member of a project whose folder (or CLEO key) contains `cwd`; that project has an active lead record
 * on this host; the lead is not the persona; the record carries valid, unexpired grants naming the persona and the class; no owner
 * kill switch has been signed since; and the lead is live and untainted. Anything else is not a grant.
 */
export declare function leadGrantFor(node: MbxNode, agent: string, o: {
    cwd?: string | null;
    class?: PermissionClass;
    now?: Date;
}): {
    ok: boolean;
    policy_id?: string;
    exp?: string | null;
    grant?: LeadGrantUse;
};
/** The permission lookup with lead grants behind the owner's own policies. Only class outward-reversible ever falls through. */
export declare const withLeadGrants: (node: MbxNode, own: Lookup) => Lookup;
/** One audit row per approved use, written where the hook commits the approval (permission.ts), never per lookup. */
export declare function auditLeadGrantUse(store: Store, d: {
    grant?: LeadGrantUse;
    agent?: string;
    cli: string;
    session_id?: string;
    tool?: string;
    class?: string;
    action?: string;
    cwd?: string | null;
    via?: string;
}): void;
/** A verified grant covering `recipient`. Classes are the signed blob's, in order. */
export interface SenderLeadGrant {
    classes: string[];
    project: string;
    record: string;
    grant: string;
    exp: string;
    lead: string;
}
/** The grant a lead's message carries for `recipient`. Nothing unless the sender is that live lead, and never when the lead writes to themselves. */
export declare function leadGrantForSender(node: MbxNode, recipient: string, fromAgent: string, fromHost: string, now?: Date): SenderLeadGrant | null;
/** The grant covering `recipient` for whoami and session-start, with no sender. */
export declare function leadGrantCovering(node: MbxNode, recipient: string, now?: Date): SenderLeadGrant | null;
/** One `lead.grant_used` row per session-start call. Returns the covering grant so the note can name it. */
export declare function sessionStartLeadAudit(node: MbxNode, agent: string, cli: string): SenderLeadGrant | null;
export {};
