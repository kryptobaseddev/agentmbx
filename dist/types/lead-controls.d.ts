import { type LeadState, type LivenessProbe, type ModeDecision } from "./lead-seat.ts";
import type { MbxNode } from "./node.ts";
import { type CutoverAuth } from "./project-inbox.ts";
import { type ProjectMailbox } from "./project-mailbox.ts";
/** The controls a lead (or the owner) sets through `lead control`. A subset of the one catalog, identical in every mode. */
export declare const SETTABLE_CONTROLS: readonly ["inbox.acceptance", "inbox.response-availability", "inbox.auto-response", "inbox.forward-target", "inbox.pileup-alerts"];
export type SettableControl = (typeof SETTABLE_CONTROLS)[number];
/** At most this many auto-responses per project per availability episode (each sender at most once). */
export declare const AUTO_RESPONSE_CAP = 20;
export interface ProjectControls {
    response_availability: "available" | "unavailable";
    auto_response: "on" | "off";
    forward_target: string | null;
    pileup_alerts: "on" | "off";
    /** Generation of this record (0: never changed); a plan names the generation it was made against. */
    gen: number;
    /** When response availability last changed (its episode starts there) and when auto-response was last turned on. */
    availability_since: string | null;
    auto_response_since: string | null;
    /** The plan that wrote this generation: re-applying it returns its outcome instead of a second change. */
    plan: string | null;
}
/** The project's control settings (defaults when never set). Read-only. */
export declare function readControls(node: MbxNode, key: string): ProjectControls;
export interface CatalogEntry {
    control: string;
    settable: boolean;
    value: string | null;
    approval: ModeDecision["approval"];
    notify: ModeDecision["notify"];
}
/** The one catalog as `project` runs it now: every control, its current value, and who approves it under the effective mode. */
export declare function controlCatalog(node: MbxNode, project: string, mode?: import("./lead-seat.ts").EffectiveMode): {
    mode: string;
    signed: boolean;
    controls: CatalogEntry[];
    protected: string[];
};
export interface ControlPlan {
    v: 1;
    type: "lead-control";
    id: string;
    project: string;
    key: string;
    control: Exclude<SettableControl, "inbox.acceptance">;
    before: string | null;
    after: string | null;
    guards: {
        epoch: number;
        head: string | null;
        mode_id: string | null;
        mode_gen: number;
        controls_gen: number;
    };
    iat: string;
    exp: string;
}
export interface ControlResult {
    id: string;
    control: string;
    before: string | null;
    after: string | null;
    outcome: string;
    notify: ModeDecision["notify"];
    by: string | null;
}
/**
 * Preview one control change (read-only): the plan an owner signs under strict, or the current lead applies under balanced/yolo,
 * with the mode decision. inbox.acceptance is not planned here: it is the T595 close/reopen cutover (planCutover).
 */
export declare function planControl(node: MbxNode, o: {
    project: string;
    control: string;
    value: string;
    now?: Date;
} & LivenessProbe): {
    plan: ControlPlan;
    decision: ModeDecision;
};
/** One line a person can approve. */
export declare const controlSummary: (p: ControlPlan) => string;
/**
 * Apply a control plan. Authority is the T595 path: the project's current lead inside its own held lease under a balanced/yolo
 * mode, or an owner signature over this exact plan (strict, unsigned mode, or by choice). Seat, mode and controls generation are
 * re-checked in the write transaction; anything that moved refuses it. Re-applying the plan that wrote the current generation
 * returns its outcome. Audited as lead.control with the actual actor; balanced changes reach the owner in the T596 digest.
 */
export declare function applyControl(node: MbxNode, plan: ControlPlan, auth: CutoverAuth, o?: {
    now?: Date;
} & LivenessProbe): ControlResult;
/** What a sender is told about a project office whose responses are paused (sender guidance; read and ACK stay truthful). */
export declare function responsesNote(node: MbxNode, key: string): string | null;
/**
 * T597: the deterministic auto-response of one project office (the T596 pass runs it for every office homed here). When
 * inbox.auto-response is on and the project is not answering (responses paused, or no live lead), each sender of new office
 * mail gets ONE template status per availability episode: the system actor (mbx@host), the project, why, the message id, and
 * that it is queued, not read. No LLM, no body or subject echo, no wake (status), never to a notice, bounce or another
 * auto-response, at most AUTO_RESPONSE_CAP per episode. Exactly once per (episode, sender) by marker and idempotency key.
 */
export declare function runAutoResponse(node: MbxNode, box: ProjectMailbox, s: LeadState, now: Date): string[];
