import { type KeyPair } from "./crypto.ts";
import { type MailboxLifetime, type MbxNode } from "./node.ts";
import type { NexusDeps } from "./nexus-types.ts";
export declare const NEXUS_LINK_FILE = "nexus.json";
export declare const PRESENCE_PATH = "/v1/host/presence";
/** The per-agent CLEO project ids. One constant, so the field can be renamed when cleo-nexus fixes its name. */
export declare const PROJECT_IDS_FIELD = "project_ids";
/** cleo-nexus T172: this host's AgentMBX version, shown on the Devices page. */
export declare const HOST_STATUS_FIELD = "agentmbx";
/** Nexus limits (host-presence.ts MAX_HOST_AGENTS, presence.ts NOTE_MAX / HARNESS_RE). */
export declare const MAX_AGENTS_PER_POST = 50;
/** cleo-nexus T197: at most 32 project ids per agent (an absent field means none). */
export declare const MAX_PROJECT_IDS = 32;
export declare const NOTE_MAX = 140;
/** Timing: the doc's listener posts every 60 s with ttl 180, so one missed post does not flap an agent offline. */
export declare const HEARTBEAT_MS = 60000;
export declare const TTL_SECONDS = 180;
/** A change is posted once it has held this long (and the daemon checks every CHECK_MS). */
export declare const DEBOUNCE_MS = 2000;
export declare const CHECK_MS = 5000;
/** A rejected optional field (project_ids, agentmbx) is left out for this long, then tried again (the deployed schema may catch up). */
export declare const PROJECT_IDS_RETRY_MS: number;
/** A released mailbox is still posted (as away) for this long; older ones, and never-held ones, are left out and age off Nexus by ttl. */
export declare const RECENT_RELEASE_MS: number;
export declare const STATE_KEY = "nexus.presence.state";
export declare const LINK_COMMAND = "cleo login (it enrols this host's key, then runs: agentmbx nexus link --enrolment <id> --api-url <url>)";
export interface NexusLink {
    enrolment_id: string;
    api_url: string;
    linked_at: string;
}
export type PresenceStatus = "online" | "busy" | "idle" | "away";
/** T1162: lifetime, role and task are optional on the wire (cleo-nexus T468); an ephemeral mailbox that is away has ended. */
export interface PresenceAgent {
    name: string;
    harness?: string;
    status: PresenceStatus;
    note?: string;
    ttl_seconds: number;
    project_ids: string[];
    lifetime?: MailboxLifetime;
    role?: string;
    task?: string;
}
export interface PresenceState {
    last_attempt_at: string | null;
    last_ok_at: string | null;
    last_result: "ok" | "error" | null;
    last_error: string | null;
    failures: number;
    next_attempt_ms: number;
    accepted: number | null;
    project_ids_rejected_at: string | null;
    host_status_rejected_at: string | null;
}
/** The API origin, https only (plain http for a loopback test server). Throws with the reason. */
export declare function parseApiUrl(url: string): string;
export declare function readNexusLink(home: string): NexusLink | null;
export declare function writeNexusLink(home: string, enrolmentId: string, apiUrl: string, now?: Date): NexusLink;
/** Remove the link (and the post state). True when there was one. */
export declare function removeNexusLink(node: MbxNode): boolean;
/** The canonical message a host signs (docs/ops/host-enrolments.md "Host request signature"), UTF-8. */
export declare function hostRequestMessage(m: {
    method: string;
    target: string;
    timestamp: string;
    nonce: string;
}): string;
/** The four X-Nexus-Host-* headers for one request, signed with the host key. The nonce is single use. */
export declare function signHostRequest(key: KeyPair, r: {
    enrolmentId: string;
    method: string;
    target: string;
    nowMs: number;
    nonce?: string;
}): Record<string, string>;
/**
 * cleo-nexus T414: prove to Nexus that this host holds the key being enrolled. The text is built here, so a caller can get
 * no other signature, and it starts with a purpose of its own, so no other AgentMBX or Nexus message can be mistaken for it.
 */
