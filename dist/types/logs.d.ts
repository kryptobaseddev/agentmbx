export declare const MCP_ERROR_LOG_BYTES: number;
/** Same test as store.ts isStoreBusy (SQLITE_BUSY / SQLITE_LOCKED). Duplicated on purpose: this file is loaded alone, before anything
 *  else can fail, so it imports nothing (test/startup-logs.test.ts copies it into a bare install). test/prune-lock-time.test.ts pins the two together. */
export declare function isBusyError(error: unknown): boolean;
/** Prefix every physical line, including partial writes and multiline stacks, without changing stream callbacks. */
export declare function timestampDaemonOutput(): void;
/** Startup diagnostics must work before a store exists and must never replace the original failure. */
export declare function recordMcpStartupError(home: string, cli: string, error: unknown): void;
/** Read a bounded tail; historical, malformed and future entries are not current startup failures. */
export declare function recentMcpStartupErrors(home: string, now?: number): string[];
