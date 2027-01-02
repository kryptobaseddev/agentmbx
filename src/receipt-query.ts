// TBD-RCPT: per-message delivery receipts a sender can query (delivered, notified, read, acked), from the CLI
// (`agentmbx receipts <id>`) or MCP (`mbx_receipts`), with a signature per recipient row where the trust model has one:
//  - a recipient on a paired host: the receipt that host signed with its host key (T218), re-verified here;
//  - a recipient on this host: an attestation this host signs now with its host key (the recipient's host is this host;
//    recipient sessions hold no signing key the sender could check, so a per-agent signature is not claimed).
// Access: the sender's own identity lease, or the per-message receipt token a lease-free send returns. Read-only.
// T1198: the direct replies are listed too (id, sender, time; never subject or text), so a process without a lease
// can wait for an answer. A token can end: at a time set with the send, or when it is revoked.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { canonical, fingerprint, signData, verifyData } from "./crypto.ts";
import type { Envelope } from "./envelope.ts";
import type { MbxNode } from "./node.ts";
import { answerWaitText } from "./answer-wait.ts";
import { deliveryReceipts, type DeliveryReceipt, receiptRank as rank, receiptTruth, type ReceiptTruth } from "./receipts.ts";
import type { MessageRow } from "./store.ts";

export type WaitState = "delivered" | "read" | "acked" | "replied";
const tokenKey = (id: string) => `receipt-token:${id}`;
const hash = (t: string) => createHash("sha256").update(t).digest("hex");

/** The stored value is the hash, or "until=<time> <hash>", or "revoked <hash>". An older AgentMBX takes the last two for no match. */
function storedToken(node: MbxNode, msgId: string): { hash: string; until?: string; revoked: boolean } | undefined {
  const m = /^(?:until=(\S+) |(revoked) )?([0-9a-f]{64})$/.exec(node.store.get(tokenKey(msgId)) ?? "");
  return m ? { hash: m[3]!, ...(m[1] ? { until: m[1] } : {}), revoked: !!m[2] } : undefined;
}

/** A per-message bearer token for lease-free receipt queries. Only its SHA-256 is stored. Must run in the send's transaction.
 *  Without ttlMs a token issued again keeps the end of the earlier one. */
export function issueReceiptToken(node: MbxNode, msgId: string, ttlMs?: number): string {
  const token = `rt_${randomBytes(24).toString("base64url")}`;
  const until = ttlMs === undefined ? storedToken(node, msgId)?.until : new Date(Date.now() + ttlMs).toISOString();
  node.store.set(tokenKey(msgId), `${until ? `until=${until} ` : ""}${hash(token)}`);
  return token;
}
/** True when the message has a receipt token that was not revoked (the token itself is not recoverable: only its hash is stored). */
export function hasReceiptToken(node: MbxNode, msgId: string): boolean {
  return storedToken(node, msgId)?.revoked === false;
}
function tokenMatches(node: MbxNode, msgId: string, token: string): boolean {
  const stored = storedToken(node, msgId);
  if (!stored || !/^rt_[A-Za-z0-9_-]{32}$/.test(token)) return false;
  if (!timingSafeEqual(Buffer.from(stored.hash, "hex"), Buffer.from(hash(token), "hex"))) return false;
  // Only the holder of the right token learns that it ended.
  if (stored.revoked) throw refused("RECEIPT_TOKEN_REVOKED", `RECEIPT_TOKEN_REVOKED: the receipt token of ${msgId} was revoked`);
  if (stored.until && !(Date.parse(stored.until) > Date.now())) throw refused("RECEIPT_TOKEN_EXPIRED", `RECEIPT_TOKEN_EXPIRED: the receipt token of ${msgId} expired at ${stored.until}`);
  return true;
}

/**
 * scope: "recipient-host" = signed by the recipient's own (paired) host, so it is evidence to a third party.
 * scope: "self" = signed by this host, which is also the sender's host, about a recipient on this host. It shows this host's
 * own delivery state and attests nothing to anyone else, even though its signature checks out (verified: true).
 */
export interface ReceiptAttestation { record: Record<string, unknown>; sig: string; signer: string; verified: boolean; scope: "recipient-host" | "self" }
export interface MessageReceipts {
  id: string; from: string; ts: string; kind: string; thread: string; to: string[];
  recipients: (DeliveryReceipt & { truth: ReceiptTruth; attestation: ReceiptAttestation | null })[];
  summary: { total: number; delivered: number; read: number; acked: number };
  /** Direct replies in this message's thread, oldest first: not the sender's own (also under a new name), not notices of AgentMBX itself. */
  replies: { id: string; from: string; ts: string }[];
}

const refused = (code: string, message: string) => Object.assign(new Error(message), { code });

type Access = { sender: string } | { token: string };

/** The one message this host sent that `id` names, for its sender (by lease) or the holder of its receipt token. Unknown or foreign: NOT_FOUND. */
function ownMessage(node: MbxNode, id: string, access: Access | { owner: true }): MessageRow {
  const exact = node.store.db.prepare("SELECT * FROM messages WHERE origin='local' AND id = ?").get(id) as unknown as MessageRow | undefined;
  // escape LIKE wildcards so '%' or '_' in the id cannot match other messages
  const pattern = id.replace(/[%_!]/g, (c) => "!" + c) + "%";
  const rows = exact ? [exact] : node.store.db.prepare("SELECT * FROM messages WHERE origin='local' AND id LIKE ? ESCAPE '!' LIMIT 2").all(pattern) as unknown as MessageRow[];
  const m = rows.length === 1 ? rows[0] : undefined;
  const allowed = !!m && ("owner" in access || ("sender" in access ? m.from_addr === `${access.sender}@${node.host}` : tokenMatches(node, m.id, access.token)));
  if (!m || !allowed) throw refused("NOT_FOUND", `no message ${id} that ${"owner" in access ? `was sent from ${node.host}` : "sender" in access ? `${access.sender} sent from ${node.host}` : "this receipt token covers"}`);
  return m;
}

