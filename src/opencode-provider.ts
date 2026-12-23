import { spawnSync } from "node:child_process";
import { basename, dirname } from "node:path";
import { readFileSync, readlinkSync } from "node:fs";
import { loopArgv0, noteLoopMiss, onProcLoop, procSeams, procTable } from "./proc.ts";
import { noteLockedMiss, noteProcRead, underWriteLock } from "./write-lock.ts";

const RUNTIME = /^(?:node|bun)(?:\.exe)?$/;

/** One argv0 for a pid. Linux uses the procfs exe path. A bare name has no known directory. */
function invokedExecutable(pid: number): string {
  // Linux comm is a mutable, truncated task name, not the executable identity.
  // Fail closed if procfs cannot establish the executable; argv is caller-controlled too.
  if (underWriteLock()) { noteLockedMiss("an executable read"); return ""; } // T968: never read under the store write lock; an unknown executable fails closed
  noteProcRead("an executable read");
  if (procSeams.platform === "linux") {
    try { return readlinkSync(`/proc/${pid}/exe`); } catch { return ""; }
  }
  return darwinArgv0([pid]).get(pid) ?? "";
}

/** macOS argv0 for many pids in one ps. The invoked path keeps the symlink directory, not the dyld target. */
function darwinArgv0(pids: number[]): Map<number, string> {
  const out = new Map<number, string>();
  if (pids.length === 0) return out;
  if (underWriteLock()) { noteLockedMiss("a ps argv read"); for (const pid of pids) out.set(pid, ""); return out; } // T968: unknown, fails closed
  if (onProcLoop()) { // T997: never a ps spawn on the MCP loop: this call's prefetched argv0, else unknown
    const read = loopArgv0();
    if (!read) noteLoopMiss("a ps argv read");
    for (const pid of pids) out.set(pid, read?.get(pid) ?? "");
    return out;
  }
  noteProcRead("a ps argv read");
  const result = spawnSync("ps", ["-ww", "-o", "pid=,args=", "-p", pids.join(",")], { encoding: "utf8", timeout: 1000 });
  for (const line of (result.stdout ?? "").split("\n")) {
    const match = /^\s*(\d+)\s*(.*)$/.exec(line);
    if (!match) continue;
    out.set(Number(match[1]), (match[2] ?? "").trim().split(/\s+/, 1)[0] ?? "");
  }
  for (const pid of pids) if (!out.has(pid)) out.set(pid, "");
  return out;
}

/** Resolve runtime siblings to their OpenCode server, without crossing an agent's shell or another CLI's runtime. */
export function opencodeProviderPid(pid: number, table: Map<number, { ppid: number }> = procTable(), command = invokedExecutable): number | null {
  const cache = new Map<number, string>();
  if (command === invokedExecutable && procSeams.platform !== "linux") {
    const chain: number[] = [];
    for (let current = pid, n = 0; current > 1 && n < 17 && table.has(current); n++) {
      chain.push(current);
      current = table.get(current)!.ppid;
    }
    for (const [id, executable] of darwinArgv0(chain)) cache.set(id, executable);
  }
  const once = (p: number): string => {
    const hit = cache.get(p);
    if (hit !== undefined) return hit;
    const executable = command(p);
    cache.set(p, executable);
    return executable;
  };
  for (let current = pid, n = 0; current > 1 && n < 16; n++) {
    if (!table.has(current)) return null;
    const executable = once(current);
    const name = basename(executable);
    if (name === "opencode") return current;
    // Code Mode can introduce Node/Bun runtimes. Shells and arbitrary helpers are not harness proof.
    if (!RUNTIME.test(name)) return null;
    const parent = table.get(current)!.ppid;
    if (parent > 1 && table.has(parent)) {
      const parentExecutable = once(parent);
      const parentName = basename(parentExecutable);
      // A node or bun in another directory is a different CLI. A name with no slash has no known directory, so it is not a boundary.
      if (RUNTIME.test(parentName) && executable.includes("/") && parentExecutable.includes("/") && dirname(executable) !== dirname(parentExecutable)) return null;
    }
    current = parent;
  }
  return null;
}

/** Test seam: production never reassigns it. */
export const opencodeServeSeams: { exe: (pid: number) => string } = { exe: invokedExecutable };

/**
 * The TOPMOST opencode executable among `pid`'s ancestors (including `pid` itself), or null when there
 * is none or the ancestry chain breaks before the walk finishes. Unlike `opencodeProviderPid` — which
 * starts from a runtime and fails closed on any other executable — this walk skips arbitrary
 * intermediates (tool shells, session hosts), because the caller proof compares the root computed from
 * two ends of one session's process tree (T550): the descriptor's recorded parent_pid can sit anywhere
 * in the MCP's branch — a raw intermediate when the runtime resolve found nothing, or the first
 * opencode executable on that branch — so only the topmost opencode executable is stable on both sides.
 * Bounded at 64 hops; a chain that never reaches pid 1 is treated as broken (fail closed).
 */
