// Stranded mail handling (S2): mail that sits in a mailbox nobody will ever read is either a phantom (created on this host
// for a name that lives on the sending host, by the receive-side routing gap fixed in S2) or addressed to a name no agent
// has ever held. Phantoms are retired on the owner's request (`agentmbx doctor --fix`); never-claimed mail goes back to
// its sender after a while, so the sender can redirect it instead of believing it was delivered.
import { createHash } from "node:crypto";
import type { Envelope } from "./envelope.ts";
import type { MbxNode } from "./node.ts";
import type { ProcessEvidence } from "./identity-leases.ts";
import { projectKeysOf, projectLabel, projectMailboxByKey, projectMailboxBySlot, type ProjectMailbox } from "./project-mailbox.ts";
import { mailboxLiveness } from "./receipts.ts";
import { coalesceUrgentNotice, sendOnce } from "./lead-escalation.ts";
import { effectiveMode, escalationLadder } from "./lead-seat.ts";
import { isSlotName, SLOT_GLOB } from "./project-slot.ts";
import { LIVE_DELIVERY_SQL } from "./store.ts";

export const DEFAULT_RETURN_DAYS = 7;
const SINCE_KEY = "stranded-return-since";
const NOTICE_FROM = "mbx";

export interface Phantom { name: string; messages: string[]; hosts: string[] }

/** Mailboxes created here only by mail from paired hosts that know the name themselves: never held, registered or
 *  aliased here, and every unacked message came from a host where an agent of that name exists. */
export function phantomMailboxes(node: MbxNode): Phantom[] {
  const rows = node.store.db.prepare(`SELECT d.agent name, d.msg_id id, m.origin origin FROM deliveries d JOIN messages m ON m.id=d.msg_id
    WHERE d.state <> 'acked' AND d.agent <> 'owner' ORDER BY d.agent, m.id`).all() as { name: string; id: string; origin: string }[];
  const by = new Map<string, { id: string; origin: string }[]>();
  for (const r of rows) by.set(r.name, [...(by.get(r.name) ?? []), r]);
  const out: Phantom[] = [];
  for (const [name, msgs] of by) {
    if (node.establishedLocalName(name)) continue;
    const thereToo = (h: string) => h !== "local" && !!node.store.db.prepare("SELECT 1 FROM agents WHERE name=? AND host=?").get(name, h);
    if (!msgs.every((m) => thereToo(m.origin))) continue;
    out.push({ name, messages: msgs.map((m) => m.id), hosts: [...new Set(msgs.map((m) => m.origin))].sort() });
  }
  return out;
}

/** Retire phantom mailboxes: their copies are marked handled with a note naming where the real recipient got it. */
export function retirePhantoms(node: MbxNode, apply: boolean): Phantom[] {
  const found = phantomMailboxes(node);
  if (!apply) return found;
  for (const p of found) {
    node.store.tx(() => {
      for (const id of p.messages) {
        const host = node.message(id)?.origin ?? p.hosts[0];
        node.store.setDelivery(id, p.name, "acked", `phantom mailbox retired: addressed to ${p.name}@${host}, which received it there`);
        // no cross-host receipt for a phantom: "drum@fedora acked" would tell the sender an agent here handled it (T218)
        node.store.db.prepare("DELETE FROM receipt_outbox WHERE msg_id=? AND agent=?").run(id, p.name);
      }
      node.store.audit("mailbox.phantom_retired", { name: p.name, messages: p.messages.length, hosts: p.hosts });
    });
  }
  return found;
}

/** Days before never-claimed mail is returned (config `stranded_return_days`; 0 turns it off). */
export function returnDays(node: MbxNode): number {
  const v = (node.config as { stranded_return_days?: unknown }).stranded_return_days;
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : DEFAULT_RETURN_DAYS;
}

/**
 * Return mail that waited `days` in a mailbox that is not established here (no agents row, lease, registration or alias:
 * an explicit name@thishost typo, or a legacy delivery-only name). Real mailboxes that never hold a lease (CLI/shell
 * senders, backfilled identities, aliases) are never returned. The sender gets an alert in the same thread and the copy
 * is marked handled with a "returned to sender" note, which the sender's mbx_sent shows. Exactly once: a kv marker is
 * written before the notice, so a crash between the notice and the ack never returns the same copy twice. Only mail
 * delivered after this feature first ran is returned; older stranded mail stays for its owner to decide (doctor lists it).
 */
