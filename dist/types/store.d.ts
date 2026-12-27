import { DatabaseSync } from "node:sqlite";
import type { Envelope } from "./envelope.ts";
export type DeliveryState = "queued" | "delivered" | "notified" | "read" | "acked";
/** T913: a delivery's recorded source; "unknown" is a delivery with no delivery_sources row (legacy or an older writer). */
export type DeliverySource = "direct" | "routed" | "forwarded" | "owner-transferred" | "unknown";
type DeliveryWrite = {
    agent: string;
    state?: DeliveryState;
    source?: {
        source: Exclude<DeliverySource, "unknown">;
        origin?: string | null;
    } | null;
};
export declare const isImportedSource: (s: string | null | undefined) => boolean;
/**
 * T913: the one predicate every count, hook notice, wake and reply obligation uses. True when the delivery aliased `d` is live
 * work (direct, routed or unknown); false for imported backlog (forwarded or owner-transferred), which is still listed,
 * searchable and readable, but never wakes and is counted apart.
 */
export declare const IMPORTED_DELIVERY_SQL = "EXISTS (SELECT 1 FROM delivery_sources ds WHERE ds.msg_id=d.msg_id AND ds.agent=d.agent AND ds.source IN ('forwarded','owner-transferred'))";
/** T927: the delivery aliased `d` was archived by its holder (delivery_archive). Archived mail is still listed with --all, searchable
 *  and readable, but never live: no wake, no notice, no unread, needs-reply or untaken count. Its ack state is untouched. */
export declare const ARCHIVED_DELIVERY_SQL = "EXISTS (SELECT 1 FROM delivery_archive da WHERE da.msg_id=d.msg_id AND da.agent=d.agent)";
export declare const LIVE_DELIVERY_SQL = "(NOT EXISTS (SELECT 1 FROM delivery_sources ds WHERE ds.msg_id=d.msg_id AND ds.agent=d.agent AND ds.source IN ('forwarded','owner-transferred')) AND NOT EXISTS (SELECT 1 FROM delivery_archive da WHERE da.msg_id=d.msg_id AND da.agent=d.agent))";
/** T927: a needs-reply message `m` is resolved once the reader (bound address `?`) replied later in its thread, and expired once
 *  past its reply_by (bound now `?`): the optional UTC time a sender puts in the envelope's signed metadata. Neither is pending. */
export declare const REPLY_RESOLVED_SQL = "EXISTS (SELECT 1 FROM messages r WHERE r.thread=m.thread AND r.from_addr=? AND r.ts >= m.ts AND r.id <> m.id)";
export declare const REPLY_EXPIRED_SQL = "coalesce(julianday(json_extract(m.envelope,'$.metadata.reply_by')) < julianday(?), 0)";
/** The same predicate for an UPDATE or DELETE on deliveries itself (no `d` alias). */
export declare const LIVE_DELIVERY_ROW_SQL: string;
/** T913: the hook text for unread mail: `N unread`, or `N live / M forwarded unread` while imported backlog is waiting. */
export declare const unreadPhrase: (live: number, forwarded: number) => string;
/**
 * Store layout version (PRAGMA user_version). Bump it with every schema change. A process that finds a newer version
 * (an old MCP server still running after an upgrade) refuses to write instead of failing with raw SQL errors.
 */
