// T765 (owner decision 2026-11-02): read-but-unanswered mail. Mail that asks for nothing (message, reply or status, no
// needs_reply, no owner authority) closes when it is read. Work mail (request, task, decision, alert, or anything with
// needs_reply) an agent read but neither answered nor acked is named again after 30 min, at the next prompt or before
// the session goes idle, and after 2 h its project lead (or, with none, each sender: T768) gets one alert. Ids and
// senders only, never content.
import type { MbxNode } from "./node.ts";
import { LIVE_DELIVERY_ROW_SQL, LIVE_DELIVERY_SQL, type Store } from "./store.ts";
import { activeLead } from "./lead-record.ts";
import { notSlot } from "./project-slot.ts";

export const REMIND_AFTER_MS = 30 * 60_000;
export const ALERT_AFTER_MS = 2 * 3600_000;
/** Older reads are left alone: the alert is for work going stale now, not for archaeology. */
const LOOKBACK_MS = 7 * 24 * 3600_000;
const iso = (ms: number) => new Date(ms).toISOString();

/** The delivery note of mail that a read closed by itself. */
export const AUTO_READ = "auto: read";

/** T1191: written by the owner in Cleo Nexus, or waiting for that check (owner-voice.ts). An order never closes by being read; a refused claim is ordinary mail. */
const OWNER_VOICE = `(EXISTS (SELECT 1 FROM kv WHERE k='owner-voice:wait:' || m.id) OR EXISTS (SELECT 1 FROM kv WHERE k='owner-voice:msg:' || m.id AND json_extract(v,'$.state')<>'refused'))`;
const INFORMATIONAL = `m.kind IN ('message','reply','status') AND m.authority IS NULL AND coalesce(json_extract(m.envelope,'$.needs_reply'),0)=0 AND NOT ${OWNER_VOICE}`;
const WORK = `(m.kind IN ('request','task','decision','alert') OR m.authority IS NOT NULL OR json_extract(m.envelope,'$.needs_reply')=1 OR ${OWNER_VOICE})`;

/** Ack read copies of informational mail: `ids` after a full read, or (no ids) every one not merely peeked at with a
 *  metadata read. One audit row per call; returns the count. */
export function autoAckRead(store: Store, ids?: string[], agent?: string, now = Date.now()): number {
  if (ids && !ids.length) return 0;
  const only = ids ? `AND m.id IN (${ids.map(() => "?").join(",")})` : "";
  const r = store.db.prepare(`UPDATE deliveries SET state='acked', note='${AUTO_READ}', updated_at=?
    WHERE state='read' ${agent ? "AND agent=?" : ""} ${ids ? "" : "AND coalesce(note,'')<>'metadata'"} AND msg_id IN (SELECT m.id FROM messages m WHERE ${INFORMATIONAL} ${only})
      AND ${LIVE_DELIVERY_ROW_SQL}`)
    .run(iso(now), ...(agent ? [agent] : []), ...(ids ?? []));
  const n = Number(r.changes);
  if (n) store.audit("auto_ack", { ...(agent ? { agent } : {}), count: n, why: "auto: read (informational mail)" });
  return n;
}

export interface Unanswered { id: string; kind: string; from: string; read_at: string; note: string | null }

/** Work mail `agent` read at least `age` ago (within the lookback), still unacked and with no reply from it. Newest first,
 *  at most 20; `unreported` leaves out copies already reported, so a longer backlog is reported 20 at a time. T1166: `slots` adds
 *  the project mailboxes it leads; a project copy is answered once anyone but its sender replied (a lead before this one counts). */
export function unansweredMail(node: MbxNode, agent: string, age: number, now = Date.now(), o: { unreported?: boolean; slots?: string[] } = {}): Unanswered[] {
  const slots = o.slots ?? [];
  return node.store.db.prepare(`SELECT m.id id, m.kind kind, m.from_addr "from", d.updated_at read_at, d.note note
    FROM deliveries d JOIN messages m ON m.id=d.msg_id
    WHERE d.agent IN (?${",?".repeat(slots.length)}) AND d.state='read' ${o.unreported ? "AND coalesce(d.note,'') NOT IN ('unanswered','metadata')" : ""} AND d.updated_at<=? AND d.updated_at>=? AND m.from_addr NOT LIKE 'mbx@%' AND ${WORK} AND ${LIVE_DELIVERY_SQL}
      AND NOT EXISTS (SELECT 1 FROM messages r WHERE r.reply_to=m.id AND (r.from_addr=? OR (d.agent<>? AND r.from_addr<>m.from_addr)))
    ORDER BY d.updated_at DESC LIMIT 20`).all(agent, ...slots, iso(now - age), iso(now - LOOKBACK_MS), `${agent}@${node.host}`, agent) as unknown as Unanswered[];
}

