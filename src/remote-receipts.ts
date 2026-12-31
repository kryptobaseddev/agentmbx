// Cross-host delivery receipts (T218, epic T214). A message sent to an agent on a paired host used to end, for its sender,
// at "handed-over": the other host's daemon knew whether the agent got it, read it and acted on it, but nobody told the
// sender. Now every delivery state change of a remote-origin message is queued (by a trigger on deliveries, so every path
// that moves a delivery is covered, old runtimes included) and pushed back to the sending host as a receipt signed by
// this host's key. The record is the relay receipt envelope agreed for T164, so the relay carries the same bytes.
import { z } from "zod";
import { canonical, signData, verifyData } from "./crypto.ts";
import { NEXUS_HOST_RE } from "./owner-approval.ts";
import { nexusSenderAdmitted } from "./nexus-sender.ts";
import type { NexusSender } from "./nexus-types.ts";
import { NAME_RE } from "./envelope.ts";
import { DID_MAX, RETRY_HOURS, type MbxNode } from "./node.ts";
import { isSlotName } from "./project-slot.ts";
import { answerWait, type AnswerWait } from "./answer-wait.ts";
import { LIVE_DELIVERY_SQL } from "./store.ts";

export const RECEIPT_STATES = ["delivered", "notified", "read", "acked"] as const;
export type ReceiptState = typeof RECEIPT_STATES[number];
const rank = (s: string) => RECEIPT_STATES.indexOf(s as ReceiptState);
/** One message can't fan out into more receipt rows than this per host (a paired host can't grow our table at will). */
export const MAX_RECIPIENTS_PER_HOST = 200;
export const RECEIPT_BATCH = 200;
const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

const Recipient = z.string().max(127).refine((a) => { const [n, h, ...rest] = a.split("@"); return !rest.length && (n === "owner" || NAME_RE.test(n)) && (HOST_RE.test(h ?? "") || NEXUS_HOST_RE.test(h ?? "")); }, "recipient must be name@host");
export const ReceiptRecord = z.object({
  v: z.literal(1), type: z.literal("receipt"), msg: z.string().min(10).max(40), recipient: Recipient,
  state: z.enum(RECEIPT_STATES), at: z.string().datetime(), note: z.string().max(500).optional(), did: z.string().max(DID_MAX).optional(),
  seq: z.number().int().positive(),
}).strict();
export type ReceiptRecord = z.infer<typeof ReceiptRecord>;
export interface SignedReceipt { rec: ReceiptRecord; sig: string }

interface OutRow { seq: number; msg_id: string; agent: string; host: string; state: string; note: string | null; at: string; attempts: number }

/** The did line the recipient recorded when it acked (audit peer_action), if any. */
function didFor(node: MbxNode, msg: string, agent: string): string | undefined {
  const r = node.store.db.prepare(`SELECT json_extract(detail,'$.did') d FROM audit INDEXED BY audit_peer_message WHERE event='peer_action' AND json_valid(detail)
    AND json_extract(detail,'$.msg')=? AND json_extract(detail,'$.recipient')=? ORDER BY at DESC LIMIT 1`).get(msg, agent) as { d: string | null } | undefined;
  return r?.d ? r.d.slice(0, DID_MAX) : undefined;
}

/** Build and sign the receipt for one queued row. */
export function signReceipt(node: MbxNode, row: Pick<OutRow, "seq" | "msg_id" | "agent" | "state" | "note" | "at">, host = node.host): SignedReceipt {
  const did = row.state === "acked" ? didFor(node, row.msg_id, row.agent) : undefined;
  const rec = ReceiptRecord.parse({ v: 1, type: "receipt", msg: row.msg_id, recipient: `${row.agent}@${host}`, state: row.state, at: row.at,
    ...(row.note ? { note: row.note.slice(0, 500) } : {}), ...(did ? { did } : {}), seq: row.seq });
  return { rec, sig: signData(node.key.privateKey, canonical(rec)) };
}

/** Due receipts, oldest first, grouped by the host they are owed to. Rows past RETRY_HOURS are dropped (receipts are advisory). */
export function dueReceipts(node: MbxNode, now = Date.now()): Map<string, OutRow[]> {
  const expired = node.store.db.prepare("DELETE FROM receipt_outbox WHERE at < ?").run(new Date(now - RETRY_HOURS * 3_600_000).toISOString()).changes;
  if (expired) node.store.audit("receipt.expired", { count: Number(expired), hours: RETRY_HOURS });
  // relay bytes of a receipt that is no longer owed (expired here, retired by doctor --fix, or left by 0.5.5/0.5.6) (T333)
  node.store.db.prepare("DELETE FROM relay_receipt_wire WHERE seq NOT IN (SELECT seq FROM receipt_outbox)").run();
  const due = new Date(now).toISOString(), by = new Map<string, OutRow[]>();
  // one batch per host per pass, so a host with a large backlog never starves the others
  const lan = "FROM receipt_outbox o WHERE NOT EXISTS (SELECT 1 FROM nexus_mail n WHERE n.msg_id=o.msg_id AND n.host=o.host)";
  for (const { host } of node.store.db.prepare(`SELECT DISTINCT host ${lan} AND next_at <= ?`).all(due) as { host: string }[])
    by.set(host, node.store.db.prepare(`SELECT seq,msg_id,agent,host,state,note,at,attempts ${lan} AND host=? AND next_at <= ? ORDER BY seq LIMIT ?`)
      .all(host, due, RECEIPT_BATCH) as unknown as OutRow[]);
  return by;
}

