// A faithful in-memory stand-in for relay-cf (kryptobaseddev agentmbx-relay-cf @ 13dbc8a) for the stateless client tests.
// The hop check is copied from relay-cf: src/crypto.ts canonical() + verifyData() over Web Crypto Ed25519, src/index.ts
// URL routing (/p/<project><path>, url.search, header copy with the 512/4097 caps) and src/relay-do.ts authenticate()
// (signedPath = path + search for /v2/ paths; payload canonical({ method, path, ts, body: method:path:ts:body }); 5 min window;
// a presented x-mbx-grant: x-mbx-key, if sent, must be the grant key and x-mbx-host must equal the grant host_name).
// Grants are not JWS-verified here (relay-cf nexus-grant.ts does that); the test maps grant token -> claims.
import { canonical as mbxCanonical, signData, type KeyPair } from "../../src/crypto.ts";
import { checkEncAd } from "../../src/enc-ad.ts";
import { createHash } from "node:crypto";

// ---- copied from relay-cf src/crypto.ts -----------------------------------------------------------------------------------
export function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") {
    if (typeof value === "number" && !Number.isFinite(value)) throw new Error("canonical: non-finite number");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return "[" + value.map((v) => canonical(v === undefined ? null : v)).join(",") + "]";
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonical(obj[k])).join(",") + "}";
}
const enc = new TextEncoder();
const utf8 = (s: string): Uint8Array => enc.encode(s);
const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
function b64decode(s: string): Uint8Array { const bin = atob(s); const out = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return out; }
function isB64Bytes(s: unknown, n: number): s is string { if (typeof s !== "string" || !B64_RE.test(s)) return false; try { return b64decode(s).length === n; } catch { return false; } }
const isPubkey = (k: unknown): k is string => typeof k === "string" && k.length === 44 && isB64Bytes(k, 32);
const ED = { name: "Ed25519" } as const;
export async function verifyData(pubB64: string, data: string | Uint8Array, sigB64: string): Promise<boolean> {
  try {
    if (!isPubkey(pubB64) || typeof sigB64 !== "string" || !isB64Bytes(sigB64, 64)) return false;
    const k = await crypto.subtle.importKey("raw", b64decode(pubB64) as BufferSource, ED, false, ["verify"]);
    return await crypto.subtle.verify(ED, k, b64decode(sigB64) as BufferSource, (typeof data === "string" ? utf8(data) : data) as BufferSource);
  } catch { return false; }
}
const HOP_WINDOW_MS = 300_000;

export interface Grant { ed25519_pub: string; host_name: string }
export interface Seen { method: string; project: string; path: string; search: string; headers: Record<string, string>; body: string; who: string | null }