const idList = (rows: Unanswered[], n: number) => `${rows.slice(0, n).map((u) => u.id).join(", ")}${rows.length > n ? ", …" : ""}`;

/** The 30 min reminder for one session, at most once per REMIND_AFTER_MS per session; null when nothing is due. `slots` are the
 *  project mailboxes the agent leads (T1166): work it read there and left unanswered is named with its own. */
export function unansweredReminder(node: MbxNode, agent: string, session: string, now = Date.now(), slots: string[] = []): string | null {
  const due = unansweredMail(node, agent, REMIND_AFTER_MS, now, { slots });
  if (!due.length) return null;
  const key = `unanswered-nag:${session}:${agent}`, last = Date.parse(node.store.get(key) ?? "");
  if (Number.isFinite(last) && now - last < REMIND_AFTER_MS) return null;
  node.store.set(key, iso(now));
  return `[mbx] ${due.length} unanswered: ${idList(due, 5)} (mbx_reply, or mbx_ack did="...")`;
}

/** The project lead to alert about `agent`: the active lead of its latest project, on this host, and not `agent` itself. */
export function leadToAlert(node: MbxNode, agent: string, now = Date.now()): string | null {
  const project = (node.store.db.prepare("SELECT project FROM identity_projects WHERE name=? ORDER BY last_seen DESC LIMIT 1").get(agent) as { project: string } | undefined)?.project;
  const lead = project ? activeLead(node, project, new Date(now)) : null;
  return lead && lead.host === node.host && lead.agent !== agent ? lead.agent : null;
}

/** Daemon sweep: close informational mail already read, then report each message unanswered 2 h after read, once: to
 *  the project lead, or (no lead) to its sender.
 *  The alerted copies carry note 'unanswered', which the sender's receipts show. Returns the agents reported. */
export function sweepUnanswered(node: MbxNode, now = Date.now()): string[] {
  autoAckRead(node.store, undefined, undefined, now);
  // A project slot is read by its lead, who is the one this alert would go to: slots are never listed (T493).
  const agents = (node.store.db.prepare(`SELECT DISTINCT agent FROM deliveries WHERE state='read' AND coalesce(note,'') NOT IN ('unanswered','metadata')
    AND updated_at<=? AND updated_at>=? AND ${notSlot("agent")}`).all(iso(now - ALERT_AFTER_MS), iso(now - LOOKBACK_MS)) as { agent: string }[])
    .map((r) => r.agent);
  const out: string[] = [];
  for (const agent of agents) {
    const due = unansweredMail(node, agent, ALERT_AFTER_MS, now, { unreported: true });
    if (!due.length) continue;
    // T768 (owner decision 2026-11-02): with no other lead to tell (no project lead, or the agent is the lead), each
    // sender hears about its own requests instead: they asked, so they are the ones waiting.
    const lead = leadToAlert(node, agent, now);
    const groups = lead ? [{ to: lead, rows: due }]
      : [...Map.groupBy(due.filter((u) => u.from !== `${agent}@${node.host}` && !u.from.startsWith("owner@")), (u) => u.from)]
        .map(([to, rows]) => ({ to, rows }));
    const told: string[] = [];
    for (const g of groups) {
      // Every message it marks reported is named (at most 20 per sweep), so none is reported without its id.
      const list = g.rows.map((u) => `${u.id} (${u.kind}${lead ? ` from ${u.from}` : ""})`).join(", ");
      try {
        node.send({ from: "mbx", to: [g.to], kind: "alert", subject: `Unanswered mail: ${agent} read work and did not reply or ack`.slice(0, 200),
          body: lead
            ? `${agent} read ${g.rows.length} work message(s) over 2 h ago and has neither replied nor acked them: ${list}. `
              + `Check on ${agent} (it may have moved on mid-task), or reassign the work.`
            : `${agent} read ${g.rows.length} of your work message(s) over 2 h ago and has neither replied nor acked them: ${list}. `
              + `Its project has no lead to tell. Follow up with ${agent}, or send the work to another agent.` });
        told.push(g.to);
      } catch { /* that recipient is retried on the next sweep */ }
    }
    const done = new Set(told);
    const marked = lead ? (told.length ? due : []) : due.filter((u) => done.has(u.from) || u.from === `${agent}@${node.host}` || u.from.startsWith("owner@"));
    if (!marked.length) continue;
    node.store.tx(() => { for (const u of marked) node.store.db.prepare("UPDATE deliveries SET note='unanswered' WHERE msg_id=? AND agent=? AND state='read'").run(u.id, agent); });
    node.store.audit("unanswered.alert", { agent, ...(lead ? { lead } : { senders: told }), count: marked.length });
    out.push(agent);
  }
  return out;
}
