import type { MbxNode } from "./node.ts";
import type { Store } from "./store.ts";
export declare const handoffKey: (name: string) => string;
export declare const HANDOFF_NOTE_MAX = 4000;
/** T652: the schema bound is wider than the note limit, so an over-long note reaches cleanNote and is told how much to cut. */
export declare const HANDOFF_NOTE_INPUT_MAX = 64000;
export declare const HANDOFF_REFS_MAX = 20;
export declare const HANDOFF_RETENTION_MS: number;
export declare const HANDOFF_CONTEXT_THREADS = 20;
export interface HandoffNote {
    v: 1;
    note: string;
    task_refs: string[];
    msg_refs: string[];
    saved_at: number;
    by: string;
}
export type HandoffRead = {
    note: HandoffNote;
    reason: null;
} | {
    note: null;
    reason: "none" | "expired" | "malformed";
};
export interface HandoffInput {
    note?: string;
    task_refs?: string[];
    msg_refs?: string[];
}
export interface HandoffDraft {
    note: string;
    task_refs: string[];
    msg_refs: string[];
    dropped: {
        task_refs: string[];
        msg_refs: string[];
    };
}
/** The saved note, or why there is none. A record that is not exactly this shape is dropped whole, never read in part (R10). */
export declare function readHandoff(store: Store, name: string, now?: number): HandoffRead;
/** Redaction is explicit and bounded: NFC, control characters other than tab and newline removed, and a note over the limit
 *  refused rather than truncated (R4). */
export declare function cleanNote(text: string): string;
/** Validate a note to save. Refs that are malformed or that this identity cannot see are refused, so a ref is never a guess. */
export declare function validateHandoff(node: MbxNode, name: string, input: HandoffInput): HandoffDraft;
/** Replace the one note (R5). The caller holds the identity's write lease; a failure inside its transaction keeps the old note. */
export declare function saveHandoff(store: Store, name: string, draft: HandoffDraft, by: string, now?: number): HandoffNote;
/** Rename moves the note with the registration, next to moveCatchup; release, retire and forward leave it (R6). */
export declare function moveHandoff(store: Store, from: string, to: string): void;
/** One line for whoami and the claim result (R7): a note exists, how many refs, and when it was saved. Never the text. */
export declare function handoffPointer(store: Store, name: string): {
    saved_at: string;
    task_refs: number;
    msg_refs: number;
    read: string;
} | null;
/** How to save a note; named wherever a missing note is reported (T833). */
export declare const HANDOFF_SAVE_HINT = "mbx_handoff {action:\"save\", note, task_refs, msg_refs}, or mbx_identity {action:\"release\", note}";
/** This identity's open threads (unacked mail), counted by thread. */
export declare function openThreadCount(store: Store, name: string): number;
/** T833: why there is no note, beside a null handoff_note on claim and whoami, so a successor knows the triage is missing
 *  rather than reading null as "nothing to hand over". Null when a note exists. */
export declare function handoffAbsence(store: Store, name: string): {
    reason: "none" | "expired" | "malformed";
    open_threads: number;
    save: string;
} | null;
/** The note as mbx_handoff returns it: every ref with how to re-verify it, never a status. */
export declare function presentHandoff(read: HandoffRead): {
    note: null;
    reason: "expired" | "malformed" | "none";
    saved_at?: undefined;
    expires_at?: undefined;
    task_refs?: undefined;
    msg_refs?: undefined;
} | {
    reason?: undefined;
    note: string;
    saved_at: string;
    expires_at: string;
    task_refs: {
        id: string;
        verify: string;
    }[];
    msg_refs: {
        id: string;
        verify: string;
    }[];
};
/**
 * Context computed now from this identity's own mailbox (R1-R3), stored nowhere: open threads newest-first (bounded), each with
 * both ends of its unacked range so a resume session can page it from either side, plus counts and the catch-up position.
 * Subjects are the only free text (bounded at send). No bodies, envelopes, policies, tokens or provider reasoning.
 */
export declare function handoffContext(node: MbxNode, name: string): {
    open_threads: number;
    threads: {
        task_refs?: string[];
        thread: string;
        subject: string;
        from: string;
        unacked: number;
        oldest_unacked_id: string;
        newest_unacked_id: string;
        last_activity: string;
        needs_reply: boolean;
    }[];
    unread: number;
    missed: number;
    catchup_position: number | null;
};
