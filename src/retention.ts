import { budgetClock, noteRetentionBatch } from "./maintenance-clock.ts";
// Retention (T031): prune old, fully settled mail. Off by default: nothing is deleted until the owner sets
// `retention_days` in config.json (agentmbx retention set <days>) or runs `agentmbx prune --older-than <days>`.
// A message is prunable only when it was received before the cutoff, every local delivery is acked and was last
// updated before the cutoff, and no outbox row or unsettled relay row still holds it (T167). Unacked mail
// (queued/delivered/notified/read — which covers every pending wake) is never touched. Each pruned visibility position
// leaves a tombstone so replay reports the gap (history_pruned) instead of skipping it silently, and each pruned id
// one so receive() never takes the same message again as new (T167).
import type { Store } from "./store.ts";
import { isStoreBusy } from "./store.ts";
import { HOUSEKEEPING_DEFAULTS, ensureRetentionIndex, withBusyTimeout } from "./housekeeping.ts";

// A blocking sleep, on purpose. pruneBatched is synchronous: the CLI (agentmbx maintenance) and the daemon's maintain timer
// call it synchronously, and node:sqlite is synchronous. An async sleep would make pruneBatched async, and the pause sits
// inside withBusyTimeout, which lowers this connection's busy timeout for the whole pass: while the pass was suspended,
// other daemon work on the same connection would run with the 150 ms timeout, and the daemon timer could start a second
// pass. Each pause is PRUNE_PAUSE_MS (20 ms) and happens only between two batches of a pass that still has mail to delete.
const sleepSync = (ms: number) => { if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

export const MAX_RETENTION_DAYS = 36_500;
/** Pruned message ids are remembered this long (T167): the relay keeps an item 14 days and its dedup row 7 more, and a
 *  sender re-pushes until its own deadline (14 days + 1), so a restored relay can hand back mail up to 21 days after it
 *  was accepted. A tombstone younger than this turns that mail into a duplicate instead of a fresh, unacked message. */
export const PRUNED_ID_KEEP_DAYS = 21;
export interface PruneResult {
  dry_run: boolean; older_than_days: number; cutoff: string; messages: number; deliveries: number; replay_positions: number;
  kept: { unacked: number; outbox: number; recent_activity: number }; vacuumed: boolean;
}

export function retentionDays(value: unknown): number {
  const n = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1 || n > MAX_RETENTION_DAYS)
    throw Object.assign(new Error(`retention must be a whole number of days from 1 to ${MAX_RETENTION_DAYS}`), { code: "USAGE_ERROR" });
  return n;
}
/** The configured window, or null (the default: retention off, nothing is pruned automatically). */
export const configuredRetention = (config: object): number | null => {
  const v = (config as { retention_days?: unknown }).retention_days;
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

/** T1060: changes in every transaction that deletes messages. Once its tombstone expires a pruned id can be stored again with other
 *  content, so whoever keeps facts about a message by id drops them when this moved. */
export const PRUNED_KEY = "messages-pruned";
const PRUNED_BUMP = `INSERT INTO kv(k,v) VALUES('${PRUNED_KEY}','1') ON CONFLICT(k) DO UPDATE SET v=CAST(v AS INTEGER)+1`;

/** Count (dry run) or delete prunable mail in one write transaction; VACUUM afterwards when asked and anything went. */
export function prune(store: Store, days: number, o: { dryRun?: boolean; vacuum?: boolean; now?: number } = {}): PruneResult {
  const older_than_days = retentionDays(days), now = o.now ?? Date.now();
  const cutoff = new Date(now - older_than_days * 86_400_000).toISOString(), db = store.db, p = { cutoff };
  const n = (sql: string, params: Record<string, string> = p) => Number(db.prepare(sql).get(params)!.n);
  const count = (): Omit<PruneResult, "dry_run" | "older_than_days" | "cutoff" | "vacuumed"> => ({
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
  if (o.dryRun) return { dry_run: true, ...base, ...store.readTx(count) };
  ensureRetentionIndex(store); // without it every deleted message scans mailbox_visibility (the foreign key has no index)
  const r = store.tx(() => {
    const at = new Date(now).toISOString(), keep = new Date(now - PRUNED_ID_KEEP_DAYS * 86_400_000).toISOString();
    // tombstones: forget the old ones; adopt mail pruned before pruned_ids existed (its visibility tombstones name it)
    db.prepare("DELETE FROM pruned_ids WHERE pruned_at < ?").run(keep);
    db.prepare("INSERT OR IGNORE INTO pruned_ids (id, pruned_at) SELECT message_id, MIN(pruned_at) FROM mailbox_pruned WHERE pruned_at >= ? GROUP BY message_id").run(keep);
    const c = count();
    if (!c.messages) return c;
    db.exec("CREATE TEMP TABLE IF NOT EXISTS prune_ids (id TEXT PRIMARY KEY); DELETE FROM temp.prune_ids");
    db.prepare(`INSERT INTO prune_ids (id) SELECT m.id FROM messages m WHERE ${ELIGIBLE}`).run(p);
    const ids = "(SELECT id FROM temp.prune_ids)";
    db.prepare(`INSERT OR REPLACE INTO pruned_ids (id, pruned_at) SELECT id, ? FROM ${ids}`).run(at);
    db.prepare(`INSERT OR IGNORE INTO mailbox_pruned (mailbox,seq,message_id,pruned_at) SELECT mailbox,seq,message_id,? FROM mailbox_visibility WHERE message_id IN ${ids}`).run(at);
    db.exec(`DELETE FROM mailbox_visibility WHERE message_id IN ${ids}; DELETE FROM deliveries WHERE msg_id IN ${ids}; DELETE FROM delivery_sources WHERE msg_id IN ${ids}; DELETE FROM delivery_archive WHERE msg_id IN ${ids};
      INSERT INTO messages_fts(messages_fts,rowid,subject,body) SELECT 'delete',rowid,subject,body FROM messages WHERE id IN ${ids};
      DELETE FROM messages WHERE id IN ${ids}; DROP TABLE temp.prune_ids; ${PRUNED_BUMP}`);
    store.audit("retention.pruned", { older_than_days, cutoff, messages: c.messages, deliveries: c.deliveries, replay_positions: c.replay_positions });
    return c;
  });
  // VACUUM needs no open transaction; it returns freed pages to the filesystem after a real prune.
  if (o.vacuum && r.messages) { db.exec("VACUUM"); base.vacuumed = true; }
  return { dry_run: false, ...base, ...r };
}

export interface BatchedPruneResult {
  older_than_days: number; cutoff: string; messages: number; batches: number; busy: boolean; more: boolean; elapsed_ms: number;
  /** Longest single write transaction of this pass, in ms, measured from the outside so it includes BEGIN IMMEDIATE, the
   *  COMMIT, the tombstone sweep, the index build and the audit row, not only the delete callback. */
  max_tx_ms: number;
  /** Batches that were cut smaller than the one before because the last one ran over the transaction budget. */
  shrunk: number;
  /** Rows in the last batch: how far the adaptive size settled. */
  batch_rows: number;
}
/** Rows in the first delete transaction of a pass: small enough that even an unindexed store finishes it quickly (about 3 ms a row at 198k visibility rows). */
export const PRUNE_PROBE_ROWS = 8;
/** Each delete transaction aims to hold the write lock at most this long, well inside the 150 ms a hook waits for it. */
export const PRUNE_TX_BUDGET_MS = 100;
/** Pause between delete transactions, so another process waiting for the lock can take it between two of ours. */
export const PRUNE_PAUSE_MS = 20;
export interface BatchedPruneOptions {
  /** Most messages per delete transaction (default 500). The size starts small and adapts, so this is a ceiling. */
  batchRows?: number;
  /** Wall-clock budget for the whole pass in ms (default 2000). */
  budgetMs?: number;
  /** Aim for each delete transaction to hold the write lock no longer than this (default PRUNE_TX_BUDGET_MS). */
  txBudgetMs?: number;
  /** Sleep between delete transactions (default PRUNE_PAUSE_MS; 0 disables). The pause is a blocking sleep: see sleepSync. */
  pauseMs?: number;
  /** Build mailbox_visibility(message_id) first when it is missing (default true). Tests turn it off to exercise the adaptive size alone. */
  ensureIndex?: boolean;
  now?: number;
  /** Test seam: the clock used for the pass budget. */
  clock?: () => number;
  /** Test seam: the clock used to time each delete transaction (default performance.now). */
  txClock?: () => number;
  busyTimeoutMs?: number;
}
/** Online retention for the daemon: the same eligibility as prune(), deleted in batches of at most batchRows messages per
 *  write transaction, stopping at budgetMs or when another writer holds the store. prune() deletes everything in ONE
 *  transaction, which on a store with 80k settled messages holds the writer slot for seconds and starves every hook and
 *  send behind it.
 *
 *  Lock time is bounded two ways. The index on mailbox_visibility(message_id) is built first (ensureRetentionIndex), so a
 *  deleted message no longer scans the visibility table (3.2-3.5 s per 500-message batch before, field data 2026-12-10).
 *  And the batch size adapts to the measured cost per message: a pass starts with PRUNE_PROBE_ROWS rows, then sizes each
 *  batch to fit txBudgetMs (never growing more than twice per step, never above batchRows), so whatever makes a row dear
 *  (a missing index, a cold cache, a huge message body) shrinks the batch instead of lengthening the lock.
 *  No VACUUM: new mail reuses freed pages (agentmbx prune, run by hand, VACUUMs). */
export function pruneBatched(store: Store, days: number, o: BatchedPruneOptions = {}): BatchedPruneResult {
  return withBusyTimeout(store.db, o.busyTimeoutMs ?? HOUSEKEEPING_DEFAULTS.busyTimeoutMs, () => pruneBatchedPass(store, days, o));
}
function pruneBatchedPass(store: Store, days: number, o: BatchedPruneOptions): BatchedPruneResult {
  const older_than_days = retentionDays(days), now = o.now ?? Date.now(), clock = o.clock ?? budgetClock, started = clock();
  const txClock = o.txClock ?? (() => performance.now());
  const cutoff = new Date(now - older_than_days * 86_400_000).toISOString(), db = store.db;
  const ceiling = Math.max(1, o.batchRows ?? 500), budget = o.budgetMs ?? 2000;
  const txBudget = Math.max(1, o.txBudgetMs ?? PRUNE_TX_BUDGET_MS), pause = Math.max(0, o.pauseMs ?? PRUNE_PAUSE_MS);
  let batch = Math.min(ceiling, PRUNE_PROBE_ROWS);
  const r: BatchedPruneResult = { older_than_days, cutoff, messages: 0, batches: 0, busy: false, more: false, elapsed_ms: 0, max_tx_ms: 0, shrunk: 0, batch_rows: batch };
  try {
    let indexChecked = o.ensureIndex === false;
    // Time a write transaction from the outside (BEGIN IMMEDIATE through COMMIT) and keep the longest.
    const timedTx = <T>(fn: () => T): T => {
      const t0 = txClock();
      try { return store.tx(fn); } finally { r.max_tx_ms = Math.max(r.max_tx_ms, Math.round(txClock() - t0)); }
    };
    // The tombstone sweep takes the writer slot only when it has something to change (N3): read first.
    const keep = new Date(now - PRUNED_ID_KEEP_DAYS * 86_400_000).toISOString();
    const sweep = store.readTx(() =>
      db.prepare("SELECT 1 FROM pruned_ids WHERE pruned_at < ? LIMIT 1").get(keep) !== undefined
      || db.prepare("SELECT 1 FROM mailbox_pruned mp WHERE mp.pruned_at >= ? AND NOT EXISTS (SELECT 1 FROM pruned_ids p WHERE p.id = mp.message_id) LIMIT 1").get(keep) !== undefined);
    if (sweep) timedTx(() => {
      db.prepare("DELETE FROM pruned_ids WHERE pruned_at < ?").run(keep);
      db.prepare("INSERT OR IGNORE INTO pruned_ids (id, pruned_at) SELECT message_id, MIN(pruned_at) FROM mailbox_pruned WHERE pruned_at >= ? GROUP BY message_id").run(keep);
    });
    for (;;) {
      if (clock() - started >= budget) { r.more = true; break; }
      // The index is built only when there is mail to delete: a pass with nothing eligible takes no write transaction (N3).
      if (!indexChecked) {
        indexChecked = true;
        const any = store.readTx(() => db.prepare(`SELECT 1 FROM messages m WHERE ${ELIGIBLE} LIMIT 1`).get({ cutoff }) !== undefined);
        if (any) { const t0 = txClock(); try { ensureRetentionIndex(store); } finally { r.max_tx_ms = Math.max(r.max_tx_ms, Math.round(txClock() - t0)); } }
      }
      const size = batch;
      const txStart = txClock();
      let n: number;
      try { n = store.tx(() => {
        const at = new Date(now).toISOString();
        db.exec("CREATE TEMP TABLE IF NOT EXISTS prune_ids (id TEXT PRIMARY KEY); DELETE FROM temp.prune_ids");
        const got = Number(db.prepare(`INSERT INTO prune_ids (id) SELECT m.id FROM messages m WHERE ${ELIGIBLE} ORDER BY m.received_at LIMIT :limit`).run({ cutoff, limit: size }).changes);
        if (got) {
          const ids = "(SELECT id FROM temp.prune_ids)";
          db.prepare(`INSERT OR REPLACE INTO pruned_ids (id, pruned_at) SELECT id, ? FROM ${ids}`).run(at);
          db.prepare(`INSERT OR IGNORE INTO mailbox_pruned (mailbox,seq,message_id,pruned_at) SELECT mailbox,seq,message_id,? FROM mailbox_visibility WHERE message_id IN ${ids}`).run(at);
          db.exec(`DELETE FROM mailbox_visibility WHERE message_id IN ${ids}; DELETE FROM deliveries WHERE msg_id IN ${ids}; DELETE FROM delivery_sources WHERE msg_id IN ${ids}; DELETE FROM delivery_archive WHERE msg_id IN ${ids};
            INSERT INTO messages_fts(messages_fts,rowid,subject,body) SELECT 'delete',rowid,subject,body FROM messages WHERE id IN ${ids};
            DELETE FROM messages WHERE id IN ${ids}; ${PRUNED_BUMP}`);
        }
        db.exec("DROP TABLE temp.prune_ids");
        return got;
      }); } finally { /* the hold ends after COMMIT, which store.tx runs before it returns */ }
      const held = txClock() - txStart;
      if (n) { r.messages += n; r.batches++; noteRetentionBatch(); }
      r.max_tx_ms = Math.max(r.max_tx_ms, Math.round(held));
      if (n < size) break;
      // Size the next batch from what this one cost per message: fit txBudget with a 20% margin, at most double, at least 1.
      const fit = Math.floor((txBudget * 0.8 * n) / Math.max(held, 0.01));
      const next = Math.max(1, Math.min(ceiling, size * 2, fit));
      if (next < size) r.shrunk++;
      batch = next; r.batch_rows = next;
      sleepSync(pause); // blocking by design; see sleepSync above
    }
    if (r.messages) timedTx(() => store.audit("retention.pruned", { older_than_days, cutoff, messages: r.messages, batches: r.batches, online: true }));
  } catch (e) {
    if (!isStoreBusy(e)) throw e;
    r.busy = true; r.more = true;
  }
  r.elapsed_ms = clock() - started;
  return r;
}
