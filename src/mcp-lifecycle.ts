// Process lifetime is independent of mailbox retirement: a reload proxy still owns the client transport.
import { execFileSync } from "node:child_process";
import { linkSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { z } from "zod";
import { inspectLeaseProcess, inspectLeaseProcesses, processGone, type ProcessEvidence } from "./identity-leases.ts";
import { LSOF, procSeams, recordedStartMatches, stdioEndpoint } from "./proc.ts";
import { readHandoverNote } from "./mcp-handover.ts";

const pid = z.number().int().min(2).max(2 ** 31 - 1);
const birth = z.string().min(1).max(300).nullable();
const recordSchema = z.object({
  v: z.literal(1), pid, start: birth,
  client: z.object({ pid, start: birth }).strict().nullable(),
  role: z.enum(["server", "proxy", "generation"]),
}).strict();
export type McpLifecycleRecord = z.infer<typeof recordSchema>;
type Client = NonNullable<McpLifecycleRecord["client"]>;
const unknown: ProcessEvidence = { alive: null, start: null };
const recordPath = (home: string, processPid: number) => join(home, "mcp-lifecycle", `${processPid}.json`);
const clientSchema = recordSchema.shape.client.unwrap();
const generationPath = (home: string, originalPid: number) => join(home, "mcp-generation", String(originalPid));
/** T1014: the generation record stays the plain {pid,start} an older build's proxy parses strictly; its sequence number lives in a
 *  `.v2` sibling holding {pid,start,seq}, which only the compare-and-set reads. */
const generationSchema = z.object({ pid, start: birth, seq: z.number().int().min(1).max(2 ** 31 - 1) }).strict();
type Generation = Client & { seq?: number };
const sequencePath = (home: string, originalPid: number) => `${generationPath(home, originalPid)}.v2`;
export const GENERATION_SEQ_ENV = "MBX_MCP_GENERATION";
export const generationSeq = (): number => { const n = Number(process.env[GENERATION_SEQ_ENV]); return Number.isSafeInteger(n) && n > 0 ? n : 0; };

type ConnectionClaim = { state: "held"; release(): void } | { state: "duplicate"; pid: number } | { state: "unknown" | "retry" };

/** macOS kernel addresses of fd 0 and fd 1 for each pid (`lsof -F pfd`, e.g. `0x3c9d…,0x6c0f…`); null when any is unreadable. */
export function lsofStdioAddresses(pids: number[]): Map<number, string> | null {
  let listing: string;
  try {
    listing = execFileSync(LSOF, ["-n", "-P", "-a", "-p", pids.join(","), "-d", "0,1", "-F", "pfd"], {
      encoding: "utf8", timeout: 1000, maxBuffer: 64 * 1024, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, LC_ALL: "C", LANG: "C" },
    });
  } catch { return null; }
  const fds = new Map<number, Map<string, string>>();
  let current: Map<string, string> | undefined, fd = "";
  for (const line of listing.split("\n")) {
    const value = line.slice(1);
    if (line[0] === "p") { current = new Map(); fds.set(Number(value), current); fd = ""; }
    else if (line[0] === "f") fd = value;
    else if (line[0] === "d" && current && (fd === "0" || fd === "1")) current.set(fd, value);
  }
  const result = new Map<number, string>();
  for (const processPid of pids) {
    const ends = [fds.get(processPid)?.get("0"), fds.get(processPid)?.get("1")];
    if (!ends.every(end => end && /^0x[0-9a-f]+$/i.test(end))) return null;
    result.set(processPid, ends.join(","));
  }
  return result;
}

/** Test seams (T564), like procSeams. Production code never reassigns them. */
export const connectionSeams: { endpoint: () => string | null; addresses: (pids: number[]) => Map<number, string> | null } = {
  endpoint: stdioEndpoint,
  addresses: lsofStdioAddresses,
};
// A live process's stdio addresses never change; the reexec handover loop retries the same owner many times.
const confirmed = new Map<string, Map<number, string> | null>();
export const _resetConnectionConfirmationsForTests = () => confirmed.clear();

/**
 * Publish the complete owner atomically; never infer a connection from its provider PID or session id.
 * T564: macOS reports stdio sockets with dev -1 and an inode that live, separate connections can share. A live owner of
 * the fstat key is a duplicate reader only when lsof shows the same kernel addresses on fd 0 and 1; a different connection
 * claims its own address-qualified key, and unreadable addresses keep serving (unknown) rather than exit.
 */
