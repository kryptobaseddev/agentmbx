export interface KimiDesktop {
    url: string;
    token: string;
    pid: number;
    dir: string;
}
export declare const kimiDesktopDir: () => string;
declare const alive: (pid: number) => boolean;
/** The running desktop daimon, optionally only when it is process `pid` (the parent recorded on a session row). */
export declare function kimiDesktop(pid?: number | null, dir?: string, isAlive?: typeof alive): KimiDesktop | null;
export declare class RpcError extends Error {
    code: number;
    constructor(message: string, code: number);
}
/**
 * Run JSON-RPC calls in order over one control connection. `sent` reports when the last call's frame left this process:
 * after that, a failure cannot tell whether the call ran (the wake contract's "unknown").
 */
export declare function desktopRpc(d: KimiDesktop, calls: [string, Record<string, unknown>][], opts?: {
    timeoutMs?: number;
    sent?: () => void;
}): Promise<unknown[]>;
export interface KimiDesktopPlugin {
    version: string;
    enabled: boolean;
    state: string;
    enabledMcpServerCount: number;
    hookCount: number;
    hasErrors: boolean;
}
/** Read the running app's plugin inventory, not setup's generated plugin copy. */
export declare function readDesktopPlugin(d: KimiDesktop, rpc?: typeof desktopRpc): Promise<KimiDesktopPlugin | null>;
/** The desktop plugin that gives each desktop conversation the mbx MCP server and the AgentMBX hooks. */
/** `agentmbx` is the shell-quoted command that runs the CLI (setup's shJoin of its command). */
export declare function writeDesktopPlugin(dir: string, agentmbx: string, version: string): string;
/** Install (or update) the plugin into the running desktop app and reload its sessions. Needs the app running. */
export declare function installDesktopPlugin(d: KimiDesktop, dir: string): Promise<{
    mcp: number;
    hooks: number;
}>;
/** Remove the plugin from the running desktop app. */
export declare function removeDesktopPlugin(d: KimiDesktop): Promise<void>;
export {};