export declare const SCHEMA_VERSION = 3;
/** Store wait for a lock held by another process. Hooks run with MBX_BUSY_TIMEOUT_MS=150 (src/hook-entry.ts); everything else keeps 5 s. */
export declare function defaultBusyTimeoutMs(env?: NodeJS.ProcessEnv): number;
/** Startup can yield and retry contention without blocking the transport or leaking a partly constructed node. */
export declare function withStoreBusyTimeout<T>(busyTimeoutMs: number, fn: () => T): T;
export declare function isStoreBusy(error: unknown): boolean;
/** SQLite's per-statement wait for the write lock (PRAGMA busy_timeout). One source of truth with the hook supervisor: MBX_BUSY_TIMEOUT_MS overrides 5000 (defaultBusyTimeoutMs). */
export declare const busyTimeoutMs: () => number;
/** The overall budget a one-shot CLI command spends retrying a busy store. MBX_BUSY_DEADLINE_MS overrides 30000. */
export declare const busyDeadlineMs: () => number;
/** A write transaction held at least this long is logged (stderr and <home>/slow-tx.log). MBX_SLOW_TX_MS=off disables. */
export declare const slowTxMs: () => number;
export declare const SLOW_TX_LOG_BYTES: number;
/** The store stayed locked by another process past the retry deadline. Nothing this command started was committed. */
export declare class StoreBusyError extends Error {
    readonly code = "STORE_BUSY";
    readonly retryable = true;
    readonly attempts: number;
    readonly waitedMs: number;
    constructor(attempts: number, waitedMs: number, cause: unknown);
}
export interface BusyRetryOptions {
    /** Overall budget across attempts, waits included (default busyDeadlineMs()). */
    deadlineMs?: number;
    /** First backoff ceiling; each retry doubles it up to maxDelayMs (full jitter: a uniform wait in [ceiling/2, ceiling]). */
    baseDelayMs?: number;
    maxDelayMs?: number;
    /** When given, each attempt's SQLite busy_timeout is cut to the time left, so the deadline also bounds SQLite's own wait. */
    store?: Store;
    /** T938: the most one attempt's SQLite busy_timeout may be. SQLite counts its busy wait by the sleeps it asked for, not by the
     *  clock, so on a loaded host one long wait runs well past its timeout; short attempts keep a tight deadline on the clock. */
    sliceMs?: number;
    now?: () => number;
    sleep?: (ms: number) => void;
    random?: () => number;
}
/**
 * Run a synchronous store operation, retrying while SQLite reports the store busy or locked. The callback must be one
 * transaction (or a sequence that is safe to repeat): a busy error rolls the transaction back, so a retry starts clean.
 * Past the deadline it throws StoreBusyError (code STORE_BUSY, retryable) with the last busy error as its cause.
 * The default sleep (Atomics.wait) blocks the event loop, so call this only from a one-shot CLI command, never from
 * the daemon or the MCP server.
 */
export declare function withBusyRetry<T>(fn: (leftMs: number) => T, o?: BusyRetryOptions): T;
/** T949: run `fn` once `db`'s outermost Store transaction commits, or now outside one. If the outermost transaction rolls
 *  back, `fn` is dropped. A rolled-back inner savepoint does not drop what it queued: `fn` still runs when the outer
 *  transaction commits, which costs only one needless push pass. */
export declare function afterCommit(db: DatabaseSync, fn: () => void): void;
/** T966: prepared statements one Store connection keeps (least recently used out first); the store's own SQL is about 150 texts. */
export declare const STATEMENT_CACHE_MAX = 256;
/** T1060: writes between two checkpoints of a deferring connection (about 25 WAL pages each, so under SQLite's own 1000), and the
 *  WAL size at which a commit checkpoints anyway if none ran. */
export declare const DEFERRED_CHECKPOINT: {
    writes: number;
    backstopPages: number;
};
/**
 * T1060: move this connection's WAL checkpoint off its thread. SQLite checkpoints inside whichever commit passes 1000 WAL pages, so
 * about one send in 30 also copied and synced the backlog while its caller waited; run later on the same thread, it held the next
 * send instead. Call the returned function once a write has been answered: every DEFERRED_CHECKPOINT.writes of them, a PASSIVE
 * checkpoint (it waits for no reader or writer, and holds up neither) runs on a thread of its own, started on first use. Each
 * commit still syncs the WAL exactly as before (synchronous is untouched), so durability does not depend on it.
 */
