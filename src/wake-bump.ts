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

/** Runs `fn` after the loop has passed through a poll phase: libuv registers a new watch with kqueue only there, so a
 *  touch before that is never reported. An immediate queued from inside the check phase waits for the next iteration. */
const afterRegistration = (fn: () => void) => { setImmediate(() => setImmediate(fn)); };

function arm(path: string, entry: Watched): void {
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  closeSync(openSync(path, "a", 0o600));
  const notify = () => { for (const fn of entry.listeners) fn(); };
  const watcher = watch(path, { persistent: false }, (type) => {
    // The file was replaced or removed: the watch follows the old inode, so watch the path again.
    if (type === "rename") { watcher.close(); entry.watcher = undefined; try { arm(path, entry); } catch { /* rewatchWakeBump retries */ } }
    notify();
  });
  watcher.on("error", () => { watcher.close(); if (entry.watcher === watcher) entry.watcher = undefined; });
  entry.watcher = watcher;
  // A bump between the caller's last read and the registration is caught by one more pass after it.
  afterRegistration(notify);
}

/** Call `fn` whenever `name` is bumped, and once after the watch is registered (the caller reads again then); returns the
 *  unsubscribe. A watch that cannot start leaves the fallback poll; rewatchWakeBump retries it. */
export function onWakeBump(home: string, name: string, fn: () => void): () => void {
  const path = bumpPath(home, name);
  if (!path) return () => {};
  const e = watched.get(path) ?? { listeners: new Set<() => void>() };
  watched.set(path, e);
  e.listeners.add(fn);
  if (!e.watcher) try { arm(path, e); } catch { /* the fallback poll still covers this mailbox */ }
  else afterRegistration(fn); // a shared watch is live already; this subscriber still reads once more
  return () => {
    e.listeners.delete(fn);
    if (!e.listeners.size) { e.watcher?.close(); watched.delete(path); }
  };
}

/** Watch `name` again if its watch died (an error, EMFILE, a failed re-arm after a rename). Each push pass calls it. */
export function rewatchWakeBump(home: string, name: string): void {
  const path = bumpPath(home, name), e = path ? watched.get(path) : undefined;
  if (path && e?.listeners.size && !e.watcher) try { arm(path, e); } catch { /* the next pass tries again */ }
}

/** Test seam: the live watcher of `name`, to inject a failure. */
export const _wakeBumpWatcher = (home: string, name: string): FSWatcher | undefined => {
  const path = bumpPath(home, name);
  return path ? watched.get(path)?.watcher : undefined;
};
