// H2 (relay-cf CLIENT-HOOKS.md): network identity leases for remote agents (box, other clouds), issued by the Cloudflare
// relay. Chain, verified offline by receivers: owner sig (pinned owner key) -> AgentEnrolment -> relay sig (pinned relay key)
// -> RelayIdentityLease -> session sig on the envelope. Formats and checks are copied from relay-cf src/agents.ts
// (checkEnrolment, verifyLeaseChain), made synchronous over agentmbx's own canonical()/Ed25519 (same bytes).
//
// Wire compatibility (deviation from CLIENT-HOOKS.md step 4, on purpose): 0.5.59 receivers reject any
// meta.sender_verification other than "unverified" | "leased" ("bad sender verification"), so a sender writing
// "relay-leased" would lose mail to every stock host. The envelope keeps sender_verification "unverified" and carries
// meta.relay_lease; a receiver with this hook verifies the chain and treats the sender as "relay-leased" (verified). A stock
// receiver still sees honest unverified mail.
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { canonical, fingerprint, generateKeyPair, signData, verifyData, type KeyPair } from "./crypto.ts";
import type { Envelope } from "./envelope.ts";

export const AGENT_NAME_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;
const HOST_RE = /^[a-z0-9][a-z0-9.-]{0,62}$/;
export const LEASE_CAPS = ["task.assign", "decision", "broadcast", "alert", "inbox.read", "wake.request"] as const;
export const MAX_LEASE_S = 3600, MIN_LEASE_S = 60, MAX_ENROLMENT_DAYS = 90;
export const LEASE_SKEW_MS = 300_000;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const ID_RE = /^[0-9A-Za-z_-]{8,64}$/;
const isPubkey = (k: unknown): k is string => typeof k === "string" && /^[A-Za-z0-9+/]{43}=$/.test(k);

export interface AgentEnrolment {
  v: 1; type: "agent-enrolment"; id: string; project: string; iss: string;
  agent: string; host: string; agent_pub: string; caps: string[]; max_lease_s: number; iat: string; exp: string;
}
export interface EnrolmentRevocation { v: 1; type: "agent-enrolment-revocation"; project: string; enrolment_id: string; iss: string; iat: string }
export interface RelayIdentityLease {
  v: 1; type: "relay-identity-lease"; project: string; relay_pubkey: string; enrolment_id: string; owner_fp: string;
  agent: string; host: string; agent_pub: string; session_pub: string; caps: string[]; iat: string; exp: string; nonce: string;
}
/** What a relay-leased envelope carries in meta.relay_lease. */
export interface RelayLeaseProof { enrolment: { rec: AgentEnrolment; sig: string }; lease: RelayIdentityLease; lease_sig: string; session_sig: string }

export function checkEnrolment(rec: AgentEnrolment, sig: unknown, project: string, owners: string[], now = Date.now()): string | null {
  const r = rec as Partial<AgentEnrolment> | null;
  if (!r || typeof r !== "object" || r.v !== 1 || r.type !== "agent-enrolment") return "not an agent enrolment";
  if (Object.keys(r).sort().join(",") !== "agent,agent_pub,caps,exp,host,iat,id,iss,max_lease_s,project,type,v") return "unexpected fields";
  if (r.project !== project) return "enrolment is for another project";
  if (typeof r.id !== "string" || !ID_RE.test(r.id)) return "bad id";
  if (typeof r.agent !== "string" || !AGENT_NAME_RE.test(r.agent)) return "bad agent name";
  if (typeof r.host !== "string" || !HOST_RE.test(r.host)) return "bad host";
  if (!isPubkey(r.agent_pub)) return "bad agent key";
  if (!Array.isArray(r.caps) || r.caps.some((c) => !(LEASE_CAPS as readonly string[]).includes(c)) || new Set(r.caps).size !== r.caps.length) return "bad caps";
  if (typeof r.max_lease_s !== "number" || !Number.isInteger(r.max_lease_s) || r.max_lease_s < MIN_LEASE_S || r.max_lease_s > MAX_LEASE_S) return "bad max_lease_s";
  if (typeof r.iat !== "string" || typeof r.exp !== "string" || !ISO.test(r.iat) || !ISO.test(r.exp)) return "bad timestamps";
  const iat = Date.parse(r.iat), exp = Date.parse(r.exp);
  if (iat > now + LEASE_SKEW_MS) return "not yet valid";
  if (exp <= now) return "expired";
  if (exp - iat > MAX_ENROLMENT_DAYS * 86_400_000) return "lifetime over " + MAX_ENROLMENT_DAYS + " days";
  if (!owners.length) return "no owner key is pinned";
  if (typeof sig !== "string" || !owners.some((o) => fingerprint(o) === r.iss && verifyData(o, canonical(r), sig))) return "not signed by a pinned owner key";
  return null;
}

