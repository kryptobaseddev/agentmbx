import { DatabaseSync } from "node:sqlite";
/** The store layout this path understands (src/store.ts SCHEMA_VERSION). A different version always takes the full path. */
export declare const FAST_SCHEMA_VERSION = 3;
export declare const controlKey: (cli: string, session: string) => string;
export declare const activityKeyOf: (name: string) => string;
export declare const humanPromptKeyOf: (agent: string) => string;
/** A wake prompt AgentMBX submitted itself: the compact form ("[mbx] 2 new: ...") and, during a rolling upgrade across
 *  machines, the legacy form ("[mbx] 2 new message(s) for ..."). src/wake.ts and src/cli.ts use this same pattern. */
export declare const WAKE_PROMPT_RE: RegExp;
export declare const isWakePrompt: (prompt: unknown) => boolean;
export declare const isHumanPromptText: (prompt: unknown) => boolean;
type Row = Record<string, unknown>;
/** State files of sessions that have not prompted for this long are dead weight (a session id is never reused after it ends). */
export declare const STATE_MAX_AGE_MS: number;
/** Bounded, best effort: runs only when a session creates its file, removes old files, and never throws. */
export declare function pruneHookState(dir: string, now?: number, maxFiles?: number): number;
export interface FastOptions {
    home: string;
    deadlineMs: number;
    input?: Record<string, unknown>;
    ppid?: number;
    now?: number;
    out?: (text: string) => void;
}
/** The agent (and session row) a `cli` session is bound to, when the binding, its lease and its session row all agree and the session's provider
 *  process is `ppid`; otherwise null (the full hook decides). Read-only. Shared by the prompt fast path and the daemon (T899, T973). */
export declare function boundHookAgent(db: DatabaseSync, cli: string, sid: string, ppid: number): {
    agent: string;
    session: Row;
} | null;
export declare const claudeBoundAgent: (db: DatabaseSync, sid: string, ppid: number) => {
    agent: string;
    session: Row;
} | null;
/** Returns true when it handled the hook completely (printing nothing is also "handled"), false to run the full hook. Throws on a busy store. */
export declare function runPromptFastPath(opts: FastOptions): boolean;
export {};
