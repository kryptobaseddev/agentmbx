// T595 (T588 S5): mode-gated inbox dispositions and project membership, run as a journaled local cutover.
// A mailbox brought under (or leaving) the project office gets one explicit disposition:
//   keep            nothing moves; the persona keeps its lease and inbox (the default when the facade promotes a running persona)
//   transfer        its unread mail moves to a named successor (same message ids); the mailbox, its routing and its history stay
//   forward-retire  its unread mail moves, its name routes to the destination from then on, and the mailbox is retired
//   close           new mail to it is refused with a visible reason; accepted mail and history stay (reopen undoes it)
// and membership changes (member-add, member-remove) take the same path. Every operation is previewed first (source, destination,
// memberships, counts, collisions, the authority it needs), authorized by the effective mode (T592 modeDecision: strict needs an
// owner signature over the exact plan, balanced/yolo let the project's current lead act and digest/audit it), and recorded.
//
// Boundaries that hold in every mode: a live or unknown-held source never moves (T593 liveness: only lease-lost or released),
// lease tokens and keys are never read into a plan or journal (generations only), no policy grant is touched, nothing crosses
// projects (single-project sources and destinations, ledger-only mail), no message or settled delivery is deleted, and moved mail
// keeps its original envelope (sender, project stamp, provenance) because only the delivery row changes mailbox.
//
// The journal (kv cutover:<id>) has three steps, each one transaction with the work it records:
//   prepared   plan + authority + guards (head epoch and id, mode generation, source lease generation) checked and written
//   committed  guards and boundaries re-checked inside the transaction that moves mail / flips routing / changes membership
//   finalized  retirement and the outcome audit
// A crash between steps leaves a consistent journal: resume re-runs the next step (prepared re-checks every guard and aborts
// cleanly when one moved; committed only finalizes). Re-applying a finished plan returns its recorded outcome, never a second move.
import { canonical, ulid, verifyData } from "./crypto.ts";
import { identityGeneration } from "./identity-control.ts";
import { hasHeldIdentity } from "./identity-leases.ts";
import { isRetired, moveUnread, retireMailbox } from "./identity-cleanup.ts";
import { trustedOwners } from "./lead-record.ts";
import { effectiveMode, leadLiveness, leadState, modeDecision, type LivenessProbe, type ModeDecision } from "./lead-seat.ts";
import type { MbxNode } from "./node.ts";
import { bumpPostToolMarkersForAgent } from "./posttool.ts";
import { inLedger } from "./project-ledger.ts";
import { leadingReaders, projectKeysOf, projectMailboxByAlias, projectMailboxByKey, type ProjectMailbox } from "./project-mailbox.ts";
import { resolveProject } from "./project-key.ts";
import { isSlotName } from "./project-slot.ts";
import { noteProject } from "./registry.ts";

const fail = (code: string, message: string): never => { throw Object.assign(new Error(message), { code }); };

export const DISPOSITIONS = ["keep", "transfer", "forward-retire", "close", "reopen"] as const;
export const MEMBERSHIP_OPS = ["member-add", "member-remove"] as const;
export type CutoverOp = (typeof DISPOSITIONS)[number] | (typeof MEMBERSHIP_OPS)[number];
const MOVES: readonly CutoverOp[] = ["transfer", "forward-retire"];
/** How long an owner signature over a plan stays usable. */
export const CUTOVER_APPROVAL_MS = 5 * 60_000;

/** The kv marker that makes route() refuse new mail to a closed mailbox. */
export const closedKey = (name: string) => `inbox-closed:${name}`;
const journalKey = (id: string) => `cutover:${id}`;

