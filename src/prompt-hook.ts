// The Claude UserPromptSubmit hook's fast path (T-hook-fail-fast). It runs on every prompt of every session, so it must never wait
// for the store and never take its write lock:
//
//   * reads: one read-only, query_only connection with a short busy wait. In WAL mode readers do not block on a writer.
//   * writes: none while it decides. Its "already told this session about these ids" memory is a small private file per
//     session (hook-state/), not rows in the shared store. After the answer is printed it makes ONE best-effort write of
//     the owner-prompt and activity timestamps, with a zero busy wait: it either lands at once or is retried on the next prompt.
//   * no process inspection, no network, no lease, relay or Nexus work.
//
// Mail is neither lost nor repeated: nothing is marked as told until its notice has been printed (a crash or a skipped hook
// leaves the ids unmarked, so the next prompt tells them), and a marker only moves after the print, so at worst a notice is
// repeated once. Anything this path cannot decide exactly (session not bound yet, a resume notice or an unanswered-mail
// reminder due, an unexpected schema) returns false and the full hook runs, still under the supervisor's deadline.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { canonical, fingerprint } from "./crypto.ts";
import { policyBrief } from "./policy.ts";
import { fileId } from "./private-files.ts";
import { LEAD_CANDIDATE_SLOTS_SQL } from "./project-slot.ts";
import { primeStdin, readStdin } from "./stdin.ts";

/** The store layout this path understands (src/store.ts SCHEMA_VERSION). A different version always takes the full path. */
export const FAST_SCHEMA_VERSION = 3;
const BUSY_WAIT_MS = 150, SYNC_EVERY_MS = 30_000, FULL_RECHECK_MS = 10 * 60_000, REMIND_AFTER_MS = 30 * 60_000;
// Mirrors of src/identity-control.ts, src/identity-availability.ts and src/wake.ts (kept free of their heavy imports; test/prompt-hook.test.ts pins them).
export const controlKey = (cli: string, session: string) => `identity-control:${createHash("sha256").update(canonical([cli, session])).digest("hex")}`;
export const activityKeyOf = (name: string) => `lease-activity:${name}`;
export const humanPromptKeyOf = (agent: string) => `human-prompt:${agent}`;
/** A wake prompt AgentMBX submitted itself: the compact form ("[mbx] 2 new: ...") and, during a rolling upgrade across
 *  machines, the legacy form ("[mbx] 2 new message(s) for ..."). src/wake.ts and src/cli.ts use this same pattern. */
export const WAKE_PROMPT_RE = /\[mbx\] \d+ new(?:: | message\(s\) for )/;
export const isWakePrompt = (prompt: unknown): boolean => typeof prompt === "string" && WAKE_PROMPT_RE.test(prompt);
export const isHumanPromptText = (prompt: unknown): boolean => typeof prompt === "string" && !!prompt.trim() && !/^\s*\[mbx(-watch)?\]/.test(prompt);
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

interface State { promptseen?: string[]; readseen?: string[]; brief?: string; fullAt?: number; syncAt?: number; human?: string;
  /** T1166: the unread project mail already handed to the full hook, as `<slot>:<id>`. */
  slotAsked?: string[];
  /** The full hook ran (or may have run) since this file was written, and it keeps its own markers in the store: re-read those. */
  reseed?: boolean }
interface Descriptor { cli: string; session_id: string; lease_session_id: string; control_key: string; mcp_pid: number; mcp_start: string; parent_pid: number; agent: string; generation: string | null }
type Row = Record<string, unknown>;

const statePath = (home: string, sid: string) => join(home, "hook-state", `prompt-claude-${sha(sid).slice(0, 32)}.json`);
/** null when there is no file yet. */
function readState(file: string): State | null { try { const s = JSON.parse(readFileSync(file, "utf8")); return s && typeof s === "object" ? s : null; } catch { return null; } }
const list = (raw: string | undefined): string[] | undefined => { try { const v = JSON.parse(raw ?? "null"); return Array.isArray(v) && v.every(x => typeof x === "string") ? v : undefined; } catch { return undefined; } };
/** State files of sessions that have not prompted for this long are dead weight (a session id is never reused after it ends). */
export const STATE_MAX_AGE_MS = 14 * 24 * 3600_000;
/** Bounded, best effort: runs only when a session creates its file, removes old files, and never throws. */
export function pruneHookState(dir: string, now = Date.now(), maxFiles = 200): number {
  let removed = 0;
  try {
    for (const name of readdirSync(dir)) {
      if (removed >= maxFiles) break;
      if (!/^prompt-claude-[0-9a-f]+\.json(\.\d+\.tmp)?$/.test(name)) continue; // never touch anything that is not ours
      try { if (now - statSync(join(dir, name)).mtimeMs > STATE_MAX_AGE_MS) { rmSync(join(dir, name), { force: true }); removed++; } } catch { /* raced */ }
    }
  } catch { /* no directory yet */ }
  return removed;
}
function writeState(file: string, state: State): void {
  mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
  if (!existsSync(file)) pruneHookState(join(file, ".."));
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  renameSync(tmp, file);
}

