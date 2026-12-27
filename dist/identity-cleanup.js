// Mailbox cleanup (T209, v0.5.2 R6). Older versions minted names on their own (`-mcp-<hash>`, `-<10 hex>`, `-<pid>`), so a
// busy host collected hundreds of mailboxes nobody will hold again. `prune` retires the ones that are provably dead weight;
// `forward` moves one mailbox's unread mail to another with the owner's signature. Neither ever deletes a message.
import { createHash, randomUUID } from "node:crypto";
import { z } from "./vendor/zod.js";
import { canonical, fingerprint, verifyData } from "./crypto.js";
import { NAME_RE } from "./envelope.js";
import { countOutsideLedger, inLedger } from "./project-ledger.js";
import { leadingReaders, projectKeysOf, projectLabel, projectMailboxByKey } from "./project-mailbox.js";
import { isSlotName, notSlot } from "./project-slot.js";
import { identityAvailability, activityKey, parseActivity } from "./identity-availability.js";
import { hasHeldIdentity, inspectLeaseProcess } from "./identity-leases.js";
import { bumpPostToolMarkersForAgent } from "./posttool.js";
import { AUTO_NAME_RE, registeredIdentity } from "./registry.js";
import { DatabaseSync } from "node:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveProject } from "./project-key.js";
import { ARCHIVED_DELIVERY_SQL, isImportedSource, SCHEMA_VERSION } from "./store.js";
/** Pure candidate assessment shared by the read-only preview and guarded apply. No authority is granted by a preview. */
export function basenameMigrationPlan(node, project, now = Date.now()) {
    const key = resolveProject(project).key, box = projectMailboxByKey(node.store, key);
    const plan = { project, key, source: box?.alias ?? null, target: box?.slot ?? null,
        ids: [], preserved: 0, aliasCorrect: false, reason: null };
    const no = (reason) => ({ ...plan, reason });
    if (!box || !box.alias)
        return no("no allocated project mailbox with a canonical basename alias; designate/setup the project first");
    if (box.home_host !== node.host)
        return no("project mailbox is homed on another host");
    const keys = projectKeysOf(node.store, box.alias);
    if (keys.length !== 1 || keys[0] !== key)
        return no("legacy basename has missing, ambiguous or other-project membership");
    if (node.store.db.prepare("SELECT 1 FROM kv WHERE k=?").get(`identity-conflict:${box.alias}`))
        return no("legacy ownership requires owner recovery");
    const held = heldReason(node, box.alias, now);
    if (held)
        return no(`legacy basename is ${held}`);
    const alias = node.store.db.prepare("SELECT v FROM kv WHERE k=?").get(`alias:${box.alias}`)?.v;
    if (typeof alias === "string" && isSlotName(alias) && alias !== box.slot)
        return no("legacy alias points to another project's mailbox");
    plan.aliasCorrect = alias === box.slot;
    const rows = node.store.db.prepare("SELECT msg_id,state FROM deliveries WHERE agent=? ORDER BY msg_id").all(box.alias);
    for (const row of rows) {
        if (row.state === "read" || row.state === "acked") {
            plan.preserved++;
            continue;
        }
        if (!["queued", "delivered", "notified"].includes(row.state))
            return no("legacy mailbox has an unsupported delivery state");
        if (!inLedger(node, box.key, row.msg_id))
            return no("legacy pending mail is outside the project's ledger");
        plan.ids.push(row.msg_id);
    }
    return plan;
}
/** Existing-store read snapshot: never construct MbxNode, initialize keys, repair schema or allocate a slot. */
export function readBasenameMigrationPlan(home, project) {
    const path = join(home, "mbx.db");
    if (!existsSync(path))
        throw new Error("mailbox is not initialized; run setup before previewing migration");
    const config = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
    if (typeof config.host !== "string" || !NAME_RE.test(config.host))
        throw new Error("mailbox host configuration is invalid");
    const db = new DatabaseSync(path, { readOnly: true });
    try {
        db.exec("PRAGMA busy_timeout=5000; PRAGMA query_only=ON; BEGIN");
        if (Number(db.prepare("PRAGMA user_version").get().user_version) !== SCHEMA_VERSION)
            throw new Error("mailbox schema is not compatible with this preview; update/setup first");
        return basenameMigrationPlan({ store: { db }, host: config.host }, project);
    }
    finally {
        db.close();
    }
}
/** Lead-only migration under its existing write lease; use the shared mover, never bootstrap a second route. */
export function migrateBasename(node, caller, project, now = new Date()) {
    const result = node.store.tx(() => {
        const plan = basenameMigrationPlan(node, project, now.getTime());
        if (plan.reason || !plan.source || !plan.target)
            throw new Error(plan.reason ?? "legacy basename is not eligible");
        const auth = authorizeLeadForward(node, caller, plan.source, plan.target, now);
        if (!auth.ok || auth.project !== plan.key)
            throw new Error(auth.ok ? "lead authority is for another project" : auth.reason);
        const moved = plan.aliasCorrect && !plan.ids.length ? { moved: 0, ids: [] }
            : moveUnread(node, plan.source, plan.target, { authority: "lead", project: auth.project,
                lead: { agent: caller, record: auth.record }, basenameMigration: true });
        return { source: plan.source, target: plan.target, project: plan.key, ...moved, preserved: plan.preserved };
    });
    if (result.moved)
        bumpPostToolMarkersForAgent(node.store.db, node.home, caller);
    return result;
}
export const retiredKey = (name) => `retired:${name}`;
export const isRetired = (node, name) => node.store.get(retiredKey(name)) !== undefined;
// Lease and project changes need not advance last_activity. Keep the scan's preconditions local to the
// candidate, out of CLI output. A serialized preview cannot authorize an apply in another process.
const pruneChecks = new WeakMap();
function pruneState(node, name, lease, activity) {
    return JSON.stringify([lease, activity, projectKeysOf(node.store, name)]);
}
/**
 * The project mailbox that takes over a dead generated mailbox's unread mail, or the reason it cannot. It needs exactly ONE project
 * binding whose key has an allocated project mailbox homed on this host. Every unread message must also be in that project's ledger:
 * the ledger already includes whatever was delivered to a bound member, so this is implied by the binding and is why nothing newly
 * reaches the lead (it reads the ledger anyway); it stays as an assertion so a later change to the ledger cannot widen what moves.
 */