export interface CutoverGuards {
  /** The lead seat epoch and head record id the plan was made against (suffixed :revoked or :expired for a terminal head). */
  epoch: number; head: string | null;
  /** The effective mode record and its generation. */
  mode_id: string | null; mode_gen: number;
  /** sha256 of the source's lease token (never the token), null when no lease row exists. */
  source_lease: string | null;
}
export interface CutoverPreview {
  source_projects: string[]; dest_projects: string[] | null; members: string[];
  pending: number; settled: number; outside_ledger: number;
  liveness: string; liveness_reason: string;
  /** Why the operation cannot run as planned; empty when it can. */
  blocked: string[];
}
/** The plan: what an owner signs under strict, and what the journal binds every step to. */
export interface CutoverPlan {
  v: 1; type: "project-cutover"; id: string; project: string; key: string; op: CutoverOp; source: string; dest: string | null;
  control: "inbox.disposition" | "project.membership"; guards: CutoverGuards; preview: CutoverPreview;
  iat: string; exp: string;
}
/** mode: the project's current lead acts under the signed mode. owner: an owner signature over the exact plan. home: the home
 *  host's own escalation pass (T596 reassign rung) acts under the signed mode, like T594 succession; no persona, no owner key. */
export type CutoverAuth = { kind: "mode"; caller: string } | { kind: "owner"; sig: string } | { kind: "home" };
export type CutoverStep = "prepared" | "committed" | "finalized" | "aborted";
export interface CutoverJournal {
  plan: CutoverPlan; step: CutoverStep;
  authority: { kind: "mode" | "owner"; caller: string | null; caller_lease: string | null; notify: ModeDecision["notify"] };
  moved: string[]; outcome: string | null; updated_at: string;
}
export interface CutoverResult { id: string; op: CutoverOp; step: CutoverStep; outcome: string; moved: string[]; notify: ModeDecision["notify"] | null }

const leaseGen = (node: MbxNode, name: string): string | null =>
  identityGeneration((node.store.db.prepare("SELECT token FROM identity_leases WHERE name=?").get(name) as { token: string } | undefined)?.token);
/** The explicit members of project `key` (identity_projects bindings). */
export const membersOf = (node: MbxNode, key: string): string[] =>
  (node.store.db.prepare("SELECT DISTINCT name FROM identity_projects WHERE COALESCE(project_key, project)=? ORDER BY name").all(key) as { name: string }[]).map((r) => r.name);

/** The office this host may manage for `project`: its project mailbox, homed here (one home writer, never a remote move). */
export function officeOf(node: MbxNode, project: string): { key: string; box: ProjectMailbox } {
  const key = resolveProject(project).key;
  const box = projectMailboxByKey(node.store, key);
  if (!box) fail("PROJECT_NO_OFFICE", `project ${project} has no project mailbox yet (agentmbx lead set)`);
  if (box!.home_host !== node.host) fail("PROJECT_NOT_HOME", `project ${project} is homed on ${box!.home_host}; only its home manages its inboxes`);
  return { key, box: box! };
}

/** The current guards of `key`: seat epoch and head, mode generation, the source's lease generation. */
export function guardsNow(node: MbxNode, project: string, key: string, source: string, now: Date, probe: LivenessProbe): CutoverGuards {
  const s = leadState(node, project, now, probe), m = effectiveMode(node, key);
  // A revoked or expired head keeps its epoch and id: its terminal state is part of the guard, so a revocation mid-cutover is a change.
  return { epoch: s.epoch, head: s.head ? `${s.head.id}${s.state === "revoked" || s.state === "expired" ? `:${s.state}` : ""}` : null, mode_id: m.id, mode_gen: m.gen, source_lease: leaseGen(node, source) };
}

/** A destination name as the plan will use it: this project's bare alias means its office slot. */
export function destOf(node: MbxNode, box: ProjectMailbox, dest: string): string { return dest === box.alias && !node.knownLocalName(dest) ? box.slot : dest; }

