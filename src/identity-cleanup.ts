// Mailbox cleanup (T209, v0.5.2 R6). Older versions minted names on their own (`-mcp-<hash>`, `-<10 hex>`, `-<pid>`), so a
// busy host collected hundreds of mailboxes nobody will hold again. `prune` retires the ones that are provably dead weight;
// `forward` moves one mailbox's unread mail to another with the owner's signature. Neither ever deletes a message.
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { canonical, fingerprint, verifyData } from "./crypto.ts";
import { NAME_RE } from "./envelope.ts";
import { countOutsideLedger, inLedger } from "./project-ledger.ts";
import { leadingReaders, projectKeysOf, projectLabel, projectMailboxByKey } from "./project-mailbox.ts";
import { isSlotName, notSlot, RESERVED_ALIASES } from "./project-slot.ts";
import { identityAvailability, activityKey, parseActivity } from "./identity-availability.ts";
import { hasHeldIdentity, inspectLeaseProcess, processGone, type IdentityLease, type ProcessEvidence } from "./identity-leases.ts";
import { bumpPostToolMarkersForAgent } from "./posttool.ts";
import { AUTO_NAME_RE, registeredIdentity } from "./registry.ts";
import { appointedLeads, mailboxKindKey, parseMailboxKind, SHELL_AGENT_MS, type MbxNode } from "./node.ts";
import { DatabaseSync } from "node:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { sameProcessState } from "./proc.ts";
import { SETUP_CLIS } from "./harness/registry.ts";
import { basename, join } from "node:path";
import { resolveProject } from "./project-key.ts";
import { ARCHIVED_DELIVERY_SQL, isImportedSource, SCHEMA_VERSION, type Store } from "./store.ts";

type CleanupReadContext = { store: Pick<Store, "db">; host: string };
type PruneContext = { store: Pick<Store, "db" | "get">; host: string };
export interface BasenameMigrationPlan {
  project: string; key: string; source: string | null; target: string | null;
  ids: string[]; preserved: number; aliasCorrect: boolean; reason: string | null;
}

/** Pure candidate assessment shared by the read-only preview and guarded apply. No authority is granted by a preview. */
export function basenameMigrationPlan(node: CleanupReadContext, project: string, now = Date.now()): BasenameMigrationPlan {
  const key = resolveProject(project).key, box = projectMailboxByKey(node.store, key);
  const plan: BasenameMigrationPlan = { project, key, source: box?.alias ?? null, target: box?.slot ?? null,
    ids: [], preserved: 0, aliasCorrect: false, reason: null };
  const no = (reason: string) => ({ ...plan, reason });
  if (!box || !box.alias) return no("no allocated project mailbox with a canonical basename alias; designate/setup the project first");
  if (box.home_host !== node.host) return no("project mailbox is homed on another host");
  const keys = projectKeysOf(node.store, box.alias);
  if (keys.length !== 1 || keys[0] !== key) return no("legacy basename has missing, ambiguous or other-project membership");
  if (node.store.db.prepare("SELECT 1 FROM kv WHERE k=?").get(`identity-conflict:${box.alias}`)) return no("legacy ownership requires owner recovery");
  const held = heldReason(node, box.alias, now);
  if (held) return no(`legacy basename is ${held}`);
  const alias = node.store.db.prepare("SELECT v FROM kv WHERE k=?").get(`alias:${box.alias}`)?.v;
  if (typeof alias === "string" && isSlotName(alias) && alias !== box.slot) return no("legacy alias points to another project's mailbox");
  plan.aliasCorrect = alias === box.slot;
  const rows = node.store.db.prepare("SELECT msg_id,state FROM deliveries WHERE agent=? ORDER BY msg_id").all(box.alias) as { msg_id: string; state: string }[];
  for (const row of rows) {
    if (row.state === "read" || row.state === "acked") { plan.preserved++; continue; }
    if (!["queued", "delivered", "notified"].includes(row.state)) return no("legacy mailbox has an unsupported delivery state");
    if (!inLedger(node, box.key, row.msg_id)) return no("legacy pending mail is outside the project's ledger");
    plan.ids.push(row.msg_id);
  }
  return plan;
}

/** Existing-store read snapshot: never construct MbxNode, initialize keys, repair schema or allocate a slot. */
function readCleanup<T>(home: string, read: (node: PruneContext) => T): T {
  const path = join(home, "mbx.db");
  if (!existsSync(path)) throw new Error("mailbox is not initialized; run setup before previewing migration");
  const config = JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as { host?: unknown };
  if (typeof config.host !== "string" || !NAME_RE.test(config.host)) throw new Error("mailbox host configuration is invalid");
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout=5000; PRAGMA query_only=ON; BEGIN");
    if (Number(db.prepare("PRAGMA user_version").get()!.user_version) !== SCHEMA_VERSION) throw new Error("mailbox schema is not compatible with this preview; update/setup first");
    const get = (k: string) => db.prepare("SELECT v FROM kv WHERE k=?").get(k)?.v as string | undefined;
    return read({ store: { db, get }, host: config.host });
  } finally { db.close(); }
}

/** Preview one basename migration without opening a writable node. */
export function readBasenameMigrationPlan(home: string, project: string): BasenameMigrationPlan {
  return readCleanup(home, node => basenameMigrationPlan(node, project));
}