export interface FastOptions { home: string; deadlineMs: number; input?: Record<string, unknown>; ppid?: number; now?: number; out?: (text: string) => void }

/** The agent (and session row) a `cli` session is bound to, when the binding, its lease and its session row all agree and the session's provider
 *  process is `ppid`; otherwise null (the full hook decides). Read-only. Shared by the prompt fast path and the daemon (T899, T973). */
export function boundHookAgent(db: DatabaseSync, cli: string, sid: string, ppid: number): { agent: string; session: Row } | null {
  const raw = (db.prepare("SELECT v FROM kv WHERE k=?").get(controlKey(cli, sid)) as { v: string } | undefined)?.v;
  if (!raw) return null;
  const d = JSON.parse(raw) as Descriptor;
  if (d.cli !== cli || d.session_id !== sid || !d.agent || d.parent_pid !== ppid) return null;
  const lease = db.prepare("SELECT token,key_fp,cli,session_id,holder_pid,holder_start,released_at FROM identity_leases WHERE name=?").get(d.agent) as Row | undefined;
  if (!lease || lease.released_at !== null || lease.key_fp !== d.control_key || lease.cli !== d.cli || lease.session_id !== d.lease_session_id
    || lease.holder_pid !== d.mcp_pid || lease.holder_start !== d.mcp_start || (d.generation !== sha(String(lease.token)))) return null;
  const session = db.prepare("SELECT pid,pid_start,session_key FROM sessions WHERE cli=? AND session_id=?").get(cli, sid) as Row | undefined;
  if (!session || typeof session.session_key !== "string" || fingerprint(session.session_key) !== d.control_key || !session.pid) return null;
  return { agent: d.agent, session };
}
export const claudeBoundAgent = (db: DatabaseSync, sid: string, ppid: number) => boundHookAgent(db, "claude", sid, ppid);

