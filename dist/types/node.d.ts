import { type ReplayOptions, type ReplayPage } from "./replay.ts";
import { type KeyPair } from "./crypto.ts";
import { type SignedRotation } from "./key-rotation.ts";
import { type ProvenanceSources, type Draft, type AuthorityCheck, type Envelope, type Grant } from "./envelope.ts";
import { type RelayLeaseCheck } from "./relay-lease.ts";
import { type ProjectMailbox } from "./project-mailbox.ts";
import { Store, type DeliveryState, type MessageRow } from "./store.ts";
export declare const DEFAULT_PORT = 7373;
export declare const RETRY_HOURS = 72;
export declare const PAIR_TOKEN_TTL_MS: number;
export declare const PAIR_TOKEN_MAX_TTL_MS: number;
export declare const PAIR_TOKEN_MAX_FAILURES = 5;
/** How long a code-compare offer may sit in `peers` as pending (T200). Token pairing does not use this. */
export declare const PAIR_PENDING_TTL_MS: number;
/** A pending code-compare row is stale once it is older than the window, or its timestamp does not parse. */
export declare function pendingPairStale(createdAt: string, now?: number): boolean;
/** The `did` audit line on an ack: one line, at most this many characters (longer input is kept truncated and marked). */
export declare const DID_MAX = 200;
export declare const didWarning: (did: string | undefined) => string | null;
export declare const WAKE_KINDS: Set<string>;
export declare const WAKE_LIMITS: {
    perAgentSeconds: number;
};
export interface Config {
    host: string;
    port: number;
    bind: string;
    /** T1154: false stops writing Orca pane titles and clears the ones written (pane-title.ts). */
    pane_title?: boolean;
    /** Observational only; defaults to >50 automated messages in 10 minutes. */
    loop_detector?: {
        message_threshold?: number;
        window_minutes?: number;
    };
    /** Nexus host grant for one relay project (relay-grant.ts, T796): the grant file the daemon re-reads, and the relay base URL it may be sent to. */
    relay_grant?: {
        file?: string;
        relay?: string;
    };
}
/** One resolved recipient of a send (T205): a local mailbox (`name`), a paired host (`host`, with `name` when addressed).
 *  `lead` marks a target the `lead`/`role:lead` tokens resolved to (T491), so send-time receipts can queue it
 *  instead of reporting it like any plainly addressed mailbox. */
export interface RouteTarget {
    to: string;
    name?: string;
    host?: string;
    renamed_from?: string;
    unknown?: true;
    lead?: true;
}
/** T913: a local recipient's delivery source. Direct when any target named it as is; routed (with the name that was
 *  addressed) when every target reached it through an alias. */
export declare function routedSource(targets: RouteTarget[], name: string): {
    source: "direct" | "routed";
    origin: string | null;
};
export interface Peer {
    host: string;
    pubkey: string;
    owner_pubkey: string | null;
    addr: string;
    state: string;
    code: string | null;
    approved_at: string | null;
    enc_pub?: string | null;
    prev_keys?: string | null;
}
export interface Session {
    priv: string;
    pub: string;
    grant: Grant | null;
}
/** Conversation fields come from the held harness binding; context/source IDs are observations, never isolation proof. */
export interface SendProvenanceScope {
    cli: string;
    session_id: string;
    context?: string;
    sources?: string[];
    payload?: "agent" | "firsthand-outside" | "derived-outside";
}
export type ReceiveResult = "accepted" | "duplicate" | `rejected:${string}`;
/** Session rows refresh every 60 s while the MCP server lives; older rows (or dead pids) are not trusted for identity. */
export declare const SESSION_FRESH_MS: number;
export declare const LIVE_AGENT_MS: number;
/** Agents with no session binding at all (shell participants using --as) count as live this long after their last send. */
export declare const SHELL_AGENT_MS: number;
export declare const alive: (pid: number | null | undefined) => boolean;
/**
 * T699: a session row still belongs to the live process it was recorded for — the same display rule `sameSession`
 * uses without `proof`. A row with a recorded birth must match it exactly; an older row counts only while fresh and
 * alive. Liveness only: authorization still uses provenProcess (sameSession with `{proof: true}`).
 */
export declare function sessionRowLive(r: {
    pid: number | null;
    pid_start: string | null;
    updated_at: string;
}, now?: number): boolean;
/** Idle Grok has no first-party inject (T385). `grok --help` has no queue command. `~/.grok/leader.sock`
 *  is the leader for config and MCP watches, not a prompt socket (user-guide 26-config-reference.md).
 *  `grok -p --resume` starts another process (user-guide 14-headless-mode.md). ACP `session/prompt`
 *  talks to `grok agent`, a different server (user-guide 15-agent-mode.md). A Stop hook can continue
 *  a turn that is ending (user-guide 10-hooks.md, Stop Decision Control) and cannot open a new one.
 *  The remedy is a session-tracked `agentmbx watch`; the post-tool and Stop hooks remind when it is down (T435). */
