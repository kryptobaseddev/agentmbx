// Daemon-side relay transport (T007): enrol this host with a relay, publish our enc key so peers can
// seal for us, push undeliverable outbox envelopes to the relay (sealed — the relay never sees bodies),
// and poll for incoming relay mail through the normal node.receive path (signature-verified, decrypted).
import { canonical, signData } from "./crypto.ts";
import { encFromRelayAnswer, signEncAd } from "./enc-ad.ts";
import { checkShape, sealEnvelope, type Envelope } from "./envelope.ts";
import type { MbxNode } from "./node.ts";
import { envelopeHost, quarantineRelayItem, RELAY_AFTER_ATTEMPTS, RELAY_LAST_PULL_KEY, relayEncVerdict } from "./relay-v2.ts";

export interface RelayRef { url: string }
/** Where the daemon learns the relay address: MBX_RELAY_URL wins, then config.json's relay field. */
export const relayFor = (node: MbxNode): string | null =>
  process.env.MBX_RELAY_URL ?? (node.config as { relay?: string }).relay ?? null;

const hop = (node: MbxNode, method: string, path: string, body: string) => {
  const ts = String(Date.now());
  const signedPath = path.replace(/^https?:\/\/[^/]+/, "").split("?")[0]; // the hop signs the pathname only
  return { "content-type": "application/json", "x-mbx-host": node.host, "x-mbx-ts": ts,
    "x-mbx-sig": signData(node.key.privateKey, canonical({ method, path: signedPath, ts, body: `${method}:${signedPath}:${ts}:${body}` })) };
};
const call = async (node: MbxNode, method: string, path: string, obj: unknown, f: typeof fetch): Promise<{ status: number; json: Record<string, unknown> }> => {
  const body = obj === undefined ? "" : JSON.stringify(obj);
  const res = await f(path, { method, headers: hop(node, method, path, body), body: body || undefined, signal: AbortSignal.timeout(10_000) }).catch(() => null);
  if (!res) return { status: 0, json: { error: "relay unreachable" } };
  // the relay no longer knows this key (a restart of a v1 relay loses everything): the enrolled flag is only a cache (G6)
  if (res.status === 401) node.store.db.prepare("DELETE FROM kv WHERE k LIKE ?").run(`relay-enrolled:%:${node.key.publicKey}`);
  return { status: res.status, json: (await res.json().catch(() => null) ?? {}) as Record<string, unknown> };
};
const url = (relay: string, path: string) => `${relay.replace(/\/$/, "")}${path}`;

/** Enrolment state per relay, so restarts don't re-run the challenge dance. */
// keyed by the host key too: a rotated host (T030) enrols its new key
const enrolledFlag = (relay: string, hostPub: string) => `relay-enrolled:${relay}:${hostPub}`;

export async function relayEnrol(node: MbxNode, relay: string, f: typeof fetch = fetch): Promise<boolean> {
  if (node.store.get(enrolledFlag(relay, node.key.publicKey))) return true;
  const ownerFp = fingerprintOf(node);
  const chal = await call(node, "POST", url(relay, "/v1/relay/challenge"), { host: node.host, pubkey: node.key.publicKey }, f);
  const challenge = chal.json.challenge as string | undefined;
  if (!challenge) return false;
  const sig = signData(node.key.privateKey, canonical({ v: 1, challenge, host: node.host, pubkey: node.key.publicKey, owner_fp: ownerFp }));
  const r = await call(node, "POST", url(relay, "/v1/relay/enrol"), { host: node.host, pubkey: node.key.publicKey, owner_fp: ownerFp, sig }, f);
  if (r.status === 200) {
    node.store.set(enrolledFlag(relay, node.key.publicKey), new Date().toISOString());
    await relayPublishEnc(node, relay, f);
    return true;
  }
  return false;
}
const fingerprintOf = (node: MbxNode): string => node.store.db.prepare("SELECT fp FROM principals WHERE role='owner' AND via='local' LIMIT 1").get()?.fp as string ?? "";

/** Our enc key for senders: the v1 pair older senders verify, and the signed, expiring v2 ad (T168) current senders
 *  require (a relay older than 0.5.5 answers 404 to it). */
export async function relayPublishEnc(node: MbxNode, relay: string, f: typeof fetch = fetch): Promise<void> {
  const enc_pub = node.encKey.publicKey;
  await call(node, "POST", url(relay, "/v2/relay/enc-key"), signEncAd(node.host, node.key, enc_pub), f);
  const sig = signData(node.key.privateKey, canonical({ v: 1, host: node.host, enc_pub }));
  await call(node, "POST", url(relay, "/v1/relay/enc-key"), { enc_pub, sig }, f);
}

/** A paired peer's enc key: the pinned one, else the relay's copy only as a signed, current v2 ad by the peer's PINNED
 *  host key naming that key and host (the LAN enc-key exchange may be unreachable for exactly the peers we relay). The
 *  relay is untrusted: it, or anyone enrolling the peer's host name there, could otherwise hand out its own key, or
 *  replay an old one, and read the sealed bodies (T032, T168). */
export async function relayPeerEnc(node: MbxNode, relay: string, peerHost: string, f: typeof fetch = fetch): Promise<string | null> {
  const p = node.approvedPeer(peerHost);
  if (!p) return null;
  if (p.enc_pub) return relayEncVerdict(node, p, 200, { enc_pub: p.enc_pub }); // pinned: no relay ad needed
  const r = await call(node, "GET", url(relay, `/v1/relay/enc-key?host=${encodeURIComponent(peerHost)}`), undefined, f);
  const got = r.status === 200 ? encFromRelayAnswer(r.json, { host: peerHost, pubkey: p.pubkey })
    : { reason: r.status === 404 ? "the relay holds no advertisement for this peer" : `the relay answered ${r.status}` };
  return relayEncVerdict(node, p, r.status, got);
}

