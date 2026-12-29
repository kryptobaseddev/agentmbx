export declare const STATUS_V2_SCHEMA: "mbx.status/v2";
export type StatusV2ResolvedBy = "session_id" | "pid" | "none";
export interface StatusV2Identity {
    name: string | null;
    role: string | null;
    state: "bound" | "unbound" | "ambiguous";
    candidates?: string[];
    /** T723 (additive): this session's binding names a mailbox another holder's live lease now has. */
    lost_to?: {
        name: string;
        cli: string;
        session: string;
    };
}
/** The identity lease this (cli, session) holds, when it holds one. `verified` means process evidence
 * proves the recorded holder pid alive at its recorded birth time (identityLeaseStatus "live"). */
export interface StatusV2Lease {
    holder_cli: string;
    holder_session: string;
    verified: boolean;
}
export interface StatusV2Cloud {
    relay: {
        url: string | null;
        state: string;
        last_ack: string | null;
    };
    key_ad_expiry: string | null;
    account: string | null;
}
export interface StatusV2Device {
    host: string;
    address: string;
    reachability: string;
    last_presence: string | null;
}
export interface StatusV2Project {
    directory: string;
    lead: string | null;
    members: string[];
}
export interface StatusV2 {
    schema: typeof STATUS_V2_SCHEMA;
    mbx_version: string;
    identity: StatusV2Identity;
    registration: {
        registered: boolean;
        lease: StatusV2Lease | null;
    };
    inbox: {
        unread: number;
        new?: number;
        read?: number;
        needs_reply: number;
        from_owner: number;
        outbox_unsent: number;
    };
    harness: {
        cli: string;
        session_id: string | null;
        wake_path: string;
        policy: string[];
    };
    cloud: StatusV2Cloud;
    devices: StatusV2Device[];
    project: StatusV2Project | null;
    resolved_by: StatusV2ResolvedBy;
    mailbox?: string | null;
    harness_session_id?: string | null;
    cleo_session_id?: string | null;
    unread?: number;
    threads_by_task?: {
        task: string;
        unread: number;
        threads: number;
        last_activity: string;
    }[];
}
export declare const AGENTS_V1_SCHEMA: "mbx.agents/v1";
/** live: a verified session holds it. idle: held by a shared-process conversation quiet for 10 min (claimable).
 *  unknown: a holder exists but its process could not be verified right now. offline: nothing holds it.
 *  remote: listed by a paired host; this host cannot verify it. */
export declare const AGENT_STATES: readonly ["live", "idle", "unknown", "offline", "remote"];
export type AgentState = typeof AGENT_STATES[number];
export interface AgentsV1Row {
    name: string;
    host: string;
    address: string;
    state: AgentState;
    reason: string;
    role: string | null;
    description: string | null;
    /** Chosen with a role. False for a name an older version generated; null for a row from a paired host. */
    registered: boolean | null;
    /** Retired by identity prune; null for a row from a paired host. */
    retired: boolean | null;
    /** The harness of the verified holder; null unless the persona is live or idle. */
    harness: string | null;
    /** The last CLI the directory recorded for this name (compatibility with the pre-roster `cli` column). */
    cli: string | null;
    /** Project folders this persona is bound to on this host. */
    projects: string[];
    /** Project folders this persona is the owner-designated lead of. A role label of `lead` is not this (T393). */
    lead_of: string[];
    /** This is the calling session's own persona. */
    self: boolean;
    /** Listed because its live or idle session works in the calling session's folder while it is NOT a member of that
     *  project. Visibility only: nothing is written to identity_projects (T538). False for members, for the caller, and when
     *  the session has no project. */
    seen_here: boolean;
    last_seen: string | null;
    /** CLEO task id of this host's live session (T497). Null when this host has not recorded one. */
    task?: string | null;
    /** Swim lane, today `cleo current`'s phase (T497). Null when this host has not recorded one. */
    lane?: string | null;
    /**
     * Normalized git origins from a signed directory (T546). Absent when this host has not verified the row.
     * Folder paths stay in `projects`.
     */
    project_keys?: string[];
}
export interface AgentsV1 {
    schema: typeof AGENTS_V1_SCHEMA;
    host: string;
    observed_at: string;
    scope: {
        /** The calling session's project folder, null for the home folder or `/`. */
        project: string | null;
        /** `project: "*"` was asked: personas of every project. */
        all_projects: boolean;
        /** `all: true` was asked: retired and generated names are listed too. */
        include_hidden: boolean;
        /** Rows in scope that the default view left out (an ended ephemeral mailbox, retired or generated, and not live or idle). */
        hidden: number;
    };
    /** This session's project lead only, as before; other projects' leads are rows with `lead_of`. */
    lead: {
        address: string;
        exp: string;
    } | null;
    agents: AgentsV1Row[];
}
/** Check a value against mbx.agents/v1. Returns the problems found, empty when it conforms. Extra keys are allowed
 *  (additive versioning); a missing or retyped key is not. No dependencies, so any importer can run it. */
export declare function validateAgentsV1(x: unknown): string[];