/** Returns true when it handled the hook completely (printing nothing is also "handled"), false to run the full hook. Throws on a busy store. */
export function runPromptFastPath(opts: FastOptions): boolean {
  const started = performance.now(), now = opts.now ?? Date.now(), ppid = opts.ppid ?? process.ppid;
  const budget = () => Math.max(1, Math.min(BUSY_WAIT_MS, Math.floor(opts.deadlineMs * 0.6 - (performance.now() - started))));
  let input = opts.input;
  if (!input) {
    const text = readStdin(); primeStdin(text); // the full hook, if it runs, reads the same payload
    try { input = JSON.parse(text || "{}"); } catch { input = {}; }
  }
  const raw = input!.session_id ?? input!.sessionId ?? input!.thread_id;
  const sid = typeof raw === "string" && raw.trim() ? raw : undefined;
  if (!sid || sid.length > 300 || sid !== sid.trim() || /[\u0000-\u001f\u007f-\u009f]/u.test(sid) || sid.startsWith("mcp-")) return false;
  const dbFile = join(opts.home, "mbx.db");
  let host: string;
  try { host = JSON.parse(readFileSync(join(opts.home, "config.json"), "utf8")).host; } catch { return false; }
  if (typeof host !== "string" || !host) return false;
  let db: DatabaseSync;
  try { db = new DatabaseSync(dbFile, { readOnly: true }); } catch { return false; }
  let agent = "", brief = "", n = 0;
  let unacked: { msg_id: string; state: string; imported: number }[] = [], forwarded = 0;
  try {
    db.exec(`PRAGMA busy_timeout=${budget()}`);
    db.exec("PRAGMA query_only=ON");
    if ((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version !== FAST_SCHEMA_VERSION) return false;
    const kv = (k: string) => (db.prepare("SELECT v FROM kv WHERE k=?").get(k) as { v: string } | undefined)?.v;
    const bound = claudeBoundAgent(db, sid, ppid);
    if (!bound) return false; // not bound (yet), or not this provider's binding: the full hook decides
    agent = bound.agent;
    const session = bound.session;
    const file = statePath(opts.home, sid), saved = readState(file);
    // The full hook keeps its dedupe markers in the store. A fresh session (no file yet), or one the full hook has run for since, starts from those,
    // so moving between the two paths neither repeats a notice nor swallows one.
    let state: State = saved ?? {};
    if (!saved || saved.reseed) {
      const tail = `claude:${sid}:${agent}`;
      state = { ...state, reseed: undefined, promptseen: list(kv(`promptseen:${tail}`)), readseen: list(kv(`readseen:${tail}`)), brief: kv(`policy-noticed:${tail}`) };
    }
    // The first bound prompt of each entry carries the resume notice and records the entry: that is the full hook's job.
    if (kv(`resume-entry:claude:${session.pid}`) !== `${session.pid_start ?? "?"} ${sid}`) { markFull(file, saved, now, false); return false; }
    // Work mail read 30+ min ago with no reply is named by the full hook (and throttled there); look again every 10 minutes.
    // T1166: mail in a project mailbox is told to the project's lead, and only the full hook can verify who that is. The project
    // mailboxes a lead record names this agent for (none for nearly every agent: this one lookup is all they pay) are watched
    // here, and anything new in them goes to the full hook.
    let slots: string[];
    try { slots = (db.prepare(LEAD_CANDIDATE_SLOTS_SQL).all({ $host: host, $agent: agent }) as { slot: string }[]).map(r => r.slot); }
    catch { return false; } // a store without the lead tables: the full hook decides
    const oldRead = db.prepare(`SELECT 1 FROM deliveries WHERE agent IN (?${",?".repeat(slots.length)}) AND state='read' AND updated_at<=? LIMIT 1`).get(agent, ...slots, new Date(now - REMIND_AFTER_MS).toISOString());
    if (oldRead && now - (state.fullAt ?? 0) > FULL_RECHECK_MS) { markFull(file, saved, now, true); return false; }
    db.exec(`PRAGMA busy_timeout=${budget()}`);
    // T913 (mirrors LIVE_DELIVERY_SQL in src/store.ts): imported backlog never raises a notice and is counted apart. A store no
    // process of this build has opened yet has no delivery_sources table, so every copy there is unknown, which is live.
    const sources = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='delivery_sources'").get();
    const imported = sources ? "EXISTS (SELECT 1 FROM delivery_sources ds WHERE ds.msg_id=d.msg_id AND ds.agent=d.agent AND ds.source IN ('forwarded','owner-transferred'))" : "0";
    // T927 (mirrors ARCHIVED_DELIVERY_SQL): archived copies are neither live nor forwarded; a store without the table has none.
    const archived = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='delivery_archive'").get()
      ? "AND NOT EXISTS (SELECT 1 FROM delivery_archive da WHERE da.msg_id=d.msg_id AND da.agent=d.agent)" : "";
    unacked = db.prepare(`SELECT d.msg_id, d.state, ${imported} imported FROM deliveries d WHERE d.agent=? AND d.state <> 'acked' ${archived} ORDER BY d.msg_id`).all(agent) as typeof unacked;
    if (slots.length) {
      const waiting = (db.prepare(`SELECT d.agent || ':' || d.msg_id id FROM deliveries d WHERE d.agent IN (${slots.map(() => "?").join(",")})
        AND d.state NOT IN ('acked','read') AND NOT ${imported} ${archived} ORDER BY d.agent, d.msg_id`).all(...slots) as { id: string }[]).map(r => r.id);
      // The full hook records what it told in the store (promptseen). Ask it once per new id, and again every 10 minutes while
      // an id stays untold (a hook that was cut off, or an agent a record names that does not lead the project now).
      const told = new Set(waiting.length ? list(kv(`promptseen:claude:${sid}:${agent}`)) ?? [] : []);
      const untold = waiting.filter(id => !told.has(id)), asked = state.slotAsked ?? [];
      if (untold.length && (untold.some(id => !asked.includes(id)) || now - (state.fullAt ?? 0) > FULL_RECHECK_MS)) {
        try { writeState(file, { ...(saved ?? {}), reseed: true, fullAt: now, slotAsked: waiting }); } catch { /* the next prompt asks again */ }
        return false;
      }
    }
    forwarded = unacked.filter(r => r.imported && r.state !== "read").length;
    unacked = unacked.filter(r => !r.imported);
    brief = policyBrief(db, agent, host);
    n = unacked.filter(r => r.state !== "read").length;
    // ---- decide (mirrors cli.ts hook(): event "prompt", not a wake prompt) --------------------------------------------------
    const prompt = typeof input!.prompt === "string" ? input!.prompt : undefined;
    const wakePrompt = isWakePrompt(prompt);
    const lines: string[] = [], next: State = { ...state };
    const ids = unacked.filter(r => r.state !== "read").map(r => `${agent}:${r.msg_id}`);
    next.promptseen = ids;
    if (n && !wakePrompt && ids.some(id => !(state.promptseen ?? []).includes(id))) {
      const newBrief = brief && state.brief !== brief;
      lines.push(`[mbx] ${forwarded ? `${n} live / ${forwarded} forwarded unread` : `${n} unread`}${newBrief ? brief : ""}`);
      if (newBrief) next.brief = brief;
    }
    if (!wakePrompt) {
      const readIds = unacked.filter(r => r.state === "read").map(r => r.msg_id);
      if (JSON.stringify(readIds) !== JSON.stringify(state.readseen ?? [])) {
        next.readseen = readIds;
        if (readIds.length) lines.push(`[mbx] ${readIds.length} read, unacked`);
      }
    }
    if (performance.now() - started > opts.deadlineMs * 0.6) return false; // too slow to trust: let the supervisor's deadline decide
    // ---- answer first, then mark ------------------------------------------------------------------------------------------
    const text = lines.length ? JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: lines.join("\n") } }) + "\n" : "";
    if (text) (opts.out ?? ((t: string) => writeSync(1, t)))(text);
    // Test seam (development builds only): a child that has answered and then stalls, to prove the supervisor still delivers the answer.
    if (process.env.AGENTMBX_DEV && Number(process.env.MBX_TEST_STALL_AFTER_PRINT_MS) > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.MBX_TEST_STALL_AFTER_PRINT_MS));
    if (performance.now() - started > opts.deadlineMs * 0.7) return true; // answered, but no time left to mark: the next prompt repeats at worst
    if (isHumanPromptText(prompt)) next.human = new Date(now).toISOString(); // pending until the zero-wait write below lands
    try { writeState(file, next); } catch { /* the next prompt repeats the notice */ }
    bestEffortActivity(opts.home, agent, file, next, now);
    return true;
  } finally { try { db.close(); } catch { /* closed */ } }
}

