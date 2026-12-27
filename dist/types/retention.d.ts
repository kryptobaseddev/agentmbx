import type { Store } from "./store.ts";
export declare const MAX_RETENTION_DAYS = 36500;
/** Pruned message ids are remembered this long (T167): the relay keeps an item 14 days and its dedup row 7 more, and a
 *  sender re-pushes until its own deadline (14 days + 1), so a restored relay can hand back mail up to 21 days after it
 *  was accepted. A tombstone younger than this turns that mail into a duplicate instead of a fresh, unacked message. */
export declare const PRUNED_ID_KEEP_DAYS = 21;
export interface PruneResult {
    dry_run: boolean;
    older_than_days: number;
    cutoff: string;
    messages: number;
    deliveries: number;
    replay_positions: number;
    kept: {
        unacked: number;
        outbox: number;
        recent_activity: number;
    };
    vacuumed: boolean;
}
export declare function retentionDays(value: unknown): number;
/** The configured window, or null (the default: retention off, nothing is pruned automatically). */
export declare const configuredRetention: (config: object) => number | null;
/** T1060: changes in every transaction that deletes messages. Once its tombstone expires a pruned id can be stored again with other
 *  content, so whoever keeps facts about a message by id drops them when this moved. */
export declare const PRUNED_KEY = "messages-pruned";
/** Count (dry run) or delete prunable mail in one write transaction; VACUUM afterwards when asked and anything went. */
export declare function prune(store: Store, days: number, o?: {
    dryRun?: boolean;
    vacuum?: boolean;
    now?: number;
}): PruneResult;
export interface BatchedPruneResult {
    older_than_days: number;
    cutoff: string;
    messages: number;
    batches: number;
    busy: boolean;
    more: boolean;
    elapsed_ms: number;
    /** Longest single write transaction of this pass, in ms, measured from the outside so it includes BEGIN IMMEDIATE, the
     *  COMMIT, the tombstone sweep, the index build and the audit row, not only the delete callback. */
    max_tx_ms: number;
    /** Batches that were cut smaller than the one before because the last one ran over the transaction budget. */
    shrunk: number;
    /** Rows in the last batch: how far the adaptive size settled. */
    batch_rows: number;
}
/** Rows in the first delete transaction of a pass: small enough that even an unindexed store finishes it quickly (about 3 ms a row at 198k visibility rows). */
export declare const PRUNE_PROBE_ROWS = 8;
/** Each delete transaction aims to hold the write lock at most this long, well inside the 150 ms a hook waits for it. */
export declare const PRUNE_TX_BUDGET_MS = 100;
/** Pause between delete transactions, so another process waiting for the lock can take it between two of ours. */
export declare const PRUNE_PAUSE_MS = 20;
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
export declare function pruneBatched(store: Store, days: number, o?: BatchedPruneOptions): BatchedPruneResult;
