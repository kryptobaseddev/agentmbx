import { isStoreBusy } from "./store.js";
import { HOUSEKEEPING_DEFAULTS, withBusyTimeout } from "./housekeeping.js";
export const MAX_RETENTION_DAYS = 36_500;
/** Pruned message ids are remembered this long (T167): the relay keeps an item 14 days and its dedup row 7 more, and a
 *  sender re-pushes until its own deadline (14 days + 1), so a restored relay can hand back mail up to 21 days after it
 *  was accepted. A tombstone younger than this turns that mail into a duplicate instead of a fresh, unacked message. */
export const PRUNED_ID_KEEP_DAYS = 21;
export function retentionDays(value) {
    const n = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1 || n > MAX_RETENTION_DAYS)
        throw Object.assign(new Error(`retention must be a whole number of days from 1 to ${MAX_RETENTION_DAYS}`), { code: "USAGE_ERROR" });
    return n;
}
/** The configured window, or null (the default: retention off, nothing is pruned automatically). */
export const configuredRetention = (config) => {
    const v = config.retention_days;
    return v === undefined || v === null ? null : retentionDays(v);
};
const OLD = "m.received_at < :cutoff";
/** Still held for delivery: an outbox row, or a relay row that is not final (accepted, or waiting for a re-push after a
 *  relay restore, T167). The relay keeps such mail for its own retention (14 days by default), longer than a short local
 *  window, and the sender's deadline and expiry alerts need the message: pruning it would lose that mail silently. */
const HELD = `(EXISTS (SELECT 1 FROM outbox o WHERE o.msg_id=m.id) OR EXISTS (SELECT 1 FROM relay_sent s WHERE s.msg_id=m.id AND s.state IN ('relay-accepted','repush')))`;
const ELIGIBLE = `${OLD}
  AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.msg_id=m.id AND (d.state<>'acked' OR d.updated_at >= :cutoff))
  AND NOT ${HELD}`;
/** Count (dry run) or delete prunable mail in one write transaction; VACUUM afterwards when asked and anything went. */
export function prune(store, days, o = {}) {
    const older_than_days = retentionDays(days), now = o.now ?? Date.now();
    const cutoff = new Date(now - older_than_days * 86_400_000).toISOString(), db = store.db, p = { cutoff };
    const n = (sql, params = p) => Number(db.prepare(sql).get(params).n);
    const count = () => ({
        messages: n(`SELECT count(*) n FROM messages m WHERE ${ELIGIBLE}`),
        deliveries: n(`SELECT count(*) n FROM deliveries WHERE msg_id IN (SELECT m.id FROM messages m WHERE ${ELIGIBLE})`),
        replay_positions: n(`SELECT count(*) n FROM mailbox_visibility WHERE message_id IN (SELECT m.id FROM messages m WHERE ${ELIGIBLE})`),
        kept: {
            unacked: n(`SELECT count(*) n FROM messages m WHERE ${OLD} AND EXISTS (SELECT 1 FROM deliveries d WHERE d.msg_id=m.id AND d.state<>'acked')`),
            outbox: n(`SELECT count(*) n FROM messages m WHERE ${OLD} AND ${HELD}`),
            recent_activity: n(`SELECT count(*) n FROM messages m WHERE ${OLD} AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.msg_id=m.id AND d.state<>'acked')
        AND EXISTS (SELECT 1 FROM deliveries d WHERE d.msg_id=m.id AND d.updated_at >= :cutoff) AND NOT ${HELD}`),
        },
    });
    const base = { older_than_days, cutoff, vacuumed: false };
    if (o.dryRun)
        return { dry_run: true, ...base, ...store.readTx(count) };
    const r = store.tx(() => {
        const at = new Date(now).toISOString(), keep = new Date(now - PRUNED_ID_KEEP_DAYS * 86_400_000).toISOString();
        // tombstones: forget the old ones; adopt mail pruned before pruned_ids existed (its visibility tombstones name it)
        db.prepare("DELETE FROM pruned_ids WHERE pruned_at < ?").run(keep);
        db.prepare("INSERT OR IGNORE INTO pruned_ids (id, pruned_at) SELECT message_id, MIN(pruned_at) FROM mailbox_pruned WHERE pruned_at >= ? GROUP BY message_id").run(keep);
        const c = count();
        if (!c.messages)
            return c;
        db.exec("CREATE TEMP TABLE IF NOT EXISTS prune_ids (id TEXT PRIMARY KEY); DELETE FROM temp.prune_ids");
        db.prepare(`INSERT INTO prune_ids (id) SELECT m.id FROM messages m WHERE ${ELIGIBLE}`).run(p);
        const ids = "(SELECT id FROM temp.prune_ids)";
        db.prepare(`INSERT OR REPLACE INTO pruned_ids (id, pruned_at) SELECT id, ? FROM ${ids}`).run(at);
        db.prepare(`INSERT OR IGNORE INTO mailbox_pruned (mailbox,seq,message_id,pruned_at) SELECT mailbox,seq,message_id,? FROM mailbox_visibility WHERE message_id IN ${ids}`).run(at);
        db.exec(`DELETE FROM mailbox_visibility WHERE message_id IN ${ids}; DELETE FROM deliveries WHERE msg_id IN ${ids};
      INSERT INTO messages_fts(messages_fts,rowid,subject,body) SELECT 'delete',rowid,subject,body FROM messages WHERE id IN ${ids};
      DELETE FROM messages WHERE id IN ${ids}; DROP TABLE temp.prune_ids`);
        store.audit("retention.pruned", { older_than_days, cutoff, messages: c.messages, deliveries: c.deliveries, replay_positions: c.replay_positions });
        return c;
    });
    // VACUUM needs no open transaction; it returns freed pages to the filesystem after a real prune.
    if (o.vacuum && r.messages) {
        db.exec("VACUUM");
        base.vacuumed = true;
    }
    return { dry_run: false, ...base, ...r };
}
/** Online retention for the daemon: the same eligibility as prune(), deleted batchRows messages per write transaction,
 *  stopping at budgetMs or when another writer holds the store. prune() deletes everything in ONE transaction, which on
 *  a store with 80k settled messages holds the writer slot for seconds and starves every hook and send behind it.
 *  No VACUUM: new mail reuses freed pages (agentmbx prune, run by hand, VACUUMs). */
