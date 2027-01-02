import { type LeadRecord } from "./lead-record.ts";
import { type ProcessEvidence } from "./identity-leases.ts";
import { type MbxNode } from "./node.ts";
import type { Store } from "./store.ts";
export declare const LEAD_MODES: readonly ["strict", "balanced", "yolo"];
export type LeadMode = (typeof LEAD_MODES)[number];
/** The scope of the one global setting. Any other scope is a project key (resolveProject(folder).key). */
export declare const GLOBAL_SCOPE = "*";
/** Seconds after the last usable heartbeat (or the start of a vacancy or backlog) at which each rung fires. D039/D040. */
export interface EscalationLadder {
    /** Metadata notice to the project members (or a live lead about its backlog). */
    notice_s: number;
    /** Guarded forwarding of the stale lead's project work to the office, and ranked stale-office replacement (T594). */
    reassign_s: number;
    /** Blocked-recovery escalation to the owner, in every mode. */
    owner_s: number;
}
/** The accepted defaults: 600 s, 1800 s, 3600 s. The ONE place these rungs live; an owner-signed mode record may override them. */
export declare const LEAD_ESCALATION_DEFAULT: Readonly<EscalationLadder>;
export type LeadModeRecord = {
    v: 1;
    type: "lead-mode";
    id: string;
    mode: LeadMode | "inherit";
    scope: string;
    gen: number;
    iat: string;
    owner_fp: string;
    order?: string[] | undefined;
    ladder?: EscalationLadder | undefined;
};
export declare function makeLeadMode(o: {
    mode: LeadMode | "inherit";
    scope: string;
    gen: number;
    ownerPub: string;
    order?: string[];
    ladder?: EscalationLadder;
    now?: Date;
}): LeadModeRecord;
export declare const leadModeSummary: (r: LeadModeRecord) => string;
/** The current generation of one mode scope (0 when none was ever signed). */
export declare function modeGeneration(store: Store, scope: string): number;
/** Store an owner-signed mode record. Compare-and-swap on its scope's generation: replays and concurrent losers are refused. */
export declare function storeLeadMode(node: MbxNode, rec: unknown, sig: string): LeadModeRecord;
export interface EffectiveMode {
    mode: LeadMode;
    /** project: a signed override; global: the inherited owner setting; default: nothing signed (balanced, but no authority). */
    source: "project" | "global" | "default";
    /** True only when a currently verified owner-signed record set this mode. Without it nothing is automatic. */
    authorized: boolean;
    id: string | null;
    gen: number;
    scope: string;
    fault: string | null;
    /** T594: the signed ranking order of the record that set this mode (empty: no preference). */
    order: string[];
}
/** The mode a project runs under now: its newest override, else the newest global record, else unsigned balanced.
 *  Only the newest generation of a scope counts: an invalid newest record is a fault, never a fallback to an older one. */
export declare function effectiveMode(node: MbxNode, key: string): EffectiveMode;
/**
 * The escalation list `key` runs under: the newest verified record of the project scope that carries one, else of the global
 * scope, else the defaults. Inherited exactly like the mode (same owner signature, same generations); an unverifiable newest
 * record contributes nothing (never a fallback to an older generation).
 */
