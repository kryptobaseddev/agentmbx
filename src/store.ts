// SQLite store (node:sqlite, WAL). One per host; every mbx process on the host opens it.
import { DatabaseSync, StatementSync } from "node:sqlite";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fchmodSync, fstatSync, ftruncateSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import type { Envelope } from "./envelope.ts";
import { fileId, privatePath } from "./private-files.ts";
import { stage } from "./rpc-stages.ts";
import { version } from "./version.ts";
import { writeLockSeams } from "./write-lock.ts";

export type DeliveryState = "queued" | "delivered" | "notified" | "read" | "acked";
/** T913: a delivery's recorded source; "unknown" is a delivery with no delivery_sources row (legacy or an older writer). */
export type DeliverySource = "direct" | "routed" | "forwarded" | "owner-transferred" | "unknown";
export const isImportedSource = (s: string | null | undefined): boolean => s === "forwarded" || s === "owner-transferred";
/**
 * T913: the one predicate every count, hook notice, wake and reply obligation uses. True when the delivery aliased `d` is live
 * work (direct, routed or unknown); false for imported backlog (forwarded or owner-transferred), which is still listed,
 * searchable and readable, but never wakes and is counted apart.
 */
export const IMPORTED_DELIVERY_SQL = "EXISTS (SELECT 1 FROM delivery_sources ds WHERE ds.msg_id=d.msg_id AND ds.agent=d.agent AND ds.source IN ('forwarded','owner-transferred'))";
/** T927: the delivery aliased `d` was archived by its holder (delivery_archive). Archived mail is still listed with --all, searchable
 *  and readable, but never live: no wake, no notice, no unread, needs-reply or untaken count. Its ack state is untouched. */
export const ARCHIVED_DELIVERY_SQL = "EXISTS (SELECT 1 FROM delivery_archive da WHERE da.msg_id=d.msg_id AND da.agent=d.agent)";
export const LIVE_DELIVERY_SQL = `(NOT ${IMPORTED_DELIVERY_SQL} AND NOT ${ARCHIVED_DELIVERY_SQL})`;
/** T927: a needs-reply message `m` is resolved once the reader (bound address `?`) replied later in its thread, and expired once
 *  past its reply_by (bound now `?`): the optional UTC time a sender puts in the envelope's signed metadata. Neither is pending. */
export const REPLY_RESOLVED_SQL = "EXISTS (SELECT 1 FROM messages r WHERE r.thread=m.thread AND r.from_addr=? AND r.ts >= m.ts AND r.id <> m.id)";
export const REPLY_EXPIRED_SQL = "coalesce(julianday(json_extract(m.envelope,'$.metadata.reply_by')) < julianday(?), 0)";
/** The same predicate for an UPDATE or DELETE on deliveries itself (no `d` alias). */
export const LIVE_DELIVERY_ROW_SQL = LIVE_DELIVERY_SQL.replace(/\bd\./g, "deliveries.");
/** T913: the hook text for unread mail: `N unread`, or `N live / M forwarded unread` while imported backlog is waiting. */
export const unreadPhrase = (live: number, forwarded: number): string => forwarded ? `${live} live / ${forwarded} forwarded unread` : `${live} unread`;

const QUEUE_RECEIPT = `BEGIN
  INSERT INTO receipt_outbox (msg_id,agent,host,state,note,at,next_at)
    SELECT new.msg_id,new.agent,substr(m.from_addr,instr(m.from_addr,'@')+1),new.state,new.note,new.updated_at,new.updated_at
    FROM messages m WHERE m.id=new.msg_id AND m.origin<>'local' AND instr(m.from_addr,'@')>0
      AND new.state IN ('delivered','notified','read','acked'); END;`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY, ts TEXT NOT NULL, from_addr TEXT NOT NULL, thread TEXT NOT NULL, reply_to TEXT,
  kind TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL, envelope TEXT NOT NULL,
  origin TEXT NOT NULL,          -- 'local' or the paired host name it arrived from
  trust TEXT NOT NULL,           -- 'local' | 'verified' | 'legacy'
  authority TEXT,                -- JSON {caps, grant_id, session} when an owner grant verified, else NULL
  received_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS messages_thread ON messages(thread, ts);
CREATE INDEX IF NOT EXISTS messages_received ON messages(received_at);
CREATE INDEX IF NOT EXISTS messages_sender ON messages(from_addr, id);
-- T1179: which messages one sender answered (officeBacklog), without reading each of its messages' rows. Additive: an older
-- reader ignores it (no version change).
CREATE INDEX IF NOT EXISTS messages_reply ON messages(from_addr, reply_to) WHERE reply_to IS NOT NULL;
-- T961: the inbox pages by (ts, id) over a mailbox's deliveries; this covers that sort and the --from and --since filters, so the
-- page is chosen without reading each message's row. Additive: an older reader ignores it (no version change).
CREATE INDEX IF NOT EXISTS messages_page ON messages(id, ts, from_addr);
-- T1060: the daemon looks for relay-move notices (decision messages) every 2 s; without this it read every message each time, on
-- the thread that receives sends. Additive: an older reader ignores it (no version change).
CREATE INDEX IF NOT EXISTS messages_decision ON messages(ts) WHERE kind='decision';
CREATE TRIGGER IF NOT EXISTS messages_writer_version BEFORE INSERT ON messages BEGIN
  SELECT CASE WHEN mbx_writer_schema_version()<3 THEN RAISE(ABORT,'AgentMBX writer schema is stale; restart this process') END; END;
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(subject, body, content='messages', content_rowid='rowid');
CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, subject, body) VALUES (new.rowid, new.subject, new.body); END;
CREATE TABLE IF NOT EXISTS deliveries (   -- one row per (message, recipient agent on THIS host)
  msg_id TEXT NOT NULL REFERENCES messages(id), agent TEXT NOT NULL, state TEXT NOT NULL,
  updated_at TEXT NOT NULL, note TEXT, PRIMARY KEY (msg_id, agent));
CREATE INDEX IF NOT EXISTS deliveries_agent ON deliveries(agent, state);
-- T983: the project backlog seeks only pending delivery states, independently of settled history.
CREATE INDEX IF NOT EXISTS deliveries_pending ON deliveries(state, msg_id, agent) WHERE state <> 'acked';
CREATE TRIGGER IF NOT EXISTS deliveries_writer_version BEFORE INSERT ON deliveries BEGIN
  SELECT CASE WHEN mbx_writer_schema_version()<3 THEN RAISE(ABORT,'AgentMBX writer schema is stale; restart this process') END; END;
-- First visibility ordering only: retained events never authorize current mailbox reads.
CREATE TABLE IF NOT EXISTS mailbox_visibility (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, mailbox TEXT NOT NULL,
  message_id TEXT NOT NULL REFERENCES messages(id), UNIQUE(mailbox, message_id));
CREATE INDEX IF NOT EXISTS mailbox_visibility_mailbox_seq ON mailbox_visibility(mailbox, seq);
-- Retention tombstones (src/retention.ts): visibility positions whose settled message was pruned. Replay reports them
-- as an explicit gap. Additive: stores without it simply have nothing pruned (no schema version change).
CREATE TABLE IF NOT EXISTS mailbox_pruned (
  mailbox TEXT NOT NULL, seq INTEGER NOT NULL, message_id TEXT NOT NULL, pruned_at TEXT NOT NULL, PRIMARY KEY (mailbox, seq)) WITHOUT ROWID;
