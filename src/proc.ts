// Process identity: a PID plus its start time, so a reused PID never inherits a dead session's identity.
// Linux uses kernel birth ticks and boot identity; other platforms use ps. Tables are cached briefly.
import { execFile, execFileSync, type StdioOptions } from "node:child_process";
import { existsSync, fstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { kernelReaderSeams, readKernelProcs } from "./proc-reader.ts";
import { noteLockedMiss, noteProcRead, underWriteLock } from "./write-lock.ts";

export interface Proc { ppid: number; start: string }

/** lsof by absolute path: it lives in /usr/sbin on macOS, which a launchd or systemd service's PATH usually lacks (T890). */
export const LSOF = ["/usr/sbin/lsof", "/usr/bin/lsof"].find(p => existsSync(p)) ?? "lsof";

/** fstat identity of both client pipe ends; inherited fds and exec keep it. On macOS separate live socket connections can share it, so claimMcpConnection confirms a collision with lsof (T564). */
export function stdioEndpoint(): string | null {
  if (process.platform !== "darwin" && process.platform !== "linux") return null;
  try {
    const ends = [0, 1].map(fd => fstatSync(fd, { bigint: true }));
    if (ends.some(s => !(s.isFIFO() || s.isSocket()) || s.ino === 0n)) return null;
    // macOS pipe inode values may be signed and exceed Number precision; retain every bit.
    return `${process.platform}:${ends.map(s => `${s.dev}:${s.ino}:${s.mode & 0o170000n}`).join("|")}`;
  } catch { return null; }
}
let cache: { at: number; table: Map<number, Proc> } | null = null;
const snapshots = new AsyncLocalStorage<{ active: boolean; at: number; table: Map<number, Proc> | null }>();
/** Birth time of this process or its current parent, from the first table that contained that pid.
 *  A pid that is still `process.pid` or `process.ppid` has not been reused, so later checks compare
 *  the recorded start to this memory and do not spawn. Any other pid still reads the table. */
const residentStart = new Map<number, string>();

/** Count of ps spawns for process evidence (T206 measurement); never reset by production code. */
export const processEvidenceSpawns = { count: 0 };

type PsOptions = { env: NodeJS.ProcessEnv; timeout?: number; stdio?: StdioOptions };
/** Test seam (T332): the platform branch and the ps runners. Production code never reassigns them. */
export const procSeams: { platform: NodeJS.Platform; ps: (args: string[], options: PsOptions) => string; psAsync: (args: string[], options: PsOptions) => Promise<string> } = {
  platform: process.platform,
  ps: (args, options) => execFileSync("ps", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, ...options }),
  psAsync: (args, options) => new Promise((resolve, reject) => execFile("ps", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, env: options.env, timeout: options.timeout },
    (e, out) => (e ? reject(e) : resolve(out)))),
};

/**
 * T997: an MCP tool call runs its synchronous handler on the event loop, where a cold ps read stalls every other call of the
 * process. prefetchProcEvidence reads the tables off the loop first; inside onEventLoop, process reads answer from them (or from
 * a cache still fresh) and a miss is unknown, never a synchronous read. Linux reads /proc files, no spawn, so it is exempt.
 * `guard` (MBX_TEST_PROC_LOOP=1, or set in a test) records each miss in `violations`; `fresh` (tests) makes every prefetch read.
 */
export const loopSeams = { depth: 0, sinceWall: 0, sinceMono: 0, sinceTable: 0, sinceCall: Infinity, fresh: false, guard: process.env.MBX_TEST_PROC_LOOP === "1", violations: [] as string[] };
/** True while an MCP tool handler runs on the event loop (see loopSeams). */
export const onProcLoop = (): boolean => loopSeams.depth > 0 && procSeams.platform !== "linux";
/** Called where a read on the loop answers unknown because the call's prefetch left nothing fresh. */
export function noteLoopMiss(what: string): void {
  if (loopSeams.guard) loopSeams.violations.push(`${what} on the MCP event loop\n${new Error().stack?.split("\n").slice(2, 10).join("\n") ?? ""}`);
}

/** Synchronous sleep for retry backoff; evidence paths must stay synchronous. */
export const sleepSync = (ms: number) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

/**
 * Share one process table across a synchronous operation. The table is read on the first
 * procTable() inside the scope, not before it, so a scope that never asks spawns nothing (T591).
 * A filled table is the module cache, at most 2 s old, and start times do not change within it,
 * so proof decisions (start equality) cannot drift. Expired or escaped scopes fail closed.
 */
export function withProcSnapshot<T>(operation: () => T): T {
  if (operation.constructor.name === "AsyncFunction") throw new Error("process snapshots require synchronous operations");
  const prior = snapshots.getStore();
  if (prior?.active) return operation();
  if (prior) throw new Error("process snapshot scope is closed");
  const scope = { active: true, at: performance.now(), table: null as Map<number, Proc> | null };
  return snapshots.run(scope, () => {
    try {
      const result = operation();
      if (result && typeof (result as { then?: unknown }).then === "function") { void Promise.resolve(result).catch(() => {}); throw new Error("process snapshots cannot return a thenable"); }
      return result;
    } finally { scope.active = false; }
  });
}

/** Native Linux evidence works in minimal containers without ps and does not depend on locale/TZ. */
export function readLinuxProcess(pid: number, bootId?: string): (Proc & { dead: boolean }) | null {
  noteProcRead("a /proc read");
  try {
    if (!Number.isSafeInteger(pid) || pid <= 0) return null;
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // The comm field may contain spaces and closing parentheses; later fields cannot.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/);
    const boot = bootId ?? readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    if (!/^\d+$/.test(fields[1] ?? "") || !/^\d+$/.test(fields[19] ?? "") || !/^[a-f0-9-]{36}$/.test(boot)) return null;
    return { ppid: Number(fields[1]), start: `linux:${boot}:${fields[19]}`, dead: fields[0] === "Z" || fields[0] === "X" };
  } catch { return null; }
}