export declare function escalationLadder(node: MbxNode, key: string): EscalationLadder & {
    source: "project" | "global" | "default";
};
/** D040: ONE project-local catalog for every mode. Modes change approval and notification, never this list. */
export declare const LEAD_CONTROL_CATALOG: readonly ["lead.fill-vacancy", "lead.replace-stale", "inbox.acceptance", "inbox.response-availability", "inbox.auto-response", "inbox.forward-target", "inbox.pileup-alerts", "inbox.disposition", "project.membership", "project.routing"];
export type LeadControl = (typeof LEAD_CONTROL_CATALOG)[number];
/** Outside the catalog in EVERY mode: these stay behind their own owner signature. */
export declare const LEAD_PROTECTED: readonly ["owner-keys", "credentials", "policy-grants", "other-projects", "deletion"];
export interface ModeDecision {
    /** owner: needs an owner-signed approval for this exact action; mode: the signed mode authorizes it. */
    approval: "owner" | "mode";
    /** owner-request: ask the owner first; digest: tell the owner in a digest; audit: audit log only. */
    notify: "owner-request" | "digest" | "audit";
    reason: string;
}
/** Who approves `control` under `mode`. Protected or unknown controls, and any unsigned or invalid mode, always need the owner. */
export declare function modeDecision(mode: EffectiveMode, control: string): ModeDecision;
export type SeatKind = "owner" | "appointment" | "revoke";
/** One head event. owner: ref is a v1 owner-signed project_leads record. appointment: record is a host-attested v2 appointment.
 *  revoke: record is an owner-signed revocation of the previous epoch's head. */
export interface SeatEntry {
    key: string;
    epoch: number;
    kind: SeatKind;
    ref: string;
    record: string | null;
    sig: string | null;
    at: string;
}
export interface SeatWrite {
    kind: SeatKind;
    ref: string;
    record?: string;
    sig?: string;
}
/** The project-lead seat. Local today; a Nexus lease (T14935) implements the same three calls for linked projects. */
export interface LeadSeat {
    /** The current head event of `projectKey`, or null when the seat was never written (epoch 0). */
    read(projectKey: string): SeatEntry | null;
    /** The head event at one epoch. */
    at(projectKey: string, epoch: number): SeatEntry | null;
    /** Append `next` at expectedEpoch+1 if the seat is still at expectedEpoch; otherwise throw LEAD_EPOCH_STALE and change nothing. */
    compareAndSwap(projectKey: string, expectedEpoch: number, next: SeatWrite, now?: Date): SeatEntry;
}
export declare function localLeadSeat(store: Store): LeadSeat;
/** The seat of `project`: by its key, else (a folder that gained a CLEO id since) by the folder it was written under. */
export declare function seatOf(store: Store, project: string, key: string): {
    seat: LeadSeat;
    key: string;
    head: SeatEntry | null;
};
/** v2: a lead appointed automatically under a signed mode, attested by the home host's key (never an owner signature). */
export type LeadAppointment = {
    v: 2;
    type: "lead-appointment";
    id: string;
    project: string;
    key: string;
    agent: string;
    host: string;
    epoch: number;
    prev: number;
    mode: {
        id: string;
        gen: number;
        mode: "balanced" | "yolo";
        scope: string;
    };
    control: "lead.fill-vacancy" | "lead.replace-stale";
    iat: string;
    exp: string;
    attester_fp: string;
};
export type HeadValidity = "active" | "expired" | "revoked";
export interface SeatHead {
    record: LeadRecord | LeadAppointment | null;
    validity: HeadValidity | "unverified";
    epoch: number;
    kind: SeatKind | "legacy";
}
/** The head of a written seat, verified now. Never looks past the current head event: an unverifiable head is unverified, not vacant. */
export declare function seatHead(node: MbxNode, project: string, e: SeatEntry, now: Date): SeatHead;
/** The current head of `project` from its seat, or the legacy v1 head (epoch 0) when the seat was never written. */
export declare function currentHead(node: MbxNode, project: string, key: string, now: Date): SeatHead | null;
/** Live = an unreleased identity lease whose heartbeat is inside its idle TTL (database evidence only). Lead grants use it;
 *  the lead seat itself uses leadLiveness, which adds the T583 native-session proof (T593). */