function projectForwardFor(node, name, unread) {
    const hint = `forward it first (agentmbx identity forward ${name} <to>)`;
    const keys = projectKeysOf(node.store, name);
    if (!keys.length)
        return hint;
    if (keys.length > 1)
        return `bound to ${keys.length} projects: ${hint}`;
    const box = projectMailboxByKey(node.store, keys[0]);
    if (!box || box.home_host !== node.host)
        return `its project has no project mailbox on ${node.host} yet (agentmbx lead set), or ${hint}`;
    const outside = countOutsideLedger(node, box.key, name);
    if (outside)
        return `${outside} of ${unread} unread message(s) are outside the project's ledger: ${hint} with your owner signature`;
    return { slot: box.slot, label: projectLabel(box), unread };
}
/** A mailbox's delivery counts, lease and last activity (deliveries, mail it sent, agents.last_seen, lease heartbeat or release). */
export function mailboxActivity(node, name) {
    const db = node.store.db;
    // T927: unread is actionable (archived copies are retired); unacked keeps every unacked copy, archived or not, for cleanup safety.
    const stats = db.prepare(`SELECT COUNT(*) total, COALESCE(SUM(d.state<>'acked' AND NOT ${ARCHIVED_DELIVERY_SQL}),0) unread, COALESCE(SUM(d.state<>'acked'),0) unacked,
    MAX(d.updated_at) at FROM deliveries d WHERE d.agent=?`).get(name);
    // MAX(id) is answered from the messages_sender(from_addr, id) index alone; ts is read for that one row only.
    const sent = db.prepare("SELECT ts at FROM messages WHERE id=(SELECT MAX(id) FROM messages WHERE from_addr=?)").get(`${name}@${node.host}`)?.at ?? null;
    const seen = db.prepare("SELECT last_seen FROM agents WHERE name=? AND host=?").get(name, node.host)?.last_seen ?? null;
    const lease = db.prepare("SELECT * FROM identity_leases WHERE name=?").get(name);
    const times = [stats.at, sent, seen, lease ? new Date(lease.released_at ?? lease.heartbeat_at).toISOString() : null].filter((t) => !!t).map(t => Date.parse(t)).filter(Number.isFinite);
    return { stats, lease, last: times.length ? Math.max(...times) : null };
}
// Owner records and succession seats both protect lead mail across session changes.
const leadNamesSql = "SELECT json_extract(record,'$.agent') a FROM project_leads UNION ALL SELECT json_extract(record,'$.agent') FROM lead_seats WHERE record IS NOT NULL";
export function protectedLeadNames(node) {
    return new Set(node.store.db.prepare(leadNamesSql).all().map(r => r.a));
}
/**
 * Mailboxes `prune` would retire: names an older version generated (never a chosen or registered one) that no session
 * holds, with no traffic for `days` and a safe destination for any unread mail. Everything else is listed with the reason it is kept.
 */