function readProcTable(maxAgeMs: number): Map<number, Proc> {
  if (cache && Date.now() - cache.at < maxAgeMs) return cache.table;
  noteProcRead("a process table read");
  if (procSeams.platform === "linux") {
    const table = new Map<number, Proc>();
    try {
      const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      for (const entry of readdirSync("/proc")) {
        if (!/^\d+$/.test(entry)) continue;
        const p = readLinuxProcess(Number(entry), boot);
        if (p && !p.dead) table.set(Number(entry), { ppid: p.ppid, start: p.start });
      }
    } catch { /* unavailable process inventory: proof-required callers fail closed */ }
    return keepProcTable(Date.now(), table);
  }
  processEvidenceSpawns.count += 1;
  let out: string | null = null;
  try { out = procSeams.ps(PROC_TABLE_ARGS, { env: { ...process.env, LC_ALL: "C" } }); } catch { /* unavailable: fail closed */ }
  return keepProcTable(Date.now(), parseProcTable(out));
}
const PROC_TABLE_ARGS = ["-A", "-o", "pid=,ppid=,lstart="];
function parseProcTable(out: string | null): Map<number, Proc> {
  const table = new Map<number, Proc>();
  for (const line of (out ?? "").split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (m) table.set(Number(m[1]), { ppid: Number(m[2]), start: m[3] });
  }
  return table;
}
/** Cache a table (an empty one too: a failed read answers unknown for the cache window) and remember this process's birth. */
function keepProcTable(at: number, table: Map<number, Proc>): Map<number, Proc> {
  cache = { at, table };
  for (const pid of [process.pid, process.ppid]) {
    if (residentStart.has(pid)) continue;
    const start = table.get(pid)?.start;
    if (start) residentStart.set(pid, start);
  }
  return table;
}

const LOCKED_TABLE_MAX_MS = 5_000;
export function procTable(maxAgeMs = 2_000): Map<number, Proc> {
  const snapshot = snapshots.getStore();
  if (snapshot && (!snapshot.active || performance.now() - snapshot.at > 5000)) return new Map();
  if (snapshot?.table) return snapshot.table;
  // T968: under the store write lock, only a table read before it answers (at most LOCKED_TABLE_MAX_MS old, as a snapshot's);
  // none is an empty table, which proof-required callers already treat as unknown. Never a read, warm cache or cold.
  if (underWriteLock()) {
    if (cache && Date.now() - cache.at < LOCKED_TABLE_MAX_MS) return cache.table;
    noteLockedMiss("a process table read");
    return new Map();
  }
  const table = onProcLoop() ? loopProcTable(maxAgeMs) : readProcTable(maxAgeMs);
  return snapshot ? snapshot.table = table : table;
}
/** T997: on the MCP loop, the table this call's prefetch read or judged fresh (T1037), or one still fresh; else empty (unknown). Never reads. */
function loopProcTable(maxAgeMs: number): Map<number, Proc> {
  if (cache && (cache.at >= loopSeams.sinceTable || Date.now() - cache.at < maxAgeMs)) return cache.table;
  noteLoopMiss("a process table read");
  return new Map();
}

/** T969: under the store write lock, true when no process table read before the lock answers (procTable() would be empty and
 *  every recorded start unconfirmed). Reads nothing and records nothing. */
export function lockedTableUnknown(): boolean {
  if (!underWriteLock() || currentProcView()) return false;
  const snapshot = snapshots.getStore();
  if (snapshot && (!snapshot.active || performance.now() - snapshot.at > 5000)) return true;
  if (snapshot?.table) return snapshot.table.size === 0;
  return !(cache && cache.table.size && Date.now() - cache.at < LOCKED_TABLE_MAX_MS);
}

/** Birth time in the table's raw lstart format. This process and its parent answer from memory (residentStartOf), never a read:
 *  on the MCP loop (T997) the prefetch reads no table for them, so a table lookup there was empty once the cache aged out (T1000). */
export const procStart = (pid: number | null | undefined): string | null => {
  if (!pid) return null;
  const probed = residentStartOf(pid) ? undefined : probedProc(pid);
  return residentStartOf(pid) ?? (probed !== undefined ? (probed === "gone" ? null : probed.start) : procTable().get(pid)?.start ?? null);
};

/**
 * T1071: per-pid kernel reads (proc-reader.ts) a prefetch took in place of a full `ps -A` table, in the table's own row format, so
 * a pid they cover answers exactly as that table's row would (absent when gone). Kept only when the kernel decided every pid asked;
 * any pid it left undecided (another user's process, a zombie) makes the prefetch read the full table instead. A covered pid
 * answers under the same freshness rules as the table; any other pid still reads the table (on the loop, unknown).
 */