/** Lead-only migration under its existing write lease; use the shared mover, never bootstrap a second route. */
export function migrateBasename(node: MbxNode, caller: string, project: string, now = new Date()): { source: string; target: string; project: string; moved: number; ids: string[]; preserved: number } {
  const result = node.store.tx(() => {
    const plan = basenameMigrationPlan(node, project, now.getTime());
    if (plan.reason || !plan.source || !plan.target) throw new Error(plan.reason ?? "legacy basename is not eligible");
    const auth = authorizeLeadForward(node, caller, plan.source, plan.target, now);
    if (!auth.ok || auth.project !== plan.key) throw new Error(auth.ok ? "lead authority is for another project" : auth.reason);
    const moved = plan.aliasCorrect && !plan.ids.length ? { moved: 0, ids: [] as string[] }
      : moveUnread(node, plan.source, plan.target, { authority: "lead", project: auth.project,
        lead: { agent: caller, record: auth.record }, basenameMigration: true });
    return { source: plan.source, target: plan.target, project: plan.key, ...moved, preserved: plan.preserved };
  });
  if (result.moved) bumpPostToolMarkersForAgent(node.store.db, node.home, caller);
  return result;
}

export const retiredKey = (name: string) => `retired:${name}`;
/** Whether this local name has a retirement marker. */
export const isRetired = (node: PruneContext, name: string) => node.store.get(retiredKey(name)) !== undefined;

/** Where a pruned mailbox's unread mail goes: its project's mailbox (T495). */
export interface PruneForward { slot: string; label: string; unread: number }
export interface PruneRow { name: string; reason: string; messages: number; last_activity: string | null; forward?: PruneForward }

// Lease and project changes need not advance last_activity. Keep the scan's preconditions local to the
// candidate, out of CLI output. A serialized preview cannot authorize an apply in another process.
const pruneChecks = new WeakMap<PruneRow, string>();

/**
 * The project mailbox that takes over a dead generated mailbox's unread mail, or the reason it cannot. It needs exactly ONE project
 * binding whose key has an allocated project mailbox homed on this host. Every unread message must also be in that project's ledger:
 * the ledger already includes whatever was delivered to a bound member, so this is implied by the binding and is why nothing newly
 * reaches the lead (it reads the ledger anyway); it stays as an assertion so a later change to the ledger cannot widen what moves.
 */
function projectForwardFor(node: CleanupReadContext, name: string, unread: number): PruneForward | string {
  const hint = `forward it first (agentmbx identity forward ${name} <to>)`;
  const keys = projectKeysOf(node.store, name);
  if (!keys.length) return hint;
  if (keys.length > 1) return `bound to ${keys.length} projects: ${hint}`;
  const box = projectMailboxByKey(node.store, keys[0]);
  if (!box || box.home_host !== node.host) return `its project has no project mailbox on ${node.host} yet (agentmbx lead set), or ${hint}`;
  const outside = unread ? countOutsideLedger(node, box.key, name) : 0;
  if (outside) return `${outside} of ${unread} unread message(s) are outside the project's ledger: ${hint} with your owner signature`;
  return { slot: box.slot, label: projectLabel(box), unread };
}

/** A mailbox's delivery counts, lease and last activity (deliveries, mail it sent, agents.last_seen, lease heartbeat or release). */
export function mailboxActivity(node: CleanupReadContext, name: string) {
  const db = node.store.db;
  // T927: unread is actionable (archived copies are retired); unacked keeps every unacked copy, archived or not, for cleanup safety.
  const stats = db.prepare(`SELECT COUNT(*) total, COALESCE(SUM(d.state<>'acked' AND NOT ${ARCHIVED_DELIVERY_SQL}),0) unread, COALESCE(SUM(d.state<>'acked'),0) unacked,
    MAX(d.updated_at) at FROM deliveries d WHERE d.agent=?`).get(name) as { total: number; unread: number; unacked: number; at: string | null };
  // MAX(id) is answered from the messages_sender(from_addr, id) index alone; ts is read for that one row only.
  const sent = (db.prepare("SELECT ts at FROM messages WHERE id=(SELECT MAX(id) FROM messages WHERE from_addr=?)").get(`${name}@${node.host}`) as { at: string | null } | undefined)?.at ?? null;
  const seen = (db.prepare("SELECT last_seen FROM agents WHERE name=? AND host=?").get(name, node.host) as { last_seen: string | null } | undefined)?.last_seen ?? null;
  const lease = db.prepare("SELECT * FROM identity_leases WHERE name=?").get(name) as unknown as IdentityLease | undefined;
  const times = [stats.at, sent, seen, lease ? new Date(lease.released_at ?? lease.heartbeat_at).toISOString() : null].filter((t): t is string => !!t).map(t => Date.parse(t)).filter(Number.isFinite);
  return { stats, lease, last: times.length ? Math.max(...times) : null };
}

/** The same local lead appointments protect mail here and in the identity inventory. */
export function protectedLeadNames(node: CleanupReadContext) {
  return appointedLeads(node.store.db, node.host);
}

const planRow = z.object({
  name: z.string().regex(NAME_RE), decision: z.enum(["keep", "ephemeral", "retire"]),
  last_activity: z.iso.datetime().nullable(), reason: z.string(), facts: z.string().regex(/^[a-f0-9]{64}$/),
  unread: z.number().int().nonnegative(), notices: z.number().int().nonnegative(), would_move: z.number().int().nonnegative(),
}).strict();
const planSchema = z.object({
  host: z.string().regex(NAME_RE), days: z.number().min(1),
  projects: z.array(z.object({ key: z.string().nullable(), label: z.string(), rows: z.array(planRow) }).strict()),
}).strict();
type Plan = z.infer<typeof planSchema>;
type Decision = z.infer<typeof planRow>["decision"];
type PruneOptions = { days?: number; now?: number; inspect?: (pid: number) => ProcessEvidence };

