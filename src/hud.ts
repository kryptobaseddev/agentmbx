// HUD snapshot files (T312): the daemon writes one small JSON file per bound session and, only
// when the T310 resolver proves a single holder, per holder pid+start; `agentmbx statusline <cli>`
// adapters (T313) read a single file with one cat — never SQL against the store, never a directory
// lookup. Writes are atomic (temp file + rename), private (0700/0600), content-compared, and the
// daemon touches hud/.alive every tick so adapters refuse stale renders when the daemon is down.
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { activePolicies } from "./policy.ts";
import { registeredIdentity, projectIdentities, projectOf } from "./registry.ts";
import { projectLeadView } from "./lead-record.ts";
import { identityLeaseStatus, inspectLeaseProcess, inspectLeaseProcesses, type IdentityLease, type ProcessEvidence } from "./identity-leases.ts";
import { relayFor } from "./relay-client.ts";
import { relayState } from "./relay-v2.ts";
import { cleoSessionOf, resolveStatusIdentity, type StatusLostTo } from "./status-identity.ts";
import { STATUS_V2_SCHEMA } from "./status-schema.ts";
import { hudLine } from "./status-render.ts";
import type { StatusV2WithInbox } from "./status-inbox.ts";
import { sweepPostToolMarkers } from "./posttool.ts";
import { procStart } from "./proc.ts";
import { updateAvailable } from "./update.ts";
import { version } from "./version.ts";
import type { MbxNode } from "./node.ts";
import { ARCHIVED_DELIVERY_SQL, LIVE_DELIVERY_SQL, type MessageRow } from "./store.ts";
import { taskHintFields } from "./envelope.ts";
import { PRUNED_KEY } from "./retention.ts";
import { readCloudEnrolment } from "./cloud-key.ts";

export const HUD_SCHEMA = "mbx.status/v1" as const;
export const HUD_ALIVE_MAX_MS = 10_000;

export type HudResolvedBy = "session_id" | "pid" | "none";

export interface HudStatus {
  schema: typeof HUD_SCHEMA;
  mbx_version: string;
  update_available: string | null;
  identity: { name: string | null; role: string | null; state: "bound" | "unbound" | "ambiguous"; candidates?: string[]; lost_to?: StatusLostTo };
  /** Every unacked delivery (new + read). Kept with this meaning so existing readers do not change (T650). */
  unread: number;
  /** T650: not yet read (queued, delivered, notified): the status line's headline. Absent in snapshots written before T650. */
  new?: number;
  /** T650: read but not acked, such as mail read and replied to without an ack. Absent before T650. */
  read?: number;
  needs_reply: number;
  from_owner: number;
  /** T913: imported backlog (forwarded or owner-transferred) not read yet. Counted apart from every field above; present only when non-zero. */
  forwarded?: number;
  outbox_unsent: number;
  policy: string[];
  resolved_by: HudResolvedBy;
}

export const hudDir = (home: string): string => join(home, "hud");
/** Session snapshots are namespaced by CLI so an OpenCode id can never satisfy a Kimi statusline. */
export const hudSessionPath = (home: string, cli: string, sessionId: string): string => join(hudDir(home), `${cli}-${sessionId}.json`);
/** Pid snapshots carry cli, pid AND birth time: two processes started in the same second never collide. */
export const hudPidPath = (home: string, cli: string, pid: number, start: string): string =>
  join(hudDir(home), `${cli}-pid-${pid}-${start.replaceAll(/[^0-9A-Za-z_-]/g, "")}.json`);
/** V2 siblings leave the v1 cache contract and one-cat line adapters unchanged. */
export const hudSessionV2Path = (home: string, cli: string, sessionId: string): string =>
  hudSessionPath(home, cli, sessionId).replace(/\.json$/, ".v2.json");
export const hudPidV2Path = (home: string, cli: string, pid: number, start: string): string =>
  hudPidPath(home, cli, pid, start).replace(/\.json$/, ".v2.json");
export const hudSessionLinePath = (home: string, cli: string, sessionId: string): string =>
  join(hudDir(home), `${cli}-${sessionId}.line`);
export const hudPidLinePath = (home: string, cli: string, pid: number, start: string): string =>
  join(hudDir(home), `${cli}-pid-${pid}-${start.replaceAll(/[^0-9A-Za-z_-]/g, "")}.line`);
