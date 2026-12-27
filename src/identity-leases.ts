// Local coordination, not isolation from another process with access to this user's database.
// Lease tokens fence stale connections; they are never owner grants or permission approvals.
import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { NAME_RE } from "./envelope.ts";
import { noteLockedMiss, underWriteLock } from "./write-lock.ts";
import { _resetPsEvidenceCache, currentProcView, leaseEvidenceSink, loopSeams, onProcLoop, procSeams, psEvidenceTable, readLinuxProcess, readProcsFresh, recordedStartMatches, sleepSync, warmPsEvidenceTable } from "./proc.ts";
import type { Store } from "./store.ts";

/** T929: the process a mailbox operation acts for. The CLI acts for itself; the daemon's MBXRPC1 acts for its socket peer, whose
 *  pid comes from peer credentials. pid is the requester whose ancestry and birth prove a lease (the CLI's process.pid); invoker is
 *  the process that asked (the CLI's process.ppid); env is the requester's environment (the daemon cannot read a peer's: empty). */
export interface Caller { pid: number; invoker: number; env: NodeJS.ProcessEnv }
const callerContext = new AsyncLocalStorage<Caller>();
export const currentCaller = (): Caller => callerContext.getStore() ?? { pid: process.pid, invoker: process.ppid, env: process.env };
/** Run fn (and everything it awaits) for another caller: every lease check inside proves that caller, never this process. */
export const withCaller = <T>(caller: Caller, fn: () => T): T => callerContext.run(caller, fn);

// Only a synchronous, open write operation may attest which sender it currently holds.
const heldOperation = new AsyncLocalStorage<{ store: Store; name: string; token: string; active: boolean; readOnly: boolean }>();
export function hasHeldIdentity(store: Store, name: string): boolean {
  const scope = heldOperation.getStore();
  if (!scope?.active || scope.readOnly || scope.store !== store || scope.name !== name) return false;
  const row = store.db.prepare("SELECT token,released_at FROM identity_leases WHERE name=?").get(name);
  return row?.token === scope.token && row.released_at === null;
}

/**
 * Is the current synchronous operation running inside `name`'s own held lease (read or write), with that lease still the current,
 * unreleased one? This is the proof that a caller may READ what only `name` may read (a project mailbox, T493). Unlike
 * hasHeldIdentity it accepts a read-only scope; it never attests a sender, which stays write-only.
 */
export function hasHeldScope(store: Store, name: string): boolean {
  const scope = heldOperation.getStore();
  if (!scope?.active || scope.store !== store || scope.name !== name) return false;
  const row = store.db.prepare("SELECT token,released_at FROM identity_leases WHERE name=?").get(name);
  return row?.token === scope.token && row.released_at === null;
}

export const DEFAULT_IDENTITY_IDLE_TTL_MS = 30 * 60_000;
export interface LeaseHolder { pid: number; start: string; keyFp: string; cli: string; sessionId: string }
export interface IdentityLease {
  name: string; token: string; holder_pid: number; holder_start: string; key_fp: string; cli: string; session_id: string;
  claimed_at: number; heartbeat_at: number; idle_ttl: number; released_at: number | null; release_reason: string | null;
}
export type ProcessEvidence = { alive: boolean | null; start: string | null };
type Observation = { row: IdentityLease | undefined; process: ProcessEvidence; at: number };
type EvidenceScope = { active: boolean; observations: Map<string, Observation>; processes: Map<number, { value: ProcessEvidence; at: number }> };
const UNKNOWN_PROCESS: ProcessEvidence = { alive: null, start: null };
export { UNKNOWN_PROCESS };
const EVIDENCE_MAX_AGE_MS = 5000;
/** Unknown evidence is retried with this backoff before an operation fails (T206). */
export const UNKNOWN_RETRY_DELAYS_MS = [250, 500, 1_000];
const error = (code: string, message: string) => Object.assign(new Error(message), { code });

/**
 * Repeat `attempt` while its answer is unknown, sleeping UNKNOWN_RETRY_DELAYS_MS between attempts (T340). A definite answer,
 * a proof or a refusal, returns at once, so a legitimate refusal costs no backoff. Never sleeps while `store` holds an open
 * transaction (an outer write lock): there the first answer stands.
 */
export function retryUnknown<T>(store: Store, attempt: () => T, unknown: (answer: T) => boolean): T {
  for (let i = 0; ; i++) {
    const answer = attempt();
    if (!unknown(answer) || i >= UNKNOWN_RETRY_DELAYS_MS.length || store.db.isTransaction || onProcLoop()) return answer;
    sleepSync(UNKNOWN_RETRY_DELAYS_MS[i]);
  }
}