/** relay-cf index.ts + relay-do.ts handle()/authenticate(), routes used by agentmbx/relay. */
export function fakeRelay(o: { project: string; relayKey: KeyPair; enrolled?: Record<string, string>; grants?: Record<string, Grant>; now?: () => number }) {
  const hosts = new Map<string, string>(Object.entries(o.enrolled ?? {}).map(([pub, name]) => [pub, name])); // pubkey -> host
  const items = new Map<string, { seq: number; kind: string; item_id: string; sender_pubkey: string; wire_b64: string }[]>();
  const seqs = new Map<string, number>(), dedup = new Map<string, { seq: number; hash: string }>(), ads = new Map<string, { record: unknown; sig: string }>();
  const epoch = "6f1c1c9e-0000-4000-8000-000000000001";
  const seen: Seen[] = [];
  const now = o.now ?? Date.now;
  const json = (status: number, body: unknown) => ({ status, json: async () => body, text: async () => JSON.stringify(body) });

  async function authenticate(h: Record<string, string>, method: string, signedPath: string, body: string): Promise<string | null> {
    const ts = h["x-mbx-ts"], sig = h["x-mbx-sig"];
    if (!ts || !sig || !Number.isFinite(Number(ts)) || Math.abs(now() - Number(ts)) > HOP_WINDOW_MS) return null;
    const payload = canonical({ method, path: signedPath, ts, body: method + ":" + signedPath + ":" + ts + ":" + body });
    if (h["x-mbx-grant"] !== undefined) {
      if (h["x-mbx-grant"].length > 4096) return null;
      const c = o.grants?.[h["x-mbx-grant"]];
      if (!c) return null;
      const pub = c.ed25519_pub;
      if (!isPubkey(pub) || (h["x-mbx-key"] !== undefined && h["x-mbx-key"] !== pub)) return null;
      if (!(await verifyData(pub, payload, sig))) return null;
      if (h["x-mbx-host"] !== undefined && h["x-mbx-host"] !== c.host_name) return null;
      hosts.set(pub, c.host_name); // admitNexusHost
      return pub;
    }
    const key = h["x-mbx-key"], name = h["x-mbx-host"];
    const candidates = key ? (hosts.has(key) ? [key] : []) : [...hosts].filter(([, n]) => n === name).map(([k]) => k);
    for (const k of candidates) if (await verifyData(k, payload, sig)) return k;
    return null;
  }

  const sign = (x: unknown) => signData(o.relayKey.privateKey, mbxCanonical(x));
  async function fetch(url: string, init: { method: string; headers: Record<string, string>; body?: string }) {
    const u = new URL(url);
    const m = /^\/p\/([^/]+)(\/.*)$/.exec(u.pathname);
    if (!m || m[1] !== o.project) return json(404, { error: "unknown project" });
    const path = m[2]!, body = init.body ?? "", method = init.method;
    const lower = Object.fromEntries(Object.entries(init.headers).map(([k, v]) => [k.toLowerCase(), v]));
    const headers: Record<string, string> = {};
    for (const k of ["x-mbx-host", "x-mbx-key", "x-mbx-ts", "x-mbx-sig"]) { const v = lower[k]; if (v !== undefined) headers[k] = v.slice(0, 512); }
    if (lower["x-mbx-grant"] !== undefined) headers["x-mbx-grant"] = lower["x-mbx-grant"].slice(0, 4097);
    const signedPath = path.startsWith("/v2/") ? path + u.search : path;
    const q = new URLSearchParams(u.search);
    if (method === "GET" && path === "/v2/relay/info") {
      const me = headers["x-mbx-sig"] ? await authenticate(headers, "GET", signedPath, body) : null;
      seen.push({ method, project: m[1]!, path, search: u.search, headers, body, who: me });
      return json(200, { v: 2, relay_pubkey: o.relayKey.publicKey, epoch, version: "fake", limits: { max_item_bytes: 524288, max_batch: 20, max_pull: 100, max_pull_bytes: 2097152, max_targets: 16, retention_days: 7, min_poll_ms: 1000 },
        ...(me ? { you: { host: hosts.get(me), pubkey: me, head_seq: seqs.get(me) ?? 0, acked_through: 0, enc_ad: null } } : {}) });
    }
    const me = await authenticate(headers, method, signedPath, body);
    seen.push({ method, project: m[1]!, path, search: u.search, headers, body, who: me });
    if (!me) return json(401, { error: "bad relay hop" });
    const j = () => JSON.parse(body || "{}");
    if (method === "POST" && path === "/v2/relay/items") {
      const results = [];
      for (const it of j().items) {
        const id = it.item_id, done: { host_pubkey: string; seq: number; wire_hash: string; fresh: boolean }[] = [];
        let rejected: string | null = null;
        for (const t of it.targets) {
          if (!hosts.has(t.host_pubkey)) { rejected = "target not enrolled"; break; }
          const wire = Buffer.from(t.wire_b64, "base64"), e = JSON.parse(wire.toString("utf8"));
          if (e.id !== id) { rejected = "item id is not the envelope id"; break; }
          if (!e.enc) { rejected = "envelope body is not sealed"; break; }
          const hash = createHash("sha256").update(wire).digest("hex"), dk = me + "|" + id + "|" + t.host_pubkey, hit = dedup.get(dk);
          if (hit) { if (hit.hash !== hash) { rejected = "conflict"; break; } done.push({ host_pubkey: t.host_pubkey, seq: hit.seq, wire_hash: hit.hash, fresh: false }); continue; }
          const seq = (seqs.get(t.host_pubkey) ?? 0) + 1; seqs.set(t.host_pubkey, seq); dedup.set(dk, { seq, hash });
          const q2 = items.get(t.host_pubkey) ?? []; q2.push({ seq, kind: it.kind, item_id: id, sender_pubkey: me, wire_b64: t.wire_b64 }); items.set(t.host_pubkey, q2);
          done.push({ host_pubkey: t.host_pubkey, seq, wire_hash: hash, fresh: true });
        }
        if (rejected) { results.push({ item_id: id, status: "rejected:" + rejected, targets: [] }); continue; }
        const accept = { v: 1, type: "relay-accept", relay_pubkey: o.relayKey.publicKey, epoch, sender_pubkey: me, item_id: id, targets: done.map(({ host_pubkey, seq, wire_hash }) => ({ host_pubkey, seq, wire_hash })), at: new Date(now()).toISOString() };
        results.push({ item_id: id, status: done.some((d) => d.fresh) ? "accepted" : "duplicate", targets: done.map(({ host_pubkey, seq }) => ({ host_pubkey, seq })), accept, sig: sign(accept) });
      }
      return json(200, { results });
    }
    if (method === "GET" && path === "/v2/relay/items") {
      if (q.get("epoch") !== null && q.get("epoch") !== epoch) return json(409, { error: "relay epoch changed: pull again from 0", epoch });
      const after = Number(q.get("after") ?? 0), limit = Number(q.get("limit") ?? 100);
      const rows = (items.get(me) ?? []).filter((r) => r.seq > after);
      const page = rows.slice(0, limit);
      return json(200, { epoch, head_seq: seqs.get(me) ?? 0, items: page, last_seq: page.length ? page[page.length - 1]!.seq : after, more: rows.length > page.length });
    }
    if (method === "POST" && path === "/v2/relay/ack") {
      const { epoch: e, through } = j();
      if (e !== epoch) return json(409, { error: "relay epoch changed", code: "EPOCH", epoch });
      const before = (items.get(me) ?? []).length;
      items.set(me, (items.get(me) ?? []).filter((r) => r.seq > through));
      return json(200, { acked_through: through, deleted: before - (items.get(me) ?? []).length, head_seq: seqs.get(me) ?? 0 });
    }
    if (method === "POST" && path === "/v2/relay/enc-key") {
      const { ad, sig } = j();
      const bad = checkEncAd(ad, String(sig ?? ""), { host: hosts.get(me), host_pubkey: me });
      if (bad) return json(400, { error: "enc-key ad refused: " + bad });
      ads.set(me, { record: ad, sig });
      return json(200, { ok: true });
    }
    if (method === "GET" && path === "/v2/relay/enc-key") {
      const pk = q.get("pubkey") ?? [...hosts].find(([, n]) => n === q.get("host"))?.[0];
      const a = pk ? ads.get(pk) : undefined;
      return a ? json(200, { host: hosts.get(pk!), host_pubkey: pk, enc_pub: (a.record as { enc_pub: string }).enc_pub, ad: a.record, ad_sig: a.sig }) : json(404, { error: "unknown host" });
    }
    if (method === "GET" && (path === "/v2/relay/directory" || path === "/v2/relay/owner-directory"))
      return json(200, { v: 1, type: "owner-directory-cache", derived_cache: true, gen: 0, owner_fp: q.get("owner_fp") });
    return json(404, { error: "not found" });
  }
  return { fetch, seen, items, epoch, hosts };
}