export const hudAlivePath = (home: string): string => join(hudDir(home), ".alive");
/** T1046: this session's persona as one line, so a custom statusline shows it with a shell `read`, no process spawn. */
export const hudSessionNamePath = (home: string, cli: string, sessionId: string): string =>
  join(hudDir(home), `${cli}-${sessionId}.name`);

export const HUD_NAME_UNKNOWN = "(unknown)";
/** T1046: the persona line, from an mbx.status/v2 snapshot only: the name when bound (`mailbox` when the snapshot
 *  carries it), `(unbound: <reason>)` when the daemon says unbound, else `(unknown)`. Never "unbound" for unknown.
 *  Names cannot hold parentheses, so the two non-name states can never read as a mailbox. */
export function hudNameText(v2: { identity: { name: string | null; state: string; lost_to?: StatusLostTo }; mailbox?: unknown }): string {
  const id = v2.identity;
  if (id.state === "bound") {
    const name = typeof v2.mailbox === "string" && v2.mailbox ? v2.mailbox : id.name;
    return name ? name : HUD_NAME_UNKNOWN;
  }
  if (id.state === "unbound") return `(unbound: ${id.lost_to ? `${id.lost_to.name} is held by ${id.lost_to.cli} ${id.lost_to.session}` : "no identity"})`;
  return HUD_NAME_UNKNOWN;
}

/** T1154: `<cli>-<session>` to its title text for this tick; null when the row's step failed, so a title is left as it is. */
export type HudTitles = Map<string, string | null>;

const CLI_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const SID_RE = /^[A-Za-z0-9_-]{1,128}$/;

type MailCounts = Required<Pick<HudStatus, "unread" | "new" | "read" | "needs_reply" | "from_owner">> & Pick<HudStatus, "forwarded">;
/** T1066: the mailbox's unread copies grouped by the CLEO task ids their envelopes reference, bounded to THREADS_BY_TASK_MAX. */
export interface TaskThreadCount { task: string; unread: number; threads: number; last_activity: string }
export const THREADS_BY_TASK_MAX = 10;
type Tally = { counts: MailCounts; tasks: TaskThreadCount[] };
const mailCounts = new WeakMap<MbxNode, { local: number; external: number; agents: Map<string, Tally> }>();
/** T1060: what one unacked message adds to its mailbox's tally; null when it only counts as unread (most mail). */
type MailFacts = { needs_reply: boolean; authority: boolean; tasks: string[]; thread: string; ts: string } | null;
/** T1060: per mailbox, the facts of its live unacked messages. A stored message never changes, so these outlive the counts above, which
 *  any commit on the host invalidates: a recount then reads delivery states, not every unread body and envelope again. Only a prune
 *  frees an id for other content, so `pruned` (PRUNED_KEY) is what they were read under. */
const mailFacts = new WeakMap<MbxNode, Map<string, { pruned: string | null; facts: Map<string, MailFacts> }>>();