export declare function enrolProof(node: MbxNode, o: {
    api: string;
    org: string;
    user: string;
    nonce: string;
}): {
    signature: string;
    ed25519_pub: string;
    x25519_pub: string;
};
/** agentmbx cli names to Nexus harness names; anything that is not a known harness is left out. */
export declare function harnessOf(cli: string | null | undefined): string | undefined;
/**
 * Local mailboxes worth listing: live lease = online, held but silent = idle, released within RECENT_RELEASE_MS = away.
 * A persistent mailbox is always listed (away when nobody holds it). Never-held and long-released mailboxes are left out and
 * counted in `hidden`. Presence stays partial, so a missing name never means gone: a released or dead worker's ephemeral
 * mailbox is posted as away for RECENT_RELEASE_MS like any other, also after its handover retired it, and that is how Nexus
 * learns that it ended.
 */
export declare function presenceView(node: MbxNode, nowMs?: number): {
    agents: PresenceAgent[];
    hidden: number;
};
/** The mailboxes one post lists (presenceView without the count). */
export declare const presenceAgents: (node: MbxNode, nowMs?: number) => PresenceAgent[];
export declare function readPresenceState(node: MbxNode): PresenceState;
/** nowMs is the scheduler clock (backoff, debounce, state); requests are always signed with the real clock. */
export interface PostDeps {
    fetch?: typeof fetch;
    nowMs?: number;
    timeoutMs?: number;
}
export interface PostOutcome {
    ok: boolean;
    posts: number;
    accepted: number;
    error?: string;
    projectIdsDropped: boolean;
    hostStatusDropped: boolean;
    /** T1162: a 400 answered a post that carried lifetime, role or task, and the old form was sent instead (remembered when it went through). */
    kindDropped: boolean;
}
/** A 400 that names the project ids field: the deployed schema refuses unknown keys. */
export declare const rejectsProjectIds: (status: number, text: string) => boolean;
/** Post the agents to Nexus in batches of 50 (an empty list is one heartbeat). Never throws. */
export declare function postPresence(node: MbxNode, link: NexusLink, agents: PresenceAgent[], deps?: PostDeps): Promise<PostOutcome>;
/** The scheduler's memory between ticks (in process: a restart posts at once). */
export interface PresenceTimer {
    digest: string | null;
    changedAt: number;
    lastPostMs: number;
    busy: boolean;
}
export declare const newPresenceTimer: () => PresenceTimer;
/**
 * One scheduler pass. Unlinked: returns "unlinked" before any network call. Otherwise posts when the mailbox set changed
 * and has held for DEBOUNCE_MS, or when the heartbeat is due, unless a failure backoff is still running.
 */
export declare function presenceTick(node: MbxNode, timer: PresenceTimer, deps?: PostDeps): Promise<"unlinked" | "skipped" | "posted" | "failed">;
/** The daemon's presence timer (unref'd). Nothing it does can throw into the daemon or delay mail. */
export declare function armNexusPresence(node: MbxNode, deps?: PostDeps & NexusDeps): void;
/** What `nexus status` and doctor show. Public keys only: what CLEO enrols. */
export declare function nexusStatus(node: MbxNode): {
    linked: boolean;
    enrolment_id: string | null;
    api_url: string | null;
    linked_at: string | null;
    host_name: string;
    nexus_host_name: string | null;
    ed25519_pub: string;
    x25519_pub: string;
    last_attempt_at: string | null;
    last_ok_at: string | null;
    last_result: "error" | "ok" | null;
    last_error: string | null;
    failures: number;
    accepted: number | null;
    project_ids_rejected_at: string | null;
    hidden: number;
};
/** doctor's nexus-presence line. */
export declare function nexusPresenceCheck(node: MbxNode): {
    id: "nexus-presence";
    level: "ok" | "info" | "warn";
    label: string;
    fix?: string;
};