-- Ids of pruned messages (T167): receive() treats them as duplicates, so a relay restore or a late LAN retry never
-- delivers acked, pruned mail again as new. Kept PRUNED_ID_KEEP_DAYS (src/retention.ts). Additive: no version change.
CREATE TABLE IF NOT EXISTS pruned_ids (id TEXT PRIMARY KEY, pruned_at TEXT NOT NULL) WITHOUT ROWID;
-- T913: where each delivery came from: direct, routed (through an alias), forwarded or owner-transferred (moved by moveUnread,
-- with the mailbox it came from in origin). Additive, no version change: a delivery with no row here is 'unknown' (written
-- before T913 or by an older process) and counts as live work, exactly as before. Never inferred from aliases or recipients.
CREATE TABLE IF NOT EXISTS delivery_sources (
  msg_id TEXT NOT NULL, agent TEXT NOT NULL, source TEXT NOT NULL, origin TEXT, at TEXT NOT NULL, PRIMARY KEY (msg_id, agent)) WITHOUT ROWID;
-- T927: deliveries their holder archived (agentmbx archive --before), by batch so one undo restores exactly that batch. Additive, no
-- version change: archiving changes no delivery state (never an ack) and deletes nothing (never retention).
CREATE TABLE IF NOT EXISTS delivery_archive (
  msg_id TEXT NOT NULL, agent TEXT NOT NULL, batch TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (msg_id, agent)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS delivery_archive_batch ON delivery_archive(agent, batch);
CREATE TRIGGER IF NOT EXISTS deliveries_visibility AFTER INSERT ON deliveries BEGIN
  INSERT OR IGNORE INTO mailbox_visibility (mailbox,message_id) VALUES (new.agent,new.msg_id); END;
CREATE TABLE IF NOT EXISTS outbox (       -- envelopes waiting to reach a paired host
  msg_id TEXT NOT NULL, host TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_at TEXT NOT NULL,
  last_error TEXT, created_at TEXT NOT NULL, PRIMARY KEY (msg_id, host));
CREATE TABLE IF NOT EXISTS agents (       -- agents known on this host and on paired hosts
  name TEXT NOT NULL, host TEXT NOT NULL, role TEXT, cli TEXT, description TEXT, last_seen TEXT,
  state TEXT, harness TEXT, project_keys TEXT, -- verified directory cache (T546); null means unverified
  PRIMARY KEY (name, host));
CREATE TABLE IF NOT EXISTS sessions (     -- live CLI sessions bound to local agents (for wake-up)
  agent TEXT NOT NULL, cli TEXT NOT NULL, session_id TEXT NOT NULL, cwd TEXT, pid INTEGER,
  session_key TEXT, channel INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, PRIMARY KEY (cli, session_id));
CREATE TABLE IF NOT EXISTS identity_leases (
  name TEXT PRIMARY KEY, token TEXT NOT NULL, holder_pid INTEGER NOT NULL, holder_start TEXT NOT NULL,
  key_fp TEXT NOT NULL, cli TEXT NOT NULL, session_id TEXT NOT NULL,
  claimed_at INTEGER NOT NULL, heartbeat_at INTEGER NOT NULL, idle_ttl INTEGER NOT NULL,
  released_at INTEGER, release_reason TEXT);
-- Chosen identities (src/registry.ts, T204): a name exists because someone chose it, with a role. Additive: older
-- runtimes ignore both tables (no schema version change).
CREATE TABLE IF NOT EXISTS identities (
  name TEXT PRIMARY KEY, role TEXT NOT NULL, description TEXT, registered_at TEXT NOT NULL, registered_by TEXT);
CREATE TABLE IF NOT EXISTS identity_projects (
  name TEXT NOT NULL, project TEXT NOT NULL, first_seen TEXT NOT NULL, last_seen TEXT NOT NULL, PRIMARY KEY (name, project));
CREATE INDEX IF NOT EXISTS identity_projects_project ON identity_projects(project, last_seen);
CREATE TABLE IF NOT EXISTS project_leads (  -- owner-signed project lead records (T208); signatures re-verified on every read
  id TEXT PRIMARY KEY, project TEXT NOT NULL, agent TEXT NOT NULL, record TEXT NOT NULL, sig TEXT NOT NULL,
  revocation TEXT, revocation_sig TEXT, received_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS project_leads_project ON project_leads(project);
-- T592: the epoch-fenced lead seat (src/lead-seat.ts). One append-only row per head event; (key, epoch) is the compare-and-swap.
-- Lead modes: owner-signed autonomy settings, scope '*' (global) or a project key, one generation chain per scope.
-- Writes to these and to project_leads need mbx_lead_protocol(), which only runtimes that know the seat register: an older
-- runtime (rolled back, or a retained connection) cannot set, revoke or grant a lead behind the seat's back. Additive: no
-- schema version change, so older runtimes still open and read the store.
CREATE TABLE IF NOT EXISTS lead_seats (
  key TEXT NOT NULL, epoch INTEGER NOT NULL, kind TEXT NOT NULL, ref TEXT NOT NULL, record TEXT, sig TEXT, at TEXT NOT NULL,
  PRIMARY KEY (key, epoch)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS lead_seats_ref ON lead_seats(ref);
CREATE TABLE IF NOT EXISTS lead_modes (
  scope TEXT NOT NULL, gen INTEGER NOT NULL, id TEXT NOT NULL UNIQUE, record TEXT NOT NULL, sig TEXT NOT NULL, received_at TEXT NOT NULL,
  PRIMARY KEY (scope, gen)) WITHOUT ROWID;
CREATE TRIGGER IF NOT EXISTS lead_seats_protocol BEFORE INSERT ON lead_seats BEGIN SELECT mbx_lead_protocol(); END;
CREATE TRIGGER IF NOT EXISTS lead_seats_append_only_update BEFORE UPDATE ON lead_seats BEGIN SELECT RAISE(ABORT,'the lead seat history is append-only'); END;
CREATE TRIGGER IF NOT EXISTS lead_seats_append_only_delete BEFORE DELETE ON lead_seats BEGIN SELECT RAISE(ABORT,'the lead seat history is append-only'); END;
CREATE TRIGGER IF NOT EXISTS lead_modes_protocol BEFORE INSERT ON lead_modes BEGIN SELECT mbx_lead_protocol(); END;
CREATE TRIGGER IF NOT EXISTS project_leads_protocol_insert BEFORE INSERT ON project_leads BEGIN SELECT mbx_lead_protocol(); END;
CREATE TRIGGER IF NOT EXISTS project_leads_protocol_update BEFORE UPDATE OF revocation, revocation_sig, grants, grants_sig ON project_leads BEGIN SELECT mbx_lead_protocol(); END;
-- Project mailboxes (src/project-mailbox.ts, T493): one row per project, keyed by resolveProject(folder).key (the CLEO project id, else
-- the folder). The slot is the reserved name its deliveries carry in the deliveries table; it is never an agent, identity or lease.
-- home_host is the host of the first lead set and never changes. Additive: older runtimes ignore the table (no schema version change).
CREATE TABLE IF NOT EXISTS project_mailboxes (
  key TEXT PRIMARY KEY, slot TEXT NOT NULL UNIQUE, alias TEXT UNIQUE, home_host TEXT NOT NULL,
  source TEXT NOT NULL, folder TEXT, created_at TEXT NOT NULL);
-- The project mailboxes a paired host advertises (src/project-directory.ts, T493 slice 3): verified under that host's pinned key,
-- replaced whole on each refresh. Additive: older runtimes ignore the table (no schema version change).
CREATE TABLE IF NOT EXISTS peer_project_mailboxes (
  host TEXT NOT NULL, slot TEXT NOT NULL, key TEXT, alias TEXT, source TEXT NOT NULL, seen_at TEXT NOT NULL, PRIMARY KEY (host, slot));
CREATE INDEX IF NOT EXISTS peer_project_mailboxes_alias ON peer_project_mailboxes(alias);
-- Cross-host delivery receipts (src/remote-receipts.ts, T218). Every delivery state change of a message from a paired host
-- is queued for that host by these triggers, so every path that moves a delivery (old runtimes included) is covered; the
-- daemon signs and pushes them. Additive: older runtimes ignore the tables (no schema version change).
CREATE TABLE IF NOT EXISTS receipt_outbox (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, msg_id TEXT NOT NULL, agent TEXT NOT NULL, host TEXT NOT NULL, state TEXT NOT NULL,
  note TEXT, at TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_at TEXT NOT NULL, last_error TEXT);
CREATE INDEX IF NOT EXISTS receipt_outbox_due ON receipt_outbox(next_at);
CREATE TRIGGER IF NOT EXISTS deliveries_receipt_insert AFTER INSERT ON deliveries ${QUEUE_RECEIPT}
CREATE TRIGGER IF NOT EXISTS deliveries_receipt_update AFTER UPDATE OF state ON deliveries WHEN new.state<>old.state ${QUEUE_RECEIPT}
-- Same raw state, stronger evidence. Existing stores retain the original state-change trigger.
CREATE TRIGGER IF NOT EXISTS deliveries_receipt_full_read AFTER UPDATE OF state ON deliveries
  WHEN old.state='read' AND new.state='read' AND old.note='metadata' AND new.note IS NOT 'metadata' ${QUEUE_RECEIPT}
CREATE TABLE IF NOT EXISTS remote_receipts (  -- what paired hosts reported for mail this host sent; signed record kept
  msg_id TEXT NOT NULL, recipient TEXT NOT NULL, state TEXT NOT NULL, at TEXT NOT NULL, note TEXT, did TEXT, seq INTEGER NOT NULL,
  record TEXT NOT NULL, sig TEXT NOT NULL, received_at TEXT NOT NULL, PRIMARY KEY (msg_id, recipient));
-- Durable relay client (T166, docs/spec/relay-durability.md §3, §4). Additive: older runtimes ignore them.
-- Nexus mail must keep its original route and approved key even across a sender change.
CREATE TABLE IF NOT EXISTS nexus_mail (
  msg_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE, host TEXT NOT NULL, pubkey TEXT NOT NULL, relay TEXT NOT NULL);
-- relay_wire: the exact sealed bytes for one (message, host, relay), written before the first push and reused on every
-- retry, so a retry is a duplicate at the relay, never a conflict.
CREATE TABLE IF NOT EXISTS relay_wire (
  msg_id TEXT NOT NULL, host TEXT NOT NULL, relay TEXT NOT NULL, target_pubkey TEXT NOT NULL, wire BLOB NOT NULL,
  wire_hash TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (msg_id, host, relay));
-- relay_sent: mail the relay signed an accept for; kept until the target's delivery receipt, an epoch change (re-push)
-- or the sender-side deadline.
CREATE TABLE IF NOT EXISTS relay_sent (
  msg_id TEXT NOT NULL, host TEXT NOT NULL, relay TEXT NOT NULL, target_pubkey TEXT NOT NULL, epoch TEXT NOT NULL,
  seq INTEGER NOT NULL, accept TEXT NOT NULL, sig TEXT NOT NULL, queued_at TEXT NOT NULL, accepted_at TEXT NOT NULL,
  deadline_at TEXT NOT NULL, state TEXT NOT NULL, settled_at TEXT, PRIMARY KEY (msg_id, host));
CREATE INDEX IF NOT EXISTS relay_sent_state ON relay_sent(state, deadline_at);
-- relay_position: how far this host has durably processed its relay queue, per relay and epoch.
CREATE TABLE IF NOT EXISTS relay_position (
  relay TEXT PRIMARY KEY, epoch TEXT NOT NULL, received_through INTEGER NOT NULL, updated_at TEXT NOT NULL);
-- relay_receipt_wire: a delivery receipt signed once for the relay and reused on every retry (a re-signed receipt would
-- be a conflict there).
CREATE TABLE IF NOT EXISTS relay_receipt_wire (seq INTEGER PRIMARY KEY, item_id TEXT NOT NULL, wire BLOB NOT NULL, created_at TEXT NOT NULL);
-- relay_quarantine: relay items this host could not accept; kept, never dropped silently.
CREATE TABLE IF NOT EXISTS relay_quarantine (
  relay TEXT NOT NULL, epoch TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL, item_id TEXT NOT NULL,
  sender_pubkey TEXT NOT NULL, reason TEXT NOT NULL, wire BLOB NOT NULL, at TEXT NOT NULL, PRIMARY KEY (relay, epoch, seq));
-- owner_approvals: requests this host made to the owner's phone; each is answered and used at most once.
CREATE TABLE IF NOT EXISTS owner_approvals (
  id TEXT PRIMARY KEY, request TEXT NOT NULL, hash TEXT NOT NULL,
  status TEXT NOT NULL,          -- 'pending' | 'used' | 'denied'
  approver TEXT, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS peers (
  host TEXT PRIMARY KEY, pubkey TEXT NOT NULL, owner_pubkey TEXT, addr TEXT NOT NULL,
  state TEXT NOT NULL,           -- 'pending' | 'approved'
  code TEXT, nonce_local TEXT, nonce_remote TEXT, created_at TEXT NOT NULL, approved_at TEXT);
CREATE TABLE IF NOT EXISTS grants (id TEXT PRIMARY KEY, sub TEXT NOT NULL, grant TEXT NOT NULL, exp TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS wakes (agent TEXT NOT NULL, thread TEXT, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS audit (at TEXT NOT NULL, event TEXT NOT NULL, detail TEXT);
-- T980: local and remote receipts look up actions for one message. Only index usable actions,
-- so an unrelated malformed historical detail cannot prevent opening the store. Those lookups name this index (INDEXED BY):
-- without statistics SQLite prefers audit_event_at and reads every peer_action row for each message (T1156).
CREATE INDEX IF NOT EXISTS audit_peer_message ON audit(json_extract(detail,'$.msg'))
  WHERE event='peer_action' AND json_valid(detail);
CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
-- Observation-only provenance history, independent of mailbox personas and the expiring v1 taint key.
-- Additive: old runtimes ignore it and keep their existing policy/approval semantics.
CREATE TABLE IF NOT EXISTS session_exposures (
  host TEXT NOT NULL, cli TEXT NOT NULL, session_id TEXT NOT NULL, record TEXT NOT NULL,
  PRIMARY KEY (host, cli, session_id)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS policies (     -- owner-signed collaboration policies (src/policy.ts)
  id TEXT PRIMARY KEY, record TEXT NOT NULL, sig TEXT NOT NULL, owner_fp TEXT NOT NULL, iat TEXT NOT NULL, exp TEXT,
  revoked INTEGER NOT NULL DEFAULT 0, received_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS policy_revocations (id TEXT PRIMARY KEY, target TEXT NOT NULL, iat TEXT NOT NULL, record TEXT NOT NULL, sig TEXT NOT NULL, received_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, record TEXT NOT NULL, sig TEXT NOT NULL, received_at TEXT NOT NULL); -- owner-signed device records
CREATE TABLE IF NOT EXISTS principals (   -- humans by owner key. role: owner (this host takes policies from it) | member | guest | peer-owner
  fp TEXT PRIMARY KEY, pub TEXT NOT NULL, role TEXT NOT NULL, label TEXT, via TEXT NOT NULL, added_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS pair_tokens (  -- one-time pairing tokens (agentmbx pair); only scrypt(token) is stored
  id TEXT PRIMARY KEY, key TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL,
  failures INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL,           -- 'live' | 'used' | 'burned'
  used_by TEXT);
`;

/**
 * Store layout version (PRAGMA user_version). Bump it with every schema change. A process that finds a newer version
 * (an old MCP server still running after an upgrade) refuses to write instead of failing with raw SQL errors.
 */
export const SCHEMA_VERSION = 3;

// Additive columns on version 3. A missing one is added on open; user_version stays 3.
// An older reader ignores the columns, and a version bump would make that reader refuse the store.
// sessions.task and sessions.lane are the live session's CLEO task and phase (T497).
// agents.state/harness/project_keys are the signed directory (T546).
const SCHEMA_COLUMNS = [["sessions", "pid_start"], ["sessions", "task"], ["sessions", "lane"], ["principals", "peer"], ["policy_revocations", "owner_fp"], ["peers", "enc_pub"], ["peers", "prev_keys"], ["agents", "state"], ["agents", "harness"], ["agents", "project_keys"],
  // T543: the CLEO-id key of the folder, derived locally and never signed; NULL when the folder has no id (then the folder is the key).
  ["identity_projects", "project_key"], ["project_leads", "project_key"],
  // T499: the owner-signed grants blob and its signature, on the lead's row. The signed lead record itself is untouched, so an older reader
  // (whose strict LeadRecord parser would drop a record with an extra key) keeps the lead and simply never sees the grants.
  ["project_leads", "grants"], ["project_leads", "grants_sig"],
  // T1178: what Cleo Nexus called this computer when the message came in; NULL means our own name, or mail we sent.
  ["nexus_mail", "our_name"]] as const;
const SCHEMA_OBJECTS = [...SCHEMA.matchAll(/CREATE\s+(?:VIRTUAL\s+)?(?:TABLE|INDEX|TRIGGER)\s+IF NOT EXISTS\s+(\w+)/g)].map(match => match[1]);
const SCHEMA_DEFINITION = createHash("sha256").update(SCHEMA).update(JSON.stringify(SCHEMA_COLUMNS)).digest("hex");
/** Store wait for a lock held by another process. Hooks run with MBX_BUSY_TIMEOUT_MS=150 (src/hook-entry.ts); everything else keeps 5 s. */
export function defaultBusyTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.MBX_BUSY_TIMEOUT_MS);
  return Number.isInteger(n) && n >= 0 && n <= 60_000 && env.MBX_BUSY_TIMEOUT_MS !== "" ? n : 5000;
}
const opening = new AsyncLocalStorage<{ busyTimeoutMs: number; stores: Store[] }>();

/** Startup can yield and retry contention without blocking the transport or leaking a partly constructed node. */
export function withStoreBusyTimeout<T>(busyTimeoutMs: number, fn: () => T): T {
  return opening.run({ busyTimeoutMs, stores: [] }, () => {
    try { return fn(); }
    catch (error) {
      for (const store of opening.getStore()!.stores) try { store.close(); } catch { /* already closed */ }
      throw error;
    }
  });
}

export function isStoreBusy(error: unknown): boolean {
  const e = error as { errcode?: number; code?: string } | null;
  return !!e && (e.code === "SQLITE_BUSY" || e.code === "SQLITE_LOCKED" || (typeof e.errcode === "number" && [5, 6].includes(e.errcode & 255)));
}

/** A positive integer number of milliseconds from the environment, or the fallback (0 allowed when `zero`). */
function envMs(name: string, fallback: number, max: number, zero = false): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  if (zero && /^(0|off)$/i.test(raw)) return 0;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 && n <= max ? n : fallback;
}
/** SQLite's per-statement wait for the write lock (PRAGMA busy_timeout). One source of truth with the hook supervisor: MBX_BUSY_TIMEOUT_MS overrides 5000 (defaultBusyTimeoutMs). */
export const busyTimeoutMs = () => defaultBusyTimeoutMs();
/** The overall budget a one-shot CLI command spends retrying a busy store. MBX_BUSY_DEADLINE_MS overrides 30000. */
export const busyDeadlineMs = () => envMs("MBX_BUSY_DEADLINE_MS", 30_000, 600_000);
/** A write transaction held at least this long is logged (stderr and <home>/slow-tx.log). MBX_SLOW_TX_MS=off disables. */
export const slowTxMs = () => envMs("MBX_SLOW_TX_MS", 1000, 600_000, true);
export const SLOW_TX_LOG_BYTES = 256 * 1024;
/** T1156: the MCP tool whose synchronous handler is running now (its name only), so a slow transaction's log line names it. */
export const slowTxContext: { tool?: string } = {};

/** The store stayed locked by another process past the retry deadline. Nothing this command started was committed. */
export class StoreBusyError extends Error {
  readonly code = "STORE_BUSY";
  readonly retryable = true;
  readonly attempts: number;
  readonly waitedMs: number;
  constructor(attempts: number, waitedMs: number, cause: unknown) {
    super(`the mailbox store stayed locked by another process for ${(waitedMs / 1000).toFixed(1)} s (${attempts} attempt${attempts === 1 ? "" : "s"}); nothing was committed. Retry later (a send with the same --idempotency-key is never sent twice). Find the holder with: agentmbx doctor, or <MBX_HOME>/slow-tx.log`, { cause });
    this.attempts = attempts; this.waitedMs = waitedMs;
  }
}

const sleepSync = (ms: number) => { if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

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
export function withBusyRetry<T>(fn: (leftMs: number) => T, o: BusyRetryOptions = {}): T {
  const now = o.now ?? Date.now, sleep = o.sleep ?? sleepSync, random = o.random ?? Math.random;
  const deadline = o.deadlineMs ?? busyDeadlineMs(), base = Math.max(1, o.baseDelayMs ?? 50), max = Math.max(base, o.maxDelayMs ?? 2000);
  const started = now(), normal = busyTimeoutMs();
  // T939: restore the busy_timeout in effect before the call (a daemon RPC sets one from its caller's deadline), not the default.
  const prior = o.store ? o.store.busyTimeout() : normal;
  for (let attempt = 1, ceiling = base; ; attempt++, ceiling = Math.min(max, ceiling * 2)) {
    const left = deadline - (now() - started);
    if (o.store) o.store.setBusyTimeout(Math.max(1, Math.min(normal, o.sliceMs ?? normal, left)));
    try { return fn(Math.max(1, left)); }
    catch (error) {
      if (!isStoreBusy(error)) throw error;
      const wait = Math.round(ceiling / 2 + random() * (ceiling / 2));
      if (now() - started + wait >= deadline) throw new StoreBusyError(attempt, now() - started, error);
      sleep(wait);
    } finally { if (o.store) try { o.store.setBusyTimeout(prior); } catch { /* a closed store keeps its error */ } }
  }
}

const afterCommits = new WeakMap<object, (() => void)[]>();
/** T949: run `fn` once `db`'s outermost Store transaction commits, or now outside one. If the outermost transaction rolls
 *  back, `fn` is dropped. A rolled-back inner savepoint does not drop what it queued: `fn` still runs when the outer
 *  transaction commits, which costs only one needless push pass. */
export function afterCommit(db: DatabaseSync, fn: () => void): void {
  if (!db.isTransaction) { fn(); return; }
  let queued = afterCommits.get(db);
  if (!queued) afterCommits.set(db, queued = []);
  queued.push(fn);
}

/** T966: prepared statements one Store connection keeps (least recently used out first); the store's own SQL is about 150 texts. */
export const STATEMENT_CACHE_MAX = 256;
export const IDENTITY_CHANGING = "the AgentMBX identity of this computer is being changed. Try again in a moment";

/** T1060: writes between two checkpoints of a deferring connection (about 25 WAL pages each, so under SQLite's own 1000), and the
 *  WAL size at which a commit checkpoints anyway if none ran. */
export const DEFERRED_CHECKPOINT = { writes: 25, backstopPages: 4000 };

/** The checkpoint thread: its own connection, one PASSIVE checkpoint per message. Plain source, so no build ships another file. A
 *  failed one is dropped: a later message, or the backstop, does it. */
const CHECKPOINTER = `const { parentPort, workerData } = require("node:worker_threads"), { DatabaseSync } = require("node:sqlite");
let db;
parentPort.on("message", () => { try { db ??= new DatabaseSync(workerData); db.prepare("PRAGMA wal_checkpoint(PASSIVE)").get(); } catch {} });`;

/**
 * T1060: move this connection's WAL checkpoint off its thread. SQLite checkpoints inside whichever commit passes 1000 WAL pages, so
 * about one send in 30 also copied and synced the backlog while its caller waited; run later on the same thread, it held the next
 * send instead. Call the returned function once a write has been answered: every DEFERRED_CHECKPOINT.writes of them, a PASSIVE
 * checkpoint (it waits for no reader or writer, and holds up neither) runs on a thread of its own, started on first use. Each
 * commit still syncs the WAL exactly as before (synchronous is untouched), so durability does not depend on it.
 */
export function deferCheckpoints(store: Store): () => void {
  store.db.exec(`PRAGMA wal_autocheckpoint=${DEFERRED_CHECKPOINT.backstopPages}`);
  let writes = 0, thread: Worker | null = null;
  return () => {
    if (++writes < DEFERRED_CHECKPOINT.writes) return;
    writes = 0;
    try {
      if (!thread) {
        const w = thread = new Worker(CHECKPOINTER, { eval: true, workerData: store.db.location() });
        w.unref();
        w.on("error", () => { /* its exit follows */ }).on("exit", () => { if (thread === w) thread = null; });
      }
      thread.postMessage(null);
    } catch { /* no thread now: a later write, or the backstop, does it */ }
  };
}

export class Store {
  db: DatabaseSync;
  #rawDb: DatabaseSync;
  #transactionContext = new AsyncLocalStorage<{ active: boolean }>();
  private localHost: string | null = null;
  readonly #home: string;
  private txDepth = 0;
  private txFailure: { error: unknown } | null = null;
  /** T966: this connection's prepared statements by SQL text, most recently used last (see STATEMENT_CACHE_MAX). Only this Store's
   *  own handle fills it and close() empties it, so a statement never outlives or crosses its connection. A statement whose
   *  iterate() ran leaves it (its lazy cursor stays its caller's); every other run resets the statement and clears its bindings. */
  readonly #statements = new Map<string, { raw: StatementSync; guarded: StatementSync }>();
  constructor(home: string, options: { allowIdentityMigration?: boolean; host?: string } = {}) {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    this.#home = home;
    const existed = existsSync(join(home, "mbx.db")), opened = fileId(join(home, "mbx.db"));
    this.#rawDb = new DatabaseSync(join(home, "mbx.db"));
    // Old retained connections lack this function, including previously prepared statements.
    // Visibility inserts therefore fail closed after migration instead of bypassing the ledger.
    this.#rawDb.function("mbx_writer_schema_version", { deterministic: true }, () => SCHEMA_VERSION);
    // T592: lead writes fence runtimes that predate the epoch-fenced lead seat (see lead_seats in SCHEMA).
    this.#rawDb.function("mbx_lead_protocol", { deterministic: true }, () => 2);
    // Guard retained connections AND prepared statements if SQLite aborts an enclosing transaction.
    // Otherwise a caught nested failure can silently turn subsequent statements into autocommit writes.
    const guarded = <T extends object>(target: T): T => new Proxy(target, {
      get: (object, property) => {
        const value = Reflect.get(object, property, object);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          if (this.#transactionContext.getStore()?.active === false) throw new Error("SQLite transaction context is closed; asynchronous continuations cannot use this store");
          if (this.txFailure) throw this.txFailure.error;
          if (this.txDepth && !this.#rawDb.isTransaction) {
            const error = new Error("SQLite transaction ended before its callback returned");
            this.txFailure = { error }; throw error;
          }
          try {
            if (property === "prepare" && object === this.#rawDb && args.length === 1 && typeof args[0] === "string") return this.#prepared(args[0], () => Reflect.apply(value, object, args) as StatementSync, guarded);
            if (property === "iterate" && object instanceof StatementSync && this.#statements.get(object.sourceSQL)?.raw === object) this.#statements.delete(object.sourceSQL);
            const result = Reflect.apply(value, object, args);
            return property === "prepare" || property === "iterate" || property === Symbol.iterator ? guarded(result) : result;
          } catch (error) {
            if (this.txDepth && !this.#rawDb.isTransaction) this.txFailure ??= { error };
            throw error;
          }
        };
      },
    });
    this.db = guarded(this.#rawDb);
    const allowIdentityMigration = options.allowIdentityMigration || process.env.MBX_MIGRATE_IDENTITY_LEASES === "1";
    const assertMigrationAllowed = () => {
      if (!allowIdentityMigration && this.schemaVersion() < 2
        && this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' LIMIT 1").get())
        throw Object.assign(new Error("identity lease migration requires a validated rollout; stop old AgentMBX processes and explicitly set MBX_MIGRATE_IDENTITY_LEASES=1 for the migration"), { code: "IDENTITY_MIGRATION_REQUIRED" });
    };
    try {
      // Connection-local only: contention can occur even while reading the compatibility marker.
      this.db.exec(`PRAGMA busy_timeout=${opening.getStore()?.busyTimeoutMs ?? defaultBusyTimeoutMs()}`);
      // Read the compatibility marker before any schema, journal-mode or permission changes.
      this.assertCurrent();
      // T1187: that read took SQLite's shared lock, which a store in WAL mode keeps, so its file cannot be replaced from here on. One
      // replaced while this waited is closed before any write: its writes would go into the new store's write-ahead log.
      if (opened !== null && fileId(join(home, "mbx.db")) !== opened) throw new Error(IDENTITY_CHANGING);
      assertMigrationAllowed();
      privatePath(home, 0o700);
      privatePath(join(home, "mbx.db"), 0o600, false, existed);
      // T837: a new store returns freed pages (housekeeping.ts compactStore); the mode only takes effect before the first table.
      if (!existed) this.db.exec("PRAGMA auto_vacuum=INCREMENTAL");
      if (this.db.prepare("PRAGMA journal_mode").get()!.journal_mode !== "wal") this.db.exec("PRAGMA journal_mode=WAL");
      this.db.exec("PRAGMA foreign_keys=ON");
      const configPath = join(home, "config.json");
      const host = options.host ?? (existsSync(configPath) ? JSON.parse(readFileSync(configPath, "utf8")).host : null);
      this.localHost = typeof host === "string" && host ? host : null;
      let definitionCurrent = this.schemaVersion() === SCHEMA_VERSION && this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='kv'").get()
        && this.get("schema-definition") === SCHEMA_DEFINITION;
      if (definitionCurrent) {
        // A lost additive index/column still needs repair even when the definition marker survived.
        const objects = new Set(this.db.prepare("SELECT name FROM sqlite_master").all().map(row => row.name));
        definitionCurrent = SCHEMA_OBJECTS.every(name => objects.has(name)) && SCHEMA_COLUMNS.every(([table, column]) =>
          this.db.prepare(`PRAGMA table_info(${table})`).all().some(row => row.name === column))
          && this.db.prepare("PRAGMA table_info(policies)").all().some(row => row.name === "exp" && row.notnull === 0);
      }
      if (!definitionCurrent) this.tx(() => {
        this.assertCurrent(); // another opener may have migrated while we waited for the write lock
        assertMigrationAllowed(); // an old opener may instead have initialized a previously empty database
        this.db.exec(SCHEMA);
        // T537: exp:null is signed evidence of a policy with no expiry. Preserve every
        // retained row byte-for-byte, including invalid/revoked evidence, in one transaction.
        if (this.db.prepare("PRAGMA table_info(policies)").all().some(row => row.name === "exp" && row.notnull === 1)) {
          this.db.exec(`CREATE TABLE policies_nullable (
            id TEXT PRIMARY KEY, record TEXT NOT NULL, sig TEXT NOT NULL, owner_fp TEXT NOT NULL, iat TEXT NOT NULL, exp TEXT,
            revoked INTEGER NOT NULL DEFAULT 0, received_at TEXT NOT NULL);
            INSERT INTO policies_nullable (id,record,sig,owner_fp,iat,exp,revoked,received_at)
              SELECT id,record,sig,owner_fp,iat,exp,revoked,received_at FROM policies;
            DROP TABLE policies;
            ALTER TABLE policies_nullable RENAME TO policies;`);
        }
        if (this.schemaVersion() < 3) {
          // Legacy order is deterministic, not an assertion about historical receipt ordering.
          // Recipient visibility includes ACKed mail. Sender visibility matches MbxNode.canSee.
          this.db.prepare(`INSERT OR IGNORE INTO mailbox_visibility (mailbox,message_id)
            SELECT visible.mailbox,visible.message_id FROM (
              SELECT d.agent mailbox,d.msg_id message_id FROM deliveries d
              UNION
              SELECT CASE WHEN instr(m.from_addr,'@')>0 THEN substr(m.from_addr,1,instr(m.from_addr,'@')-1) ELSE m.from_addr END,m.id
                FROM messages m WHERE m.origin='local' OR substr(m.from_addr,instr(m.from_addr,'@')+1)=?
            ) visible JOIN messages m ON m.id=visible.message_id
            ORDER BY m.received_at,m.id,visible.mailbox`).run(this.localHost);
        }
        // CREATE TABLE IF NOT EXISTS does not add columns; suppress only confirmed existing columns.
        for (const [table, column] of SCHEMA_COLUMNS) {
          if (!this.db.prepare(`PRAGMA table_info(${table})`).all().some(r => r.name === column))
            this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
        }
        if (this.schemaVersion() < SCHEMA_VERSION) {
          this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
          this.db.prepare("INSERT OR REPLACE INTO kv (k, v) VALUES ('schema-upgraded-by', ?)").run(version());
        }
        this.set("schema-definition", SCHEMA_DEFINITION);
      });
      for (const f of ["mbx.db-wal", "mbx.db-shm"]) privatePath(join(home, f), 0o600, true);
    } catch (e) { this.db.close(); throw e; }
    opening.getStore()?.stores.push(this);
  }
  close() { this.#statements.clear(); this.db.close(); }
  /** T966: the cached statement for `sql` on this connection, else `make()`'s, kept (compiling one is 10-20 us; a send prepares
   *  about 25). A failed prepare throws and keeps nothing. */
  #prepared(sql: string, compile: () => StatementSync, guard: (s: StatementSync) => StatementSync): StatementSync {
    const hit = this.#statements.get(sql);
    if (hit) { this.#statements.delete(sql); this.#statements.set(sql, hit); return hit.guarded; }
    const raw = compile(), guarded = guard(raw);
    this.#statements.set(sql, { raw, guarded });
    if (this.#statements.size > STATEMENT_CACHE_MAX) this.#statements.delete(this.#statements.keys().next().value!);
    return guarded;
  }
  /** This connection's SQLite wait for a lock, in ms (PRAGMA busy_timeout). */
  busyTimeout(): number { return Number((this.#rawDb.prepare("PRAGMA busy_timeout").get() as { timeout: number }).timeout); }
  setBusyTimeout(ms: number) { this.#rawDb.exec(`PRAGMA busy_timeout=${Math.max(0, Math.floor(ms))}`); }

  schemaVersion(): number { return (this.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version; }
  /** The agentmbx version that migrated this store to its current schema, when it recorded one. */
  upgradedBy(): string | null {
    try { return (this.db.prepare("SELECT v FROM kv WHERE k='schema-upgraded-by'").get() as { v: string } | undefined)?.v ?? null; }
    catch { return null; } // a store from before this bookkeeping (or before the kv table) simply has none
  }
  /** Throws a clear "restart" error when a newer agentmbx has upgraded the store since this process started. */
  assertCurrent(running?: string) {
    const v = this.schemaVersion();
    if (v <= SCHEMA_VERSION) return;
    const upgradedBy = this.upgradedBy();
    throw Object.assign(new Error(upgradedBy && upgradedBy === running
      ? `the mailbox store was upgraded to schema ${v} by the agentmbx ${running} you are already running; this session loaded its mailbox tools before the upgrade. Restart your CLI session (or reconnect the mbx MCP server) to reload the current tools. Your mail is preserved.`
      : `this mbx server${running ? ` (agentmbx ${running})` : ""} is older than the mailbox store (schema ${v} > ${SCHEMA_VERSION}${upgradedBy ? `, upgraded by agentmbx ${upgradedBy}` : ""}). Update AgentMBX to the current release if your install is behind. Restart your CLI session to load the current mbx tools. Your mail is preserved.`), { code: "STALE_SERVER" });
  }

  tx<T>(fn: () => T): T {
    return this.transaction(fn, false);
  }
  /** A consistent WAL read snapshot that does not reserve the database's writer slot. */
  readTx<T>(fn: () => T): T {
    return this.transaction(fn, true);
  }
  private transaction<T>(fn: () => T, readOnly: boolean): T {
    if (this.#transactionContext.getStore()?.active === false) throw new Error("SQLite transaction context is closed; asynchronous continuations cannot start another transaction");
    if (this.txFailure) throw this.txFailure.error;
    const context = { active: true };
    return this.#transactionContext.run(context, () => {
      const wasReadOnly = readOnly && this.#rawDb.prepare("PRAGMA query_only").get()!.query_only === 1;
      if (readOnly) this.#rawDb.exec("PRAGMA query_only=ON");
      try { return this.runTransaction(fn, readOnly); }
      finally {
        try { if (readOnly && !wasReadOnly) this.#rawDb.exec("PRAGMA query_only=OFF"); }
        finally { context.active = false; }
      }
    });
  }

  private runTransaction<T>(fn: () => T, readOnly: boolean): T {
    if (this.txFailure) throw this.txFailure.error;
    if (fn.constructor.name === "AsyncFunction") throw new Error("Store.tx requires a synchronous callback");
    const depth = this.txDepth, savepoint = `mbx_tx_${depth}`;
    const asked = depth || readOnly ? 0 : performance.now();
    this.db.exec(depth ? `SAVEPOINT ${savepoint}` : readOnly ? "BEGIN" : "BEGIN IMMEDIATE");
    const locked = depth || readOnly ? 0 : performance.now();
    if (locked) { stage("store: begin (write lock)"); writeLockSeams.open++; }
    this.txDepth++;
    let committed = false;
    try {
      const r = fn();
      if (r && typeof (r as { then?: unknown }).then === "function") {
        // Rejection does not cancel a promise. Its inherited context fences later database work.
        void Promise.resolve(r).catch(() => {});
        throw new Error("Store.tx cannot return a thenable");
      }
      const failure = this.txFailure as { error: unknown } | null;
      if (failure) throw failure.error;
      if (!this.#rawDb.isTransaction) throw new Error("SQLite transaction ended before its callback returned");
      if (locked) stage("store: rest of the transaction");
      this.db.exec(depth ? `RELEASE SAVEPOINT ${savepoint}` : "COMMIT");
      if (locked) stage("store: commit (WAL write)");
      committed = !depth;
      return r;
    } catch (e) {
      if (!this.#rawDb.isTransaction) this.txFailure ??= { error: e };
      const original = this.txFailure?.error ?? e;
      try {
        if (this.#rawDb.isTransaction) {
          if (depth) this.#rawDb.exec(`ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint}`);
          else this.#rawDb.exec("ROLLBACK");
        }
      } catch { this.txFailure ??= { error: original }; }
      throw original;
    } finally {
      this.txDepth = depth; if (!depth) this.txFailure = null;
      if (locked) writeLockSeams.open--;
      if (locked) this.noteSlowTransaction(locked - asked, performance.now() - locked);
      const queued = depth ? undefined : afterCommits.get(this.db);
      if (queued) {
        afterCommits.delete(this.db);
        if (committed) for (const fn of queued) try { fn(); } catch { /* advisory work after the commit never fails it */ }
        if (committed) stage("store: after-commit hooks (wake bump touch)");
      }
    }
  }

  /** TBD-SEND: one line per write transaction that held the store's write lock for MBX_SLOW_TX_MS or longer (default 1 s), so the
   *  process behind "database is locked" can be found. Written after the lock is released; it never fails the transaction. */
  private noteSlowTransaction(waitedMs: number, heldMs: number) {
    const threshold = slowTxMs();
    if (!threshold || heldMs < threshold) return;
    // T1060: the functions that ran the transaction (still on the stack here, nearest first), so a slow one names its code.
    const at = [...(new Error().stack ?? "").matchAll(/^\s+at (?:async )?([\w.$#]+) \(.*?([\w.-]+):\d+:\d+\)$/gm)]
      .filter((m) => !/^(store\.[jt]s|async_context_frame|async_hooks)$/.test(m[2]!)).slice(0, 4).map((m) => m[1]).join(" < ");
    const detail = { pid: process.pid, command: process.argv.slice(2, 4).join(" ").slice(0, 80) || "(library)", held_ms: Math.round(heldMs), waited_ms: Math.round(waitedMs), ...(slowTxContext.tool ? { tool: slowTxContext.tool } : {}), ...(at ? { at } : {}) };
    try { process.stderr.write(`[mbx] slow write transaction: held the store write lock ${detail.held_ms} ms (pid ${detail.pid}, ${detail.command})\n`); } catch { /* closed stderr */ }
    let fd: number | undefined;
    try {
      const line = `${new Date().toISOString()} ${JSON.stringify(detail)}\n`;
      fd = openSync(join(this.#home, "slow-tx.log"), constants.O_CREAT | constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
      if (!fstatSync(fd).isFile()) return;
      fchmodSync(fd, 0o600);
      if (fstatSync(fd).size + Buffer.byteLength(line) > SLOW_TX_LOG_BYTES) ftruncateSync(fd, 0);
      writeSync(fd, line);
    } catch { /* diagnostics never fail a committed transaction */ }
    finally { if (fd !== undefined) try { closeSync(fd); } catch { /* already closed */ } }
  }

  audit(event: string, detail: unknown = null) {
    this.db.prepare("INSERT INTO audit (at,event,detail) VALUES (?,?,?)").run(new Date().toISOString(), event, detail == null ? null : JSON.stringify(detail));
  }

  get(k: string): string | undefined { return (this.db.prepare("SELECT v FROM kv WHERE k=?").get(k) as { v: string } | undefined)?.v; }
  set(k: string, v: string) { this.db.prepare("INSERT INTO kv (k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(k, v); }

  hasMessage(id: string) { return !!this.db.prepare("SELECT 1 FROM messages WHERE id=?").get(id); }
  /** This host stored the message once and retention pruned it (a tombstone, src/retention.ts). */
  wasPruned(id: string) { return !!this.db.prepare("SELECT 1 FROM pruned_ids WHERE id=?").get(id); }

  /** Insert once (id dedupe). Returns false when the id was already stored. */
  insertMessage(e: Envelope, origin: string, trust: string, authority: unknown | null): boolean {
    return this.tx(() => {
      const r = this.db.prepare(`INSERT OR IGNORE INTO messages (id,ts,from_addr,thread,reply_to,kind,subject,body,envelope,origin,trust,authority,received_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(e.id, e.ts, e.from, e.thread, e.reply_to, e.kind, e.subject, e.body,
        JSON.stringify(e), origin, trust, authority == null ? null : JSON.stringify(authority), new Date().toISOString());
      // A duplicate must not grant visibility from a different caller-supplied envelope.
      if (r.changes > 0) {
        const [sender, host] = e.from.split("@");
        if (origin === "local" || host === this.localHost)
          this.db.prepare("INSERT OR IGNORE INTO mailbox_visibility (mailbox,message_id) VALUES (?,?)").run(sender, e.id);
      }
      return r.changes > 0;
    });
  }

  /** Deliver once. T913: a new delivery records its source (default direct); null leaves it unknown (a legacy import). An
   *  existing delivery keeps its state and its source. */
  addDelivery(msgId: string, agent: string, state: DeliveryState = "delivered", source: { source: Exclude<DeliverySource, "unknown">; origin?: string | null } | null = { source: "direct" }) {
    const at = new Date().toISOString();
    const r = this.db.prepare("INSERT OR IGNORE INTO deliveries (msg_id,agent,state,updated_at,note) VALUES (?,?,?,?,NULL)").run(msgId, agent, state, at);
    if (r.changes > 0 && source) this.setDeliverySource(msgId, agent, source.source, source.origin ?? null, at);
  }

  setDeliverySource(msgId: string, agent: string, source: Exclude<DeliverySource, "unknown">, origin: string | null, at = new Date().toISOString()) {
    this.db.prepare("INSERT OR REPLACE INTO delivery_sources (msg_id,agent,source,origin,at) VALUES (?,?,?,?,?)").run(msgId, agent, source, origin, at);
  }

  /** T913: `agent`'s copy of `msgId` and where it came from; null when `agent` has no copy. */
  deliverySource(msgId: string, agent: string): { source: DeliverySource; origin: string | null } | null {
    const row = this.db.prepare(`SELECT ds.source, ds.origin FROM deliveries d LEFT JOIN delivery_sources ds ON ds.msg_id=d.msg_id AND ds.agent=d.agent
      WHERE d.msg_id=? AND d.agent=?`).get(msgId, agent) as { source: DeliverySource | null; origin: string | null } | undefined;
    return row ? { source: row.source ?? "unknown", origin: row.origin } : null;
  }

  /** T927: `agent`'s own unacked, unarchived copies of mail both sent and received before `before` (a UTC ISO time). */
  private archivable(agent: string, before: string) {
    return { sql: `FROM deliveries d JOIN messages m ON m.id=d.msg_id WHERE d.agent=? AND d.state <> 'acked' AND m.ts < ? AND m.received_at < ? AND NOT ${ARCHIVED_DELIVERY_SQL}`, args: [agent, before, before] };
  }

  /** T927: what archive would take, changing nothing: counts and up to `sample` ids, oldest first. */
  archivePreview(agent: string, before: string, sample = 10): { total: number; unread: number; read: number; needs_reply: number; sample: string[] } {
    const q = this.archivable(agent, before);
    const c = this.db.prepare(`SELECT count(*) total, coalesce(sum(d.state <> 'read'), 0) unread, coalesce(sum(d.state = 'read'), 0) read,
      coalesce(sum(json_extract(m.envelope,'$.needs_reply') = 1), 0) needs_reply ${q.sql}`).get(...q.args) as { total: number; unread: number; read: number; needs_reply: number };
    const ids = (this.db.prepare(`SELECT m.id ${q.sql} ORDER BY m.ts, m.id LIMIT ?`).all(...q.args, sample) as { id: string }[]).map((r) => r.id);
    return { ...c, sample: ids };
  }

  /** T927: archive those copies as one batch. Only `agent`'s own deliveries; mail arriving after this call is never in it. */
  archive(agent: string, before: string): { batch: string; count: number } {
    const q = this.archivable(agent, before), batch = `arc_${randomUUID().replace(/-/g, "").slice(0, 16)}`, at = new Date().toISOString();
    return this.tx(() => {
      const count = Number(this.db.prepare(`INSERT INTO delivery_archive (msg_id,agent,batch,at) SELECT d.msg_id, d.agent, ?, ? ${q.sql}`).run(batch, at, ...q.args).changes);
      this.audit("mailbox.archived", { agent, batch, before, count });
      return { batch, count };
    });
  }

  /** T927: restore exactly one of `agent`'s archive batches; returns how many copies came back (0: no such batch for `agent`). */
  unarchive(agent: string, batch: string): number {
    return this.tx(() => {
      const count = Number(this.db.prepare("DELETE FROM delivery_archive WHERE agent=? AND batch=?").run(agent, batch).changes);
      if (count) this.audit("mailbox.unarchived", { agent, batch, count });
      return count;
    });
  }

  /** T1060: `setDelivery(id, agent, "notified")` for many of one mailbox's messages in a single statement: it only advances a queued or
   *  delivered copy, keeps its note, and fires the same receipt trigger. One row at a time, a batch held the write lock twice as long. */
  markNotified(agent: string, msgIds: readonly string[]) {
    this.db.prepare(`UPDATE deliveries SET state='notified', updated_at=? WHERE agent=? AND state IN ('queued','delivered')
      AND msg_id IN (SELECT value FROM json_each(?))`).run(new Date().toISOString(), agent, JSON.stringify(msgIds));
  }

  setDelivery(msgId: string, agent: string, state: DeliveryState, note: string | null = null) {
    const order = ["queued", "delivered", "notified", "read", "acked"];
    const rank = order.indexOf(state);
    if (rank <= 0) return false;
    const earlier = order.slice(0, rank);
    // Check and advance in one statement: another MCP/daemon process may ack while a wake is in flight.
    // T781: "stalled" describes a wake that reached nobody. Once the mail is read or acked it is no longer true, and the
    // receipt_outbox trigger would otherwise sign "read, stalled" for the sender.
    const fullRead = state === "read" && note !== "metadata";
    const cleared = state === "read" || state === "acked" ? "CASE WHEN note IN ('stalled','untaken','metadata') THEN NULL ELSE note END" : "note";
    const result = this.db.prepare(`UPDATE deliveries SET state=?, updated_at=?, note=COALESCE(?,${cleared})
      WHERE msg_id=? AND agent=? AND (state IN (${earlier.map(() => "?").join(",")})${fullRead ? " OR (state='read' AND note='metadata')" : ""})`)
      .run(state, new Date().toISOString(), note, msgId, agent, ...earlier);
    return result.changes > 0;
  }
}

export interface MessageRow {
  id: string; ts: string; from_addr: string; thread: string; reply_to: string | null; kind: string; subject: string;
  body: string; envelope: string; origin: string; trust: string; authority: string | null; received_at: string;
  state?: string;
  /** T913: the reader's copy's source (inbox, search and read fill it in); absent when not looked up. */
  source?: DeliverySource; source_origin?: string | null;
}
