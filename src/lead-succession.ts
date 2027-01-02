// T594 (T588 S4): ranked automatic succession through the stable project office (D049, D050, D054).
// The office is the project mailbox on its home host; its reader is the seat head. Succession only changes WHO that head is:
// the chosen agent keeps its own persona, lease, inbox and task (the alias facade), and nothing is sent to anyone to decide it.
//
// Two layers, so the selection can run against any seat backend (the local seat today, the Nexus lease for linked projects later):
// - planSuccession: a pure function of one seat view, the effective mode and the eligible candidates. No clock, store or process
//   reads; tests feed it directly.
// - runLeadSuccession: the daemon's once-a-minute pass on the home host. It gathers that evidence from the local seat (T592) and
//   T593 liveness, and commits through appointLead, whose epoch compare-and-swap makes two racing passes produce one head.
import { appointLead, escalationLadder, LEAD_ESCALATION_DEFAULT, leadLiveness, leadState, modeDecision, type EffectiveMode, type LeadControl, type LeadSeatState, type LivenessProbe, type ModeDecision, type StaleEvidence } from "./lead-seat.ts";
import { inspectLeaseProcesses, UNKNOWN_PROCESS } from "./identity-leases.ts";
import type { MbxNode } from "./node.ts";
import { recordedStartEpochMs, recordedStartMatches } from "./proc.ts";
import { projectKeysOf, projectMailboxByKey, type ProjectMailbox } from "./project-mailbox.ts";
import { inLedger } from "./project-ledger.ts";
import { resolveProject } from "./project-key.ts";
import { isSlotName } from "./project-slot.ts";
import { recordPromotionKeep } from "./project-inbox.ts";

/** The T589 escalation list's 30-minute rung (D039/D040): a lead still stale on lease-lost evidence this long after its last
 *  usable heartbeat is replaced by the ranked rule. The default of the one list (lead-seat.ts LEAD_ESCALATION_DEFAULT, T596);
 *  runLeadSuccession reads the project's signed list. */
export const LEAD_REPLACE_STALE_MS = LEAD_ESCALATION_DEFAULT.reassign_s * 1000;

export interface SuccessionCandidate {
  agent: string;
  /** The harness of its current lease (claude, codex, ...). */
  harness: string | null;
  /** Its registered role, matched as role:<role> in the ranking order. */
  role: string | null;
  /** Start of its current native run (the harness session process), verified against the live process; null when unverified.
   *  An MCP reload or lease renewal does not change it. */
  runStartMs: number | null;
  /** T1189: why it is somebody's helper and not a possible lead (its role, lifetime or task); absent or null for any other member. */
  helper?: string | null;
}

/** T1189: a worker, a sub-agent, an ephemeral mailbox and one bound to a task do a job for a lead; nobody asked them to lead. */
export function helperReason(k: { lifetime: string | null; role: string | null; task: string | null }): string | null {
  if (k.role && /^(worker|sub[-_ ]?agent)$/i.test(k.role.trim())) return `role ${k.role.trim()}`;
  if (k.lifetime === "ephemeral") return "ephemeral mailbox";
  return k.task ? `bound to task ${k.task}` : null;
}

/** What the planner needs to know about the seat: the T592/T593 lead state, backend-neutral. */
export interface SeatView {
  state: LeadSeatState;
  epoch: number;
  evidence: StaleEvidence | null;
  /** Seconds since the head's last usable heartbeat; null when no heartbeat was ever recorded here. */
  heartbeatAgeS: number | null;
  /** The head's agent (also the revoked or expired one), or null. */
  headAgent: string | null;
}

export type SuccessionPlan =
  | { action: "hold"; reason: string; control: LeadControl | null; ranked: SuccessionCandidate[] }
  /** appoint: the signed mode authorizes it now. ask-owner: strict (or no verified mode): record that the owner must approve. */
  | { action: "appoint" | "ask-owner"; reason: string; control: LeadControl; expectedEpoch: number; agent: string; ranked: SuccessionCandidate[]; decision: ModeDecision };

/** The ranking tier of one candidate under the signed order: the best matching entry (harness name or role:<role>), else last. */
const tier = (c: SuccessionCandidate, order: readonly string[]): number => {
  const i = order.findIndex((o) => o === c.harness || (c.role !== null && o === `role:${c.role}`));
  return i === -1 ? order.length : i;
};