export declare function deferCheckpoints(store: Store): () => void;
export declare class Store {
    #private;
    db: DatabaseSync;
    private localHost;
    private txDepth;
    private txFailure;
    constructor(home: string, options?: {
        allowIdentityMigration?: boolean;
        host?: string;
    });
    close(): void;
    /** This connection's SQLite wait for a lock, in ms (PRAGMA busy_timeout). */
    busyTimeout(): number;
    setBusyTimeout(ms: number): void;
    schemaVersion(): number;
    /** The agentmbx version that migrated this store to its current schema, when it recorded one. */
    upgradedBy(): string | null;
    /** Throws a clear "restart" error when a newer agentmbx has upgraded the store since this process started. */
    assertCurrent(running?: string): void;
    tx<T>(fn: () => T): T;
    /** A consistent WAL read snapshot that does not reserve the database's writer slot. */
    readTx<T>(fn: () => T): T;
    private transaction;
    private runTransaction;
    /** TBD-SEND: one line per write transaction that held the store's write lock for MBX_SLOW_TX_MS or longer (default 1 s), so the
     *  process behind "database is locked" can be found. Written after the lock is released; it never fails the transaction. */
    private noteSlowTransaction;
    audit(event: string, detail?: unknown): void;
    get(k: string): string | undefined;
    set(k: string, v: string): void;
    hasMessage(id: string): boolean;
    /** This host stored the message once and retention pruned it (a tombstone, src/retention.ts). */
    wasPruned(id: string): boolean;
    /** Insert once (id dedupe). Returns false when the id was already stored. */
    insertMessage(e: Envelope, origin: string, trust: string, authority: unknown | null): boolean;
    /** Deliver once. T913: a new delivery records its source (default direct); null leaves it unknown (a legacy import). An
     *  existing delivery keeps its state and its source. */
    addDelivery(msgId: string, agent: string, state?: DeliveryState, source?: {
        source: Exclude<DeliverySource, "unknown">;
        origin?: string | null;
    } | null): void;
    /** Batch local deliveries in the caller's transaction; source rows are written only for newly inserted deliveries. */
    addDeliveries(msgId: string, entries: readonly DeliveryWrite[]): void;
    setDeliverySource(msgId: string, agent: string, source: Exclude<DeliverySource, "unknown">, origin: string | null, at?: string): void;
    /** T913: `agent`'s copy of `msgId` and where it came from; null when `agent` has no copy. */
    deliverySource(msgId: string, agent: string): {
        source: DeliverySource;
        origin: string | null;
    } | null;
    /** T927: `agent`'s own unacked, unarchived copies of mail both sent and received before `before` (a UTC ISO time). */
    private archivable;
    /** T927: what archive would take, changing nothing: counts and up to `sample` ids, oldest first. */
    archivePreview(agent: string, before: string, sample?: number): {
        total: number;
        unread: number;
        read: number;
        needs_reply: number;
        sample: string[];
    };
    /** T927: archive those copies as one batch. Only `agent`'s own deliveries; mail arriving after this call is never in it. */
    archive(agent: string, before: string): {
        batch: string;
        count: number;
    };
    /** T927: restore exactly one of `agent`'s archive batches; returns how many copies came back (0: no such batch for `agent`). */
    unarchive(agent: string, batch: string): number;
    /** T1060: `setDelivery(id, agent, "notified")` for many of one mailbox's messages in a single statement: it only advances a queued or
     *  delivered copy, keeps its note, and fires the same receipt trigger. One row at a time, a batch held the write lock twice as long. */
    markNotified(agent: string, msgIds: readonly string[]): void;
    setDelivery(msgId: string, agent: string, state: DeliveryState, note?: string | null): boolean;
}
export interface MessageRow {
    id: string;
    ts: string;
    from_addr: string;
    thread: string;
    reply_to: string | null;
    kind: string;
    subject: string;
    body: string;
    envelope: string;
    origin: string;
    trust: string;
    authority: string | null;
    received_at: string;
    state?: string;
    /** T913: the reader's copy's source (inbox, search and read fill it in); absent when not looked up. */
    source?: DeliverySource;
    source_origin?: string | null;
}
export {};