export function returnNeverClaimed(node: MbxNode, now = Date.now(), days = returnDays(node)): { id: string; mailbox: string; sender: string }[] {
  if (!days) return [];
  let since = node.store.get(SINCE_KEY);
  if (!since) { since = new Date(now).toISOString(); node.store.set(SINCE_KEY, since); }
  const cutoff = new Date(now - days * 86_400_000).toISOString();
  const rows = node.store.db.prepare(`SELECT d.agent mailbox, m.id id, m.from_addr sender, m.subject subject, m.thread thread, m.envelope envelope
    FROM deliveries d JOIN messages m ON m.id=d.msg_id
    WHERE d.state <> 'acked' AND d.agent <> 'owner' AND m.received_at >= ? AND m.received_at <= ?
      AND NOT EXISTS (SELECT 1 FROM identity_leases l WHERE l.name=d.agent)`).all(since, cutoff) as
    { mailbox: string; id: string; sender: string; subject: string; thread: string; envelope: string }[];
  const out: { id: string; mailbox: string; sender: string }[] = [];
  for (const r of rows) {
    if (node.establishedLocalName(r.mailbox)) continue; // a real mailbox, even without a lease: its owner reads it
    const marker = `returned:${r.id}:${r.mailbox}`;
    if (node.store.get(marker)) { node.store.setDelivery(r.id, r.mailbox, "acked", `returned to sender after ${days} days (mailbox never established)`); continue; }
    const [sname] = r.sender.split("@");
    if (sname === NOTICE_FROM || sname === "owner" || sname === r.mailbox) { node.store.setDelivery(r.id, r.mailbox, "acked", "stranded: no sender to return it to"); continue; }
    const e = JSON.parse(r.envelope) as Envelope;
    node.store.set(marker, new Date(now).toISOString()); // before the notice: at most one notice per copy
    try {
      node.send({ from: NOTICE_FROM, to: [r.sender], kind: "alert", subject: `Returned unread: ${r.subject}`.slice(0, 200), reply_to: r.id, thread: r.thread,
        body: `Your message ${r.id} to ${r.mailbox}@${node.host} was returned after ${days} days: there is no agent named ${r.mailbox} on ${node.host}, so nobody will read it there. `
          + `Check the name with mbx_agents and send it again to the right recipient. Original recipients: ${e.to.join(", ")}.` });
    } catch { node.store.db.prepare("DELETE FROM kv WHERE k=?").run(marker); continue; } // not sent (unpaired host): stays stranded; doctor lists it
    node.store.setDelivery(r.id, r.mailbox, "acked", `returned to sender after ${days} days (mailbox never established)`);
    node.store.audit("mailbox.returned", { msg: r.id, mailbox: r.mailbox, sender: r.sender, days });
    out.push({ id: r.id, mailbox: r.mailbox, sender: r.sender });
  }
  return out;
}

// ---- T491: escalation of urgent mail in unheld mailboxes -----------------------------------------
// Mail to `lead`/`role:lead` whose lead has no live holder is queued, not silently offline. Urgent copies
// (kind `alert`, or anything carrying needs_reply) must not wait for a doctor visit: the daemon's 60-second
// pass escalates each exactly once — a kv marker written before the owner notice — and doctor names the counts.

export interface EscalatedCopy { id: string; mailbox: string; from: string; subject: string; urgent: "alert" | "needs-reply" }

const escalatedKey = (id: string, mailbox: string) => `escalated:${id}:${mailbox}`;

/** Escalate unacked urgent copies (T491) in established local mailboxes with no live holder: one desktop
 *  notice to the owner per copy, exactly once (a kv marker written before the notice). `notify` is injected
 *  so tests capture the notice and the daemon passes notifyDesktop; without it the marker and audit row
 *  still record the escalation. Returns the copies escalated by this pass. */