let probes: { at: number; map: Map<number, Proc | "gone"> } | null = null;
/** Probes cover at most this many pids; more read one full table. */
const PROBE_MAX = 256;
/** ps's lstart in the C locale (`%c`: `%a %b %e %H:%M:%S %Y`) for an epoch second, in this process's time zone, as ps prints it. */
export function localLstart(sec: number): string {
  const d = new Date(sec * 1000), two = (n: number) => String(n).padStart(2, "0");
  return `${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getDay()]} ${Object.keys(PS_MONTHS)[d.getMonth()]} ${String(d.getDate()).padStart(2, " ")} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())} ${d.getFullYear()}`;
}
/** A probed pid's row (or "gone") while it may answer where the cached table would; undefined: not probed, or no longer fresh. */
export function probedProc(pid: number): Proc | "gone" | undefined {
  // A full table read since answers; so does an MBXRPC1 request's own fresh view (T935), which never shares a read.
  if (!probes || (cache && cache.at >= probes.at) || currentProcView()) return undefined;
  const p = probes.map.get(pid);
  if (p === undefined) return undefined;
  const snapshot = snapshots.getStore();
  if (snapshot && (!snapshot.active || performance.now() - snapshot.at > 5000)) return undefined;
  if (snapshot?.table?.size) return undefined; // the scope already holds a full table: it answers, so the scope stays consistent
  const age = Date.now() - probes.at;
  if (underWriteLock()) return age < LOCKED_TABLE_MAX_MS ? p : undefined;
  if (onProcLoop()) return probes.at >= loopSeams.sinceTable || age < 2_000 ? p : undefined;
  return age < 2_000 ? p : undefined;
}
/** Read `pids` from the kernel and keep them as probes. False (nothing kept) when there is no reader, it failed, or any pid is undecided. */
async function probeProcs(pids: number[]): Promise<boolean> {
  if (!pids.length || pids.length > PROBE_MAX || procSeams.platform !== "darwin" || kernelReaderSeams.perl === null) return false;
  const at = Date.now(), read = await readKernelProcs(pids, KERNEL_READ_MAX_MS);
  if (!read) return false;
  const map = new Map<number, Proc | "gone">();
  for (const pid of pids) {
    const k = read.get(pid), ms = k && k !== "gone" ? recordedStartEpochMs(k.start) : null;
    if (k === "gone") map.set(pid, "gone");
    else if (k && ms !== null) map.set(pid, { ppid: k.ppid, start: localLstart(ms / 1000) });
    else return false;
  }
  probes = { at, map };
  for (const pid of [process.pid, process.ppid]) { const p = map.get(pid); if (p && p !== "gone" && !residentStart.has(pid)) residentStart.set(pid, p.start); }
  return true;
}

/** Remembered birth time when `pid` is this process or its current parent. Null means a table read is still required. */
export function residentStartOf(pid: number | null | undefined): string | null {
  if (pid !== process.pid && pid !== process.ppid) return null;
  return residentStart.get(pid) ?? null;
}

/** Is this the same live process that was recorded (pid + start time)? Rows without a start time fall back to pid liveness. */
export const sameProcess = (pid: number | null | undefined, start: string | null | undefined): boolean => sameProcessState(pid, start) === true;

/** T1104: sameProcess with "could not be read" kept apart (null), decided by the same single read: a second read that answers
 *  cannot turn a failed one into "gone". Only a recorded start can be null; without one, pid liveness answers. */
export function sameProcessState(pid: number | null | undefined, start: string | null | undefined): boolean | null {
  if (!pid) return false;
  const known = start ? residentStartOf(pid) : null;
  if (known) return known === start;
  const probed = probedProc(pid); // T1071: a pid this call's prefetch probed answers as its table row would
  if (probed !== undefined) return probed !== "gone" && (!start || probed.start === start);
  // T935: inside an MBXRPC1 request, the request's fresh read of this pid answers (its birth is in lease format: compare moments).
  const view = currentProcView();
  if (view) {
    const p = view.lookup(pid);
    if (p === "gone") return false;
    if (p) return !start || p.start === start || (recordedStartEpochMs(start) ?? NaN) === recordedStartEpochMs(p.start);
  }
  const t = view ? new Map<number, Proc>() : procTable();
  if (t.size) { const p = t.get(pid); return !!p && (!start || p.start === start); }
  if (start) return null; // can't inspect processes: a recorded start time can't be confirmed
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
}

/** For authorization: the row must carry a start time and the live process must match it. Unknown = no.
 *  This process and its parent answer from the birth remembered on the first table read and do not spawn (T591 AC3). */
export function provenProcess(pid: number | null | undefined, start: string | null | undefined): boolean {
  if (!pid || !start) return false;
  const known = residentStartOf(pid);
  if (known) return known === start;
  return (currentProcView() !== null || probedProc(pid) !== undefined || procTable().size > 0) && sameProcess(pid, start);
}

/** This process's ancestors, nearest first (the shell, the agent CLI, its parents …). */
export function ancestors(pid = process.pid, max = 16): number[] {
  const t = procTable(), out: number[] = [];
  for (let p = t.get(pid)?.ppid; p && p > 1 && out.length < max; p = t.get(p)?.ppid) out.push(p);
  return out;
}

/** Lease-format evidence from one full process table: BSD one-second birth resolution, rendered in UTC. */
export type PsEvidence = { zombie: boolean; start: string };
const PS_EVIDENCE_TIMEOUT_MS = 1000;
/** A successful table answers every pid for this long (the T206 evidence cache window); a failed read is never kept. */
const PS_EVIDENCE_MAX_AGE_MS = 1000;
let psEvidence: { at: number; table: Map<number, PsEvidence> } | null = null;

/**
 * Every process's lease evidence from one `ps -A` (T332). On macOS `ps -p <a,b,…>` costs 0.3-0.7 s (it hit the 1 s
 * timeout under load), while the full table costs about 30 ms; filtering in process answers any number of pids from one read
 * (T954: a cold lookup of one or two pids reads one `ps -p <pid>` each instead, in identity-leases.ts). Start strings are byte-identical to the former `ps -p` read: `ps-utc:` plus lstart in UTC with whitespace collapsed.
 * Returns null when ps fails or times out; that failure is not cached, so the next call reads again.
 */
