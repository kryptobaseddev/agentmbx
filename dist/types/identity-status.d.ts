import { type ProcessEvidence } from "./identity-leases.ts";
import { type RepoAssociation } from "./repo-association.ts";
import { type MailboxLifetime } from "./node.ts";
export interface IdentityStatus {
    name: string;
    /** held: a live session holds it; idle: held by a quiet conversation of a shared provider process (claimable);
     *  available: claimable; unknown: the holder could not be verified; legacy: never leased; conflict: owner recovery. */
    state: "held" | "idle" | "available" | "unknown" | "legacy" | "conflict";
    /** Computed by the same function a claim uses (identity-availability.ts). */
    claimable: boolean;
    reason: string;
    role: string | null;
    description: string | null;
    /** Chosen with a role (register, launch config, rename): false for names an older version generated. */
    registered: boolean;
    /** Retired by identity prune (T209), or an ephemeral mailbox nobody holds (T1162): hidden from the default listing. */
    retired: boolean;
    /** T1162: persistent, ephemeral, or null when the lead or the owner has not set it (an appointed lead reads as persistent; a role never does). */
    lifetime: MailboxLifetime | null;
    /** T1162: the task an ephemeral mailbox was made for. */
    task: string | null;
    projects: string[];
    /** T330: the repository of the newest project folder (null when it is not in a repository or was never recorded). */
    repo?: Pick<RepoAssociation, "git_root" | "repo_root" | "remote_url" | "default_branch"> | null;
    unread: number;
    messages: number;
    last_activity: string | null;
    holder: {
        cli: string;
        session_id: string;
        pid: number;
    } | null;
}
export declare function listIdentityStatus(home: string, options?: {
    now?: number;
    inspect?: (pid: number) => ProcessEvidence;
    project?: string;
    releaseFor?: string;
    caller?: {
        cli: string;
        sessionId: string;
        pid?: number;
        providerPid?: number;
        canonicalHarness?: boolean;
    };
    includeRetired?: boolean;
    /** T1162: the view `identity list` prints: held, idle and persistent mailboxes; the dormant rest is counted in `hidden`.
     *  Without it every name that is not retired or ended is listed, as the callers that need the inventory expect. */
    current?: boolean;
    processTable?: () => Map<number, {
        ppid: number;
    }>;
}): {
    host: string;
    schema_version: number;
    observed_at: string;
    advisory: boolean;
    project?: string | undefined;
    mailbox_lifetimes: readonly ["persistent", "ephemeral"];
    hidden: number;
    hidden_with_unread: number;
    hidden_retired: number;
    release_request_id?: boolean | undefined;
    release_proof?: {
        generation: string;
        seat_epoch: number;
    } | null | undefined;
    identities: IdentityStatus[];
};
/**
 * T779: the name to suggest when registering. The <project>-<role> shape is advice, not a rule (only auto-generated and
 * reserved names are refused). When two or more of the project's identities share a prefix (axiom-lead, axiom-qa), that
 * prefix wins over the directory name (axiom-app); otherwise the directory name, else the bare placeholder.
 */
export declare function suggestedIdentityName(project: string | null | undefined, names?: readonly string[]): string;
/** Unbound session-start text (T328). Claimable rows for this directory only, at most `rows` (five, T1026): name, role, last activity, unread. */
export declare function formatUnboundStart(home: string, project: string | null | undefined, rows?: number): string;
