// Housekeeping (store durability): bounded, online trimming of the operational tables that only ever grew
// (audit, wakes), the hot-path indexes they lacked, and the numbers doctor and the maintenance command report.
// Field data (Keaton's Mac mini, 2026-12-10): a 731 MB store held 744k audit rows (171 MB, no index), 178k wake rows
// (no index, never trimmed) and 85k messages with retention off. reserveWake() counted wakes with a full table scan
// inside BEGIN IMMEDIATE, so every wake decision held the writer slot for a scan that grew forever.
//
// Rules:
// - Every write is its own short transaction (at most batchRows rows), and a pass stops at its time budget, so no
//   pass holds the writer slot for more than a few milliseconds at a time and live hooks and sends interleave.
// - A busy store is not an error: the pass stops and reports busy; the next pass resumes where this one stopped.
// - Mail (messages, deliveries, visibility) is only pruned when the owner configured retention (src/retention.ts).
//   audit and wakes are operational telemetry and are trimmed by default (audit 30 days, wakes 24 h; the wake brake
//   reads only the last 30 s, doctor's audit lookbacks are hours).
// - Indexes are created here, not in SCHEMA: adding them to SCHEMA would change the schema definition hash and make
//   the first opener after an upgrade (often a hook with a 150 ms budget) build an index over every audit row inside
//   its migration transaction. They are built only once the table is small enough to index quickly.
import { statSync } from "node:fs";
import { budgetClock, noteHousekeepingBatch } from "./maintenance-clock.ts";
import type { Store } from "./store.ts";
import { isStoreBusy } from "./store.ts";

export interface HousekeepingOptions {
  /** Audit rows older than this many days are deleted (default 30). 0 disables audit trimming. */
  auditDays?: number;
  /** Wake rows older than this many hours are deleted (default 24). 0 disables wake trimming. */
  wakesHours?: number;
  /** Rows per write transaction (default 2000). */
  batchRows?: number;
  /** Wall-clock budget for one pass in ms (default 2000). */
  budgetMs?: number;
  /** Largest table an index is built on inline (default 500k rows; 250k audit rows indexed in 0.15 s on the Mac mini); bigger tables wait for trimming first. */
  indexMaxRows?: number;
  /** Count only; write nothing. */
  dryRun?: boolean;
  /** Store wait for this pass's transactions (default 150 ms); never raised above the connection's own setting. */
  busyTimeoutMs?: number;
  now?: number;
  /** Test seam: the clock used for the budget. */
  clock?: () => number;
}

export interface HousekeepingResult {
  dry_run: boolean;
  audit: { cutoff: string | null; eligible: number; deleted: number };
  wakes: { cutoff: string | null; eligible: number; deleted: number };
  indexes: { created: string[]; present: string[]; deferred: string[] };
  busy: boolean;
  /** true when the pass stopped (budget or busy) with eligible rows left; the next pass continues. */
  more: boolean;
  elapsed_ms: number;
}

export const HOUSEKEEPING_DEFAULTS = { auditDays: 30, wakesHours: 24, batchRows: 2000, budgetMs: 2000, indexMaxRows: 500_000, busyTimeoutMs: 150 } as const;

/** Audit kinds other code still reads regardless of age, so the trim never deletes them (PR #409 review, N1):
 *  - agent.renamed: registry backfill re-registers every renamed name (src/registry.ts backfillRegistry);
 *  - peer_action: the "did" line of a delivery or remote receipt (src/receipts.ts, src/remote-receipts.ts);
 *  - yolo_allow, policy.*, owner.*, principal.*: what 'agentmbx audit --since' lists (the policy view, src/cli.ts).
 *  - relay.rotate_failed: doctor warns that the relay has not taken this host's key rotation while the latest such row
 *    exists and the rotation is still pending (src/doctor.ts); a rotation stuck for over 30 days must keep its warning.
 *  These are rare, small rows; the rows that made the audit table 171 MB are wake, provenance and retry telemetry. */
export const AUDIT_KEEP_EVENTS = ["agent.renamed", "peer_action", "yolo_allow", "relay.rotate_failed"] as const;
export const AUDIT_KEEP_PREFIXES = ["policy.", "owner.", "principal."] as const;
const AUDIT_TRIMMABLE = [...AUDIT_KEEP_EVENTS.map(e => `event <> '${e}'`), ...AUDIT_KEEP_PREFIXES.map(p => `event NOT LIKE '${p}%'`)].join(" AND ");