export function psEvidenceTable(maxAgeMs = PS_EVIDENCE_MAX_AGE_MS, timeoutMs = PS_EVIDENCE_TIMEOUT_MS): { at: number; table: Map<number, PsEvidence> } | null {
  if (psEvidence && performance.now() - psEvidence.at <= maxAgeMs) return psEvidence;
  if (underWriteLock()) { noteLockedMiss("a ps evidence table read"); return null; } // T968: no read under the lock; null is unknown
  if (onProcLoop()) { // T997: this call's prefetch answers, else unknown
    if (psEvidence && psEvidence.at >= loopSeams.sinceMono) return psEvidence;
    noteLoopMiss("a ps evidence table read");
    return null;
  }
  noteProcRead("a ps evidence table read");
  const at = performance.now(); // taken before the spawn: a slow read does not extend its own freshness
  processEvidenceSpawns.count += 1;
  let out: string;
  try { out = procSeams.ps(PS_EVIDENCE_ARGS, { timeout: timeoutMs, stdio: ["ignore", "pipe", "ignore"], env: PS_UTC_ENV() }); } catch { return null; }
  return keepPsEvidence(at, out);
}
const PS_EVIDENCE_ARGS = ["-A", "-o", "pid=,stat=,lstart="];
function keepPsEvidence(at: number, out: string): { at: number; table: Map<number, PsEvidence> } | null {
  const table = new Map<number, PsEvidence>();
  for (const line of out.split("\n")) {
    const m = /^\s*(\d+)\s+(\S+)\s+([A-Z][a-z]{2} [A-Z][a-z]{2}\s+\d{1,2} \d{2}:\d{2}:\d{2} \d{4})\s*$/.exec(line);
    if (m) table.set(Number(m[1]), { zombie: m[2].includes("Z"), start: `ps-utc:${m[3].replace(/\s+/g, " ")}` });
  }
  if (!table.size) return null; // a table with no rows (not even ps itself) is not evidence that anything died
  return psEvidence = { at, table };
}

/** The evidence table while it is still fresh (on the MCP loop, also the one this call's prefetch relied on), else null. Never reads ps. */
export const warmPsEvidenceTable = (): { at: number; table: Map<number, PsEvidence> } | null =>
  psEvidence && (performance.now() - psEvidence.at <= PS_EVIDENCE_MAX_AGE_MS || (onProcLoop() && psEvidence.at >= loopSeams.sinceMono)) ? psEvidence : null;

export const _resetPsEvidenceCache = () => { psEvidence = null; };

/** A prefetch re-reads a table this close to the end of its cache window, so it cannot expire while the handler runs. */
const LOOP_REFRESH_MARGIN_MS = 500;
/** Each prefetch read gets this long; past it the read answers nothing and the handler's lookups are unknown. */
const LOOP_READ_TIMEOUT_MS = 1000;
let tableRead: Promise<void> | null = null, evidenceRead: Promise<number | null> | null = null;
/**
 * T997: read the process table and the ps evidence table off the event loop, for an MCP tool call about to run its synchronous
 * handler under onEventLoop. `pids` are the processes the handler may judge (lease holders, sessions); `settled(pid)` is true when
 * that pid's lease evidence is already cached. A pid that is gone, or that this process answers from memory, needs no read, so a
 * steady call spawns nothing (T591 AC3). Otherwise a table near the end of its cache window is read again, and the evidence table
 * is too when it misses a live pid, as psEvidenceTable(0) would for a process born since. Concurrent calls share one read. Returns
 * the call's start, from which reads answer on the loop; T1030: its `mono` is no later than the start of the evidence read the call
 * awaited (its own or a shared one) or of the table it judged fresh, so that table answers on the loop however slow the read was.
 * T1037: likewise its `table` is no later than the process table it judged fresh, so a session's birth answers from that table
 * when the call waits past the table's 2 s window (a slow evidence read under load); `wall` stays the call's start (loopArgv0).
 * A process born since is absent from it and so stays unknown (probed alive, no start), never dead. Never rejects: a failed or timed-out read is unknown. `argv` (a takeover's
 * provider walk) also reads every process's argv0 (loopArgv0) and a process table near the end of its window.
 */
