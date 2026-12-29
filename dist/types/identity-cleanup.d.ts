import { z } from "zod";
import { type IdentityLease, type ProcessEvidence } from "./identity-leases.ts";
import { type MbxNode } from "./node.ts";
import { type Store } from "./store.ts";
type CleanupReadContext = {
    store: Pick<Store, "db">;
    host: string;
};
type PruneContext = {
    store: Pick<Store, "db" | "get">;
    host: string;
};
export interface BasenameMigrationPlan {
    project: string;
    key: string;
    source: string | null;
    target: string | null;
    ids: string[];
    preserved: number;
    aliasCorrect: boolean;
    reason: string | null;
}
/** Pure candidate assessment shared by the read-only preview and guarded apply. No authority is granted by a preview. */
export declare function basenameMigrationPlan(node: CleanupReadContext, project: string, now?: number): BasenameMigrationPlan;
/** Preview one basename migration without opening a writable node. */
export declare function readBasenameMigrationPlan(home: string, project: string): BasenameMigrationPlan;
/** Lead-only migration under its existing write lease; use the shared mover, never bootstrap a second route. */
export declare function migrateBasename(node: MbxNode, caller: string, project: string, now?: Date): {
    source: string;
    target: string;
    project: string;
    moved: number;
    ids: string[];
    preserved: number;
};
export declare const retiredKey: (name: string) => string;
/** Whether this local name has a retirement marker. */
export declare const isRetired: (node: PruneContext, name: string) => boolean;
/** Where a pruned mailbox's unread mail goes: its project's mailbox (T495). */
export interface PruneForward {
    slot: string;
    label: string;
    unread: number;
}
export interface PruneRow {
    name: string;
    reason: string;
    messages: number;
    last_activity: string | null;
    forward?: PruneForward;
}
/** A mailbox's delivery counts, lease and last activity (deliveries, mail it sent, agents.last_seen, lease heartbeat or release). */
export declare function mailboxActivity(node: CleanupReadContext, name: string): {
    stats: {
        total: number;
        unread: number;
        unacked: number;
        at: string | null;
    };
    lease: IdentityLease | undefined;
    last: number | null;
};
/** The same local lead appointments protect mail here and in the identity inventory. */
export declare function protectedLeadNames(node: CleanupReadContext): Set<string>;
declare const planSchema: z.ZodObject<{
    host: z.ZodString;
    days: z.ZodNumber;
    projects: z.ZodArray<z.ZodObject<{
        key: z.ZodNullable<z.ZodString>;
        label: z.ZodString;
        rows: z.ZodArray<z.ZodObject<{
            name: z.ZodString;
            decision: z.ZodEnum<{
                ephemeral: "ephemeral";
                keep: "keep";
                retire: "retire";
            }>;
            last_activity: z.ZodNullable<z.ZodISODateTime>;
            reason: z.ZodString;
            facts: z.ZodString;
            unread: z.ZodNumber;
            notices: z.ZodNumber;
            would_move: z.ZodNumber;
        }, z.core.$strict>>;
    }, z.core.$strict>>;
}, z.core.$strict>;
type Plan = z.infer<typeof planSchema>;
type PruneOptions = {
    days?: number;
    now?: number;
    inspect?: (pid: number) => ProcessEvidence;
};
/** The original generated-name prune stays opt-in and accepts only in-process candidates. */
export declare function pruneCandidates(node: PruneContext | string, o?: PruneOptions): {
    retire: PruneRow[];
    kept: PruneRow[];
};
/** Review all local mailboxes by project without initializing a store. */
export declare function readPrunePlan(home: string, days: number): Plan;
/**
 * Retire a mailbox: it leaves listings, routing and suggestions, and its stale bindings and name memories go. Its messages
 * and delivery history stay (replay and audit still see them); claiming the name later brings it back.
 */