export function escalateUnheldMail(node: MbxNode, now = Date.now(), notify?: (subtitle: string, body: string) => void): EscalatedCopy[] {
  const rows = node.store.db.prepare(`SELECT d.agent mailbox, m.id id, m.from_addr sender, m.subject subject, m.kind kind, m.envelope envelope
    FROM deliveries d JOIN messages m ON m.id=d.msg_id WHERE d.state <> 'acked' AND d.agent <> 'owner' AND ${LIVE_DELIVERY_SQL}
      AND (m.kind='alert' OR json_extract(m.envelope,'$.needs_reply')=1) ORDER BY m.id`).all() as
    { mailbox: string; id: string; sender: string; subject: string; kind: string; envelope: string }[]; // T927: archived and imported mail never escalates
  const out: EscalatedCopy[] = [];
  const live = new Map<string, boolean>(), skipped = new Map<string, boolean>(); // T1060: decided once per mailbox, not per message
  for (const r of rows) {
    // Phantoms and never-claimed names have their own paths; T841: a closed one's project closed it after showing the lead.
    if (!skipped.has(r.mailbox)) skipped.set(r.mailbox, !node.establishedLocalName(r.mailbox) || node.store.get(`inbox-closed:${r.mailbox}`) !== undefined);
    if (skipped.get(r.mailbox)) continue;
    if (!live.has(r.mailbox)) live.set(r.mailbox, mailboxLiveness(node, r.mailbox, now).live);
    if (live.get(r.mailbox)) continue;
    const urgent = r.kind === "alert" || (JSON.parse(r.envelope) as Envelope).needs_reply === true;
    if (!urgent) continue;
    if (node.store.get(escalatedKey(r.id, r.mailbox))) continue;
    if (surfacedHold(node, r.id, r.mailbox, now)) continue; // T835: the project's live lead has it; the owner hears only if it is still unacked later
    const why: EscalatedCopy["urgent"] = r.kind === "alert" ? "alert" : "needs-reply";
    node.store.set(escalatedKey(r.id, r.mailbox), new Date(now).toISOString()); // before the notice: at most one per copy
    // T493: a project mailbox has no holder to claim; its reader is the project's lead, so the remedy is the lead's, not "claim pm-...".
    const project = projectMailboxBySlot(node.store, r.mailbox);
    // T596: urgent office copies share the project's escalation episode: the first one reaches the owner, a pile-up coalesces
    // (counted on the episode, reported at its owner rung). Every copy still gets its exactly-once marker and audit row.
    const coalesced = !!project && !coalesceUrgentNotice(node, project.key, now);
    if (!coalesced) notify?.("AgentMBX: urgent mail with no live holder", project
      ? `${r.subject} — the project mailbox ${projectLabel(project)}@${node.host} has no live reader, so an ${why} from ${r.sender} waits unread. `
        + `The owner sees this notice once per episode; more urgent mail to this office is counted there. Remedy: reconnect the project's lead, or designate one (agentmbx lead set <agent> --project <dir>).`
      : `${r.subject} — ${r.mailbox}@${node.host} has no live holder, so an ${why} from ${r.sender} waits unread. `
        + `The owner sees this notice once. Remedies: claim the mailbox (mbx_identity action=claim name=${r.mailbox}) or forward it (agentmbx identity forward ${r.mailbox} <to>).`);
    node.store.audit("mailbox.escalated", { msg: r.id, mailbox: r.mailbox, from: r.sender, urgent: why, ...(coalesced ? { coalesced: true } : {}) });
    out.push({ id: r.id, mailbox: r.mailbox, from: r.sender, subject: r.subject, urgent: why });
  }
  return out;
}

/** How many unacked copies of `mailbox` the T491 pass has escalated (doctor's stranded row names it). */
export function escalatedCount(node: MbxNode, mailbox: string): number {
  return (node.store.db.prepare("SELECT COUNT(*) c FROM kv WHERE k LIKE ?").get(`escalated:%:${mailbox}`) as { c: number }).c;
}

// ---- T835: stranded persona mail reaches the project's live lead ---------------------------------------------------------
// A member persona whose session ended leaves its mail unread for weeks, and the owner gets desktop notices they cannot act on.
// Under an owner-signed balanced or yolo lead mode, once the mailbox has had no live holder for the ladder's reassign time, the
// project's live lead office gets one digest per mailbox and can mbx_forward or reassign. Nothing moves or is acked: originals
// stay with their own mailbox and policy comes from each original sender.
// - Subjects are listed only where the project ledger would show them: never for outside content (quarantined elsewhere too)
//   and never for mail also delivered to another project's office (private to that office, project-ledger.ts).
// - At most one digest per mailbox per reassign time, and only when new mail arrived; a newer digest acks the older one.
// - Listed urgent copies hold their owner notice for the ladder's owner time (not for good): if they are still unacked then,
//   escalateUnheldMail notifies the owner as before. A digest that lists urgent mail asks for a reply, so a read does not ack it.

export const SURFACE_LIST_MAX = 50;
export const surfacedKey = (mailbox: string) => `stranded-surfaced:${mailbox}`;
const heldKey = (id: string, mailbox: string) => `surfaced-hold:${id}:${mailbox}`;