export async function prefetchProcEvidence(pids: () => number[] = () => [], settled: (pid: number) => boolean = () => false,
  opts: { argv?: boolean; probe?: boolean } = {}): Promise<{ wall: number; mono: number; table: number; call: number }> {
  const fresh = loopSeams.fresh, wall = Date.now(), call = performance.now(), since = { wall, mono: call, table: wall, call };
  if (procSeams.platform === "linux") return since;
  const asked = validPids([process.pid, process.ppid, ...pids()]), live = asked.filter((pid) => !probeGone(pid));
  const reads: Promise<unknown>[] = [];
  const needsTable = opts.argv || live.some((pid) => residentStartOf(pid) === null);
  const stale = !cache || Date.now() - cache.at >= 2_000 - LOOP_REFRESH_MARGIN_MS;
  // T1071: `probe` (a send's pre-commit prefetch, whose handler judges only the pids asked) replaces a stale table with kernel
  // reads of just those pids (gone ones too, so their lookups answer), when the kernel decides every one; else the full table,
  // as before. Other calls (receipts walk holders' ancestors, a takeover reads argv0) always read the full table.
  if (opts.probe && !fresh && !opts.argv && needsTable && stale && await probeProcs(asked.filter((pid) => residentStartOf(pid) === null))) { /* probes answer */ }
  else if (fresh || (needsTable && stale)) {
    reads.push(tableRead ??= (async () => {
      processEvidenceSpawns.count += 1;
      const out = await procSeams.psAsync(PROC_TABLE_ARGS, { env: { ...process.env, LC_ALL: "C" }, timeout: LOOP_READ_TIMEOUT_MS }).catch(() => null);
      keepProcTable(Date.now(), parseProcTable(out));
    })().finally(() => { tableRead = null; }));
  } else if (needsTable && cache) since.table = Math.min(wall, cache.at); // judged fresh: it answers even if the handler runs past its window
  // A cached answer may age out while this call waits for the table, so the kernel reads those pids again too.
  let open = reads.length ? live : live.filter((pid) => !settled(pid));
  // T1077: the kernel reader decides just these pids; one `ps -A` of a loaded host outlives its timeout, and every session sharing
  // it was then told "process status is unknown". What the kernel leaves undecided still reads the table.
  if (!fresh && open.length) open = await kernelEvidence(open);
  open = open.filter((pid) => !settled(pid));
  const kept = psEvidence, table = kept?.table;
  let evidenceAt: Promise<number | null> | number | null = null;
  if (fresh || (open.length && (!table || performance.now() - kept!.at > PS_EVIDENCE_MAX_AGE_MS - LOOP_REFRESH_MARGIN_MS || open.some((pid) => !table.has(pid))))) {
    reads.push(evidenceAt = evidenceRead ??= (async () => {
      const at = performance.now();
      processEvidenceSpawns.count += 1;
      const out = await procSeams.psAsync(PS_EVIDENCE_ARGS, { env: PS_UTC_ENV(), timeout: LOOP_READ_TIMEOUT_MS }).catch(() => null);
      return out !== null && keepPsEvidence(at, out) ? at : null;
    })().finally(() => { evidenceRead = null; }));
  } else if (open.length) evidenceAt = kept!.at; // judged fresh: it answers even if the handler runs past its window
  if (opts.argv) {
    argv0 = null; // an earlier call's read never answers for this one
    reads.push((async () => {
      const at = Date.now();
      const out = await procSeams.psAsync(["-A", "-ww", "-o", "pid=,args="], { env: { ...process.env, LC_ALL: "C" }, timeout: LOOP_READ_TIMEOUT_MS }).catch(() => null);
      if (out === null) return;
      const map = new Map<number, string>();
      for (const line of out.split("\n")) {
        const m = /^\s*(\d+)\s*(.*)$/.exec(line);
        if (m) map.set(Number(m[1]), (m[2] ?? "").trim().split(/\s+/, 1)[0] ?? "");
      }
      argv0 = { at, map };
    })());
  }
  await Promise.all(reads);
  const at = await evidenceAt;
  if (at !== null) since.mono = Math.min(since.mono, at);
  return since;
}
/** T1077: where a prefetch keeps lease evidence the kernel reader answered (identity-leases.ts registers its per-pid cache). */
export const leaseEvidenceSink: { keep: ((pid: number, at: number, p: { start: string } | "gone") => boolean) | null } = { keep: null };
/** Read `pids` from the kernel into the lease evidence cache; returns the ones still undecided. This process's own birth stays with ps. */
async function kernelEvidence(pids: number[]): Promise<number[]> {
  const keep = leaseEvidenceSink.keep, want = pids.filter((pid) => pid !== process.pid);
  if (!keep || !want.length || want.length > PROBE_MAX || !kernelReaderOn()) return pids;
  const at = performance.now(), read = await readKernelProcs(want, KERNEL_READ_MAX_MS);
  return pids.filter((pid) => { const p = read?.get(pid); return !p || !keep(pid, at, p); });
}
let argv0: { at: number; map: Map<number, string> } | null = null;
/** T997: on the MCP loop, every process's argv0 as this call's prefetch read it (`ps -ww -o args=`, first word); null when the call
 *  read none or the read failed, which callers treat as unknown. */
export const loopArgv0 = (): Map<number, string> | null => argv0 && argv0.at >= loopSeams.sinceWall ? argv0.map : null;
/** T997: run an MCP tool's synchronous handler on the loop: process reads answer from what was read since `since`, or unknown. */
export function onEventLoop<T>(since: { wall: number; mono: number; table?: number; call?: number }, fn: () => T): T {
  const prior = { depth: loopSeams.depth, sinceWall: loopSeams.sinceWall, sinceMono: loopSeams.sinceMono, sinceTable: loopSeams.sinceTable, sinceCall: loopSeams.sinceCall };
  Object.assign(loopSeams, { depth: prior.depth + 1, sinceWall: since.wall, sinceMono: since.mono, sinceTable: since.table ?? since.wall, sinceCall: since.call ?? Infinity });
  try { return fn(); } finally { Object.assign(loopSeams, prior); }
}

// ---- T935: targeted, fresh process reads for one MBXRPC1 request -------------------------------------------------------

/** One process from a targeted read: its parent, and its birth in lease format (`ps-utc:` lstart, or Linux `linux:` ticks). */
export type FreshProc = { ppid: number; start: string };
/** A read's answer for one pid: the process, "gone" (proven: ESRCH or a zombie), or null (unknown: the read failed). */
export type FreshRead = FreshProc | "gone" | null;
const psAsync = (args: string[], timeoutMs: number) => new Promise<string>((resolve, reject) => execFile("ps", args, { encoding: "utf8", timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, env: PS_UTC_ENV() },
  // Exit 1 with no row: no such pid (freshFrom confirms it with ESRCH).
  (e, out) => (e && (e as { code?: unknown }).code !== 1 ? reject(e) : resolve(out ?? ""))));
const PS_UTC_ENV = () => ({ ...process.env, TZ: "UTC", LC_ALL: "C", LANG: "C" });
const PS_ROW = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+([A-Z][a-z]{2} [A-Z][a-z]{2}\s+\d{1,2} \d{2}:\d{2}:\d{2} \d{4})\s*$/;
/** Up to this many pids are read one `ps -p` each (about 2.5 ms, in parallel when async); more read one full table (about 30 ms).
 *  Never `ps -p <list>`: on macOS a list costs 0.25-0.7 s (T332). */
const TARGETED_MAX = 8;
const psArgs = (pids: number[]) => pids.length === 1 ? ["-o", "pid=,ppid=,stat=,lstart=", "-p", String(pids[0])] : ["-A", "-o", "pid=,ppid=,stat=,lstart="];
const probeGone = (pid: number) => { try { process.kill(pid, 0); return false; } catch (e) { return (e as NodeJS.ErrnoException).code === "ESRCH"; } };
/** Each pid's answer from ps output (null output: the read failed). A pid missing from a successful read is gone only on ESRCH. */
function freshFrom(pids: number[], out: string | null, into: Map<number, FreshRead>) {
  const rows = new Map<number, { ppid: number; zombie: boolean; start: string }>();
  for (const line of (out ?? "").split("\n")) {
    const m = PS_ROW.exec(line);
    if (m) rows.set(Number(m[1]), { ppid: Number(m[2]), zombie: m[3].includes("Z"), start: `ps-utc:${m[4].replace(/\s+/g, " ")}` });
  }
  for (const pid of pids) {
    const r = rows.get(pid);
    into.set(pid, r ? (r.zombie ? "gone" : { ppid: r.ppid, start: r.start }) : out !== null && probeGone(pid) ? "gone" : null);
  }
}
function linuxFresh(pid: number): FreshRead {
  const p = readLinuxProcess(pid);
  return p ? (p.dead ? "gone" : { ppid: p.ppid, start: p.start }) : probeGone(pid) ? "gone" : null;
}
const validPids = (pids: Iterable<number>) => [...new Set(pids)].filter(p => Number.isSafeInteger(p) && p > 0);