export declare function leaseLive(store: Store, agent: string, now?: number): boolean;
/** The renewal cadence: the shared MCP lease heartbeat (no lead-specific timer exists). */
export declare const LEAD_HEARTBEAT_MS = 60000;
/** D039: a lead whose heartbeat is this old (600 s, ten missed beats) is stale. The same threshold as T583's idle conversation. */
export declare const LEAD_STALE_MS: number;
/** active/idle: a verified holder with a fresh heartbeat (idle = alive, no mbx activity for 600 s). stale: heartbeat at or past
 *  600 s. released: no current lease. dead/pid-reused: the holder process is gone or its pid is another process. unknown: no
 *  usable evidence (a paired host, a harness without a native session id, unreadable process, a shared MCP renewing for a quiet
 *  conversation, a clock step). An assessment only: it grants no authority and never takes, renews or releases a lease. */
export type LeadLivenessState = "active" | "idle" | "stale" | "unknown" | "released" | "dead" | "pid-reused";
export interface LeadLiveness {
    state: LeadLivenessState;
    reason: string;
    /** native: this host's own lease, process and session evidence. peer: the head is on another host; nothing native crosses. */
    scope: "native" | "peer";
    /** The project's authoritative home (its mailbox home, else this host) and whether this host is it. */
    home: string;
    authoritative: boolean;
    /** The exact native session and holder generation the evidence is about (sha256 of the lease token; the token never leaves). */
    session: {
        cli: string;
        session_id: string;
    } | null;
    generation: string | null;
    heartbeat_at: string | null;
    heartbeat_age_s: number | null;
    /** Released, dead and pid-reused: the same native session still runs (T699), so release or a gone MCP server alone is not
     *  proof the lead is gone. */
    session_running?: boolean;
    /** T976: a transient unknown verdict with a fresh heartbeat (under 600 s): unverified, not stale. reconnecting: a live or
     *  unreadable holder whose lease still carries the provisional mcp-<pid> session id within LEAD_RECONNECT_MS of its claim (an
     *  MCP (re)connect before its harness session binds), or a fresh native binding retained on disconnect. process-unverified: the holder process could not be read right now.
     *  last_confirmed is that fresh heartbeat. A quiet shared conversation (connector health only) is never labeled: it stays stale. */
    unverified?: {
        reason: "reconnecting" | "process-unverified";
        last_confirmed: string;
    };
    cadence_s: number;
    stale_after_s: number;
}
/** T976: how long after its claim a provisional mcp-<pid> lease counts as reconnecting (one heartbeat); after it, no native id. */
export declare const LEAD_RECONNECT_MS = 60000;
export interface LivenessProbe {
    inspect?: (pid: number) => ProcessEvidence;
}
/** One holder's liveness, read from the T583 source: the identity lease the shared MCP heartbeat renews, the holder process, and
 *  the T583/T699 availability rule. Read-only. */
export declare function leadLiveness(node: MbxNode, o: {
    agent: string;
    host: string;
    key: string;
    now: number;
} & LivenessProbe): LeadLiveness;
/** Positive evidence the lead is gone: its process exited or it released, and no session of it still runs. A stale heartbeat alone
 *  is not (T1031): the holder may be alive and serving calls. Everything else that is not active/idle stays unknown (T593 AC2/AC3). */
export declare const livenessEvidence: (l: LeadLiveness) => StaleEvidence | null;
/** T1024/T1031: the holder is proven gone, as a successor claim, succession and the reassign rung all require: its MCP process is gone (dead or reused pid) with a heartbeat
 *  LEAD_STALE_MS old or more, or it released; and in every case no live session row of its harness remains (T699). */
export declare const provenDead: (l: LeadLiveness | null) => boolean;
/** ADR-100 2.5 lease states. */
export type LeadSeatState = "live" | "stale" | "expired" | "revoked" | "none";
/** What a stale verdict rests on. lease-lost: positive evidence the lead is gone (released, dead process or reused pid, with its
 *  session ended); replaceable under the mode. unknown: no proof either way (a heartbeat 600 s old whose holder is not proven gone, a
 *  paired host, an unverifiable process or harness, a quiet shared conversation). unverified: the head failed verification. Only lease-lost permits
 *  automatic replacement; the other two stay with the owner. */