/** True while a T835 digest holds this copy's owner notice. */
export function surfacedHold(node: MbxNode, id: string, mailbox: string, now: number): boolean {
  const until = Number(node.store.get(heldKey(id, mailbox)) ?? 0);
  return now < until;
}

export interface SurfacedMailbox { mailbox: string; office: string; project: string; unread: number; urgent: number; newest: string; digest: string }

type Row = { mailbox: string; id: string; sender: string; subject: string; kind: string; ts: string; needs_reply: number | null; outside: number; slots: string | null };

export function surfaceStrandedToLead(node: MbxNode, now = Date.now(), o: { inspect?: (pid: number) => ProcessEvidence } = {}): SurfacedMailbox[] {
  const rows = node.store.db.prepare(`SELECT d.agent mailbox, m.id id, m.from_addr sender, m.subject subject, m.kind kind, m.ts ts,
      json_extract(m.envelope, '$.needs_reply') needs_reply, json_extract(m.envelope, '$.meta.origin')='external' outside,
      (SELECT group_concat(x.agent) FROM deliveries x WHERE x.msg_id=m.id AND x.agent GLOB '${SLOT_GLOB}') slots
    FROM deliveries d JOIN messages m ON m.id=d.msg_id WHERE d.state <> 'acked' AND d.agent <> 'owner' AND d.agent NOT GLOB '${SLOT_GLOB}' AND ${LIVE_DELIVERY_SQL} ORDER BY d.agent, m.id`).all() as Row[];
  const by = new Map<string, Row[]>();
  for (const r of rows) { const list = by.get(r.mailbox); if (list) list.push(r); else by.set(r.mailbox, [r]); }
  // T840: plan every mailbox, then send ONE digest per office for this pass (a pass once sent 82 to one office).
  const plans = new Map<string, Plan[]>();
  for (const [mailbox, msgs] of by) {
    try {
      const plan = planOne(node, mailbox, msgs, now, o);
      if (plan) { const list = plans.get(plan.box.slot); if (list) list.push(plan); else plans.set(plan.box.slot, [plan]); }
    } catch { /* one mailbox never stops the pass; the next minute retries it */ }
  }
  const out: SurfacedMailbox[] = [];
  for (const [office, list] of plans) {
    try { out.push(...sendOfficeDigest(node, office, list, now)); } catch { /* one office never stops the pass */ }
  }
  return out;
}

interface Plan { mailbox: string; box: ProjectMailbox; label: string; ladder: ReturnType<typeof escalationLadder>; mode: string; msgs: Row[];
  urgent: Row[]; newest: string; last: { newest: string; at: number; digest: string } | null; detail: string }

const urgentOf = (m: Row) => m.kind === "alert" || m.needs_reply === 1;

function planOne(node: MbxNode, mailbox: string, msgs: Row[], now: number, o: { inspect?: (pid: number) => ProcessEvidence }): Plan | null {
  if (isSlotName(mailbox) || !node.establishedLocalName(mailbox)) return null;
  if (node.store.get(`inbox-closed:${mailbox}`) !== undefined) return null; // T841: closed by its project; the lead already saw it
  const keys = projectKeysOf(node.store, mailbox);
  if (keys.length !== 1) return null; // no project, or several: no single lead to hand it to
  const box = projectMailboxByKey(node.store, keys[0]!);
  if (!box || box.home_host !== node.host) return null;
  const mode = effectiveMode(node, box.key);
  if (!mode.authorized || (mode.mode !== "balanced" && mode.mode !== "yolo")) return null; // strict or unsigned: today's path
  const ladder = escalationLadder(node, box.key);
  if (!(now - Date.parse(msgs[0]!.ts) >= ladder.reassign_s * 1000)) return null;
  const newest = msgs[msgs.length - 1]!.id;
  const last = (() => { try { return JSON.parse(node.store.get(surfacedKey(mailbox)) ?? "null") as Plan["last"]; } catch { return null; } })();
  if (last && (last.newest === newest || now - last.at < ladder.reassign_s * 1000)) return null;
  const holder = mailboxLiveness(node, mailbox, now, o);
  if (holder.live) return null;
  if (!mailboxLiveness(node, box.slot, now, o).live) return null; // no live lead: the owner notice stays the remedy
  return { mailbox, box, label: projectLabel(box), ladder, mode: mode.mode, msgs, urgent: msgs.filter(urgentOf), newest, last, detail: holder.detail };
}