/** relay-cf verifyLeaseChain, synchronous. Null when the chain holds at `now`. */
export function verifyLeaseChain(x: { enrolment: { rec: AgentEnrolment; sig: string }; lease: RelayIdentityLease; lease_sig: string },
  pins: { owner_pubs: string[]; relay_pubs: string[] }, now = Date.now()): string | null {
  const e = x?.enrolment, l = x?.lease;
  if (!e || !l || typeof x.lease_sig !== "string") return "no relay lease";
  if (checkEnrolment(e.rec, e.sig, e.rec?.project, pins.owner_pubs, now)) return "enrolment does not verify: " + checkEnrolment(e.rec, e.sig, e.rec?.project, pins.owner_pubs, now);
  if (l.type !== "relay-identity-lease" || !pins.relay_pubs.includes(l.relay_pubkey)) return "lease not from a pinned relay";
  if (!verifyData(l.relay_pubkey, canonical(l), x.lease_sig)) return "lease signature invalid";
  if (l.enrolment_id !== e.rec.id || l.agent !== e.rec.agent || l.host !== e.rec.host || l.agent_pub !== e.rec.agent_pub || l.project !== e.rec.project) return "lease does not match the enrolment";
  if (!Array.isArray(l.caps) || l.caps.some((c) => !e.rec.caps.includes(c))) return "lease caps exceed the enrolment";
  if (!isPubkey(l.session_pub)) return "bad session key";
  const iat = Date.parse(l.iat), exp = Date.parse(l.exp);
  if (!(exp > now) || exp - iat > e.rec.max_lease_s * 1000 || exp > Date.parse(e.rec.exp)) return "lease expired or too long";
  return null;
}

// ---- builders (the owner signs; nothing here holds the owner key) ------------------------------------------------------
export function makeEnrolment(o: { project: string; ownerPub: string; agent: string; host: string; agentPub: string; caps: string[]; days: number; maxLeaseS: number; now?: number; random?: (n: number) => Buffer }): AgentEnrolment {
  const now = o.now ?? Date.now();
  // T1044: a leading '-' would read as an option on the owner revoke-agent command line.
  const id = (o.random ?? randomBytes)(12).toString("base64url").replace(/^-/, "A");
  const rec: AgentEnrolment = { v: 1, type: "agent-enrolment", id, project: o.project, iss: fingerprint(o.ownerPub),
    agent: o.agent, host: o.host, agent_pub: o.agentPub, caps: [...new Set(o.caps)].sort(), max_lease_s: o.maxLeaseS,
    iat: new Date(now).toISOString(), exp: new Date(now + o.days * 86_400_000).toISOString() };
  const bad = checkEnrolment(rec, "x", o.project, [o.ownerPub], now);
  if (bad && bad !== "not signed by a pinned owner key") throw Object.assign(new Error("enrolment: " + bad), { code: "USAGE_ERROR" });
  return rec;
}
export const makeRevocation = (o: { project: string; enrolmentId: string; ownerPub: string; now?: number }): EnrolmentRevocation =>
  ({ v: 1, type: "agent-enrolment-revocation", project: o.project, enrolment_id: o.enrolmentId, iss: fingerprint(o.ownerPub), iat: new Date(o.now ?? Date.now()).toISOString() });