export type StaleEvidence = "lease-lost" | "unknown" | "unverified";
export interface LeadState {
    project: string;
    key: string;
    epoch: number;
    state: LeadSeatState;
    reason: string | null;
    /** Set only when state is stale. */
    evidence: StaleEvidence | null;
    head: {
        kind: SeatKind | "legacy";
        id: string;
        agent: string;
        host: string;
        exp: string;
        authority: "owner" | "mode";
    } | null;
    /** T593: the head holder's liveness behind live/stale (null when there is no valid head to observe). */
    liveness: LeadLiveness | null;
    mode: EffectiveMode;
}
/** The queryable lead state of one project. Metadata only: no keys, lease tokens, signatures or mail. */
export declare function leadState(node: MbxNode, project: string, now?: Date, probe?: LivenessProbe): LeadState;
/** T596 AC1: every queued-notice ends with this. Queued mail is stored, not read; the notice is not a reply or a completion. */
export declare const QUEUED_NOT_READ = "queued is not read: nobody has opened it yet, and this notice is not a reply or a completion";
/** T596 AC1: what a sender is told about a project office (or `lead`) whose lead is not live, with the time it went away.
 *  Null when the lead is live. Metadata only. */
export declare function leadAvailabilityNote(node: MbxNode, project: string, now?: Date, probe?: LivenessProbe): string | null;
/** T976: the label every surface shows. A stale verdict on unknown evidence with a fresh heartbeat is "unverified", never stale;
 *  the seat state itself is unchanged (succession still refuses unknown evidence). */
export declare const leadSeatLabel: (s: LeadState) => LeadSeatState | "unverified";
/** T976: the lead holder's process evidence, read now, for a leadState that runs later under a store write (mbx_whoami runs
 *  inside the caller's lease write, where T968 answers an unread pid unknown). Call it outside any transaction. */
export declare function leadProbe(node: MbxNode, project: string | undefined, now?: Date): LivenessProbe;
/** The short form mbx_whoami shows: state, epoch and the effective mode, no records. */
export declare function leadStateBrief(node: MbxNode, project: string | undefined, probe?: LivenessProbe): {
    state: LeadSeatState | "unverified";
    evidence: StaleEvidence | null;
    liveness: LeadLivenessState | null;
    heartbeat_age_s: number | null;
    epoch: number;
    mode: LeadMode;
    mode_source: EffectiveMode["source"];
    mode_signed: boolean;
    unverified?: LeadLiveness["unverified"];
} | null;
/**
 * Appoint `agent` as lead of `project` automatically, under the owner-signed mode: the primitive S4 succession calls.
 * One home transaction: the project's home must be this host, the candidate must have verified live native liveness here (T593),
 * the seat must be at `expectedEpoch` and vacant (none/expired/revoked: lead.fill-vacancy) or stale on lease-lost evidence
 * (lead.replace-stale; a head whose liveness is unknown or that failed verification is refused and left to the owner), and the effective mode must
 * authorize that control (balanced or yolo, verified now). The appointment is attested with this host's key and names the mode
 * record that allowed it; it never carries or imitates an owner signature. Strict, unsigned or invalid modes refuse.
 * claiming (T1024, mbx_identity claim with expected_epoch): the caller binds `agent`'s lease in its own enclosing transaction, so
 * that bind is the candidate check (a failed bind rolls this appointment back, and a new name is registered there).
 * Every caller replaces a stale holder only when provenDead (T1031); a claiming lead also reclaims its own seat at once after a proven crash (T1101).
 */
export declare function appointLead(node: MbxNode, o: {
    project: string;
    agent: string;
    expectedEpoch: number;
    ttlMs?: number;
    now?: Date;
    claiming?: boolean;
    /** T1190: the lead before this one is back (lead-succession.ts). Only an appointment made under the mode gives way, and only while this still holds under the write lock. */
    returning?: () => boolean;
} & LivenessProbe): {
    appointment: LeadAppointment;
    entry: SeatEntry;
    decision: ModeDecision;
};