/** The full hook is about to run for this session: remember that, and that its markers are the current ones. */
function markFull(file: string, saved: State | null, now: number, stamp: boolean) {
  if (!saved) return; // no file: the next fast prompt seeds from the store anyway
  try { writeState(file, { ...saved, reseed: true, ...(stamp ? { fullAt: now } : {}) }); } catch { /* advisory */ }
}

/** The full hook records the owner's last prompt and the session's activity; this does the same with ONE zero-wait write that
 *  is simply retried on a later prompt if another process holds the lock. It never blocks and never fails the hook. */
function bestEffortActivity(home: string, agent: string, file: string, state: State, now: number): void {
  const activityDue = now - (state.syncAt ?? 0) >= SYNC_EVERY_MS;
  if (!state.human && !activityDue) return;
  let rw: DatabaseSync | undefined;
  try {
    const path = join(home, "mbx.db"), opened = fileId(path);
    rw = new DatabaseSync(path);
    rw.exec("PRAGMA busy_timeout=0");
    const put = rw.prepare("INSERT INTO kv (k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v");
    rw.exec("BEGIN IMMEDIATE");
    try {
      if (fileId(path) !== opened) throw new Error("the store was replaced"); // T1187
      if (state.human) put.run(humanPromptKeyOf(agent), state.human);
      if (activityDue) put.run(activityKeyOf(agent), JSON.stringify({ at: now, shared: false }));
      rw.exec("COMMIT");
    } catch (e) { try { rw.exec("ROLLBACK"); } catch { /* none open */ } throw e; }
    delete state.human; if (activityDue) state.syncAt = now;
    writeState(file, state);
  } catch { /* locked right now: state keeps `human` and syncAt, so the next prompt tries again */ }
  finally { try { rw?.close(); } catch { /* closed */ } }
}
