// T841: finished worker personas close themselves. An Orca or cleo worker persona (t14xxx-worker, -reviewer) outlives its task:
// its session ends, its name stays a project member and any mail it never read is surfaced to the lead office (T835/T840) for
// good. Once a member persona has had no holder and no activity for the configured days, and the lead office has already been
// shown everything still unread in it, the daemon closes it through the journaled T595 cutover under the project's signed mode
// (authority "home", like succession): new mail to it is refused with a reason naming the project office, accepted mail and
// history stay, and `agentmbx lead inbox reopen` undoes it; so does the persona's next claim (T842). The same close is the on-demand API a merge sweep calls for one
// persona: agentmbx lead inbox close <persona> --project <dir> --apply.
// Never closed: the owner, project offices, any name a lead record names, a persona with a live or unknown holder (the cutover's
// own liveness boundary), a mailbox in more than one project, and a project whose mode needs the owner (strict or unsigned).
import { mailboxKindKey, parseMailboxKind } from "./node.js";
import { isRetired } from "./identity-cleanup.js";
import { mailboxActivity, protectedLeadNames } from "./identity-cleanup.js";
import { applyCutover, closedKey, planCutover } from "./project-inbox.js";
import { projectKeysOf, projectMailboxByKey } from "./project-mailbox.js";
import { isSlotName } from "./project-slot.js";
import { surfacedKey } from "./stranded.js";
export const PERSONA_CLOSE_DAYS = 14;
const DAYS_KEY = "persona-close-days";
const LAST_RUN_KEY = "persona-close-last-run";
const RUN_EVERY_MS = 3_600_000;
/** Configured idle days before a member persona closes; 0 turns the sweep off. */
export function personaCloseDays(node) {
    const v = Number(node.store.get(DAYS_KEY) ?? PERSONA_CLOSE_DAYS);
    return Number.isFinite(v) && v >= 0 ? v : PERSONA_CLOSE_DAYS;
}
/** One sweep: close idle member personas of projects homed here. Runs at most hourly unless `force`. */
export function closeIdlePersonas(node, now = Date.now(), o = {}) {
    const days = personaCloseDays(node);
    if (!days)
        return [];
    if (!o.force && now - Number(node.store.get(LAST_RUN_KEY) ?? 0) < RUN_EVERY_MS)
        return [];
    node.store.set(LAST_RUN_KEY, String(now));
    const db = node.store.db, cutoff = now - days * 86_400_000;
    const leads = protectedLeadNames(node);
    const names = db.prepare("SELECT DISTINCT name FROM identity_projects ORDER BY name").all().map((r) => r.name);
    const out = [];
    for (const name of names) {
        try {
            if (name === "owner" || isSlotName(name) || leads.has(name) || node.store.get(closedKey(name)) !== undefined)
                continue;
            const keys = projectKeysOf(node.store, name);
            if (keys.length !== 1)
                continue;
            const box = projectMailboxByKey(node.store, keys[0]);
            if (!box || box.home_host !== node.host || !box.folder)
                continue;
            const { stats, last } = mailboxActivity(node, name);
            if (last === null || last > cutoff)
                continue;
            if (Number(stats.unacked)) { // T927: archived but unacked mail still counts here: closing must hide nothing
                // The lead office must already have been shown everything still unread here (T840 digest), so closing hides nothing new.
                const newest = db.prepare("SELECT MAX(msg_id) id FROM deliveries WHERE agent=? AND state<>'acked'").get(name).id;
                const shown = (() => { try {
                    return JSON.parse(node.store.get(surfacedKey(name)) ?? "null")?.newest;
                }
                catch {
                    return undefined;
                } })();
                if (shown !== newest)
                    continue;
            }
            const { plan, decision } = planCutover(node, { project: box.folder, op: "close", source: name, now: new Date(now), inspect: o.inspect });
            if (plan.preview.blocked.length || decision.approval !== "mode")
                continue;
            const r = applyCutover(node, plan, { kind: "home" }, { now: new Date(now), inspect: o.inspect });
            if (r.step !== "finalized")
                continue;
            node.store.audit("persona.closed", { name, project: box.key, unread: Number(stats.unacked), idle_days: Math.floor((now - last) / 86_400_000), cutover: r.id, by: "daemon" });
            out.push({ name, project: box.key, unread: Number(stats.unacked), idle_days: Math.floor((now - last) / 86_400_000), cutover: r.id });
        }
        catch { /* one persona never stops the sweep; the next run retries it */ }
    }
    return out;
}
/**
 * T1162: hand over every ephemeral mailbox whose lease is released, by its holder or by the dead-holder sweep (`only`: just
 * that one, as an explicit release asks). The journaled forward-retire cutover moves its unread mail to its project's mailbox,
 * which the lead reads, with the same message ids and senders, and retires the mailbox; nothing is deleted, and claiming the
 * name brings it back. The cutover's boundaries stand: a mailbox that is held, a session that still runs (its lease can come
 * back), a project whose mode needs the owner, and mail outside the project's ledger leave everything where it is, and the
 * next pass tries again. So does a mailbox of no single project, or of a project without a mailbox on this host.
 *
 * Planning reads outside the write lock. The move, the retirement and the record that the mailbox ended are one transaction
 * per mailbox, and it starts by comparing the stored kind with the one that was planned for: if the lead or the owner changed
 * it meanwhile (made it persistent, gave it another task), or the mailbox did not end up retired, nothing of it is kept.
 * Lists and presence do not wait for any of this: they read the released lease. Returns what was handed over; a second run
 * hands over nothing.
 */