/** Delivered receipts leave the outbox, with the bytes kept for the relay if they were signed for it (whichever path
 *  delivered them: LAN or relay, T333). */
export const receiptsSent = (node: MbxNode, seqs: number[]) => {
  for (const s of seqs) {
    node.store.db.prepare("DELETE FROM receipt_outbox WHERE seq=?").run(s);
    node.store.db.prepare("DELETE FROM relay_receipt_wire WHERE seq=?").run(s);
  }
};

/** Back off after a failed push; an older peer without the endpoint is retried hourly until its receipts expire. */
export function receiptsDeferred(node: MbxNode, host: string, error: string, now = Date.now(), unsupported = false) {
  const rows = node.store.db.prepare("SELECT seq,attempts FROM receipt_outbox WHERE host=? AND next_at <= ?").all(host, new Date(now).toISOString()) as { seq: number; attempts: number }[];
  for (const r of rows) {
    const wait = unsupported ? 3_600_000 : Math.min(5_000 * 2 ** r.attempts, 3_600_000);
    node.store.db.prepare("UPDATE receipt_outbox SET attempts=attempts+1, next_at=?, last_error=? WHERE seq=?").run(new Date(now + wait).toISOString(), error.slice(0, 300), r.seq);
  }
}

export type AcceptResult = "accepted" | "duplicate" | "stale" | `rejected:${string}`;

/**
 * Apply one receipt a paired host sent for a message this host sent. `hop` is the host the request came from (LAN): it
 * must be the recipient's host. The signature is checked against that host's pinned key either way, so a relay that
 * forwards the record can't change it. Receipts apply by state rank, then seq; anything else is a duplicate or stale.
 */
export function acceptReceipt(node: MbxNode, item: unknown, hop: string | null, nexus?: NexusSender & { relay: string }): AcceptResult {
  const it = item as { rec?: unknown; sig?: unknown } | null;
  const parsed = ReceiptRecord.safeParse(it?.rec);
  if (!parsed.success || typeof it?.sig !== "string" || it.sig.length > 200) return "rejected:invalid receipt";
  const rec = parsed.data, host = rec.recipient.split("@")[1];
  if (hop !== null && host !== hop) return `rejected:receipt for ${rec.recipient} did not come from ${host}`;
  if (nexus) {
    if (hop !== null || nexus.host !== host || !nexusSenderAdmitted(node, host, nexus.pubkey)
      || !node.store.db.prepare("SELECT 1 FROM nexus_mail WHERE msg_id=? AND host=? AND relay=? AND pubkey=?").get(rec.msg, host, nexus.relay, nexus.pubkey))
      return "rejected:wrong Nexus receipt route";
  } else if (!node.approvedPeer(host) || (NEXUS_HOST_RE.test(host) && node.store.db.prepare("SELECT 1 FROM nexus_mail WHERE msg_id=? AND host=?").get(rec.msg, host)))
    return `rejected:${host} is not a paired host`;
  // its current key or one it retired (T030): a receipt signed before a rotation may arrive after it (LAN retry, relay hold)
  const sig = it.sig, payload = canonical(rec);
  if (!(nexus ? [nexus.pubkey] : node.hostKeys(host)).some((k) => verifyData(k, payload, sig))) return "rejected:bad signature";
  const m = node.store.db.prepare("SELECT origin,envelope FROM messages WHERE id=?").get(rec.msg) as { origin: string; envelope: string } | undefined;
  if (!m || m.origin !== "local") return "rejected:not a message this host sent";
  // Only a host this message was routed to reports on it: an entry @host, or a bare name, role: or * that could have
  // resolved there. A paired host can't claim receipts for mail sent only to another host (review on #65).
  const to = (JSON.parse(m.envelope) as { to: string[] }).to;
  if (!to.some((t) => t.endsWith(`@${host}`) || (!t.includes("@") && t !== "owner"))) return `rejected:message was not sent to ${host}`;
  // T493: a host reports on a project mailbox only if the signed envelope addressed that exact slot there (the other bounds are unchanged).
  if ((nexus || isSlotName(rec.recipient.split("@")[0])) && !to.includes(rec.recipient)) return `rejected:${rec.recipient} was not addressed by this message`;
  return node.store.tx((): AcceptResult => {
    const old = node.store.db.prepare("SELECT state,seq FROM remote_receipts WHERE msg_id=? AND recipient=?").get(rec.msg, rec.recipient) as { state: string; seq: number } | undefined;
    if (old) {
      if (old.state === rec.state && old.seq === rec.seq) return "duplicate";
      if (rank(rec.state) < rank(old.state) || (rank(rec.state) === rank(old.state) && rec.seq <= old.seq)) return "stale";
    } else {
      const n = Number((node.store.db.prepare("SELECT COUNT(*) n FROM remote_receipts WHERE msg_id=? AND recipient LIKE ?").get(rec.msg, `%@${host}`) as { n: number }).n);
      if (n >= MAX_RECIPIENTS_PER_HOST) return "rejected:too many recipients for one message";
    }
    node.store.db.prepare(`INSERT INTO remote_receipts (msg_id,recipient,state,at,note,did,seq,record,sig,received_at) VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(msg_id,recipient) DO UPDATE SET state=excluded.state, at=excluded.at, note=excluded.note, did=excluded.did, seq=excluded.seq,
        record=excluded.record, sig=excluded.sig, received_at=excluded.received_at`)
      .run(rec.msg, rec.recipient, rec.state, rec.at, rec.note ?? null, rec.did ?? null, rec.seq, JSON.stringify(rec), it.sig as string, new Date().toISOString());
    return "accepted";
  });
}