/** A point-in-time assessment, not authority to claim or operate as this holder. */
export function identityLeaseStatus(row: IdentityLease, now: number, p: ProcessEvidence): { state: "live" | "unknown" | "expired"; reason: string | null } {
  if (row.released_at !== null) return { state: "expired", reason: null };
  const reason = now - row.heartbeat_at >= row.idle_ttl ? "idle"
    : p.alive === false ? "dead" : p.start && p.start !== row.holder_start ? "pid-reused" : null;
  return { state: reason ? "expired" : p.alive === true && p.start === row.holder_start ? "live" : "unknown", reason };
}

/** Missing ps data is unknown, not evidence that a process died. */
export function inspectLeaseProcess(pid: number): ProcessEvidence {
  return inspectLeaseProcesses([pid]).get(pid) ?? UNKNOWN_PROCESS;
}

/** A short shared cache so a hot loop re-checking one holder costs no ps spawns (T206). */
const EVIDENCE_CACHE_MS = 1_000;
const EVIDENCE_CACHE_STALE_MS = 10 * EVIDENCE_CACHE_MS;
const evidenceCache = new Map<number, { value: ProcessEvidence; at: number }>();
/** T1077: a prefetch's kernel answers. A process we may not signal is not kept: the ps path judges it. */
leaseEvidenceSink.keep = (pid, at, p) => {
  if (p !== "gone") try { process.kill(pid, 0); } catch { return false; }
  evidenceCache.set(pid, { value: p === "gone" ? { alive: false, start: null } : { alive: true, start: p.start }, at });
  return true;
};
/**
 * Only an answer can be cached: a live process with its birth time, or a pid proven gone. An unknown answer (ps failed or
 * timed out, a pid missing from the table while it still answers signals, a process we may not signal) is returned but never
 * kept, so the 250/500/1000 ms retries inspect again instead of re-reading the failure (T332).
 */
const settled = (value: ProcessEvidence) => value.alive === false || (value.alive === true && !!value.start);

/** T954: a cold lookup of at most this many pids reads each with its own `ps -p` instead of the full table. */
const TARGETED_EVIDENCE_MAX = 2;
/** One inspection's ps reads (targeted, the table fallback, a table re-read) share this budget, as the one table read did. */
const PS_INSPECT_BUDGET_MS = 1_000;
/**
 * T954: targeted rows of pids whose liveness probe is unknown (EPERM: a process we may not signal). Their answer is never
 * settled, so the evidence cache does not keep it; the row answers their start for the cache window, as a fresh table did.
 */
const unsignalledRows = new Map<number, { at: number; start: string }>();

let selfEvidenceCache: ProcessEvidence | null = null;
/** Own pid is alive by definition; its birth time is computed once per process, never per call. */
function inspectSelf(): ProcessEvidence {
  if (selfEvidenceCache) return selfEvidenceCache;
  const value = psInspectBatch([process.pid]).found.get(process.pid) ?? UNKNOWN_PROCESS;
  // Cache only a complete answer: a ps timeout under load must not pin "unknown" for the life of the process.
  if (value.alive === true && value.start) selfEvidenceCache = value;
  return value;
}

/** While `pid` is still `process.ppid` it has not been reused. One settled birth answers later checks; a dead or unknown parent is not pinned. */
let parentEvidenceCache: { pid: number; value: ProcessEvidence } | null = null;

/**
 * Evidence for every requested pid from one inventory read: /proc on Linux, otherwise one full `ps -A` table filtered here
 * (T332; never `ps -p <list>`, which takes 0.3-0.7 s on macOS). Liveness is probed now; start times come from the table.
 * `at` is when that inventory was read: a table shared from earlier in the pass is as old as its read, not as this call.
 * T954: with no fresh table, one or two pids are read with one `ps -p <pid>` each (about 2.5 ms, against about 30 ms for the
 * table); a pid that read answers unknown falls back to the table. A fresh table still answers without a spawn. Every read of
 * one inspection shares PS_INSPECT_BUDGET_MS: once it is spent, the pids left are probed only (start unknown), never read.
 * `at` is the oldest read any answer came from.
 */
