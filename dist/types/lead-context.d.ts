import { type LivenessProbe } from "./lead-seat.ts";
import type { MbxNode } from "./node.ts";
export declare const CONTEXT_ORDER: readonly ["identity", "cleo", "decisions", "digest", "threads", "receipts", "handoff"];
/** The passive CLEO read gets at most this long, and its projection kept to this many tasks. */
export declare const CLEO_TIMEOUT_MS = 8000;
export declare const CLEO_TASKS = 10;
export type CleoRun = (args: string[], o: {
    cwd: string;
    timeoutMs: number;
}) => {
    status: "ok" | "missing" | "timeout" | "error";
    stdout?: string;
    error?: string;
};
/** The real cleo CLI, bounded: a missing binary, a timeout or a failure is reported, never thrown. */
export declare const runCleo: CleoRun;
export interface CleoResume {
    status: "ok" | "missing" | "timeout" | "error" | "not-run";
    command: string;
    summary?: unknown;
    /** Up to CLEO_TASKS tasks: id, title, state class, claim holder, linked PRs. */
    tasks?: {
        id: string;
        title: string;
        state: string;
        claimed_by: string | null;
        prs: unknown;
    }[];
    note: string;
}
/** Never run cleo resume here: even offline it can end sessions and release claims. */
export declare function cleoResume(cwd: string, run?: CleoRun | null, timeoutMs?: number): CleoResume;
/**
 * The rebuild context of `agent` for `project`, MBX parts only (cleo.resume is not-run: fill it with cleoResume outside any
 * store transaction). Must run inside `agent`'s own held lease: the office threads are listed only when it leads the project here.
 * Read-only: no write, no ACK, no read mark.
 */
export declare function leadContext(node: MbxNode, o: {
    project: string;
    agent: string;
    now?: Date;
} & LivenessProbe): {
    v: 1;
    project: string;
    key: string;
    generated_at: string;
    order: ("cleo" | "decisions" | "digest" | "handoff" | "identity" | "receipts" | "threads")[];
    identity: {
        agent: string;
        host: string;
        is_head: boolean;
        seat: {
            state: import("./lead-seat.ts").LeadSeatState;
            epoch: number;
            evidence: import("./lead-seat.ts").StaleEvidence | null;
            head: {
                agent: string;
                host: string;
                id: string;
                authority: "mode" | "owner";
                exp: string;
            } | null;
        };
        mode: {
            mode: "balanced" | "strict" | "yolo";
            source: "default" | "global" | "project";
            signed: boolean;
            generation: number;
        };
        office: {
            slot: string;
            label: string;
            home: string;
        } | null;
    };
    cleo: {
        resume: CleoResume;
        commands: string[];
    };
    decisions: {
        commands: string[];
        note: string;
    };
    digest: {
        signal: string;
        level: "info" | "ok" | "warn";
        episode: {
            id: string;
            reason: import("./lead-escalation.ts").EpisodeReason;
            since: string;
            rungs: import("./lead-escalation.ts").Rung[];
        } | null;
        backlog: import("./lead-escalation.ts").OfficeBacklog | null;
        latest_owner_digest: {
            id: string;
            ts: string;
            subject: string;
        } | null;
    };
    threads: {
        own: {
            open: number;
            unacked: number;
            missed: number;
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
            replay: {
                mailbox: string;
                position: number;
                end: number;
                cursor: string | null;
                from: string;
            };
        };
        office: {
            open: number;
            unacked: number;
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
            replay: {
                mailbox: string;
                position: number;
                end: number;
                cursor: string | null;
                from: string;
                tool: string;
            };
        } | null;
    };
    receipts: {
        total: number;
        items: import("./receipt-push.ts").ReceiptChange[];
        truncated: boolean;
    };
    handoff: {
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
    missing: string[];
    guarantees: string;
};
export type LeadContext = ReturnType<typeof leadContext>;
/** The text form of a lead context, shared by `agentmbx lead context` and mbx_project view "context". */
export declare function leadContextText(ctx: LeadContext): string;