/** D050 / REQ-010: the signed harness/role order, then the oldest verified native run (unverified ages after every verified one),
 *  then the lowest normalized name. Deterministic: the same inputs give the same order on every host and every pass. */
export function rankCandidates(cands: readonly SuccessionCandidate[], order: readonly string[]): SuccessionCandidate[] {
  const name = (c: SuccessionCandidate) => c.agent.normalize("NFKC").toLowerCase();
  return [...cands].sort((a, b) => tier(a, order) - tier(b, order)
    || (a.runStartMs === null ? 1 : 0) - (b.runStartMs === null ? 1 : 0)
    || (a.runStartMs ?? 0) - (b.runStartMs ?? 0)
    || (name(a) < name(b) ? -1 : name(a) > name(b) ? 1 : 0));
}

/**
 * Decide one project's succession step. Pure: everything it reads is passed in.
 * - live: hold. A name or a heartbeat is not a reason to replace anyone.
 * - expired: a lapse, not a vacancy (T892). The live holder of the lapsed designation keeps it; with the holder gone the owner is
 *   asked under every mode, never a silent appointment of another agent.
 * - revoked, none: fill the vacancy now (lead.fill-vacancy). A revoked head's own agent is not re-appointed automatically:
 *   undoing the owner's revocation is the owner's call.
 * - stale on lease-lost evidence: replace once the last usable heartbeat is replaceAfterMs old (lead.replace-stale), at epoch + 1,
 *   never by reviving an older record. Stale on unknown or unverified evidence: hold for the owner.
 * A helper (T1189) is never chosen or offered, also when nobody else is live; only the holder of a lapsed designation keeps its office.
 * The mode decides approval: balanced/yolo appoint, strict (or an unsigned/invalid mode) asks the owner.
 */
export function planSuccession(o: { seat: SeatView; mode: EffectiveMode; candidates: readonly SuccessionCandidate[]; replaceAfterMs?: number }): SuccessionPlan {
  const { seat } = o, after = o.replaceAfterMs ?? LEAD_REPLACE_STALE_MS;
  const hold = (reason: string, control: LeadControl | null = null, ranked: SuccessionCandidate[] = []): SuccessionPlan => ({ action: "hold", reason, control, ranked });
  if (seat.state === "live") return hold("the lead is live");
  let control: LeadControl;
  if (seat.state === "stale") {
    if (seat.evidence !== "lease-lost") return hold(`the lead is stale on ${seat.evidence ?? "unknown"} evidence; only the owner can replace it`);
    if (seat.heartbeatAgeS !== null && seat.heartbeatAgeS * 1000 < after)
      return hold(`the lead is stale; its last heartbeat is ${seat.heartbeatAgeS} s old and it is replaced at ${after / 1000} s`, "lead.replace-stale");
    control = "lead.replace-stale";
  } else control = "lead.fill-vacancy";
  const pool = seat.state === "revoked" && seat.headAgent ? o.candidates.filter((c) => c.agent !== seat.headAgent) : o.candidates;
  const passedOver = (c: SuccessionCandidate) => !!c.helper && !(seat.state === "expired" && c.agent === seat.headAgent);
  const ranked = rankCandidates(pool.filter((c) => !passedOver(c)), o.mode.order), helpers = pool.filter(passedOver);
  if (!ranked.length) return hold(`no eligible live project agent on the home host for ${control}${helpers.length ? `; not chosen: ${helpers.map((c) => `${c.agent} (${c.helper})`).join(", ")}` : ""}`, control);
  if (seat.state === "expired" && seat.headAgent) {
    // T892 (axiom-app, audit 759107/759108): an expired designation is a lapse, not a vacancy. Its live holder keeps the office
    // (first, whatever the ranking); with the holder gone, nobody else is handed it under any mode: the owner decides.
    const holder = ranked.find((c) => c.agent === seat.headAgent);
    if (holder) {
      const decision = modeDecision(o.mode, control);
      return { action: decision.approval === "mode" ? "appoint" : "ask-owner", reason: `${holder.agent} held the lapsed designation and is live: it keeps the office`,
        control, expectedEpoch: seat.epoch, agent: holder.agent, ranked: [holder, ...ranked.filter((c) => c !== holder)], decision };
    }
    const decision = modeDecision({ ...o.mode, mode: "strict" }, control);
    return { action: "ask-owner", reason: `the designation of ${seat.headAgent} lapsed and it is not live; ${ranked[0]!.agent} is offered to the owner, never appointed silently`,
      control, expectedEpoch: seat.epoch, agent: ranked[0]!.agent, ranked, decision };
  }
  const agent = ranked[0]!.agent, decision = modeDecision(o.mode, control);
  const why = ranked.length === 1 ? `${agent} is the only eligible live project agent` : `${agent} ranks first of ${ranked.length} (${ranked.map((c) => c.agent).join(" > ")})`;
  return { action: decision.approval === "mode" ? "appoint" : "ask-owner", reason: why, control, expectedEpoch: seat.epoch, agent, ranked, decision };
}