/** T935: on the RPC worker, reads several pids in parallel on the daemon thread while the worker waits; unset elsewhere. */
export const procParallel: { readSync: ((pids: number[], timeoutMs: number) => Map<number, FreshRead>) | null } = { readSync: null };

/** Read `pids` now, synchronously. Nothing is cached: every call reads. */
export const readProcsFresh = (pids: Iterable<number>, timeoutMs = 1000): Map<number, FreshRead> => {
  const want = validPids(pids);
  // T968: under the store write lock nothing is read: every pid is unknown (null), so the check refuses or retries after it.
  if (underWriteLock()) {
    if (want.length) noteLockedMiss("a fresh process read");
    return new Map(want.map((pid) => [pid, null]));
  }
  if (want.length && onProcLoop()) { // T997: never a synchronous read on the MCP loop; unknown
    noteLoopMiss("a fresh process read");
    return new Map(want.map((pid) => [pid, null]));
  }
  if (want.length) noteProcRead("a fresh process read");
  return procReadSeams.readSync(want, timeoutMs);
};
/** Read `pids` now, in parallel. Nothing is cached: every call reads. */
export const readProcsFreshAsync = (pids: Iterable<number>, timeoutMs = 1000): Promise<Map<number, FreshRead>> => procReadSeams.readAsync(validPids(pids), timeoutMs);

/** T964: on macOS the persistent kernel reader (proc-reader.ts) answers first; ps reads only what it left undecided. */
const kernelReaderOn = () => procSeams.platform === "darwin" && kernelReaderSeams.perl !== null;
/** The reader's share of a read's timeout (at most this, and at most half): ps always keeps the rest for its fallback. */
const KERNEL_READ_MAX_MS = 200;

/** /proc on Linux (sync either way), else one `ps -p` per pid (the daemon thread's parallel read on the RPC worker; there, T964,
 *  the daemon thread's kernel reader answers first, even for one pid). */
function readSyncImpl(want: number[], timeoutMs: number): Map<number, FreshRead> {
  const out = new Map<number, FreshRead>();
  if (procSeams.platform === "linux") { for (const pid of want) out.set(pid, linuxFresh(pid)); return out; }
  if (procParallel.readSync && want.length && want.length <= TARGETED_MAX && (want.length > 1 || kernelReaderOn())) return procParallel.readSync(want, timeoutMs);
  const run = (group: number[]) => {
    processEvidenceSpawns.count += 1;
    let text: string | null;
    try { text = procSeams.ps(psArgs(group), { env: PS_UTC_ENV(), timeout: timeoutMs, stdio: ["ignore", "pipe", "ignore"] }); }
    catch (e) { const so = (e as { status?: number; stdout?: unknown }); text = so.status === 1 && typeof so.stdout === "string" ? so.stdout : null; }
    freshFrom(group, text, out);
  };
  if (want.length > TARGETED_MAX) run(want); else for (const pid of want) run([pid]);
  return out;
}

async function readAsyncImpl(want: number[], timeoutMs: number): Promise<Map<number, FreshRead>> {
  const out = new Map<number, FreshRead>();
  if (procSeams.platform === "linux") { for (const pid of want) out.set(pid, linuxFresh(pid)); return out; }
  // T964: the kernel reader's answers stand; any pid it left undecided, or every pid when it failed, reads ps with the time left.
  // T965: at most TARGETED_MAX pids a read, so an answer line never nears the reader's 64 KiB cap; more read one ps table.
  const began = performance.now(), kernel = kernelReaderOn() && want.length <= TARGETED_MAX ? await readKernelProcs(want, Math.min(KERNEL_READ_MAX_MS, Math.floor(timeoutMs / 2))) : null;
  const rest = want.filter((pid) => { const k = kernel?.get(pid); if (k) out.set(pid, k); return !k; });
  if (!rest.length) return out;
  const left = Math.floor(timeoutMs - (performance.now() - began));
  if (left < 1) { for (const pid of rest) out.set(pid, null); return out; }
  const groups = rest.length > TARGETED_MAX ? [rest] : rest.map(p => [p]);
  await Promise.all(groups.map(async (group) => {
    processEvidenceSpawns.count += 1;
    const text = await psAsync(psArgs(group), left).catch(() => null);
    freshFrom(group, text, out);
  }));
  return out;
}
/** Test seam: the platform's targeted readers, as one interface on every platform. Production code never reassigns them. */
export const procReadSeams: { readSync: (pids: number[], timeoutMs: number) => Map<number, FreshRead>; readAsync: (pids: number[], timeoutMs: number) => Promise<Map<number, FreshRead>> } = {
  readSync: readSyncImpl, readAsync: readAsyncImpl,
};

/**
 * T935: the process evidence of one MBXRPC1 request, read after the request arrived and never shared with another request,
 * connection or peer. A lookup answers from this request's read until VIEW_MAX_AGE_MS after it arrived (T1106: counted from its
 * start, a read slower than that was already stale, and a slow host read every pid of a walk again), else reads again; an
 * unknown answer is never kept, so the next lookup (a retry) reads again. `asked` is every pid the request looked up, so the
 * connection's next request can read them up front, in parallel.
 */
