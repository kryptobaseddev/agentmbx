// Consumer checkpoints for session catch-up (T145, spec docs/spec/session-catchup.md, T156-T158).
// One kv record per identity name holds a replay position; fetch pages like replay, commit advances
// monotonically. Catch-up never acks, marks read, or grants authority.
import { createHash } from "node:crypto";
import { parseReplayFrame, replayMaximum } from "./replay.ts";
import type { IdentityLease } from "./identity-leases.ts";
import { ARCHIVED_DELIVERY_SQL, type Store } from "./store.ts";

export const catchupKey = (name: string) => `catchup:${name}`;
/** The catch-up scope is the unfiltered replay scope; commits from filtered replay pages are refused. */
export const CATCHUP_FILTER = createHash("sha256").update(JSON.stringify([null, null, null, null])).digest("hex");
/** Above this gap (or this age since the last captured page) the guided hint points at mbx_inbox first. */
export const CATCHUP_HINT_MAX_MESSAGES = 500;
export const CATCHUP_HINT_MAX_AGE_MS = 7 * 86_400_000;

/**
 * T943 (T928 design item 4): the one offline retry horizon AgentMBX and cleo sync share, the default relay retention
 * (14 days) plus its dedup grace (7 days). Past it the relay may have dropped both the item and its dedup record, so a
 * checkpoint last advanced at or beyond it answers RESYNC_REQUIRED instead of paging. cleo sync imports it from the package root.
 */
export const RESYNC_HORIZON_DAYS = 21;
export const RESYNC_HORIZON_MS = RESYNC_HORIZON_DAYS * 86_400_000;

export interface CatchupRecord { v: 1; epoch: string; position: number; filter: string; updated_at: number; by: string }

const fail = (code: string, message: string): never => { throw Object.assign(new Error(message), { code }); };

export function readCatchup(store: Store, name: string): CatchupRecord | null {
  const raw = store.get(catchupKey(name));
  if (!raw) return null;
  try {
    const r = JSON.parse(raw) as CatchupRecord;
    return r && r.v === 1 && typeof r.epoch === "string" && Number.isSafeInteger(r.position) && r.position >= 0
      && r.filter === CATCHUP_FILTER && Number.isSafeInteger(r.updated_at) && typeof r.by === "string" ? r : null;
  } catch { return null; }
}

const anchorOf = (lease: IdentityLease | null | undefined): number | null =>
  lease ? lease.released_at ?? lease.heartbeat_at : null;

/**
 * First-use origin (spec R3): the highest visibility seq whose message first appeared at or before the
 * identity was last held (its prior lease's release, or last heartbeat on a crash). Nothing missed by a
 * crashed holder is thrown away. An identity with no anchor (never held) starts at the current max.
 */
export function initCatchup(store: Store, name: string, prior: IdentityLease | null | undefined, by: string, now = Date.now()): CatchupRecord {
  const epoch = store.get("replay:epoch") ?? fail("CURSOR_EXPIRED", "Replay generation is unavailable; initialize this store before catch-up");
  const maximum = replayMaximum(store, name);
  const anchor = anchorOf(prior);
  let position = maximum, origin = "never-held: start at the current end";
  if (anchor !== null) {
    const iso = new Date(anchor).toISOString();
    // received_at (when the message became visible on this host), not the sender's ts: queued
    // cross-host mail can carry an old sender timestamp while arriving after later local mail.
    const row = store.db.prepare(`SELECT MAX(v.seq) seq FROM mailbox_visibility v JOIN messages m ON m.id=v.message_id
      WHERE v.mailbox=? AND m.received_at<=?`).get(name, iso) as { seq: number | null } | undefined;
    position = Number(row?.seq ?? 0);
    origin = `last-held ${iso}`;
  }
  const record: CatchupRecord = { v: 1, epoch, position, filter: CATCHUP_FILTER, updated_at: now, by };
  store.set(catchupKey(name), JSON.stringify(record));
  store.audit("catchup.init", { name, position, origin, by });
  return record;
}

/** Lazily initialize at fetch time when claim time did not (identities claimed outside the MCP path). */
export function ensureCatchup(store: Store, name: string, lease: IdentityLease | null | undefined, by: string): CatchupRecord {
  return readCatchup(store, name) ?? initCatchup(store, name, lease, by);
}

