// Project ledger (T208, v0.5.2 R3). Agents working in one project folder can see that project's mail traffic
// (who sent what to whom, delivery states, roles), with bodies only for their own mail. An owner-designated lead sees all
// of that project's bodies and can forward a project message to another local identity. The lead record itself lives in
// lead-record.ts (re-exported here) so node.send can resolve `lead` without loading receipts while node.ts initializes.
import type { Envelope } from "./envelope.ts";
import { activeLead, isLead } from "./lead-record.ts";
import { addressesHere } from "./nexus-sender.ts";
import type { MbxNode } from "./node.ts";
import { bumpPostToolMarkersForAgent } from "./posttool.ts";
import { deliveryReceipts, type DeliveryReceipt } from "./receipts.ts";
import { resolveProject } from "./project-key.ts";
import { SLOT_GLOB } from "./project-slot.ts";
import { projectIdentities, registeredIdentity } from "./registry.ts";
import { projectLabel, projectMailboxByKey } from "./project-mailbox.ts";
import { isImportedSource, type MessageRow, type Store } from "./store.ts";

export {
  LEAD_DEFAULT_TTL_MS, LEAD_MAX_TTL_MS, leadSummary, makeLead, makeLeadRevocation,
  storeLead, revokeLead, activeLead, isLead, projectLeadView, projectLeadLine, resolveLeadRecipients,
} from "./lead-record.ts";
export type { LeadRecord, LeadRevocation, ProjectLeadView } from "./lead-record.ts";

const fail = (code: string, message: string): never => { throw Object.assign(new Error(message), { code }); };

// ---- the ledger ---------------------------------------------------------------------------------

export interface LedgerRecipient extends DeliveryReceipt { role: string | null }
export interface LedgerItem {
  id: string; ts: string; from: string; to: string[]; kind: string; subject: string; thread: string; project: string | null;
  /** the project key the sender stamped (its CLEO id, else its normalized git origin): how mail from another checkout or a paired host's own folder joins this ledger (T219, T543) */
  project_key: string | null;
  body: string | null; body_withheld?: string; recipients: LedgerRecipient[]; forwarded_by?: string[];
}
export interface LedgerPage { project: string; lead: string | null; messages: LedgerItem[]; next_cursor: string; has_more: boolean }
interface Frame { v: 1; epoch: string; project: string; position: string; end: string }

const roleOf = (node: MbxNode, address: string) => {
  const [name, host] = address.split("@");
  return host === node.host ? registeredIdentity(node.store, name)?.role ?? null : null;
};

/** SQL condition (and parameters) for "a message of this project": stamped with meta.project, stamped with this project's
 *  key (its CLEO id, T543, or the git origin that mail written before that was stamped with, T219) from another checkout or a
 *  paired host's own folder, or sent by / delivered to an identity associated with the project. */
function ledgerWhere(node: { store: Pick<Store, "db">; host: string }, project: string): { sql: string; args: string[] } {
  const members = [...projectIdentities(node.store, project)];
  const addrs = members.map((n) => `${n}@${node.host}`);
  const inList = (xs: string[]) => (xs.length ? xs.map(() => "?").join(",") : "NULL");
  const id = resolveProject(project);
  const keys = [...new Set([id.cleoId, id.gitKey].filter((k): k is string => !!k))];
  return { sql: `(json_extract(envelope,'$.meta.project')=?${keys.length ? ` OR json_extract(envelope,'$.meta.project_key') IN (${inList(keys)})` : ""} OR from_addr IN (${inList(addrs)})
      OR id IN (SELECT msg_id FROM deliveries WHERE agent IN (${inList(members)})))`, args: [project, ...keys, ...addrs, ...members] };
}
function ledgerIds(node: MbxNode, project: string, after: string, upTo: string, limit: number, caller: string): string[] {
  const w = ledgerWhere(node, project);
  // T493: mail that was delivered to a project mailbox is private to that mailbox's lead and to whoever sent it. Its subject, sender,
  // recipients and kind are not ledger metadata for the other members, so it is left out HERE, before LIMIT and the cursor are worked out,
  // not blanked afterwards (a body-only blank would still show that it exists, and who it was for).
  const mine = node.readableSlots(caller);
  const hidden = `AND (NOT EXISTS (SELECT 1 FROM deliveries x WHERE x.msg_id=messages.id AND x.agent GLOB '${SLOT_GLOB}')
    OR from_addr=? OR EXISTS (SELECT 1 FROM deliveries x WHERE x.msg_id=messages.id AND x.agent IN (${mine.length ? mine.map(() => "?").join(",") : "NULL"})))`;
  return (node.store.db.prepare(`SELECT id FROM messages WHERE id>? AND id<=? AND ${w.sql} ${hidden} ORDER BY id LIMIT ?`)
    .all(after, upTo, ...w.args, `${caller}@${node.host}`, ...mine, limit) as { id: string }[]).map((r) => r.id);
}
/** Is `id` a message of `project`'s ledger? */
export function inLedger(node: { store: Pick<Store, "db">; host: string }, project: string, id: string): boolean {
  const w = ledgerWhere(node, project);
  return !!node.store.db.prepare(`SELECT 1 FROM messages WHERE id=? AND ${w.sql}`).get(id, ...w.args);
}