export interface RemoteReceiptRow { recipient: string; state: ReceiptState; at: string; note: string | null; did: string | null }
/** What paired hosts reported for a message this host sent, one row per remote recipient. */
export const remoteReceipts = (node: MbxNode, msgId: string): RemoteReceiptRow[] =>
  node.store.db.prepare("SELECT recipient,state,at,note,did FROM remote_receipts WHERE msg_id=? ORDER BY recipient").all(msgId) as unknown as RemoteReceiptRow[];

// ---- T1184: a recipient that waits for its person, told to paired hosts of the same owner ----------------------
// Not a receipt and never inside one: receipts are signed and strict, and this ends with the dialog. It travels beside them, as
// `waits` next to an empty `receipts` list on POST /v1/receipts, under that request's host signature. An older host answers
// the empty list and ignores the rest. Each report replaces the last one and lapses by itself, so none can outlive its dialog.
const Waits = z.array(z.object({ msg: z.string().min(10).max(40), recipient: Recipient, since: z.string().datetime() })).max(RECEIPT_BATCH);
export type RemoteWait = z.infer<typeof Waits>[number];
/** The daemon reports every minute while a session waits; a report older than this says nothing any more. */
export const REMOTE_WAIT_FRESH_MS = 3 * 60_000;
const waitsKey = (host: string) => `remote-waits:${host}`;

/** Per paired host of the same owner: which of its newest unread messages here lie with a session that waits for its person. */
export function dueWaits(node: MbxNode, now = Date.now()): Map<string, RemoteWait[]> {
  const out = new Map<string, RemoteWait[]>(), known = new Map<string, AnswerWait>();
  for (const { host, state } of node.peers()) {
    if (state !== "approved" || !node.sameOwner(host).ok) continue;
    const rows = node.store.db.prepare(`SELECT d.msg_id msg, d.agent FROM deliveries d JOIN messages m ON m.id=d.msg_id
      WHERE d.state<>'acked' AND d.state IN ('delivered','notified') AND d.agent<>'owner' AND m.origin=? AND ${LIVE_DELIVERY_SQL}
      ORDER BY d.msg_id DESC LIMIT ${RECEIPT_BATCH}`).all(host) as { msg: string; agent: string }[];
    const waits = rows.flatMap(({ msg, agent }) => {
      let w = known.get(agent);
      if (!w) known.set(agent, w = answerWait(node, agent, now));
      return w.state === "waiting" ? [{ msg, recipient: `${agent}@${node.host}`, since: w.since }] : [];
    });
    if (waits.length) out.set(host, waits);
  }
  return out;
}

/** Keep what `host`, the verified sender of the request, reports about its own mailboxes. Anything malformed is ignored. */
export function acceptWaits(node: MbxNode, host: string, raw: unknown, now = Date.now()): void {
  const parsed = Waits.safeParse(raw);
  if (!parsed.success || !node.sameOwner(host).ok) return;
  const waits = parsed.data.filter((w) => w.recipient.endsWith(`@${host}`) && Date.parse(w.since) <= now + 60_000);
  if (waits.length) node.store.set(waitsKey(host), JSON.stringify({ at: now, waits }));
  else node.store.db.prepare("DELETE FROM kv WHERE k=?").run(waitsKey(host));
}

/** The last report of `host` while it is fresh and the host is still under this owner; otherwise nothing is claimed. */
export function remoteWaits(node: MbxNode, host: string, now = Date.now()): RemoteWait[] {
  const raw = node.store.get(waitsKey(host));
  if (!raw || !node.sameOwner(host).ok) return [];
  const { at, waits } = JSON.parse(raw) as { at: number; waits: RemoteWait[] };
  return Math.abs(now - at) <= REMOTE_WAIT_FRESH_MS ? waits : [];
}
