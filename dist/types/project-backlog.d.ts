import type { MbxNode } from "./node.ts";
export interface ProjectBacklog {
    project: string;
    deliveries: number;
    messages: number;
    urgent: number;
    unknownScope: number;
    /** Originals covered by an outstanding office digest's watermark, not proof of reading. Lead only. */
    digestCovered: number | null;
    /** Held local lead only. Office counts are unopened. Stranded counts are unresolved
     * member deliveries to confirmed offline holders, including opened mail. */
    lead?: {
        officeUnread: number;
        forwardedUnread: number;
        stranded: number;
        strandedUrgent: number;
        unknownHolder: number;
    };
}
/** One row per outstanding (message, recipient). Stamps outrank bindings. Unstamped mail
 * to a shared recipient counts only as ambiguous. Private office mail has its own view. */
export declare function projectBacklog(node: MbxNode, caller: string, project: string, now?: number): ProjectBacklog;
export declare const backlogLine: (v: ProjectBacklog) => string;