function pruneState(node: PruneContext, name: string, lead: boolean) {
  const { store, host } = node, { db } = store;
  const keys = projectKeysOf(store, name), box = keys.length === 1 ? projectMailboxByKey(store, keys[0]) : undefined;
  const agent = db.prepare("SELECT * FROM agents WHERE name=? AND host=?").get(name, host);
  const bindings = db.prepare("SELECT * FROM identity_projects WHERE name=? ORDER BY project").all(name);
  const sessions = db.prepare("SELECT * FROM sessions WHERE agent=? ORDER BY cli,session_id").all(name) as
    { pid: number | null; pid_start: string | null; updated_at: string }[];
  // notice: AgentMBX's own status lines ("Project X: no live lead"). They are not work.
  const deliveries = db.prepare(`SELECT d.msg_id,d.state,d.updated_at,s.source,s.origin,s.at,a.batch,a.at archived,
      EXISTS (SELECT 1 FROM messages m WHERE m.id=d.msg_id AND m.kind='status' AND m.from_addr=?) notice
    FROM deliveries d LEFT JOIN delivery_sources s USING(msg_id,agent) LEFT JOIN delivery_archive a USING(msg_id,agent)
    WHERE d.agent=? AND d.state<>'acked' ORDER BY d.msg_id`).all(`mbx@${host}`, name);
  const kind = store.get(mailboxKindKey(name)), alias = store.get(`alias:${name}`);
  const reserved = !!db.prepare("SELECT 1 FROM project_mailboxes WHERE alias=? OR slot=? OR alias||'-lead'=?").get(name, name, name);
  const conflict = store.get(`identity-conflict:${name}`), activity = store.get(activityKey(name));
  const registration = registeredIdentity(store, name), retired = store.get(retiredKey(name));
  const remembered = db.prepare("SELECT k FROM kv WHERE k GLOB 'name:*' AND v=? ORDER BY k").all(name);
  const { stats, lease, last } = mailboxActivity(node, name);
  // Only a digest leaves the store. In particular, never put lease tokens or session keys in plans or journals.
  const facts = createHash("sha256").update(JSON.stringify([host, store.get("replay:epoch"), name, agent, bindings, box,
    sessions, deliveries, kind, alias, reserved, conflict, activity, registration, retired, lead, stats, lease, last, remembered])).digest("hex");
  return { keys, box, agent, bindings, sessions, deliveries, kind, alias, reserved, conflict, activity, registration, stats, lease, last, facts };
}

/** T1163: what a reviewed retire does with unread work. `move` goes to the project mailbox. A copy that mailbox already has, not
 *  archived, is with the lead. `blocked` counts work no lead would see: such a mailbox is kept. */
function unreadWork(node: PruneContext, { box, deliveries }: PruneState): { move: string[]; blocked: number } {
  const office = box?.home_host === node.host ? box : undefined, move: string[] = [];
  const copy = node.store.db.prepare(`SELECT EXISTS (SELECT 1 FROM delivery_archive a WHERE a.msg_id=d.msg_id AND a.agent=d.agent) archived
    FROM deliveries d WHERE d.msg_id=? AND d.agent=?`);
  let blocked = 0;
  for (const d of deliveries) {
    if (d.state === "read" || d.notice) continue;
    const id = String(d.msg_id), there = office && copy.get(id, office.slot);
    if (there && !there.archived) continue;
    if (!there && office && inLedger(node, office.key, id)) move.push(id);
    else blocked++;
  }
  return { move, blocked };
}
const blockedReason = (n: number) => `${n} unread have no project mailbox to go to`;

// Only legacy prune and the snapshot include incoming delivery times.
function lastOwnActivity(node: PruneContext, name: string, { agent, sessions, lease }: PruneState) {
  const sent = node.store.db.prepare("SELECT MAX(ts) at FROM messages WHERE from_addr=?").get(`${name}@${node.host}`);
  const times = [agent?.last_seen, sent?.at, ...sessions.map(s => s.updated_at)].map(t => Date.parse(String(t)));
  if (lease) times.push(lease.claimed_at, lease.heartbeat_at, lease.released_at ?? NaN);
  const last = Math.max(...times.filter(Number.isFinite));
  return Number.isFinite(last) ? last : null;
}