/** The seat view of one project, from the T592/T593 lead state. */
export function seatViewOf(s: ReturnType<typeof leadState>): SeatView {
  return { state: s.state, epoch: s.epoch, evidence: s.evidence, heartbeatAgeS: s.liveness?.heartbeat_age_s ?? null, headAgent: s.head?.agent ?? null };
}

/**
 * Eligible candidates for project `key` on this host: an explicit member (identity_projects binding, never a cwd or a name), holding
 * its own lease with verified fresh native liveness here (T593 active or idle). Naming yourself <project>-lead, a role label, or a
 * heartbeat without a verified session does not make an agent eligible, and eligibility alone grants nothing. A helper is listed with
 * its reason, and planSuccession passes it over.
 */
export function successionCandidates(node: MbxNode, key: string, now: number, probe: Required<LivenessProbe>): SuccessionCandidate[] {
  const out: SuccessionCandidate[] = [];
  const leases = node.store.db.prepare("SELECT name, cli, session_id FROM identity_leases WHERE released_at IS NULL ORDER BY name").all() as { name: string; cli: string; session_id: string }[];
  for (const l of leases) {
    if (isSlotName(l.name) || !projectKeysOf(node.store, l.name).includes(key)) continue;
    const live = leadLiveness(node, { agent: l.name, host: node.host, key, now, inspect: probe.inspect });
    if (live.state !== "active" && live.state !== "idle") continue;
    const kind = node.mailboxKind(l.name);
    const own = (node.store.db.prepare("SELECT role FROM identities WHERE name=?").get(l.name) as { role: string } | undefined)?.role ?? null;
    const listed = (node.store.db.prepare("SELECT role FROM agents WHERE name=? AND host=?").get(l.name, node.host) as { role: string | null } | undefined)?.role ?? null;
    // Every role it has counts: a recorded "reviewer" does not turn a session that registered as a worker into a possible lead.
    const helper = [kind.role, own, listed].map((role) => helperReason({ ...kind, role })).find((r) => r !== null) ?? null;
    out.push({ agent: l.name, harness: l.cli, role: own ?? listed, runStartMs: runStart(node, l, probe), helper });
  }
  return out;
}

/** The verified start of the lease's native session process: its sessions row, whose recorded start the live process still has. */
function runStart(node: MbxNode, l: { name: string; cli: string; session_id: string }, probe: Required<LivenessProbe>): number | null {
  const row = node.store.db.prepare("SELECT pid, pid_start FROM sessions WHERE agent=? AND cli=? AND session_id=?").get(l.name, l.cli, l.session_id) as { pid: number | null; pid_start: string | null } | undefined;
  if (!row?.pid || !row.pid_start) return null;
  let ev;
  try { ev = probe.inspect(row.pid); } catch { return null; }
  if (ev.alive !== true || !ev.start || (ev.start !== row.pid_start && !recordedStartMatches(row.pid_start, ev.start))) return null;
  return recordedStartEpochMs(row.pid_start);
}

export interface SuccessionOutcome {
  key: string;
  project: string;
  epoch: number;
  outcome: "held" | "appointed" | "approval-needed" | "lost" | "refused" | "skipped";
  reason: string;
  agent?: string;
  control?: LeadControl | null;
  notify?: ModeDecision["notify"];
}

