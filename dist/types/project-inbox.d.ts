import { type LivenessProbe, type ModeDecision } from "./lead-seat.ts";
import type { MbxNode } from "./node.ts";
import { type ProjectMailbox } from "./project-mailbox.ts";
export declare const DISPOSITIONS: readonly ["keep", "transfer", "forward-retire", "close", "reopen"];
export declare const MEMBERSHIP_OPS: readonly ["member-add", "member-remove"];
export type CutoverOp = (typeof DISPOSITIONS)[number] | (typeof MEMBERSHIP_OPS)[number];
/** How long an owner signature over a plan stays usable. */
export declare const CUTOVER_APPROVAL_MS: number;
/** The kv marker that makes route() refuse new mail to a closed mailbox. */
export declare const closedKey: (name: string) => string;
export interface CutoverGuards {
    /** The lead seat epoch and head record id the plan was made against (suffixed :revoked or :expired for a terminal head). */
    epoch: number;
    head: string | null;
    /** The effective mode record and its generation. */
    mode_id: string | null;
    mode_gen: number;
    /** sha256 of the source's lease token (never the token), null when no lease row exists. */
    source_lease: string | null;
}
export interface CutoverPreview {
    source_projects: string[];
    dest_projects: string[] | null;
    members: string[];
    pending: number;
    settled: number;
    outside_ledger: number;
    liveness: string;
    liveness_reason: string;
    /** Why the operation cannot run as planned; empty when it can. */
    blocked: string[];
}
/** The plan: what an owner signs under strict, and what the journal binds every step to. */
export interface CutoverPlan {
    v: 1;
    type: "project-cutover";
    id: string;
    project: string;
    key: string;
    op: CutoverOp;
    source: string;
    dest: string | null;
    control: "inbox.disposition" | "project.membership";
    guards: CutoverGuards;
    preview: CutoverPreview;
    iat: string;
    exp: string;
}
/** mode: the project's current lead acts under the signed mode. owner: an owner signature over the exact plan. home: the home
 *  host's own escalation pass (T596 reassign rung) acts under the signed mode, like T594 succession; no persona, no owner key. */
export type CutoverAuth = {
    kind: "mode";
    caller: string;
} | {
    kind: "owner";
    sig: string;
} | {
    kind: "home";
};
export type CutoverStep = "prepared" | "committed" | "finalized" | "aborted";
export interface CutoverJournal {
    plan: CutoverPlan;
    step: CutoverStep;
    authority: {
        kind: "mode" | "owner";
        caller: string | null;
        caller_lease: string | null;
        notify: ModeDecision["notify"];
    };
    moved: string[];
    outcome: string | null;
    updated_at: string;
}
export interface CutoverResult {
    id: string;
    op: CutoverOp;
    step: CutoverStep;
    outcome: string;
    moved: string[];
    notify: ModeDecision["notify"] | null;
}
/** The explicit members of project `key` (identity_projects bindings). */
export declare const membersOf: (node: MbxNode, key: string) => string[];
/** The office this host may manage for `project`: its project mailbox, homed here (one home writer, never a remote move). */
export declare function officeOf(node: MbxNode, project: string): {
    key: string;
    box: ProjectMailbox;
};
/** The current guards of `key`: seat epoch and head, mode generation, the source's lease generation. */
export declare function guardsNow(node: MbxNode, project: string, key: string, source: string, now: Date, probe: LivenessProbe): CutoverGuards;
/** A destination name as the plan will use it: this project's bare alias means its office slot. */
export declare function destOf(node: MbxNode, box: ProjectMailbox, dest: string): string;
/**
 * Preview one operation: the plan an owner would sign (strict) or the current lead would apply (balanced/yolo), with the mode
 * decision. Read-only. `preview.blocked` lists every boundary that refuses it as planned.
 */
export declare function planCutover(node: MbxNode, o: {
    project: string;
    op: CutoverOp;
    source: string;
    dest?: string;
    now?: Date;
} & LivenessProbe): {
    plan: CutoverPlan;
    decision: ModeDecision;
};
/** One line a person can approve: what moves, from where, to where, under which head and mode. */
export declare function cutoverSummary(p: CutoverPlan): string;
export declare const readCutover: (node: MbxNode, id: string) => CutoverJournal | null;
/** The journal of one project (newest first), or of every project. */
export declare function cutoverJournal(node: MbxNode, key?: string): CutoverJournal[];
/** The fields every mode-gated lead plan carries (T595 cutovers, T597 lead controls): what an owner signs and the mode gates. */
export interface GatedPlan {
    id: string;
    project: string;
    key: string;
    control: string;
    iat: string;
    exp: string;
}
/** Who may run `plan` now. Throws CUTOVER_AUTH / CUTOVER_MODE_DENIED; returns the authority to journal. */
export declare function authorize(node: MbxNode, plan: GatedPlan, auth: CutoverAuth, now: Date): CutoverJournal["authority"];
/** Test seam: stop after a step's transaction committed, as a crash would. */
export type CrashPoint = "prepared" | "committed";
/**
 * Apply (or continue) a plan. Prepare checks authority, guards and boundaries and writes the journal; commit re-checks all of it
 * inside the transaction that does the work; finalize retires and audits. Idempotent per plan id: a finished plan returns its
 * recorded outcome, an unfinished one continues from its journal step. A refusal at prepare or commit aborts with nothing moved.
 */
export declare function applyCutover(node: MbxNode, plan: CutoverPlan, auth: CutoverAuth, o?: {
    now?: Date;
    crashAfter?: CrashPoint;
} & LivenessProbe): CutoverResult;
/** Continue an unfinished cutover by id, under fresh authority. */
export declare function resumeCutover(node: MbxNode, id: string, auth: CutoverAuth, o?: {
    now?: Date;
} & LivenessProbe): CutoverResult;
/**
 * The facade promotion default (T594): the appointed persona keeps its lease and inbox. Records a finalized keep in the journal
 * and the audit, authorized by the same mode decision that appointed it. Nothing moves.
 */
export declare function recordPromotionKeep(node: MbxNode, o: {
    project: string;
    key: string;
    agent: string;
    epoch: number;
    head: string;
    notify: ModeDecision["notify"];
    now: Date;
}): void;