// The operator can correct an uncertain name. No edit can overrule ownership, liveness or the project's mail boundary.
function assessPrune(node: PruneContext, name: string, lead: boolean, review: boolean, o: PruneOptions) {
  const state = pruneState(node, name, lead);
  const { stats, lease, registration, box, keys, kind, sessions, bindings, agent } = state;
  const last = review ? lastOwnActivity(node, name, state) : state.last;
  const now = o.now ?? Date.now(), days = o.days ?? 7;
  const pending = review ? state.deliveries.filter(d => d.state !== "read") : [];
  const unread = review ? pending.length : stats.unacked;
  const key = keys.length === 1 ? keys[0] : null;
  const label = box ? projectLabel(box) : key ?? (keys.length ? "Multiple projects" : "Unbound");
  let move: string[] = [];
  const result = (decision: Decision, reason: string, editable = false, forward?: PruneForward) => {
    const row: PruneRow = { name, reason, messages: stats.total, last_activity: last === null ? null : new Date(last).toISOString(), ...(forward ? { forward } : {}) };
    if (decision === "retire") pruneChecks.set(row, state.facts);
    return { key, label, row, editable, move, plan: { name, decision, reason, last_activity: row.last_activity, unread,
      notices: pending.filter(d => d.notice).length, facts: state.facts } };
  };
  const keep = (why: string) => result("keep", why);
  if (isSlotName(name) || state.reserved) return keep("project mailbox or alias");
  if (RESERVED_ALIASES.has(name) || SETUP_CLIS.some(cli => name.endsWith(`-${cli}`))
    || bindings.some(b => basename(String(b.project)).toLowerCase() === name)) return keep("reserved name");
  if (lead) return keep("project lead");
  if (kind !== undefined) {
    const recorded = parseMailboxKind(kind);
    if (recorded?.lifetime === "ephemeral") return keep("already ephemeral, handled by the session cleanup");
    return keep(recorded?.lifetime === "persistent" ? "recorded as persistent" : "recorded role or uncertain mailbox kind");
  }
  if (state.conflict !== undefined || state.alias !== undefined) return keep("ownership conflict or existing forwarding route");
  const generated = AUTO_NAME_RE.test(name) && !registration;
  if (!review && !generated) return keep(AUTO_NAME_RE.test(name) ? "registered" : "chosen name");
  if (review && lease?.released_at === null) return keep("held, idle or unverified lease");
  if (lease?.released_at === null) {
    const a = identityAvailability({ lease, evidence: (o.inspect ?? inspectLeaseProcess)(lease.holder_pid),
      activity: parseActivity(state.activity), now, homes: { codexStore: node.store } });
    return keep(`${a.state === "idle" ? "idle" : "unreleased lease"} — ${a.reason}`);
  }
  if (lease?.release_reason === "idle" && !processGone(lease.holder_start, (o.inspect ?? inspectLeaseProcess)(lease.holder_pid)))
    return keep("idle lease, holder exit unconfirmed");
  if (sessions.some(s => !s.pid || sameProcessState(s.pid, s.pid_start) !== false)) return keep("idle session or process exit unconfirmed");
  if (agent?.cli === "cli" && last !== null && now - last < SHELL_AGENT_MS) return keep("active shell sender");
  if (!review) {
    let forward: PruneForward | undefined;
    if (unread) {
      const f = projectForwardFor(node, name, unread);
      if (typeof f === "string") return keep(`${unread} unread: ${f}`);
      forward = f;
    }
    if (last !== null && last > now - days * 86_400_000) return keep(`active within ${days} days`);
    return result("retire", forward ? `generated name, unheld, inactive; its ${unread} unread message(s) go to the project mailbox ${forward.label}`
      : "generated name, unheld, no unread mail, inactive", true, forward);
  }
  const work = unreadWork(node, state);
  if (work.blocked) return keep(blockedReason(work.blocked));
  move = work.move;
  const task = /(?:^|-)t[0-9]{1,7}(?:-[a-z][a-z0-9]*)?(?:-worker)?$/.test(name);
  const threshold = generated || task ? days : Math.max(days, 14);
  const window = `${threshold} day${threshold === 1 ? "" : "s"}`;
  if (last === null) return move.length ? result("keep", "no own activity date and unread mail", true)
    : result("retire", "no own activity date", true);
  if (last > now - threshold * 86_400_000) {
    if ((generated || task) && !lease && !unread)
      return result("ephemeral", `${generated ? "generated name" : "task mailbox"}, recent and not yet leased`, true);
    return result("keep", `own activity within ${window}`, true);
  }
  return result("retire", `no own activity for ${window}`, true);
}

function scanPrune(node: PruneContext, o: PruneOptions, review: boolean) {
  const rows = node.store.db.prepare(`SELECT name FROM agents WHERE host=?
    UNION SELECT agent FROM deliveries WHERE ${notSlot("agent")}
    UNION SELECT name FROM identity_leases
    ${review ? `UNION SELECT name FROM identities UNION SELECT agent FROM sessions UNION SELECT name FROM identity_projects
      UNION SELECT substr(k,length('identity-conflict:')+1) FROM kv WHERE k GLOB 'identity-conflict:*'
      UNION SELECT slot FROM project_mailboxes WHERE home_host=?` : ""}
    ORDER BY 1`).all(node.host, ...(review ? [node.host] : []));
  const leads = protectedLeadNames(node);
  return rows.map(r => String(r.name)).filter(name => !isRetired(node, name))
    .map(name => assessPrune(node, name, leads.has(name), review, o));
}

/** The original generated-name prune stays opt-in and accepts only in-process candidates. */
export function pruneCandidates(node: PruneContext | string, o: PruneOptions = {}): { retire: PruneRow[]; kept: PruneRow[] } {
  if (typeof node === "string") return readCleanup(node, ctx => pruneCandidates(ctx, o));
  const retire: PruneRow[] = [], kept: PruneRow[] = [];
  for (const { row, plan } of scanPrune(node, o, false)) (plan.decision === "retire" ? retire : kept).push(row);
  return { retire, kept };
}

/** Review all local mailboxes by project without initializing a store. */
export function readPrunePlan(home: string, days: number): Plan {
  return readCleanup(home, node => {
    const groups = new Map<string, Plan["projects"][number]>();
    const moves = new Set<string>();
    for (const { key, label, plan, move } of scanPrune(node, { days }, true)) {
      const id = JSON.stringify([key, label]);
      if (!groups.has(id)) groups.set(id, { key, label, rows: [] });
      let would_move = 0;
      if (plan.decision === "retire" && plan.unread) {
        // A group message can reach the office through another retiring member first.
        for (const msg of move) if (!moves.has(`${key}:${msg}`)) { moves.add(`${key}:${msg}`); would_move++; }
        const there = plan.unread - plan.notices - would_move;
        plan.reason += [would_move && `${would_move} unread go to the project mailbox ${label}`, there && `${there} are there already`,
          plan.notices && `${plan.notices} AgentMBX notices stay with the name`].filter(Boolean).map(s => `, ${s}`).join("");
      }
      groups.get(id)!.rows.push({ ...plan, would_move });
    }
    return { host: node.host, days, projects: [...groups.values()].sort((a, b) => a.label.localeCompare(b.label)) };
  });
}

/**
 * Retire a mailbox: it leaves listings, routing and suggestions, and its stale bindings and name memories go. Its messages
 * and delivery history stay (replay and audit still see them); claiming the name later brings it back.
 */
export function retireMailbox(node: MbxNode, name: string, by: string) {
  const db = node.store.db;
  node.store.tx(() => {
    db.prepare("DELETE FROM agents WHERE name=? AND host=?").run(name, node.host);
    db.prepare("DELETE FROM sessions WHERE agent=?").run(name);
    db.prepare("DELETE FROM identity_projects WHERE name=?").run(name);
    db.prepare("DELETE FROM identity_leases WHERE name=? AND released_at IS NOT NULL").run(name);
    db.prepare("DELETE FROM kv WHERE (k GLOB 'name:*' AND v=?) OR k=?").run(name, activityKey(name));
    node.store.set(retiredKey(name), JSON.stringify({ at: new Date().toISOString(), by }));
    node.store.audit("identity.retired", { name, by });
  });
}

