import { leadState, type EffectiveMode, type LeadControl, type LeadSeatState, type LivenessProbe, type ModeDecision, type StaleEvidence } from "./lead-seat.ts";
import type { MbxNode } from "./node.ts";
/** The T589 escalation list's 30-minute rung (D039/D040): a lead still stale on lease-lost evidence this long after its last
 *  usable heartbeat is replaced by the ranked rule. The default of the one list (lead-seat.ts LEAD_ESCALATION_DEFAULT, T596);
 *  runLeadSuccession reads the project's signed list. */
export declare const LEAD_REPLACE_STALE_MS: number;
export interface SuccessionCandidate {
    agent: string;
    /** The harness of its current lease (claude, codex, ...). */
    harness: string | null;
    /** Its registered role, matched as role:<role> in the ranking order. */
    role: string | null;
    /** Start of its current native run (the harness session process), verified against the live process; null when unverified.
     *  An MCP reload or lease renewal does not change it. */
    runStartMs: number | null;
    /** T1189: why it is somebody's helper and not a possible lead (its role, lifetime or task); absent or null for any other member. */
    helper?: string | null;
}
/** T1189: a worker, a sub-agent, an ephemeral mailbox and one bound to a task do a job for a lead; nobody asked them to lead. */
export declare function helperReason(k: {
    lifetime: string | null;
    role: string | null;
    task: string | null;
}): string | null;
/** What the planner needs to know about the seat: the T592/T593 lead state, backend-neutral. */
export interface SeatView {
    state: LeadSeatState;
    epoch: number;
    evidence: StaleEvidence | null;
    /** Seconds since the head's last usable heartbeat; null when no heartbeat was ever recorded here. */
    heartbeatAgeS: number | null;
    /** The head's agent (also the revoked or expired one), or null. */
    headAgent: string | null;
}
export type SuccessionPlan = {
    action: "hold";
    reason: string;
    control: LeadControl | null;
    ranked: SuccessionCandidate[];
}
/** appoint: the signed mode authorizes it now. ask-owner: strict (or no verified mode): record that the owner must approve. */
 | {
    action: "appoint" | "ask-owner";
    reason: string;
    control: LeadControl;
    expectedEpoch: number;
    agent: string;
    ranked: SuccessionCandidate[];
    decision: ModeDecision;
};
/** D050 / REQ-010: the signed harness/role order, then the oldest verified native run (unverified ages after every verified one),
 *  then the lowest normalized name. Deterministic: the same inputs give the same order on every host and every pass. */
export declare function rankCandidates(cands: readonly SuccessionCandidate[], order: readonly string[]): SuccessionCandidate[];
/**
 * Decide one project's succession step. Pure: everything it reads is passed in.
 * - live: hold. A name or a heartbeat is not a reason to replace anyone.
 * - expired: a lapse, not a vacancy (T892). The live holder of the lapsed designation keeps it; with the holder gone the owner is
 *   asked under every mode, never a silent appointment of another agent.
 * - revoked, none: fill the vacancy now (lead.fill-vacancy). A revoked head's own agent is not re-appointed automatically:
 *   undoing the owner's revocation is the owner's call.
 * - stale on lease-lost evidence: replace once the last usable heartbeat is replaceAfterMs old (lead.replace-stale), at epoch + 1,
 *   never by reviving an older record. Stale on unknown or unverified evidence: hold for the owner.
 * A helper (T1189) is never chosen or offered, also when nobody else is live; only the holder of a lapsed designation keeps its office.
 * The mode decides approval: balanced/yolo appoint, strict (or an unsigned/invalid mode) asks the owner.
 */
export declare function planSuccession(o: {
    seat: SeatView;
    mode: EffectiveMode;
    candidates: readonly SuccessionCandidate[];
    replaceAfterMs?: number;
}): SuccessionPlan;
/** The seat view of one project, from the T592/T593 lead state. */
export declare function seatViewOf(s: ReturnType<typeof leadState>): SeatView;
/**
 * Eligible candidates for project `key` on this host: an explicit member (identity_projects binding, never a cwd or a name), holding
 * its own lease with verified fresh native liveness here (T593 active or idle). Naming yourself <project>-lead, a role label, or a
 * heartbeat without a verified session does not make an agent eligible, and eligibility alone grants nothing. A helper is listed with
 * its reason, and planSuccession passes it over.
 */
export declare function successionCandidates(node: MbxNode, key: string, now: number, probe: Required<LivenessProbe>): SuccessionCandidate[];
export interface SuccessionOutcome {
    key: string;
    project: string;
    epoch: number;
    outcome: "held" | "appointed" | "approval-needed" | "lost" | "refused" | "skipped";
    reason: string;
    agent?: string;
    control?: LeadControl | null;
    notify?: ModeDecision["notify"];
}
/** One batched process read for a whole pass: every unreleased lease holder and every session process. */
export declare function passProbe(node: MbxNode, inspect?: LivenessProbe["inspect"]): Required<LivenessProbe>;
/**
 * One succession pass over every project office homed on this host (D054: local succession at the home). Run by the daemon's
 * existing once-a-minute loop; also safe to call by hand. Writes only through appointLead (one epoch CAS per project) and the audit
 * log. A pass that loses the race to another pass (LEAD_EPOCH_STALE or LEAD_SEAT_HELD) reports `lost` and changes nothing.
 */
export declare function runLeadSuccession(node: MbxNode, o?: {
    now?: Date;
    replaceAfterMs?: number;
} & LivenessProbe): SuccessionOutcome[];
