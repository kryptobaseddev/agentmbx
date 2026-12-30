import { DatabaseSync } from "node:sqlite";
import type { Store } from "./store.ts";
import { type IdentityTakeoverApproval } from "./identity-takeover.ts";
export type IdentityControlDescriptor = {
    v: 1;
    cli: string;
    session_id: string;
    lease_session_id: string;
    control_key: string;
    mcp_pid: number;
    mcp_start: string;
    parent_pid: number;
    parent_start: string;
    agent: string;
    generation: string | null;
};
export type IdentityControlRequest = {
    v: 1;
    id: string;
    action: "claim" | "release" | "takeover";
    name?: string | undefined;
    role?: string | undefined;
    expected_epoch?: number | undefined;
    expected_generation?: string | undefined;
    approval?: IdentityTakeoverApproval | undefined;
    target: IdentityControlDescriptor;
    requester_pid: number;
    requester_start: string;
    created_at: number;
    expires_at: number;
    status: "pending";
};
export type IdentityControlReceipt = Omit<IdentityControlRequest, "status"> & {
    status: "pending" | "completed" | "failed";
    completed_at?: number;
    result?: unknown;
    error?: string;
};
export declare const identityControlKey: (cli: string, sessionId: string) => string;
export declare const identityRequestKey: (id: string) => string;
export declare const identityGeneration: (token?: string) => string | null;
/** T1075: an automatic resume refused because another conversation's durable id is the one a mailbox's binding records. */
export declare const HELD_BY_RESUMED = "MAILBOX_HELD_BY_RESUMED_CONVERSATION";
export type RecordedConversation = {
    cli: string;
    session_id: string;
};
/**
 * T1075: the conversation a mailbox's lease records (live, crashed or retired), by its durable id, while that conversation
 * still remembers the mailbox (`name:<cli>:<sid>`; an explicit release or takeover deletes that binding). A lease taken
 * under a provisional `mcp-*` id names its conversation through the one real session row bound with the lease's key.
 * Null when there is no lease, the conversation forgot the mailbox, or a provisional lease names no single real id:
 * nothing then is recorded, and nothing is guessed.
 */
export declare function recordedConversation(store: Store, name: string, exempt?: {
    cli: string;
    sid: string;
}): RecordedConversation | null;
/** T1075: the other conversation an automatic resume of `name` by (cli, sid) must leave the mailbox to, or null when it may resume. */
export declare function heldByResumedConversation(store: Store, name: string, cli: string, sid: string, rootSid?: string): RecordedConversation | null;
export declare const heldByResumedMessage: (name: string, rec: RecordedConversation) => string;
/** T1033. One local record per name, written only when a new lease is minted. */
export declare function rememberIdentityClaim(store: Store, name: string, token: string, cli: string, session: string, project: string, epoch: number): void;
/** Read the original issue, never today's seat. A missing or displaced binding has no release proof. The token names the lease.
 *  Its session may have moved since: a mailbox is often claimed before the harness has named its session (T1185). */
export declare function identityClaim(db: DatabaseSync, name: string, token: string, cli: string, project: string): {
    generation: string;
    seat_epoch: number;
} | null;
export declare function publishIdentityControl(store: Store, descriptor: IdentityControlDescriptor): void;
export declare function findIdentityControl(store: Store, cli: string, sessionId: string): IdentityControlDescriptor;
/** T967: a shell of an agy conversation that no tool call named asks its process's MCP transport for the conversation's own
 *  State (its own key and lease, as a tool call with its conversation id would create). The transport re-proves the requester. */
export type AgyAdoption = {
    v: 1;
    session_id: string;
    control_key: string;
    requester_pid: number;
    requester_start: string;
    expires_at: number;
};
export declare const agyAdoptionKey: (sessionId: string) => string;
/** This transport's requests. Expired or malformed rows of any transport (a dead transport never reads its own) are swept first,
 *  and the limit applies after the transport filter, so leftovers can never hide a live request. */
export declare function pendingAgyAdoptions(store: Store, controlKey: string, now?: number): AgyAdoption[];
export declare const requestAgyAdoption: (store: Store, a: AgyAdoption) => void;
export declare function listIdentityControls(store: Store): IdentityControlDescriptor[];
export declare function identityControlAliases(store: Store, controlKey: string): IdentityControlDescriptor[];
export declare function removeIdentityControl(store: Store, controlKey: string): void;
/**
 * valid: proven. invalid: a definite refusal (a process is gone or reborn, or the ancestry provably misses the provider).
 * unknown: the evidence could not be read (ps failed or timed out); retry it, never treat it as either answer (T340).
 */
export type CallerVerdict = "valid" | "invalid" | "unknown";
export interface CallerProof {
    at: number;
    valid: boolean;
    state: CallerVerdict;
}
/** All process inspection precedes the operation's transaction. Missing proof never authorizes it. */
/** reuseTable (T929): only the first, selecting proof of a lease check passes it; every re-check, request and holder proof reads fresh. */
export declare function inspectIdentityControlCaller(target: IdentityControlDescriptor, requesterPid: number, requesterStart: string, reuseTable?: boolean): CallerProof;
export declare function submitIdentityControl(store: Store, target: IdentityControlDescriptor, action: "claim" | "release" | "takeover", name?: string, approval?: IdentityTakeoverApproval, role?: string, expectedEpoch?: number, expectedGeneration?: string, requestId?: string): IdentityControlRequest;
export declare function pendingIdentityControls(store: Store, controlKey: string): IdentityControlRequest[];
/** Mutation and receipt share a transaction; failed callbacks roll back before the failure receipt. */
export declare function consumeIdentityControl(store: Store, request: IdentityControlRequest, current: IdentityControlDescriptor, proof: {
    at: number;
    valid: boolean;
}, operation: () => unknown, rollbackState: () => void): IdentityControlReceipt | null;
export declare function identityControlReceipt(store: Store, id: string): IdentityControlReceipt | null;
export declare function readIdentityControlReceipt(home: string, id: string): IdentityControlReceipt | null;
/** Settle an abandoned request only after excluding an in-flight writer. Never execute it. */
export declare function resolveIdentityControlReceipt(home: string, id: string): IdentityControlReceipt | null;