type BusyDb = { exec(sql: string): void; prepare(sql: string): { get(...a: unknown[]): unknown } };
/** Run fn with this connection's busy timeout lowered to ms (never raised), then restore it. Housekeeping runs on the
 *  daemon's event loop: with the default 5 s wait, one pass behind another writer blocked the daemon for 5 s (PR #409
 *  review, B1). A short wait makes a busy store end the pass quickly; the next pass resumes. */
export function withBusyTimeout<T>(db: BusyDb, ms: number, fn: () => T): T {
  const before = Number((db.prepare("PRAGMA busy_timeout").get() as { timeout: number }).timeout);
  const lowered = before > ms;
  if (lowered) db.exec(`PRAGMA busy_timeout=${Math.max(0, Math.floor(ms))}`);
  try { return fn(); }
  finally { if (lowered) db.exec(`PRAGMA busy_timeout=${before}`); }
}

/** Hot-path indexes: wakes(agent, at) for the wake brake (node.reserveWake, wake.ts requeue), audit(event, at) for
 *  doctor, probe and receipt lookups by event, and mailbox_visibility(message_id) for retention.
 *
 *  mailbox_visibility.message_id REFERENCES messages(id) and nothing indexed it (UNIQUE(mailbox, message_id) leads with
 *  mailbox). With foreign_keys=ON every deleted message scanned the whole visibility table: on Keaton's Mac mini
 *  (85k messages, 198k visibility rows, 0.5.61, 2026-12-10) a 500-message prune batch held the write lock 3.2-3.5 s and the
 *  daemon's passes 4030 and 3686 ms. deliveries(msg_id) is already the leading column of its primary key; every other
 *  table pruneBatched deletes from (pruned_ids, mailbox_pruned, messages_fts) is addressed by its own key. */
export const HOT_INDEXES = [
  { name: "wakes_agent_at", table: "wakes", sql: "CREATE INDEX IF NOT EXISTS wakes_agent_at ON wakes(agent, at)" },
  { name: "audit_event_at", table: "audit", sql: "CREATE INDEX IF NOT EXISTS audit_event_at ON audit(event, at)" },
  { name: "mailbox_visibility_message", table: "mailbox_visibility", sql: "CREATE INDEX IF NOT EXISTS mailbox_visibility_message ON mailbox_visibility(message_id)" },
] as const;

/** Largest visibility table a prune builds the retention index on by itself (about 0.5 s per million rows on the Mac mini;
 *  198k rows took 0.1 s). Past it the index waits for housekeeping and pruning relies on its adaptive batch size alone. */
export const RETENTION_INDEX_MAX_ROWS = 2_000_000;
/** Make sure the delete path of retention has its index; one short write transaction, only when the index is missing. */
export function ensureRetentionIndex(store: Store, maxRows = RETENTION_INDEX_MAX_ROWS): "present" | "built" | "deferred" {
  const ix = HOT_INDEXES.find(i => i.name === "mailbox_visibility_message")!;
  if (indexNames(store).has(ix.name)) return "present";
  if (count(store, `SELECT count(*) n FROM ${ix.table}`) > maxRows) return "deferred";
  store.tx(() => store.db.exec(ix.sql));
  return "built";
}

const count = (store: Store, sql: string, ...a: string[]) => Number((store.db.prepare(sql).get(...a) as { n: number }).n);
const indexNames = (store: Store) => new Set((store.db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as { name: string }[]).map(x => x.name));