type PruneState = ReturnType<typeof pruneState>;
type UndoRow = Pick<PruneState, "agent" | "bindings" | "deliveries"> & {
  name: string; decision: Decision; slot?: string; at: string; after: string; undone?: boolean;
};
type PruneAction = { name: string; decision: Decision; facts: string; skip?: string };

function runPrune(node: MbxNode, actions: PruneAction[], by: string, review: boolean, run: string = randomUUID()) {
  const { store } = node, prefix = `prune-run:${run}`;
  const result = { run, retired: 0, ephemeral: 0, forwarded: 0, skipped: [] as { name: string; reason: string }[] };
  store.audit("identity.prune", { run, by, count: actions.length });
  try {
    for (const { name, decision, facts, skip } of actions) {
      if (decision === "keep") continue;
      if (skip) { result.skipped.push({ name, reason: skip }); continue; }
      // No process discovery or filesystem work while holding the writer. Recheck the exact snapshot in each transaction.
      store.tx(() => {
        const current = pruneState(node, name, protectedLeadNames(node).has(name));
        if (current.facts !== facts) {
          if (!review) throw new Error(`Mailbox ${name} changed after the prune scan. Rerun agentmbx identity prune to refresh the plan.`);
          result.skipped.push({ name, reason: "mailbox changed after review" });
          return;
        }
        const { agent, bindings, box, deliveries } = current;
        if (decision === "ephemeral" && current.lease) {
          result.skipped.push({ name, reason: "a released lease would trigger immediate retirement" });
          return;
        }
        const at = new Date().toISOString();
        const undo: UndoRow = { name, decision, at, after: "", agent, bindings, deliveries: [] };
        if (decision === "ephemeral") {
          node.setMailboxKind(name, { lifetime: "ephemeral" }, { owner: true }, new Date(at));
          result.ephemeral++;
        } else {
          // The ledger and the office's own copies are outside the snapshot: judge them again here.
          const work = review ? unreadWork(node, current) : undefined;
          if (work?.blocked) { result.skipped.push({ name, reason: blockedReason(work.blocked) }); return; }
          if (box && (work ? work.move.length : deliveries.length)) {
            const moved = moveUnread(node, name, box.slot, { authority: "prune", project: box.key, prune: { at, only: work?.move } });
            const ids = new Set(moved.ids);
            undo.slot = box.slot;
            undo.deliveries = deliveries.filter(d => ids.has(String(d.msg_id)));
            result.forwarded += moved.moved;
          }
          retireMailbox(node, name, `${by} (${run})`);
          result.retired++;
        }
        undo.after = pruneState(node, name, false).facts;
        store.set(`${prefix}:${name}`, JSON.stringify(undo));
        store.audit("identity.prune.applied", { run, name, decision, moved: undo.deliveries.length });
      });
    }
  } catch (e) {
    throw new Error(`Prune run ${run} stopped. Undo committed rows with agentmbx identity prune --undo ${run}. ${String(e)}`, { cause: e });
  }
  return result;
}

/** Apply only the generated names this process scanned. A stale candidate still aborts the legacy operation. */
export function applyPrune(node: MbxNode, rows: PruneRow[], by: string, run = randomUUID()): { retired: number; forwarded: number } {
  const actions = rows.map(row => {
    const facts = pruneChecks.get(row);
    if (!facts) throw new Error(`Mailbox ${row.name} changed or was not scanned in this process`);
    return { name: row.name, decision: "retire" as const, facts };
  });
  const { retired, forwarded } = runPrune(node, actions, by, false, run);
  return { retired, forwarded };
}

/** Validate the entire edited file before writing. Only the decision is input, never a destination or an exemption. */
export function applyPrunePlan(node: MbxNode, file: unknown, run?: string) {
  const plan = planSchema.parse(file);
  if (plan.host !== node.host) throw new Error("prune plan belongs to another host");
  const current = node.store.readTx(() => new Map(scanPrune(node, { days: plan.days }, true).map(r => [r.row.name, r])));
  const actions: PruneAction[] = [], seen = new Set<string>();
  for (const group of plan.projects) for (const row of group.rows) {
    if (seen.has(row.name)) throw new Error(`duplicate mailbox ${row.name} in prune plan`);
    seen.add(row.name);
    const fresh = current.get(row.name);
    const skip = !fresh || fresh.key !== group.key || fresh.label !== group.label || fresh.plan.facts !== row.facts
      || fresh.plan.unread !== row.unread || fresh.plan.last_activity !== row.last_activity ? "mailbox changed after review"
      : !fresh.editable ? fresh.plan.reason
      : row.decision === "ephemeral" && row.unread ? "cannot hide unread mail" : undefined;
    actions.push({ ...row, skip });
  }
  return runPrune(node, actions, "agentmbx identity prune --plan", true, run);
}

/** The recorded runs, newest first: what --undo can bring back. */
export function pruneRuns(node: MbxNode): { run: string; at: string; retired: number; ephemeral: number; undone: number }[] {
  return node.store.db.prepare(`SELECT substr(k,11,36) run, MIN(json_extract(v,'$.at')) at, SUM(json_extract(v,'$.decision')='retire') retired,
    SUM(json_extract(v,'$.decision')='ephemeral') ephemeral, SUM(COALESCE(json_extract(v,'$.undone'),0)) undone
    FROM kv WHERE k GLOB 'prune-run:*' GROUP BY 1 ORDER BY 2 DESC`).all() as ReturnType<typeof pruneRuns>;
}