/** Everything that blocks `op` right now. Read-only; run at preview and again inside the commit transaction. */
function boundaries(node: MbxNode, o: { project: string; key: string; box: ProjectMailbox; op: CutoverOp; source: string; dest: string | null; now: Date; probe: LivenessProbe }): CutoverPreview {
  const { key, box, op, source, dest } = o;
  const db = node.store.db, blocked: string[] = [];
  const srcKeys = projectKeysOf(node.store, source);
  const pendingIds = (db.prepare("SELECT msg_id FROM deliveries WHERE agent=? AND state<>'acked'").all(source) as { msg_id: string }[]).map((r) => r.msg_id);
  const settled = (db.prepare("SELECT COUNT(*) n FROM deliveries WHERE agent=? AND state='acked'").get(source) as { n: number }).n;
  const folder = box.folder ?? key;
  let outside = 0;
  const live = leadLiveness(node, { agent: source, host: node.host, key, now: o.now.getTime(), ...o.probe });
  // T593: only positive evidence the holder is gone lets a mailbox move or close. Live, idle and unknown stay with their holder.
  const gone = live.state === "stale" || live.state === "dead" || live.state === "pid-reused" || (live.state === "released" && !live.session_running);
  if (source === "owner" || isSlotName(source)) blocked.push(`${source} is ${source === "owner" ? "the owner" : "a project mailbox"}, not a member inbox`);
  else if (!node.knownLocalName(source) && op !== "member-remove") blocked.push(`${source} is not a mailbox on ${node.host}`);
  if (op === "member-add") {
    if (srcKeys.includes(key)) blocked.push(`${source} is already a member of this project`);
    if (srcKeys.some((k) => k !== key)) blocked.push(`${source} belongs to another project; membership never crosses projects (the owner decides that)`);
    // Membership widens the ledger the lead reads: refuse a member whose existing mail is not already this project's mail.
    const ids = (db.prepare("SELECT msg_id id FROM deliveries WHERE agent=? UNION SELECT id FROM messages WHERE from_addr=?").all(source, `${source}@${node.host}`) as { id: string }[]).map((r) => r.id);
    outside = ids.filter((id) => !inLedger(node, folder, id)).length;
    if (outside) blocked.push(`${outside} existing message(s) of ${source} are not this project's mail; adding it would bring them into the project ledger`);
  } else {
    if (!srcKeys.includes(key)) blocked.push(`${source} is not a member of this project`);
    else if (srcKeys.length > 1 && op !== "member-remove") blocked.push(`${source} is a member of ${srcKeys.length} projects; mixed-project inboxes stay with the owner`);
  }
  if (op === "member-remove" || op === "close") { // T841: closing the current lead's inbox would refuse its own mail
    if (leadState(node, o.project, o.now, o.probe).head?.agent === source) blocked.push(`${source} is the project's lead; replace the lead before ${op === "close" ? "closing" : "removing"} it`);
  }
  if (MOVES.includes(op) || op === "close") {
    if (!gone) blocked.push(`${source} is ${live.state}: ${live.reason}; a live or unknown-held inbox never moves or closes`);
    if (node.store.get(closedKey(source)) !== undefined && op === "close") blocked.push(`${source} is already closed`);
  }
  if (op === "reopen" && node.store.get(closedKey(source)) === undefined) blocked.push(`${source} is not closed`);
  let destKeys: string[] | null = null;
  if (MOVES.includes(op)) {
    outside = pendingIds.filter((id) => !inLedger(node, folder, id)).length;
    if (outside) blocked.push(`${outside} of ${pendingIds.length} unread message(s) are outside the project's ledger; mixed or private mail needs the owner (identity forward)`);
    if (!dest) blocked.push(`${op} needs a destination (--to)`);
    else {
      destKeys = projectKeysOf(node.store, dest);
      const foreignOffice = projectMailboxByAlias(node.store, dest);
      if (dest === source) blocked.push("source and destination are the same mailbox");
      else if (isSlotName(dest) ? dest !== box.slot : !(destKeys.length === 1 && destKeys[0] === key))
        blocked.push(`${dest} is not ${isSlotName(dest) ? "this project's mailbox" : "a member of this project only"}; mail never crosses projects`);
      if (foreignOffice && foreignOffice.key !== key) blocked.push(`${dest} names the ${foreignOffice.alias} project office as well as a mailbox; address the exact mailbox`);
      if (foreignOffice && foreignOffice.key === key && node.knownLocalName(dest)) blocked.push(`${dest} is both this project's name and a persona; name ${box.slot} or the persona's exact mailbox`);
      if (!isSlotName(dest) && !node.knownLocalName(dest)) blocked.push(`${dest} is not a mailbox on ${node.host}`);
      if (isRetired(node, dest)) blocked.push(`${dest} is retired`);
      if (node.store.get(closedKey(dest)) !== undefined) blocked.push(`${dest} is closed to new mail`);
      // A route that leads back to the source would loop mail between the two.
      let n = dest;
      for (let i = 0; i < 8; i++) {
        const next = node.store.get(`alias:${n}`);
        if (!next) break;
        if (next === source) { blocked.push(`${dest} routes back to ${source}: forwarding would loop`); break; }
        n = next;
      }
    }
  }
  return { source_projects: srcKeys, dest_projects: destKeys, members: membersOf(node, key), pending: pendingIds.length, settled, outside_ledger: outside,
    liveness: live.state, liveness_reason: live.reason, blocked: [...new Set(blocked)] };
}