// T918: a daemon tick used to materialize every unacked body and parse every envelope.
// total_changes observes this connection, data_version observes commits by other connections.
// Never read or populate the memo inside a transaction, which may roll back. Only counts
// survive a tick. An authority-bearing mailbox always rechecks current grants and keys.
// T1066: the same scan tallies unread copies by task ref, so threads_by_task shares this memo and its invalidation (any
// delivery, read or ack commits a change, which moves total_changes or data_version).
function deliveryCounts(node: MbxNode, name: string | null): Tally {
  if (!name) return { counts: { unread: 0, new: 0, read: 0, needs_reply: 0, from_owner: 0 }, tasks: [] };
  const db = node.store.db;
  let agents: Map<string, Tally> | undefined;
  if (!db.isTransaction) {
    const { local, external } = db.prepare("SELECT total_changes() AS local, data_version AS external FROM pragma_data_version").get() as { local: number; external: number };
    const prior = mailCounts.get(node);
    if (prior && prior.local === local && prior.external === external) {
      agents = prior.agents;
      const hit = agents.get(name);
      if (hit) return hit;
    } else {
      agents = new Map();
      mailCounts.set(node, { local, external, agents });
    }
  }
  // T913: imported backlog is counted apart (forwarded) and never in unread, new, read, needs_reply or from_owner.
  const rows = db.prepare(`SELECT d.msg_id AS id, d.state AS delivery_state, ${LIVE_DELIVERY_SQL} AS live, ${ARCHIVED_DELIVERY_SQL} AS archived,
        (SELECT v FROM kv WHERE k = '${PRUNED_KEY}') AS pruned FROM deliveries d
        WHERE d.agent = ? AND d.state <> 'acked'`).all(name) as unknown as { id: string; delivery_state: string; live: number; archived: number; pruned: string | null }[];
  const pruned = rows[0]?.pruned ?? null, kept = agents && mailFacts.get(node)?.get(name);
  const known = kept?.pruned === pruned ? kept.facts : undefined, facts = new Map<string, MailFacts>(); // rebuilt each time: acked and pruned mail drops out
  let hasAuthority = false;
  let unread = 0, fresh = 0, read = 0, needs_reply = 0, from_owner = 0, forwarded = 0;
  const byTask = new Map<string, { unread: number; threads: Set<string>; last: string }>();
  for (const row of rows) {
    if (!row.live) { if (!row.archived && row.delivery_state !== "read") forwarded += 1; continue; } // T927: archived counts nowhere
    unread += 1;
    if (row.delivery_state === "read") read += 1; else fresh += 1;
    let f = known?.get(row.id);
    if (f === undefined) {
      const m = db.prepare("SELECT thread, ts, envelope FROM messages WHERE id = ?").get(row.id) as { thread: string; ts: string; envelope: string };
      const e = JSON.parse(m.envelope) as { needs_reply?: boolean; authority?: unknown; meta?: { task_refs?: unknown } };
      const tasks = taskHintFields(e.meta?.task_refs).task_refs ?? [], authority = e.authority != null;
      f = e.needs_reply || authority || tasks.length ? { needs_reply: !!e.needs_reply, authority, tasks, thread: m.thread, ts: m.ts } : null;
    }
    facts.set(row.id, f);
    if (!f) continue;
    if (f.needs_reply) needs_reply += 1;
    for (const task of f.tasks) {
      const t = byTask.get(task) ?? { unread: 0, threads: new Set<string>(), last: "" };
      t.unread += 1; t.threads.add(f.thread); if (f.ts > t.last) t.last = f.ts;
      byTask.set(task, t);
    }
    if (f.authority) {
      hasAuthority = true;
      if (node.authorityFor(db.prepare("SELECT * FROM messages WHERE id = ?").get(row.id) as unknown as MessageRow)?.ok) from_owner += 1;
    }
  }
  if (agents) {
    let byName = mailFacts.get(node);
    if (!byName) mailFacts.set(node, byName = new Map());
    if (facts.size) byName.set(name, { pruned, facts }); else byName.delete(name);
  }
  const counts: MailCounts = { unread, new: fresh, read, needs_reply, from_owner, ...(forwarded ? { forwarded } : {}) };
  const tasks = [...byTask].map(([task, t]) => ({ task, unread: t.unread, threads: t.threads.size, last_activity: t.last }))
    .sort((a, b) => b.unread - a.unread || (a.last_activity === b.last_activity ? (a.task < b.task ? -1 : 1) : a.last_activity < b.last_activity ? 1 : -1))
    .slice(0, THREADS_BY_TASK_MAX);
  const tally = { counts, tasks };
  if (!hasAuthority && (unread || forwarded)) agents?.set(name, tally);
  return tally;
}

/** T1066: `name`'s own unread copies by task: the top THREADS_BY_TASK_MAX tasks by unread count, then latest activity. */
export const unreadByTask = (node: MbxNode, name: string): TaskThreadCount[] => deliveryCounts(node, name).tasks;

/** Build one mbx.status/v1 snapshot. `from_owner` re-checks authority now, so a revoked grant drops out. */
export function hudStatus(node: MbxNode, o: { agent: string | null; state: HudStatus["identity"]["state"]; resolvedBy: HudResolvedBy; candidates?: string[]; lostTo?: StatusLostTo }): HudStatus {
  const name = o.agent;
  const { counts } = deliveryCounts(node, name);
  const outbox = name
    ? node.store.db.prepare(`SELECT COUNT(DISTINCT o.msg_id) n FROM outbox o JOIN messages m ON m.id = o.msg_id
        WHERE substr(m.from_addr, 1, instr(m.from_addr, '@') - 1) = ?`).get(name) as { n: number }
    : { n: 0 };
  const role = name ? registeredIdentity(node.store, name)?.role
    ?? (node.agents().find((a) => a.name === name && a.host === node.host)?.role ?? null) : null;
  const policies = name ? activePolicies(node.store.db, name, node.host) : [];
  return {
    schema: HUD_SCHEMA, mbx_version: version(), update_available: updateAvailable(node.store),
    identity: { name, role, state: o.state, ...(o.candidates ? { candidates: o.candidates } : {}), ...(o.lostTo ? { lost_to: o.lostTo } : {}) },
    ...counts,
    outbox_unsent: Number(outbox.n),
    policy: policies.map((p) => p.level),
    resolved_by: o.resolvedBy,
  };
}