/** Restore one mailbox or a run. Never overwrite a reclaimed name, new routing or mail already handled at the office. */
export function undoPrune(node: MbxNode, run: string, mailbox?: string) {
  z.string().uuid().parse(run);
  if (mailbox !== undefined) z.string().regex(NAME_RE).parse(mailbox);
  const { store } = node, { db } = store;
  const keys = db.prepare("SELECT k FROM kv WHERE k GLOB ? ORDER BY k").all(`prune-run:${run}:${mailbox ?? "*"}`);
  if (!keys.length && (mailbox || !db.prepare("SELECT 1 FROM audit WHERE event='identity.prune' AND json_extract(detail,'$.run')=?").get(run)))
    throw new Error("no matching prune run or mailbox");
  const open = "('queued','delivered','notified')";
  // Take back an unhandled office copy that a now undone row brought there, once no retired name with the same message relies on it.
  const takeBack = (name: string) => {
    for (const { msg_id, slot } of db.prepare(`SELECT o.msg_id,o.agent slot FROM deliveries o JOIN deliveries d USING(msg_id) JOIN delivery_sources s ON s.msg_id=o.msg_id AND s.agent=o.agent
      WHERE d.agent=? AND d.state IN ${open} AND o.state IN ${open} AND s.source='forwarded'
        AND NOT EXISTS (SELECT 1 FROM delivery_archive a WHERE a.msg_id=o.msg_id AND a.agent=o.agent)
        AND EXISTS (SELECT 1 FROM kv, json_each(kv.v,'$.deliveries') m WHERE kv.k GLOB 'prune-run:*' AND json_extract(kv.v,'$.undone')=1
          AND json_extract(kv.v,'$.at')=s.at AND json_extract(kv.v,'$.slot')=o.agent AND json_extract(m.value,'$.msg_id')=o.msg_id)`).all(name) as { msg_id: string; slot: string }[]) {
      const holders = db.prepare(`SELECT agent FROM deliveries WHERE msg_id=? AND state IN ${open}`).all(msg_id) as { agent: string }[];
      if (holders.some(h => isRetired(node, h.agent))) continue;
      db.prepare("DELETE FROM deliveries WHERE msg_id=? AND agent=?").run(msg_id, slot);
      db.prepare("DELETE FROM delivery_sources WHERE msg_id=? AND agent=?").run(msg_id, slot);
    }
  };
  const restored: string[] = [], skipped: string[] = [], left: { name: string; id: string; reason: string }[] = [];
  let returned = 0;
  for (const { k } of keys) store.tx(() => {
    const undo = JSON.parse(store.get(String(k))!) as UndoRow;
    const { name, agent, bindings, slot, decision } = undo;
    if (undo.undone) return;
    if (pruneState(node, name, protectedLeadNames(node).has(name)).facts !== undo.after) { skipped.push(name); return; }
    if (decision === "ephemeral") db.prepare("DELETE FROM kv WHERE k=?").run(mailboxKindKey(name));
    else {
      reviveMailbox(node, name);
      if (agent) db.prepare(`INSERT INTO agents (name,host,role,cli,description,last_seen,state,harness,project_keys)
        VALUES (?,?,?,?,?,?,?,?,?)`).run(name, node.host, agent.role, agent.cli, agent.description, agent.last_seen, agent.state, agent.harness, agent.project_keys);
      for (const b of bindings) db.prepare("INSERT INTO identity_projects (name,project,project_key,first_seen,last_seen) VALUES (?,?,?,?,?)")
        .run(name, b.project, b.project_key, b.first_seen, b.last_seen);
      if (slot) db.prepare("DELETE FROM kv WHERE k=? AND v=?").run(`alias:${name}`, slot);
      if (slot) for (const d of undo.deliveries) {
        const id = String(d.msg_id);
        const copy = db.prepare(`SELECT d.state,d.updated_at,d.note,s.source,s.at,a.batch FROM deliveries d
          LEFT JOIN delivery_sources s USING(msg_id,agent) LEFT JOIN delivery_archive a USING(msg_id,agent)
          WHERE d.msg_id=? AND d.agent=?`).get(id, slot);
        if (!copy || copy.source !== "forwarded" || copy.at !== undo.at || copy.batch || !["queued", "delivered", "notified"].includes(String(copy.state))) {
          left.push({ name, id, reason: !copy || copy.source !== "forwarded" || copy.at !== undo.at ? "moved or replaced"
            : copy.batch ? "archived" : String(copy.state) });
          continue;
        }
        db.prepare("INSERT INTO deliveries (msg_id,agent,state,updated_at,note) VALUES (?,?,?,?,?)").run(id, name, copy.state, copy.updated_at, copy.note);
        if (d.source) db.prepare("INSERT INTO delivery_sources (msg_id,agent,source,origin,at) VALUES (?,?,?,?,?)").run(id, name, d.source, d.origin, d.at);
        if (d.batch) db.prepare("INSERT INTO delivery_archive (msg_id,agent,batch,at) VALUES (?,?,?,?)").run(id, name, d.batch, d.archived);
        returned++;
      }
    }
    store.set(String(k), JSON.stringify({ ...undo, undone: true }));
    takeBack(name);
    store.audit("identity.prune.undone", { run, name, decision });
    restored.push(name);
  });
  return { run, restored, returned, skipped, left };
}

/** Un-retire a name that a session explicitly claims or registers again. */
export function reviveMailbox(node: MbxNode, name: string) {
  if (isRetired(node, name)) node.store.db.prepare("DELETE FROM kv WHERE k=?").run(retiredKey(name));
}

// ---- owner-signed forward --------------------------------------------------------------------------------------------
const forwardSchema = z.object({ v: z.literal(1), type: z.literal("identity-forward"), id: z.string().uuid(), owner_fp: z.string(), host: z.string(),
  host_fp: z.string(), from: z.string().regex(NAME_RE), to: z.string().regex(NAME_RE), unread: z.number().int().nonnegative(),
  issued_at: z.number().int(), expires_at: z.number().int() }).strict();