export function pruneCandidates(node, o = {}) {
    const now = o.now ?? Date.now(), cutoff = now - (o.days ?? 7) * 86_400_000, inspect = o.inspect ?? inspectLeaseProcess;
    const db = node.store.db;
    const names = new Set([
        ...db.prepare("SELECT name FROM agents WHERE host=?").all(node.host).map(r => r.name),
        // T493: a project mailbox slot is never a prune candidate; forwarding into or out of one is T495's, not this path's.
        ...db.prepare(`SELECT DISTINCT agent name FROM deliveries WHERE ${notSlot("agent")}`).all().map(r => r.name),
        ...db.prepare("SELECT name FROM identity_leases").all().map(r => r.name),
    ]);
    const leads = protectedLeadNames(node);
    const retire = [], kept = [];
    for (const name of [...names].sort()) {
        if (isRetired(node, name))
            continue;
        const { stats, lease, last } = mailboxActivity(node, name);
        const row = { name, messages: Number(stats.total), last_activity: last === null ? null : new Date(last).toISOString() };
        const keep = (reason) => kept.push({ ...row, reason });
        if (!AUTO_NAME_RE.test(name)) {
            keep("chosen name");
            continue;
        }
        if (registeredIdentity(node.store, name)) {
            keep("registered");
            continue;
        }
        if (leads.has(name)) {
            keep("project lead");
            continue;
        }
        // T495: unread mail no longer keeps a dead mailbox alive when its project has a mailbox to take it; the rest of the gates still apply.
        let forward;
        if (Number(stats.unacked)) {
            const f = projectForwardFor(node, name, Number(stats.unacked));
            if (typeof f === "string") {
                keep(`${stats.unacked} unread: ${f}`);
                continue;
            }
            forward = f;
        }
        if (last !== null && last > cutoff) {
            keep(`active within ${o.days ?? 7} days`);
            continue;
        }
        const evidence = lease && lease.released_at === null ? inspect(lease.holder_pid) : { alive: null, start: null };
        const activity = node.store.get(activityKey(name));
        const a = identityAvailability({ lease, evidence, activity: parseActivity(activity), now, homes: { codexStore: node.store } });
        if (!a.claimable) {
            keep(a.reason);
            continue;
        }
        const candidate = { ...row, reason: forward ? `generated name, unheld, inactive; its ${forward.unread} unread message(s) go to the project mailbox ${forward.label}` : "generated name, unheld, no unread mail, inactive", ...(forward ? { forward } : {}) };
        pruneChecks.set(candidate, pruneState(node, name, lease, activity));
        retire.push(candidate);
    }
    return { retire, kept };
}
/**
 * Retire a mailbox: it leaves listings, routing and suggestions, and its stale bindings and name memories go. Its messages
 * and delivery history stay (replay and audit still see them); claiming the name later brings it back.
 */