/**
 * Preview one operation: the plan an owner would sign (strict) or the current lead would apply (balanced/yolo), with the mode
 * decision. Read-only. `preview.blocked` lists every boundary that refuses it as planned.
 */
export function planCutover(node: MbxNode, o: { project: string; op: CutoverOp; source: string; dest?: string; now?: Date } & LivenessProbe): { plan: CutoverPlan; decision: ModeDecision } {
  if (![...DISPOSITIONS, ...MEMBERSHIP_OPS].includes(o.op)) fail("CUTOVER_OP", `unknown operation ${o.op}`);
  const now = o.now ?? new Date(), probe = { inspect: o.inspect };
  const { key, box } = officeOf(node, o.project);
  const dest = MOVES.includes(o.op) && o.dest ? destOf(node, box, o.dest) : null;
  const control = MEMBERSHIP_OPS.includes(o.op as (typeof MEMBERSHIP_OPS)[number]) ? "project.membership" as const : "inbox.disposition" as const;
  const preview = boundaries(node, { project: o.project, key, box, op: o.op, source: o.source, dest, now, probe });
  const plan: CutoverPlan = { v: 1, type: "project-cutover", id: ulid(now.getTime()), project: o.project, key, op: o.op, source: o.source, dest, control,
    guards: guardsNow(node, o.project, key, o.source, now, probe), preview, iat: now.toISOString(), exp: new Date(now.getTime() + CUTOVER_APPROVAL_MS).toISOString() };
  return { plan, decision: modeDecision(effectiveMode(node, key), control) };
}

/** One line a person can approve: what moves, from where, to where, under which head and mode. */
export function cutoverSummary(p: CutoverPlan): string {
  const what = p.op === "keep" ? `keep ${p.source}'s inbox with ${p.source} (nothing moves)`
    : p.op === "transfer" ? `move ${p.preview.pending} unread message(s) of ${p.source} to ${p.dest}; ${p.source} stays a mailbox`
      : p.op === "forward-retire" ? `move ${p.preview.pending} unread message(s) of ${p.source} to ${p.dest}, route ${p.source} to ${p.dest} and retire ${p.source}`
        : p.op === "close" ? `close ${p.source} to new mail (its ${p.preview.pending + p.preview.settled} accepted message(s) stay)`
          : p.op === "reopen" ? `reopen ${p.source} to new mail` : p.op === "member-add" ? `add ${p.source} as a member` : `remove ${p.source} from the members`;
  return `Project ${p.project}: ${what}. Lead seat epoch ${p.guards.epoch}, mode generation ${p.guards.mode_gen}. Plan ${p.id}, expires ${p.exp}.`;
}

export const readCutover = (node: MbxNode, id: string): CutoverJournal | null => {
  const raw = node.store.get(journalKey(id));
  return raw ? JSON.parse(raw) as CutoverJournal : null;
};
/** The journal of one project (newest first), or of every project. */
export function cutoverJournal(node: MbxNode, key?: string): CutoverJournal[] {
  return (node.store.db.prepare("SELECT v FROM kv WHERE k GLOB 'cutover:*' ORDER BY k DESC").all() as { v: string }[])
    .map((r) => JSON.parse(r.v) as CutoverJournal).filter((j) => !key || j.plan.key === key);
}
const writeJournal = (node: MbxNode, j: CutoverJournal, now: Date) => { j.updated_at = now.toISOString(); node.store.set(journalKey(j.plan.id), JSON.stringify(j)); };

