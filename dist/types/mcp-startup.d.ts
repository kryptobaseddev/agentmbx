/** Publish before initialize without opening SQLite or inspecting processes; remove on readiness, error or EOF. */
export declare function markMcpStarting(home: string, who?: {
    pid: number;
    parent: number;
    cli: string | null;
}, ownProcess?: boolean): () => void;
/** Only a live child of this hook's provider can delay its unbound guidance. Old/crashed markers expire. */
export declare function mcpStarting(home: string, cli: string, providerPid: number): boolean;