export function opencodeServeRoot(pid: number, table: Map<number, { ppid: number }> = procTable(),
  exeOf: (pid: number) => string = opencodeServeSeams.exe): number | null {
  let topmost: number | null = null;
  for (let current = pid, n = 0; ; current = table.get(current)!.ppid, n++) {
    if (current <= 1) return topmost; // launchd: the walk is complete
    if (n >= 64) return null; // bounded; a chain this deep is not proof
    const row = table.get(current);
    if (!row) return null; // broken chain: fail closed
    const name = basename(exeOf(current));
    if (name === "opencode" || name === "opencode.exe") topmost = current;
  }
}

// ---- service vs standalone host (T524) ---------------------------------------------------------
// OpenCode 2.x runs sessions in two kinds of server process that share one opencode.db: the shared
// `opencode serve --service` and the private `opencode serve --stdio --port 0` every
// `opencode --standalone` TUI spawns. A synthetic POST with resume:true to the SERVICE for a session
// that a standalone serve hosts makes the service start a second agent loop on that session (duplicate
// assistant chains, double compactions, interleaved git snapshots). So only a service-hosted session is
// pushed through the service. A standalone session is woken by the plugin inside its own serve, over
// the loopback queue in opencode-wake-queue.ts (T519); with no plugin polling, nothing is submitted and
// it gets mail with its next prompt. An unknown host is never pushed.

export type OpencodeHost = "service" | "standalone" | "unknown";

/** True when this argv is the shared OpenCode service: a `--service` flag and no private `--stdio` transport. */
export const isOpencodeServiceArgv = (argv: readonly string[]): boolean =>
  argv.some((a) => a === "--service" || a.startsWith("--service=")) && !argv.includes("--stdio");

/** Every process's argv from one read: procfs cmdline on Linux, otherwise one `ps -A -o pid=,args=`
 *  (macOS ps cannot keep argument boundaries, so argv here is whitespace-split; a path with spaces
 *  in argv[0] fails closed as `unknown`). An empty map means the read failed. */
export function processArgsTable(pids?: readonly number[]): Map<number, string[]> {
  const out = new Map<number, string[]>();
  if (underWriteLock()) { noteLockedMiss("a process argv table read"); return out; } // T968: an empty map is a failed read: callers fail closed
  if (onProcLoop()) { noteLoopMiss("a process argv table read"); return out; } // T997: never a ps spawn on the MCP loop
  noteProcRead("a process argv table read");
  try {
    if (procSeams.platform === "linux") {
      for (const p of pids ?? []) {
        try { out.set(p, readFileSync(`/proc/${p}/cmdline`, "utf8").split("\0").filter(Boolean)); } catch { /* gone */ }
      }
      return out;
    }
    const ps = procSeams.ps(["-A", "-o", "pid=,args="], { env: { ...process.env, LC_ALL: "C" }, timeout: 2_000, stdio: ["ignore", "pipe", "ignore"] });
    for (const line of ps.split("\n")) {
      const m = /^\s*(\d+)\s+(.*?)\s*$/.exec(line);
      if (m) out.set(Number(m[1]), m[2].split(/\s+/).filter(Boolean));
    }
  } catch { /* unavailable: callers fail closed */ }
  return out;
}

/** Test seam: production never reassigns it. */
export const opencodeHostSeams: { args: (pids: readonly number[]) => Map<number, string[]> } = { args: processArgsTable };

/** Which kind of OpenCode server hosts a binding whose recorded pid is `pid` (the hook's parent: the
 *  serve process the plugin runs in). Walks at most a few node/bun runtime hops up the process tree to
 *  the first `opencode` executable; anything else, or an unreadable process table, is `unknown`. */
export function opencodeHostOf(pid: number | null | undefined, args?: Map<number, string[]>, table: Map<number, { ppid: number }> = procTable()): OpencodeHost {
  if (!pid || !Number.isSafeInteger(pid) || pid <= 1) return "unknown";
  const chain: number[] = [];
  for (let p = pid, n = 0; p > 1 && n < 4; n++) { chain.push(p); const next = table.get(p)?.ppid; if (!next) break; p = next; }
  const argv = args ?? opencodeHostSeams.args(chain);
  for (const p of chain) {
    const a = argv.get(p);
    if (!a?.length) return "unknown";
    const exe = basename(a[0]);
    if (exe === "opencode" || exe === "opencode.exe") return isOpencodeServiceArgv(a.slice(1)) ? "service" : "standalone";
    if (!/^(?:node|bun)(?:\.exe)?$/.test(exe)) return "unknown";
  }
  return "unknown";
}

/** A classifier for many bindings from one process read (doctor): macOS/BSD read `ps -A` once and
 *  reuse it; Linux reads only the procfs cmdline files each binding needs (no spawn). */
export function opencodeHostClassifier(): (pid: number | null | undefined) => OpencodeHost {
  let args: Map<number, string[]> | undefined;
  return (pid) => opencodeHostOf(pid, procSeams.platform === "linux" ? undefined : (args ??= opencodeHostSeams.args([])));
}