function psInspectBatch(requestedPids: number[]): { at: number; found: Map<number, ProcessEvidence> } {
  const found = new Map<number, ProcessEvidence>(), requested = performance.now();
  const probe = (pid: number): boolean | null => {
    try { process.kill(pid, 0); return true; }
    catch (e) { return (e as NodeJS.ErrnoException).code === "ESRCH" ? false : null; }
  };
  if (procSeams.platform === "linux") {
    for (const pid of requestedPids) {
      const alive = probe(pid);
      if (alive === false) { found.set(pid, { alive: false, start: null }); continue; }
      const p = readLinuxProcess(pid);
      found.set(pid, p?.dead ? { alive: false, start: null } : { alive, start: p?.start ?? null });
    }
    return { at: requested, found };
  }
  // Whole ms: execFile rejects a fractional timeout.
  const deadline = requested + PS_INSPECT_BUDGET_MS, left = () => Math.floor(deadline - performance.now());
  let pids = requestedPids, at = requested;
  if (pids.length <= TARGETED_EVIDENCE_MAX && !warmPsEvidenceTable()) {
    pids = [];
    for (const pid of requestedPids) {
      const kept = unsignalledRows.get(pid);
      if (kept && performance.now() - kept.at <= EVIDENCE_CACHE_MS) {
        found.set(pid, { alive: probe(pid), start: kept.start });
        at = Math.min(at, kept.at);
        continue;
      }
      const readAt = performance.now(), ms = left();
      const r = ms >= 1 ? readProcsFresh([pid], ms).get(pid) ?? null : null;
      if (r === null) { pids.push(pid); continue; } // unknown read: the table answers below, within the budget
      if (r === "gone") { found.set(pid, { alive: false, start: null }); continue; }
      const alive = probe(pid);
      found.set(pid, { alive, start: r.start });
      if (alive === null) unsignalledRows.set(pid, { at: readAt, start: r.start });
    }
    if (!pids.length) return { at, found };
  }
  let read = left() >= 1 ? psEvidenceTable(undefined, left()) : null;
  // A table shared from earlier in this pass predates a process that is alive but absent from it: read once more.
  if (read && read.at < requested && left() >= 1 && pids.some(pid => !read!.table.has(pid) && probe(pid) !== false)) read = psEvidenceTable(0, left()) ?? read;
  for (const pid of pids) {
    const row = read?.table.get(pid);
    // No table (ps failed, timed out or the budget is spent): probed liveness only, start stays unknown.
    found.set(pid, row?.zombie ? { alive: false, start: null } : { alive: probe(pid), start: row?.start ?? null });
  }
  return { at: Math.min(read?.at ?? at, at), found };
}

/** T1077: a cached "alive" is asked again with one signal 0 (not a read): gone is dead, and a process we may no longer signal is
 *  unknown, as a cold lookup answers. */
const probed = (pid: number, start: string | null): ProcessEvidence => {
  try { process.kill(pid, 0); return { alive: true, start }; }
  catch (e) { return (e as NodeJS.ErrnoException).code === "ESRCH" ? { alive: false, start: null } : { alive: null, start }; }
};

/** T997: true when `pid`'s lease evidence answers from a cache now, with no read (this process, its parent, or a fresh entry). */
export function evidenceSettled(pid: number): boolean {
  if (pid === process.pid) return !!selfEvidenceCache;
  if (pid === process.ppid && parentEvidenceCache?.pid === pid) return true;
  const cached = evidenceCache.get(pid);
  return !!cached && performance.now() - cached.at <= EVIDENCE_CACHE_MS - 500; // the handler must still find it fresh
}

/** Batched, cached process evidence for other pids: one inventory read per cache-miss set (T954: or one `ps -p` per pid for one or two). */
export function inspectLeaseProcesses(pids: number[]): Map<number, ProcessEvidence> {
  // T935: inside an MBXRPC1 request, the request's own fresh read answers, never this process's shared cache.
  const view = currentProcView();
  if (view) return new Map([...view.lookupMany(pids)].map(([pid, p]) => [pid, p === null ? UNKNOWN_PROCESS : p === "gone" ? { alive: false, start: null } : { alive: true, start: p.start }]));
  const now = performance.now();
  const out = new Map<number, ProcessEvidence>();
  const missing: number[] = [];
  for (const pid of new Set(pids.filter(p => Number.isSafeInteger(p) && p > 0))) {
    if (pid === process.pid && (selfEvidenceCache || !underWriteLock())) { out.set(pid, inspectSelf()); continue; }
    if (pid === process.ppid && parentEvidenceCache?.pid === pid) { out.set(pid, parentEvidenceCache.value); continue; }
    const cached = evidenceCache.get(pid);
    // On the MCP loop, what the kernel answered during this call holds however long the call then waited (T1077). sinceCall, not
    // sinceMono: that one can be a shared ps table's older read time, which says nothing about this pid's own answer.
    if (cached && (now - cached.at <= EVIDENCE_CACHE_MS || (onProcLoop() && cached.at >= loopSeams.sinceCall)))
      out.set(pid, cached.value.alive === true ? probed(pid, cached.value.start) : cached.value);
    else missing.push(pid);
  }
  // T968: under the store write lock only the caches answer; a miss is unknown, never a read (unknown still refuses).
  if (missing.length && underWriteLock()) {
    noteLockedMiss("a lease evidence read");
    for (const pid of missing) out.set(pid, UNKNOWN_PROCESS);
  }
  else if (missing.length) {
    // Stamp answers with the inventory's read time (T340): a table shared for up to a second must not restart the
    // per-pid cache window, or one read could answer for nearly two seconds.
    const { at, found } = psInspectBatch(missing);
    for (const [pid, value] of found) {
      if (settled(value)) evidenceCache.set(pid, { value, at });
      else evidenceCache.delete(pid);
      if (pid === process.ppid && value.alive === true && value.start) parentEvidenceCache = { pid, value };
      out.set(pid, value);
    }
  }
  for (const [pid, cached] of evidenceCache) if (now - cached.at > EVIDENCE_CACHE_STALE_MS) evidenceCache.delete(pid);
  for (const [pid, kept] of unsignalledRows) if (now - kept.at > EVIDENCE_CACHE_STALE_MS) unsignalledRows.delete(pid);
  return out;
}

