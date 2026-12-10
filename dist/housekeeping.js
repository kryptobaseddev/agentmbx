import { isStoreBusy } from "./store.js";
export const HOUSEKEEPING_DEFAULTS = { auditDays: 30, wakesHours: 24, batchRows: 2000, budgetMs: 2000, indexMaxRows: 500_000 };
/** Hot-path indexes: wakes(agent, at) for the wake brake (node.reserveWake, wake.ts requeue), audit(event, at) for
 *  doctor, probe and receipt lookups by event. */
export const HOT_INDEXES = [
    { name: "wakes_agent_at", table: "wakes", sql: "CREATE INDEX IF NOT EXISTS wakes_agent_at ON wakes(agent, at)" },
    { name: "audit_event_at", table: "audit", sql: "CREATE INDEX IF NOT EXISTS audit_event_at ON audit(event, at)" },
];
const count = (store, sql, ...a) => Number(store.db.prepare(sql).get(...a).n);
const indexNames = (store) => new Set(store.db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map(x => x.name));
/** One bounded housekeeping pass. Safe to run from the daemon on a timer and from the CLI by hand. */
export function housekeep(store, o = {}) {
    const clock = o.clock ?? Date.now, started = clock(), now = o.now ?? Date.now();
    const auditDays = o.auditDays ?? HOUSEKEEPING_DEFAULTS.auditDays, wakesHours = o.wakesHours ?? HOUSEKEEPING_DEFAULTS.wakesHours;
    const batch = Math.max(1, o.batchRows ?? HOUSEKEEPING_DEFAULTS.batchRows), budget = o.budgetMs ?? HOUSEKEEPING_DEFAULTS.budgetMs;
    const indexMaxRows = o.indexMaxRows ?? HOUSEKEEPING_DEFAULTS.indexMaxRows;
    const r = {
        dry_run: !!o.dryRun,
        audit: { cutoff: auditDays > 0 ? new Date(now - auditDays * 86_400_000).toISOString() : null, eligible: 0, deleted: 0 },
        wakes: { cutoff: wakesHours > 0 ? new Date(now - wakesHours * 3_600_000).toISOString() : null, eligible: 0, deleted: 0 },
        indexes: { created: [], present: [], deferred: [] }, busy: false, more: false, elapsed_ms: 0,
    };
    const overBudget = () => clock() - started >= budget;
    try {
        // Counting is a read snapshot: it takes no writer slot.
        store.readTx(() => {
            if (r.audit.cutoff)
                r.audit.eligible = count(store, "SELECT count(*) n FROM audit WHERE at < ?", r.audit.cutoff);
            if (r.wakes.cutoff)
                r.wakes.eligible = count(store, "SELECT count(*) n FROM wakes WHERE at < ?", r.wakes.cutoff);
        });
        if (!o.dryRun) {
            // Wakes first: small, and on the wake path. Then audit.
            for (const [table, slot] of [["wakes", r.wakes], ["audit", r.audit]]) {
                if (!slot.cutoff)
                    continue;
                const del = store.db.prepare(`DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE at < ? LIMIT ?)`);
                while (slot.deleted < slot.eligible) {
                    if (overBudget()) {
                        r.more = true;
                        break;
                    }
                    const n = Number(store.tx(() => del.run(slot.cutoff, batch)).changes);
                    slot.deleted += n;
                    if (n < batch)
                        break;
                }
            }
        }
        const existing = indexNames(store);
        for (const ix of HOT_INDEXES) {
            if (existing.has(ix.name)) {
                r.indexes.present.push(ix.name);
                continue;
            }
            const rows = count(store, `SELECT count(*) n FROM ${ix.table}`);
            if (o.dryRun || rows > indexMaxRows || overBudget()) {
                r.indexes.deferred.push(ix.name);
                continue;
            }
            store.tx(() => store.db.exec(ix.sql));
            r.indexes.created.push(ix.name);
        }
        if (!o.dryRun && (r.audit.deleted || r.wakes.deleted || r.indexes.created.length))
            store.audit("housekeeping", { audit_deleted: r.audit.deleted, wakes_deleted: r.wakes.deleted, indexes: r.indexes.created, more: r.more });
    }
    catch (e) {
        if (!isStoreBusy(e))
            throw e;
        r.busy = true;
        r.more = true; // another writer held the slot past the busy timeout: the next pass resumes
    }
    r.elapsed_ms = clock() - started;
    return r;
}
/** Store-wide numbers for doctor and the maintenance command: size, free pages and the biggest row counts. */
export function storeFootprint(store) {
    return store.readTx(() => {
        const p = (k) => Number(Object.values(store.db.prepare(`PRAGMA ${k}`).get())[0]);
        const page_size = p("page_size");
        const rows = {};
        for (const t of ["messages", "deliveries", "mailbox_visibility", "audit", "wakes", "kv"])
            rows[t] = count(store, `SELECT count(*) n FROM ${t}`);
        const names = indexNames(store);
        return { bytes: p("page_count") * page_size, free_pages: p("freelist_count"), page_size, rows, indexes_missing: HOT_INDEXES.filter(ix => !names.has(ix.name)).map(ix => ix.name) };
    });
}
