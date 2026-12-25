import type { MbxNode } from "./node.ts";
import { type LeadState, type LivenessProbe } from "./lead-seat.ts";
export declare const RUNGS: readonly ["notice", "reassign", "owner"];
export type Rung = (typeof RUNGS)[number];
export type EpisodeReason = "stale" | "vacant" | "backlog";
/** Notification budget per project and channel (members, lead, owner, urgent): one per 15 minutes, three per UTC day. */
export declare const NOTICE_GAP_MS: number;
export declare const NOTICES_PER_DAY = 3;
/** Owner digests (balanced successes, strict approval requests) go out at most this often; requests are not held back by it. */
export declare const DIGEST_GAP_MS: number;
export interface Episode {
    id: string;
    key: string;
    project: string;
    reason: EpisodeReason;
    /** Identity: a different head epoch or holder generation is a new episode, never the old timer. */
    epoch: number;
    holder: string | null;
    since: string;
    opened_at: string;
    /** due: claimed and not yet confirmed sent (retried on the next pass, deduplicated by its idempotency key). */
    rungs: Partial<Record<Rung, {
        at: string;
        outcome: string;
    }>>;
    /** The first T491 urgent copy of this episode already reached the owner; later ones coalesce here. */
    urgent_at?: string;
    urgent_coalesced?: number;
}
export interface OfficeBacklog {
    /** Unacked original requests in the office (read or not): direct, routed (sent to an alias or old name: still the only live
     *  copy) or of unknown source (never inferred). */
    pending: number;
    /** Original copies nobody has opened (queued, delivered, notified). */
    unread: number;
    needs_reply: number;
    alerts: number;
    oldest_unread_at: string | null;
    oldest_pending_at: string | null;
    /** T970: forwarded and owner-transferred copies (imported backlog), counted apart from the original requests.
     *  T972: `escalating` of them (read or not) are the only live copy: no other mailbox but the owner holds a live (direct, routed or
     *  unknown source, unacked, unarchived) copy of the message, as after a forward from a dead or retired mailbox. They open and age a
     *  backlog episode from when they reached the office (`oldest_unread_at`, the unread ones' forward time), never from their old
     *  receive time; a copy whose original is still live elsewhere never counts twice. */
    copies: {
        pending: number;
        unread: number;
        escalating: number;
        oldest_unread_at: string | null;
    };
}
/** T972: when the backlog clock started: the oldest unread original or escalating forwarded copy (null: nothing unread waits). */
export declare const backlogSince: (b: OfficeBacklog | null) => string | null;
/** T972: the original requests and escalating forwarded copies the office holds (read or not). */
export declare const backlogPending: (b: OfficeBacklog | null) => number;
/** Office backlog from delivery and message metadata only: states, kinds, receive times, sources and the needs_reply flag.
 *  T970: original requests and forwarded copies are counted apart; T972: a forwarded copy that is the only live copy escalates too. */
export declare function officeBacklog(node: MbxNode, slot: string): OfficeBacklog;
export declare const readEpisode: (node: MbxNode, key: string) => Episode | null;
/** Take one notice from the project's budget for `channel`. False: coalesced into what was already sent. */
export declare function takeBudget(node: MbxNode, key: string, channel: string, now: number): boolean;
/**
 * T491 coalescing: should this urgent office copy produce its own owner notice? Within an open episode only the first one does
 * (the rest are counted on the episode, which the 60-minute owner escalation reports); without an episode the project's urgent
 * budget decides. The caller still writes its exactly-once marker for every copy.
 */
export declare function coalesceUrgentNotice(node: MbxNode, key: string, now?: number): boolean;
/** T970: forwarded copies, named apart from the original requests ("" when there are none). */
export declare const copiesNote: (b: OfficeBacklog) => string;
export interface EscalationOutcome {
    key: string;
    project: string;
    episode: string | null;
    reason: EpisodeReason | null;
    fired: {
        rung: Rung;
        outcome: string;
    }[];
    closed?: string;
}
/** Send one notice exactly once per (episode, rung): the T735 idempotency key makes a retry after an uncertain send a no-op. */
export declare function sendOnce(node: MbxNode, key: string, d: {
    to: string[];
    kind: "status" | "alert";
    subject: string;
    body: string;
    reply_to?: string;
    thread?: string;
}): "sent" | "already sent";
/**
 * One escalation pass over every project office homed on this host. The daemon runs it every minute, before succession, so the
 * 1800 s rung forwards the stale lead's project work to the office the successor then reads. `notify` is the T491 desktop channel
 * (the daemon passes notifyDesktop; tests capture it). Safe to call by hand; every write is idempotent per episode and rung.
 */
export declare function runLeadEscalation(node: MbxNode, o?: {
    now?: Date;
    notify?: (subtitle: string, body: string) => void;
} & LivenessProbe): EscalationOutcome[];
/**
 * Deliver the owner digest (balanced) and approval requests (strict, or an unsigned mode) from the audit rows that already record
 * them (T594 succession, T595 cutovers, these rungs). yolo rows say notify=audit and are never sent. One coalesced message per
 * DIGEST_GAP_MS; a request does not wait for the gap. The cursor advances only after the send is confirmed, under an idempotency
 * key, so a crash or a failed send neither loses nor repeats a digest.
 */
export declare function deliverOwnerDigest(node: MbxNode, now?: number): string | null;
export type LeadSignalName = "ok" | "unverified" | "stale" | "no-lead" | "expired" | "revoked" | "backlog";
export interface ProjectLeadSignal {
    project: string;
    key: string;
    signal: LeadSignalName;
    level: "ok" | "info" | "warn";
    /** One line an owner understands at a glance: NO LEAD, LEAD UNVERIFIED, LEAD STALE, LEAD EXPIRED, LEAD REVOKED, BACKLOG or OK. */
    summary: string;
    backlog: OfficeBacklog | null;
    episode: {
        id: string;
        reason: EpisodeReason;
        since: string;
        rungs: Rung[];
    } | null;
}
/**
 * The owner-visible project-lead signal (lead state/show, mbx_whoami, doctor project-lead). warn: the lead is stale, expired or
 * revoked, the project has no lead while office mail waits, or a live lead let office mail sit past the notice rung. info: no lead
 * and nothing waiting. Read-only.
 */
export declare function projectLeadSignal(node: MbxNode, project: string, now?: Date, probe?: LivenessProbe, s?: LeadState): ProjectLeadSignal;