export function settleEphemeral(node, now = Date.now(), o = {}) {
    const db = node.store.db, out = [];
    for (const name of o.only !== undefined ? [o.only] : node.mailboxKinds().keys()) {
        try {
            const stored = node.store.get(mailboxKindKey(name)), kind = parseMailboxKind(stored);
            if (kind?.lifetime !== "ephemeral" || isRetired(node, name))
                continue;
            const lease = db.prepare("SELECT cli, released_at FROM identity_leases WHERE name=?").get(name);
            if (!lease || lease.released_at === null)
                continue; // held, or prepared for a worker that has not started yet
            const keys = projectKeysOf(node.store, name), box = keys.length === 1 ? projectMailboxByKey(node.store, keys[0]) : undefined;
            if (!box || box.home_host !== node.host || !box.folder)
                continue;
            // What presence still posts for an ended worker; retiring removes the rows it is read from.
            const projectIds = db.prepare("SELECT DISTINCT project_key FROM identity_projects WHERE name=? AND project_key IS NOT NULL ORDER BY project_key").all(name).map((r) => r.project_key);
            const { plan, decision } = planCutover(node, { project: box.folder, op: "forward-retire", source: name, dest: box.slot, now: new Date(now), inspect: o.inspect });
            if (plan.preview.blocked.length || decision.approval !== "mode")
                continue;
            const moved = node.store.tx(() => {
                if (node.store.get(mailboxKindKey(name)) !== stored)
                    return null; // changed since it was planned: not this pass's to end
                const r = applyCutover(node, plan, { kind: "home" }, { now: new Date(now), inspect: o.inspect });
                if (r.step !== "finalized" || !isRetired(node, name))
                    throw new Error("not handed over"); // rolls the cutover back; caught below
                node.store.set(mailboxKindKey(name), JSON.stringify({ ...kind, ended: { at: new Date(now).toISOString(), harness: lease.cli, project_ids: projectIds } }));
                node.store.audit("mailbox.ephemeral.ended", { name, task: kind.task, moved: r.moved.length, to: box.slot, cutover: r.id });
                return r.moved.length;
            });
            if (moved !== null)
                out.push({ name, moved });
        }
        catch { /* one mailbox never stops the pass; the next one retries it */ }
    }
    return out;
}