export declare const GROK_NO_PUSH = "the session has no push path: Grok has no idle-session inject (no queue command, no TUI prompt socket; grok -p --resume starts another process). Run agentmbx watch in this session; the post-tool and Stop hooks remind you when it is down. A Stop hook continues only a turn that is ending";
/** Hermes (T460) has no inbound socket, queue command or API that opens a turn in a running TUI/CLI session. What it does
 *  have: a finished `terminal(background=true, notify=true)` process starts the next turn. Keeps the `no push:` prefix the
 *  receipts and tests key on. */
export declare const HERMES_NO_PUSH = "no push: Hermes has no idle-session inject. Run `agentmbx watch` with terminal(background=true, notify=true): its exit starts your next turn (start it again after each wake). Without it, new mail shows on your user's next prompt";
/** T725: Antigravity has no idle-session inject. A background `agentmbx watch` run via run_command completes and wakes the turn. */
export declare const AGY_NO_PUSH = "no push: Antigravity has no idle-session inject. Run `agentmbx watch` with run_command: its exit wakes your next turn via a system notification. Without it, new mail shows on your user's next prompt";
/** A mailbox is persistent (a named, long-lived role) or ephemeral (short-lived: a task worker's). */
export declare const MAILBOX_LIFETIMES: readonly ["persistent", "ephemeral"];
export type MailboxLifetime = (typeof MAILBOX_LIFETIMES)[number];
/** The agreed limits of the two labels (CLEO T16374, cleo-nexus T468). */
export declare const MAILBOX_ROLE_MAX = 64;
export declare const MAILBOX_TASK_RE: RegExp;
/**
 * What the lead or the owner recorded for one mailbox. `lifetime` null means not set. `ended` is written when an ephemeral
 * mailbox was handed over: what presence still needs once the mailbox's own rows are retired.
 */
export interface MailboxKind {
    lifetime: MailboxLifetime | null;
    role: string | null;
    task: string | null;
    by: string | null;
    at: string | null;
    ended?: {
        at: string;
        harness: string | null;
        project_ids: string[];
    };
}
export declare const mailboxKindKey: (name: string) => string;
/** One stored record; null for a missing or unusable one (the mailbox then reads as not set). */
export declare function parseMailboxKind(raw: string | null | undefined): MailboxKind | null;
/**
 * The lifetime lists show: the recorded one, else persistent for an appointed lead (appointedLeads), else null (not set).
 * A role never decides it: a session gives itself its role (mbx_identity register), so "lead" there is only a label.
 */
export declare const mailboxLifetime: (kind: Pick<MailboxKind, "lifetime"> | null | undefined, appointedLead: boolean) => MailboxLifetime | null;
/**
 * The agents that a lead record or a lead seat names as a lead on `host`: the owner-signed records (project_leads) and the
 * seat appointments (lead_seats), each verified when it was stored. One read for a whole pass over mailboxes. Only the listing
 * default above rests on it, so a lead whose term ended still reads as persistent; who leads now, and what a lead may do, stays
 * with leadFor and projectsLedBy.
 */
