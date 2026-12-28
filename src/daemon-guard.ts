// A busy store never takes the daemon down. The daemon shares mbx.db with every hook, send and MCP server, so any of its
// background tasks can find the write lock held past the busy timeout; SQLite then raises "database is locked" (SQLITE_BUSY).
// Field case (Keaton's Mac mini, 2026-12-10 17:36:16 PT): that error escaped `void pullPolicies(node)` as an unhandled
// rejection, the daemon's uncaughtException handler exited the process, and launchd restarted it. A timed task that finds
// the store busy has lost nothing: the next tick does the same work. So busy means skip this tick and say so (once per
// SKIP_LOG_EVERY_MS per task); every other error keeps its old behaviour (a sync throw or a rejection reaches the caller).
import { isStoreBusy } from "./store.ts";

const SKIP_LOG_EVERY_MS = 300_000;
const skipped = new Map<string, { count: number; loggedAt: number }>();

/** Record that a task skipped its tick because the store was busy, and log the first skip and then one line per 5 minutes. */
export function noteBusySkip(label: string, write: (line: string) => void = line => { try { process.stderr.write(line); } catch { /* closed stderr */ } }, now = Date.now()): number {
  const s = skipped.get(label) ?? { count: 0, loggedAt: 0 };
  s.count++;
  if (!s.loggedAt || now - s.loggedAt >= SKIP_LOG_EVERY_MS) {
    s.loggedAt = now;
    write(`[agentmbx] ${label}: the store is busy, skipped this tick and will retry on the next (${s.count} skipped so far)\n`);
  }
  skipped.set(label, s);
  return s.count;
}
/** How many ticks of each task were skipped for a busy store since this process started (diagnostics and tests). */
export const busySkipCounts = (): Record<string, number> => Object.fromEntries([...skipped].map(([k, v]) => [k, v.count]));
export const resetBusySkips = (): void => skipped.clear();

/** Wrap one background task of the daemon: a busy store (sync throw or rejected promise) skips the tick instead of escaping.
 *  Non-busy errors are rethrown / re-rejected exactly as before. */
export function tolerateBusy<A extends unknown[]>(label: string, fn: (...args: A) => void | Promise<unknown>, write?: (line: string) => void): (...args: A) => void | Promise<void> {
  const onError = (e: unknown): void => { if (isStoreBusy(e)) { noteBusySkip(label, write); return; } throw e; };
  return (...args: A) => {
    try {
      const r = fn(...args);
      if (r && typeof (r as { then?: unknown }).then === "function") return (r as Promise<unknown>).then(() => undefined, onError);
    } catch (e) { onError(e); }
  };
}

/** T1060: run a timer's steps one per event-loop turn, in order, so requests that arrive meanwhile are answered between them
 *  instead of after them all. A step that throws ends only itself (its next pass retries); a pass still running is not overlapped. */
export function inTurns(steps: (() => void)[]): () => Promise<void> {
  let running = false;
  return async () => {
    if (running) return;
    running = true;
    try {
      for (const step of steps) {
        try { step(); } catch { /* db busy: the next pass */ }
        await new Promise<void>((r) => setImmediate(r));
      }
    } finally { running = false; }
  };
}
