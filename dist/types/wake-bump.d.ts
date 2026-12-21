import { type FSWatcher } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
/** Tell watchers of `name` that its mail changed, once `db`'s transaction commits (a watcher must see the new rows).
 *  Advisory: no file means no watcher has ever existed for it. */
export declare function bumpWake(db: DatabaseSync, home: string, name: string): void;
/** Call `fn` whenever `name` is bumped, and once after the watch is registered (the caller reads again then); returns the
 *  unsubscribe. A watch that cannot start leaves the fallback poll; rewatchWakeBump retries it. */
export declare function onWakeBump(home: string, name: string, fn: () => void): () => void;
/** Watch `name` again if its watch died (an error, EMFILE, a failed re-arm after a rename). Each push pass calls it. */
export declare function rewatchWakeBump(home: string, name: string): void;
/** Test seam: the live watcher of `name`, to inject a failure. */
export declare const _wakeBumpWatcher: (home: string, name: string) => FSWatcher | undefined;