export class ProcView {
  static readonly VIEW_MAX_AGE_MS = 250;
  readonly asked = new Set<number>();
  private readonly seen = new Map<number, { at: number; done: number; p: FreshProc | "gone" }>();
  private readonly deadlineAt: number;
  /** Reads older than this (performance.now()) never answer: a re-check sets it to its own start (since). */
  private notBefore = -Infinity;
  /** deadlineAt (Date.now() ms): each read gets only the time left, at most 1 s; past it a lookup is unknown and reads nothing. */
  constructor(deadlineAt = Infinity) { this.deadlineAt = deadlineAt; }
  private left() { return Math.min(1000, this.deadlineAt - Date.now()); }
  private keep(at: number, reads: Map<number, FreshRead>) {
    const done = performance.now();
    for (const [pid, p] of reads) { if (p) this.seen.set(pid, { at, done, p }); else this.seen.delete(pid); }
  }
  async prefetch(pids: Iterable<number>): Promise<void> {
    const at = performance.now(), ms = this.left();
    if (ms >= 1) this.keep(at, await readProcsFreshAsync(pids, ms));
  }
  /** Until the returned restore runs, only reads taken from now on answer (a lease re-check reads fresh, never reuses). */
  since(): () => void { const prior = this.notBefore; this.notBefore = performance.now(); return () => { this.notBefore = prior; }; }
  lookupMany(pids: Iterable<number>): Map<number, FreshRead> {
    const now = performance.now(), out = new Map<number, FreshRead>(), missing: number[] = [];
    for (const pid of validPids(pids)) {
      this.asked.add(pid);
      const s = this.seen.get(pid);
      if (s && s.at >= this.notBefore && now - s.done <= ProcView.VIEW_MAX_AGE_MS) out.set(pid, s.p); else missing.push(pid);
    }
    const ms = this.left();
    if (missing.length && ms < 1) for (const pid of missing) out.set(pid, null); // past the deadline: unknown, nothing read
    else if (missing.length) {
      const at = performance.now(), reads = readProcsFresh(missing, ms);
      this.keep(at, reads);
      for (const [pid, p] of reads) out.set(pid, p);
    }
    return out;
  }
  lookup(pid: number): FreshRead { return this.lookupMany([pid]).get(pid) ?? null; }
  /** T958: the parents this request's reads so far show between `from` and `until` (both excluded), nearest first, at most `max`;
   *  none when `from` is `until` (a walk that visits no parent).
   *  Reads nothing: a re-check passes them to its own fresh lookupMany, so its ancestry walk costs one parallel read. */
  readChain(from: number, until: number, max: number): number[] {
    const out: number[] = [];
    for (let at = from; from !== until && out.length < max;) {
      const s = this.seen.get(at), up = s && s.p !== "gone" ? s.p.ppid : 0;
      if (up <= 0 || up === until || up === from || out.includes(up)) break;
      out.push(up); at = up;
    }
    return out;
  }
  /** A process table over this view for an ancestry walk: get/has read on demand. `unknown` turns true once a lookup could not
   *  be answered, so a walk broken by a failed read is unknown, never a refusal. Only get and has are served. */
  table(): Map<number, Proc> & { unknown: boolean } {
    const view = this;
    return new (class extends Map<number, Proc> {
      unknown = false;
      override get(pid: number) { const p = view.lookup(pid); if (p === null) this.unknown = true; return p && p !== "gone" ? p : undefined; }
      override has(pid: number) { return this.get(pid) !== undefined; }
    })();
  }
}
const views = new AsyncLocalStorage<ProcView>();
/** The request view process evidence answers from, when an MBXRPC1 request is running; else null (the CLI's own reads). */
export const currentProcView = (): ProcView | null => views.getStore() ?? null;
export const withProcView = <T>(view: ProcView, fn: () => T): T => views.run(view, fn);
/** T929: the cached process table when a read answered (not empty) at most maxAgeMs ago, else null. Never reads ps. */
export const cachedProcTable = (maxAgeMs: number): Map<number, Proc> | null => cache && cache.table.size && Date.now() - cache.at < maxAgeMs ? cache.table : null;
/** T957: drop the cached tables (not this process's remembered birth), so the next lookup reads a process born since: the daemon's
 *  relay proves a new shim without a full table and then calls this, as its full read used to refresh the cache. */
export const expireProcTables = (): void => { cache = null; psEvidence = null; probes = null; };
export const _resetProcCache = () => { cache = null; psEvidence = null; probes = null; residentStart.clear(); };

/**
 * The session id Claude Code currently records for its process `pid` (<config dir>/sessions/<pid>.json). /clear, /resume
 * and compaction rewrite it while the same process (and its mbx MCP server) lives on, so it is read fresh each time.
 * T1045: the config dir is CLAUDE_CONFIG_DIR when set (Orca's profiles set it; the file is never under ~/.claude then),
 * else ~/.claude. Every child of that Claude (this MCP server, its hooks, the statusline) inherits the variable.
 */
export function claudeSessionId(pid: number, start?: string | null, profile?: ClaudeProfile): string | null {
  try {
    const file = JSON.parse(readFileSync(claudeSessionFile(pid, profile), "utf8")), id = file?.sessionId;
    if (typeof id !== "string" || !id.trim()) return null;
    // T1075: with `start` (the live process's birth; null when unknown), a file that records its process birth must record
    // this one: a file an earlier process with this pid left behind names another conversation, and an unknown birth proves nothing.
    // Claude writes procStart as a UTC lstart with no prefix ("Sat Dec 26 05:03:22 2026"), so it is read as ps-utc. That is
    // whole seconds, while a Linux start (boot time plus ticks) has sub-second precision and a rounded boot time: one
    // process differs by under 2 s, and a pid is never reused within that.
    const recorded = typeof file.procStart === "string" && file.procStart ? (/^[A-Z]/.test(file.procStart) ? `ps-utc:${file.procStart}` : file.procStart) : null;
    if (start !== undefined && recorded) {
      if (!start) return null;
      const a = recordedStartEpochMs(recorded), b = recordedStartEpochMs(start);
      if (a === null || b === null ? !recordedStartMatches(recorded, start) : Math.abs(a - b) >= 2_000) return null; // unparseable: exact match only
    }
    return id;
  } catch { return null; }
}
// T1078: a relay serves shims with different profiles. Resolve relative paths from the shim's working directory.
type ClaudeProfile = { env: NodeJS.ProcessEnv; cwd: string };
const claudeSessionFile = (pid: number, profile?: ClaudeProfile) => {
  const env = profile?.env ?? process.env;
  const dir = env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), ".claude");
  return join(profile ? resolve(profile.cwd, dir) : dir, "sessions", `${pid}.json`);
};

