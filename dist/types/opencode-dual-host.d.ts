import { type OpencodeHost } from "./opencode-provider.ts";
import type { MbxNode } from "./node.ts";
export interface DualHost {
    session_id: string;
    agent: string;
    bound: {
        pid: number;
        host: OpencodeHost;
    };
    published: {
        pid: number;
        host: OpencodeHost;
    };
}
/** Bound sessions whose published control endpoint lives under a different live serve than the session row. */
export declare function findOpencodeDualHosts(node: MbxNode, host?: (pid: number | null) => OpencodeHost): DualHost[];
export declare function opencodeDualHostChecks(node: MbxNode, host?: (pid: number | null) => OpencodeHost): Array<{
    id: "opencode-dual-host";
    subject: string;
    level: "warn";
    label: string;
    fix: string;
}>;
