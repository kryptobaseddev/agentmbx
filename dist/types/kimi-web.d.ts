export interface KimiServer {
    url: string;
    token: string;
}
export interface KimiInstance {
    server_id?: string;
    pid?: number;
    host?: string;
    port?: number;
    started_at?: number;
    heartbeat_at?: number;
    host_version?: string;
}
export declare const kimiCodeHome: () => string;
declare const alive: (pid: number) => boolean;
export declare function kimiInstances(kimiHome?: string): KimiInstance[];
/** The first live local Kimi server (kimi web / kimi rc / desktop), with its bearer token. */
export declare function kimiServer(kimiHome?: string, isAlive?: typeof alive): KimiServer | null;
/** The server hosting sessions of the process `pid` (an instances row with this very pid, still alive) — hosted sessions only. */
export declare function kimiHostedServer(pid: number | null | undefined, kimiHome?: string, isAlive?: typeof alive): KimiServer | null;
/** Is `pid` a Kimi process hosting several conversations (a `kimi web` server or the desktop daimon)? Their sessions are
 *  woken through the host's API, and their conversations link to their mbx servers by bind ticket (bind-ticket.ts). */
export declare const kimiMultiHost: (pid: number | null | undefined) => boolean;
export {};