// ---- local agent key and current lease (0600 files under $MBX_HOME) ----------------------------------------------------
const keyPath = (home: string, name: string) => join(home, "agent-keys", name + ".key");
const leasePath = (home: string, name: string) => join(home, "agent-leases", name + ".json");
function writePrivate(path: string, data: string) {
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  const tmp = path + ".tmp-" + process.pid;
  writeFileSync(tmp, data, { mode: 0o600 }); chmodSync(tmp, 0o600); renameSync(tmp, path);
}
export function agentKeyInit(home: string, name: string): { publicKey: string; created: boolean } {
  if (!AGENT_NAME_RE.test(name)) throw Object.assign(new Error("bad agent name"), { code: "USAGE_ERROR" });
  const p = keyPath(home, name);
  if (existsSync(p)) return { publicKey: (JSON.parse(readFileSync(p, "utf8")) as KeyPair).publicKey, created: false };
  const kp = generateKeyPair();
  writePrivate(p, JSON.stringify(kp));
  return { publicKey: kp.publicKey, created: true };
}
export function agentKey(home: string, name: string): KeyPair | null {
  try { return JSON.parse(readFileSync(keyPath(home, name), "utf8")) as KeyPair; } catch { return null; }
}
export interface StoredLease { relay: string; enrolment: { rec: AgentEnrolment; sig: string }; lease: RelayIdentityLease; lease_sig: string; session: KeyPair; renewed_at: string; stopped?: string }
export function storedLease(home: string, name: string): StoredLease | null {
  try { return JSON.parse(readFileSync(leasePath(home, name), "utf8")) as StoredLease; } catch { return null; }
}
export const saveLease = (home: string, name: string, s: StoredLease) => writePrivate(leasePath(home, name), JSON.stringify(s));
/** The lease a send from `name` on `host` may attach now: not stopped, not expired, for this host and name. */
export function currentLease(home: string, name: string, host: string, now = Date.now()): StoredLease | null {
  const s = storedLease(home, name);
  if (!s || s.stopped || s.lease.agent !== name || s.lease.host !== host || !(Date.parse(s.lease.exp) > now)) return null;
  return s;
}
/** Renew at 2/3 of the lease's lifetime. */
export const renewDue = (s: StoredLease | null, now = Date.now()) => !s || s.stopped ? !s : now >= Date.parse(s.lease.iat) + (Date.parse(s.lease.exp) - Date.parse(s.lease.iat)) * 2 / 3;

/** POST <relay>/v2/agents/lease with a hop signed by the agent key and a fresh session key. 403 = revoked: the lease stops. */
export async function renewLease(home: string, name: string, o: { relay: string; enrolmentId?: string; enrolment?: { rec: AgentEnrolment; sig: string }; ttlS?: number; caps?: string[]; pinnedRelayPub?: string | null; f?: typeof fetch }): Promise<StoredLease> {
  const key = agentKey(home, name) ?? (() => { throw Object.assign(new Error("no agent key for " + name + ": run 'agentmbx agent-key init --as " + name + "'"), { code: "NOT_FOUND" }); })();
  const prev = storedLease(home, name);
  const enrolmentId = o.enrolmentId ?? o.enrolment?.rec.id ?? prev?.enrolment.rec.id;
  if (!enrolmentId) throw Object.assign(new Error("no enrolment id: pass --enrolment <id>"), { code: "USAGE_ERROR" });
  const session = generateKeyPair();
  const base = o.relay.replace(/\/+$/, ""), path = "/v2/agents/lease";
  const body = JSON.stringify({ enrolment_id: enrolmentId, session_pub: session.publicKey, ...(o.ttlS ? { ttl_s: o.ttlS } : {}), ...(o.caps ? { caps: o.caps } : {}) });
  const ts = String(Date.now());
  const sig = signData(key.privateKey, canonical({ method: "POST", path, ts, body: "POST:" + path + ":" + ts + ":" + body }));
  const res = await (o.f ?? fetch)(base + path, { method: "POST", body, headers: { "content-type": "application/json", "x-mbx-key": key.publicKey, "x-mbx-ts": ts, "x-mbx-sig": sig }, signal: AbortSignal.timeout(15_000) });
  const j = await res.json().catch(() => ({})) as { lease?: RelayIdentityLease; sig?: string; enrolment?: { rec: AgentEnrolment; sig: string }; error?: string };
  if (res.status === 403) {
    if (prev) saveLease(home, name, { ...prev, stopped: "revoked: " + (j.error ?? "403") });
    throw Object.assign(new Error("the relay refused the renewal (revoked): " + (j.error ?? "403")), { code: "LEASE_REVOKED" });
  }
  if (!res.ok || !j.lease || !j.sig || !j.enrolment) throw Object.assign(new Error("lease renewal failed: HTTP " + res.status + (j.error ? " " + j.error : "")), { code: "LEASE_RENEW_FAILED" });
  if (j.lease.session_pub !== session.publicKey || j.lease.agent !== name || j.lease.agent_pub !== key.publicKey) throw Object.assign(new Error("the relay answered a lease for another key"), { code: "LEASE_RENEW_FAILED" });
  if (o.pinnedRelayPub && j.lease.relay_pubkey !== o.pinnedRelayPub) throw Object.assign(new Error("the lease is not signed by the pinned relay key"), { code: "LEASE_RENEW_FAILED" });
  if (!verifyData(j.lease.relay_pubkey, canonical(j.lease), j.sig)) throw Object.assign(new Error("the lease signature does not verify"), { code: "LEASE_RENEW_FAILED" });
  const s: StoredLease = { relay: o.relay, enrolment: j.enrolment, lease: j.lease, lease_sig: j.sig, session, renewed_at: new Date().toISOString() };
  saveLease(home, name, s);
  return s;
}