export declare function retireMailbox(node: MbxNode, name: string, by: string): void;
/** Apply only the generated names this process scanned. A stale candidate still aborts the legacy operation. */
export declare function applyPrune(node: MbxNode, rows: PruneRow[], by: string, run?: `${string}-${string}-${string}-${string}-${string}`): {
    retired: number;
    forwarded: number;
};
/** Validate the entire edited file before writing. Only the decision is input, never a destination or an exemption. */
export declare function applyPrunePlan(node: MbxNode, file: unknown, run?: string): {
    run: string;
    retired: number;
    ephemeral: number;
    forwarded: number;
    skipped: {
        name: string;
        reason: string;
    }[];
};
/** The recorded runs, newest first: what --undo can bring back. */
export declare function pruneRuns(node: MbxNode): {
    run: string;
    at: string;
    retired: number;
    ephemeral: number;
    undone: number;
}[];
/** Restore one mailbox or a run. Never overwrite a reclaimed name, new routing or mail already handled at the office. */
export declare function undoPrune(node: MbxNode, run: string, mailbox?: string): {
    run: string;
    restored: string[];
    returned: number;
    skipped: string[];
    left: {
        name: string;
        id: string;
        reason: string;
    }[];
};
/** Un-retire a name that a session explicitly claims or registers again. */
export declare function reviveMailbox(node: MbxNode, name: string): void;
declare const forwardSchema: z.ZodObject<{
    v: z.ZodLiteral<1>;
    type: z.ZodLiteral<"identity-forward">;
    id: z.ZodString;
    owner_fp: z.ZodString;
    host: z.ZodString;
    host_fp: z.ZodString;
    from: z.ZodString;
    to: z.ZodString;
    unread: z.ZodNumber;
    issued_at: z.ZodNumber;
    expires_at: z.ZodNumber;
}, z.core.$strict>;
export type ForwardPayload = z.infer<typeof forwardSchema>;
/** What the owner signs to move `from`'s unread mail to `to` (and route `from` to `to` from then on). */
export declare function buildForward(node: MbxNode, from: string, to: string, now?: number): ForwardPayload;
/** Who allowed an unread-mail move (T495). The audit row names it, so every path is attributable. */
export type ForwardAuthority = "owner" | "lead" | "prune" | "mode";
export interface MoveOptions {
    authority: ForwardAuthority;
    /** The project key a lead or prune move is scoped to. */
    project?: string;
    /** The lead record that authorised a lead move. */
    lead?: {
        agent: string;
        record: string;
    };
    /** Audit fields that belong to one path only (the owner's signature). */
    extra?: Record<string, unknown>;
    /** T494 preserves read and acknowledged copies and records every migrated copy. */
    basenameMigration?: boolean;
    /** Keep pre-existing target copies separate and mark new ones for exact undo. */
    prune?: {
        at: string;
        only?: string[];
    };
    /** T595: false leaves `from`'s routing alone (a transfer moves the mail, not the name). */
    route?: boolean;
}
/**
 * Move `from`'s unread deliveries to `to` (acked history stays, the SAME message ids are re-delivered, nothing is re-signed) and
 * route `from` to `to` from then on. A project mailbox is never aliased to a persona: later project mail must keep going to the
 * project mailbox. The one place that moves unread mail, whoever authorised it; the caller proves the authority and runs this inside
 * its own transaction. Returns the moved ids so the caller can say what moved.
 *
 * T913: every moved copy is recorded as imported backlog (`owner-transferred` under the owner's authority, else `forwarded`) with
 * the mailbox it originally came from, so it never wakes the target or counts as new work, and stays listed, searchable and
 * readable in its own state. A pre-existing target copy keeps its state and source. Reversible pruning leaves both copies in place.
 * Nothing is acked and no state is reset. The audit row counts and hashes every id, so a backlog of any size is attributable.
 */
export declare function moveUnread(node: MbxNode, from: string, to: string, o: MoveOptions): {
    moved: number;
    ids: string[];
    deduplicated: number;
};
/** Apply an owner-signed forward: unread mail moves (acked history stays), and `from` routes to `to` from now on. */
export declare function applyForward(node: MbxNode, approval: {
    payload: ForwardPayload;
    sig: string;
}, now?: number): {
    moved: number;
};
export type LeadForwardAuth = {
    ok: true;
    project: string;
    label: string;
    record: string;
} | {
    ok: false;
    reason: string;
};
/**
 * May `caller` move `from`'s unread mail to `to` WITHOUT the owner's signature? Only when every one of these holds, and a failure
 * means the owner-signed path, never a quieter allowance:
 *  1. the call runs inside `caller`'s own held WRITE lease (a name typed at a shell proves nothing);
 *  2. `caller` is the CURRENT lead of a project on THIS host: the owner-signed, unrevoked, unexpired lead record, through the same
 *     lookup that decides who may read and who is woken (leadingReaders). A role label, a folder or a cwd is never consulted;
 *  3. BOTH mailboxes belong to that one project's key: its project mailbox, or a persona whose project bindings are non-empty and
 *     ALL map to that key (a persona that also works elsewhere stays owner-only);
 *  4. the two differ, are not both project mailboxes, the target is a mailbox on this host, and no live session holds the source.
 * It is a pure read; the move itself is `leadForward`, which runs this again inside the same transaction.
 */
export declare function authorizeLeadForward(node: MbxNode, caller: string, from: string, to: string, now?: Date): LeadForwardAuth;
export type LeadForward = {
    ok: true;
    moved: number;
    ids: string[];
    project: string;
    label: string;
} | {
    ok: false;
    reason: string;
};
/**
 * The project lead moves unread mail between mailboxes of its own project. The authority is re-checked inside the transaction that
 * moves the mail, so a lead replaced, revoked or expired between the check and the move moves nothing. A refusal is audited
 * (`identity.forward_refused`) and returned, never thrown: the caller then asks for the owner's signature instead.
 */
export declare function leadForward(node: MbxNode, caller: string, from: string, to: string, now?: Date): LeadForward;
export {};