/** New (unread, not yet read) mail; a snapshot from before T650 only has the unacked total. */
export const newCount = (snap: Pick<HudStatus, "unread" | "new">): number => snap.new ?? snap.unread;

/** The pre-rendered statusline segment: the daemon writes it next to each snapshot so the adapter
 *  is one `cat` with no JSON parsing (review: node startup already dominates the render budget).
 *  T1051: rendered by the shared status renderer, so it names the persona as the mod and the sidebar do. */
export { hudLine };

// T366: Kimi's `[status_line].command` REPLACES the built-in footer (the T347 premise that `items`
// and `command` compose was wrong), so every kimi-rendered line is alert-only: with nothing to show
// (unread == 0) the line is EMPTY and Kimi renders its own footer items untouched; with unread mail
// the alert takes footer line 1. Every other CLI's command composes with its built-in items and its
// line is unchanged. Unbound/ambiguous rows never reach this: the writer renders their identity text
// for every CLI, Kimi included, since a session with no persona is itself the alert (T1083).
// T650: only new mail raises Kimi's alert; read-but-unacked mail alone leaves Kimi's own footer in place.
const cliLine = (cli: string, snap: HudStatus): string => cli === "kimi" && !newCount(snap) ? "" : hudLine(snap);

/** T1083: what a statusline prints when the daemon did not report this session's state: a stale or absent heartbeat, or
 *  no line for the session (never bound, bound since the last tick, or a row whose step failed). Never blank, never "unbound". */
export const HUD_LINE_UNKNOWN = `mbx ${HUD_NAME_UNKNOWN}`;
/** T1083: the statusline input named no usable session id, so nothing can say which persona it is. */
export const HUD_LINE_NO_SESSION = hudLine(null);
const writeSeg = (path: string, seg: string): void => writeIfChanged(path, seg ? `${seg}\n` : "");

const writeIfChanged = (path: string, content: string): void => {
  try { if (readFileSync(path, "utf8") === content) return; } catch { /* absent: write */ }
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, content, { mode: 0o600 });
  renameSync(tmp, path); // atomic on POSIX: statuslines always read a complete file
  chmodSync(path, 0o600);
};

/**
 * Write snapshots for every bound session and (only when the resolver proves one holder) holder
 * pid+start; drop files whose binding vanished; touch .alive. Per-row failures never abort the
 * pass, and the whole step is wrapped by the caller's own try. Returns each live session's title text (T1154).
 */