export function claimMcpConnection(home: string): ConnectionClaim {
  const endpoint = connectionSeams.endpoint();
  if (!endpoint || process.pid <= 1) return { state: "unknown" };
  const start = inspectLeaseProcess(process.pid).start;
  if (!start) return { state: "unknown" };
  const first = claimEndpoint(home, endpoint, start);
  if (first.state !== "duplicate" || !endpoint.startsWith("darwin:")) return first.state === "duplicate" ? { state: "duplicate", pid: first.pid } : first;
  const cacheKey = `${first.pid}:${first.start}`;
  if (!confirmed.has(cacheKey)) confirmed.set(cacheKey, connectionSeams.addresses([process.pid, first.pid]));
  const addresses = confirmed.get(cacheKey), own = addresses?.get(process.pid), owner = addresses?.get(first.pid);
  if (!own || !owner) return { state: "unknown" };
  if (own === owner) return { state: "duplicate", pid: first.pid };
  // The qualified key itself proves equal addresses, so a duplicate there needs no second lsof.
  const second = claimEndpoint(home, `${endpoint}|lsof:${own}`, start);
  return second.state === "duplicate" ? { state: "duplicate", pid: second.pid } : second;
}

type EndpointClaim = Exclude<ConnectionClaim, { state: "duplicate" }> | { state: "duplicate"; pid: number; start: string };
function claimEndpoint(home: string, endpoint: string, start: string): EndpointClaim {
  const dir = join(home, "mcp-connections"), path = join(dir, createHash("sha256").update(endpoint).digest("hex"));
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`, body = JSON.stringify({ pid: process.pid, start });
  const read = () => {
    try { if (statSync(path).size > 4096) return null; const r = clientSchema.safeParse(JSON.parse(readFileSync(path, "utf8"))); return r.success ? r.data : null; }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : null; }
  };
  const held = (): EndpointClaim => ({ state: "held", release() {
    const owner = read();
    if (owner?.pid === process.pid && owner.start === start) try { unlinkSync(path); } catch { /* Already released. */ }
  } });
  let guard: DatabaseSync | undefined;
  let temporary = false;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(tmp, body, { mode: 0o600, flag: "wx" }); temporary = true;
    try { linkSync(tmp, path); return held(); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    const owner = read();
    if (owner === undefined) return { state: "retry" }; // A concurrent stale-owner reap can remove it after EEXIST.
    if (!owner?.start) return { state: "unknown" };
    const live = inspectLeaseProcess(owner.pid);
    if (live.alive === true && live.start && owner.start === live.start)
      return owner.pid === process.pid ? held() : { state: "duplicate", pid: owner.pid, start: owner.start };
    if (!processGone(owner.start, live)) return { state: "unknown" };
    // Only stale recovery needs a short OS lock. Normal startup performs no SQLite work before initialize.
    guard = new DatabaseSync(`${path}.reap`);
    guard.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE");
    const current = read();
    if (!current || current.pid !== owner.pid || current.start !== owner.start) return { state: "retry" };
    if (!processGone(current.start, inspectLeaseProcess(current.pid))) return { state: "unknown" };
    unlinkSync(path);
    try { linkSync(tmp, path); return held(); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") return { state: "retry" }; throw error; }
  } catch (error) {
    return /locked|busy/i.test((error as Error).message) ? { state: "retry" } : { state: "unknown" };
  } finally {
    guard?.close();
    if (temporary) try { unlinkSync(tmp); } catch { /* No pending publication. */ }
  }
}

function readJson<T>(path: string, schema: z.ZodType<T>): T | null {
  try {
    if (statSync(path).size > 4096) return null;
    const parsed = schema.safeParse(JSON.parse(readFileSync(path, "utf8")));
    return parsed.success ? parsed.data : null;
  } catch { return null; }
}
const readGeneration = (home: string, originalPid: number): Client | null => readJson(generationPath(home, originalPid), clientSchema);

function writeJson(path: string, body: unknown): void {
  writeFileSync(`${path}.tmp`, JSON.stringify(body), { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}

/** The original proxy follows the newest generation, including its birth rather than PID alone. T1014: a write carrying `seq` is a
 *  compare-and-set on the sequence: it lands only over no numbered record, a lower number, or the same generation's own record (its
 *  birth), so a late spawn event at any depth never replaces a newer generation's record. The `.v2` number counts only while it names
 *  the generation the plain record names: a plain record written later by an older build never stays blocked by a stale number. */
export function recordMcpGeneration(home: string, originalPid: number, next: Generation): void {
  const path = generationPath(home, pid.parse(originalPid));
  try {
    mkdirSync(join(home, "mcp-generation"), { recursive: true, mode: 0o700 });
    if (next.seq === undefined) { try { unlinkSync(sequencePath(home, originalPid)); } catch { /* None. */ } }
    else {
      const current = readJson(sequencePath(home, originalPid), generationSchema);
      if (current && current.pid === readGeneration(home, originalPid)?.pid
        && !(next.seq > current.seq || next.seq === current.seq && next.pid === current.pid)) return;
      writeJson(sequencePath(home, originalPid), generationSchema.parse(next));
    }
    writeJson(path, clientSchema.parse({ pid: next.pid, start: next.start }));
  } catch { /* A missing generation record is unknown; client/pipe/signal shutdown remains independent. */ }
}

/** T1014: the original clears its own generation records before its first spawn, so one a killed proxy left under a reused pid never
 *  blocks (or is followed in place of) this session's first generation. */
export function clearMcpGenerations(home: string, originalPid: number): void {
  for (const path of [generationPath(home, originalPid), sequencePath(home, originalPid)]) try { unlinkSync(path); } catch { /* Absent. */ }
}

function readRecord(home: string, processPid: number): McpLifecycleRecord | null {
  try {
    const path = recordPath(home, processPid);
    if (statSync(path).size > 4096) return null;
    const parsed = recordSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
    return parsed.success && parsed.data.pid === processPid ? parsed.data : null;
  } catch { return null; }
}

/** No process inspection or filesystem work until the first poll; initialize stays independent of mailbox readiness. */
export function startMcpLifecycle(home: string) {
  const reexec = !!process.env.MBX_MCP_REEXEC;
  const inheritedPid = Number(process.env.MBX_MCP_PROVIDER_PID);
  const inherited = clientSchema.safeParse({ pid: inheritedPid, start: process.env.MBX_MCP_PROVIDER_START || null });
  let client: Client | null = inherited.success
    ? inherited.data
    : !reexec && process.ppid > 1 ? { pid: process.ppid, start: null } : null;
  let role: McpLifecycleRecord["role"] = reexec ? "generation" : "server";
  let start: string | null = null, stopped = false, saved = "";
  let seenGeneration: number | null = null;
  let cleanup: (() => void) | undefined;
  let releaseConnection = () => {};
  const path = recordPath(home, process.pid);
  const save = () => {
    const body = JSON.stringify({ v: 1, pid: process.pid, start, client, role } satisfies McpLifecycleRecord);
    if (body === saved) return;
    try {
      mkdirSync(join(home, "mcp-lifecycle"), { recursive: true, mode: 0o700 });
      writeFileSync(`${path}.tmp`, body, { mode: 0o600 });
      renameSync(`${path}.tmp`, path);
      saved = body;
    } catch { /* Diagnostic records are advisory; failure cannot keep a disconnected MCP alive. */ }
  };
  const dispose = () => {
    releaseConnection();
    clearInterval(poll);
    process.stdin.off("end", eof);
    process.stdin.off("close", eof);
    process.stdin.off("error", inputError);
    process.stdout.off("error", outputError);
    process.off("SIGTERM", term);
    process.off("SIGHUP", hup);
    process.off("exit", dispose);
    try { unlinkSync(path); } catch { /* Already removed or never written. */ }
    try { unlinkSync(`${path}.tmp`); } catch { /* No pending write. */ }
    if (role === "proxy") clearMcpGenerations(home, process.pid);
  };
  const shutdown = (code = 0) => {
    if (stopped) return;
    stopped = true;
    try { cleanup?.(); }
    catch (error) {
      try { process.stderr.write(`[mbx] lifecycle cleanup failed: ${(error as Error).message}\n`); } catch { /* Closed output. */ }
    } finally { dispose(); process.exit(code); }
  };
  const eof = () => shutdown();
  const inputError = () => shutdown(1);
  const outputError = (error: NodeJS.ErrnoException) => shutdown(error.code === "EPIPE" ? 0 : 1);
  const term = () => shutdown(143), hup = () => shutdown(129);
  process.stdin.once("end", eof);
  process.stdin.once("close", eof);
  process.stdin.on("error", inputError);
  process.stdout.on("error", outputError);
  process.once("SIGTERM", term);
  process.once("SIGHUP", hup);
  process.once("exit", dispose);
  // Referenced through proxy retirement; inherited stdin alone may be unreferenced by the provider.
  const poll = setInterval(() => {
    const originalPid = Number(process.env.MBX_MCP_ORIGINAL_PID) || process.pid;
    const generation = readGeneration(home, role === "proxy" ? process.pid : originalPid);
    const evidence = inspectLeaseProcesses([process.pid, ...(client ? [client.pid] : []), ...(role === "proxy" && generation ? [generation.pid] : [])]);
    start ??= evidence.get(process.pid)?.start ?? null;
    if (client) {
      const current = evidence.get(client.pid) ?? unknown;
      if (processGone(client.start, current)) { shutdown(); return; }
      if (current.alive === true) client.start ??= current.start;
    }
    if (role === "proxy" && generation) {
      const first = generation.pid !== seenGeneration;
      seenGeneration = generation.pid;
      // A new birthless link gets one poll for cached negative process evidence to expire.
      // T1000: the evidence read can take seconds; a generation that handed over and exited meanwhile has already recorded its
      // successor, so a gone generation closes the transport only while it is still the recorded one.
      if ((generation.start !== null || !first) && processGone(generation.start, evidence.get(generation.pid) ?? unknown)
        && readGeneration(home, process.pid)?.pid === generation.pid) { shutdown(); return; }
    }
    if (role === "generation" && generation?.pid === process.pid && !generation.start && start)
      recordMcpGeneration(home, originalPid, { pid: process.pid, start, seq: generationSeq() || undefined });
    save();
  }, 2_000);
  return {
    home,
    claimConnection() { const result = claimMcpConnection(home); if (result.state === "held") releaseConnection = result.release; return result; },
    releaseConnection() { releaseConnection(); releaseConnection = () => {}; },
    /** Capture detectHost's actual provider, never an intermediate reload parent or PID 1. */
    watchClient(next: Client) { client = clientSchema.parse(next); },
    /** The caller must bound synchronous database cleanup (busy_timeout=0); timers cannot interrupt a SQLite wait. */
    onShutdown(fn: () => void) { cleanup = fn; },
    retireToProxy() { role = "proxy"; },
    shutdown,
    dispose,
  };
}

export interface McpOrphanCensus {
  total: number; orphans: number; orphanRssBytes: number; unknown: number; unknownMemory: number; unavailable: boolean;
}

export interface MbxProcess {
  kind: "mcp" | "watch"; pid: number; ppid: number; start: string | null; alive: boolean | null;
  clientPid: number | null; client: "live" | "dead" | "reused" | "unknown"; rssBytes: number | null;
}

type ProcessInventory = { processes: MbxProcess[]; unavailable: boolean };

/** Read-only inventory: legacy/watch processes without a recorded client retain unknown liveness. */
export function mbxProcessInventory(home: string, inspect = inspectLeaseProcesses): ProcessInventory {
  let listing: string;
  try {
    listing = procSeams.ps(["-A", "-o", "pid=,ppid=,rss=,args="], {
      timeout: 1000, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, LC_ALL: "C", LANG: "C" },
    });
  } catch { return { processes: [], unavailable: true }; }
  if (!listing.trim()) return { processes: [], unavailable: true };
  const processes = new Map<number, { kind: "mcp" | "watch"; ppid: number; rss: number | null; record: McpLifecycleRecord | null }>();
  let readableRows = 0;
  for (const line of listing.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(line);
    if (!match) continue;
    readableRows++;
    // shortcut: standard Node/SEA entrypoints only; extend argv inspection when custom launchers are supported.
    const command = /^(?:(?:\S*\/)?node(?:\s+--\S*)*\s+)?(?:\S*\/)?agentmbx(?:\.js)?\s+(mcp|watch)(?:\s|$)/.exec(match[4]);
    if (!command) continue;
    const processPid = Number(match[1]), ppid = Number(match[2]), rss = Number(match[3]);
    if (!Number.isSafeInteger(processPid) || processPid <= 0 || !Number.isSafeInteger(ppid) || ppid < 0) continue;
    processes.set(processPid, { kind: command[1] as "mcp" | "watch", ppid,
      rss: Number.isSafeInteger(rss * 1024) && rss >= 0 ? rss * 1024 : null, record: readRecord(home, processPid) });
  }
  if (!readableRows) return { processes: [], unavailable: true };
  const evidence = inspect([...processes.keys(), ...[...processes.values()].flatMap(p => p.record?.client ? [p.record.client.pid] : [])]);
  return { unavailable: false, processes: [...processes].map(([processPid, item]) => {
    const self = evidence.get(processPid) ?? unknown;
    let client: MbxProcess["client"] = "unknown", clientPid: number | null = null;
    if (item.record?.start && self.alive === true && self.start && recordedStartMatches(item.record.start, self.start) && item.record.client) {
      clientPid = item.record.client.pid;
      const current = evidence.get(clientPid) ?? unknown;
      if (processGone(item.record.client.start, current)) client = current.alive === false ? "dead" : "reused";
      else if (current.alive === true && current.start && item.record.client.start) client = "live";
    }
    return { kind: item.kind, pid: processPid, ppid: item.ppid, start: self.start, alive: self.alive, clientPid, client, rssBytes: item.rss };
  }) };
}

/** Read-only: PID 1, missing records and unavailable evidence never prove an orphan. RSS from ps is KiB. */
export function mcpOrphanCensus(home: string, inspect = inspectLeaseProcesses, inventory = mbxProcessInventory(home, inspect)): McpOrphanCensus {
  const out: McpOrphanCensus = { total: 0, orphans: 0, orphanRssBytes: 0, unknown: 0, unknownMemory: 0, unavailable: inventory.unavailable };
  for (const item of inventory.processes) {
    if (item.kind !== "mcp" || item.alive === false) continue;
    out.total++;
    if (item.client === "dead" || item.client === "reused") {
      out.orphans++;
      if (item.rssBytes === null) out.unknownMemory++;
      else out.orphanRssBytes += item.rssBytes;
    } else if (item.client === "unknown") out.unknown++;
  }
  return out;
}

export function mcpOrphanCheck(home: string, inspect = inspectLeaseProcesses, inventory?: ProcessInventory): { id: "mcp-orphans"; level: "ok" | "warn"; label: string; fix?: string } {
  const c = mcpOrphanCensus(home, inspect, inventory);
  if (c.unavailable) return { id: "mcp-orphans", level: "warn", label: "MCP orphan census unavailable (process inventory unreadable); nothing killed" };
  return {
    id: "mcp-orphans",
    level: c.orphans || c.unknown ? "warn" : "ok",
    label: `orphan MCP processes: ${c.orphans} (${(c.orphanRssBytes / 1024 ** 2).toFixed(1)} MiB RSS${c.unknownMemory ? ` + ${c.unknownMemory} unknown memory reading(s)` : ""}); ${c.unknown} unknown of ${c.total}; nothing killed`,
    ...(c.orphans || c.unknown ? { fix: "reconnect affected harness MCP connections; legacy or unreadable lifecycle records remain unknown" } : {}),
  };
}

/** T836: where the daemon keeps one socket per relayed session (`<pid>.sock`); a file means that session is live. */
export const relaySessionDir = (home: string): string => join(home, "r");
/** T937: the relay shim's wake socket (`<pid>.w.sock`): the daemon sends it a count and the shim posts the notice to Claude. */
export const relayWakePath = (home: string, pid: number): string => join(relaySessionDir(home), `${pid}.w.sock`);

/** T836: how this host's MCP sessions run: relayed through the daemon (a few MB each) or as in-process servers. */
export function mcpRelayCheck(home: string, inspect = inspectLeaseProcesses, inv = mbxProcessInventory(home, inspect)): { id: "mcp-relay"; level: "ok" | "warn"; label: string; fix?: string } {
  let files: string[] = [];
  try { files = readdirSync(relaySessionDir(home)).filter(f => /^\d+\.sock$/.test(f)); } catch { /* no relay yet */ }
  const pids = files.map(f => Number(f.slice(0, -5))), live = inspect(pids);
  const relayed = pids.filter(p => live.get(p)?.alive === true).length;
  const inProcess = inv.processes.filter(p => p.kind === "mcp" && p.alive !== false);
  const rss = inProcess.reduce((a, p) => a + (p.rssBytes ?? 0), 0);
  // T930: why each in-process server has not moved onto the relay, as it last recorded (same pid and birth only).
  const why = new Map<string, number>();
  for (const p of inProcess) {
    const n = readHandoverNote(home, p.pid);
    if (n && (!n.start || !p.start || recordedStartMatches(n.start, p.start))) why.set(n.reason, (why.get(n.reason) ?? 0) + 1);
  }
  const reasons = [...why].map(([r, n]) => `${n} × ${r}`).join("; ");
  return { id: "mcp-relay", level: "ok",
    label: `MCP sessions: ${relayed} relayed through the daemon, ${inv.unavailable ? "unknown" : inProcess.length} in-process (${(rss / 1024 ** 2).toFixed(0)} MiB RSS)`,
    ...(inProcess.length && !inv.unavailable ? { fix: `in-process servers move onto the relay at an idle point once the daemon relay answers (MBX_MCP_HANDOVER=0 opts out); one on an older build without this handover first reloads the installed build at its next tool call, and no session is ever exec'd from outside${reasons ? `; still in-process: ${reasons}` : ""}` } : {}) };
}