/** Messages first-visible after the committed position; O(rows-after-position), safe on any state. */
export function missedCount(store: Store, name: string): { missed: number; ageMs: number | null } {
  const record = readCatchup(store, name);
  if (!record) return { missed: 0, ageMs: null };
  // Seq is a global autoincrement: count this mailbox's own rows after the position, plus pruned tombstones.
  const visible = Number(store.db.prepare("SELECT COUNT(*) n FROM mailbox_visibility WHERE mailbox=? AND seq>?").get(name, record.position)!.n);
  const pruned = Number(store.db.prepare("SELECT COUNT(*) n FROM mailbox_pruned WHERE mailbox=? AND seq>?").get(name, record.position)!.n);
  return { missed: visible + pruned, ageMs: Date.now() - record.updated_at };
}

/** Bounded guided-start hint for dedicated sessions (spec R11/R12); null when nothing is missed. */
export function catchupHint(store: Store, name: string): string | null {
  const { missed, ageMs } = missedCount(store, name);
  if (!missed) return null;
  const record = readCatchup(store, name);
  const since = record ? new Date(record.updated_at).toISOString().slice(0, 10) : "the last captured page";
  if (missed > CATCHUP_HINT_MAX_MESSAGES || (ageMs !== null && ageMs > CATCHUP_HINT_MAX_AGE_MS))
    return `[mbx] ${name} has ${missed} message(s) since ${record ? new Date(record.updated_at).toISOString().slice(0, 19) + "Z" : since} not caught up on — over the guided limit. Check mbx_inbox first; mbx_catchup (bounded history replay) is optional.`;
  return `[mbx] ${name} has ${missed} message(s) since ${new Date(record!.updated_at).toISOString().slice(0, 19)}Z not caught up on; call mbx_catchup to page through them, and commit each page (commit: <next_cursor>) after capturing it. mbx_inbox still shows what needs handling.`;
}

/** Visible and retention-pruned positions after `position`: what a checkpoint there has not captured. */
function uncaptured(store: Store, mailbox: string, position: number): { visible: number; pruned: number } {
  return { visible: Number(store.db.prepare("SELECT COUNT(*) n FROM mailbox_visibility WHERE mailbox=? AND seq>?").get(mailbox, position)!.n),
    pruned: Number(store.db.prepare("SELECT COUNT(*) n FROM mailbox_pruned WHERE mailbox=? AND seq>?").get(mailbox, position)!.n) };
}

/**
 * T943: a consumer away at or beyond RESYNC_HORIZON_MS refuses to page or commit with a typed RESYNC_REQUIRED, so a
 * long absence is never paged over silently. Away is measured from when the checkpoint stopped covering the mailbox:
 * the later of its last advance and the arrival of the first mail after it. A caught-up checkpoint (nothing after it)
 * is never away, however long the mailbox was quiet. Recovery is explicit: restart "now" reports what it passes over
 * and the open mail, then starts a fresh cursor at the end; restart "all" replays from the beginning.
 */
export function assertCatchupFresh(store: Store, mailbox: string, record: CatchupRecord, now = Date.now()): void {
  if (now - record.updated_at < RESYNC_HORIZON_MS) return;
  const left = uncaptured(store, mailbox, record.position);
  if (!left.visible && !left.pruned) return;
  // A pruned-only gap has no arrival time here: it counts from the last advance (fails closed).
  const first = store.db.prepare(`SELECT m.received_at at FROM mailbox_visibility v JOIN messages m ON m.id=v.message_id
    WHERE v.mailbox=? AND v.seq>? ORDER BY v.seq LIMIT 1`).get(mailbox, record.position) as { at: string } | undefined;
  const arrived = first && !left.pruned ? Date.parse(first.at) : NaN;
  const since = Number.isFinite(arrived) ? Math.max(record.updated_at, arrived) : record.updated_at;
  const away = now - since;
  if (away < RESYNC_HORIZON_MS) return;
  throw Object.assign(new Error(`This checkpoint has not covered this mailbox for ${Math.floor(away / 86_400_000)} day(s), at or beyond the ${RESYNC_HORIZON_DAYS}-day retry horizon: mail may have expired upstream. Call mbx_catchup with restart "now" for the open mail and a fresh cursor (restart "all" replays from the beginning); mbx_replay still reads the history.`), {
    code: "RESYNC_REQUIRED",
    resync_required: { reason: "away_past_horizon", away_ms: away, horizon_ms: RESYNC_HORIZON_MS, last_captured_at: new Date(record.updated_at).toISOString(),
      position: record.position, missed: left.visible + left.pruned },
  });
}