export type ForwardPayload = z.infer<typeof forwardSchema>;

/** Why a live session holds `name` (so its mail is not ours to move), or null when it is free to forward from. */
function heldReason(node: CleanupReadContext, name: string, now = Date.now()): string | null {
  const lease = node.store.db.prepare("SELECT * FROM identity_leases WHERE name=?").get(name) as unknown as IdentityLease | undefined;
  if (!lease || lease.released_at !== null) return null;
  const codexStore = { get: (k: string) => node.store.db.prepare("SELECT v FROM kv WHERE k=?").get(k)?.v as string | undefined };
  const a = identityAvailability({ lease, evidence: inspectLeaseProcess(lease.holder_pid), activity: null, now, homes: { codexStore } });
  return a.claimable ? null : a.reason;
}

/** What the owner signs to move `from`'s unread mail to `to` (and route `from` to `to` from then on). */
export function buildForward(node: MbxNode, from: string, to: string, now = Date.now()): ForwardPayload {
  const owner = node.ownerPub;
  if (!owner) throw new Error("identity forward requires a local owner key (agentmbx owner init)");
  if (from === to) throw new Error("forward needs two different mailboxes");
  if (isSlotName(from) || isSlotName(to)) throw new Error("a project mailbox cannot be a forward source or target here: project mail is handled by the project lead (T495)");
  const heldBy = heldReason(node, from, now);
  if (heldBy) throw new Error(`${from} is ${heldBy}: its session should rename itself (mbx_whoami) instead`);
  if (!node.knownLocalName(to)) throw new Error(`${to} is not a mailbox on ${node.host}`);
  const unread = Number((node.store.db.prepare("SELECT COUNT(*) n FROM deliveries WHERE agent=? AND state<>'acked'").get(from) as { n: number }).n);
  return forwardSchema.parse({ v: 1, type: "identity-forward", id: randomUUID(), owner_fp: fingerprint(owner), host: node.host, host_fp: fingerprint(node.key.publicKey),
    from, to, unread, issued_at: now, expires_at: now + 5 * 60_000 });
}

/** Who allowed an unread-mail move (T495). The audit row names it, so every path is attributable. */
export type ForwardAuthority = "owner" | "lead" | "prune" | "mode";
export interface MoveOptions {
  authority: ForwardAuthority;
  /** The project key a lead or prune move is scoped to. */
  project?: string;
  /** The lead record that authorised a lead move. */
  lead?: { agent: string; record: string };
  /** Audit fields that belong to one path only (the owner's signature). */
  extra?: Record<string, unknown>;
  /** T494 preserves read and acknowledged copies and records every migrated copy. */
  basenameMigration?: boolean;
  /** Keep pre-existing target copies separate and mark new ones for exact undo. */
  prune?: { at: string; only?: string[] };
  /** T595: false leaves `from`'s routing alone (a transfer moves the mail, not the name). */
  route?: boolean;
}

/**
 * Move `from`'s unread deliveries to `to` (acked history stays, the SAME message ids are re-delivered, nothing is re-signed) and
 * route `from` to `to` from then on. A project mailbox is never aliased to a persona: later project mail must keep going to the
 * project mailbox. The one place that moves unread mail, whoever authorised it; the caller proves the authority and runs this inside
 * its own transaction. Returns the moved ids so the caller can say what moved.
 *
 * T913: every moved copy is recorded as imported backlog (`owner-transferred` under the owner's authority, else `forwarded`) with
 * the mailbox it originally came from, so it never wakes the target or counts as new work, and stays listed, searchable and
 * readable in its own state. A pre-existing target copy keeps its state and source. Reversible pruning leaves both copies in place.
 * Nothing is acked and no state is reset. The audit row counts and hashes every id, so a backlog of any size is attributable.
 */
export function moveUnread(node: MbxNode, from: string, to: string, o: MoveOptions): { moved: number; ids: string[]; deduplicated: number } {
  const pending = node.store.db.prepare("SELECT msg_id,state,updated_at,note FROM deliveries WHERE agent=? AND "
    + (o.basenameMigration || o.prune?.only ? "state IN ('queued','delivered','notified') ORDER BY msg_id" : "state<>'acked' ORDER BY msg_id")).all(from) as { msg_id: string; state: string; updated_at: string; note: string | null }[];
  const source = o.authority === "owner" ? "owner-transferred" : "forwarded", at = o.prune?.at ?? new Date().toISOString();
  const ids: string[] = [];
  let deduplicated = 0;
  for (const row of pending) {
    if (o.prune?.only && !o.prune.only.includes(row.msg_id)) continue;
    const existing = node.store.db.prepare("SELECT state FROM deliveries WHERE msg_id=? AND agent=?").get(row.msg_id, to) as { state: string } | undefined;
    if (existing && o.prune) continue; // this run owns neither copy
    ids.push(row.msg_id);
    if (existing) deduplicated += 1;
    else {
      // A copy already imported into `from` keeps the mailbox it first came from.
      const prior = node.store.deliverySource(row.msg_id, from);
      node.store.db.prepare("INSERT INTO deliveries (msg_id,agent,state,updated_at,note) VALUES (?,?,?,?,?)").run(row.msg_id, to, row.state, row.updated_at, row.note);
      node.store.setDeliverySource(row.msg_id, to, source, prior && isImportedSource(prior.source) && prior.origin ? prior.origin : from, at);
    }
    node.store.db.prepare("DELETE FROM deliveries WHERE msg_id=? AND agent=?").run(row.msg_id, from);
    node.store.db.prepare("DELETE FROM delivery_sources WHERE msg_id=? AND agent=?").run(row.msg_id, from);
    node.store.db.prepare("DELETE FROM delivery_archive WHERE msg_id=? AND agent=?").run(row.msg_id, from); // T927: the moved copy is live work for `to`
    if (o.basenameMigration) node.store.audit("identity.basename_migrated", { msg: row.msg_id, from, to, project: o.project,
      authority: o.authority, lead_record: o.lead?.record, by: o.lead?.agent,
      outcome: existing ? "deduplicated" : "moved", source_state: row.state, target_state: existing?.state ?? row.state });
  }
  if (!isSlotName(from) && o.route !== false) node.store.set(`alias:${from}`, to);
  node.store.audit("identity.forward", { from, to, moved: ids.length, deduplicated, source, authority: o.authority, ...(o.project ? { project: o.project } : {}),
    ...(o.lead ? { lead: `${o.lead.agent}@${node.host}`, lead_record: o.lead.record } : {}), ...o.extra,
    ids: ids.slice(0, 50), ids_count: ids.length, ids_sha256: createHash("sha256").update(ids.join("\n")).digest("hex") });
  return { moved: ids.length, ids, deduplicated };
}

