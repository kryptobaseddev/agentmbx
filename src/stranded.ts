// Stranded mail handling (S2): mail that sits in a mailbox nobody will ever read is either a phantom (created on this host
// for a name that lives on the sending host, by the receive-side routing gap fixed in S2) or addressed to a name no agent
// has ever held. Phantoms are retired on the owner's request (`agentmbx doctor --fix`); never-claimed mail goes back to
// its sender after a while, so the sender can redirect it instead of believing it was delivered.
import type { Envelope } from "./envelope.ts";
import type { MbxNode } from "./node.ts";
import type { ProcessEvidence } from "./identity-leases.ts";
import { projectKeysOf, projectLabel, projectMailboxByKey, projectMailboxBySlot } from "./project-mailbox.ts";
import { mailboxLiveness } from "./receipts.ts";
import { coalesceUrgentNotice, sendOnce } from "./lead-escalation.ts";
import { effectiveMode, escalationLadder } from "./lead-seat.ts";
import { isSlotName } from "./project-slot.ts";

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
    FROM deliveries d JOIN messages m ON m.id=d.msg_id WHERE d.state <> 'acked' AND d.agent <> 'owner' ORDER BY m.id`).all() as
    { mailbox: string; id: string; sender: string; subject: string; kind: string; envelope: string }[];
  const out: EscalatedCopy[] = [];
  const live = new Map<string, boolean>();
  for (const r of rows) {
    if (!node.establishedLocalName(r.mailbox)) continue; // phantoms and never-claimed names have their own paths
    if (!live.has(r.mailbox)) live.set(r.mailbox, mailboxLiveness(node, r.mailbox, now).live);
    if (live.get(r.mailbox)) continue;
    const urgent = r.kind === "alert" || (JSON.parse(r.envelope) as Envelope).needs_reply === true;
    if (!urgent) continue;
    if (node.store.get(escalatedKey(r.id, r.mailbox))) continue;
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
// project's live lead office gets one digest per mailbox (ids, senders, subjects: the lead already reads every project body) and
// can mbx_forward or reassign. Nothing moves or is acked: originals stay with their own mailbox and policy comes from each
// original sender. The urgent copies listed are marked escalated, so the owner is not also notified for them.

export const SURFACE_LIST_MAX = 50;
const surfacedKey = (mailbox: string) => `stranded-surfaced:${mailbox}`;

export interface SurfacedMailbox { mailbox: string; office: string; project: string; unread: number; urgent: number; newest: string }

export function surfaceStrandedToLead(node: MbxNode, now = Date.now(), o: { inspect?: (pid: number) => ProcessEvidence } = {}): SurfacedMailbox[] {
  const rows = node.store.db.prepare(`SELECT d.agent mailbox, m.id id, m.from_addr sender, m.subject subject, m.kind kind, m.ts ts, m.envelope envelope
    FROM deliveries d JOIN messages m ON m.id=d.msg_id WHERE d.state <> 'acked' AND d.agent <> 'owner' ORDER BY d.agent, m.id`).all() as
    { mailbox: string; id: string; sender: string; subject: string; kind: string; ts: string; envelope: string }[];
  const by = new Map<string, typeof rows>();
  for (const r of rows) by.set(r.mailbox, [...(by.get(r.mailbox) ?? []), r]);
  const out: SurfacedMailbox[] = [];
  for (const [mailbox, msgs] of by) {
    if (isSlotName(mailbox) || !node.establishedLocalName(mailbox)) continue;
    const keys = projectKeysOf(node.store, mailbox);
    if (keys.length !== 1) continue; // no project, or several: no single lead to hand it to
    const box = projectMailboxByKey(node.store, keys[0]!);
    if (!box || box.home_host !== node.host) continue;
    const mode = effectiveMode(node, box.key);
    if (!mode.authorized || (mode.mode !== "balanced" && mode.mode !== "yolo")) continue; // strict or unsigned: today's path
    const holder = mailboxLiveness(node, mailbox, now, o);
    if (holder.live) continue;
    if (!mailboxLiveness(node, box.slot, now, o).live) continue; // no live lead: the owner notice stays the remedy
    const oldest = Date.parse(msgs[0]!.ts);
    if (!(now - oldest >= escalationLadder(node, box.key).reassign_s * 1000)) continue;
    const newest = msgs[msgs.length - 1]!.id;
    if (node.store.get(surfacedKey(mailbox)) === newest) continue;
    const urgentOf = (m: (typeof msgs)[number]) => m.kind === "alert" || (JSON.parse(m.envelope) as Envelope).needs_reply === true;
    const urgent = msgs.filter(urgentOf);
    const listed = [...msgs].reverse().slice(0, SURFACE_LIST_MAX);
    const label = projectLabel(box);
    const body = [
      `${mailbox}@${node.host} is a member of project ${label} and has no live holder (${holder.detail}).`,
      `${msgs.length} message(s) wait unacked there (${urgent.length} urgent), the oldest since ${msgs[0]!.ts}.`,
      `As the project lead you can read each one (mbx_project, mbx_read) and re-deliver it to a live member (mbx_forward {id, to}), or move the whole mailbox (agentmbx lead inbox forward-retire ${mailbox} --to <agent> --project <dir>).`,
      `Nothing was moved or acked; each message keeps its own sender's policy. This digest repeats only when new mail arrives there.`,
      ``, `Newest first${msgs.length > SURFACE_LIST_MAX ? ` (${SURFACE_LIST_MAX} of ${msgs.length})` : ""}:`,
      ...listed.map((m) => `- ${m.id} ${m.ts} from ${m.sender}${urgentOf(m) ? " [urgent]" : ""}: ${m.subject.replace(/\s+/g, " ").slice(0, 120)}`),
    ].join("\n");
    sendOnce(node, `stranded-surface:${mailbox}:${newest}`, { to: [box.slot], kind: "status",
      subject: `${msgs.length} unread in ${mailbox} (no live holder): for the ${label} lead` , body });
    node.store.tx(() => {
      node.store.set(surfacedKey(mailbox), newest);
      for (const m of urgent) if (!node.store.get(escalatedKey(m.id, mailbox))) node.store.set(escalatedKey(m.id, mailbox), new Date(now).toISOString());
      node.store.audit("mailbox.surfaced", { mailbox, project: box.key, office: box.slot, unread: msgs.length, urgent: urgent.length, newest, mode: mode.mode });
    });
    out.push({ mailbox, office: box.slot, project: box.key, unread: msgs.length, urgent: urgent.length, newest });
  }
  return out;
}