/**
 * Advance the checkpoint to a page the agent durably captured (spec R8). Monotonic only: rewinds fail,
 * identical re-commits are no-ops, and a rotated epoch refuses the commit until an explicit restart.
 */
/**
 * A fetch that does not pass `commit` leaves the checkpoint where it was, so the next fetch
 * repeats this page. Say that, and say the exact argument that advances it.
 */
export function catchupUnchanged(nextCursor: string): { unchanged: true; hint: string } {
  return {
    unchanged: true,
    hint: `This page is unchanged because the checkpoint was not committed. After you capture it, call mbx_catchup with commit set to this next_cursor: ${nextCursor}. Fetching again without commit returns this same page.`,
  };
}

/** A cursor that does not decode is a format error, not a different mailbox. */
function parseCatchupCursor(cursor: string): ReturnType<typeof parseReplayFrame> {
  try {
    return parseReplayFrame(cursor);
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "CURSOR_INVALID") {
      fail("CURSOR_MALFORMED", "Catch-up cursor is malformed or corrupt. Restart from the checkpoint: call mbx_catchup with no cursor.");
    }
    throw err;
  }
}

export function commitCatchup(store: Store, name: string, cursor: string, by: string, now = Date.now()): { from: number; to: number; noop: boolean } {
  const record = readCatchup(store, name) ?? fail("CURSOR_INVALID", "no catch-up checkpoint for this identity; call mbx_catchup without commit first");
  const epoch = store.get("replay:epoch") ?? fail("CURSOR_EXPIRED", "Replay generation is unavailable; initialize this store before catch-up");
  const frame = parseCatchupCursor(cursor);
  if (frame.mailbox !== name || frame.filter !== CATCHUP_FILTER) fail("CURSOR_SCOPE_MISMATCH", "catch-up commits must come from this identity's unfiltered catch-up pages");
  if (frame.epoch !== epoch) fail("CURSOR_EXPIRED", "the store was restored or reset; restart catch-up explicitly (restart: all | now)");
  assertCatchupFresh(store, name, record, now);
  if (frame.end > replayMaximum(store, name)) fail("CURSOR_INVALID", "catch-up commit exceeds available history");
  if (frame.position < record.position) fail("CURSOR_INVALID", "catch-up commits never rewind; the stored checkpoint is ahead of this cursor");
  if (frame.position === record.position) return { from: record.position, to: frame.position, noop: true };
  const next: CatchupRecord = { v: 1, epoch, position: frame.position, filter: CATCHUP_FILTER, updated_at: now, by };
  store.set(catchupKey(name), JSON.stringify(next));
  store.audit("catchup.advance", { name, from: record.position, to: frame.position, by });
  return { from: record.position, to: frame.position, noop: false };
}

/** Explicit restart after epoch rotation or operator decision; audited, never silent. */
export function restartCatchup(store: Store, name: string, mode: "all" | "now", by: string, now = Date.now()): RestartedCatchup {
  return restartAt(store, catchupKey(name), readCatchup(store, name), name, mode, by, now);
}

/** Bound on the open-mail snapshot a restart returns; mbx_inbox lists the rest. */
export const RESTART_OPEN_LIMIT = 50;
export type RestartedCatchup = CatchupRecord & { skipped: { visible: number; pruned: number }; open: { total: number; ids: string[] } };

/**
 * T943: a restart says what it passes over (positions after the old checkpoint, none for "all") and returns the
 * mailbox's open (unacked, unarchived) mail, oldest first and bounded, so a resync reconciles against what still needs
 * handling. The fresh cursor starts at the end (or 0), never replays a captured page as new, and nothing is acked.
 */
function restartAt(store: Store, key: string, prior: CatchupRecord | null, mailbox: string, mode: "all" | "now", by: string, now: number): RestartedCatchup {
  const epoch = store.get("replay:epoch") ?? fail("CURSOR_EXPIRED", "Replay generation is unavailable; initialize this store before catch-up");
  const position = mode === "now" ? replayMaximum(store, mailbox) : 0;
  const skipped = mode === "now" && prior && prior.epoch === epoch && prior.position < position
    ? uncaptured(store, mailbox, prior.position) : { visible: 0, pruned: 0 };
  const open = `FROM deliveries d WHERE d.agent=? AND d.state <> 'acked' AND NOT ${ARCHIVED_DELIVERY_SQL}`;
  const total = Number(store.db.prepare(`SELECT COUNT(*) n ${open}`).get(mailbox)!.n);
  const ids = (store.db.prepare(`SELECT d.msg_id id ${open} ORDER BY d.rowid LIMIT ?`).all(mailbox, RESTART_OPEN_LIMIT) as { id: string }[]).map((r) => r.id);
  const record: CatchupRecord = { v: 1, epoch, position, filter: CATCHUP_FILTER, updated_at: now, by };
  store.set(key, JSON.stringify(record));
  store.audit("catchup.restart", { name: mailbox, mode, position, skipped, by });
  return { ...record, skipped, open: { total, ids } };
}