/** Check a whole pending mailbox against the same ledger as inLedger, including archived unacked copies.
 * NOT EXISTS counts a missing message or an unknown (SQL NULL) membership as outside. */
export function countOutsideLedger(node: { store: Pick<Store, "db">; host: string }, project: string, agent: string): number {
  const w = ledgerWhere(node, project);
  const row = node.store.db.prepare(`SELECT COUNT(*) AS outside FROM deliveries AS pending
    WHERE pending.agent=? AND pending.state<>'acked'
      AND NOT EXISTS (SELECT 1 FROM messages WHERE id=pending.msg_id AND ${w.sql})`).get(agent, ...w.args);
  return Number(row!.outside);
}

// ---- T970: the office, newest first --------------------------------------------------------------

export interface OfficeItem { id: string; from: string; kind: string; ts: string; needs_reply: boolean; source: string; copy: boolean }
export interface OfficeView { project: string; office: string; messages: OfficeItem[] }

/**
 * The unacked mail of `project`'s office, newest first, metadata only: no subject, no body. Read-only: nothing is marked read
 * or acked. Only the project's lead, inside its own held lease (readableSlots), may list it. `copy` marks a forwarded or
 * owner-transferred copy; a direct or routed (sent to an alias) copy, or one of unknown source, is an original. Bounded: the inbox page (messages_page) and LIMIT.
 */
export function officeView(node: MbxNode, caller: string, project: string, limit = 20): OfficeView {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) fail("USAGE_ERROR", "limit must be between 1 and 100");
  const box = projectMailboxByKey(node.store, resolveProject(project).key);
  if (!box || !node.readableSlots(caller).includes(box.slot)) fail("NOT_LEAD", `only the lead of ${project}, in its own session, can list its office`);
  const messages = node.inbox(box!.slot, { newest: true, limit }).map((m): OfficeItem => {
    const source = m.source ?? "unknown";
    return { id: m.id, from: m.from_addr, kind: m.kind, ts: m.ts, needs_reply: (JSON.parse(m.envelope) as Envelope).needs_reply === true, source, copy: isImportedSource(source) };
  });
  return { project, office: projectLabel(box!), messages };
}
/** One office line: id, time, sender, kind, needs-reply, and the copy's source when it is not an original. */
export const officeLine = (m: OfficeItem): string =>
  `${m.id}  ${m.ts.slice(0, 19)}Z  ${m.from}  [${m.kind}]${m.needs_reply ? " needs-reply" : ""}${m.copy ? `  (${m.source} copy)` : ""}`;