export function pruneBatched(store, days, o = {}) {
    return withBusyTimeout(store.db, o.busyTimeoutMs ?? HOUSEKEEPING_DEFAULTS.busyTimeoutMs, () => pruneBatchedPass(store, days, o));
}
function pruneBatchedPass(store, days, o) {
    const older_than_days = retentionDays(days), now = o.now ?? Date.now(), clock = o.clock ?? Date.now, started = clock();
    const cutoff = new Date(now - older_than_days * 86_400_000).toISOString(), db = store.db;
    const batch = Math.max(1, o.batchRows ?? 500), budget = o.budgetMs ?? 2000;
    const r = { older_than_days, cutoff, messages: 0, batches: 0, busy: false, more: false, elapsed_ms: 0 };
    try {
        // The tombstone sweep takes the writer slot only when it has something to change (N3): read first.
        const keep = new Date(now - PRUNED_ID_KEEP_DAYS * 86_400_000).toISOString();
        const sweep = store.readTx(() => db.prepare("SELECT 1 FROM pruned_ids WHERE pruned_at < ? LIMIT 1").get(keep) !== undefined
            || db.prepare("SELECT 1 FROM mailbox_pruned mp WHERE mp.pruned_at >= ? AND NOT EXISTS (SELECT 1 FROM pruned_ids p WHERE p.id = mp.message_id) LIMIT 1").get(keep) !== undefined);
        if (sweep)
            store.tx(() => {
                db.prepare("DELETE FROM pruned_ids WHERE pruned_at < ?").run(keep);
                db.prepare("INSERT OR IGNORE INTO pruned_ids (id, pruned_at) SELECT message_id, MIN(pruned_at) FROM mailbox_pruned WHERE pruned_at >= ? GROUP BY message_id").run(keep);
            });
        for (;;) {
            if (clock() - started >= budget) {
                r.more = true;
                break;
            }
            const n = store.tx(() => {
                const at = new Date(now).toISOString();
                db.exec("CREATE TEMP TABLE IF NOT EXISTS prune_ids (id TEXT PRIMARY KEY); DELETE FROM temp.prune_ids");
                const got = Number(db.prepare(`INSERT INTO prune_ids (id) SELECT m.id FROM messages m WHERE ${ELIGIBLE} ORDER BY m.received_at LIMIT :limit`).run({ cutoff, limit: batch }).changes);
                if (got) {
                    const ids = "(SELECT id FROM temp.prune_ids)";
                    db.prepare(`INSERT OR REPLACE INTO pruned_ids (id, pruned_at) SELECT id, ? FROM ${ids}`).run(at);
                    db.prepare(`INSERT OR IGNORE INTO mailbox_pruned (mailbox,seq,message_id,pruned_at) SELECT mailbox,seq,message_id,? FROM mailbox_visibility WHERE message_id IN ${ids}`).run(at);
                    db.exec(`DELETE FROM mailbox_visibility WHERE message_id IN ${ids}; DELETE FROM deliveries WHERE msg_id IN ${ids};
            INSERT INTO messages_fts(messages_fts,rowid,subject,body) SELECT 'delete',rowid,subject,body FROM messages WHERE id IN ${ids};
            DELETE FROM messages WHERE id IN ${ids}`);
                }
                db.exec("DROP TABLE temp.prune_ids");
                return got;
            });
            if (n) {
                r.messages += n;
                r.batches++;
            }
            if (n < batch)
                break;
        }
        if (r.messages)
            store.tx(() => store.audit("retention.pruned", { older_than_days, cutoff, messages: r.messages, batches: r.batches, online: true }));
    }
    catch (e) {
        if (!isStoreBusy(e))
            throw e;
        r.busy = true;
        r.more = true;
    }
    r.elapsed_ms = clock() - started;
    return r;
}
