import { projectKeysOf, projectLabel, projectMailboxByKey, projectMailboxBySlot } from "./project-mailbox.js";
import { mailboxLiveness } from "./receipts.js";
import { coalesceUrgentNotice, sendOnce } from "./lead-escalation.js";
import { effectiveMode, escalationLadder } from "./lead-seat.js";
import { isSlotName, SLOT_GLOB } from "./project-slot.js";
export const DEFAULT_RETURN_DAYS = 7;
const SINCE_KEY = "stranded-return-since";
const NOTICE_FROM = "mbx";
/** Mailboxes created here only by mail from paired hosts that know the name themselves: never held, registered or
 *  aliased here, and every unacked message came from a host where an agent of that name exists. */
export function phantomMailboxes(node) {
    const rows = node.store.db.prepare(`SELECT d.agent name, d.msg_id id, m.origin origin FROM deliveries d JOIN messages m ON m.id=d.msg_id
    WHERE d.state <> 'acked' AND d.agent <> 'owner' ORDER BY d.agent, m.id`).all();
    const by = new Map();
    for (const r of rows)
        by.set(r.name, [...(by.get(r.name) ?? []), r]);
    const out = [];
    for (const [name, msgs] of by) {
        if (node.establishedLocalName(name))
            continue;
        const thereToo = (h) => h !== "local" && !!node.store.db.prepare("SELECT 1 FROM agents WHERE name=? AND host=?").get(name, h);
        if (!msgs.every((m) => thereToo(m.origin)))
            continue;
        out.push({ name, messages: msgs.map((m) => m.id), hosts: [...new Set(msgs.map((m) => m.origin))].sort() });
    }
    return out;
}
/** Retire phantom mailboxes: their copies are marked handled with a note naming where the real recipient got it. */
export function retirePhantoms(node, apply) {
    const found = phantomMailboxes(node);
    if (!apply)
        return found;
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
export function returnDays(node) {
    const v = node.config.stranded_return_days;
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
export function returnNeverClaimed(node, now = Date.now(), days = returnDays(node)) {
    if (!days)
        return [];
    let since = node.store.get(SINCE_KEY);
    if (!since) {
        since = new Date(now).toISOString();
        node.store.set(SINCE_KEY, since);
    }
    const cutoff = new Date(now - days * 86_400_000).toISOString();
    const rows = node.store.db.prepare(`SELECT d.agent mailbox, m.id id, m.from_addr sender, m.subject subject, m.thread thread, m.envelope envelope
    FROM deliveries d JOIN messages m ON m.id=d.msg_id
    WHERE d.state <> 'acked' AND d.agent <> 'owner' AND m.received_at >= ? AND m.received_at <= ?
      AND NOT EXISTS (SELECT 1 FROM identity_leases l WHERE l.name=d.agent)`).all(since, cutoff);
    const out = [];
    for (const r of rows) {
        if (node.establishedLocalName(r.mailbox))
            continue; // a real mailbox, even without a lease: its owner reads it
        const marker = `returned:${r.id}:${r.mailbox}`;
        if (node.store.get(marker)) {
            node.store.setDelivery(r.id, r.mailbox, "acked", `returned to sender after ${days} days (mailbox never established)`);
            continue;
        }
        const [sname] = r.sender.split("@");
        if (sname === NOTICE_FROM || sname === "owner" || sname === r.mailbox) {
            node.store.setDelivery(r.id, r.mailbox, "acked", "stranded: no sender to return it to");
            continue;
        }
        const e = JSON.parse(r.envelope);
        node.store.set(marker, new Date(now).toISOString()); // before the notice: at most one notice per copy
        try {
            node.send({ from: NOTICE_FROM, to: [r.sender], kind: "alert", subject: `Returned unread: ${r.subject}`.slice(0, 200), reply_to: r.id, thread: r.thread,
                body: `Your message ${r.id} to ${r.mailbox}@${node.host} was returned after ${days} days: there is no agent named ${r.mailbox} on ${node.host}, so nobody will read it there. `
                    + `Check the name with mbx_agents and send it again to the right recipient. Original recipients: ${e.to.join(", ")}.` });
        }
        catch {
            node.store.db.prepare("DELETE FROM kv WHERE k=?").run(marker);
            continue;
        } // not sent (unpaired host): stays stranded; doctor lists it
        node.store.setDelivery(r.id, r.mailbox, "acked", `returned to sender after ${days} days (mailbox never established)`);
        node.store.audit("mailbox.returned", { msg: r.id, mailbox: r.mailbox, sender: r.sender, days });
        out.push({ id: r.id, mailbox: r.mailbox, sender: r.sender });
    }
    return out;
}
const escalatedKey = (id, mailbox) => `escalated:${id}:${mailbox}`;
/** Escalate unacked urgent copies (T491) in established local mailboxes with no live holder: one desktop
 *  notice to the owner per copy, exactly once (a kv marker written before the notice). `notify` is injected
 *  so tests capture the notice and the daemon passes notifyDesktop; without it the marker and audit row
 *  still record the escalation. Returns the copies escalated by this pass. */
export function escalateUnheldMail(node, now = Date.now(), notify) {
    const rows = node.store.db.prepare(`SELECT d.agent mailbox, m.id id, m.from_addr sender, m.subject subject, m.kind kind, m.envelope envelope
    FROM deliveries d JOIN messages m ON m.id=d.msg_id WHERE d.state <> 'acked' AND d.agent <> 'owner' ORDER BY m.id`).all();
    const out = [];
    const live = new Map();
    for (const r of rows) {
        if (!node.establishedLocalName(r.mailbox))
            continue; // phantoms and never-claimed names have their own paths
        if (!live.has(r.mailbox))
            live.set(r.mailbox, mailboxLiveness(node, r.mailbox, now).live);
        if (live.get(r.mailbox))
            continue;
        const urgent = r.kind === "alert" || JSON.parse(r.envelope).needs_reply === true;
        if (!urgent)
            continue;
        if (node.store.get(escalatedKey(r.id, r.mailbox)))
            continue;
        if (surfacedHold(node, r.id, r.mailbox, now))
            continue; // T835: the project's live lead has it; the owner hears only if it is still unacked later
        const why = r.kind === "alert" ? "alert" : "needs-reply";
        node.store.set(escalatedKey(r.id, r.mailbox), new Date(now).toISOString()); // before the notice: at most one per copy
        // T493: a project mailbox has no holder to claim; its reader is the project's lead, so the remedy is the lead's, not "claim pm-...".
        const project = projectMailboxBySlot(node.store, r.mailbox);
        // T596: urgent office copies share the project's escalation episode: the first one reaches the owner, a pile-up coalesces
        // (counted on the episode, reported at its owner rung). Every copy still gets its exactly-once marker and audit row.
        const coalesced = !!project && !coalesceUrgentNotice(node, project.key, now);
        if (!coalesced)
            notify?.("AgentMBX: urgent mail with no live holder", project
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
export function escalatedCount(node, mailbox) {
    return node.store.db.prepare("SELECT COUNT(*) c FROM kv WHERE k LIKE ?").get(`escalated:%:${mailbox}`).c;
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
const surfacedKey = (mailbox) => `stranded-surfaced:${mailbox}`;
const heldKey = (id, mailbox) => `surfaced-hold:${id}:${mailbox}`;
/** True while a T835 digest holds this copy's owner notice. */
export function surfacedHold(node, id, mailbox, now) {
    const until = Number(node.store.get(heldKey(id, mailbox)) ?? 0);
    return now < until;
}
export function surfaceStrandedToLead(node, now = Date.now(), o = {}) {
    const rows = node.store.db.prepare(`SELECT d.agent mailbox, m.id id, m.from_addr sender, m.subject subject, m.kind kind, m.ts ts,
      json_extract(m.envelope, '$.needs_reply') needs_reply, json_extract(m.envelope, '$.meta.origin')='external' outside,
      (SELECT group_concat(x.agent) FROM deliveries x WHERE x.msg_id=m.id AND x.agent GLOB '${SLOT_GLOB}') slots
    FROM deliveries d JOIN messages m ON m.id=d.msg_id WHERE d.state <> 'acked' AND d.agent <> 'owner' AND d.agent NOT GLOB '${SLOT_GLOB}' ORDER BY d.agent, m.id`).all();
    const by = new Map();
    for (const r of rows) {
        const list = by.get(r.mailbox);
        if (list)
            list.push(r);
        else
            by.set(r.mailbox, [r]);
    }
    const out = [];
    for (const [mailbox, msgs] of by) {
        try {
            const done = surfaceOne(node, mailbox, msgs, now, o);
            if (done)
                out.push(done);
        }
        catch { /* one mailbox never stops the pass; the next minute retries it */ }
    }
    return out;
}
function surfaceOne(node, mailbox, msgs, now, o) {
    if (isSlotName(mailbox) || !node.establishedLocalName(mailbox))
        return null;
    const keys = projectKeysOf(node.store, mailbox);
    if (keys.length !== 1)
        return null; // no project, or several: no single lead to hand it to
    const box = projectMailboxByKey(node.store, keys[0]);
    if (!box || box.home_host !== node.host)
        return null;
    const mode = effectiveMode(node, box.key);
    if (!mode.authorized || (mode.mode !== "balanced" && mode.mode !== "yolo"))
        return null; // strict or unsigned: today's path
    const ladder = escalationLadder(node, box.key);
    if (!(now - Date.parse(msgs[0].ts) >= ladder.reassign_s * 1000))
        return null;
    const newest = msgs[msgs.length - 1].id;
    const last = (() => { try {
        return JSON.parse(node.store.get(surfacedKey(mailbox)) ?? "null");
    }
    catch {
        return null;
    } })();
    if (last && (last.newest === newest || now - last.at < ladder.reassign_s * 1000))
        return null;
    const holder = mailboxLiveness(node, mailbox, now, o);
    if (holder.live)
        return null;
    if (!mailboxLiveness(node, box.slot, now, o).live)
        return null; // no live lead: the owner notice stays the remedy
    const urgentOf = (m) => m.kind === "alert" || m.needs_reply === 1;
    const urgent = msgs.filter(urgentOf);
    const label = projectLabel(box);
    const line = (m) => {
        const otherOffice = !!m.slots && m.slots.split(",").some((s) => s !== box.slot);
        const what = m.outside ? "[outside content: open it with mbx_read]" : otherOffice ? "[another project office's mail: withheld]"
            : `from ${m.sender}: ${m.subject.replace(/\s+/g, " ").slice(0, 120)}`;
        return `- ${m.id} ${m.ts}${urgentOf(m) ? " [urgent]" : ""} ${what}`;
    };
    const body = [
        `${mailbox}@${node.host} is a member of project ${label} and has no live holder (${holder.detail}).`,
        `${msgs.length} message(s) wait unacked there (${urgent.length} urgent), the oldest since ${msgs[0].ts}.`,
        `As the project lead you can read each one (mbx_project, mbx_read) and re-deliver it to a live member (mbx_forward {id, to}), or move the whole mailbox (agentmbx lead inbox forward-retire ${mailbox} --to <agent> --project <dir>).`,
        `Nothing was moved or acked; each message keeps its own sender's policy.${urgent.length ? ` If the urgent ones are still unacked in ${ladder.owner_s} s, the owner is notified.` : ""} This digest replaces the previous one and repeats at most every ${ladder.reassign_s} s, only when new mail arrives.`,
        ``, `Newest first${msgs.length > SURFACE_LIST_MAX ? ` (${SURFACE_LIST_MAX} of ${msgs.length})` : ""}:`,
        ...[...msgs].reverse().slice(0, SURFACE_LIST_MAX).map(line),
    ].join("\n");
    let digest;
    try {
        digest = node.send({ from: "mbx", to: [box.slot], kind: urgent.length ? "request" : "status", ...(urgent.length ? { needs_reply: true } : {}),
            subject: `${msgs.length} unread in ${mailbox} (no live holder): for the ${label} lead`, body }, undefined, undefined, undefined, undefined, { key: `stranded-surface:${mailbox}:${newest}` }).envelope.id;
    }
    catch (e) {
        if (e.code !== "IDEMPOTENT_DUPLICATE")
            throw e;
        digest = last?.digest ?? "";
    }
    node.store.tx(() => {
        node.store.set(surfacedKey(mailbox), JSON.stringify({ newest, at: now, digest }));
        const until = String(now + ladder.owner_s * 1000);
        for (const m of urgent)
            node.store.set(heldKey(m.id, mailbox), until);
        node.store.audit("mailbox.surfaced", { mailbox, project: box.key, office: box.slot, unread: msgs.length, urgent: urgent.length, newest, digest, mode: mode.mode });
    });
    if (last?.digest && last.digest !== digest)
        try {
            node.ack(last.digest, box.slot, "superseded by a newer stranded-mail digest");
        }
        catch { /* already acked or gone */ }
    return { mailbox, office: box.slot, project: box.key, unread: msgs.length, urgent: urgent.length, newest, digest };
}
