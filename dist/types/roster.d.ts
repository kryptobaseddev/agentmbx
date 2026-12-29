import type { MbxNode } from "./node.ts";
import type { ProcessEvidence } from "./identity-leases.ts";
import { type AgentsV1 } from "./status-schema.ts";
export interface RosterOptions {
    /** The calling session's project folder (projectOf(cwd)); undefined for the home folder or `/`. */
    project?: string;
    /** The `project` argument of the tool: `"*"` or the session's own folder. Anything else is refused. */
    ask?: string;
    /** List the names nobody holds too (dormant, ended, retired). */
    all?: boolean;
    /** The calling session's own persona, when it holds one. */
    self?: string | null;
    /** Passed to listIdentityStatus so the caller's own lease reads as held by this session. */
    caller?: {
        cli: string;
        sessionId: string;
        pid?: number;
        providerPid?: number;
        canonicalHarness?: boolean;
    };
    now?: number;
    /** Test seams, as in listIdentityStatus. */
    inspect?: (pid: number) => ProcessEvidence;
    processTable?: () => Map<number, {
        ppid: number;
    }>;
}
export declare function buildRoster(node: MbxNode, o?: RosterOptions): AgentsV1;
/** The text form `mbx_agents` prints: one line per persona, then this project's lead and what was left out. */
export declare function rosterText(r: AgentsV1): string;
