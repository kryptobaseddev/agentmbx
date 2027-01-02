import { type Envelope } from "./envelope.ts";
import { DEFAULT_PORT, defaultHome, MbxNode, type InboxOptions, type SendProvenanceScope } from "./node.ts";
import type { MessageRow } from "./store.ts";
import { type RecipientReceipt } from "./receipts.ts";
import { type IdentityControlReceipt } from "./identity-control.ts";
import { type RelayState } from "./relay-v2.ts";
import { FLEET_SOURCE, type FleetRead, type FleetReadAgent, type FleetReadHost } from "./fleet.ts";
import { nexusStatus as nexusStatusImpl } from "./nexus-presence.ts";
export { MbxNode, defaultHome, DEFAULT_PORT };
export type { Envelope, MessageRow, RecipientReceipt, IdentityControlReceipt, RelayState, FleetRead, FleetReadHost, FleetReadAgent };
export { FLEET_SOURCE };
export { RESYNC_HORIZON_DAYS, RESYNC_HORIZON_MS } from "./catchup.ts";
export * from "./task-coord.ts";
export type Kind = Envelope["kind"];
export declare const KINDS: readonly Kind[];
/** Exit codes the CLI uses for the same failures, so a library caller can map errors exactly like CLI callers do. */
export declare const EXIT_CODES: {
    readonly USAGE: 2;
    readonly NOT_FOUND: 3;
    readonly AMBIGUOUS: 4;
    readonly STORE_BUSY: 5;
    readonly REFUSED: 6;
    readonly WAIT_TIMEOUT: 7;
    readonly TOKEN_ENDED: 8;
};
/** One stable error shape thrown by every public core call. code is the original machine-readable reason (USAGE_ERROR,
 *  STORE_BUSY, UNKNOWN_RECIPIENT, IDENTITY_*, IDEMPOTENT_DUPLICATE, ...); exit and exitCode are the CLI's exit code for it;
 *  retryable is true only for STORE_BUSY. The original error is kept as cause, and its extra fields (id, attempts, waitedMs) are copied. */
export declare class MbxError extends Error {
    readonly code: string;
    readonly exit: number;
    readonly exitCode: number;
    readonly retryable: boolean;
    constructor(message: string, code: string, exit: number, cause?: unknown);
}
export declare const isMbxError: (error: unknown) => error is MbxError;
/**
 * The CLI exit code for any error, the same mapping cliError uses: 5 STORE_BUSY (StoreBusyError or a raw SQLITE_BUSY/LOCKED),
 * 2 usage, 3 NOT_FOUND, 4 AMBIGUOUS_RECIPIENT, 6 owner-grant refusals, 7 WAIT_TIMEOUT, 8 an expired or revoked receipt token, and 1 for everything else, which is
 * what the CLI exits with for UNKNOWN_RECIPIENT, every IDENTITY_* refusal, EMPTY_BODY, URGENT_* and IDEMPOTENT_DUPLICATE.
 */