export function writeHud(node: MbxNode, now = Date.now()): HudTitles {
  const titles: HudTitles = new Map();
  const dir = hudDir(node.home);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const rows = node.store.db.prepare(`SELECT agent, cli, session_id, pid, pid_start, updated_at FROM sessions
    WHERE session_id NOT LIKE 'mcp-%'`).all() as { agent: string; cli: string; session_id: string; pid: number | null; pid_start: string | null; updated_at: string }[];
  const wanted = new Set<string>();
  const perAgent = new Map<string, HudStatus>(); // mailbox/authority/policy counts once per agent
  const snapshotFor = (name: string, resolvedBy: HudResolvedBy): HudStatus => {
    let base = perAgent.get(name);
    if (!base) {
      base = hudStatus(node, { agent: name, state: "bound", resolvedBy });
      perAgent.set(name, base);
    }
    return { ...base, resolved_by: resolvedBy };
  };
  const pidDone = new Set<string>();
  // One ps for every distinct pid, not one per row (review low 4). Session rows record the
  // harness parent; the lease holder is the MCP pid, and the v2 file has to verify that pid
  // in the same pass (T572).
  const holderPids = (node.store.db.prepare(
    `SELECT l.holder_pid AS pid FROM identity_leases l
     JOIN sessions s ON s.agent=l.name AND s.cli=l.cli AND s.session_id=l.session_id
     WHERE l.released_at IS NULL AND l.holder_pid > 0`).all() as { pid: number }[]).map((r) => r.pid);
  const pids = [...new Set([...rows.map((r) => r.pid).filter((p): p is number => !!p), ...holderPids])];
  const evidence = new Map<number, { alive: boolean | null; start: string | null }>();
  try {
    for (const [pid, ev] of inspectLeaseProcesses(pids)) evidence.set(pid, ev);
  } catch { /* evidence unavailable: pid files are skipped this pass */ }
  for (const row of rows) {
    try {
      if (!CLI_RE.test(row.cli) || !SID_RE.test(row.session_id)) continue; // writer-side id validation
      // Review round 3: a row whose pid this pass proves dead (or a row with no pid at all, which can
      // never be proven live — no production binder omits a pid) renders until the reaper deletes the
      // binding. Skip it so its stale files prune now. Absent evidence is not proof of death.
      if (!row.pid) continue;
      if (evidence.get(row.pid)?.alive === false) continue;
      // Round 4: a REUSED pid is alive but belongs to a different process. procStart and the row's
      // recorded pid_start come from the same process table (same string format on every platform), so
      // a positive mismatch proves reuse. No start evidence (empty table): do not skip.
      const liveStart = procStart(row.pid);
      if (row.pid_start && liveStart && liveStart !== row.pid_start) continue;
      const resolved = resolveStatusIdentity(node, row.cli, { sessionId: row.session_id, pid: row.pid });
      const namePath = hudSessionNamePath(node.home, row.cli, row.session_id);
      if (resolved.state !== "bound" || !resolved.name) {
        // never render unbound or ambiguous mail (review low 9); T1046: the persona line still says which state it is
        // T1083: the .line says it too (identityText: unbound with its reason, or unknown), so no statusline goes blank.
        // The shared process inventory and clock are passed, so this row never spawns its own ps on a tick.
        let text = HUD_NAME_UNKNOWN, seg = HUD_LINE_NO_SESSION;
        try {
          const o = { cli: row.cli, sessionId: row.session_id, agent: null, state: resolved.state,
            resolvedBy: "none" as const, candidates: resolved.candidates, lostTo: resolved.lost_to };
          const v2 = hudStatusV2(node, o, { v1: hudStatus(node, o), processes: evidence, now });
          text = hudNameText(v2);
          seg = hudLine(v2);
        } catch { /* no v2 snapshot: unknown */ }
        wanted.add(namePath);
        writeIfChanged(namePath, `${text}\n`);
        titles.set(`${row.cli}-${row.session_id}`, `mbx ${text}`);
        const linePath = hudSessionLinePath(node.home, row.cli, row.session_id);
        wanted.add(linePath);
        writeSeg(linePath, seg);
        continue;
      }
      const resolvedBy = resolved.resolved_by ?? "none";
      const snapshot = snapshotFor(resolved.name, resolvedBy);
      const sessionPath = hudSessionPath(node.home, row.cli, row.session_id);
      wanted.add(sessionPath);
      writeIfChanged(sessionPath, JSON.stringify(snapshot));
      const v2Path = hudSessionV2Path(node.home, row.cli, row.session_id);
      let nameText = HUD_NAME_UNKNOWN; // T1046: no v2 snapshot means the persona is unknown, never a guess
      try {
        const v2 = hudStatusV2(node, {
          cli: row.cli, sessionId: row.session_id, agent: resolved.name, state: "bound", resolvedBy,
        }, { v1: snapshot, processes: evidence, now });
        writeIfChanged(v2Path, JSON.stringify(v2));
        wanted.add(v2Path);
        nameText = hudNameText(v2);
      } catch { /* v2 metadata failure must not suppress legacy statuslines; stale v2 prunes */ }
      wanted.add(namePath);
      writeIfChanged(namePath, `${nameText}\n`);
      const fresh = newCount(snapshot);
      titles.set(`${row.cli}-${row.session_id}`, `mbx ${nameText}${fresh ? ` ${fresh}↑` : ""}`);
      const line = cliLine(row.cli, snapshot);
      wanted.add(hudSessionLinePath(node.home, row.cli, row.session_id));
      writeSeg(hudSessionLinePath(node.home, row.cli, row.session_id), line);
      // Critical fix: a pid file is written per (cli, pid) only when a pid-ONLY resolution proves a
      // single holder — keyed by the pid's birth time so a reused pid can never inherit another
      // agent's mail, and never written while the pid is ambiguous (the owner's probe).
      if (row.pid && !pidDone.has(`${row.cli}:${row.pid}`)) {
        pidDone.add(`${row.cli}:${row.pid}`);
        const byPid = resolveStatusIdentity(node, row.cli, { pid: row.pid });
        if (byPid.state === "bound" && byPid.name && byPid.resolved_by === "pid") {
          const start = evidence.get(row.pid)?.start ?? null;
          if (start) {
            const pidSnap = snapshotFor(byPid.name, "pid");
            const p = hudPidPath(node.home, row.cli, row.pid, start);
            wanted.add(p);
            writeIfChanged(p, JSON.stringify(pidSnap));
            const pv2 = hudPidV2Path(node.home, row.cli, row.pid, start);
            try {
              const v2 = hudStatusV2(node, {
                cli: row.cli, sessionId: null, agent: byPid.name, state: "bound", resolvedBy: "pid",
              }, { v1: pidSnap, processes: evidence, now });
              writeIfChanged(pv2, JSON.stringify(v2));
              wanted.add(pv2);
            } catch { /* preserve the v1 pid adapter when v2 metadata is unavailable */ }
            const pl = hudPidLinePath(node.home, row.cli, row.pid, start);
            wanted.add(pl);
            writeSeg(pl, cliLine(row.cli, pidSnap));
          }
        }
      }
    } catch { titles.set(`${row.cli}-${row.session_id}`, null); /* one bad row never aborts the pass */ }
  }
  // Files whose binding vanished go on the next tick — not after a grace period (review high 2).
  for (const file of readdirSync(dir)) {
    const path = join(dir, file);
    if (wanted.has(path) || file === ".alive") continue;
    try { unlinkSync(path); } catch { /* gone: fine */ }
  }
  // T342: post-tool markers outlive released/reaped sessions; delete files whose session is not bound.
  sweepPostToolMarkers(node.home, new Set(rows.map((r) => `${r.cli}-${r.session_id}`)));
  // Heartbeat: adapters refuse to render from a snapshot older than HUD_ALIVE_MAX_MS.
  const alive = String(now);
  try { if (readFileSync(hudAlivePath(node.home), "utf8") !== alive) writeFileSync(hudAlivePath(node.home), alive, { mode: 0o600 }); } catch { writeFileSync(hudAlivePath(node.home), alive, { mode: 0o600 }); }
  return titles;
}

