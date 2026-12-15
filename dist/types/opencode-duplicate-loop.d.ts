import type { MbxNode } from "./node.ts";
export interface AssistantTurn {
    id: string;
    created: number;
    completed: number;
    snapshot: boolean;
}
export interface DuplicateLoop {
    session_id: string;
    agent: string;
    pairs: number;
    messages: string[];
    snapshots: boolean;
}
export declare const OPENCODE_OVERLAP_WINDOW_MS: number;
export declare function opencodeDbPath(env?: NodeJS.ProcessEnv, home?: string): string;
/** Each turn starts before the other finishes. Endpoints that only touch do not overlap. */
export declare function overlappingTurns(turns: readonly AssistantTurn[]): Array<[AssistantTurn, AssistantTurn]>;
export declare function findOpencodeDuplicateLoops(node: MbxNode, opts?: {
    dbPath?: string;
    now?: number;
}): DuplicateLoop[];
/** The daemon writes one audit row when the overlapping set for a bound session changes. */
export declare function auditOpencodeDuplicateLoops(node: MbxNode, opts?: {
    dbPath?: string;
    now?: number;
}): DuplicateLoop[];
export declare function opencodeDuplicateLoopChecks(node: MbxNode, opts?: {
    dbPath?: string;
    now?: number;
}): Array<{
    id: string;
    subject?: string;
    level: "warn" | "info";
    label: string;
    fix?: string;
}>;
/** Started by the daemon's existing loop-report arm. cli.ts is not edited from this task. */
export declare function armOpencodeDuplicateLoopAudit(node: MbxNode): void;
