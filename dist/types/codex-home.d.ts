import type { Store } from "./store.ts";
export declare const codexHomeKey: (thread: string) => string;
export declare const defaultCodexHome: () => string;
/** Activity evidence needs one exact file. Ambiguous or missing matches prove nothing. */
export declare function codexRolloutPath(home: string, thread: string): string | undefined;
/** The relay passes only client profile evidence. Retry a missing rollout after the first write. */
export declare function recordCodexHome(store: Store, thread: string, explicit?: string, root?: string): boolean;
/** Liveness checks must not scan every Orca account for each unregistered holder. */
export declare function recordedCodexHome(store: Pick<Store, "get">, thread: string): string | undefined;
/**
 * The home a helper must use for `thread`: the recorded one, else whichever known home holds its rollout (sessions
 * started before the record existed), else the default. Orca's account homes are the only extra place searched.
 */
export declare function codexHomeFor(store: Store, thread: string): string;
