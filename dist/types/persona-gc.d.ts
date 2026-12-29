import { type MbxNode } from "./node.ts";
import type { ProcessEvidence } from "./identity-leases.ts";
export declare const PERSONA_CLOSE_DAYS = 14;
/** Configured idle days before a member persona closes; 0 turns the sweep off. */
export declare function personaCloseDays(node: MbxNode): number;
export interface ClosedPersona {
    name: string;
    project: string;
    unread: number;
    idle_days: number;
    cutover: string;
}
/** One sweep: close idle member personas of projects homed here. Runs at most hourly unless `force`. */
export declare function closeIdlePersonas(node: MbxNode, now?: number, o?: {
    force?: boolean;
    inspect?: (pid: number) => ProcessEvidence;
}): ClosedPersona[];
/**
 * T1162: hand over every ephemeral mailbox whose lease is released, by its holder or by the dead-holder sweep. The journaled
 * forward-retire cutover moves its unread mail to its project's mailbox, which the lead reads, with the same message ids and
 * senders, and retires the mailbox; nothing is deleted, and claiming the name brings it back. The cutover's boundaries stand:
 * a mailbox that is held, a session that still runs (its lease can come back), a project whose mode needs the owner, and mail
 * outside the project's ledger leave everything where it is, and the next pass tries again. So does a mailbox of no single
 * project, or of a project without a mailbox on this host. Lists and presence do not wait for this: they read the released
 * lease. Runs in the daemon's sweep, after the dead-holder sweep. Returns what was handed over; a second run hands over nothing.
 */
export declare function settleEphemeral(node: MbxNode, now?: number, o?: {
    inspect?: (pid: number) => ProcessEvidence;
}): {
    name: string;
    moved: number;
}[];
