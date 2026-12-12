export declare const CONTRACT_VERSION = 4;
export declare const PROJECT_PATHS_SINCE = 2;
export declare const PROJECT_LEADS_SINCE = 2;
/** T640: the per-agent repo association (key + worktree count) rides contract 3. */
export declare const REPO_SINCE = 3;
export declare const CAPS: {
    readonly agents: 500;
    readonly threads: 1000;
    readonly receipts: 2000;
    readonly policies: 200;
    readonly approvals: 200;
    readonly peers: 64;
    readonly paths: 64;
    readonly leads: 64;
};
export declare const PATH_FLAG_PREFIX = "sync.project_path:";
export declare const PROJECT_KEY_RE: RegExp;
declare const KINDS: readonly ["message", "request", "reply", "status", "decision", "alert", "task"];
declare const STATES: readonly ["queued", "handed-over", "delivered", "notified", "read", "acked", "forwarded", "returned"];
export interface DoctorFinding {
    code: string;
    severity: "info" | "warn" | "error";
}
export interface PathInput {
    project_key: string;
    absolute: string;
    home: string;
    username: string;
    windows: boolean;
}
/** Allowlisted lead row. The absolute project path and the owner signature stay on the host. */
export interface LeadInput {
    project_key: string;
    agent: string;
    host: string;
    exp: string;
    id: string;
}
export interface AgentInput {
    name: string;
    role: string | null;
    cli: string | null;
    state: "live" | "idle" | "offline" | "pending" | "conflict" | "free" | "retired" | "unknown";
    unread: number;
    missed: number;
    project_keys: string[];
    holder: {
        cli: string;
        since: string;
    } | null;
    last_seen_at: string | null;
    /** T640: the agent's primary repository association. Never a path, a raw URL, a branch or a credential. */
    repo: {
        key: string;
        worktrees: number;
    } | null;
    /** T788: attention items the console shows red (stranded_mail, phantom_mailbox); unknown values are dropped. */
    issues?: string[];
}
export interface ThreadInput {
    thread_id: string;
    subject_hash: string | null;
    project_keys: string[];
    participants: string[];
    kind_counts: Partial<Record<(typeof KINDS)[number], number>>;
    state_counts: Partial<Record<(typeof STATES)[number], number>>;
    trust: string[];
    max_relay_depth: number;
    started_at: string;
    updated_at: string;
}
export interface ReceiptInput {
    message_id: string;
    thread_id: string;
    kind: string;
    from: string;
    to: string;
    state: string;
    at: string;
    signed_by_host_fp: string | null;
}
export interface PolicyInput {
    policy_id: string;
    level: string;
    classes: string[];
    to: {
        agents: string[];
        hosts: string[];
    };
    from: {
        agents: string[];
        hosts: string[];
    };
    project_keys: string[];
    has_local_scope: boolean;
    issued_at: string;
    expires_at: string | null;
    owner_fp: string;
    source: "cli" | "touch_id" | "console";
    command_id: string | null;
    state: "active" | "expired" | "revoked" | "voided";
    provisional: boolean;
}
export interface HostInput {
    daemon_version: string;
    os: "macos" | "linux" | "windows" | "other";
    owner_fp: string | null;
    authority_owner: boolean;
    relay_enrolled: boolean;
    /** T788: when this host last completed a relay pull (ISO); null when it never has. */
    relay_last_pull_at?: string | null;
    peers: {
        host_name: string;
        host_key_fp: string;
        last_seen_at: string | null;
    }[];
    findings: DoctorFinding[];
}
export interface SyncSnapshot {
    now: string;
    seq: number;
    full: boolean;
    contract: number;
    contractAllowsProjectPaths: boolean;
    contractAllowsProjectLeads: boolean;
    contractAllowsRepo: boolean;
    host: HostInput;
    agents: AgentInput[];
    threads: ThreadInput[];
    receipts: ReceiptInput[];
    policies: PolicyInput[];
    approvals: {
        approval_id: string;
    }[];
    paths: PathInput[];
    leads: LeadInput[];
    /** Allowlisted mbx.status/v2 snapshot. Absent when the caller has not built one. */
    status?: unknown;
    /** Receipt dedup keys already accepted. Those receipts are not appended again. */
    sentReceipts: string[];
    /** T791, contract 4: the fleet digest from the last SyncAck applied (the heartbeat echo). Left out below contract 4. */
    fleetDigestSeen?: string | null;
}
export type SyncBatch = Record<string, unknown>;
export type Projection = {
    ok: true;
    batch: SyncBatch;
    body: string;
    redacted: string[];
    receiptKeys: string[];
    snapshotHash: string;
} | {
    ok: false;
    code: "sync.cap" | "sync.withheld";
};
export declare function receiptKey(r: {
    message_id: string;
    to: string;
    state: string;
    at: string;
}): string;
/** Home-relative path for an opted-in project. Home and the OS username are never fields. */
export declare function projectLocalPath(raw: string, home: string, username: string, windows: boolean): {
    local_path: string;
} | {
    omit: "sync.path_redacted";
};
export declare function projectSync(input: SyncSnapshot): Projection;
export {};