export declare function exitCodeFor(error: unknown): number;
/** Turn any thrown value into an MbxError, keeping its code (a raw SQLite busy error becomes STORE_BUSY). An MbxError passes through. */
export declare function toMbxError(error: unknown): MbxError;
/** Which held identity acts. Pass cli + session (both or neither) when several sessions share the caller, as with --cli/--session. */
export interface Selection {
    as?: string;
    cli?: string;
    session?: string;
}
export interface SendInput extends Selection {
    /** Absolute project folder or CLEO project id for task: recipients. */
    project?: string;
    to: string | string[];
    subject?: string;
    body?: string;
    kind?: Kind;
    replyTo?: string;
    needsReply?: boolean;
    urgent?: boolean;
    onBehalfOf?: string;
    refs?: string[];
    origin?: "agent" | "external";
    payload?: SendProvenanceScope["payload"];
    context?: string;
    sources?: string[];
    /** 1-100 characters: the same sender and key send once; a repeat answers with the original message. */
    idempotencyKey?: string;
    /** Ask for a receipt token under a lease (a lease-free send always gets one). */
    receiptToken?: boolean;
    /** T1198: the receipt token of this send ends after this many milliseconds (1 minute to 365 days). Asks for a token too. */
    receiptTokenTtlMs?: number;
    /** Allow mail for a mailbox that does not exist yet (CLI --new-mailbox). */
    newMailbox?: boolean;
    /** T1162: what the recipient mailbox is (CLI --mailbox-lifetime, --mailbox-role, --mailbox-task). Needs newMailbox and exactly
     *  one plain recipient on this host. Recorded with the message in one transaction under MbxNode.setMailboxKind's rules: a
     *  refused kind sends nothing. */
    mailbox?: {
        lifetime?: string;
        role?: string;
        task?: string;
    };
    /** Overall budget for the busy-store retry (default: busyDeadlineMs()); the daemon RPC passes the caller's deadline (T929).
     *  T938: a given budget is kept on the clock: SQLite waits at most BUSY_SLICE_MS per attempt, retried until the budget ends. */
    busyDeadlineMs?: number;
    /** Lease-free fallback sender when the caller holds no lease (the CLI passes its --as / session-name resolver). Defaults to input.as. */
    fallbackSender?: () => string;
}
export type SendResult = {
    duplicate: false;
    id: string;
    thread: string;
    ref: string;
    recipients: RecipientReceipt[];
    local: string[];
    remote: string[];
    warnings: string[];
    envelope: Envelope;
    provenance?: unknown;
    receipt_token?: string;
    unverified: boolean;
} | {
    duplicate: true;
    id: string;
    thread: string | null;
    ref: string;
    recipients: [];
    warnings: string[];
    receipt_token?: string;
    receipt_token_reissued?: boolean;
};
/**
 * The send path the CLI uses (TBD-SEND): lease, taint, idempotency, receipt token and busy retry, with the lease-free
 * unverified-sender fallback when no lease belongs to the caller. Throws MbxError-compatible errors ({ code }).
 */
/** The send path the CLI uses (see sendMessageImpl). Throws only MbxError. */
export declare function sendMessage(node: MbxNode, input: SendInput): SendResult;
/** One inbox entry: the same fields as agentmbx inbox --json. */
export interface InboxItem {
    id: string;
    ts: string;
    from: string;
    to: string[];
    subject: string;
    kind: string;
    thread: string;
    reply_to: string | null;
    /** Up to three task references from this message. Read the full message for project scope. */
    task_refs?: string[];
    needs_reply: boolean;
    refs: string[];
    state: string;
    trust: string;
}
/** The caller's inbox (read-only; needs the caller's current lease, like agentmbx inbox). */
/** The caller's inbox (see inboxImpl). Throws only MbxError. */
export declare function inbox(node: MbxNode, sel?: Selection & InboxOptions): InboxItem[];
export type ReadMode = "full" | "metadata" | "quarantine";
/** Read one message as the CLI read does: records the read and marks it read (T765). text is the framed full view; view is set for metadata/quarantine. */
/** Read one message (see readMessageImpl). Throws only MbxError. */
export declare function readMessage(node: MbxNode, id: string, sel?: Selection & {
    mode?: ReadMode;
}): {
    id: string;
    message: MessageRow;
    text: string | null;
    view: unknown;
};
/** Acknowledge messages; each id is tried on its own like agentmbx ack, so one failure does not hide the rest. */
/** Acknowledge messages (see ackMessagesImpl). Throws only MbxError. */
export declare function ackMessages(node: MbxNode, ids: string[], sel?: Selection & {
    note?: string;
    did?: string;
}): {
    acked: string[];
    failed: {
        id: string;
        code: string;
        message: string;
    }[];
    warning: string | null;
};
/** Identities on this host with holder, role, claimable and unread (read-only; same data as agentmbx identity list --json). */
/** Identities on this host (see identityListImpl). Throws only MbxError. */
export declare function identityList(home?: string, opts?: {
    project?: string;
    includeRetired?: boolean;
}): {
    host: string;
    schema_version: number;
    observed_at: string;
    advisory: boolean;
    project?: string | undefined;
    mailbox_lifetimes: readonly ["persistent", "ephemeral"];
    hidden: number;
    hidden_with_unread: number;
    hidden_retired: number;
    release_request_id?: boolean | undefined;
    release_proof?: {
        generation: string;
        seat_epoch: number;
    } | null | undefined;
    identities: import("./identity-status.ts").IdentityStatus[];
};
/** Ask the session's MCP holder to claim (name) or release its identity and wait up to waitMs (0-10000) for the receipt. */
/** Ask the session's MCP holder to claim or release (see identityControlImpl). Rejects only with MbxError. */
export declare function identityControl(node: MbxNode, action: "claim" | "release", sel: {
    cli: string;
    session: string;
    name?: string;
    waitMs?: number;
}): Promise<IdentityControlReceipt>;
export interface CoreStatus {
    version: string;
    host: string;
    home: string;
    host_fp: string;
    owner_fp: string | null;
    relay: string | null;
    relay_state: RelayState | null;
    unread?: number;
    agent?: string;
}
/** Host, relay and (with a selection) the caller's unread count. Read-only. */
/** Host, relay and unread count (see statusImpl). Throws only MbxError. */
export declare function status(node: MbxNode, sel?: Selection): CoreStatus;
/**
 * T791: the owner's whole fleet as this host last received it from the cloud: every enrolled device (a silent one is red,
 * not absent), its health, and its agents with their CLEO project keys. `source` is always "owner cloud fleet view" and
 * `age_seconds` says how old the copy is; null until this host has synced at contract 4. A view, never authority.
 */