export const _resetEvidenceCacheForTests = () => { evidenceCache.clear(); unsignalledRows.clear(); selfEvidenceCache = null; parentEvidenceCache = null; _resetPsEvidenceCache(); };

// ---- T507: sweep rows of processes that died before running their cleanup ---------------------

/** Positive-death verdict shared by the stale-row sweeps: ESRCH, or a live pid whose birth time
 *  differs from the recorded one. Starts may be recorded in either format (mcp-process rows carry
 *  procStart's raw lstart; lease evidence is ps-utc), so the comparison is epoch-based.
 *  Unknown evidence and a live pid with no readable start keep the row: a live process's rows are
 *  never swept (T507 AC2), and unknown never acts (T340). */
export const processGone = (recordedStart: string | null, p: ProcessEvidence): boolean =>
  p.alive === false || (p.alive === true && recordedStart !== null && p.start !== null && !recordedStartMatches(recordedStart, p.start));

/** Batched evidence for a pid set: one inventory read, unless a test inspect override is given. */
function evidenceFor(pids: number[], inspect?: (pid: number) => ProcessEvidence): (pid: number) => ProcessEvidence {
  if (inspect) return (pid) => { try { return inspect(pid); } catch { return UNKNOWN_PROCESS; } };
  const table = inspectLeaseProcesses(pids);
  return (pid) => table.get(pid) ?? UNKNOWN_PROCESS;
}

export interface DeadHolderCensus { leases: IdentityLease[]; unknown: number }

/** Walk every unreleased lease once, visiting those whose holder process is positively dead or
 *  reborn, with one batched evidence read. Unknown evidence keeps the row and is counted. */
function eachDeadHolder(store: Store, inspect: ((pid: number) => ProcessEvidence) | undefined,
  visit: (row: IdentityLease, reason: "dead" | "pid-reused") => void): { unknown: number } {
  const rows = store.db.prepare("SELECT * FROM identity_leases WHERE released_at IS NULL").all() as unknown as IdentityLease[];
  const evidence = evidenceFor(rows.map((r) => r.holder_pid), inspect);
  let unknown = 0;
  for (const row of rows) {
    const p = evidence(row.holder_pid);
    if (p.alive === null) { unknown++; continue; } // unreadable evidence keeps the row
    if (processGone(row.holder_start, p)) visit(row, p.alive === false ? "dead" : "pid-reused");
  }
  return { unknown };
}

/** Unreleased leases whose holder process is positively dead or reborn. Read-only; doctor's row and
 *  the sweep share this census, so the count doctor reports is exactly what the sweep will clear. */
export function deadHolderLeases(store: Store, options: { inspect?: (pid: number) => ProcessEvidence } = {}): DeadHolderCensus {
  const leases: IdentityLease[] = [];
  const { unknown } = eachDeadHolder(store, options.inspect, (row) => leases.push(row));
  return { leases, unknown };
}

/** Release the leases deadHolderLeases counts (reason "dead" or "pid-reused"): the holder is gone
 *  or its pid was reused, and a force-killed process never ran mbx_identity release. Rows are
 *  marked released, never deleted, so history (hasHeldIdentity, recovery) survives. */
