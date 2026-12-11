import type { Store } from "./store.ts";
export declare const codexHomeKey: (thread: string) => string;
export declare const defaultCodexHome: () => string;
/** Called by the MCP server serving `thread`: its inherited CODEX_HOME is the thread's home. Writes only on change. */
export declare function recordCodexHome(store: Store, thread: string, home?: string | undefined): void;
/**
 * The home a helper must use for `thread`: the recorded one, else whichever known home holds its rollout (sessions
 * started before the record existed), else the default. Orca's account homes are the only extra place searched.
 */
export declare function codexHomeFor(store: Store, thread: string): string;
