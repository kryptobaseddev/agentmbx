// T949: event-driven wake push. After a commit that delivers mail to a mailbox, the writer touches <home>/wake-bump/<name>
// (bumpPostToolMarkersForAgent is the chokepoint every delivery path already calls; the touch waits for the outermost commit). Each MCP server that pushes
// for that mailbox watches the file: a watch on a file is kqueue on macOS and inotify on Linux, well under a millisecond from
// another process or this one. Its push pass runs at once instead of on the next poll tick; the poll stays as a slow fallback,
// so a lost or missed notification only delays a wake, never drops it.
import { closeSync, mkdirSync, openSync, utimesSync, watch, type FSWatcher } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { NAME_RE } from "./envelope.ts";
import { afterCommit } from "./store.ts";

const bumpPath = (home: string, name: string): string | null => NAME_RE.test(name) ? join(home, "wake-bump", name) : null;

/** Tell watchers of `name` that its mail changed, once `db`'s transaction commits (a watcher must see the new rows).
 *  Advisory: no file means no watcher has ever existed for it. */
export function bumpWake(db: DatabaseSync, home: string, name: string): void {
  const path = bumpPath(home, name);
  if (!path) return;
  afterCommit(db, () => {
    try { const now = new Date(); utimesSync(path, now, now); } catch { /* nobody watches this mailbox (or it is gone): the poll covers it */ }
  });
}

interface Watched { watcher?: FSWatcher; listeners: Set<() => void> }
const watched = new Map<string, Watched>(); // one watcher per file per process, shared by every session pushing for it

function arm(path: string, entry: Watched): void {
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  closeSync(openSync(path, "a", 0o600));
  entry.watcher = watch(path, { persistent: false }, (type) => {
    // The file was replaced or removed: the watch follows the old inode, so watch the path again.
    if (type === "rename") { entry.watcher?.close(); try { arm(path, entry); } catch { entry.watcher = undefined; } }
    for (const fn of entry.listeners) fn();
  });
  entry.watcher.on("error", () => { entry.watcher?.close(); entry.watcher = undefined; });
}

/** Call `fn` whenever `name` is bumped; returns the unsubscribe. A watch that cannot start leaves only the fallback poll. */
export function onWakeBump(home: string, name: string, fn: () => void): () => void {
  const path = bumpPath(home, name);
  if (!path) return () => {};
  const e = watched.get(path) ?? { listeners: new Set<() => void>() };
  if (!e.watcher) try { arm(path, e); } catch { /* the fallback poll still covers this mailbox */ }
  watched.set(path, e);
  e.listeners.add(fn);
  return () => {
    e.listeners.delete(fn);
    if (!e.listeners.size) { e.watcher?.close(); watched.delete(path); }
  };
}