/** The daemon supplies dueAt to share the LAN retry schedule. Explicit drains stay eager. */
export async function relayDrainOutbox(node: MbxNode, relay: string, f: typeof fetch = fetch, dueAt?: number): Promise<{ pushed: number; failed: number }> {
  if (!await relayEnrol(node, relay, f)) return { pushed: 0, failed: 0 };
  const due = node.store.db.prepare(`SELECT o.msg_id, o.host, m.envelope FROM outbox o JOIN messages m ON m.id=o.msg_id
    WHERE ? IS NULL OR (o.attempts >= ? AND o.next_at <= ?) ORDER BY o.created_at LIMIT 200`)
    .all(dueAt ?? null, RELAY_AFTER_ATTEMPTS, dueAt === undefined ? null : new Date(dueAt).toISOString()) as { msg_id: string; host: string; envelope: string }[];
  let pushed = 0, failed = 0;
  for (const row of due) {
    const e = JSON.parse(row.envelope) as Envelope;
    // V1 fans one ciphertext out to the entire signed audience. Only LAN and v2 can target a single host.
    if (!e.to.length || e.to.some(to => to.split("@")[1] !== row.host)) { failed++; continue; }
    const peerEnc = await relayPeerEnc(node, relay, row.host, f);
    if (!peerEnc) { failed++; continue; } // never push plaintext bodies to the relay (ADR-035)
    const wire = sealEnvelope(e, peerEnc, node.host, node.key.publicKey, node.key.privateKey);
    const r = await call(node, "POST", url(relay, "/v1/relay/messages"), { envelopes: [wire] }, f);
    if (r.status === 200 && r.json.stored === 1 && r.json.error === undefined) {
      node.store.db.prepare("DELETE FROM outbox WHERE msg_id=? AND host=?").run(row.msg_id, row.host);
      pushed++;
    } else {
      failed++;
      if (r.status === 429 || !r.status) break;
    }
  }
  return { pushed, failed };
}

export function v1Retry(node: MbxNode, relay: string) {
  try { return JSON.parse(node.store.get(`relay-v1-retry:${relay}`) ?? "null") as { seq: number; attempts: number; next_at: string; reason: string } | null; }
  catch { return null; }
}

/** Ack only the prefix stored, already delivered or durably quarantined. */
export async function relayPull(node: MbxNode, relay: string, f: typeof fetch = fetch, now = Date.now()): Promise<number> {
  const retry = v1Retry(node, relay);
  if (retry && Date.parse(retry.next_at) > now) return 0;
  if (!await relayEnrol(node, relay, f)) return 0;
  const cursorKey = `relay-cursor:${relay}`;
  const after = Number(node.store.get(cursorKey) ?? 0);
  const retryKey = `relay-v1-retry:${relay}`;
  const pause = (seq: number, reason: string) => {
    const attempts = retry?.seq === seq ? retry.attempts + 1 : 1;
    const next_at = new Date(now + Math.min(5_000 * 2 ** (attempts - 1), 3_600_000)).toISOString();
    node.store.set(retryKey, JSON.stringify({ seq, attempts, reason, next_at }));
  };
  const r = await call(node, "GET", url(relay, `/v1/relay/messages?after=${after}`), undefined, f);
  if (r.status !== 200) return 0;
  const { items, cursor } = r.json as { items: { seq: number; envelope: Envelope }[]; cursor: number };
  if (r.json.error !== undefined || !Array.isArray(items) || !Number.isSafeInteger(cursor) || cursor < after ||
      items.some((it, i) => !Number.isSafeInteger(it?.seq) || it.seq <= (i ? items[i - 1].seq : after) || it.seq > cursor || !("envelope" in it))) {
    pause(after, "invalid page");
    return 0;
  }
  node.store.set(RELAY_LAST_PULL_KEY, new Date(now).toISOString());
  let received = 0, through = after;
  for (const { seq, envelope } of items) {
    try {
      const result = node.receive(envelope, envelopeHost(envelope));
      if (result === "accepted" || result === "duplicate") received++;
      else if (checkShape(envelope) || ["rejected:bad signature", "rejected:bad sender address", "rejected:sender host mismatch"].includes(result)
          || result.startsWith("rejected:envelope cannot be canonicalized")) {
        const item_id = typeof envelope?.id === "string" ? envelope.id : "";
        const wire = Buffer.from(JSON.stringify(envelope ?? null));
        node.store.tx(() => quarantineRelayItem(node, relay, "v1", { seq, kind: "envelope", item_id, sender_pubkey: "" }, wire, result));
      } else { pause(seq, result === "rejected:host not paired" ? "host not paired" : "receive refused"); break; }
    } catch { pause(seq, "local receive failed"); break; }
    through = seq;
  }
  if (through > after) {
    const ack = await call(node, "POST", url(relay, "/v1/relay/ack"), { cursor: through }, f);
    if (ack.status === 200 && ack.json.ok === true && ack.json.error === undefined) node.store.set(cursorKey, String(through));
    else { pause(through, "ack unconfirmed"); return received; }
  }
  // An ack can succeed remotely and lose its response. Clear the warning on a clean empty poll, never infer a cursor.
  if (retry && (items.length ? through === items.at(-1)?.seq : cursor >= retry.seq)) {
    node.store.db.prepare("DELETE FROM kv WHERE k=?").run(retryKey);
  }
  return received;
}