/** One batched process read for a whole pass: every unreleased lease holder and every session process. */
export function passProbe(node: MbxNode, inspect?: LivenessProbe["inspect"]): Required<LivenessProbe> {
  if (inspect) return { inspect };
  const pids = (node.store.db.prepare("SELECT holder_pid AS pid FROM identity_leases WHERE released_at IS NULL UNION SELECT pid FROM sessions WHERE pid IS NOT NULL").all() as { pid: number }[]).map((r) => r.pid);
  const table = inspectLeaseProcesses(pids);
  return { inspect: (pid) => table.get(pid) ?? UNKNOWN_PROCESS };
}

/** T1190: who led before an automatic replacement, and in which native session. Used once, and only for the epoch it names. */
interface Returnable { epoch: number; agent: string; cli: string; session_id: string; at: string }
const returnKey = (key: string) => `lead-return:${key}`;
const readReturnable = (node: MbxNode, key: string): Returnable | null => { try { return JSON.parse(node.store.get(returnKey(key)) ?? "null") as Returnable | null; } catch { return null; } };
const dropReturnable = (node: MbxNode, key: string) => node.store.db.prepare("DELETE FROM kv WHERE k=?").run(returnKey(key));

/** Has `agent` done anything a lead does since `since`: opened or settled office mail, given out work in this project, forwarded or moved
 *  mail, set a control or a mailbox kind? An act for another project it leads counts too: then it keeps the seat and the owner decides. */
function actedAsLead(node: MbxNode, o: { key: string; project: string; agent: string; since: string }): boolean {
  const db = node.store.db, address = `${o.agent}@${node.host}`, slot = projectMailboxByKey(node.store, o.key)?.slot;
  if (slot && db.prepare("SELECT 1 FROM deliveries WHERE agent=? AND state IN ('read','acked') AND updated_at>? LIMIT 1").get(slot, o.since)) return true;
  const work = db.prepare("SELECT id FROM messages WHERE from_addr=? AND kind IN ('request','task') AND ts>? ORDER BY ts DESC LIMIT 100").all(address, o.since) as { id: string }[];
  if (work.some((m) => inLedger(node, o.project, m.id))) return true;
  // Anyone may prepare a new ephemeral mailbox; every other kind is set by the lead. A lead's mail move names it as `lead`.
  return !!db.prepare(`SELECT 1 FROM audit WHERE event IN ('message.forwarded','project.cutover','lead.control','mailbox.kind','identity.forward') AND at>?
    AND (json_extract(detail,'$.by') IN (?,?) OR json_extract(detail,'$.lead') IN (?,?))
    AND NOT (event='mailbox.kind' AND json_extract(detail,'$.lifetime') IS 'ephemeral') LIMIT 1`).get(o.since, o.agent, address, o.agent, address);
}

/**
 * T1190: a host app may close a quiet lead's chat and open it again hours later. When the same native session is back, holding its
 * mailbox, and the head that replaced it was appointed under the mode and has not acted as lead, the seat returns to it, once. A
 * head the owner set is never touched; one that has acted keeps the seat, and the owner is told. Null: nothing to return.
 */
