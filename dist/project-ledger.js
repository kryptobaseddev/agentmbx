import { activeLead, isLead } from "./lead-record.js";
import { addressesHere } from "./nexus-sender.js";
import { bumpPostToolMarkersForAgent } from "./posttool.js";
import { deliveryReceipts } from "./receipts.js";
import { resolveProject } from "./project-key.js";
import { SLOT_GLOB } from "./project-slot.js";
import { projectIdentities, registeredIdentity } from "./registry.js";
import { projectLabel, projectMailboxByKey } from "./project-mailbox.js";
import { isImportedSource } from "./store.js";
export { LEAD_DEFAULT_TTL_MS, LEAD_MAX_TTL_MS, leadSummary, makeLead, makeLeadRevocation, storeLead, revokeLead, activeLead, isLead, projectLeadView, projectLeadLine, resolveLeadRecipients, } from "./lead-record.js";
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const roleOf = (node, address) => {
    const [name, host] = address.split("@");
    return host === node.host ? registeredIdentity(node.store, name)?.role ?? null : null;
};
/** SQL condition (and parameters) for "a message of this project": stamped with meta.project, stamped with this project's
 *  key (its CLEO id, T543, or the git origin that mail written before that was stamped with, T219) from another checkout or a
 *  paired host's own folder, or sent by / delivered to an identity associated with the project. */
function ledgerWhere(node, project) {
    const members = [...projectIdentities(node.store, project)];
    const addrs = members.map((n) => `${n}@${node.host}`);
    const inList = (xs) => (xs.length ? xs.map(() => "?").join(",") : "NULL");
    const id = resolveProject(project);
    const keys = [...new Set([id.cleoId, id.gitKey].filter((k) => !!k))];
    return { sql: `(json_extract(envelope,'$.meta.project')=?${keys.length ? ` OR json_extract(envelope,'$.meta.project_key') IN (${inList(keys)})` : ""} OR from_addr IN (${inList(addrs)})
      OR id IN (SELECT msg_id FROM deliveries WHERE agent IN (${inList(members)})))`, args: [project, ...keys, ...addrs, ...members] };
}
function ledgerIds(node, project, after, upTo, limit, caller) {
    const w = ledgerWhere(node, project);
    // T493: mail that was delivered to a project mailbox is private to that mailbox's lead and to whoever sent it. Its subject, sender,
    // recipients and kind are not ledger metadata for the other members, so it is left out HERE, before LIMIT and the cursor are worked out,
    // not blanked afterwards (a body-only blank would still show that it exists, and who it was for).
    const mine = node.readableSlots(caller);
    const hidden = `AND (NOT EXISTS (SELECT 1 FROM deliveries x WHERE x.msg_id=messages.id AND x.agent GLOB '${SLOT_GLOB}')
    OR from_addr=? OR EXISTS (SELECT 1 FROM deliveries x WHERE x.msg_id=messages.id AND x.agent IN (${mine.length ? mine.map(() => "?").join(",") : "NULL"})))`;
    return node.store.db.prepare(`SELECT id FROM messages WHERE id>? AND id<=? AND ${w.sql} ${hidden} ORDER BY id LIMIT ?`)
        .all(after, upTo, ...w.args, `${caller}@${node.host}`, ...mine, limit).map((r) => r.id);
}
/** Is `id` a message of `project`'s ledger? */
export function inLedger(node, project, id) {
    const w = ledgerWhere(node, project);
    return !!node.store.db.prepare(`SELECT 1 FROM messages WHERE id=? AND ${w.sql}`).get(id, ...w.args);
}
/** Check a whole pending mailbox against the same ledger as inLedger, including archived unacked copies.
 * NOT EXISTS counts a missing message or an unknown (SQL NULL) membership as outside. */
export function countOutsideLedger(node, project, agent) {
    const w = ledgerWhere(node, project);
    const row = node.store.db.prepare(`SELECT COUNT(*) AS outside FROM deliveries AS pending
    WHERE pending.agent=? AND pending.state<>'acked'
      AND NOT EXISTS (SELECT 1 FROM messages WHERE id=pending.msg_id AND ${w.sql})`).get(agent, ...w.args);
    return Number(row.outside);
}
/**
 * The unacked mail of `project`'s office, newest first, metadata only: no subject, no body. Read-only: nothing is marked read
 * or acked. Only the project's lead, inside its own held lease (readableSlots), may list it. `copy` marks a forwarded or
 * owner-transferred copy; a direct or routed (sent to an alias) copy, or one of unknown source, is an original. Bounded: the inbox page (messages_page) and LIMIT.
 */