/** The fields every mode-gated lead plan carries (T595 cutovers, T597 lead controls): what an owner signs and the mode gates. */
export interface GatedPlan { id: string; project: string; key: string; control: string; iat: string; exp: string }

/** Who may run `plan` now. Throws CUTOVER_AUTH / CUTOVER_MODE_DENIED; returns the authority to journal. */
export function authorize(node: MbxNode, plan: GatedPlan, auth: CutoverAuth, now: Date): CutoverJournal["authority"] {
  const decision = modeDecision(effectiveMode(node, plan.key), plan.control);
  if (auth.kind === "owner") {
    if (!trustedOwners(node).some((k) => verifyData(k, canonical(plan), auth.sig))) fail("CUTOVER_AUTH", "the plan is not signed by an owner key this host trusts");
    if (Date.parse(plan.exp) <= now.getTime() || Date.parse(plan.iat) > now.getTime() + 60_000) fail("CUTOVER_AUTH", `the owner approval of plan ${plan.id} expired ${plan.exp}; preview again`);
    return { kind: "owner", caller: null, caller_lease: null, notify: "audit" };
  }
  if (auth.kind === "home") {
    if (decision.approval !== "mode") fail("CUTOVER_MODE_DENIED", `${plan.control} needs the owner's approval: ${decision.reason}`);
    return { kind: "mode", caller: null, caller_lease: null, notify: decision.notify };
  }
  if (!hasHeldIdentity(node.store, auth.caller)) fail("CUTOVER_AUTH", "this is not running inside the caller's own session lease");
  if (!leadingReaders(node, auth.caller, now).some((r) => r.mailbox.key === plan.key)) fail("CUTOVER_AUTH", `${auth.caller} is not the current lead of ${plan.project} on ${node.host}`);
  if (decision.approval !== "mode") fail("CUTOVER_MODE_DENIED", `${plan.control} needs the owner's approval: ${decision.reason}`);
  return { kind: "mode", caller: auth.caller, caller_lease: leaseGen(node, auth.caller), notify: decision.notify };
}

/** The guards and boundaries again, now: anything that moved since the plan refuses the step. */
function recheck(node: MbxNode, j: CutoverJournal, now: Date, probe: LivenessProbe): string | null {
  const p = j.plan, g = guardsNow(node, p.project, p.key, p.source, now, probe);
  if (g.epoch !== p.guards.epoch || g.head !== p.guards.head) return `the lead seat moved (epoch ${p.guards.epoch} -> ${g.epoch}); preview again`;
  if (g.mode_gen !== p.guards.mode_gen || g.mode_id !== p.guards.mode_id) return `the lead mode changed (generation ${p.guards.mode_gen} -> ${g.mode_gen}); preview again`;
  if (g.source_lease !== p.guards.source_lease) return `${p.source}'s lease changed since the preview (a session claimed or renewed it); preview again`;
  if (j.authority.kind === "mode" && j.authority.caller && leaseGen(node, j.authority.caller) !== j.authority.caller_lease) return `${j.authority.caller} no longer holds the lease it authorized this with`;
  const { box } = officeOf(node, p.project);
  const b = boundaries(node, { project: p.project, key: p.key, box, op: p.op, source: p.source, dest: p.dest, now, probe });
  return b.blocked.length ? b.blocked.join("; ") : null;
}

/** Test seam: stop after a step's transaction committed, as a crash would. */
export type CrashPoint = "prepared" | "committed";

/**
 * Apply (or continue) a plan. Prepare checks authority, guards and boundaries and writes the journal; commit re-checks all of it
 * inside the transaction that does the work; finalize retires and audits. Idempotent per plan id: a finished plan returns its
 * recorded outcome, an unfinished one continues from its journal step. A refusal at prepare or commit aborts with nothing moved.
 */
