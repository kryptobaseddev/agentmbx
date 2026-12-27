import type { Store } from "./store.ts";
export declare const codexHomeKey: (thread: string) => string;
export declare const defaultCodexHome: () => string;
/** Activity evidence needs one exact file. Ambiguous or missing matches prove nothing. */
export declare function codexRolloutPath(home: string, thread: string): string | undefined;
/** The relay must pass the client's home. Writes only on change. */
export declare function recordCodexHome(store: Store, thread: string, home?: string | undefined): void;
/** Liveness checks must not scan every Orca account for each unregistered holder. */
export declare function recordedCodexHome(store: Pick<Store, "get">, thread: string): string | undefined;
/**
 * The home a helper must use for `thread`: the recorded one, else whichever known home holds its rollout (sessions
 * started before the record existed), else the default. Orca's account homes are the only extra place searched.
 */
export declare function codexHomeFor(store: Store, thread: string): string;