/** Ends a message's receipt token for its sender, its holder, or the owner at a terminal. False: there was none to end. */
export function revokeReceiptToken(node: MbxNode, id: string, access: Access | { owner: true }, by: string): boolean {
  const m = ownMessage(node, id, access), stored = storedToken(node, m.id);
  if (!stored || stored.revoked) return false;
  node.store.set(tokenKey(m.id), `revoked ${stored.hash}`);
  node.store.audit("receipt.token-revoked", { id: m.id, by });
  return true;
}

/** Receipts for one message this host sent, and the replies its sender got. */
export function messageReceipts(node: MbxNode, id: string, access: Access): MessageReceipts {
  const m = ownMessage(node, id, access);
  const e = JSON.parse(m.envelope) as Envelope;
  const issued = new Date().toISOString(), hostFp = fingerprint(node.key.publicKey);
  const remote = new Map((node.store.db.prepare("SELECT recipient,record,sig FROM remote_receipts WHERE msg_id=?").all(m.id) as { recipient: string; record: string; sig: string }[])
    .map((r) => [r.recipient, r]));
  const recipients = deliveryReceipts(node, m).map((r) => {
    const host = r.address.split("@")[1], truth = receiptTruth(r);
    let attestation: ReceiptAttestation | null = null;
    const signed = remote.get(r.address);
    if (signed) {
      let record: Record<string, unknown> = {};
      try { record = JSON.parse(signed.record) as Record<string, unknown>; } catch { /* unverifiable below */ }
      attestation = { record, sig: signed.sig, signer: `host:${host}`, scope: "recipient-host", verified: node.hostKeys(host).some((k) => { try { return verifyData(k, canonical(record), signed.sig); } catch { return false; } }) };
    } else if (host === node.host && rank(truth) >= rank("delivered")) {
      const record = { v: 1, type: "local-receipt-attestation", msg: m.id, recipient: r.address, state: r.state, at: r.updated_at, host: node.host, host_fp: hostFp, issued_at: issued };
      attestation = { record, sig: signData(node.key.privateKey, canonical(record)), signer: `host:${node.host}`, scope: "self", verified: true };
    }
    return { ...r, truth, attestation };
  });
  // Not tied to the sender's own mailbox: its mail moves when it is renamed or its session has ended.
  const replies = node.store.db.prepare(`SELECT id, from_addr "from", ts FROM messages WHERE thread=? AND reply_to=? AND from_addr NOT IN (?,?)
    AND from_addr NOT LIKE 'mbx@%' ORDER BY ts, id`)
    .all(m.thread, m.id, m.from_addr, `${node.resolveAlias(m.from_addr.split("@")[0]!)}@${node.host}`) as unknown as MessageReceipts["replies"];
  const atLeast = (s: "delivered" | "read" | "acked") => recipients.filter((r) => rank(r.truth) >= rank(s)).length;
  return { id: m.id, from: m.from_addr, ts: m.ts, kind: m.kind, thread: m.thread, to: e.to, recipients,
    summary: { total: recipients.length, delivered: atLeast("delivered"), read: atLeast("read"), acked: atLeast("acked") },
    replies: replies.map((r) => ({ id: r.id, from: r.from, ts: r.ts })) };
}

/** True once every recipient row reached `state` (read also counts acked); "replied": once one reply came. */
export const reached = (x: MessageReceipts, state: WaitState) => state === "replied" ? x.replies.length > 0 : x.summary.total > 0 && x.summary[state] === x.summary.total;

/**
 * Poll `look` until `state` is reached (see reached) or `waitMs` passes. T782: a store that is locked for a moment
 * mid-wait is not the answer, so a busy poll keeps the last receipts and polls again; any other error still throws.
 */
export async function waitForReceipts(look: () => MessageReceipts, state: WaitState | undefined, waitMs: number,
  busy: (e: unknown) => boolean, sleep = (ms: number) => new Promise<void>((ok) => setTimeout(ok, ms))): Promise<{ receipts: MessageReceipts; done: boolean }> {
  let x = look();
  const until = Date.now() + waitMs;
  while (state && !reached(x, state) && Date.now() < until) {
    await sleep(Math.min(1000, Math.max(0, until - Date.now())));
    try { x = look(); } catch (e) { if (!busy(e)) throw e; }
  }
  return { receipts: x, done: !state || reached(x, state) };
}

export function receiptsText(x: MessageReceipts): string {
  return [`${x.id} from ${x.from} (${x.kind}) → ${x.to.join(", ")}: ${x.summary.delivered}/${x.summary.total} delivered, ${x.summary.read} read, ${x.summary.acked} acked`,
    ...x.recipients.map((r) => `  ${r.address}: ${r.truth}${r.updated_at ? ` at ${r.updated_at.slice(0, 19)}Z` : ""}${r.did ? ` did: ${r.did}` : ""}${r.note ? ` note: ${r.note}` : ""}${r.waiting ? `; ${answerWaitText(r.waiting)}` : ""}`
      + `${r.attestation ? ` [signed by ${r.attestation.signer}${r.attestation.verified ? "" : ", NOT VERIFIED"}${r.attestation.scope === "self" ? ", self-attested by this host" : ""}]` : ""} (${r.liveness})`),
    ...x.replies.map((r) => `  reply ${r.id} from ${r.from} at ${r.ts.slice(0, 19)}Z`)].join("\n");
}