export declare function appointedLeads(db: Store["db"], host: string): Set<string>;
export declare const defaultHome: () => string;
/** One directory row. `state` is null when this host has not verified it (an older or unsigned directory). */
export interface AgentRecord {
    name: string;
    host: string;
    role: string | null;
    cli: string | null;
    description: string | null;
    last_seen: string | null;
    state: "live" | "idle" | "unknown" | "offline" | null;
    harness: string | null;
    /** Parsed `project_keys` column. Null when the column is null or not a list of strings. */
    project_keys: string[] | null;
}
export interface InboxOptions {
    all?: boolean;
    limit?: number;
    from?: string;
    needsReply?: boolean;
    /** Select the newest messages first. Default: oldest first. */
    newest?: boolean;
    /** Inclusive lower bound on the original message timestamp, in UTC. */
    since?: string;
    /** T913: live work only (direct, routed or unknown), leaving out imported backlog. */
    live?: boolean;
    /** T1180: only mail that a read closed by itself in the last 24 hours and that got no answer. Marks nothing. */
    closed?: boolean;
}
/** Search projections are metadata only. Reading or acknowledging a body is a separate operation. */
export declare function searchHit(m: MessageRow): {
    id: string;
    ts: string;
    from: string;
    subject: string;
    source?: string;
    source_origin?: string | null;
};
/** T913: the source fields a listing shows, when the row was looked up for a reader. */
export declare const sourceFields: (m: MessageRow) => {
    source?: string;
    source_origin?: string | null;
};
/** T913: a short label for a copy that did not arrive directly ("" for direct, unknown or not looked up). */
export declare function sourceLabel(m: Pick<MessageRow, "source" | "source_origin">): string;
export declare class MbxNode {
    #private;
    readonly home: string;
    readonly store: Store;
    readonly config: Config;
    key: KeyPair;
    /** This host's static X25519 encryption keypair (T028 Option A); the public half is shared with paired hosts. */
    encKey: {
        publicKey: string;
        privateKey: string;
    };
    constructor(home?: string, init?: Partial<Config>);
    /** Record this host's own owner key (if any) as the principal it takes policies from. */
    syncOwner(): void;
    /** A paired host's owner key is recorded as a peer-owner: it gets no authority here until adopted explicitly. */
    private notePeerOwner;
    /**
     * Make a paired host's owner key the owner of THIS host too (one human, several machines): its signed policies and
     * revocations then apply here. Explicit on purpose (`agentmbx join … --adopt-owner` or `agentmbx owner adopt <host>`);
     * a host with its own owner key keeps it. Unpairing the host removes the adoption.
     */
    adoptOwner(host: string): string;
    get host(): string;
    get ownerPub(): string | null;
    close(): void;
    registerAgent(name: string, info?: {
        role?: string;
        cli?: string;
        description?: string;
    }): void;
    agents(): AgentRecord[];
    /**
     * Bind a CLI session to an agent. The hook binding (wake target) and the MCP binding (session key) come from the same
     * CLI process; the MCP server owns the name (mbx_whoami can rename it), so both stay under one agent. Only fresh rows of
     * a live process count, so a reused PID can't inherit a dead session's identity. Returns the agent name actually used.
     */
    bindSession(s: {
        agent: string;
        cli: string;
        session_id: string;
        cwd?: string;
        pid?: number;
        session_key?: string;
        channel?: boolean;
        mcp_pid?: number;
        restore_name?: boolean;
    }): string;
    /** The agent name the MCP server of this CLI process uses (fresh binding of a live pid), if any. */
    agentFor(cli: string | null, pid: number, o?: {
        proof?: boolean;
    }): string | null;
    /**
     * A session row still belongs to the live process it was recorded for. `proof` (anything that authorizes: YOLO,
     * adopting a name) needs a recorded start time that the live process matches; otherwise (liveness, routing) rows from
     * before start times were recorded count while fresh and alive.
     */
    sameSession(pid: number, r: {
        pid_start: string | null;
        updated_at: string;
    }, o?: {
        proof?: boolean;
    }): boolean;
    /** The agent of the session this process runs inside (walks up the process tree), if any. */
    callerAgent(ancestors: number[]): {
        agent: string;
        pid: number;
    } | null;
    /** Is `name` used by a live session of some process other than `exceptPid`? */
    heldByOther(name: string, exceptPid: number): boolean;
    /**
     * Is `name` in use by someone other than session `exceptPid`: a live session, or a shell sender (`--as`) seen in the
     * last 2 h. A rename never takes such a name's mail, and an old alias stops redirecting once the name is in use again.
     */
    inUseElsewhere(name: string, exceptPid: number): boolean;
    /** A name a shell sender (`agentmbx send --as`, no session) used in the last 2 h: new sessions don't take it. */
    shellHeld(name: string): boolean;
    /** Legacy implicit links never establish ownership. Preserve their mappings in audit only. */
    retireIdentityLinks(): void;
    /** @deprecated Explicitly claim an identity instead; retained callers cannot create links. */
    linkIdentity(name: string, sessionAgent: string): void;
    hasSessions(name: string): boolean;
    linkedNames(_sessionAgent: string): string[];
    identityOwner(_name: string): string | null;
    /** After a rename, mail for the old name follows the session (until a live session takes the old name again). */
    addAlias(oldName: string, newName: string, pid: number): void;
    resolveAlias(name: string): string;
    /** Record a Stop-hook continuation. Conversation loops are reported, never stopped by wake counts. */
    allowContinue(agent: string, thread: string | null, now?: number): boolean;
    /** Remember a chosen name for a CLI session id, so resuming that session keeps it. */
    keepName(cli: string, sessionId: string, agent: string): void;
    /** Local agents with a live, tracked CLI session: the audience of `*` and `role:` (Keaton, 2026-09-26). */
    sessionAgents(): Set<string>;
    /** T969: run a send with its `*` and `role:` audience (sessionAgents) worked out now, before the lease's write transaction,
     *  so routing under the lock judges no process liveness. Synchronous; nested and under-lock calls just run `fn`. */
    withAudience<T>(fn: () => T): T;
    /** How mail reaches this agent when its session is idle. */
    deliveryMode(agent: string, sessions?: {
        agent: string;
        cli: string;
        session_id: string;
        cwd: string | null;
        pid: number | null;
        session_key: string | null;
        channel: number;
        updated_at: string;
        pid_start: string | null;
    }[]): string;
    sessionsFor(agent: string): {
        agent: string;
        cli: string;
        session_id: string;
        cwd: string | null;
        pid: number | null;
        session_key: string | null;
        channel: number;
        updated_at: string;
        pid_start: string | null;
    }[];
    peers(): Peer[];
    peer(host: string): Peer | undefined;
    approvedPeer(host: string): Peer | undefined;
    upsertPendingPeer(p: {
        host: string;
        pubkey: string;
        owner_pubkey: string | null;
        addr: string;
        code: string;
        nonce_local: string;
        nonce_remote: string;
    }): void;
    approvePeer(host: string, code?: string): void;
    /** Delete code-compare offers that outlived PAIR_PENDING_TTL_MS (T200). Approved peers stay. */
    expirePendingPeers(now?: number): number;
    /**
     * Drop session rows whose process is provably gone (T046): the PID no longer exists, or it was reused by a process
     * with a different start time. Rows without that proof stay; chosen names live in kv and survive for the next bind.
     */
    pruneDeadSessions(): number;
    /** T507: the daemon's periodic sweep (cli.ts's 60 s interval). Force-killed MCP processes never
     *  run their cleanup, so leases, mcp-process and identity-control rows of a positively dead
     *  process are cleared here — within 60 s of the death. Unknown evidence keeps the row; a live
     *  process's rows are never swept. */
    sweepStaleRows(now?: number): {
        leases: number;
        mcpProcesses: number;
        identityControls: number;
    };
    /** Rotate this host's signing and enc keys; announce the returned record to every peer (announceRotations). */
    rotateKeys(): SignedRotation;
    /** Pick up keys rotated by another process (the CLI rotates; the daemon reloads on its next tick). */
    reloadKeys(): boolean;
    /** Host keys that may have signed stored mail from `host`: the current key first, then retired ones. */
    hostKeys(host: string): string[];
    /** Apply a peer's signed key rotation. Only a record that starts from the pinned key moves the pin. */
    acceptRotation(s: SignedRotation): "rotated" | "current" | `rejected:${string}`;
    removePeer(host: string): void;
    /** A verified hop or presence beacon from `host` proves it is reachable again: its queued mail, waiting out an
     *  exponential back-off, becomes due at once (docs/spec/cross-machine.md, presence step 4). Returns rows made due. */
    peerIsBack(host: string, now?: number): number;
    /** Move an approved peer to a new address (address healing, T151). Trust is unchanged: the pinned keys stay. Queued
     *  mail for that host becomes due at once, so it goes out on the next outbox pass instead of after its back-off. */
    setPeerAddr(host: string, addr: string, via: string): boolean;
    /** Approve a peer directly (token pairing: the peer already proved it holds the token). */
    addApprovedPeer(p: {
        host: string;
        pubkey: string;
        owner_pubkey: string | null;
        addr: string;
    }, via: string): void;
    /** Create a one-time pairing token. Only scrypt(token) is stored; the token itself is returned once, for display. */
    createPairToken(ttlMs?: number): {
        token: string;
        expires_at: string;
    };
    /** Tokens that can still be used: not used, not burned, not expired. */
    livePairTokens(now?: number): {
        id: string;
        key: string;
        expires_at: string;
        failures: number;
    }[];
    /** Mark a token used. Returns false if another request consumed it first. */
    consumePairToken(id: string, by: string): boolean;
    /** Record a failed join against every live token; burn those that reach the limit. */
    pairTokenFailure(ids: string[]): void;
    /** T1084: bind task addresses before signing. A host process's cwd is not a persona binding. */
    private taskDraft;
    /** Live task presence needs a unique explicit membership. Two checkouts of one CLEO project count once. */
    taskAgents(task: string, key: string | null, candidates?: Set<string>, paired?: boolean): Set<string>;
    /** Split recipients into local agent names and remote hosts that must receive the envelope. */
    route(to: string[], forReceive?: boolean, senderLocal?: ReadonlySet<string>, scope?: Pick<Envelope["meta"], "project" | "project_key" | "sender_verification">): {
        local: Set<string>;
        remote: Set<string>;
        warnings: string[];
        targets: RouteTarget[];
    };
    /** The exact mailbox addresses (name@host) a send to `to` reaches, resolved like route(); null when any recipient is a
     *  broadcast or a role (an open set). Relay depth (T104) excludes reads from these addresses: answering the agent you
     *  heard from is a conversation, not a relay. */
    recipientAddrs(to: string[]): Set<string> | null;
    /** A mailbox that was deliberately created here: an agents row, a lease, a registration or a rename alias. Unlike
     *  knownLocalName it ignores deliveries, so a phantom mailbox (S2) never makes itself look established. */
    establishedLocalName(name: string): boolean;
    /** Has `name` ever existed on this host: an agents row, a delivery, a lease or a rename alias (T205)? */
    knownLocalName(name: string): boolean;
    /** Every recorded mailbox kind, by mailbox name. */
    mailboxKinds(): Map<string, MailboxKind>;
    /** One mailbox's lifetime, role and task as lists show them. A role the lead or the owner recorded wins over the registered one. */
    mailboxKind(name: string): {
        lifetime: MailboxLifetime | null;
        role: string | null;
        task: string | null;
    };
    /**
     * Record a mailbox's lifetime, role and task. `by` is who asks; the calling surface establishes it, exactly as it does a
     * send's `from`, and says `unverified` for a name nobody proved with a lease (it then counts as nobody's lead).
     * The owner may set and change anything. So may the current lead of the mailbox's one project, also for a
     * mailbox that does not exist yet. Anyone else may only prepare a mailbox that does not exist yet as ephemeral (the mailbox
     * of a worker it starts): a worker never makes itself, or any other mailbox, persistent, and never changes a recorded kind.
     * A task given without a lifetime means ephemeral. An omitted field keeps its value; task null clears it. A role set here is
     * a label like any other: only an appointment or a recorded lifetime makes a mailbox persistent.
     * No wake, claim or permission reads this record.
     */
    setMailboxKind(name: string, set: {
        lifetime?: MailboxLifetime;
        role?: string;
        task?: string | null;
    }, by: {
        owner: true;
    } | {
        agent: string;
        unverified?: boolean;
    }, now?: Date): {
        lifetime: MailboxLifetime | null;
        role: string | null;
        task: string | null;
    };
    revoked(): Set<string>;
    /** One message signed by the owner key. `sign` gets the exact canonical bytes: pass ownerSignCanonical. */
    sendAsOwner(d: Draft, sign: (canonicalJson: string) => Promise<{
        sig: string;
    }>): Promise<ReturnType<MbxNode["send"]>>;
    /**
     * `once`: an idempotency key (T735). The key is checked and recorded inside the transaction that stores the message
     * (TBD-SEND), so the message and its key commit together or not at all: a send retried after any failure is either the
     * first copy or answered as IDEMPOTENT_DUPLICATE with the original id, never sent twice.
     */
    send(d: Draft & {
        from: string;
    }, session?: Session, owner?: {
        pub: string;
        priv: string;
    }, prebuilt?: Envelope, scope?: SendProvenanceScope, once?: {
        key: string;
    }): {
        envelope: Envelope;
        local: string[];
        remote: string[];
        warnings: string[];
        targets: RouteTarget[];
        provenance?: {
            context_id: string | null;
            activation: string;
            payload: {
                root_time: string | null;
                caution_until: string | null;
                remaining_ms: number | null;
                kind: "agent" | "derived-outside" | "firsthand-outside" | "unknown";
                roots: {
                    message_id: string;
                    content_sha256: string;
                    since: string;
                    root_time: string | null;
                    caution_until: string | null;
                    remaining_ms: number | null;
                    from: string | null;
                }[];
                parents: string[];
                reason: string | null;
            };
            writer_fence: {
                root_time: string | null;
                caution_until: string | null;
                remaining_ms: number | null;
                state: string;
                message_id: string | null;
                from: string | null;
                cause: "declared" | "inherited" | "legacy" | "malformed" | null;
                reason: string | null;
            };
            legacy_projection: {
                root_time: string | null;
                caution_until: string | null;
                remaining_ms: number | null;
                external: boolean;
                cause: string | null;
                downgrade_reason: string | null;
            };
        } | undefined;
    };
    /** Accept mail from a paired host or the phone-approved Cleo Nexus sender. */
    receive(x: unknown, via: string, relay?: string): ReceiveResult;
    /** Current authority is distinct from the immutable receipt stored when mail arrived. */
    /** `mailbox`: whose copy is read. What the owner wrote in Nexus (T1191) counts only in the mailbox it names, so without one it never does. */
    authorityFor(m: MessageRow, mailbox?: string): AuthorityCheck | null;
    currentAuthority(m: MessageRow, mailbox?: string): MessageRow;
    /** Explicit position replay; fetching never changes delivery state or checkpoints. */
    replay(agent: string, leaseToken: string, options?: ReplayOptions): ReplayPage;
    /** Which copies an inbox call lists, before order and limit. */
    private inboxFilter;
    inbox(agent: string, opts?: InboxOptions): MessageRow[];
    /**
     * T1167: what a full, oldest-first page left out: how many, and of those the newest five plus everything from the last hour (or `pressingMs`) that is
     * urgent (for the mailbox or its `reader`), an alert or needs a reply, newest first. Null when the page holds everything or was asked for newest first.
     */
    inboxLeftOut(agent: string, opts: InboxOptions, shown: MessageRow[], reader?: string, now?: number, pressingMs?: number): {
        count: number;
        messages: MessageRow[];
    } | null;
    /**
     * The project mailbox slots `agent` may read right now (T493): none unless this call runs inside `agent`'s own held lease, and only
     * for projects whose current owner-signed lead, designated on this host, is `agent`. Re-derived on every call from the signed lead
     * record and the lease, so a replaced or revoked lead, a released or taken-over lease, a role label or a folder grants nothing.
     */
    readableSlots(agent: string): string[];
    /** The labelled project sections of `agent`'s inbox, one per project it currently leads. Empty outside its own lease scope. */
    /** T894: short names of the projects this host's identities work in, so `<project> T####` in mail scopes the ref. */
    knownProjects(): string[];
    projectInboxes(agent: string, opts?: InboxOptions): {
        project: ProjectMailbox;
        unread: number;
        messages: MessageRow[];
    }[];
    /** Mark the reader's copy of each message read: its own when it has one, else a project copy it may read (T493).
     *  T765: a full read closes informational mail (message/reply/status asking for nothing) as acked "auto: read". */
    markRead(rows: {
        id: string;
    }[], agent: string, opts?: {
        mode?: "full" | "metadata" | "quarantine";
    }): void;
    /** Every unacked live delivery, read or not (whoami, handoff and the agents list count this). T913: imported backlog
     *  (forwarded or owner-transferred) is counted apart, by importedCount. */
    unreadCount(agent: string): number;
    /** T670: unacked live deliveries not read yet. Hook notices say "unread" only for these; read-but-unacked mail is named apart. */
    newCount(agent: string): number;
    /** T913: imported backlog (forwarded or owner-transferred) not read yet: counted apart, never a wake. */
    importedCount(agent: string): number;
    /** T927: live unacked mail split by message time into the last 24 hours and older. */
    ageSplit(agent: string, now?: number): {
        last_24h: number;
        older: number;
    };
    /** T927: live unacked needs-reply mail: pending, resolved (the reader replied later in the thread) or expired (past reply_by). */
    needsReplySplit(agent: string, now?: number): {
        pending: number;
        resolved: number;
        expired: number;
    };
    private deliveryCounts;
    message(id: string, agent?: string): MessageRow | undefined;
    /**
     * Can `agent` (or a name linked to its session) see this message: it sent it or it was delivered to it. Everything
     * that takes a message id for an agent checks this and answers "not found" otherwise, so ids leak nothing.
     * `also` is names the caller already resolved. The thread pre-check passes led project slots, because
     * readableSlots stays empty until that agent's own lease is held.
     */
    canSee(m: MessageRow, agent: string, also?: readonly string[]): boolean;
    /** Read-only: fetching a message changes nothing (so every CLI can auto-allow it). "Unread" means "not acked". */
    read(id: string, agent?: string): MessageRow;
    /** T913: the source of the copy `agent` reads: its own, else a project mailbox copy it may read as lead (T493); none for a sender. */
    withSource(m: MessageRow, agent: string): MessageRow;
    /** Pinned current/retired keys and daemon-only exact parent lookups, including mixed-key ancestry. */
    provenanceSources(input: unknown): ProvenanceSources;
    private inputContextPrefix;
    private inputContext;
    /** Upgrade/reconnect cannot turn pre-existing S2 or legacy disclosure evidence into an empty input set. */
    private historicalProvenanceInput;
    /** Keep one observed parent per retained root, so repeated derived exchanges never evict or renew a source. */
    private mergeProvenanceInput;
    /** Full/quarantine disclosures union into the active task and retain a separately selectable observed thread. */
    rememberProvenanceInput(row: MessageRow, cli: string, sessionId: string, mode: MessageReadMode, now?: number): void;
    /** Resolve only retained inputs in this exact conversation. Selecting another context cannot remove a reply's sources. */
    prepareSendProvenance(e: Envelope, agent: string, scope: SendProvenanceScope): {
        record: import("./envelope.ts").ContentProvenance;
        warnings: string[];
        context_id: string | null;
    };
    /** Shared observation for send/read/whoami. Caution may expire; payload roots and v1 restrictions do not disappear. */
    provenanceStatus(input: unknown, scope?: Pick<SendProvenanceScope, "cli" | "session_id">, now?: number, signedHere?: boolean): {
        activation: string;
        context_id?: string | null | undefined;
        payload: {
            root_time: string | null;
            caution_until: string | null;
            remaining_ms: number | null;
            kind: "agent" | "derived-outside" | "firsthand-outside" | "unknown";
            roots: {
                message_id: string;
                content_sha256: string;
                since: string;
                root_time: string | null;
                caution_until: string | null;
                remaining_ms: number | null;
                from: string | null;
            }[];
            parents: string[];
            reason: string | null;
        };
        writer_fence: {
            root_time: string | null;
            caution_until: string | null;
            remaining_ms: number | null;
            state: string;
            message_id: string | null;
            from: string | null;
            cause: "declared" | "inherited" | "legacy" | "malformed" | null;
            reason: string | null;
        };
        legacy_projection: {
            root_time: string | null;
            caution_until: string | null;
            remaining_ms: number | null;
            external: boolean;
            cause: string | null;
            downgrade_reason: string | null;
        };
    };
    /** Shared CLI/MCP disclosure tracking. Metadata discloses no sender text; clearance never alters this v1 fence. */
    observeRead(row: MessageRow, cli: string, sessionId: string, mode: MessageReadMode, now?: number, reply?: boolean): void;
    /** `did`: what the agent did on this message's request; recorded in the audit log with the policy that allowed it. */
    ack(id: string, agent: string, note?: string | null, did?: string, opts?: {
        project?: string;
        personal?: boolean;
        pinOffice?: boolean;
    }): string;
    /** T897: each copy of a message this agent can acknowledge (its own, linked names, project offices it reads), with its state and the
     *  office's project label, so an ack can say which mailbox it drained and which copy is still unacked. Never acks anything itself. */
    ackCopies(id: string, agent: string): {
        mailbox: string;
        project?: string;
        state: string;
    }[];
    /** Unread mail whose owner policy was cut to ask by relay depth (T104): it wakes no one, so say so instead of failing silently. */
    depthSuppressed(agent: string): {
        id: string;
        from: string;
        hop: number;
    }[];
    /** The owner policy that applies to `agent` acting on this message (computed now: expiry/revocation count). */
    policyFor(m: MessageRow, agent: string): import("./policy.ts").Effective;
    /** The sender's claimed address and whether this host can verify the envelope's host signature for it. */
    private senderEvidence;
    /** H2: verify a relay-issued identity lease on an envelope against this host's pins: the owner key here or the one pinned
     *  for the sending host, and every relay key this host pinned (relay set --key / first use). */
    relayLeaseCheck(envelope: Envelope, fromHost: string, receivedAtMs?: number): RelayLeaseCheck;
    /**
     * TBD-WAKE (owner direction 2026-12-10): may this message wake `agent`, and exactly why (or why not). Wake is a signal only:
     * it never copies or moves mail (the message is already in this store), and it grants no authority. In order:
     *  1. verified owner authority on the message: wake;
     *  2. relay depth over MAX_HOP: no wake;
     *  3. an owner-signed wake deny (deny list, or opt-out with from "*"): no wake;
     *  4. for the unpaired Nexus sender, require current phone approval, signature, depth and rate checks;
     *     otherwise an owner policy or lead grant above ask: wake;
     *  5. an owner-signed wake-only policy for this sender, within its rate: wake;
     *  6. SAME OWNER BY DEFAULT: the sending host is this host, or a paired host whose pinned owner key is this host's owner
     *     (own or adopted), and the envelope's host signature verifies: wake within the default per-sender rate. A local
     *     identity lease is not required (it proves the session, not the owner); cross-host, relay and cross-project mail all count;
     *  7. otherwise (foreign owner, no owner key to compare, unverifiable host): ask.
     */
    wakeDecision(m: MessageRow, agent: string): WakeDecision;
    /** Messages from this sender delivered to `agent` within the window, up to and including this one. */
    private wakeRateUse;
    /**
     * TBD-WAKE: is `fromHost` under this host's owner, on verifiable evidence? This host itself (one machine, one owner), or an
     * approved peer whose pinned owner key is this host's owner key or the owner it adopted. With message evidence, the
     * envelope's host signature must verify and remote mail must have arrived verified from that host (LAN or relay).
     * Relay-issued agent leases (feat/relay-leases) add a third path: lease.owner_fp equal to one of these owner keys.
     */
    sameOwner(fromHost: string, msg?: {
        hostSigned: boolean;
        origin: string;
        trust: string;
    }): {
        ok: true;
        evidence: string;
    } | {
        ok: false;
        reason: string;
    };
    /** A thread's messages, oldest first; with `agent`, only the ones that agent can see. */
    thread(thread: string, agent?: string): MessageRow[];
    /** Find the newest visible subject or body mention for each task in one lease. */
    searchTasks(tasks: readonly string[], agent: string, project: string): {
        schema: "mbx.task-search/v1";
        results: ({
            task: any;
            message: {
                id: string;
                ts: string;
                from: string;
                subject: string;
                source?: string;
                source_origin?: string | null;
            };
        } | {
            task: any;
            message: null;
        })[];
    };
    /**
     * T1067: the threads `agent` can see that hold a message referencing `task` (scoped to `project` when given), latest activity
     * first, a page at a time. Counts and times cover only the thread's messages `agent` can see; unread is its copies not yet read.
     */
    taskThreads(task: string, agent: string, opts?: {
        project?: string;
        limit?: number;
        cursor?: string;
    }): {
        schema: "mbx.task-threads/v1";
        task: string;
        threads: {
            id: string;
            subject: string;
            last_activity: string;
            messages: number;
            unread: number;
        }[];
        next_cursor: string | null;
    };
    /** The messages `agent` can see that reference `task`, newest first: scoped to `project` when given, else any task ref. */
    private taskHits;
    /** Full-text search; with `agent`, only messages that agent can see. */
    search(q: string, limit?: number, agent?: string): MessageRow[];
    private searchRows;
    setDelivery(id: string, agent: string, s: DeliveryState, note?: string | null): boolean;
    wantsWake(agent: string, m: MessageRow): boolean;
    /** Returns why a wake is not allowed right now, or null when it may proceed (and records it). */
    takeWake(agent: string, thread: string | null, now?: number): string | null;
    /** Reserve the per-agent batching window atomically; release only when the adapter proves no wake was submitted. */
    reserveWake(agent: string, thread: string | null, now?: number): {
        brake: string;
        release?: never;
    } | {
        brake: null;
        release: () => void;
    };
}
/** Explicit full body, sender-text-free metadata, or an untrusted bounded derived summary. */
export type MessageReadMode = "full" | "metadata" | "quarantine";
/** Only allowlisted identifiers/enums/counts and verified root digests leave a metadata-only read. */
/** TBD-WAKE: the dispatcher's wake-authority answer with its reason, shared by wakes, send receipts and `doctor wake`. */
export interface WakeDecision {
    allowed: boolean;
    via: "policy" | "lead-grant" | "owner-authority" | "wake-policy" | "same-owner" | "nexus" | null;
    reason: string;
    policy?: string;
    /** same-owner: the evidence (same host, or paired host under the same owner key). */
    evidence?: string;
    rate?: {
        used: number;
        limit: number;
        window_s: number;
    };
}
export interface MessageReadView {
    mode: "metadata" | "quarantine";
    id: string | null;
    thread: string | null;
    reply_to: string | null;
    at: string | null;
    sender: {
        agent: string | null;
        host: string | null;
        verified: boolean;
    };
    kind: string;
    counts: {
        body_bytes: number;
        refs: number;
    };
    provenance: {
        kind: string;
        source_kind: string;
        roots: {
            message_id: string;
            content_sha256: string;
            since: string;
        }[];
        parents: string[];
    };
    policy: {
        level: string;
        classes: string[];
        ids: string[];
        owner_authority: boolean; /** T1191: what that authority does not cover. */
        owner_must_approve?: string;
    };
    lineage: ReturnType<MbxNode["provenanceStatus"]>;
    /** T913: the reader's copy's source; absent when the reader has no copy. */
    delivery?: {
        source: string;
        origin: string | null;
    };
    warning?: string;
    summary?: {
        text: string;
        method: string;
        source_characters: number;
        returned_characters: number;
        truncated: boolean;
    };
}
/** Build the metadata/quarantine DTO without copying subjects, refs, tags, project paths or receipt notes. */
/** The kv key that records which message a sender's idempotency key produced (T735). */
export declare const idempotencyKvKey: (sender: string, key: string) => string;
export declare function messageReadView(node: MbxNode, row: MessageRow, agent: string, mode: "metadata" | "quarantine", now?: number, scope?: Pick<SendProvenanceScope, "cli" | "session_id">): MessageReadView;
/** A message framed for `agent`, with the policy line computed on this host. */
export declare function formatFor(node: MbxNode, m: MessageRow, agent: string, scope?: Pick<SendProvenanceScope, "cli" | "session_id">): string;
/** Structural guard for legacy cached authority; this does not revalidate key revocation or expiry. */
export declare function storedAuthority(m: MessageRow): {
    ok: boolean;
    caps?: string[];
    session?: string;
    reason?: string;
} | null;
export declare function trustLabel(m: MessageRow): string;
/**
 * Why a message counts as external, for its reader (T344): declared by its sender, or inherited from a root exposure and
 * when that taint clears. Only validated or recomputed values are shown, never sender text. Null for agent content.
 */
/** T894: the project of every task ref, so a reader never binds a bare T#### from another project's sender to its own. */
export declare function taskScopeLine(e: Envelope): string | null;
export declare function externalLine(e: unknown, now?: number): string | null;
export declare function formatMessage(m: MessageRow, policy?: string, to?: string[]): string;
export declare function summaryLine(m: MessageRow, address?: (to: string) => string, node?: MbxNode): string;
/** Read-only census of mcp-process and identity-control kv rows whose recorded MCP process is
 *  positively gone. Doctor's row and the sweep share it, so the reported count is exactly what
 *  the next sweep clears. Unknown evidence keeps the row (T340); a live process's row is never
 *  counted (T507 AC2) — the start time catches a reused pid. */
export declare function staleMcpKvCensus(store: Store): {
    mcpProcesses: string[];
    identityControls: string[];
};
/** Delete the kv rows staleMcpKvCensus counts. identity-control aliases of a removed descriptor go
 *  with it (removeIdentityControl), the same removal a live MCP's uninstall would run. */
export declare function sweepStaleMcpKvRows(store: Store): {
    mcpProcesses: number;
    identityControls: number;
};