function returnSeat(node: MbxNode, o: { key: string; project: string; state: ReturnType<typeof leadState>; now: Date; probe: Required<LivenessProbe> }): SuccessionOutcome | null {
  const { key, project, state: s, now, probe } = o, r = readReturnable(node, key);
  if (!r) return null;
  if (s.epoch !== r.epoch || s.head?.authority !== "mode") { dropReturnable(node, key); return null; } // somebody else decided since
  if (s.state !== "live" || s.head.agent === r.agent) return null;
  const back = (): boolean => {
    const l = leadLiveness(node, { agent: r.agent, host: node.host, key, now: now.getTime(), inspect: probe.inspect });
    return (l.state === "active" || l.state === "idle") && l.session?.cli === r.cli && l.session.session_id === r.session_id && projectKeysOf(node.store, r.agent).includes(key);
  };
  if (!back()) return null;
  const base = { key, project, agent: r.agent, control: "lead.replace-stale" as const }, decision = modeDecision(s.mode, base.control);
  const ask = (reason: string): SuccessionOutcome => {
    node.store.tx(() => {
      if (!readReturnable(node, key)) return; // another pass has asked
      dropReturnable(node, key);
      node.store.audit("lead.succession", { key, project, epoch: s.epoch, outcome: "approval-needed", control: base.control, candidate: `${r.agent}@${node.host}`, ranked: [r.agent], notify: "owner-request", reason });
    });
    return { ...base, epoch: s.epoch, outcome: "approval-needed", reason, notify: "owner-request" };
  };
  if (decision.approval !== "mode") return ask(`${r.agent}, the lead before, is back; ${decision.reason}`);
  const head = s.head.agent, acted = `${r.agent}, the lead before, is back, but ${head} has acted as lead since ${r.at}`;
  const hasActed = () => actedAsLead(node, { key, project, agent: head, since: r.at });
  if (hasActed()) return ask(acted);
  try {
    const entry = node.store.tx(() => {
      const made = appointLead(node, { project, agent: r.agent, expectedEpoch: r.epoch, now, inspect: probe.inspect, returning: () => back() && !hasActed() });
      dropReturnable(node, key);
      node.store.audit("lead.succession", { key, project, epoch: made.entry.epoch, outcome: "returned", control: base.control, agent: `${r.agent}@${node.host}`, from: `${head}@${node.host}`, ranked: [r.agent], notify: made.decision.notify });
      recordPromotionKeep(node, { project, key, agent: r.agent, epoch: made.entry.epoch, head: made.entry.ref, notify: made.decision.notify, now });
      return made.entry;
    });
    try { node.send({ from: "mbx", to: [r.agent, head], kind: "status", subject: `${r.agent} leads ${projectLabelOf(node, key, project)} again`,
      body: `The session of ${r.agent} had ended and is back. ${head} was appointed automatically in the meantime and had not acted as lead, so the seat returned to ${r.agent} (epoch ${entry.epoch}). ${head} keeps its own mailbox and work and is no longer the lead.` },
      undefined, undefined, undefined, undefined, { key: `lead-return:${key}:${entry.epoch}` }); } catch { /* the seat has moved; both see it in mbx_whoami */ }
    return { ...base, epoch: entry.epoch, outcome: "appointed", reason: `${r.agent} is back in the session it led from`, notify: decision.notify };
  } catch (e) {
    const code = (e as { code?: string }).code;
    return { ...base, epoch: s.epoch, outcome: code === "LEAD_EPOCH_STALE" || code === "LEAD_SEAT_HELD" ? "lost" : "refused", reason: (e as Error).message };
  }
}
const projectLabelOf = (node: MbxNode, key: string, project: string): string => projectMailboxByKey(node.store, key)?.alias ?? project;

/** A stable key per (project, epoch, candidate): strict records its approval request once per episode, not once a minute. */
const askKey = (key: string) => `lead-succession-ask:${key}`;

/**
 * One succession pass over every project office homed on this host (D054: local succession at the home). Run by the daemon's
 * existing once-a-minute loop; also safe to call by hand. Writes only through appointLead (one epoch CAS per project) and the audit
 * log. A pass that loses the race to another pass (LEAD_EPOCH_STALE or LEAD_SEAT_HELD) reports `lost` and changes nothing.
 */