export function retireMailbox(node, name, by) {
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
/**
 * Apply a prune: each row's unread mail moves to its project mailbox and the mailbox is retired, in one transaction per mailbox.
 * Authority is the user running `--apply`, exactly like retiring today; only a generated, unheld, inactive name's mail moves, and only
 * into its own project's mailbox.
 */
export function applyPrune(node, rows, by) {
    let forwarded = 0;
    for (const r of rows)
        node.store.tx(() => {
            // Another process can deliver, claim or rebind a name after the scan. Check again under the write lock
            // before touching either mailbox. A retry rescans and skips any earlier, already retired rows.
            const { stats, last, lease } = mailboxActivity(node, r.name);
            const current = r.forward && projectForwardFor(node, r.name, Number(stats.unacked));
            if (!AUTO_NAME_RE.test(r.name) || isRetired(node, r.name) || registeredIdentity(node.store, r.name)
                || node.store.db.prepare(`SELECT 1 FROM (${leadNamesSql}) WHERE a=? LIMIT 1`).get(r.name)
                || Number(stats.total) !== r.messages || Number(stats.unacked) !== (r.forward?.unread ?? 0)
                || (last === null ? null : new Date(last).toISOString()) !== r.last_activity
                || pruneChecks.get(r) !== pruneState(node, r.name, lease, node.store.get(activityKey(r.name)))
                || typeof current === "string" || current?.slot !== r.forward?.slot) {
                throw new Error(`Mailbox ${r.name} changed after the prune scan. Rerun agentmbx identity prune to refresh the plan.`);
            }
            if (r.forward)
                forwarded += moveUnread(node, r.name, r.forward.slot, { authority: "prune", project: projectKeysOf(node.store, r.name)[0] }).moved;
            retireMailbox(node, r.name, by);
        });
    return { retired: rows.length, forwarded };
}
/** Un-retire a name that a session explicitly claims or registers again. */
export function reviveMailbox(node, name) {
    if (isRetired(node, name))
        node.store.db.prepare("DELETE FROM kv WHERE k=?").run(retiredKey(name));
}
// ---- owner-signed forward --------------------------------------------------------------------------------------------
const forwardSchema = z.object({ v: z.literal(1), type: z.literal("identity-forward"), id: z.string().uuid(), owner_fp: z.string(), host: z.string(),
    host_fp: z.string(), from: z.string().regex(NAME_RE), to: z.string().regex(NAME_RE), unread: z.number().int().nonnegative(),
    issued_at: z.number().int(), expires_at: z.number().int() }).strict();
/** Why a live session holds `name` (so its mail is not ours to move), or null when it is free to forward from. */
function heldReason(node, name, now = Date.now()) {
    const lease = node.store.db.prepare("SELECT * FROM identity_leases WHERE name=?").get(name);
    if (!lease || lease.released_at !== null)
        return null;
    const codexStore = { get: (k) => node.store.db.prepare("SELECT v FROM kv WHERE k=?").get(k)?.v };
    const a = identityAvailability({ lease, evidence: inspectLeaseProcess(lease.holder_pid), activity: null, now, homes: { codexStore } });
    return a.claimable ? null : a.reason;
}
/** What the owner signs to move `from`'s unread mail to `to` (and route `from` to `to` from then on). */
export function buildForward(node, from, to, now = Date.now()) {
    const owner = node.ownerPub;
    if (!owner)
        throw new Error("identity forward requires a local owner key (agentmbx owner init)");
    if (from === to)
        throw new Error("forward needs two different mailboxes");
    if (isSlotName(from) || isSlotName(to))
        throw new Error("a project mailbox cannot be a forward source or target here: project mail is handled by the project lead (T495)");
    const heldBy = heldReason(node, from, now);
    if (heldBy)
        throw new Error(`${from} is ${heldBy}: its session should rename itself (mbx_whoami) instead`);
    if (!node.knownLocalName(to))
        throw new Error(`${to} is not a mailbox on ${node.host}`);
    const unread = Number(node.store.db.prepare("SELECT COUNT(*) n FROM deliveries WHERE agent=? AND state<>'acked'").get(from).n);
    return forwardSchema.parse({ v: 1, type: "identity-forward", id: randomUUID(), owner_fp: fingerprint(owner), host: node.host, host_fp: fingerprint(node.key.publicKey),
        from, to, unread, issued_at: now, expires_at: now + 5 * 60_000 });
}
/**
 * Move `from`'s unread deliveries to `to` (acked history stays, the SAME message ids are re-delivered, nothing is re-signed) and
 * route `from` to `to` from then on. A project mailbox is never aliased to a persona: later project mail must keep going to the
 * project mailbox. The one place that moves unread mail, whoever authorised it; the caller proves the authority and runs this inside
 * its own transaction. Returns the moved ids so the caller can say what moved.
 *
 * T913: every moved copy is recorded as imported backlog (`owner-transferred` under the owner's authority, else `forwarded`) with
 * the mailbox it originally came from, so it never wakes the target or counts as new work, and stays listed, searchable and
 * readable in its own state. A copy the target already had keeps the target's state and source, and is counted as deduplicated.
 * Nothing is acked and no state is reset. The audit row counts and hashes every id, so a backlog of any size is attributable.
 */
export function moveUnread(node, from, to, o) {
    const pending = node.store.db.prepare("SELECT msg_id,state,updated_at,note FROM deliveries WHERE agent=? AND "
        + (o.basenameMigration ? "state IN ('queued','delivered','notified') ORDER BY msg_id" : "state<>'acked' ORDER BY msg_id")).all(from);
    const source = o.authority === "owner" ? "owner-transferred" : "forwarded", at = new Date().toISOString();
    let deduplicated = 0;
    for (const row of pending) {
        const existing = node.store.db.prepare("SELECT state FROM deliveries WHERE msg_id=? AND agent=?").get(row.msg_id, to);
        if (existing)
            deduplicated += 1;
        else {
            // A copy already imported into `from` keeps the mailbox it first came from.
            const prior = node.store.deliverySource(row.msg_id, from);
            node.store.db.prepare("INSERT INTO deliveries (msg_id,agent,state,updated_at,note) VALUES (?,?,?,?,?)").run(row.msg_id, to, row.state, row.updated_at, row.note);
            node.store.setDeliverySource(row.msg_id, to, source, prior && isImportedSource(prior.source) && prior.origin ? prior.origin : from, at);
        }
        node.store.db.prepare("DELETE FROM deliveries WHERE msg_id=? AND agent=?").run(row.msg_id, from);
        node.store.db.prepare("DELETE FROM delivery_sources WHERE msg_id=? AND agent=?").run(row.msg_id, from);
        node.store.db.prepare("DELETE FROM delivery_archive WHERE msg_id=? AND agent=?").run(row.msg_id, from); // T927: the moved copy is live work for `to`
        if (o.basenameMigration)
            node.store.audit("identity.basename_migrated", { msg: row.msg_id, from, to, project: o.project,
                authority: o.authority, lead_record: o.lead?.record, by: o.lead?.agent,
                outcome: existing ? "deduplicated" : "moved", source_state: row.state, target_state: existing?.state ?? row.state });
    }
    if (!isSlotName(from) && o.route !== false)
        node.store.set(`alias:${from}`, to);
    const ids = pending.map((r) => r.msg_id);
    node.store.audit("identity.forward", { from, to, moved: pending.length, deduplicated, source, authority: o.authority, ...(o.project ? { project: o.project } : {}),
        ...(o.lead ? { lead: `${o.lead.agent}@${node.host}`, lead_record: o.lead.record } : {}), ...o.extra,
        ids: ids.slice(0, 50), ids_count: ids.length, ids_sha256: createHash("sha256").update(ids.join("\n")).digest("hex") });
    return { moved: pending.length, ids, deduplicated };
}
/** Apply an owner-signed forward: unread mail moves (acked history stays), and `from` routes to `to` from now on. */
export function applyForward(node, approval, now = Date.now()) {
    const payload = forwardSchema.parse(approval.payload), owner = node.ownerPub;
    if (isSlotName(payload.from) || isSlotName(payload.to))
        throw new Error("a project mailbox cannot be a forward source or target here: project mail is handled by the project lead (T495)");
    if (!owner || fingerprint(owner) !== payload.owner_fp || !verifyData(owner, canonical(payload), approval.sig))
        throw new Error("invalid owner forward signature");
    if (payload.host !== node.host || payload.host_fp !== fingerprint(node.key.publicKey))
        throw new Error("owner forward approval names another host");
    if (payload.issued_at > now || payload.expires_at <= now)
        throw new Error("owner forward approval expired");
    const result = node.store.tx(() => {
        if (node.store.get(`forward-used:${payload.id}`))
            throw new Error("owner forward approval was already used");
        node.store.set(`forward-used:${payload.id}`, String(now));
        const { moved } = moveUnread(node, payload.from, payload.to, { authority: "owner", extra: { owner_fp: payload.owner_fp, approval: payload.id } });
        return { moved };
    });
    // T342: unread mail moved to payload.to; its claude sessions' hooks must notice (review medium 2).
    bumpPostToolMarkersForAgent(node.store.db, node.home, payload.to);
    return result;
}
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
export function authorizeLeadForward(node, caller, from, to, now = new Date()) {
    const no = (reason) => ({ ok: false, reason });
    if (!hasHeldIdentity(node.store, caller))
        return no("this is not running inside the caller's own session lease");
    if (from === to)
        return no("forward needs two different mailboxes");
    if (isSlotName(from) && isSlotName(to))
        return no("a project mailbox cannot be forwarded to another project mailbox");
    const led = leadingReaders(node, caller, now);
    if (!led.length)
        return no(`${caller} is not the current lead of any project on ${node.host}`);
    const inProject = (name, key) => { const keys = projectKeysOf(node.store, name); return keys.length === 1 && keys[0] === key; };
    const project = led.find((r) => inProject(from, r.mailbox.key) && inProject(to, r.mailbox.key));
    if (!project)
        return no(`${from} and ${to} are not both mailboxes of one project that ${caller} leads`);
    if (!isSlotName(to) && !node.knownLocalName(to))
        return no(`${to} is not a mailbox on ${node.host}`);
    const heldBy = heldReason(node, from, now.getTime());
    if (heldBy)
        return no(`${from} is ${heldBy}`);
    return { ok: true, project: project.mailbox.key, label: projectLabel(project.mailbox), record: project.lead.id };
}
/**
 * The project lead moves unread mail between mailboxes of its own project. The authority is re-checked inside the transaction that
 * moves the mail, so a lead replaced, revoked or expired between the check and the move moves nothing. A refusal is audited
 * (`identity.forward_refused`) and returned, never thrown: the caller then asks for the owner's signature instead.
 */
export function leadForward(node, caller, from, to, now = new Date()) {
    const result = node.store.tx(() => {
        const auth = authorizeLeadForward(node, caller, from, to, now);
        if (!auth.ok)
            return auth;
        const moved = moveUnread(node, from, to, { authority: "lead", project: auth.project, lead: { agent: caller, record: auth.record } });
        return { ok: true, ...moved, project: auth.project, label: auth.label };
    });
    if (!result.ok)
        node.store.audit("identity.forward_refused", { by: caller, from, to, reason: result.reason });
    else
        bumpPostToolMarkersForAgent(node.store.db, node.home, to);
    return result;
}