/** Rename carries the checkpoint with the identity (spec R4); release, retire and forward never touch it. */
export function moveCatchup(store: Store, from: string, to: string): void {
  const raw = store.get(catchupKey(from));
  if (raw === undefined) return;
  store.set(catchupKey(to), raw);
  store.db.prepare("DELETE FROM kv WHERE k=?").run(catchupKey(from));
  store.audit("catchup.move", { from, to });
}

/** One checkpoint per project slot. A new lead does not inherit it, and a rename never moves it. */
export const projectCatchupKey = (slot: string) => `catchup:project:${slot}`;

function readProject(store: Store, slot: string): CatchupRecord | null {
  const raw = store.get(projectCatchupKey(slot));
  if (!raw) return null;
  try {
    const r = JSON.parse(raw) as CatchupRecord;
    return r && r.v === 1 && typeof r.epoch === "string" && Number.isSafeInteger(r.position) && r.position >= 0
      && r.filter === CATCHUP_FILTER && Number.isSafeInteger(r.updated_at) && typeof r.by === "string" ? r : null;
  } catch { return null; }
}

export function readProjectCatchup(store: Store, slot: string): CatchupRecord | null {
  return readProject(store, slot);
}

/**
 * First project checkpoint: the current end, the same rule as an identity that was never held.
 * Earlier history, including acknowledged mail, is `mbx_replay` with no cursor.
 */
export function ensureProjectCatchup(store: Store, slot: string, by: string, now = Date.now()): CatchupRecord {
  const existing = readProject(store, slot);
  if (existing) return existing;
  const epoch = store.get("replay:epoch") ?? fail("CURSOR_EXPIRED", "Replay generation is unavailable; initialize this store before catch-up");
  const position = replayMaximum(store, slot);
  const record: CatchupRecord = { v: 1, epoch, position, filter: CATCHUP_FILTER, updated_at: now, by };
  store.set(projectCatchupKey(slot), JSON.stringify(record));
  store.audit("catchup.init", { name: slot, position, origin: "project: start at the current end", by });
  return record;
}

export function commitProjectCatchup(store: Store, slot: string, cursor: string, by: string, now = Date.now()): { from: number; to: number; noop: boolean } {
  const record = readProject(store, slot) ?? fail("CURSOR_INVALID", "no project catch-up checkpoint; call mbx_catchup without commit first");
  const epoch = store.get("replay:epoch") ?? fail("CURSOR_EXPIRED", "Replay generation is unavailable; initialize this store before catch-up");
  const frame = parseCatchupCursor(cursor);
  if (frame.mailbox !== slot || frame.filter !== CATCHUP_FILTER) fail("CURSOR_SCOPE_MISMATCH", "catch-up commits must come from this project mailbox's unfiltered catch-up pages");
  if (frame.epoch !== epoch) fail("CURSOR_EXPIRED", "the store was restored or reset; restart catch-up explicitly (restart: all | now)");
  assertCatchupFresh(store, slot, record, now);
  if (frame.end > replayMaximum(store, slot)) fail("CURSOR_INVALID", "catch-up commit exceeds available history");
  if (frame.position < record.position) fail("CURSOR_INVALID", "catch-up commits never rewind; the stored checkpoint is ahead of this cursor");
  if (frame.position === record.position) return { from: record.position, to: frame.position, noop: true };
  const next: CatchupRecord = { v: 1, epoch, position: frame.position, filter: CATCHUP_FILTER, updated_at: now, by };
  store.set(projectCatchupKey(slot), JSON.stringify(next));
  store.audit("catchup.advance", { name: slot, from: record.position, to: frame.position, by });
  return { from: record.position, to: frame.position, noop: false };
}

export function restartProjectCatchup(store: Store, slot: string, mode: "all" | "now", by: string, now = Date.now()): RestartedCatchup {
  return restartAt(store, projectCatchupKey(slot), readProject(store, slot), slot, mode, by, now);
}