function sendOfficeDigest(node: MbxNode, office: string, plans: Plan[], now: number): SurfacedMailbox[] {
  plans.sort((a, b) => b.urgent.length - a.urgent.length || b.msgs.length - a.msgs.length || (a.mailbox < b.mailbox ? -1 : 1));
  const { label, ladder } = plans[0]!;
  const total = plans.reduce((n, p) => n + p.msgs.length, 0), urgent = plans.reduce((n, p) => n + p.urgent.length, 0);
  const line = (p: Plan, m: Row) => {
    const otherOffice = !!m.slots && m.slots.split(",").some((s) => s !== office);
    const what = m.outside ? "[outside content: open it with mbx_read]" : otherOffice ? "[another project office's mail: withheld]"
      : `from ${m.sender}: ${m.subject.replace(/\s+/g, " ").slice(0, 120)}`;
    return `  - ${m.id} ${m.ts}${urgentOf(m) ? " [urgent]" : ""} ${what}`;
  };
  let budget = SURFACE_LIST_MAX;
  const sections = plans.flatMap((p) => {
    const ids = [...p.msgs].reverse().slice(0, Math.max(0, Math.min(budget, 10)));
    budget -= ids.length;
    return [`- ${p.mailbox}: ${p.msgs.length} unacked (${p.urgent.length} urgent), oldest ${p.msgs[0]!.ts}; ${p.detail}`,
      ...ids.map((m) => line(p, m)), ...(p.msgs.length > ids.length ? [`  … ${p.msgs.length - ids.length} more: mbx_project lists them`] : [])];
  });
  const body = [
    `${plans.length} member mailbox(es) of project ${label} have no live holder and ${total} message(s) wait unacked in them (${urgent} urgent).`,
    `As the project lead you can read each one (mbx_project, mbx_read) and re-deliver it to a live member (mbx_forward {id, to}), or move a whole mailbox (agentmbx lead inbox forward-retire <mailbox> --to <agent> --project <dir>).`,
    `Nothing was moved or acked; each message keeps its own sender's policy.${urgent ? ` If the urgent ones are still unacked in ${ladder.owner_s} s, the owner is notified.` : ""} This digest replaces the earlier ones for these mailboxes; a mailbox reappears at most every ${ladder.reassign_s} s, only when new mail arrives.`,
    ``, `Most urgent first:`, ...sections,
  ].join("\n");
  const key = `stranded-office:${createHash("sha256").update(plans.map((p) => `${p.mailbox}:${p.newest}`).sort().join("|")).digest("hex").slice(0, 40)}`;
  let digest: string;
  try {
    digest = node.send({ from: "mbx", to: [office], kind: urgent ? "request" : "status", ...(urgent ? { needs_reply: true } : {}),
      subject: `${total} unread in ${plans.length} member mailbox(es) with no live holder: for the ${label} lead`, body }, undefined, undefined, undefined, undefined, { key }).envelope.id;
  } catch (e) {
    if ((e as { code?: string }).code !== "IDEMPOTENT_DUPLICATE") throw e;
    digest = (e as { id?: string }).id ?? ""; // the digest an interrupted earlier pass already sent
  }
  node.store.tx(() => {
    for (const p of plans) {
      node.store.set(surfacedKey(p.mailbox), JSON.stringify({ newest: p.newest, at: now, digest }));
      const until = String(now + p.ladder.owner_s * 1000);
      for (const m of p.urgent) node.store.set(heldKey(m.id, p.mailbox), until);
      node.store.audit("mailbox.surfaced", { mailbox: p.mailbox, project: p.box.key, office, unread: p.msgs.length, urgent: p.urgent.length, newest: p.newest, digest, mode: p.mode });
    }
  });
  // An earlier digest is acked only once no mailbox still points at it: one that also listed a mailbox not in this pass stays.
  for (const old of new Set(plans.map((p) => p.last?.digest).filter((d): d is string => !!d && d !== digest))) {
    const still = node.store.db.prepare("SELECT 1 FROM kv WHERE k LIKE 'stranded-surfaced:%' AND json_valid(v) AND json_extract(v, '$.digest')=? LIMIT 1").get(old);
    if (!still) try { node.ack(old, office, "superseded by a newer stranded-mail digest"); } catch { /* already acked or gone */ }
  }
  return plans.map((p) => ({ mailbox: p.mailbox, office, project: p.box.key, unread: p.msgs.length, urgent: p.urgent.length, newest: p.newest, digest }));
}