// ---- envelopes ---------------------------------------------------------------------------------------------------------
/** What the session key signs: the pre-sealing envelope (like sessionPayload in envelope.ts: transport sealing fills `enc` and
 *  swaps the body for ciphertext after signing, so verifiers pass the opened envelope) without its host signature, with
 *  session_sig blanked. */
export function relayLeasePayload(e: Envelope): string {
  const { sig: _host, ...sealedOrNot } = e;
  const rest = sealedOrNot.enc ? { ...sealedOrNot, enc: null } : sealedOrNot;
  const rl = (rest.meta as { relay_lease?: RelayLeaseProof }).relay_lease;
  return canonical({ ...rest, meta: { ...rest.meta, relay_lease: rl ? { ...rl, session_sig: "" } : undefined } });
}
/** Attach the lease and session signature. Call last before the host signs (every meta change must come first). */
export function attachRelayLease(e: Envelope, s: StoredLease): Envelope {
  const proof: RelayLeaseProof = { enrolment: s.enrolment, lease: s.lease, lease_sig: s.lease_sig, session_sig: "" };
  const withLease = { ...e, meta: { ...e.meta, relay_lease: proof } } as Envelope;
  return { ...withLease, meta: { ...withLease.meta, relay_lease: { ...proof, session_sig: signData(s.session.privateKey, relayLeasePayload(withLease)) } } } as Envelope;
}
export type RelayLeaseCheck = { ok: true; caps: string[]; enrolment_id: string; project: string } | { ok: false; reason: string };
/** Receiver check (CLIENT-HOOKS.md step 5). The caller has already verified the sending host's envelope signature. */
export function checkRelayLease(e: Envelope, pins: { owner_pubs: string[]; relay_pubs: string[] }, receivedAtMs?: number): RelayLeaseCheck {
  const p = (e.meta as { relay_lease?: RelayLeaseProof }).relay_lease;
  if (!p || typeof p !== "object") return { ok: false, reason: "no relay lease" };
  const sent = Date.parse(e.ts);
  if (!Number.isFinite(sent)) return { ok: false, reason: "bad envelope time" };
  // B2 (review of #418): the sender picks ts, so the lease is also judged at the receive time (the stored received_at, or now
  // for a live check), and an envelope dated more than the skew away from receipt is refused. Backdating cannot revive an
  // expired lease or outlive a revocation.
  const recv = receivedAtMs !== undefined && Number.isFinite(receivedAtMs) ? receivedAtMs : Date.now();
  if (Math.abs(sent - recv) > LEASE_SKEW_MS) return { ok: false, reason: "envelope time is more than 5 min from when it was received" };
  const ts = Math.max(sent, recv);
  const [agent, host] = e.from.split("@");
  // the lease must be valid when the message was sent (+-5 min skew); the enrolment too
  const bad = verifyLeaseChain(p, pins, ts) ?? (Date.parse(p.lease.iat) - LEASE_SKEW_MS > ts ? "lease issued after the message" : null);
  if (bad && !(bad === "lease expired or too long" && Date.parse(p.lease.exp) + LEASE_SKEW_MS > ts && verifyLeaseChain(p, pins, Date.parse(p.lease.exp) - 1) === null)) return { ok: false, reason: bad };
  if (p.lease.agent !== agent || p.lease.host !== host) return { ok: false, reason: "lease is for " + p.lease.agent + "@" + p.lease.host + ", not " + e.from };
  if (typeof p.session_sig !== "string" || !verifyData(p.lease.session_pub, relayLeasePayload(e), p.session_sig)) return { ok: false, reason: "session signature invalid" };
  return { ok: true, caps: [...p.lease.caps], enrolment_id: p.lease.enrolment_id, project: p.lease.project };
}

