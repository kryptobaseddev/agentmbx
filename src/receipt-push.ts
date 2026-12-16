// T597 (T588 S7): opt-in, coalesced, sender-scoped push over the EXISTING receipts. There is no second read system: the source
// is deliveryReceipts (local delivery rows plus the signed receipts paired hosts send, T218), the same rows mbx_receipts,
// mbx_sent and `agentmbx receipts --wait` poll. A subscription is one kv record per sender (kv receipt-sub:<name>), written
// only inside that sender's own identity; it covers only mail that sender sent from this host after it subscribed. The daemon's
// minute pass sends at most one status message (no wake) per subscriber within the T596 notice budget (one per 15 minutes,
// three per day); what the budget holds back stays pending and goes out in the next push. A (message, recipient) pair is pushed
// only when its truth rises, so a duplicate or re-signed peer receipt, or a lower state arriving late, is never pushed twice.
// Truth is stricter than the raw state: a metadata (body-withheld) read is "inspected", not read; an administrative return or
// a stranded-mail cleanup is "returned", not an agent ACK; forwarding keeps the copy's state. Nothing here is proof of work.
import { createHash } from "node:crypto";
import { ulid } from "./crypto.ts";
import type { Envelope } from "./envelope.ts";
import { sendOnce, takeBudget } from "./lead-escalation.ts";
import type { MbxNode } from "./node.ts";
import { deliveryReceipts, type DeliveryReceipt } from "./receipts.ts";
import type { MessageRow } from "./store.ts";

const fail = (code: string, message: string): never => { throw Object.assign(new Error(message), { code }); };
export const PUSH_STATES = ["delivered", "read", "acked"] as const;
export type PushState = (typeof PUSH_STATES)[number];
/** The truth ladder a push reports. inspected and returned sit below read and acked: they are never reported as either. */
export const TRUTH_ORDER = ["queued", "handed-over", "delivered", "notified", "inspected", "returned", "read", "acked"] as const;
export type ReceiptTruth = (typeof TRUTH_ORDER)[number];
const rank = (s: string) => TRUTH_ORDER.indexOf(s as ReceiptTruth);
/** How many of a subscriber's newest sent messages one pass looks at, and how many changes one push lists. */
export const PUSH_SCAN = 100;
export const PUSH_LINES = 50;
const subKey = (agent: string) => `receipt-sub:${agent}`;

export interface ReceiptSubscription {
  v: 1; states: PushState[];
  /** Only mail sent at or after this ULID is covered (a subscription is not a history replay). */
  since: string; created_at: string; by: string;
  /** "<msg> <recipient>" -> the truth already pushed (bounded to the scanned window). */
  seen: Record<string, ReceiptTruth>;
}

/** What a receipt row proves, never more: metadata reads and administrative returns are named for what they are. */
export function receiptTruth(r: Pick<DeliveryReceipt, "state" | "note">): ReceiptTruth {
  if (r.state === "read" && r.note === "metadata") return "inspected";
  if (r.state === "acked" && /^(returned|stranded|phantom)/.test(r.note ?? "")) return "returned";
  return (TRUTH_ORDER as readonly string[]).includes(r.state) ? r.state as ReceiptTruth : "queued";
}

export function receiptSubscription(node: MbxNode, agent: string): ReceiptSubscription | null {
  try { const raw = node.store.get(subKey(agent)); return raw ? JSON.parse(raw) as ReceiptSubscription : null; } catch { return null; }
}

/** Opt in (or change states). The caller must be `agent` itself (its own held lease): a subscription is sender-scoped. */
export function subscribeReceipts(node: MbxNode, agent: string, o: { states?: string[]; by: string; now?: Date }): ReceiptSubscription {
  const states = (o.states?.length ? o.states : ["read", "acked"]) as PushState[];
  if (states.some((s) => !(PUSH_STATES as readonly string[]).includes(s))) fail("RECEIPT_SUB_STATES", `states must be ${PUSH_STATES.join(", ")}`);
  if (!node.knownLocalName(agent) || agent === "mbx" || agent === "owner") fail("RECEIPT_SUB_SCOPE", `${agent} is not a sender mailbox on ${node.host}`);
  const now = o.now ?? new Date(), prior = receiptSubscription(node, agent);
  const sub: ReceiptSubscription = { v: 1, states: [...new Set(states)], since: prior?.since ?? ulid(now.getTime()), created_at: prior?.created_at ?? now.toISOString(), by: o.by, seen: prior?.seen ?? {} };
  node.store.tx(() => { node.store.set(subKey(agent), JSON.stringify(sub)); node.store.audit("receipt.subscribe", { agent, states: sub.states, by: o.by }); });
  return sub;
}
export function unsubscribeReceipts(node: MbxNode, agent: string, by: string): boolean {
  if (!receiptSubscription(node, agent)) return false;
  node.store.tx(() => { node.store.db.prepare("DELETE FROM kv WHERE k=?").run(subKey(agent)); node.store.audit("receipt.unsubscribe", { agent, by }); });
  return true;
}

export interface ReceiptChange { id: string; recipient: string; truth: ReceiptTruth; at: string | null; note: string | null; on_behalf_of: string | null }

