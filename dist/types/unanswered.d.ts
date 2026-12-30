import type { MbxNode } from "./node.ts";
import { type Store } from "./store.ts";
export declare const REMIND_AFTER_MS: number;
export declare const ALERT_AFTER_MS: number;
/** The delivery note of mail that a read closed by itself. */
export declare const AUTO_READ = "auto: read";
/** Ack read copies of informational mail: `ids` after a full read, or (no ids) every one not merely peeked at with a
 *  metadata read. One audit row per call; returns the count. */
export declare function autoAckRead(store: Store, ids?: string[], agent?: string, now?: number): number;
export interface Unanswered {
    id: string;
    kind: string;
    from: string;
    read_at: string;
    note: string | null;
}
/** Work mail `agent` read at least `age` ago (within the lookback), still unacked and with no reply from it. Newest first,
 *  at most 20; `unreported` leaves out copies already reported, so a longer backlog is reported 20 at a time. T1166: `slots` adds
 *  the project mailboxes it leads; a project copy is answered once anyone but its sender replied (a lead before this one counts). */
export declare function unansweredMail(node: MbxNode, agent: string, age: number, now?: number, o?: {
    unreported?: boolean;
    slots?: string[];
}): Unanswered[];
/** The 30 min reminder for one session, at most once per REMIND_AFTER_MS per session; null when nothing is due. `slots` are the
 *  project mailboxes the agent leads (T1166): work it read there and left unanswered is named with its own. */
export declare function unansweredReminder(node: MbxNode, agent: string, session: string, now?: number, slots?: string[]): string | null;
/** The project lead to alert about `agent`: the active lead of its latest project, on this host, and not `agent` itself. */
export declare function leadToAlert(node: MbxNode, agent: string, now?: number): string | null;
/** Daemon sweep: close informational mail already read, then report each message unanswered 2 h after read, once: to
 *  the project lead, or (no lead) to its sender.
 *  The alerted copies carry note 'unanswered', which the sender's receipts show. Returns the agents reported. */
export declare function sweepUnanswered(node: MbxNode, now?: number): string[];
