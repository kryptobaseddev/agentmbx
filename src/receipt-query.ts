// TBD-RCPT: per-message delivery receipts a sender can query (delivered, notified, read, acked), from the CLI
// (`agentmbx receipts <id>`) or MCP (`mbx_receipts`), with a signature per recipient row where the trust model has one:
//  - a recipient on a paired host: the receipt that host signed with its host key (T218), re-verified here;
//  - a recipient on this host: an attestation this host signs now with its host key (the recipient's host is this host;
//    recipient sessions hold no signing key the sender could check, so a per-agent signature is not claimed).
// Access: the sender's own identity lease, or the per-message receipt token a lease-free send returns. Read-only.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { canonical, fingerprint, signData, verifyData } from "./crypto.ts";
import type { Envelope } from "./envelope.ts";
import type { MbxNode } from "./node.ts";
import { deliveryReceipts, type DeliveryReceipt } from "./receipts.ts";
import type { MessageRow } from "./store.ts";

export const RECEIPT_ORDER = ["queued", "handed-over", "delivered", "notified", "read", "acked"] as const;
export type WaitState = "delivered" | "read" | "acked";
const rank = (s: string) => RECEIPT_ORDER.indexOf(s as (typeof RECEIPT_ORDER)[number]);
const tokenKey = (id: string) => `receipt-token:${id}`;
const hash = (t: string) => createHash("sha256").update(t).digest("hex");

/** A per-message bearer token for lease-free receipt queries. Only its SHA-256 is stored. Must run in the send's transaction. */
export function issueReceiptToken(node: MbxNode, msgId: string): string {
  const token = `rt_${randomBytes(24).toString("base64url")}`;
  node.store.set(tokenKey(msgId), hash(token));
  return token;
}
/** True when the message was given a receipt token (the token itself is not recoverable: only its hash is stored). */
export function hasReceiptToken(node: MbxNode, msgId: string): boolean {
  return node.store.get(tokenKey(msgId)) !== undefined;
}
function tokenMatches(node: MbxNode, msgId: string, token: string): boolean {
  const stored = node.store.get(tokenKey(msgId));
  if (!stored || !/^rt_[A-Za-z0-9_-]{32}$/.test(token)) return false;
  const a = Buffer.from(stored, "hex"), b = Buffer.from(hash(token), "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * scope: "recipient-host" = signed by the recipient's own (paired) host, so it is evidence to a third party.
 * scope: "self" = signed by this host, which is also the sender's host, about a recipient on this host. It shows this host's
 * own delivery state and attests nothing to anyone else, even though its signature checks out (verified: true).
 */
export interface ReceiptAttestation { record: Record<string, unknown>; sig: string; signer: string; verified: boolean; scope: "recipient-host" | "self" }
export interface MessageReceipts {
  id: string; from: string; ts: string; kind: string; thread: string; to: string[];
  recipients: (DeliveryReceipt & { attestation: ReceiptAttestation | null })[];
  summary: { total: number; delivered: number; read: number; acked: number };
}

const refused = (code: string, message: string) => Object.assign(new Error(message), { code });

/** Receipts for one message this host sent, for its sender (by lease) or the holder of its receipt token. Unknown or foreign: NOT_FOUND. */
export function messageReceipts(node: MbxNode, id: string, access: { sender: string } | { token: string }): MessageReceipts {
  const exact = node.store.db.prepare("SELECT * FROM messages WHERE origin='local' AND id = ?").get(id) as unknown as MessageRow | undefined;
  // escape LIKE wildcards so '%' or '_' in the id cannot match other messages
  const pattern = id.replace(/[%_!]/g, (c) => "!" + c) + "%";
  const rows = exact ? [exact] : node.store.db.prepare("SELECT * FROM messages WHERE origin='local' AND id LIKE ? ESCAPE '!' LIMIT 2").all(pattern) as unknown as MessageRow[];
  const m = rows.length === 1 ? rows[0] : undefined;
  const allowed = !!m && ("sender" in access ? m.from_addr === `${access.sender}@${node.host}` : tokenMatches(node, m.id, access.token));
  if (!m || !allowed) throw refused("NOT_FOUND", `no message ${id} that ${"sender" in access ? `${access.sender} sent from ${node.host}` : "this receipt token covers"}`);
  const e = JSON.parse(m.envelope) as Envelope;
  const issued = new Date().toISOString(), hostFp = fingerprint(node.key.publicKey);
  const remote = new Map((node.store.db.prepare("SELECT recipient,record,sig FROM remote_receipts WHERE msg_id=?").all(m.id) as { recipient: string; record: string; sig: string }[])
    .map((r) => [r.recipient, r]));
  const recipients = deliveryReceipts(node, m).map((r) => {
    const host = r.address.split("@")[1];
    let attestation: ReceiptAttestation | null = null;
    const signed = remote.get(r.address);
    if (signed) {
      let record: Record<string, unknown> = {};
      try { record = JSON.parse(signed.record) as Record<string, unknown>; } catch { /* unverifiable below */ }
      attestation = { record, sig: signed.sig, signer: `host:${host}`, scope: "recipient-host", verified: node.hostKeys(host).some((k) => { try { return verifyData(k, canonical(record), signed.sig); } catch { return false; } }) };
    } else if (host === node.host && rank(r.state) >= rank("delivered")) {
      const record = { v: 1, type: "local-receipt-attestation", msg: m.id, recipient: r.address, state: r.state, at: r.updated_at, host: node.host, host_fp: hostFp, issued_at: issued };
      attestation = { record, sig: signData(node.key.privateKey, canonical(record)), signer: `host:${node.host}`, scope: "self", verified: true };
    }
    return { ...r, attestation };
  });
  const atLeast = (s: string) => recipients.filter((r) => rank(r.state) >= rank(s)).length;
  return { id: m.id, from: m.from_addr, ts: m.ts, kind: m.kind, thread: m.thread, to: e.to, recipients,
    summary: { total: recipients.length, delivered: atLeast("delivered"), read: atLeast("read"), acked: atLeast("acked") } };
}

/** True once every recipient row reached `state` (read also counts acked). */
export const reached = (x: MessageReceipts, state: WaitState) => x.recipients.length > 0 && x.recipients.every((r) => rank(r.state) >= rank(state));

/**
 * Poll `look` until every recipient reaches `state` or `waitMs` passes. T782: a store that is locked for a moment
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
    ...x.recipients.map((r) => `  ${r.address}: ${r.state}${r.updated_at ? ` at ${r.updated_at.slice(0, 19)}Z` : ""}${r.did ? ` did: ${r.did}` : ""}${r.note ? ` note: ${r.note}` : ""}`
      + `${r.attestation ? ` [signed by ${r.attestation.signer}${r.attestation.verified ? "" : ", NOT VERIFIED"}${r.attestation.scope === "self" ? ", self-attested by this host" : ""}]` : ""} (${r.liveness})`)].join("\n");
}