const PS_LSTART_RE = /^[A-Z][a-z]{2} ([A-Z][a-z]{2})\s+(\d{1,2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;
const PS_MONTHS: Record<string, number> = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
/** Epoch ms for any recorded start format: `linux:boot:ticks`, `ps-utc:` (UTC lstart), or procTable's
 *  raw local-zone lstart. Null when the string is none of those — unparseable is never proof of reuse. */
export function recordedStartEpochMs(start: string): number | null {
  if (start.startsWith("linux:")) {
    const ticks = Number(start.split(":")[2]);
    try {
      const btime = Number(/btime (\d+)/.exec(readFileSync("/proc/stat", "utf8"))?.[1]);
      return Number.isFinite(ticks) && Number.isFinite(btime) ? btime * 1000 + ticks * 10 : null; // USER_HZ is 100
    } catch { return null; }
  }
  const utc = start.startsWith("ps-utc:");
  const m = PS_LSTART_RE.exec(utc ? start.slice("ps-utc:".length) : start);
  if (!m) return null;
  return utc ? Date.UTC(Number(m[6]), PS_MONTHS[m[1]], Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]))
    : new Date(Number(m[6]), PS_MONTHS[m[1]], Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5])).getTime();
}

/** The same recorded process birth across formats: mcp-process rows record procStart's raw lstart (or
 *  linux: ticks) while lease evidence is ps-utc. Returns false only when both starts parse and name
 *  different moments (a reused pid); an unparseable start is not proof of reuse, so the row keeps. */
export function recordedStartMatches(recorded: string, live: string): boolean {
  if (recorded === live) return true;
  const a = recordedStartEpochMs(recorded), b = recordedStartEpochMs(live);
  return a === null || b === null ? true : a === b;
}

/** The process start as epoch ms, comparable with ISO timestamps (T337 review: reject a session row older than its process). */
export function procStartEpochMs(pid: number): number | null {
  const start = procStart(pid);
  return start ? recordedStartEpochMs(start) : null;
}

/** Resolve a Grok registry in the calling shim's profile, never in the relay's home. */
export function grokSessionsFile(env = process.env, cwd = process.cwd()): string | null {
  if (env.MBX_GROK_SESSIONS_FILE) return resolve(cwd, env.MBX_GROK_SESSIONS_FILE);
  const home = env.HOME || env.USERPROFILE || (env === process.env ? homedir() : undefined);
  const dir = env.GROK_HOME || (home && join(home, ".grok"));
  return dir ? resolve(cwd, dir, "active_sessions.json") : null;
}
/** The grok CLI tracks live sessions in active_sessions.json: [{session_id, pid, cwd, opened_at}].
 *  T337: this MCP server is that grok process's child, so a pid match names its session. Review:
 *  one process can host several sessions (forks, "+ New Agent") — never guess unless exactly one
 *  row matches; a row older than the process is a reused pid's leftover, never its session. */
export function grokSessionId(pid: number, file = grokSessionsFile()): string | null {
  if (!file) return null;
  try {
    const rows = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (!Array.isArray(rows)) return null;
    const matches = rows.filter((r): r is { session_id: string; opened_at?: unknown } =>
      !!r && typeof r === "object" && (r as { pid?: unknown }).pid === pid
      && typeof (r as { session_id?: unknown }).session_id === "string"
      && /^[A-Za-z0-9_-]{1,128}$/.test((r as { session_id: string }).session_id));
    if (matches.length !== 1) return null;
    const opened = typeof matches[0].opened_at === "string" ? Date.parse(matches[0].opened_at) : NaN;
    const startMs = procStartEpochMs(pid);
    if (Number.isFinite(opened) && startMs !== null && opened < startMs) return null;
    return matches[0].session_id;
  } catch { return null; } // malformed or half-written file: no session id
}

/** grok switches sessions in-process (/new, /clear, /resume): re-read the registry when it changes (review med 7). */
export function grokSessionTracker(pid: number, file = grokSessionsFile()): () => string | null {
  if (!file) return () => null;
  let stamp: string | null = null, id: string | null = null;
  return () => {
    let next: string | null = null;
    try { const s = statSync(file); next = `${s.ino}:${s.size}:${s.mtimeMs}`; } catch { /* no file yet */ }
    if (next === null) { stamp = null; return id = null; }
    if (next !== stamp) { stamp = next; id = grokSessionId(pid, file); }
    return id;
  };
}

/**
 * claudeSessionId for a caller that asks on every tool call and heartbeat (T326): the file is parsed again only when its
 * inode, size or modification time changed.
 */
export function claudeSessionTracker(pid: number, birth?: () => string | null, profile?: ClaudeProfile): () => string | null {
  let stamp: string | null = null, id: string | null = null;
  return () => {
    let next: string | null = null;
    try { const s = statSync(claudeSessionFile(pid, profile)); next = `${s.ino}:${s.size}:${s.mtimeMs}`; } catch { /* no file yet */ }
    if (next === null) { stamp = null; return id = null; }
    if (next !== stamp) {
      // T1075: an unknown birth leaves the file unread for now (re-read on the next call), never trusted.
      const start = birth ? birth() : undefined;
      id = claudeSessionId(pid, start, profile);
      stamp = start === null ? null : next;
    }
    return id;
  };
}