const label = (m: MessageRow): string | null => {
  try { const b = (JSON.parse(m.envelope) as Envelope).meta?.on_behalf_of; return typeof b === "string" ? b : null; } catch { return null; }
};
/** The newest mail `agent` sent from this host (at or after `since`), newest first, bounded. */
function sentRows(node: MbxNode, agent: string, since: string, limit: number): MessageRow[] {
  return node.store.db.prepare("SELECT * FROM messages WHERE from_addr=? AND origin='local' AND id>=? ORDER BY id DESC LIMIT ?")
    .all(`${agent}@${node.host}`, since, limit) as unknown as MessageRow[];
}

/** Receipt rows of `agent`'s recent mail that rose to a subscribed truth since the last push. Read-only. */
export function pendingReceiptChanges(node: MbxNode, agent: string, sub: ReceiptSubscription): { changes: ReceiptChange[]; seen: Record<string, ReceiptTruth> } {
  const changes: ReceiptChange[] = [], seen: Record<string, ReceiptTruth> = {};
  const wanted = new Set<string>([...sub.states, "returned"]); // a return always matters to a subscriber; inspected never counts as read
  for (const m of sentRows(node, agent, sub.since, PUSH_SCAN)) {
    // Peer dedup: one row per recipient address; the highest truth wins when the same recipient shows up twice.
    const best = new Map<string, { r: DeliveryReceipt; t: ReceiptTruth }>();
    for (const r of deliveryReceipts(node, m)) {
      if (r.address.includes(",") || r.address.startsWith("*@")) continue; // an outbox placeholder, not one recipient
      const t = receiptTruth(r), cur = best.get(r.address);
      if (!cur || rank(t) > rank(cur.t)) best.set(r.address, { r, t });
    }
    for (const [address, { r, t }] of best) {
      const k = `${m.id} ${address}`, before = sub.seen[k];
      seen[k] = before && rank(before) >= rank(t) ? before : t;
      if (before && rank(t) <= rank(before)) continue;
      // Report the highest subscribed truth reached; a lower or unsubscribed rise stays pending (never as read or acked).
      if (!wanted.has(t) && !(t === "acked" && wanted.has("read"))) continue;
      changes.push({ id: m.id, recipient: address, truth: t, at: r.updated_at, note: r.note, on_behalf_of: label(m) });
    }
  }
  return { changes, seen };
}

const line = (c: ReceiptChange) => `- ${c.id}${c.on_behalf_of ? ` (sent on behalf of ${c.on_behalf_of})` : ""} -> ${c.recipient}: ${c.truth === "returned" ? "returned administratively (not read, not an agent ACK)" : c.truth}`
  + `${c.at ? ` ${c.at.slice(0, 19)}Z` : ""}${c.note && c.truth !== "returned" ? ` (${c.note.slice(0, 80)})` : ""}`;

/**
 * One push pass over every subscriber on this host (the daemon runs it every minute). Per subscriber: the pending changes, one
 * coalesced status from mbx within the T596 budget (channel "receipts"), exactly once per change set (idempotency key), and the
 * seen map advances only after the send. Returns the subscribers pushed to.
 */
export function runReceiptPush(node: MbxNode, now = Date.now()): string[] {
  const subs = node.store.db.prepare("SELECT k FROM kv WHERE k GLOB 'receipt-sub:*' ORDER BY k LIMIT 500").all() as { k: string }[];
  const out: string[] = [];
  for (const { k } of subs) {
    const agent = k.slice("receipt-sub:".length), sub = receiptSubscription(node, agent);
    if (!sub) continue;
    const { changes, seen } = pendingReceiptChanges(node, agent, sub);
    if (!changes.length) { if (Object.keys(seen).length !== Object.keys(sub.seen).length) node.store.set(k, JSON.stringify({ ...sub, seen })); continue; }
    if (!takeBudget(node, `${agent}@${node.host}`, "receipts", now)) continue; // coalesced into the next push
    const shown = changes.slice(0, PUSH_LINES);
    const body = `Receipts for mail you sent (subscription; poll mbx_receipts or mbx_sent for detail):\n${shown.map(line).join("\n")}`
      + `${changes.length > shown.length ? `\n- and ${changes.length - shown.length} more` : ""}\nReceipts report delivery and reading only: not a reply, a task completion or proof of work. Metadata only.`;
    const id = createHash("sha256").update(changes.map((c) => `${c.id} ${c.recipient} ${c.truth}`).join("\n")).digest("hex").slice(0, 32);
    try { sendOnce(node, `rcpt:${agent}:${id}`, { to: [agent], kind: "status", subject: `Receipts: ${changes.length} change(s)`, body }); }
    catch { continue; } // not sent: the changes stay pending
    node.store.tx(() => {
      const cur = receiptSubscription(node, agent);
      if (cur) node.store.set(k, JSON.stringify({ ...cur, seen }));
      node.store.audit("receipt.push", { agent, changes: changes.length, notify: "audit" });
    });
    out.push(agent);
  }
  return out;
}

/** Outstanding receipts of `agent` (not yet read or acked by an agent), newest first, bounded: for the new-lead context. */
export function outstandingReceipts(node: MbxNode, agent: string, limit = 20): { total: number; items: ReceiptChange[]; truncated: boolean } {
  const items: ReceiptChange[] = [];
  for (const m of sentRows(node, agent, "", PUSH_SCAN))
    for (const r of deliveryReceipts(node, m)) {
      const t = receiptTruth(r);
      if (rank(t) < rank("read") || t === "returned") items.push({ id: m.id, recipient: r.address, truth: t, at: r.updated_at, note: r.note, on_behalf_of: label(m) });
    }
  return { total: items.length, items: items.slice(0, limit), truncated: items.length > limit };
}