export function applyCutover(node: MbxNode, plan: CutoverPlan, auth: CutoverAuth, o: { now?: Date; crashAfter?: CrashPoint } & LivenessProbe = {}): CutoverResult {
  const now = o.now ?? new Date(), probe = { inspect: o.inspect };
  const prior = readCutover(node, plan.id);
  if (prior && canonical(prior.plan) !== canonical(plan)) fail("CUTOVER_CONFLICT", `plan ${plan.id} is journaled with different content`);
  const result = (j: CutoverJournal): CutoverResult => ({ id: j.plan.id, op: j.plan.op, step: j.step, outcome: j.outcome ?? j.step, moved: j.moved, notify: j.authority.notify });
  if (prior?.step === "finalized" || prior?.step === "aborted") return result(prior);
  let j: CutoverJournal;
  if (!prior) {
    // ---- prepare
    j = node.store.tx(() => {
      if (readCutover(node, plan.id)) fail("CUTOVER_CONFLICT", `plan ${plan.id} was applied concurrently; resume it instead`);
      const authority = authorize(node, plan, auth, now);
      const why = recheck(node, { plan, step: "prepared", authority, moved: [], outcome: null, updated_at: "" }, now, probe);
      if (why) fail("CUTOVER_REFUSED", why);
      const fresh: CutoverJournal = { plan, step: "prepared", authority, moved: [], outcome: null, updated_at: "" };
      writeJournal(node, fresh, now);
      node.store.audit("project.cutover", { id: plan.id, step: "prepared", op: plan.op, key: plan.key, source: plan.source, dest: plan.dest, authority: authority.kind, by: authority.caller, guards: plan.guards });
      return fresh;
    });
    if (o.crashAfter === "prepared") fail("CUTOVER_CRASH", "simulated crash after prepare");
  } else {
    // A resume needs authority NOW (a lead replaced since cannot finish its old plan); the journal keeps the original actor.
    authorize(node, plan, auth, now);
    j = prior;
  }
  if (j.step === "prepared") {
    // ---- commit
    try {
      j = node.store.tx(() => {
        const cur = readCutover(node, plan.id)!;
        if (cur.step !== "prepared") return cur; // a concurrent resume got here first
        const why = recheck(node, cur, now, probe);
        if (why) fail("CUTOVER_REFUSED", why);
        const p = cur.plan, lead = cur.authority.caller && p.guards.head ? { agent: cur.authority.caller, record: p.guards.head.split(":")[0]! } : undefined;
        const by = cur.authority.kind === "owner" ? "owner" : cur.authority.caller ? "lead" : "mode";
        if (p.op === "transfer" || p.op === "forward-retire")
          cur.moved = moveUnread(node, p.source, p.dest!, { authority: by, project: p.key, lead, route: p.op === "forward-retire", extra: { cutover: p.id } }).ids;
        else if (p.op === "close") node.store.set(closedKey(p.source), JSON.stringify({ at: now.toISOString(), cutover: p.id, by: cur.authority.caller ?? by, caller: cur.authority.caller }));
        else if (p.op === "reopen") node.store.db.prepare("DELETE FROM kv WHERE k=?").run(closedKey(p.source));
        else if (p.op === "member-add") noteProject(node.store, p.source, projectMailboxByKey(node.store, p.key)!.folder ?? p.project, true, now);
        else if (p.op === "member-remove") node.store.db.prepare("DELETE FROM identity_projects WHERE name=? AND COALESCE(project_key, project)=?").run(p.source, p.key);
        cur.step = "committed";
        writeJournal(node, cur, now);
        node.store.audit("project.cutover", { id: p.id, step: "committed", op: p.op, moved: cur.moved.length });
        return cur;
      });
    } catch (e) {
      if ((e as { code?: string }).code !== "CUTOVER_REFUSED") throw e;
      // Rolled back: nothing moved. The journal records why, so a retry does not repeat a stale plan.
      j = node.store.tx(() => {
        const cur = readCutover(node, plan.id)!;
        cur.step = "aborted"; cur.outcome = `refused: ${(e as Error).message}`;
        writeJournal(node, cur, now);
        node.store.audit("project.cutover", { id: plan.id, step: "aborted", op: plan.op, reason: (e as Error).message });
        return cur;
      });
      return result(j);
    }
    if (o.crashAfter === "committed") fail("CUTOVER_CRASH", "simulated crash after commit");
  }
  if (j.step === "committed") {
    // ---- finalize
    j = node.store.tx(() => {
      const cur = readCutover(node, plan.id)!;
      if (cur.step !== "committed") return cur;
      const p = cur.plan;
      let outcome = p.op === "keep" ? "kept" : p.op === "transfer" ? `transferred ${cur.moved.length}` : p.op === "close" ? "closed" : p.op === "reopen" ? "reopened" : p.op === "member-add" ? "member added" : p.op === "member-remove" ? "member removed" : `forwarded ${cur.moved.length}`;
      if (p.op === "forward-retire") {
        // The mail already moved; retire only if no session came back for the name meanwhile (retiring would take its bindings).
        const l = leadLiveness(node, { agent: p.source, host: node.host, key: p.key, now: now.getTime(), ...probe });
        if (leaseGen(node, p.source) === p.guards.source_lease && l.state !== "active" && l.state !== "idle" && l.state !== "unknown") { retireMailbox(node, p.source, `cutover ${p.id}`); outcome += " and retired"; }
        else outcome += `; not retired: ${p.source} is held again (${l.state})`;
      }
      cur.step = "finalized"; cur.outcome = outcome;
      writeJournal(node, cur, now);
      node.store.audit("project.cutover", { id: p.id, step: "finalized", op: p.op, key: p.key, source: p.source, dest: p.dest, outcome, authority: cur.authority.kind, by: cur.authority.caller, notify: cur.authority.notify, ids: cur.moved.slice(0, 50) });
      return cur;
    });
    if (j.plan.dest && j.moved.length) bumpPostToolMarkersForAgent(node.store.db, node.home, j.plan.dest);
  }
  return result(j);
}