export function runLeadSuccession(node: MbxNode, o: { now?: Date; replaceAfterMs?: number } & LivenessProbe = {}): SuccessionOutcome[] {
  const now = o.now ?? new Date();
  const boxes = node.store.db.prepare("SELECT key,slot,alias,home_host,source,folder,created_at FROM project_mailboxes WHERE home_host=? ORDER BY key").all(node.host) as unknown as ProjectMailbox[];
  // T834: a project led only by a v1 owner-signed record for this host has no office until its first appointment, so it is
  // considered from that record; appointLead allocates the office. Its folder must still resolve to the record's key.
  const folders = new Map<string, string[]>();
  for (const r of node.store.db.prepare(`SELECT DISTINCT project AS folder, COALESCE(project_key, project) AS key FROM project_leads
      WHERE json_extract(record, '$.host')=? AND COALESCE(project_key, project) NOT IN (SELECT key FROM project_mailboxes)
      ORDER BY key, id DESC`).all(node.host) as { folder: string; key: string }[]) folders.set(r.key, [...(folders.get(r.key) ?? []), r.folder]);
  // Several checkouts of one project: the first that still resolves to its key, so a deleted one never hides a live one.
  for (const [key, list] of folders) boxes.push({ key, folder: list.find((f) => resolveProject(f).key === key) ?? list[0]! } as ProjectMailbox);
  if (!boxes.length) return [];
  const probe = passProbe(node, o.inspect), inspect = probe.inspect;
  const out: SuccessionOutcome[] = [];
  for (const box of boxes) {
    const project = box.folder ?? box.key;
    const base = { key: box.key, project };
    if (resolveProject(project).key !== box.key) { out.push({ ...base, epoch: 0, outcome: "skipped", reason: `${project} no longer resolves to project ${box.key}` }); continue; }
    const s = leadState(node, project, now, probe);
    const returned = returnSeat(node, { key: box.key, project, state: s, now, probe });
    if (returned) { out.push(returned); continue; }
    const plan = planSuccession({ seat: seatViewOf(s), mode: s.mode, candidates: successionCandidates(node, box.key, now.getTime(), probe),
      replaceAfterMs: o.replaceAfterMs ?? escalationLadder(node, box.key).reassign_s * 1000 });
    if (plan.action === "hold") { out.push({ ...base, epoch: s.epoch, outcome: "held", reason: plan.reason, control: plan.control }); continue; }
    const ranked = plan.ranked.map((c) => c.agent);
    if (plan.action === "ask-owner") {
      // Strict: no automatic action. Record once per (epoch, candidate) that the owner's approval is needed.
      const marker = `${plan.expectedEpoch}:${plan.agent}:${plan.control}`;
      if (node.store.get(askKey(box.key)) !== marker) {
        node.store.tx(() => {
          node.store.set(askKey(box.key), marker);
          node.store.audit("lead.succession", { key: box.key, project, epoch: plan.expectedEpoch, outcome: "approval-needed", control: plan.control, candidate: `${plan.agent}@${node.host}`, ranked, notify: plan.decision.notify, reason: plan.decision.reason });
        });
      }
      out.push({ ...base, epoch: s.epoch, outcome: "approval-needed", reason: `${plan.reason}; ${plan.control} needs the owner's approval (${plan.decision.reason})`, agent: plan.agent, control: plan.control, notify: plan.decision.notify });
      continue;
    }
    try {
      const { entry, decision } = appointLead(node, { project, agent: plan.agent, expectedEpoch: plan.expectedEpoch, now, inspect });
      // Balanced: a digest entry for the owner; yolo: audit only. Both are this one audit row (T596 deliverOwnerDigest sends it).
      node.store.audit("lead.succession", { key: box.key, project, epoch: entry.epoch, outcome: "appointed", control: plan.control, agent: `${plan.agent}@${node.host}`, ranked, notify: decision.notify });
      // T595: the facade promotion default is keep: the appointed persona keeps its lease and inbox; nothing moves.
      // T1190: remember whom it replaced, in which session, in case that session comes back.
      if (plan.control === "lead.replace-stale" && s.head && s.liveness?.session && s.head.agent !== plan.agent && !s.liveness.session.session_id.startsWith("mcp-"))
        node.store.set(returnKey(box.key), JSON.stringify({ epoch: entry.epoch, agent: s.head.agent, ...s.liveness.session, at: entry.at } satisfies Returnable));
      else dropReturnable(node, box.key);
      recordPromotionKeep(node, { project, key: box.key, agent: plan.agent, epoch: entry.epoch, head: entry.ref, notify: decision.notify, now });
      out.push({ ...base, epoch: entry.epoch, outcome: "appointed", reason: plan.reason, agent: plan.agent, control: plan.control, notify: decision.notify });
    } catch (e) {
      const code = (e as { code?: string }).code;
      out.push({ ...base, epoch: s.epoch, outcome: code === "LEAD_EPOCH_STALE" || code === "LEAD_SEAT_HELD" ? "lost" : "refused", reason: (e as Error).message, agent: plan.agent, control: plan.control });
    }
  }
  return out;
}