/** Apply an owner-signed forward: unread mail moves (acked history stays), and `from` routes to `to` from now on. */
export function applyForward(node: MbxNode, approval: { payload: ForwardPayload; sig: string }, now = Date.now()): { moved: number } {
  const payload = forwardSchema.parse(approval.payload), owner = node.ownerPub;
  if (isSlotName(payload.from) || isSlotName(payload.to)) throw new Error("a project mailbox cannot be a forward source or target here: project mail is handled by the project lead (T495)");
  if (!owner || fingerprint(owner) !== payload.owner_fp || !verifyData(owner, canonical(payload), approval.sig)) throw new Error("invalid owner forward signature");
  if (payload.host !== node.host || payload.host_fp !== fingerprint(node.key.publicKey)) throw new Error("owner forward approval names another host");
  if (payload.issued_at > now || payload.expires_at <= now) throw new Error("owner forward approval expired");
  const result = node.store.tx(() => {
    if (node.store.get(`forward-used:${payload.id}`)) throw new Error("owner forward approval was already used");
    node.store.set(`forward-used:${payload.id}`, String(now));
    const { moved } = moveUnread(node, payload.from, payload.to, { authority: "owner", extra: { owner_fp: payload.owner_fp, approval: payload.id } });
    return { moved };
  });
  // T342: unread mail moved to payload.to; its claude sessions' hooks must notice (review medium 2).
  bumpPostToolMarkersForAgent(node.store.db, node.home, payload.to);
  return result;
}

// ---- the project lead's forward (T495) -----------------------------------------------------------------------------------
export type LeadForwardAuth = { ok: true; project: string; label: string; record: string } | { ok: false; reason: string };

/**
 * May `caller` move `from`'s unread mail to `to` WITHOUT the owner's signature? Only when every one of these holds, and a failure
 * means the owner-signed path, never a quieter allowance:
 *  1. the call runs inside `caller`'s own held WRITE lease (a name typed at a shell proves nothing);
 *  2. `caller` is the CURRENT lead of a project on THIS host: the owner-signed, unrevoked, unexpired lead record, through the same
 *     lookup that decides who may read and who is woken (leadingReaders). A role label, a folder or a cwd is never consulted;
 *  3. BOTH mailboxes belong to that one project's key: its project mailbox, or a persona whose project bindings are non-empty and
 *     ALL map to that key (a persona that also works elsewhere stays owner-only);
 *  4. the two differ, are not both project mailboxes, the target is a mailbox on this host, and no live session holds the source.
 * It is a pure read; the move itself is `leadForward`, which runs this again inside the same transaction.
 */
export function authorizeLeadForward(node: MbxNode, caller: string, from: string, to: string, now = new Date()): LeadForwardAuth {
  const no = (reason: string): LeadForwardAuth => ({ ok: false, reason });
  if (!hasHeldIdentity(node.store, caller)) return no("this is not running inside the caller's own session lease");
  if (from === to) return no("forward needs two different mailboxes");
  if (isSlotName(from) && isSlotName(to)) return no("a project mailbox cannot be forwarded to another project mailbox");
  const led = leadingReaders(node, caller, now);
  if (!led.length) return no(`${caller} is not the current lead of any project on ${node.host}`);
  const inProject = (name: string, key: string) => { const keys = projectKeysOf(node.store, name); return keys.length === 1 && keys[0] === key; };
  const project = led.find((r) => inProject(from, r.mailbox.key) && inProject(to, r.mailbox.key));
  if (!project) return no(`${from} and ${to} are not both mailboxes of one project that ${caller} leads`);
  if (!isSlotName(to) && !node.knownLocalName(to)) return no(`${to} is not a mailbox on ${node.host}`);
  const heldBy = heldReason(node, from, now.getTime());
  if (heldBy) return no(`${from} is ${heldBy}`);
  return { ok: true, project: project.mailbox.key, label: projectLabel(project.mailbox), record: project.lead.id };
}

export type LeadForward = { ok: true; moved: number; ids: string[]; project: string; label: string } | { ok: false; reason: string };

/**
 * The project lead moves unread mail between mailboxes of its own project. The authority is re-checked inside the transaction that
 * moves the mail, so a lead replaced, revoked or expired between the check and the move moves nothing. A refusal is audited
 * (`identity.forward_refused`) and returned, never thrown: the caller then asks for the owner's signature instead.
 */
export function leadForward(node: MbxNode, caller: string, from: string, to: string, now = new Date()): LeadForward {
  const result = node.store.tx((): LeadForward => {
    const auth = authorizeLeadForward(node, caller, from, to, now);
    if (!auth.ok) return auth;
    const moved = moveUnread(node, from, to, { authority: "lead", project: auth.project, lead: { agent: caller, record: auth.record } });
    return { ok: true, ...moved, project: auth.project, label: auth.label };
  });
  if (!result.ok) node.store.audit("identity.forward_refused", { by: caller, from, to, reason: result.reason });
  else bumpPostToolMarkersForAgent(node.store.db, node.home, to);
  return result;
}