/** One bounded housekeeping pass. Safe to run from the daemon on a timer and from the CLI by hand. */
export function housekeep(store: Store, o: HousekeepingOptions = {}): HousekeepingResult {
  const clock = o.clock ?? budgetClock, started = clock(), now = o.now ?? Date.now();
  const auditDays = o.auditDays ?? HOUSEKEEPING_DEFAULTS.auditDays, wakesHours = o.wakesHours ?? HOUSEKEEPING_DEFAULTS.wakesHours;
  const batch = Math.max(1, o.batchRows ?? HOUSEKEEPING_DEFAULTS.batchRows), budget = o.budgetMs ?? HOUSEKEEPING_DEFAULTS.budgetMs;
  const indexMaxRows = o.indexMaxRows ?? HOUSEKEEPING_DEFAULTS.indexMaxRows;
  const r: HousekeepingResult = {
    dry_run: !!o.dryRun,
    audit: { cutoff: auditDays > 0 ? new Date(now - auditDays * 86_400_000).toISOString() : null, eligible: 0, deleted: 0 },
    wakes: { cutoff: wakesHours > 0 ? new Date(now - wakesHours * 3_600_000).toISOString() : null, eligible: 0, deleted: 0 },
    indexes: { created: [], present: [], deferred: [] }, busy: false, more: false, elapsed_ms: 0,
  };
  const overBudget = () => clock() - started >= budget;
  try {
    return withBusyTimeout(store.db, o.busyTimeoutMs ?? HOUSEKEEPING_DEFAULTS.busyTimeoutMs, () => {
    // Counting is a read snapshot: it takes no writer slot.
    store.readTx(() => {
      if (r.audit.cutoff) r.audit.eligible = count(store, `SELECT count(*) n FROM audit WHERE at < ? AND ${AUDIT_TRIMMABLE}`, r.audit.cutoff);
      if (r.wakes.cutoff) r.wakes.eligible = count(store, "SELECT count(*) n FROM wakes WHERE at < ?", r.wakes.cutoff);
    });
    if (!o.dryRun) {
      // Wakes first: small, and on the wake path. Then audit.
      for (const [table, slot] of [["wakes", r.wakes], ["audit", r.audit]] as const) {
        if (!slot.cutoff) continue;
        const extra = table === "audit" ? " AND (" + AUDIT_TRIMMABLE + ")" : "";
        const del = store.db.prepare(`DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE at < ?${extra} LIMIT ?)`);
        while (slot.deleted < slot.eligible) {
          if (overBudget()) { r.more = true; break; }
          const n = Number(store.tx(() => del.run(slot.cutoff!, batch)).changes);
          slot.deleted += n;
          noteHousekeepingBatch();
          if (n < batch) break;
        }
      }
    }
    const existing = indexNames(store);
    for (const ix of HOT_INDEXES) {
      if (existing.has(ix.name)) { r.indexes.present.push(ix.name); continue; }
      const rows = count(store, `SELECT count(*) n FROM ${ix.table}`);
      if (o.dryRun || rows > indexMaxRows || overBudget()) { r.indexes.deferred.push(ix.name); continue; }
      store.tx(() => store.db.exec(ix.sql));
      r.indexes.created.push(ix.name);
    }
    if (!o.dryRun && (r.audit.deleted || r.wakes.deleted || r.indexes.created.length))
      store.audit("housekeeping", { audit_deleted: r.audit.deleted, wakes_deleted: r.wakes.deleted, indexes: r.indexes.created, more: r.more });
    r.elapsed_ms = clock() - started; // success returns from inside this callback, so set it here (the busy path sets it below)
    return r;
    });
  } catch (e) {
    if (!isStoreBusy(e)) throw e;
    r.busy = true; r.more = true; // another writer held the slot past the busy timeout: the next pass resumes
  }
  r.elapsed_ms = clock() - started;
  return r;
}

export interface StoreFootprint { bytes: number; free_pages: number; page_size: number; rows: Record<string, number>; indexes_missing: string[] }
/** Store-wide numbers for doctor and the maintenance command: size, free pages and the biggest row counts. */
export function storeFootprint(store: Store): StoreFootprint {
  return store.readTx(() => {
    const p = (k: string) => Number(Object.values(store.db.prepare(`PRAGMA ${k}`).get() as Record<string, number>)[0]);
    const page_size = p("page_size");
    const rows: Record<string, number> = {};
    for (const t of ["messages", "deliveries", "mailbox_visibility", "audit", "wakes", "kv"]) rows[t] = count(store, `SELECT count(*) n FROM ${t}`);
    const names = indexNames(store);
    return { bytes: p("page_count") * page_size, free_pages: p("freelist_count"), page_size, rows, indexes_missing: HOT_INDEXES.filter(ix => !names.has(ix.name)).map(ix => ix.name) };
  });
}

