import type { DatabaseSync } from "node:sqlite";
/** Tell watchers of `name` that its mail changed, once `db`'s transaction commits (a watcher must see the new rows).
 *  Advisory: no file means no watcher has ever existed for it. */
export declare function bumpWake(db: DatabaseSync, home: string, name: string): void;
/** Call `fn` whenever `name` is bumped; returns the unsubscribe. A watch that cannot start leaves only the fallback poll. */
export declare function onWakeBump(home: string, name: string, fn: () => void): () => void;
