import { type EffectiveLead } from "./lead-record.ts";
import type { MbxNode } from "./node.ts";
import type { Store } from "./store.ts";
export { isSlotName, slotFor } from "./project-slot.ts";
export interface ProjectMailbox {
    /** resolveProject(folder).key: the CLEO project id, else the folder path. Never changes. */
    key: string;
    slot: string;
    /** The bare name senders use. Null when the folder name is not a usable mailbox name or another project owns it. */
    alias: string | null;
    /** The host that ran the first `lead set` for this key. Immutable (D2). */
    home_host: string;
    source: "cleo" | "folder";
    /** The folder the mailbox was allocated from. Local display only, never transmitted. */
    folder: string | null;
    created_at: string;
}
export declare const projectMailboxByKey: (store: Pick<Store, "db">, key: string) => ProjectMailbox | undefined;
export declare const projectMailboxBySlot: (store: Pick<Store, "db">, slot: string) => ProjectMailbox | undefined;
export declare const projectMailboxByAlias: (store: Store, alias: string) => ProjectMailbox | undefined;
/** True for an allocated slot. The syntactic shape alone (`isSlotName`) is what guards use; this is the registry's word. */
export declare const isAllocatedSlot: (store: Store, name: string) => boolean;
/**
 * Names register and claim must refuse (T492 calls this): any slot-shaped name, and the bare name of an allocated project mailbox.
 * Existing mailboxes of that name stay readable; this only decides whether a NEW claim or registration may take it.
 */
export declare function reservedByProjectMailbox(store: Store, name: string): boolean;
/** The bare name a folder's project would answer to: its project root's basename, lowercased to a mailbox name. */
export declare function aliasFor(folder: string, root: string | null): string | null;
export interface Allocation {
    mailbox: ProjectMailbox;
    created: boolean;
    warnings: string[];
}
/**
 * Create the project mailbox for the project `folder` belongs to, once. Idempotent: a second call (or a call from another
 * checkout of the same CLEO project) returns the existing row and never moves its home host or alias. Collisions fail visibly.
 */
export declare function allocateProjectMailbox(node: MbxNode, folder: string, now?: Date): Allocation;
export interface RewrittenRecipients {
    to: string[];
    notes: string[];
}
/**
 * Replace a bare project name (or name@this-host) with the project's slot BEFORE the envelope is signed, so the signed bytes name the
 * destination that is actually used, and ahead of ordinary alias resolution: a legacy `agentmbx -> agentmbx-lead` alias must not
 * divert project mail into a personal inbox. Anything that is not an allocated alias passes through untouched; a prebuilt,
 * already-signed envelope is never passed here. Two spellings of one project collapse to one recipient.
 */
export declare function rewriteProjectAliases(node: MbxNode, to: string[], project?: string, replySender?: string | null): RewrittenRecipients;
/**
 * The project keys a mailbox name belongs to. A project mailbox slot belongs to its own project. A persona belongs to the projects
 * in its identity_projects bindings (T515: the explicit membership, never a cwd or a folder name): the CLEO id stored with the
 * binding, else the folder, which is then the key (resolveProject, T543). Empty for a name bound to nothing.
 */
export declare function projectKeysOf(store: Pick<Store, "db">, name: string): string[];
export interface ProjectReader {
    mailbox: ProjectMailbox;
    lead: EffectiveLead | null;
}
/**
 * The agent that leads the project mailbox `slot` on this host right now, or null: no such mailbox, no lead, a lead designated for
 * another host, an expired or a revoked record. The wake dispatcher keys project mail to this agent (T557); it is the same lookup
 * `projectReader` and `projectsLedBy` end in, so who is woken and who may read can never disagree.
 */
export declare const leadAgentOf: (node: MbxNode, slot: string, now?: Date) => string | null;
/**
 * The project mailbox for `slot` and the lead who may read it right now: the owner-signed, unrevoked, unexpired lead record for
 * the project's key, designated on THIS host (a lead elsewhere cannot read the home mailbox, T552). Null for a name that is not
 * an allocated slot. Re-verified on every call; a role label, a folder or a lead record alone is not read access to anything.
 */
export declare function projectReader(node: MbxNode, slot: string, now?: Date): ProjectReader | null;
/**
 * The project mailboxes whose current lead on this host is `agent`: owner-signed, unrevoked, unexpired, designated here. Database
 * reads only (it runs inside the caller's lease operation). A role label, a folder or an old lead record is not in this list.
 */
export declare const projectsLedBy: (node: MbxNode, agent: string, now?: Date) => ProjectMailbox[];
/**
 * `projectsLedBy` with the lead record that makes `agent` the lead of each project, for an action that must name the record it acted
 * on (T495). The one lookup behind reading, waking and moving project mail, so the three can never disagree about who leads.
 */
export declare function leadingReaders(node: MbxNode, agent: string, now?: Date): (ProjectReader & {
    lead: EffectiveLead;
})[];
/** A project mailbox whose mail a session must be told about, with the name a notice uses for it. */
export interface NoticeBox {
    slot: string;
    label: string;
}
/**
 * The project mailboxes whose mail a session of `agent` must hear about beside its own (T1166): the ones it leads on this host
 * right now, from the lookup that decides who reads and who is woken (`leadingReaders`). So a new lead hears about the waiting mail
 * at once and the one it replaced hears nothing more. Database reads only, no process probe; empty for an agent that leads nothing.
 * Hooks call this on every prompt, tool call and stop of every agent, so an agent no lead record names pays one statement: the
 * verified lookup (three statements and a signature check per project mailbox on this host) runs only for a named one.
 */
export declare function projectNoticeBoxes(node: MbxNode, agent: string, now?: Date): NoticeBox[];
/** A project mailbox named by its bare name, its slot or its key. */
export declare function resolveProjectMailbox(store: Store, ref: string): ProjectMailbox | undefined;
/** How a person should read a slot: the bare name when it has one, otherwise the key's source. */
export declare const projectLabel: (m: ProjectMailbox) => string;