export declare function fleet(node: MbxNode, now?: number): FleetRead | null;
/**
 * T827: link this host to a Cleo Nexus host enrolment (what `agentmbx nexus link` does; CLEO calls either after it enrols
 * this host's Ed25519 key). Only the public enrolment id and the API origin are stored. nexusStatus also returns the
 * host name and public keys CLEO enrols (ed25519_pub, x25519_pub, base64url).
 */
export declare function nexusLink(node: MbxNode, enrolmentId: string, apiUrl: string): NexusStatus;
export declare function nexusUnlink(node: MbxNode): boolean;
export declare function nexusStatus(node: MbxNode): NexusStatus;
export type NexusStatus = ReturnType<typeof nexusStatusImpl>;
/** Open the mailbox store with the CLI's busy retry (MBX_BUSY_DEADLINE_MS). home defaults to MBX_HOME or ~/.local/share/agentmbx. */
/** Open the mailbox store (see openNodeImpl). Throws only MbxError. */
export declare function openNode(opts?: {
    home?: string;
}): MbxNode;
/** A mailbox bound to one selection (as / cli / session). Close it when done; it holds the SQLite store open. */
export declare class Mailbox {
    readonly node: MbxNode;
    readonly selection: Selection;
    constructor(node: MbxNode, selection?: Selection);
    send(input: Omit<SendInput, keyof Selection> & Partial<Selection>): SendResult;
    inbox(opts?: InboxOptions): InboxItem[];
    /** Search visible subjects and bodies without reading or acknowledging messages. */
    search(query: string): {
        id: string;
        ts: string;
        from: string;
        subject: string;
        source?: string;
        source_origin?: string | null;
    }[];
    /** Newest visible metadata per task, scoped to a project key or folder. */
    searchTasks(tasks: readonly string[], project: string): {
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
    read(id: string, opts?: {
        mode?: ReadMode;
    }): {
        id: string;
        message: MessageRow;
        text: string | null;
        view: unknown;
    };
    ack(ids: string | string[], opts?: {
        note?: string;
        did?: string;
    }): {
        acked: string[];
        failed: {
            id: string;
            code: string;
            message: string;
        }[];
        warning: string | null;
    };
    status(): CoreStatus;
    identities(opts?: {
        project?: string;
        includeRetired?: boolean;
    }): {
        host: string;
        schema_version: number;
        observed_at: string;
        advisory: boolean;
        project?: string | undefined;
        mailbox_lifetimes: readonly ["persistent", "ephemeral"];
        hidden: number;
        hidden_with_unread: number;
        hidden_retired: number;
        release_request_id?: boolean | undefined;
        release_proof?: {
            generation: string;
            seat_epoch: number;
        } | null | undefined;
        identities: import("./identity-status.ts").IdentityStatus[];
    };
    claim(name?: string, waitMs?: number): Promise<IdentityControlReceipt>;
    release(waitMs?: number): Promise<IdentityControlReceipt>;
    close(): void;
}
/** Open a mailbox: openMailbox({ home, as, cli, session }). */
export declare function openMailbox(opts?: {
    home?: string;
} & Selection): Mailbox;
