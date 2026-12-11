import type { MbxNode } from "./node.ts";
import { type IdentityStatus } from "./identity-status.ts";
export declare const PROBE_SUBJECT_PREFIX: "[mbx-probe]";
/** The exact reply marker the convention asks for; replies are matched on this or the prefix. */
export declare const PROBE_REPLY_MARKER: "probe ok";
export declare const PROBE_DEADLINE_DEFAULT_MS = 120000;
export declare const PROBE_POLL_MS = 1000;
export declare const PROBE_SCHEMA: "mbx.probe/v1";
export declare function probeSubject(at?: Date): string;
/** The convention contract, sent as the probe body and documented in skill/SKILL.md (§Autonomy
 *  probes). An agent answers autonomously: one `probe ok <wake line>` reply in the thread, then an
 *  ack. */
export declare function probeBody(): string;
export interface ProbeTarget {
    name: string;
    /** held: live holder; idle: live lease, quiet (shared-process) conversation. Both are live leases. */
    state: string;
    holder: {
        cli: string;
        session_id: string;
    } | null;
    reason: string;
}
/** Every live leased identity in the project, excluding the sender. Live = identity-status's
 *  held/idle states (its claim path uses the same identityAvailability computation).
 *
 *  T445: when `project` is set, historical identity_projects membership never suffices — a target
 *  must prove its LIVE holder currently works in the project (the holder session binding's cwd,
 *  via `holderProject`). `only` restricts to exact names; `exclude` drops exact names or globs
 *  (`*` and `?`). Filters apply in that order; skipped names simply never appear in the plan. */
export interface ProbePlanOptions {
    project?: string;
    only?: readonly string[];
    exclude?: readonly string[];
    holderProject?: (holder: {
        cli: string;
        session_id: string;
    }) => string | null;
    /** For tests: override the project key lookup. Defaults to `crossHostKey` (the CLEO id, else the git origin; T543). */
    projectKeyOf?: (project: string) => string | undefined;
}
/** Minimal glob for --exclude: `*` any run, `?` one char, everything else literal. */
export declare function globMatch(pattern: string, name: string): boolean;
/** True when a holder's session cwd is the project, inside it, or has the same project key: a second checkout of one CLEO
 *  project, or of one git origin (T445, T543). One rule
 *  for `planProbe` and the roster's `seen_here` (T496), so the two cannot drift. A missing cwd is not in the project. */
export declare function cwdInProject(rawCwd: string | null | undefined, project: string, keyOf?: (path: string) => string | undefined): boolean;
export declare function planProbe(identities: readonly IdentityStatus[], sender: string, options?: ProbePlanOptions): ProbeTarget[];
export interface SentProbe {
    id: string;
    thread: string;
    at: number;
}
export interface WakeObservation {
    outcome: string | null;
    via: string | null;
    receipt: string | null;
    /** Conversation session that can observe a watcher exit. Absent on dispatcher rows. */
    session: string | null;
    at: number | null;
}
export interface TargetObservation {
    wake: WakeObservation | null;
    readAt: number | null;
    ackedAt: number | null;
    ackNote: string | null;
    reply: {
        id: string;
        at: number;
    } | null;
}
export interface ProbeIO {
    host(): string;
    listTargets(): IdentityStatus[];
    /** The cwd of a holder's live session binding row, or null when it has none (T445). */
    holderProject?(holder: {
        cli: string;
        session_id: string;
    }): string | null;
    send(target: string): SentProbe;
    observe(target: string, sent: SentProbe): TargetObservation;
}
/** The real store-backed IO: targets via identity-status (the established read-only enumeration,
 *  with the project filter and caller scope), sends as kind=request with needs_reply, and
 *  observations read straight from the audit/deliveries/messages tables. Each send runs inside
 *  the sender's withHeld lease fence — the same fence `agentmbx send` uses — so the envelope is
 *  marked sender_verification "leased" and the probe measures the real wake-authority path; a
 *  sender whose lease is gone when a send lands throws and the target reports a send failure. */
export declare function storeProbeIO(node: MbxNode, o: {
    project?: string;
    sender: string;
    caller?: {
        cli: string;
        sessionId: string;
        pid?: number;
    };
}): ProbeIO;
export interface ProbeAgentReport {
    name: string;
    /** Planning state from identity-status (held/idle). Present even in --plan output. */
    state: string;
    holder: {
        cli: string;
        session_id: string;
    } | null;
    message_id: string;
    sent_at: string;
    wake: (WakeObservation & {
        latency_ms: number | null;
    }) | null;
    read: {
        at: string;
        latency_ms: number;
    } | null;
    ack: {
        at: string;
        note: string | null;
        latency_ms: number;
    } | null;
    reply: {
        id: string;
        at: string;
        latency_ms: number;
    } | null;
    /** How the answer arrived: an admitted idle wake, or in-turn (the session was
     *  mid-turn and saw the probe via its in-turn hook — no wake row). Null until
     *  a reply exists. */
    path: "idle-wake" | "in-turn" | null;
    ok: boolean;
    reason: string | null;
}
export interface ProbeReport {
    schema: typeof PROBE_SCHEMA;
    ok: boolean;
    host: string;
    project?: string;
    sender: string;
    deadline_ms: number;
    /** True when run with the strict gate (an admitted idle wake AND the reply). */
    require_idle_wake: boolean;
    started_at: string;
    finished_at: string;
    targets: ProbeAgentReport[];
    summary: {
        total: number;
        passed: number;
        failed: number;
    };
    reason: string | null;
}
/** A `via: watcher` admit counts as an idle wake only when the attempt names the conversation
 *  session that can observe the exit. Printing the hint is not that observation. An `mcp-*`
 *  lease token is not a conversation session. Other admitted vias are unchanged. */
export declare function watcherObservesExit(wake: WakeObservation | null): boolean;
/** Default gate: the convention reply arrived in the thread within the deadline — the agent
 *  answered autonomously whether it was woken while idle (`path: "idle-wake"`) or saw the probe
 *  mid-turn through its in-turn hook (`path: "in-turn"`, no wake row). With `requireIdleWake`
 *  (the T388 harness rows) the gate is the strict one: an admitted idle wake AND the reply.
 *  A watcher row without its observing session is not that idle wake. Read and ack are recorded
 *  either way, never gated. */
export declare function buildProbeReport(o: {
    plan: ProbeTarget[];
    sent: Map<string, SentProbe>;
    sendErrors?: Map<string, string>;
    observations: Map<string, TargetObservation>;
    startedAt: number;
    finishedAt: number;
    deadlineMs: number;
    host: string;
    project?: string;
    sender: string;
    requireIdleWake?: boolean;
    noTargetsReason?: string;
    /** --plan: targets were computed but nothing was sent, so no pass/fail reasons apply. */
    plannedOnly?: boolean;
}): ProbeReport;
export declare function runProbe(io: ProbeIO, o: {
    sender: string;
    project?: string;
    deadlineMs?: number;
    /** Restrict targets to these exact names (after the live-project check). */
    only?: readonly string[];
    /** Drop these names (exact or glob) after every other filter. */
    exclude?: readonly string[];
    /** Print the plan only: compute targets, send nothing, wait for nothing. */
    planOnly?: boolean;
    /** Strict gate (the T388 harness rows): an admitted idle wake AND the reply. Default is
     *  reply-only — an agent answering mid-turn through its in-turn hook passes as "in-turn". */
    requireIdleWake?: boolean;
    /** Injectable clock/sleep so tests run the no-wake/no-reply paths without real time. */
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    pollMs?: number;
}): Promise<ProbeReport>;
