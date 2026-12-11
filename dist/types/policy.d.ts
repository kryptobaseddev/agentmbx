import type { DatabaseSync } from "node:sqlite";
import { type Envelope } from "./envelope.ts";
export declare const CLASSES: readonly ["read", "edit", "outward-reversible", "outward", "permissions"];
export type PolicyClass = (typeof CLASSES)[number];
export declare const LEVELS: readonly ["ask", "collaborate", "autonomous", "yolo"];
export type Level = (typeof LEVELS)[number];
export declare const LEVEL_CLASSES: Record<Level, PolicyClass[]>;
export declare const TTL: {
    default: {
        ask: number;
        collaborate: number;
        autonomous: number;
        yolo: number;
    };
    max: {
        ask: number;
        collaborate: number;
        autonomous: number;
        yolo: number;
    };
};
export declare const MAX_HOP = 6;
/** Acting grants have no relay limit. Possible automated loops are reported separately (T537). */
export declare const LEVEL_MAX_HOP: Record<Level, number>;
export declare const maxHopFor: (l: Level) => number;
export declare const depthExceededNote: (hop: number, level: Level) => string;
export interface PolicyRecord {
    v: 1;
    type: "policy";
    id: string;
    level: Level;
    classes: PolicyClass[];
    to: {
        agents: string[];
        hosts: string[];
    };
    from: {
        hosts: string[];
        agents: string[];
    };
    projects?: string[];
    iat: string;
    exp: string | null;
    owner_fp: string;
    /** TBD-WAKE: a capability record grants exactly this one capability. Its level is always ask with no classes, so a
     *  build that predates the field reads it as an empty ask policy (a no-op). */
    cap?: "wake" | "inbox-read";
    /** inbox-read only: metadata (ids, senders, kinds, sizes) or full (subjects and bodies too). Never marks mail read. */
    read_mode?: InboxReadMode;
    /** wake only: also admit senders without a verified identity lease (the owner opted in; named senders only). */
    unverified?: true;
    /** wake only: at most `per_sender` messages from one sender may wake the recipient in any `window_s` seconds. */
    rate?: WakeRate;
    /** wake only: "deny" stops the named senders (or all, with "*") from waking the recipients, same-owner default included. */
    effect?: "deny";
}
export interface WakeRate {
    per_sender: number;
    window_s: number;
}
export declare const DEFAULT_WAKE_RATE: WakeRate;
/** TBD-WAKE: agents under the same owner wake each other by default, at most this often per sender per recipient.
 *  MBX_SAME_OWNER_WAKE_RATE="<n>/<seconds>" overrides it on a host (1-120 per 60-86400 s). */
export declare const DEFAULT_SAME_OWNER_WAKE_RATE: WakeRate;
export declare function sameOwnerWakeRate(env?: NodeJS.ProcessEnv): WakeRate;
export declare const INBOX_READ_MODES: readonly ["metadata", "full"];
export type InboxReadMode = (typeof INBOX_READ_MODES)[number];
export interface Revocation {
    v: 1;
    type: "revocation";
    id: string;
    target: string;
    all?: true;
    iat: string;
    owner_fp: string;
}
/** The owner certifies a machine as theirs (signed on the owner's machine, Touch ID): that machine then takes the owner's policies. */
export interface DeviceRecord {
    v: 1;
    type: "device";
    id: string;
    host: string;
    host_pub: string;
    iat: string;
    owner_fp: string;
}
export type Signed<T> = {
    rec: T;
    sig: string;
};
export type AnyRecord = PolicyRecord | Revocation | DeviceRecord;
export declare function parseTtl(s: string): number;
/** Policy-only syntax: durations used by other commands still require a finite value. */
export declare const parsePolicyTtl: (s: string) => number | null;
export declare const policyUnexpired: (exp: string | null, now?: number) => boolean;
type PolicyOptions = {
    level: Level;
    classes?: PolicyClass[];
    agents: string[];
    hosts: string[];
    from?: string[];
    fromAgents?: string[];
    projects?: string[];
    ttlMs?: number | null;
    ownerPub: string;
    now?: Date;
    cap?: "wake" | "inbox-read";
    readMode?: InboxReadMode;
    unverified?: boolean;
    rate?: WakeRate;
    deny?: boolean;
};
export declare function makePolicy(o: PolicyOptions & {
    ttlMs: null;
}): PolicyRecord & {
    exp: null;
};
export declare function makePolicy(o: PolicyOptions & {
    ttlMs?: number;
}): PolicyRecord & {
    exp: string;
};
export declare function makePolicy(o: PolicyOptions): PolicyRecord;
/**
 * TBD-WAKE: the owner lets `fromAgents` on `fromHosts` wake `agents` on `hosts` and nothing more: the message still
 * reads at level ask with no classes (no delegated authority), and the wake text still carries no body. Works for every
 * provider wake path (Claude channel, Codex queue, OpenCode service, Kimi, watchers), because it only answers the
 * dispatcher's authority question. `unverified` also admits senders with no identity lease (named senders only).
 */