/** Continue an unfinished cutover by id, under fresh authority. */
export function resumeCutover(node: MbxNode, id: string, auth: CutoverAuth, o: { now?: Date } & LivenessProbe = {}): CutoverResult {
  const j = readCutover(node, id) ?? fail("CUTOVER_NOT_FOUND", `no cutover ${id}`);
  return applyCutover(node, j!.plan, auth, o);
}

/**
 * The facade promotion default (T594): the appointed persona keeps its lease and inbox. Records a finalized keep in the journal
 * and the audit, authorized by the same mode decision that appointed it. Nothing moves.
 */
export function recordPromotionKeep(node: MbxNode, o: { project: string; key: string; agent: string; epoch: number; head: string; notify: ModeDecision["notify"]; now: Date }): void {
  const m = effectiveMode(node, o.key);
  const plan: CutoverPlan = { v: 1, type: "project-cutover", id: ulid(o.now.getTime()), project: o.project, key: o.key, op: "keep", source: o.agent, dest: null, control: "inbox.disposition",
    guards: { epoch: o.epoch, head: o.head, mode_id: m.id, mode_gen: m.gen, source_lease: leaseGen(node, o.agent) },
    preview: { source_projects: projectKeysOf(node.store, o.agent), dest_projects: null, members: membersOf(node, o.key), pending: 0, settled: 0, outside_ledger: 0, liveness: "active", liveness_reason: "appointed live", blocked: [] },
    iat: o.now.toISOString(), exp: o.now.toISOString() };
  const j: CutoverJournal = { plan, step: "finalized", authority: { kind: "mode", caller: null, caller_lease: null, notify: o.notify }, moved: [], outcome: "kept (promotion default)", updated_at: "" };
  node.store.tx(() => {
    writeJournal(node, j, o.now);
    node.store.audit("project.cutover", { id: plan.id, step: "finalized", op: "keep", key: o.key, source: o.agent, outcome: j.outcome, authority: "mode", notify: o.notify, default: true });
  });
}