/** How a cli session is woken when mail wants it; informational, from the cli's wiring (src/wake.ts). */
const WAKE_PATH: Record<string, string> = {
  claude: "channel", // pushed through the session's inbox socket (sessions.channel)
  codex: "queue", // `codex queue`
  opencode: "api", // service API synthetic endpoint
  kimi: "watcher", // terminal Kimi wakes through `agentmbx watch`; the desktop app has its own socket
  hermes: "watcher", // the Hermes bg-process watcher is the wake path (T460)
  grok: "watcher", // Grok wakes through `agentmbx watch` (T435)
  agy: "watcher", // Antigravity wakes through `agentmbx watch` run via run_command
  copilot: "none",
  cursor: "none",
  gemini: "none",
};

/**
 * The mbx.status/v2 emitter (T404): one v2 snapshot for a (cli, session) pair, built on top of the v1
 * hudStatus snapshot so the two schemas never disagree on counts. Identity resolution is the caller's
 * (the T310 resolver at every call site): an unbound session yields an explicit unbound result, never an
 * error and never another identity's mailbox. Served by the T407 loopback endpoint and `agentmbx status
 * --schema mbx.status/v2` (T406); `sessionId` may be null for pid-resolved CLI calls, which skip the
 * lease/session-row lookups that need a session id.
 */
/** T893: the account link is this host's cloud enrolment (`agentmbx login`, or `cleo login` via --from-cleo): its host id, else null. */
function cloudAccount(home: string): string | null {
  try { return readCloudEnrolment(home)?.host_id ?? null; } catch { return null; }
}