export declare function makeWakePolicy(o: {
    agents: string[];
    hosts: string[];
    fromAgents: string[];
    fromHosts?: string[];
    unverified?: boolean;
    rate?: WakeRate;
    projects?: string[];
    ttlMs?: number | null;
    ownerPub: string;
    now?: Date;
    deny?: boolean;
}): PolicyRecord;
/**
 * TBD-READ: the owner lets `agents` read their own inbox on `hosts` without an identity lease (CLI `--owner-grant`,
 * MCP mbx_owner_inbox). Read-only: it never marks mail read, acks, replies or sends, and grants no action class.
 * `projects` limits it to callers whose working directory is inside one of them.
 */
export declare function makeInboxReadGrant(o: {
    agents: string[];
    hosts: string[];
    projects?: string[];
    mode?: InboxReadMode;
    ttlMs?: number | null;
    ownerPub: string;
    now?: Date;
}): PolicyRecord;
export declare function makeRevocation(target: string, ownerPub: string, now?: Date): Revocation;
export declare function makeDevice(host: string, hostPub: string, ownerPub: string, now?: Date): DeviceRecord;
/** One human line: what the owner is approving. Shown before signing and in `policy list`. */
export declare function policySummary(r: AnyRecord): string;
export declare const verifySigned: (s: Signed<AnyRecord>, ownerPub: string) => boolean;
/** Owner keys this host takes policies from: its own owner key, or the one it adopted when pairing. */
export declare function ownerKeys(db: DatabaseSync): string[];
/**
 * T790: the owner certified `host` (with exactly this host key) as one of their machines: a `device` record signed by one
 * of `owners`, with the matching host key, not revoked (a revocation naming the record, or a revoke-all at or after it).
 * This is how a paired host with no pairing-time owner key (grok-box, hel1) still proves it shares this host's owner.
 */
export declare function certifiedDevice(db: DatabaseSync, host: string, hostPub: string, owners: string[]): {
    id: string;
    owner_fp: string;
} | null;
/**
 * Verify and store a signed policy or revocation. Returns an error string, or null when stored (or already known).
 * `issuer`: the owner's own machine keeps policies it issued for other hosts too, so offline hosts can pull them later
 * (a stored policy only applies where its `to.hosts` names the host).
 */
export declare function acceptSigned(db: DatabaseSync, s: Signed<AnyRecord>, host: string, o?: {
    issuer?: boolean;
    hostPub?: string;
}): string | null;
/** The issuing machine's local step: keep every record the owner signs, also those for other hosts (served to their pulls). */
export declare const issueSigned: (db: DatabaseSync, s: Signed<AnyRecord>, host: string) => string | null;
/** Validate retained evidence without changing it. Expired records remain available for explicit renewal. */
export declare function storedPolicies(db: DatabaseSync): {
    valid: (Signed<PolicyRecord> & {
        revoked: boolean;
        currentOwner: boolean;
    })[];
    invalid: {
        id: string;
        reason: string;
    }[];
};
/** Unrevoked, unexpired policies from a current owner key that cover `agent` on `host`. Capability records (`cap`) are
 *  never action policies: they are left out here, so they cannot change a level or a class. */
export declare function activePolicies(db: DatabaseSync, agent: string, host: string, now?: Date): (PolicyRecord & {
    sig: string;
})[];
/** Why a wake policy did or did not admit a sender (TBD-WAKE). `rate` is applied by the caller, which can count mail. */
/** TBD-WAKE: the id of an owner-signed wake deny that names this sender for `agent` (or "*"), or null. Same evidence rules as
 *  every policy (current owner key, signature, expiry, revocation, kill switch). A deny with from "*" is the opt-out. */