// ---- T837: give freed pages back to the filesystem ---------------------------------------------------------------------
// Pruning frees pages but, with auto_vacuum off (every store before 0.5.76), never returns them: field data 2026-12-18 was a
// 733 MB store with 380 MB on the freelist, paid for by every backup, copy and cold read. New stores are created INCREMENTAL
// (store.ts). An existing store switches with ONE VACUUM, run here only when more than a quarter of it is free; measured on a
// copy of that store it took 1.2 s (733 -> 331 MB), inside the 5 s busy timeout of every other writer, and it fails fast as
// busy under this pass's short timeout when a writer holds the store, so the next pass retries. Once INCREMENTAL, each pass
// returns free pages in small steps (PRAGMA incremental_vacuum), each its own short write.
export const COMPACT_DEFAULTS = { minFreeFraction: 0.25, stepPages: 2048, budgetMs: 500 };
export interface StoreSpace { page_size: number; pages: number; free_pages: number; free_fraction: number; bytes: number; auto_vacuum: "none" | "full" | "incremental" }
export interface CompactResult { before: StoreSpace; after: StoreSpace; vacuumed: boolean; released_pages: number; busy: boolean; wal_truncated: boolean }
/** The WAL size above which a pass tries a TRUNCATE checkpoint: a VACUUM writes the whole store through the WAL, and the
 *  automatic (PASSIVE) checkpoint never shrinks the -wal file, so without this the space only moves from one file to the other. */
export const WAL_TRUNCATE_BYTES = 64 * 1_048_576;
const walBytes = (store: Store): number => {
  const file = (store.db.prepare("PRAGMA database_list").all() as { name: string; file: string }[]).find((d) => d.name === "main")?.file;
  try { return file ? statSync(`${file}-wal`).size : 0; } catch { return 0; }
};

export function storeSpace(store: Store): StoreSpace {
  const p = (name: string) => Number(Object.values(store.db.prepare(`PRAGMA ${name}`).get() as Record<string, number>)[0]);
  const page_size = p("page_size"), pages = p("page_count"), free_pages = p("freelist_count"), av = p("auto_vacuum");
  return { page_size, pages, free_pages, free_fraction: pages ? free_pages / pages : 0, bytes: page_size * pages, auto_vacuum: av === 2 ? "incremental" : av === 1 ? "full" : "none" };
}

/** One bounded compaction pass (daemon maintain timer). Never inside a transaction: VACUUM and incremental_vacuum need none. */
export function compactStore(store: Store, o: { minFreeFraction?: number; stepPages?: number; budgetMs?: number; busyTimeoutMs?: number; clock?: () => number } = {}): CompactResult {
  const before = storeSpace(store), clock = o.clock ?? budgetClock, started = clock();
  const r: CompactResult = { before, after: before, vacuumed: false, released_pages: 0, busy: false, wal_truncated: false };
  try {
    withBusyTimeout(store.db, o.busyTimeoutMs ?? HOUSEKEEPING_DEFAULTS.busyTimeoutMs, () => {
      if (before.auto_vacuum !== "incremental") {
        if (before.free_fraction <= (o.minFreeFraction ?? COMPACT_DEFAULTS.minFreeFraction)) return;
        store.db.exec("PRAGMA auto_vacuum=INCREMENTAL");
        store.db.exec("VACUUM"); // the one rewrite that makes the mode stick; afterwards the freelist is empty
        r.vacuumed = true;
        return;
      }
      const step = Math.max(1, o.stepPages ?? COMPACT_DEFAULTS.stepPages), budget = o.budgetMs ?? COMPACT_DEFAULTS.budgetMs;
      // T900: the first step always runs. The budget is measured from the start of the pass (space reads included), so on a slow
      // machine it could expire before any step and a pass would never make progress.
      for (let first = true; storeSpace(store).free_pages > 0 && (first || clock() - started < budget); first = false) {
        const left = storeSpace(store).free_pages;
        store.db.exec(`PRAGMA incremental_vacuum(${Math.min(step, left)})`);
        r.released_pages += left - storeSpace(store).free_pages;
        if (storeSpace(store).free_pages >= left) break; // nothing moved: stop rather than spin
      }
    });
  } catch (e) { if (isStoreBusy(e)) r.busy = true; else throw e; }
  if (r.vacuumed) try { store.audit("store.vacuumed", { before_bytes: before.bytes, free_fraction: Number(before.free_fraction.toFixed(3)) }); } catch { /* busy: the audit row is informational */ }
  // Hand the space back for real: checkpoint every frame and truncate the WAL. Open readers make it report busy (row.busy=1)
  // rather than wait long; a later pass, which sees the WAL still large, retries.
  if (r.vacuumed || r.released_pages || walBytes(store) > WAL_TRUNCATE_BYTES) try {
    withBusyTimeout(store.db, o.busyTimeoutMs ?? HOUSEKEEPING_DEFAULTS.busyTimeoutMs, () => {
      const row = store.db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number } | undefined;
      r.wal_truncated = row?.busy === 0;
    });
  } catch (e) { if (!isStoreBusy(e)) throw e; }
  r.after = storeSpace(store);
  return r;
}