export function officeView(node, caller, project, limit = 20) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
        fail("USAGE_ERROR", "limit must be between 1 and 100");
    const box = projectMailboxByKey(node.store, resolveProject(project).key);
    if (!box || !node.readableSlots(caller).includes(box.slot))
        fail("NOT_LEAD", `only the lead of ${project}, in its own session, can list its office`);
    const messages = node.inbox(box.slot, { newest: true, limit }).map((m) => {
        const source = m.source ?? "unknown";
        return { id: m.id, from: m.from_addr, kind: m.kind, ts: m.ts, needs_reply: JSON.parse(m.envelope).needs_reply === true, source, copy: isImportedSource(source) };
    });
    return { project, office: projectLabel(box), messages };
}
/** One office line: id, time, sender, kind, needs-reply, and the copy's source when it is not an original. */
export const officeLine = (m) => `${m.id}  ${m.ts.slice(0, 19)}Z  ${m.from}  [${m.kind}]${m.needs_reply ? " needs-reply" : ""}${m.copy ? `  (${m.source} copy)` : ""}`;
/** The project ledger for `caller` working in `project`. Bodies: the caller's own mail, or everything for the lead. */
export function ledgerPage(node, caller, project, o = {}) {
    const limit = o.limit ?? 20;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
        fail("CURSOR_INVALID", "Ledger bounds are invalid");
    const epoch = node.store.get("replay:epoch") ?? fail("CURSOR_EXPIRED", "Store generation is unavailable");
    const max = node.store.db.prepare("SELECT COALESCE(MAX(id),'') m FROM messages").get().m;
    let frame = { v: 1, epoch: epoch, project, position: "", end: max };
    if (o.cursor !== undefined) {
        let f = null;
        try {
            if (typeof o.cursor === "string" && o.cursor.length <= 4096 && /^[A-Za-z0-9_-]+$/.test(o.cursor)) {
                const data = Buffer.from(o.cursor, "base64url");
                if (data.toString("base64url") === o.cursor)
                    f = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data));
            }
        }
        catch { /* invalid below */ }
        if (!f || typeof f !== "object" || Object.keys(f).sort().join(",") !== "end,epoch,position,project,v" || f.v !== 1
            || typeof f.position !== "string" || typeof f.end !== "string" || f.position > f.end)
            fail("CURSOR_INVALID", "Ledger cursor is invalid");
        if (f.project !== project)
            fail("CURSOR_SCOPE_MISMATCH", "Ledger cursor belongs to a different project");
        if (f.epoch !== epoch)
            fail("CURSOR_EXPIRED", "Store generation changed; restart from the beginning");
        frame = { ...f };
        if (frame.position === frame.end)
            frame.end = max;
    }
    const lead = activeLead(node, project);
    const callerIsLead = !!lead && lead.agent === caller && lead.host === node.host;
    const ids = ledgerIds(node, project, frame.position, frame.end, limit + 1, caller);
    const page = ids.slice(0, limit);
    const now = Date.now(), live = new Map();
    const messages = page.map((id) => {
        const m = node.message(id);
        const e = JSON.parse(m.envelope);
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
const forwardKey = (msg, to) => `forwarded:${msg}:${to}`;
/** Leads who forwarded message `msg` (to anyone). */
export function forwardedBy(node, msg) {
    return node.store.db.prepare("SELECT v FROM kv WHERE k LIKE ?").all(`forwarded:${msg}:%`).map((r) => r.v);
}
/** The lead who forwarded `msg` to `agent`, for that recipient's header. */
export const forwardedTo = (node, msg, agent) => node.store.get(forwardKey(msg, agent)) ?? null;
/** Lead-only: re-deliver a project message to another local identity, audited. The recipient's policy for it is still
 *  computed from the original sender: forwarding never adds authority. */
export function forwardMessage(node, lead, project, id, to) {
    if (!project)
        fail("LEAD_REQUIRED", "this session works in no project folder");
    if (!isLead(node, lead, project))
        fail("LEAD_REQUIRED", `only the project lead can forward; ${lead}@${node.host} is not the lead of ${project}`);
    const m = node.message(id) ?? fail("NOT_FOUND", `no message ${id}`);
    if (!inLedger(node, project, m.id))
        fail("NOT_IN_PROJECT", `${m.id} is not a message of project ${project}`);
    const [name, host] = to.split("@");
    if (host && host !== node.host)
        fail("LOCAL_ONLY", "forward re-delivers on this host only; use mbx_send for another host");
    const target = node.resolveAlias(name);
    if (!node.knownLocalName(target))
        fail("UNKNOWN_RECIPIENT", `"${name}" is not an agent on ${node.host}`);
    node.store.tx(() => {
        node.store.addDelivery(m.id, target);
        node.store.set(forwardKey(m.id, target), `${lead}@${node.host}`);
        node.store.audit("message.forwarded", { msg: m.id, by: `${lead}@${node.host}`, to: `${target}@${node.host}`, project });
    });
    bumpPostToolMarkersForAgent(node.store.db, node.home, target);
    return { id: m.id, to: `${target}@${node.host}` };
}
