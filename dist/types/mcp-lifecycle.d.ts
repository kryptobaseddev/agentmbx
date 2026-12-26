import { z } from "zod";
import { inspectLeaseProcesses } from "./identity-leases.ts";
declare const recordSchema: z.ZodObject<{
    v: z.ZodLiteral<1>;
    pid: z.ZodNumber;
    start: z.ZodNullable<z.ZodString>;
    client: z.ZodNullable<z.ZodObject<{
        pid: z.ZodNumber;
        start: z.ZodNullable<z.ZodString>;
    }, z.core.$strict>>;
    role: z.ZodEnum<{
        generation: "generation";
        proxy: "proxy";
        server: "server";
    }>;
}, z.core.$strict>;
export type McpLifecycleRecord = z.infer<typeof recordSchema>;
type Client = NonNullable<McpLifecycleRecord["client"]>;
type Generation = Client & {
    seq?: number;
};
export declare const GENERATION_SEQ_ENV = "MBX_MCP_GENERATION";
export declare const generationSeq: () => number;
type ConnectionClaim = {
    state: "held";
    release(): void;
} | {
    state: "duplicate";
    pid: number;
} | {
    state: "unknown" | "retry";
};
/** macOS kernel addresses of fd 0 and fd 1 for each pid (`lsof -F pfd`, e.g. `0x3c9d…,0x6c0f…`); null when any is unreadable. */
export declare function lsofStdioAddresses(pids: number[]): Map<number, string> | null;
/** Test seams (T564), like procSeams. Production code never reassigns them. */
export declare const connectionSeams: {
    endpoint: () => string | null;
    addresses: (pids: number[]) => Map<number, string> | null;
};
export declare const _resetConnectionConfirmationsForTests: () => void;
/**
 * Publish the complete owner atomically; never infer a connection from its provider PID or session id.
 * T564: macOS reports stdio sockets with dev -1 and an inode that live, separate connections can share. A live owner of
 * the fstat key is a duplicate reader only when lsof shows the same kernel addresses on fd 0 and 1; a different connection
 * claims its own address-qualified key, and unreadable addresses keep serving (unknown) rather than exit.
 */
export declare function claimMcpConnection(home: string): ConnectionClaim;
/** The original proxy follows the newest generation, including its birth rather than PID alone. T1014: a write carrying `seq` is a
 *  compare-and-set on the sequence: it lands only over no numbered record, a lower number, or the same generation's own record (its
 *  birth), so a late spawn event at any depth never replaces a newer generation's record. The `.v2` number counts only while it names
 *  the generation the plain record names: a plain record written later by an older build never stays blocked by a stale number. */
export declare function recordMcpGeneration(home: string, originalPid: number, next: Generation): void;
/** T1014: the original clears its own generation records before its first spawn, so one a killed proxy left under a reused pid never
 *  blocks (or is followed in place of) this session's first generation. */
export declare function clearMcpGenerations(home: string, originalPid: number): void;
/** No process inspection or filesystem work until the first poll; initialize stays independent of mailbox readiness. */
export declare function startMcpLifecycle(home: string): {
    home: string;
    claimConnection(): ConnectionClaim;
    releaseConnection(): void;
    /** Capture detectHost's actual provider, never an intermediate reload parent or PID 1. */
    watchClient(next: Client): void;
    /** The caller must bound synchronous database cleanup (busy_timeout=0); timers cannot interrupt a SQLite wait. */
    onShutdown(fn: () => void): void;
    retireToProxy(): void;
    shutdown: (code?: number) => void;
    dispose: () => void;
};
export interface McpOrphanCensus {
    total: number;
    orphans: number;
    orphanRssBytes: number;
    unknown: number;
    unknownMemory: number;
    unavailable: boolean;
}
export interface MbxProcess {
    kind: "mcp" | "watch";
    pid: number;
    ppid: number;
    start: string | null;
    alive: boolean | null;
    clientPid: number | null;
    client: "live" | "dead" | "reused" | "unknown";
    rssBytes: number | null;
}
type ProcessInventory = {
    processes: MbxProcess[];
    unavailable: boolean;
};
/** Read-only inventory: legacy/watch processes without a recorded client retain unknown liveness. */
export declare function mbxProcessInventory(home: string, inspect?: typeof inspectLeaseProcesses): ProcessInventory;
/** Read-only: PID 1, missing records and unavailable evidence never prove an orphan. RSS from ps is KiB. */
export declare function mcpOrphanCensus(home: string, inspect?: typeof inspectLeaseProcesses, inventory?: ProcessInventory): McpOrphanCensus;
export declare function mcpOrphanCheck(home: string, inspect?: typeof inspectLeaseProcesses, inventory?: ProcessInventory): {
    id: "mcp-orphans";
    level: "ok" | "warn";
    label: string;
    fix?: string;
};
/** T836: where the daemon keeps one socket per relayed session (`<pid>.sock`); a file means that session is live. */
export declare const relaySessionDir: (home: string) => string;
/** T937: the relay shim's wake socket (`<pid>.w.sock`): the daemon sends it a count and the shim posts the notice to Claude. */
export declare const relayWakePath: (home: string, pid: number) => string;
/** T836: how this host's MCP sessions run: relayed through the daemon (a few MB each) or as in-process servers. */
export declare function mcpRelayCheck(home: string, inspect?: typeof inspectLeaseProcesses, inv?: ProcessInventory): {
    id: "mcp-relay";
    level: "ok" | "warn";
    label: string;
    fix?: string;
};
export {};