// ---- owner calls to the relay (enrol / revoke); the body is { rec, sig } ------------------------------------------------
/** The project a relay base URL names (https://<host>/p/<project>), or null. */
export function projectOf(relay: string): string | null {
  try { const m = /\/p\/([a-z0-9][a-z0-9-]{0,62})\/?$/.exec(new URL(relay).pathname); return m ? m[1] : null; } catch { return null; }
}
export async function postOwnerRecord(relay: string, path: "/v2/agents/enrol" | "/v2/agents/revoke", rec: object, sig: string, f: typeof fetch = fetch): Promise<Record<string, unknown>> {
  const res = await f(relay.replace(/\/+$/, "") + path, { method: "POST", body: JSON.stringify({ rec, sig }), headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(15_000) });
  const j = await res.json().catch(() => ({})) as Record<string, unknown>;
  if (!res.ok) throw Object.assign(new Error("relay answered " + res.status + (j.error ? ": " + String(j.error) : "")), { code: "RELAY_REFUSED" });
  return j;
}

/** T1012: one spelling for a relay URL: parsed (scheme and host lowercased, default port dropped, dot segments resolved), then
 *  trailing slashes stripped. A URL that does not parse is refused, never compared raw. */
export function relayUrlKey(u: string): string {
  try { return new URL(u).href.replace(/\/+$/, ""); }
  catch { throw Object.assign(new Error(`${u}: not a valid relay URL`), { code: "USAGE_ERROR" }); }
}

/** T1012: the relay key this host pinned for a relay URL. `relay set` stores the URL as typed, so pins match on relayUrlKey. A pin
 *  that cannot be checked (spellings of the URL pinned to different keys, or an owner-named key not pinned yet) throws, so the
 *  renewal is refused instead of skipping the check. A stored key whose URL does not parse cannot name this relay. */
export function pinnedRelayKey(kv: { k: string; v: string }[], relay: string): string | null {
  const want = relayUrlKey(relay), pins = new Set<string>();
  const norm = (u: string) => { try { return relayUrlKey(u); } catch { return null; } };
  let expected = false;
  for (const { k, v } of kv) {
    if (k.startsWith("relay-key:") && norm(k.slice(10)) === want) pins.add(v);
    else if (k.startsWith("relay-key-expect:") && norm(k.slice(17)) === want) expected = true;
  }
  if (pins.size > 1) throw Object.assign(new Error(`relay ${want} has more than one pinned key on this host: confirm one with agentmbx relay set ${want} --key <fingerprint>`), { code: "LEASE_RENEW_FAILED" });
  if (!pins.size && expected) throw Object.assign(new Error(`relay ${want} has an owner-named key that is not pinned yet, so the lease cannot be checked: the daemon pins it on first contact`), { code: "LEASE_RENEW_FAILED" });
  return [...pins][0] ?? null;
}

/** Daemon hook (CLIENT-HOOKS.md step 3): renew every stored, unstopped lease at 2/3 of its lifetime. One try per agent a minute;
 *  a 403 stops the lease (agent-lease show says so). `pin` returns the relay key this host pinned for a relay URL. */
const lastTry = new Map<string, number>();
export async function renewDueLeases(home: string, pin: (relay: string) => string | null, now = Date.now(), f: typeof fetch = fetch): Promise<{ renewed: string[]; failed: { agent: string; error: string }[] }> {
  const out = { renewed: [] as string[], failed: [] as { agent: string; error: string }[] };
  let names: string[] = [];
  try { names = readdirSync(join(home, "agent-leases")).filter((x) => x.endsWith(".json")).map((x) => x.slice(0, -5)).filter((x) => AGENT_NAME_RE.test(x)); } catch { return out; }
  for (const name of names) {
    const s = storedLease(home, name);
    if (!s || s.stopped || !renewDue(s, now) || now - (lastTry.get(home + "\n" + name) ?? -Infinity) < 60_000) continue;
    lastTry.set(home + "\n" + name, now);
    try { await renewLease(home, name, { relay: s.relay, pinnedRelayPub: pin(s.relay), f }); out.renewed.push(name); }
    catch (e) { out.failed.push({ agent: name, error: (e as Error).message }); }
  }
  return out;
}