/** The project ledger for `caller` working in `project`. Bodies: the caller's own mail, or everything for the lead. */
export function ledgerPage(node: MbxNode, caller: string, project: string, o: { cursor?: string; limit?: number } = {}): LedgerPage {
  const limit = o.limit ?? 20;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) fail("CURSOR_INVALID", "Ledger bounds are invalid");
  const epoch = node.store.get("replay:epoch") ?? fail("CURSOR_EXPIRED", "Store generation is unavailable");
  const max = (node.store.db.prepare("SELECT COALESCE(MAX(id),'') m FROM messages").get() as { m: string }).m;
  let frame: Frame = { v: 1, epoch: epoch!, project, position: "", end: max };
  if (o.cursor !== undefined) {
    let f: Frame | null = null;
    try {
      if (typeof o.cursor === "string" && o.cursor.length <= 4096 && /^[A-Za-z0-9_-]+$/.test(o.cursor)) {
        const data = Buffer.from(o.cursor, "base64url");
        if (data.toString("base64url") === o.cursor) f = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data)) as Frame;
      }
    } catch { /* invalid below */ }
    if (!f || typeof f !== "object" || Object.keys(f).sort().join(",") !== "end,epoch,position,project,v" || f.v !== 1
      || typeof f.position !== "string" || typeof f.end !== "string" || f.position > f.end) fail("CURSOR_INVALID", "Ledger cursor is invalid");
    if (f!.project !== project) fail("CURSOR_SCOPE_MISMATCH", "Ledger cursor belongs to a different project");
    if (f!.epoch !== epoch) fail("CURSOR_EXPIRED", "Store generation changed; restart from the beginning");
    frame = { ...f! };
    if (frame.position === frame.end) frame.end = max;
  }
  const lead = activeLead(node, project);
  const callerIsLead = !!lead && lead.agent === caller && lead.host === node.host;
  const ids = ledgerIds(node, project, frame.position, frame.end, limit + 1, caller);
  const page = ids.slice(0, limit);
  const now = Date.now(), live = new Map();
  const messages = page.map((id): LedgerItem => {
    const m = node.message(id) as MessageRow;
    const e = JSON.parse(m.envelope) as Envelope;
    const own = node.canSee(m, caller);
    const forwarded = forwardedBy(node, m.id);
    return {
      id: m.id, ts: m.ts, from: m.from_addr, to: addressesHere(node, m.from_addr, e.to), kind: m.kind, subject: m.subject, thread: m.thread, project: e.meta.project ?? null,
      project_key: typeof e.meta.project_key === "string" ? e.meta.project_key : null,
      body: own || callerIsLead ? m.body : null,
      ...(own || callerIsLead ? {} : { body_withheld: "not your mail; the project lead can read it" }),
      recipients: deliveryReceipts(node, m, now, live).map((r) => ({ ...r, role: roleOf(node, r.address) })),
      ...(forwarded.length ? { forwarded_by: forwarded } : {}),
    };
  });
  const done = ids.length <= limit;
  const position = page.length ? page[page.length - 1] : frame.position;
  return { project, lead: lead ? `${lead.agent}@${lead.host}` : null, messages,
    next_cursor: Buffer.from(JSON.stringify({ ...frame, position: done ? frame.end : position })).toString("base64url"), has_more: !done };
}


const forwardKey = (msg: string, to: string) => `forwarded:${msg}:${to}`;
/** Leads who forwarded message `msg` (to anyone). */
export function forwardedBy(node: MbxNode, msg: string): string[] {
  return (node.store.db.prepare("SELECT v FROM kv WHERE k LIKE ?").all(`forwarded:${msg}:%`) as { v: string }[]).map((r) => r.v);
}
/** The lead who forwarded `msg` to `agent`, for that recipient's header. */
export const forwardedTo = (node: MbxNode, msg: string, agent: string): string | null => node.store.get(forwardKey(msg, agent)) ?? null;

/** Lead-only: re-deliver a project message to another local identity, audited. The recipient's policy for it is still
 *  computed from the original sender: forwarding never adds authority. */
export function forwardMessage(node: MbxNode, lead: string, project: string | undefined, id: string, to: string): { id: string; to: string } {
  if (!project) fail("LEAD_REQUIRED", "this session works in no project folder");
  if (!isLead(node, lead, project)) fail("LEAD_REQUIRED", `only the project lead can forward; ${lead}@${node.host} is not the lead of ${project}`);
  const m = node.message(id) ?? fail("NOT_FOUND", `no message ${id}`);
  if (!inLedger(node, project!, m!.id)) fail("NOT_IN_PROJECT", `${m!.id} is not a message of project ${project}`);
  const [name, host] = to.split("@");
  if (host && host !== node.host) fail("LOCAL_ONLY", "forward re-delivers on this host only; use mbx_send for another host");
  const target = node.resolveAlias(name);
  if (!node.knownLocalName(target)) fail("UNKNOWN_RECIPIENT", `"${name}" is not an agent on ${node.host}`);
  node.store.tx(() => {
    node.store.addDelivery(m!.id, target);
    node.store.set(forwardKey(m!.id, target), `${lead}@${node.host}`);
    node.store.audit("message.forwarded", { msg: m!.id, by: `${lead}@${node.host}`, to: `${target}@${node.host}`, project });
  });
  bumpPostToolMarkersForAgent(node.store.db, node.home, target);
  return { id: m!.id, to: `${target}@${node.host}` };
}
