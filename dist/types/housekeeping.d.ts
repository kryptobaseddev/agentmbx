import type { Store } from "./store.ts";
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
    audit: {
        cutoff: string | null;
        eligible: number;
        deleted: number;
    };
    wakes: {
        cutoff: string | null;
        eligible: number;
        deleted: number;
    };
    indexes: {
        created: string[];
        present: string[];
        deferred: string[];
    };
    busy: boolean;
    /** true when the pass stopped (budget or busy) with eligible rows left; the next pass continues. */
    more: boolean;
    elapsed_ms: number;
}
export declare const HOUSEKEEPING_DEFAULTS: {
    readonly auditDays: 30;
    readonly wakesHours: 24;
    readonly batchRows: 2000;
    readonly budgetMs: 2000;
    readonly indexMaxRows: 500000;
    readonly busyTimeoutMs: 150;
};
/** Audit kinds other code still reads regardless of age, so the trim never deletes them (PR #409 review, N1):
 *  - agent.renamed: registry backfill re-registers every renamed name (src/registry.ts backfillRegistry);
 *  - peer_action: the "did" line of a delivery or remote receipt (src/receipts.ts, src/remote-receipts.ts);
 *  - yolo_allow, policy.*, owner.*, principal.*: what 'agentmbx audit --since' lists (the policy view, src/cli.ts).
 *  - relay.rotate_failed: doctor warns that the relay has not taken this host's key rotation while the latest such row
 *    exists and the rotation is still pending (src/doctor.ts); a rotation stuck for over 30 days must keep its warning.
 *  These are rare, small rows; the rows that made the audit table 171 MB are wake, provenance and retry telemetry. */
export declare const AUDIT_KEEP_EVENTS: readonly ["agent.renamed", "peer_action", "yolo_allow", "relay.rotate_failed"];
export declare const AUDIT_KEEP_PREFIXES: readonly ["policy.", "owner.", "principal."];
type BusyDb = {
    exec(sql: string): void;
    prepare(sql: string): {
        get(...a: unknown[]): unknown;
    };
};
/** Run fn with this connection's busy timeout lowered to ms (never raised), then restore it. Housekeeping runs on the
 *  daemon's event loop: with the default 5 s wait, one pass behind another writer blocked the daemon for 5 s (PR #409
 *  review, B1). A short wait makes a busy store end the pass quickly; the next pass resumes. */
export declare function withBusyTimeout<T>(db: BusyDb, ms: number, fn: () => T): T;
/** Hot-path indexes: wakes(agent, at) for the wake brake (node.reserveWake, wake.ts requeue), audit(event, at) for
 *  doctor, probe and receipt lookups by event, and mailbox_visibility(message_id) for retention.
 *
 *  mailbox_visibility.message_id REFERENCES messages(id) and nothing indexed it (UNIQUE(mailbox, message_id) leads with
 *  mailbox). With foreign_keys=ON every deleted message scanned the whole visibility table: on Keaton's Mac mini
 *  (85k messages, 198k visibility rows, 0.5.61, 2026-12-10) a 500-message prune batch held the write lock 3.2-3.5 s and the
 *  daemon's passes 4030 and 3686 ms. deliveries(msg_id) is already the leading column of its primary key; every other
 *  table pruneBatched deletes from (pruned_ids, mailbox_pruned, messages_fts) is addressed by its own key. */
export declare const HOT_INDEXES: readonly [{
    readonly name: "wakes_agent_at";
    readonly table: "wakes";
    readonly sql: "CREATE INDEX IF NOT EXISTS wakes_agent_at ON wakes(agent, at)";
}, {
    readonly name: "audit_event_at";
    readonly table: "audit";
    readonly sql: "CREATE INDEX IF NOT EXISTS audit_event_at ON audit(event, at)";
}, {
    readonly name: "mailbox_visibility_message";
    readonly table: "mailbox_visibility";
    readonly sql: "CREATE INDEX IF NOT EXISTS mailbox_visibility_message ON mailbox_visibility(message_id)";
}];
/** Largest visibility table a prune builds the retention index on by itself (about 0.5 s per million rows on the Mac mini;
 *  198k rows took 0.1 s). Past it the index waits for housekeeping and pruning relies on its adaptive batch size alone. */
export declare const RETENTION_INDEX_MAX_ROWS = 2000000;
/** Make sure the delete path of retention has its index; one short write transaction, only when the index is missing. */
export declare function ensureRetentionIndex(store: Store, maxRows?: number): "present" | "built" | "deferred";
/** One bounded housekeeping pass. Safe to run from the daemon on a timer and from the CLI by hand. */
export declare function housekeep(store: Store, o?: HousekeepingOptions): HousekeepingResult;
export interface StoreFootprint {
    bytes: number;
    free_pages: number;
    page_size: number;
    rows: Record<string, number>;
    indexes_missing: string[];
}
/** Store-wide numbers for doctor and the maintenance command: size, free pages and the biggest row counts. */
export declare function storeFootprint(store: Store): StoreFootprint;
export declare const COMPACT_DEFAULTS: {
    minFreeFraction: number;
    stepPages: number;
    budgetMs: number;
};
export interface StoreSpace {
    page_size: number;
    pages: number;
    free_pages: number;
    free_fraction: number;
    bytes: number;
    auto_vacuum: "none" | "full" | "incremental";
}
export interface CompactResult {
    before: StoreSpace;
    after: StoreSpace;
    vacuumed: boolean;
    released_pages: number;
    busy: boolean;
    wal_truncated: boolean;
}
/** The WAL size above which a pass tries a TRUNCATE checkpoint: a VACUUM writes the whole store through the WAL, and the
 *  automatic (PASSIVE) checkpoint never shrinks the -wal file, so without this the space only moves from one file to the other. */
export declare const WAL_TRUNCATE_BYTES: number;
export declare function storeSpace(store: Store): StoreSpace;
/** One bounded compaction pass (daemon maintain timer). Never inside a transaction: VACUUM and incremental_vacuum need none. */
export declare function compactStore(store: Store, o?: {
    minFreeFraction?: number;
    stepPages?: number;
    budgetMs?: number;
    busyTimeoutMs?: number;
    clock?: () => number;
}): CompactResult;
export {};