export function hudStatusV2(node: MbxNode, o: {
  cli: string;
  sessionId: string | null;
  agent: string | null;
  state: HudStatus["identity"]["state"];
  resolvedBy: HudResolvedBy;
  candidates?: string[];
  lostTo?: StatusLostTo;
  includeInbox?: boolean;
}, cached?: { v1: HudStatus; processes: ReadonlyMap<number, ProcessEvidence>; now: number }): StatusV2WithInbox {
  const v1 = cached?.v1 ?? hudStatus(node, { agent: o.agent, state: o.state, resolvedBy: o.resolvedBy, candidates: o.candidates, lostTo: o.lostTo });
  const name = o.agent;
  const sessionRow = o.sessionId
    ? node.store.db.prepare("SELECT agent, cwd, channel FROM sessions WHERE cli=? AND session_id=?").get(o.cli, o.sessionId) as { agent: string; cwd: string | null; channel: number } | undefined
    : undefined;
  const leaseRow = name && o.sessionId
    ? node.store.db.prepare("SELECT * FROM identity_leases WHERE name=? AND cli=? AND session_id=? AND released_at IS NULL")
        .get(name, o.cli, o.sessionId) as IdentityLease | undefined
    : undefined;
  const projectDir = sessionRow?.cwd ? projectOf(sessionRow.cwd) : undefined;
  const relayUrl = relayFor(node);
  const relay = relayUrl ? relayState(node, relayUrl) : null;
  return {
    schema: STATUS_V2_SCHEMA,
    mbx_version: v1.mbx_version,
    identity: v1.identity,
    registration: {
      registered: name ? registeredIdentity(node.store, name) !== null : false,
      lease: leaseRow
        ? {
            holder_cli: leaseRow.cli,
            holder_session: leaseRow.session_id,
            verified: identityLeaseStatus(leaseRow, cached?.now ?? Date.now(), cached?.processes.get(leaseRow.holder_pid) ?? inspectLeaseProcess(leaseRow.holder_pid)).state === "live",
          }
        : null,
    },
    inbox: {
      unread: v1.unread, new: newCount(v1), read: v1.read ?? 0, needs_reply: v1.needs_reply, from_owner: v1.from_owner, outbox_unsent: v1.outbox_unsent,
      ...(o.includeInbox ? { recent: name && o.state === "bound" && sessionRow?.agent === name
        ? (node.store.db.prepare(`SELECT m.id, m.from_addr AS sender, m.subject, m.kind, m.ts,
            json_extract(m.envelope, '$.needs_reply') AS needs_reply
            FROM deliveries d JOIN messages m ON m.id=d.msg_id
            WHERE d.agent=? AND d.state<>'acked' AND ${LIVE_DELIVERY_SQL} ORDER BY m.ts DESC, m.id DESC LIMIT 3`)
            .all(name) as unknown as { id: string; sender: string; subject: string; kind: string; ts: string; needs_reply: number | null }[])
            .map(m => ({ ...m, needs_reply: m.needs_reply === 1 }))
        : [] } : {}),
    },
    harness: {
      cli: o.cli,
      session_id: o.sessionId,
      wake_path: name ? (sessionRow?.channel ? "channel" : (WAKE_PATH[o.cli] ?? "none")) : "none",
      policy: v1.policy,
    },
    cloud: relayUrl
      ? {
          relay: { url: relayUrl, state: relay?.state ?? "unreachable", last_ack: relay?.at ?? null },
          key_ad_expiry: relay?.enc_ad_exp ?? null,
          account: cloudAccount(node.home),
        }
      : { relay: { url: null, state: "unset", last_ack: null }, key_ad_expiry: null, account: cloudAccount(node.home) },
    devices: node.peers().filter((p) => p.state === "approved").map((p) => ({
      host: p.host,
      address: p.addr,
      reachability: "unknown", // no presence probe behind this; last LAN contact is not tracked yet
      last_presence: null,
    })),
    project: name && projectDir
      ? { directory: projectDir, lead: projectLeadView(node, projectDir).address, members: [...projectIdentities(node.store, projectDir)].sort() }
      : null,
    resolved_by: v1.resolved_by,
    // T1066: the session's own mailbox and ids, for CLEO's briefing and statusline. Counts are that mailbox's own copies only.
    mailbox: name && o.state === "bound" ? name : null,
    harness_session_id: o.sessionId,
    cleo_session_id: o.sessionId ? cleoSessionOf(node, o.cli, o.sessionId) : null,
    unread: v1.unread,
    threads_by_task: name && o.state === "bound" ? unreadByTask(node, name) : [],
  };
}