export declare function inboxReadGrant(db: DatabaseSync, agent: string, host: string, cwd: string | null, now?: Date): {
    id: string;
    mode: InboxReadMode;
    exp: string | null;
} | null;
export declare function wakeDenyFor(db: DatabaseSync, o: {
    agent: string;
    host: string;
    fromAgent: string;
    fromHost: string;
    now?: Date;
}): string | null;
export type WakePolicyMatch = {
    ok: true;
    id: string;
    rate: WakeRate;
    unverifiedSender: boolean;
} | {
    ok: false;
    reason: string;
};
/**
 * TBD-WAKE: the owner-signed wake-only policy that admits this sender to wake `agent`, before the rate limit. Same evidence
 * rules as every policy (current owner key, signature, expiry, revocation, kill switch). A malformed envelope or a relay
 * depth over MAX_HOP never wakes. An unverified sender needs a policy that opted in (`unverified`) and names it.
 */
export declare function wakePolicyFor(db: DatabaseSync, o: {
    agent: string;
    host: string;
    fromAgent: string;
    fromHost: string;
    envelope?: Envelope;
    senderVerified?: boolean;
    now?: Date;
}): WakePolicyMatch;
/**
 * True when a signed kill switch (`policy revoke --all`, target "*") from `ownerFp` was issued at or after `iat` (T499). A lead-carried
 * grant is not a policy record, so it asks this instead of the policies table; the rule is storedPolicies': the revocation must verify
 * against an owner key this host knows, and it takes authority only from its own signer.
 */
export declare function killSwitchSince(db: DatabaseSync, iat: string, ownerFp: string): boolean;
/** One policy's grant: its classes only apply within its own projects (no mixing scopes across policies). */
export interface Grant {
    id: string;
    level: Level;
    classes: PolicyClass[];
    projects: string[];
    exp: string | null;
}
/** A lead grant passed into effectivePolicy. Classes stay in the signed order. policy.ts does not import lead-grants.ts. */
export interface LeadSegment {
    classes: PolicyClass[];
    project: string;
    record: string;
    grant: string;
    exp: string;
    lead: string;
}
export interface Effective {
    level: Level;
    classes: PolicyClass[];
    ids: string[];
    exp: string | null;
    projects: string[];
    grants: Grant[];
    notes: string[];
    hop?: number;
    depthSuppressed?: boolean;
    lead?: LeadSegment;
}
/** What the receiving agent may do for this message's sender. Downgrades apply even under yolo. The lead grant is passed in; this function does not look it up. */
export declare function effectivePolicy(db: DatabaseSync, o: {
    agent: string;
    host: string;
    fromAgent: string;
    fromHost: string;
    envelope?: Envelope;
    senderVerified?: boolean; /** H2: a verified relay-issued identity lease stands in for a local lease. */
    relayLeased?: boolean;
    now?: Date;
    lead?: {
        classes: readonly string[];
        project: string;
        record: string;
        grant: string;
        exp: string;
        lead: string;
    } | null;
}): Effective;
/** Is `dir` one of `roots` or inside one? Canonical paths on both sides, so symlinks can't escape; unresolvable = no. */
export declare const within: (dir: string, roots: string[]) => boolean;
/**
 * Receiver-side check with no message in hand (the YOLO permission hook: a prompt isn't tied to one sender). Only a policy
 * that covers every local sender can grant it, and a policy with projects only inside them (the session's cwd).
 */
export declare function hasClass(db: DatabaseSync, agent: string, host: string, cls: PolicyClass, ctx?: {
    cwd?: string | null;
}, now?: Date): {
    ok: boolean;
    policy_id?: string;
    exp?: string | null;
};
/** The header line every delivered message carries. A lead segment is not an owner-signed grant, and it is not dropped when relay depth is high. */
export declare function policyLine(p: Effective): string;
/** For session-start / prompt hooks and whoami: what the owner has delegated to this agent, plus the separate lead grant when one covers them. */
export declare function delegationNote(db: DatabaseSync, agent: string, host: string, lead?: {
    lead: string;
    record: string;
    grant: string;
    classes: readonly string[];
    exp: string;
} | null): string | null;
/** Active policies on this host that expire within `withinMs` and haven't been reminded about yet (marks them). */
export declare function dueReminders(db: DatabaseSync, withinMs?: number, now?: Date): (PolicyRecord & {
    exp: string;
})[];
/** Wake and prompt notices retain every grant's scope rather than summarizing a union of privileges. */
export declare function policyBrief(db: DatabaseSync, agent: string, host: string): string;
export {};