export function sweepDeadHolderLeases(store: Store, options: { now?: number; inspect?: (pid: number) => ProcessEvidence } = {}): { name: string; reason: string }[] {
  const now = options.now ?? Date.now();
  const released: { name: string; reason: string }[] = [];
  eachDeadHolder(store, options.inspect, (row, reason) => {
    if (!store.db.prepare("UPDATE identity_leases SET released_at=?,release_reason=? WHERE name=? AND token=? AND released_at IS NULL").run(now, reason, row.name, row.token).changes) return;
    store.audit("identity.expire", { name: row.name, holder: { pid: row.holder_pid, start: row.holder_start, keyFp: row.key_fp, cli: row.cli, sessionId: row.session_id }, reason, at: now });
    released.push({ name: row.name, reason });
  });
  return released;
}

export class IdentityLeases {
  #prepared = new AsyncLocalStorage<EvidenceScope>();
  private store: Store;
  private clock: () => number;
  private inspect: (pid: number) => ProcessEvidence;
  private customInspect: boolean;
  private ttl: number;
  constructor(store: Store, options: { idleTtlMs?: number; clock?: () => number; inspect?: (pid: number) => ProcessEvidence } = {}) {
    this.store = store; this.clock = options.clock ?? Date.now; this.inspect = options.inspect ?? inspectLeaseProcess;
    this.customInspect = options.inspect !== undefined;
    this.ttl = options.idleTtlMs ?? DEFAULT_IDENTITY_IDLE_TTL_MS;
    if (!Number.isSafeInteger(this.ttl) || this.ttl <= 0) throw error("IDENTITY_LEASE_CONFIG", "identity idle TTL must be a positive integer in milliseconds");
  }
  private now(): number {
    const now = this.clock();
    if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(now + this.ttl)) throw error("IDENTITY_LEASE_CONFIG", "invalid lease clock or deadline");
    return now;
  }
  private row(name: string): IdentityLease | undefined {
    return this.store.db.prepare("SELECT * FROM identity_leases WHERE name=?").get(name) as unknown as IdentityLease | undefined;
  }
  private evidence(pid: number): ProcessEvidence {
    const scope = this.#prepared.getStore();
    if (scope) {
      const p = scope.processes.get(pid);
      return scope.active && p && performance.now() - p.at <= EVIDENCE_MAX_AGE_MS ? p.value : UNKNOWN_PROCESS;
    }
    if (this.store.db.isTransaction) throw error("IDENTITY_PREPARATION_REQUIRED", "prepare process evidence before opening an outer transaction");
    try { return this.inspect(pid); } catch { return { alive: null, start: null }; }
  }
  /** Prepare immutable observations before an outer transaction; nested operations reuse them. */
  prepare<T>(names: string[], pids: number[], operation: () => T): T {
    if (operation.constructor.name === "AsyncFunction") throw error("IDENTITY_ASYNC_OPERATION", "prepared operations must be synchronous");
    const prior = this.#prepared.getStore();
    if (prior?.active) return operation();
    if (prior || this.store.db.isTransaction) throw error("IDENTITY_PREPARATION_REQUIRED", "process evidence must be prepared outside a transaction");
    const scope: EvidenceScope = { active: true, observations: new Map(), processes: new Map() };
    const wanted = new Set<number>();
    for (const name of new Set(names)) {
      const row = this.row(name);
      if (row && row.released_at === null) wanted.add(row.holder_pid);
    }
    for (const pid of new Set(pids)) if (Number.isSafeInteger(pid) && pid > 0) wanted.add(pid);
    // An injected inspect (tests) keeps the per-pid call shape; the default batches one ps for all pids.
    const batch = this.customInspect ? null : inspectLeaseProcesses([...wanted]);
    const takenAt = performance.now();
    const inspect = (pid: number) => {
      let observed = scope.processes.get(pid);
      if (!observed) {
        let value = UNKNOWN_PROCESS;
        if (batch) value = batch.get(pid) ?? UNKNOWN_PROCESS;
        else try { value = this.inspect(pid); } catch { value = UNKNOWN_PROCESS; }
        observed = { value, at: batch ? takenAt : performance.now() };
        scope.processes.set(pid, observed);
      }
      return observed;
    };
    for (const name of new Set(names)) {
      const row = this.row(name), p = row && row.released_at === null ? inspect(row.holder_pid) : { value: UNKNOWN_PROCESS, at: performance.now() };
      scope.observations.set(name, { row, process: p.value, at: p.at });
    }
    for (const pid of new Set(pids)) if (Number.isSafeInteger(pid) && pid > 0) inspect(pid);
    return this.#prepared.run(scope, () => {
      try {
        const result = operation();
        if (result && typeof (result as { then?: unknown }).then === "function") { void Promise.resolve(result).catch(() => {}); throw error("IDENTITY_ASYNC_OPERATION", "prepared operations cannot return a thenable"); }
        return result;
      } finally { scope.active = false; }
    });
  }
  processEvidence(pid: number): ProcessEvidence { return this.evidence(pid); }
  private observe(name: string): Observation {
    const scope = this.#prepared.getStore();
    if (scope) {
      if (!scope.active) throw error("IDENTITY_STATUS_UNKNOWN", "prepared process evidence scope is closed");
      // Missing observations must not pair a newly observed generation with old PID evidence.
      return scope.observations.get(name) ?? { row: undefined, process: UNKNOWN_PROCESS, at: performance.now() };
    }
    const row = this.row(name);
    const process = row && row.released_at === null ? this.evidence(row.holder_pid) : UNKNOWN_PROCESS;
    return { row, process, at: performance.now() };
  }
  private observedProcess(row: IdentityLease, observed: Observation): ProcessEvidence {
    // Evidence gathered before locking cannot expire or authorize a successor generation.
    return observed.row?.token === row.token && observed.row.holder_pid === row.holder_pid
      && observed.row.holder_start === row.holder_start && performance.now() - observed.at <= EVIDENCE_MAX_AGE_MS ? observed.process : UNKNOWN_PROCESS;
  }
  private status(row: IdentityLease, now: number, p: ProcessEvidence): { state: "live" | "unknown" | "expired"; reason: string | null } {
    return identityLeaseStatus(row, now, p);
  }
  private expire(row: IdentityLease, now: number, p: ProcessEvidence): "live" | "unknown" | "expired" {
    const { state, reason } = this.status(row, now, p);
    if (!reason) return state;
    this.store.db.prepare("UPDATE identity_leases SET released_at=?,release_reason=? WHERE name=? AND token=? AND released_at IS NULL")
      .run(now, reason, row.name, row.token);
    this.store.audit("identity.expire", { name: row.name, holder: this.holder(row), reason, at: now });
    return "expired";
  }
  private holder(row: IdentityLease): LeaseHolder {
    return { pid: row.holder_pid, start: row.holder_start, keyFp: row.key_fp, cli: row.cli, sessionId: row.session_id };
  }
  claim(name: string, holder: LeaseHolder): IdentityLease {
    this.validateClaim(name, holder);
    const prior = this.observe(name), process = this.evidence(holder.pid), at = this.#prepared.getStore()?.processes.get(holder.pid)?.at ?? performance.now();
    return this.claimPrepared(name, holder, prior, process, at);
  }
  private validateClaim(name: string, holder: LeaseHolder) {
    if (!NAME_RE.test(name) || !Number.isSafeInteger(holder.pid) || holder.pid <= 0 || !holder.start
      || !/^[a-f0-9]{4}(?:-[a-f0-9]{4}){3}$/.test(holder.keyFp) || !holder.cli || !holder.sessionId)
      throw error("IDENTITY_LEASE_CONFIG", "claim needs a valid identity and complete process/session evidence");
  }
  private claimPrepared(name: string, holder: LeaseHolder, observed: Observation, process: ProcessEvidence, at: number): IdentityLease {
    this.validateClaim(name, holder);
    return this.store.tx(() => {
      const now = this.now(), p = performance.now() - at <= EVIDENCE_MAX_AGE_MS ? process : UNKNOWN_PROCESS;
      if (p.alive !== true || p.start !== holder.start) throw error("IDENTITY_PROCESS_UNVERIFIED", "claimant process identity is not verified");
      const prior = this.row(name);
      if (prior && this.expire(prior, now, this.observedProcess(prior, observed)) !== "expired") {
        // An identical claimant (concurrent or repeated first binds of one state) re-claims idempotently.
        if (prior.key_fp === holder.keyFp && prior.holder_pid === holder.pid && prior.holder_start === holder.start
          && prior.cli === holder.cli && prior.session_id === holder.sessionId) {
          this.#prepared.getStore()?.observations.set(name, { row: prior, process: p, at });
          return prior;
        }
        throw error("IDENTITY_IN_USE", `identity ${name} already has a holder (${prior.cli} session ${prior.session_id}). `
          + "The finishing holder must call mbx_identity release before ending; then release your current identity and claim this name. "
          + "Closing a hosted conversation may leave its shared MCP process running. If the holder cannot release, the owner can use agentmbx identity takeover.");
      }
      const token = randomUUID();
      this.store.db.prepare(`INSERT INTO identity_leases (name,token,holder_pid,holder_start,key_fp,cli,session_id,claimed_at,heartbeat_at,idle_ttl,released_at,release_reason)
        VALUES (?,?,?,?,?,?,?,?,?,?,NULL,NULL) ON CONFLICT(name) DO UPDATE SET token=excluded.token,holder_pid=excluded.holder_pid,
        holder_start=excluded.holder_start,key_fp=excluded.key_fp,cli=excluded.cli,session_id=excluded.session_id,
        claimed_at=excluded.claimed_at,heartbeat_at=excluded.heartbeat_at,idle_ttl=excluded.idle_ttl,released_at=NULL,release_reason=NULL`)
        .run(name, token, holder.pid, holder.start, holder.keyFp, holder.cli, holder.sessionId, now, now, this.ttl);
      this.store.audit("identity.claim", { name, holder, previousHolder: prior ? this.holder(prior) : null, at: now });
      // T842: a persona the daemon closed for idleness (T841, recorded by "mode" with no caller; a lead persona that
      // happens to be named "mode" records itself as the caller) is back in use: a new
      // claim reopens it. A close a lead or the owner made stays closed.
      if (this.store.db.prepare("DELETE FROM kv WHERE k=? AND json_valid(v) AND json_extract(v,'$.by')='mode' AND json_type(v,'$.caller') IS NOT 'text'").run(`inbox-closed:${name}`).changes)
        this.store.audit("persona.reopened", { name, by: "claim" });
      const claimed = this.row(name)!;
      this.#prepared.getStore()?.observations.set(name, { row: claimed, process: p, at });
      return claimed;
    });
  }
  /** No automatic reacquisition: callers must explicitly claim after losing a lease. */
  renew(name: string, token: string): IdentityLease {
    for (let attempt = 0; ; attempt++) {
      const observed = attempt === 0 ? this.observe(name) : this.freshObservation(name);
      const result = this.store.tx(() => {
        const row = this.row(name), now = this.now();
        if (!row || row.token !== token) return { status: "expired" as const };
        const status = this.expire(row, now, this.observedProcess(row, observed));
        if (status !== "live") return { status };
        // A backwards wall-clock step cannot shorten the recorded heartbeat.
        this.store.db.prepare("UPDATE identity_leases SET heartbeat_at=MAX(heartbeat_at,?) WHERE name=? AND token=?").run(now, name, token);
        return { status: "live" as const, row: this.row(name)! };
      });
      if (result.status !== "unknown") {
        if (!result.row) throw error("IDENTITY_LEASE_LOST", `identity ${name} lease is no longer usable; explicitly reclaim it`);
        return result.row;
      }
      // Never inspect or sleep while an outer transaction holds the write lock, nor on the MCP loop (T997): fail fast there.
      if (attempt >= UNKNOWN_RETRY_DELAYS_MS.length || this.store.db.isTransaction || onProcLoop()) throw error("IDENTITY_STATUS_UNKNOWN", `identity ${name} process status is unknown; retry this lease token after inspection recovers`);
      sleepSync(UNKNOWN_RETRY_DELAYS_MS[attempt]);
    }
  }
  release(name: string, token: string): boolean {
    return this.store.tx(() => {
      const row = this.row(name);
      if (!row || row.token !== token || row.released_at !== null) return false;
      const now = this.now();
      this.store.db.prepare("UPDATE identity_leases SET released_at=?,release_reason='released' WHERE name=? AND token=?").run(now, name, token);
      this.store.audit("identity.release", { name, holder: this.holder(row), at: now });
      return true;
    });
  }
  /**
   * T1082: the same live holder (pid, birth, cli and session) takes its own held lease under a new key, same token. A daemon that
   * died hard left no carried keys, so the next server of that very process re-keys the lease instead of release-then-claim.
   * False when any part of the holder differs, the lease moved on, or the process is not that live birth.
   */
  adopt(name: string, token: string, holder: LeaseHolder): boolean {
    this.validateClaim(name, holder);
    const p = this.evidence(holder.pid);
    if (p.alive !== true || p.start !== holder.start) return false;
    return this.store.tx(() => {
      const row = this.row(name);
      if (!row || row.token !== token || row.released_at !== null || row.holder_pid !== holder.pid || row.holder_start !== holder.start
        || row.cli !== holder.cli || row.session_id !== holder.sessionId) return false;
      if (row.key_fp === holder.keyFp) return true;
      this.store.db.prepare("UPDATE identity_leases SET key_fp=? WHERE name=? AND token=? AND released_at IS NULL").run(holder.keyFp, name, token);
      this.store.audit("identity.adopt", { name, holder, previousKeyFp: row.key_fp });
      return true;
    });
  }
  /** The same holder, process and key under the provider's new session id (Claude replaces it within one process, T326). */
  moveSession(name: string, token: string, sessionId: string): IdentityLease {
    return this.store.tx(() => {
      const row = this.row(name);
      if (!row || row.token !== token || row.released_at !== null) throw error("IDENTITY_LEASE_LOST", `identity ${name} lease is no longer usable; explicitly reclaim it`);
      if (row.session_id === sessionId) return row;
      this.store.db.prepare("UPDATE identity_leases SET session_id=? WHERE name=? AND token=? AND released_at IS NULL").run(sessionId, name, token);
      this.store.audit("identity.session-moved", { name, from: row.session_id, to: sessionId, holder: this.holder(row) });
      return this.row(name)!;
    });
  }
  /** Move ownership atomically with a fresh generation; a failed destination claim restores the source. */
  rename(name: string, token: string, nextName: string): IdentityLease {
    const source = this.observe(name), destination = name === nextName ? source : this.observe(nextName);
    return this.withObserved(name, token, source, () => {
      const row = this.row(name)!;
      if (name === nextName) return row;
      this.release(name, token);
      const next = this.claimPrepared(nextName, this.holder(row), destination, this.observedProcess(row, source), source.at);
      this.store.audit("identity.rename", { from: name, to: nextName, holder: this.holder(row) });
      return next;
    });
  }
  /** Hold the SQLite write lock through the operation, so a successor cannot claim halfway through it. */
  withHeld<T>(name: string, token: string, operation: () => T): T {
    if (operation.constructor.name === "AsyncFunction") throw error("IDENTITY_ASYNC_OPERATION", "lease operations must be synchronous database mutations");
    return this.withObserved(name, token, this.observe(name), operation);
  }
  /** Authorize a read at one WAL snapshot; concurrent writers need not wait for its result. */
  withHeldRead<T>(name: string, token: string, operation: () => T): T {
    if (operation.constructor.name === "AsyncFunction") throw error("IDENTITY_ASYNC_OPERATION", "lease reads must be synchronous");
    return this.withObserved(name, token, this.observe(name), operation, true);
  }
  private withObserved<T>(name: string, token: string, observed: Observation, operation: () => T, readOnly = false): T {
    for (let attempt = 0; ; attempt++) {
      try {
        return this.withObservedOnce(name, token, attempt === 0 ? observed : this.freshObservation(name), operation, readOnly);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "IDENTITY_STATUS_UNKNOWN") throw e;
        if (attempt >= UNKNOWN_RETRY_DELAYS_MS.length || this.store.db.isTransaction || onProcLoop()) throw e; // no sleeping under an outer write lock, nor on the MCP loop (T997: a retry there reads nothing new)
        sleepSync(UNKNOWN_RETRY_DELAYS_MS[attempt]);
      }
    }
  }
  /** One authorize-and-run attempt. Unknown process status is the caller's retry signal. */
  private withObservedOnce<T>(name: string, token: string, observed: Observation, operation: () => T, readOnly = false): T {
    const run = () => {
      const row = this.row(name);
      const status = row && row.token === token ? readOnly
        ? this.status(row, this.now(), this.observedProcess(row, observed)).state
        : this.expire(row, this.now(), this.observedProcess(row, observed)) : "expired";
      if (status !== "live") return { ok: false as const, status };
      const scope = { store: this.store, name, token, active: true, readOnly };
      let value: T;
      try { value = heldOperation.run(scope, operation); }
      finally { scope.active = false; }
      if (value && typeof (value as { then?: unknown }).then === "function") {
        // This cannot cancel external side effects. Store transaction contexts block later DB writes.
        void Promise.resolve(value).catch(() => {});
        throw error("IDENTITY_ASYNC_OPERATION", "lease operations cannot return a thenable");
      }
      return { ok: true as const, value };
    };
    const result = readOnly ? this.store.readTx(run) : this.store.tx(run);
    if (!result.ok) {
      if (result.status === "unknown") throw error("IDENTITY_STATUS_UNKNOWN", `identity ${name} process status is unknown; retry this lease token after inspection recovers`);
      throw error("IDENTITY_LEASE_LOST", `identity ${name} lease is no longer usable`);
    }
    return result.value;
  }
  /** Re-collect evidence for one name outside any prepared snapshot; retries must see fresh data. */
  private freshObservation(name: string): Observation {
    const row = this.row(name);
    if (!row || row.released_at !== null) return { row, process: UNKNOWN_PROCESS, at: performance.now() };
    let process = UNKNOWN_PROCESS;
    if (!this.customInspect) process = inspectLeaseProcesses([row.holder_pid]).get(row.holder_pid) ?? UNKNOWN_PROCESS;
    else try { process = this.inspect(row.holder_pid); } catch { process = UNKNOWN_PROCESS; }
    return { row, process, at: performance.now() };
  }
}
