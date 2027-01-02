// agentmbx/relay: a STATELESS relay v2 client for hosts that keep no AgentMBX node, such as Cleo Nexus cloud identities
// (<label>@nexus-<org>) behind RelayMailTransport. No SQLite, no filesystem, no module-level mutable state: every call takes
// explicit { relayUrl, project, host, hostKey, grant?, fetch? }, and storage, cursors and per-message acks stay with the caller.
//
// Wire compatibility (relay-cf src/index.ts + src/relay-do.ts, agentmbx src/relay-v2.ts):
// - URL: <origin>/p/<project><path>, where path is /v2/relay/... (a relayUrl that already ends in /p/<project> is used as is).
// - Hop auth headers: x-mbx-host, x-mbx-key, x-mbx-ts (ms since epoch), x-mbx-sig, and x-mbx-grant (a Nexus grant_v1 JWS) when given.
// - x-mbx-sig = Ed25519 over canonical({ method, path, ts, body: method + ":" + path + ":" + ts + ":" + body }) where path is the
//   path after /p/<project> WITH its query (relay-cf signs path + url.search for /v2/ paths) and body is the exact request body
//   ("" for GET). The relay accepts ts within 5 minutes of its clock.
// - Items: push { items: [{ kind, item_id, targets: [{ host_pubkey, wire_b64 }] }] } (<= 20 items, <= 16 targets each);
//   pull ?after&limit&epoch -> { epoch, head_seq, items: [{ seq, kind, item_id, sender_pubkey, wire_b64 }], last_seq, more };
//   ack { epoch, through }. An envelope wire is the UTF-8 JSON of a SEALED, host-signed v3 envelope whose id is the item_id.
import { createPrivateKey, createPublicKey, createHash, randomBytes, type KeyObject } from "node:crypto";
import { canonical, fingerprint, keyPairFromPrivate, signData, verifyData } from "./crypto.ts";
import { encPublicKeyOf, openBody, sealBody, type EncBody } from "./body-encryption.ts";
import { checkEncAd, ENC_AD_TTL_MS, type EncAdRecord } from "./enc-ad.ts";
import {
  checkMetadata, checkShape, envelopeSigningPayload, fitSubject, KINDS, MAX_BODY, MAX_RECIPIENTS, MAX_REFS, NAME_RE, parseMeta,
  SENDER_VERIFICATIONS, verifyEnvelope, withHostSig,
  type CostFooterMetadata, type Envelope, type EnvelopeMetadata, type Kind, type Meta, type SenderVerification,
} from "./envelope.ts";

export type { CostFooterMetadata, EncBody, EncAdRecord, Envelope, EnvelopeMetadata, Kind, Meta, SenderVerification };
export { checkMetadata, checkShape, KINDS, SENDER_VERIFICATIONS, verifyEnvelope, envelopeSigningPayload };
// task/v1 task-coordination helpers (pure, no node imports): Nexus builds and reads task messages with these.
export * from "./task-coord.ts";

/** relay-cf limits (QUOTA in relay-do.ts): per push batch, per item, per pull page, and the hop clock window. */
export const RELAY_LIMITS = { maxBatch: 20, maxTargets: 16, maxPull: 100, maxGrantChars: 4096, maxHeaderChars: 512, hopWindowMs: 300_000 } as const;
export const PROJECT_RE = /^[a-z][a-z0-9-]{1,31}$/;
export const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

// ---- keys --------------------------------------------------------------------------------------------------------------
/** A key as Nexus or agentmbx may hold it: base64 or base64url of the raw 32 bytes, raw bytes, a PEM string, a node KeyObject or an OKP JWK. */
export type KeyInput = string | Uint8Array | KeyObject | JsonWebKey;
/** An external Ed25519 signer (KMS, HSM, or a key Nexus opened and keeps in its own scope). sign() gets the exact UTF-8
 *  string to sign and returns the standard base64 of the 64-byte signature. publicKey: base64 of the raw 32-byte key. */
export interface Ed25519Signer { publicKey: string; sign(data: string): string | Promise<string> }
/** An external X25519 opener: open(enc, envelopeId) returns the plaintext body (agentmbx-enc-1 HKDF context = envelope id). */
export interface X25519Opener { publicKey: string; open(enc: EncBody, envelopeId: string): string | Promise<string> }
export interface KeyPairInput { publicKey?: KeyInput; privateKey: KeyInput }
export type HostKey = KeyPairInput | Ed25519Signer;
export type EncKey = KeyPairInput | X25519Opener;

const B64_RE = /^[A-Za-z0-9+/]*={0,2}$/, B64URL_RE = /^[A-Za-z0-9_-]*$/;
const fromB64url = (s: string) => Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");

function jwkOf(k: KeyObject): JsonWebKey { return k.export({ format: "jwk" }) as JsonWebKey; }
/** Raw 32-byte key (base64) from any KeyInput. which: the private (d) or public (x) half. */
function raw32(input: KeyInput, which: "private" | "public", crv: "Ed25519" | "X25519"): string {
  const done = (b: Uint8Array) => { if (b.length !== 32) throw new Error("expected a 32-byte " + crv + " " + which + " key"); return Buffer.from(b).toString("base64"); };
  if (input instanceof Uint8Array) return done(input);
  if (typeof input === "string") {
    const t = input.trim();
    if (t.startsWith("-----BEGIN")) return raw32(which === "private" ? createPrivateKey(t) : createPublicKey(t), which, crv);
    if (B64_RE.test(t) && Buffer.from(t, "base64").length === 32) return done(Buffer.from(t, "base64"));
    if (B64URL_RE.test(t)) return done(fromB64url(t));
    throw new Error("unreadable " + crv + " " + which + " key");
  }
  if (typeof (input as KeyObject).export === "function" && typeof (input as KeyObject).type === "string") {
    const k = input as KeyObject;
    const j = jwkOf(k.type === "private" && which === "public" ? createPublicKey(k) : k);
    return raw32(j, which, crv);
  }
  const j = input as JsonWebKey;
  if (j.kty !== "OKP" || j.crv !== crv) throw new Error("expected an OKP " + crv + " JWK");
  const v = which === "private" ? j.d : j.x;
  if (typeof v !== "string") throw new Error("the JWK has no " + which + " key");
  return done(fromB64url(v));
}

/** Normalize an Ed25519 key pair to agentmbx form (base64 raw 32-byte seed and public key); the public half, when
 *  given, must match the one derived from the private key. Never logs or echoes key material. */
export function ed25519KeyPair(k: KeyPairInput): { publicKey: string; privateKey: string } {
  const pair = keyPairFromPrivate(raw32(k.privateKey, "private", "Ed25519"));
  if (k.publicKey !== undefined && raw32(k.publicKey, "public", "Ed25519") !== pair.publicKey) throw new Error("the Ed25519 public key does not match the private key");
  return pair;
}
/** Normalize an X25519 key pair to base64 raw 32-byte keys (public derived from private, checked when given). */
export function x25519KeyPair(k: KeyPairInput): { publicKey: string; privateKey: string } {
  const priv = raw32(k.privateKey, "private", "X25519");
  const publicKey = encPublicKeyOf(priv);
  if (k.publicKey !== undefined && raw32(k.publicKey, "public", "X25519") !== publicKey) throw new Error("the X25519 public key does not match the private key");
  return { publicKey, privateKey: priv };
}

const isSigner = (k: HostKey): k is Ed25519Signer => typeof (k as Ed25519Signer).sign === "function";
const isOpener = (k: EncKey): k is X25519Opener => typeof (k as X25519Opener).open === "function";

/** An Ed25519Signer for any HostKey: an injected signer is used as is (its publicKey must be base64 raw 32 bytes). */
export function hostSigner(k: HostKey): Ed25519Signer {
  if (isSigner(k)) {
    if (typeof k.publicKey !== "string" || Buffer.from(k.publicKey, "base64").length !== 32) throw new Error("signer publicKey must be base64 of a raw 32-byte Ed25519 key");
    return k;
  }
  const pair = ed25519KeyPair(k);
  return { publicKey: pair.publicKey, sign: (data: string) => signData(pair.privateKey, data) };
}
/** An X25519Opener for any EncKey. */
export function encOpener(k: EncKey): X25519Opener {
  if (isOpener(k)) return k;
  const pair = x25519KeyPair(k);
  return { publicKey: pair.publicKey, open: (enc: EncBody, id: string) => openBody(enc, pair.privateKey, id) };
}

// ---- hop signing ---------------------------------------------------------------------------------------------------------
/** The path and query exactly as relay-cf will see them after WHATWG URL parsing (so the signed bytes match). */
export function normalizePathAndQuery(pathAndQuery: string): string {
  if (!pathAndQuery.startsWith("/")) throw new Error("path must start with /");
  const u = new URL(pathAndQuery, "https://relay.invalid");
  return u.pathname + u.search;
}
/** The exact string the hop signature covers (relay-cf relay-do.ts authenticate). */
export function relayRequestPayload(method: string, pathAndQuery: string, ts: string, body: string): string {
  return canonical({ method, path: pathAndQuery, ts, body: method + ":" + pathAndQuery + ":" + ts + ":" + body });
}

export interface SignRelayRequestInput {
  method: "GET" | "POST"; pathAndQuery: string; body?: string; host: string; hostKey: HostKey; grant?: string;
  /** ms since epoch; defaults to Date.now(). */
  ts?: number | string;
}
/** Hop headers for one relay request: content-type, x-mbx-host, x-mbx-key, x-mbx-ts, x-mbx-sig, and x-mbx-grant when a grant is given. */
export async function signRelayRequest(i: SignRelayRequestInput): Promise<Record<string, string>> {
  if (!HOST_RE.test(i.host)) throw new Error("bad host name for the relay (HOST_RE)");
  if (i.grant !== undefined && (typeof i.grant !== "string" || !i.grant || i.grant.length > RELAY_LIMITS.maxGrantChars)) throw new Error("grant must be a non-empty string of at most " + RELAY_LIMITS.maxGrantChars + " characters");
  const signer = hostSigner(i.hostKey);
  const path = normalizePathAndQuery(i.pathAndQuery), ts = String(i.ts ?? Date.now()), body = i.body ?? "";
  if (!/^\d{1,16}$/.test(ts)) throw new Error("ts must be milliseconds since the epoch");
  const sig = await signer.sign(relayRequestPayload(i.method, path, ts, body));
  return { "content-type": "application/json", "x-mbx-host": i.host, "x-mbx-key": signer.publicKey, "x-mbx-ts": ts, "x-mbx-sig": sig,
    ...(i.grant !== undefined ? { "x-mbx-grant": i.grant } : {}) };
}

// ---- low-level HTTP --------------------------------------------------------------------------------------------------------
export type RelayFetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal; redirect?: "error" }) => Promise<{ status: number; json(): Promise<unknown>; text?(): Promise<string>; headers?: { get(name: string): string | null } }>;
export interface RelayContext { relayUrl: string; project: string; host: string; hostKey: HostKey; grant?: string; fetch?: RelayFetch; timeoutMs?: number }

const MAX_RETRY_AFTER_MS = 3_600_000;
/** A Retry-After header in ms: seconds or an HTTP date, capped at 1 h. Null when it is absent, unreadable or already over. */
export function retryAfterMs(v: string | null | undefined, now = Date.now()): number | null {
  if (!v) return null;
  const s = Number(v);
  const ms = Number.isFinite(s) ? s * 1000 : Date.parse(v) - now;
  return Number.isFinite(ms) && ms > 0 ? Math.min(ms, MAX_RETRY_AFTER_MS) : null;
}

/** A relay answer other than 200. code/epoch/head_seq are copied from the relay's JSON when present (409 EPOCH: pull again from 0).
 *  retryAfterMs is the relay's Retry-After (429): call again no sooner than that. Null when the relay named no wait. */
export class RelayError extends Error {
  readonly status: number; readonly code: string | null; readonly epoch: string | null; readonly head_seq: number | null; readonly body: unknown; readonly retryAfterMs: number | null;
  constructor(status: number, body: unknown, what: string, retryAfter: number | null = null) {
    const j = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
    super("relay " + what + " answered " + status + (typeof j.error === "string" ? ": " + j.error.slice(0, 300) : ""));
    this.name = "RelayError"; this.status = status; this.body = body; this.retryAfterMs = retryAfter;
    this.code = typeof j.code === "string" ? j.code : status === 409 ? "EPOCH" : null;
    this.epoch = typeof j.epoch === "string" ? j.epoch : null;
    this.head_seq = typeof j.head_seq === "number" ? j.head_seq : null;
  }
}

/** The project base URL: relayUrl (an origin) + /p/<project>, or relayUrl itself when it already ends in /p/<project>. */
export function relayBase(relayUrl: string, project: string): string {
  if (!PROJECT_RE.test(project)) throw new Error("bad relay project name");
  const u = new URL(relayUrl);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname))) throw new Error("relayUrl must be https (http only for localhost)");
  if (u.search || u.hash) throw new Error("relayUrl must not carry a query or fragment");
  const b = u.origin + u.pathname.replace(/\/+$/, "");
  return b.endsWith("/p/" + project) ? b : b + "/p/" + project;
}

async function call(ctx: RelayContext, method: "GET" | "POST", pathAndQuery: string, obj: unknown, what: string, signed = true): Promise<{ status: number; json: unknown; retryAfter: number | null }> {
  const f: RelayFetch = ctx.fetch ?? (globalThis.fetch as unknown as RelayFetch);
  const path = normalizePathAndQuery(pathAndQuery);
  const body = obj === undefined ? "" : JSON.stringify(obj);
  const headers = signed ? await signRelayRequest({ method, pathAndQuery: path, body, host: ctx.host, hostKey: ctx.hostKey, grant: ctx.grant }) : { "content-type": "application/json" };
  const res = await f(relayBase(ctx.relayUrl, ctx.project) + path, { method, headers, ...(body ? { body } : {}), signal: AbortSignal.timeout(ctx.timeoutMs ?? 15_000), redirect: "error" });
  const json = await res.json().catch(() => null);
  return { status: res.status, json, retryAfter: typeof res.headers?.get === "function" ? retryAfterMs(res.headers.get("retry-after")) : null };
}
async function ok<T>(ctx: RelayContext, method: "GET" | "POST", path: string, obj: unknown, what: string, signed = true): Promise<T> {
  const r = await call(ctx, method, path, obj, what, signed);
  if (r.status !== 200) throw new RelayError(r.status, r.json, what, r.retryAfter);
  return r.json as T;
}

export interface RelayInfo {
  v: 2; relay_pubkey: string; epoch: string; version: string;
  limits: { max_item_bytes: number; max_batch: number; max_pull: number; max_pull_bytes: number; max_targets: number; retention_days: number; min_poll_ms: number; [k: string]: number };
  you?: { host: string; pubkey: string; head_seq: number; acked_through: number; enc_ad: { enc_pub: string | null; exp: string | null; v1: string | null } | null };
}
/** GET /v2/relay/info. Signed by default, so the answer carries "you" when the relay admits this host (enrolment or grant). */
export async function relayInfo(ctx: RelayContext, opts: { signed?: boolean } = {}): Promise<RelayInfo> {
  const j = await ok<RelayInfo>(ctx, "GET", "/v2/relay/info", undefined, "info", opts.signed !== false);
  if (!j || j.v !== 2 || typeof j.relay_pubkey !== "string" || typeof j.epoch !== "string" || !j.limits) throw new RelayError(200, j, "info (not a v2 relay)");
  return j;
}

export interface PushTarget { host_pubkey: string; wire_b64: string }
export interface PushItem { kind: "envelope" | "receipt"; item_id: string; targets: PushTarget[] }
export interface RelayAccept { v: 1; type: "relay-accept"; relay_pubkey: string; epoch: string; sender_pubkey: string; item_id: string; targets: { host_pubkey: string; seq: number; wire_hash: string }[]; at: string }
export interface PushResult { item_id: string; status: string; targets: { host_pubkey: string; seq: number }[]; accept?: RelayAccept; sig?: string }
/** POST /v2/relay/items: at most 20 items of at most 16 targets. Per-item outcomes are in results[].status: accepted, duplicate or rejected:<why>. */
export async function pushItems(ctx: RelayContext, items: PushItem[]): Promise<{ results: PushResult[] }> {
  if (!Array.isArray(items) || !items.length || items.length > RELAY_LIMITS.maxBatch) throw new Error("push 1.." + RELAY_LIMITS.maxBatch + " items per batch");
  for (const it of items) if (!Array.isArray(it.targets) || !it.targets.length || it.targets.length > RELAY_LIMITS.maxTargets) throw new Error("each item needs 1.." + RELAY_LIMITS.maxTargets + " targets");
  const j = await ok<{ results?: PushResult[] }>(ctx, "POST", "/v2/relay/items", { items }, "push");
  return { results: Array.isArray(j?.results) ? j.results : [] };
}

export interface PulledItem { seq: number; kind: string; item_id: string; sender_pubkey: string; wire_b64: string }
export interface PullPage { epoch: string; head_seq: number; items: PulledItem[]; last_seq: number; more: boolean }
/** GET /v2/relay/items?after&limit[&epoch]. With epoch, a changed relay epoch answers RelayError 409 (code EPOCH): restart from after=0. */
export async function pullItems(ctx: RelayContext, o: { after?: number; limit?: number; epoch?: string } = {}): Promise<PullPage> {
  const after = o.after ?? 0, limit = o.limit ?? RELAY_LIMITS.maxPull;
  if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1) throw new Error("after must be >= 0 and limit >= 1");
  const q = new URLSearchParams({ after: String(after), limit: String(Math.min(limit, RELAY_LIMITS.maxPull)) });
  if (o.epoch !== undefined) q.set("epoch", o.epoch);
  const j = await ok<PullPage>(ctx, "GET", "/v2/relay/items?" + q.toString(), undefined, "pull");
  return { epoch: j.epoch, head_seq: j.head_seq, items: Array.isArray(j.items) ? j.items : [], last_seq: j.last_seq, more: j.more === true };
}

/** POST /v2/relay/ack { epoch, through }: deletes this host's items with seq <= through. Ack only after the caller durably stored them. */
export async function ackThrough(ctx: RelayContext, o: { epoch: string; through: number }): Promise<{ acked_through: number; deleted: number; head_seq: number }> {
  if (typeof o.epoch !== "string" || !o.epoch || !Number.isSafeInteger(o.through) || o.through < 0) throw new Error("ack needs the pull epoch and a seq >= 0");
  return ok(ctx, "POST", "/v2/relay/ack", { epoch: o.epoch, through: o.through }, "ack");
}

export interface EncKeyAnswer { host: string; host_pubkey: string; enc_pub: string; sig?: string; ad?: EncAdRecord; ad_sig?: string }
/** GET /v2/relay/enc-key?pubkey= (or ?host= when exactly one enrolment has that name). Null on 404. UNVERIFIED: pass it to verifyEncKeyAnswer. */
export async function getEncKey(ctx: RelayContext, q: { pubkey: string } | { host: string }): Promise<EncKeyAnswer | null> {
  const p = "pubkey" in q ? new URLSearchParams({ pubkey: q.pubkey }) : new URLSearchParams({ host: q.host });
  const r = await call(ctx, "GET", "/v2/relay/enc-key?" + p.toString(), undefined, "enc-key");
  if (r.status === 404) return null;
  if (r.status !== 200) throw new RelayError(r.status, r.json, "enc-key", r.retryAfter);
  return r.json as EncKeyAnswer;
}
/** The recipient's X25519 key only from a signed, current v2 ad by the PINNED host key (agentmbx encFromRelayAnswer); never a v1 ad. */
export function verifyEncKeyAnswer(answer: EncKeyAnswer | null, peer: { pubkey: string; host?: string }, now = Date.now()): { enc_pub: string; iat: string } | { reason: string } {
  if (!answer) return { reason: "the relay holds no advertisement for this peer" };
  if (answer.ad === undefined) return { reason: typeof answer.enc_pub === "string" ? "unexpiring v1 advertisement" : "unsigned" };
  const bad = checkEncAd(answer.ad, answer.ad_sig, { host_pubkey: peer.pubkey, ...(peer.host !== undefined ? { host: peer.host } : {}) }, now);
  return bad ? { reason: bad } : { enc_pub: answer.ad.enc_pub, iat: answer.ad.iat };
}
/** POST /v2/relay/enc-key: advertise this host's X25519 key (signed, expiring v2 ad) so senders can seal for it. */
export async function publishEncKey(ctx: RelayContext, encPub: string, o: { now?: number; ttlMs?: number } = {}): Promise<{ ad: EncAdRecord; sig: string }> {
  const signer = hostSigner(ctx.hostKey), now = o.now ?? Date.now();
  if (Buffer.from(encPub, "base64").length !== 32) throw new Error("encPub must be base64 of a raw 32-byte X25519 key");
  const ad: EncAdRecord = { v: 2, type: "enc-ad", host: ctx.host, host_pubkey: signer.publicKey, enc_pub: encPub, iat: new Date(now).toISOString(), exp: new Date(now + (o.ttlMs ?? ENC_AD_TTL_MS)).toISOString() };
  const sig = await signer.sign(canonical(ad));
  await ok(ctx, "POST", "/v2/relay/enc-key", { ad, sig }, "enc-key publish");
  return { ad, sig };
}

/** GET /v2/relay/directory: the derived owner-directory cache (unsigned by the relay; verify the owner/device signatures inside). */
export async function getDirectory(ctx: RelayContext, q: { owner_fp?: string; since_gen?: number } = {}): Promise<unknown> {
  return ok(ctx, "GET", "/v2/relay/directory" + dirQuery(q), undefined, "directory");
}
/** GET /v2/relay/owner-directory: the same view under its owner-directory path. */
export async function getOwnerDirectory(ctx: RelayContext, q: { owner_fp?: string; since_gen?: number } = {}): Promise<unknown> {
  return ok(ctx, "GET", "/v2/relay/owner-directory" + dirQuery(q), undefined, "owner-directory");
}
function dirQuery(q: { owner_fp?: string; since_gen?: number }): string {
  const p = new URLSearchParams();
  if (q.owner_fp !== undefined) p.set("owner_fp", q.owner_fp);
  if (q.since_gen !== undefined) p.set("since_gen", String(q.since_gen));
  const s = p.toString();
  return s ? "?" + s : "";
}

/** A relay accept is ours only if the pinned relay key signed it for this item, this target and exactly these wire bytes. */
export function verifyRelayAccept(r: PushResult | undefined, o: { relayPubkey: string; senderPubkey: string; itemId: string; target: string; wireHash: string }): RelayAccept | null {
  if (!r || (r.status !== "accepted" && r.status !== "duplicate") || !r.accept || typeof r.sig !== "string") return null;
  const a = r.accept;
  if (a.type !== "relay-accept" || a.relay_pubkey !== o.relayPubkey || a.sender_pubkey !== o.senderPubkey || a.item_id !== o.itemId) return null;
  const t = Array.isArray(a.targets) ? a.targets.find((x) => x.host_pubkey === o.target) : undefined;
  if (!t || t.wire_hash !== o.wireHash || !Number.isSafeInteger(t.seq)) return null;
  return verifyData(o.relayPubkey, canonical(a), r.sig) ? a : null;
}

// ---- envelopes ---------------------------------------------------------------------------------------------------------------
/** Outbound kinds a bridge may receive: every envelope kind plus the Nexus alias "needs_reply". */
export type OutboundKind = Kind | "needs_reply";
/** "needs_reply" -> { kind: "message", needs_reply: true }; every AgentMBX kind passes through with needs_reply (default false).
 *  Anything else throws. */
export function normalizeOutboundKind(kind: string | undefined, needs_reply?: boolean): { kind: Kind; needs_reply: boolean } {
  if (kind === undefined) return { kind: "message", needs_reply: needs_reply ?? false };
  if (kind === "needs_reply") return { kind: "message", needs_reply: true };
  if ((KINDS as readonly string[]).includes(kind)) return { kind: kind as Kind, needs_reply: needs_reply ?? false };
  throw new Error("unknown message kind " + JSON.stringify(String(kind).slice(0, 40)) + " (known: " + KINDS.join(", ") + ", needs_reply)");
}

const ROLE_RE = /^role:[a-z0-9][a-z0-9-]{0,39}$/, TASK_RE = /^task:[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** A remote recipient: name@host, "*", role:<name> or task:<id>. Bare names mean "on the sending host" and are refused here. */
export function checkRecipient(t: string): string | null {
  if (t === "*" || ROLE_RE.test(t) || TASK_RE.test(t)) return null;
  const at = t.lastIndexOf("@");
  if (at > 0 && NAME_RE.test(t.slice(0, at)) && HOST_RE.test(t.slice(at + 1))) return null;
  return "bad recipient " + JSON.stringify(t.slice(0, 80)) + ": expected name@host, *, role:<name> or task:<id>";
}
export const isBroadcast = (t: string) => t === "*" || t.startsWith("role:") || t.startsWith("task:");

export interface BuildEnvelopeInput {
  from: string; to: string[]; subject: string; body: string;
  kind?: OutboundKind; needs_reply?: boolean; thread_id?: string; in_reply_to?: string | null; refs?: string[];
  metadata?: EnvelopeMetadata | CostFooterMetadata;
  /** Defaults to "cloud-delegated" (R9): a stateless host never holds a local identity lease. */
  sender_verification?: SenderVerification;
  id?: string; ts?: string | Date;
  origin?: "agent" | "external"; hop?: number; project?: string; project_key?: string; on_behalf_of?: string;
}

const B32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** A fresh ULID (48-bit ms time + 80 random bits), with no shared monotonic state. */
export function newEnvelopeId(now = Date.now()): string {
  let t = now, ts = "";
  for (let i = 0; i < 10; i++) { ts = B32[t % 32] + ts; t = Math.floor(t / 32); }
  return ts + Array.from(randomBytes(16)).map((b) => B32[b % 32]).join("");
}

/** Build and validate an unsigned v3 envelope (plaintext body, enc: null). Throws on anything a receiver would refuse. */
export function buildStatelessEnvelope(host: string, i: BuildEnvelopeInput): Envelope {
  if (typeof i.from !== "string" || !i.from.endsWith("@" + host) || !NAME_RE.test(i.from.slice(0, -host.length - 1)))
    throw new Error("from must be <name>@" + host + " with name matching " + NAME_RE.source + " (receivers refuse other sender addresses)");
  if (!Array.isArray(i.to) || !i.to.length || i.to.length > MAX_RECIPIENTS) throw new Error("1.." + MAX_RECIPIENTS + " recipients");
  const to = [...new Set(i.to)];
  for (const t of to) { const bad = checkRecipient(t); if (bad) throw new Error(bad); }
  if (typeof i.subject !== "string" || !i.subject.trim()) throw new Error("subject is required");
  if (typeof i.body !== "string" || Buffer.byteLength(i.body) > MAX_BODY) throw new Error("body must be a string of at most " + MAX_BODY + " bytes");
  if (i.refs !== undefined && (!Array.isArray(i.refs) || i.refs.length > MAX_REFS)) throw new Error("at most " + MAX_REFS + " refs");
  const sv = i.sender_verification ?? "cloud-delegated";
  if (!(SENDER_VERIFICATIONS as readonly string[]).includes(sv)) throw new Error("bad sender_verification");
  if (sv === "leased") throw new Error("a stateless host holds no identity lease: use cloud-delegated or unverified");
  if (i.metadata !== undefined) { const bad = checkMetadata(i.metadata); if (bad) throw new Error(bad); }
  const k = normalizeOutboundKind(i.kind, i.needs_reply);
  const at = i.ts === undefined ? new Date() : new Date(i.ts);
  if (!Number.isFinite(at.getTime())) throw new Error("bad ts");
  const id = i.id ?? newEnvelopeId(at.getTime());
  const meta: Meta = { ...parseMeta(i.body, { project: i.project_key ?? i.project }), sender_verification: sv,
    ...(i.origin === "external" ? { origin: "external" as const, external_since: at.toISOString(), external_source: "declared" as const } : {}),
    ...(i.hop ? { hop: i.hop } : {}), ...(i.project ? { project: i.project.slice(0, 300) } : {}), ...(i.project_key ? { project_key: i.project_key.slice(0, 300) } : {}),
    ...(i.on_behalf_of ? { on_behalf_of: i.on_behalf_of.trim().toLowerCase() } : {}) };
  const e: Envelope = { v: 3, id, ts: at.toISOString(), from: i.from, to, thread: i.thread_id ?? id, reply_to: i.in_reply_to ?? null,
    kind: k.kind, subject: fitSubject(i.subject).subject, body: i.body, needs_reply: k.needs_reply, refs: i.refs ? [...i.refs] : [], meta,
    authority: null, enc: null, ...(i.metadata !== undefined ? { metadata: structuredClone(i.metadata) as EnvelopeMetadata } : {}) };
  const bad = checkShape(e);
  if (bad) throw new Error("envelope refused: " + bad);
  return e;
}

/** Host-sign an envelope (plaintext or sealed) with any HostKey. */
export async function signStatelessEnvelope(e: Envelope, host: string, hostKey: HostKey): Promise<Envelope> {
  const s = hostSigner(hostKey);
  return withHostSig(e, host, s.publicKey, await s.sign(envelopeSigningPayload({ ...e, sig: undefined })));
}
/** Seal the body for one recipient X25519 key and re-sign the wire form (the signature commits to the ciphertext). */
export async function sealStatelessEnvelope(e: Envelope, targetEncPub: string, host: string, hostKey: HostKey): Promise<Envelope> {
  if (e.enc) throw new Error("envelope is already sealed");
  if (Buffer.from(targetEncPub, "base64").length !== 32) throw new Error("target enc key must be base64 of a raw 32-byte X25519 key");
  const sealed = sealBody(e.body, targetEncPub, e.id);
  const { sig: _s, ...rest } = e;
  return signStatelessEnvelope({ ...rest, enc: sealed, body: sealed.body }, host, hostKey);
}

export type OpenedItem =
  | { ok: true; seq: number; item_id: string; kind: "envelope"; sender_pubkey: string; sender_fp: string; sender_host: string; sender_agent: string;
      /** True only when senderKeys was supplied and sender_pubkey is pinned for sender_host; otherwise sender_host and sender_agent are self-asserted. */ host_pinned: boolean;
      /** Opened: plaintext body, enc kept, host signature still verifies. */ envelope: Envelope; /** The exact signed wire form. */ sealed: Envelope }
  | { ok: false; seq: number; item_id: string; kind: string; reason: string };

/** Decode, verify and open one pulled item. Never throws: a bad item answers ok:false with the reason (quarantine it, then ack past it).
 *  sender_pubkey is the key the RELAY authenticated; pass senderKeys to require a key you pinned (directory/pairing) for the sending host.
 *  sender_host and sender_agent are self-asserted (read from the envelope's from, which any relay-authenticated key may sign) unless
 *  host_pinned is true: never record or attribute them as a verified sender address when host_pinned is false. */
export async function openPulledItem(item: PulledItem, encKey: EncKey, o: { senderKeys?: (host: string) => readonly string[] | undefined } = {}): Promise<OpenedItem> {
  const seq = Number(item?.seq), item_id = String(item?.item_id ?? ""), kind = String(item?.kind ?? "");
  const no = (reason: string): OpenedItem => ({ ok: false, seq, item_id, kind, reason });
  try {
    if (kind !== "envelope") return no("not an envelope item (" + kind.slice(0, 20) + ")");
    if (typeof item.wire_b64 !== "string" || !B64_RE.test(item.wire_b64) || typeof item.sender_pubkey !== "string") return no("bad item");
    let e: Envelope;
    try { e = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(item.wire_b64, "base64"))) as Envelope; } catch { return no("unreadable wire"); }
    const bad = checkShape(e);
    if (bad) return no("bad envelope: " + bad);
    if (e.id !== item_id) return no("item id is not the envelope id");
    if (!e.enc) return no("envelope body is not sealed");
    const at = e.from.lastIndexOf("@"), senderHost = e.from.slice(at + 1), senderAgent = e.from.slice(0, at);
    if (!e.sig || e.sig.host !== senderHost || !HOST_RE.test(senderHost) || !NAME_RE.test(senderAgent)) return no("sender host mismatch");
    if (o.senderKeys) { const pins = o.senderKeys(senderHost); if (!pins || !pins.includes(item.sender_pubkey)) return no("sender key is not pinned for " + senderHost); }
    if (!verifyEnvelope(e, item.sender_pubkey)) return no("bad signature");
    let plain: string;
    try { plain = await encOpener(encKey).open(e.enc, e.id); } catch { return no("undecryptable body"); }
    if (Buffer.byteLength(plain) > MAX_BODY) return no("body over " + MAX_BODY + " bytes");
    const opened: Envelope = { ...e, body: plain };
    if (!verifyEnvelope(opened, item.sender_pubkey)) return no("bad signature");
    return { ok: true, seq, item_id, kind: "envelope", sender_pubkey: item.sender_pubkey, sender_fp: fingerprint(item.sender_pubkey), sender_host: senderHost, sender_agent: senderAgent, host_pinned: !!o.senderKeys, envelope: opened, sealed: e };
  } catch { return no("unreadable item"); }
}

export const wireHash = (wire: Uint8Array) => createHash("sha256").update(wire).digest("hex");

// ---- the client -------------------------------------------------------------------------------------------------------------
export interface StatelessRelayClientOptions extends RelayContext {
  encKey: EncKey;
  /** The relay key you pinned (relay set --key / Nexus config); when set, every push accept is verified against it. */
  relayPubkey?: string;
}
/** A recipient host for one envelope: its pinned host key, and its X25519 key (else fetched and verified via getEncKey). */
export interface SendTarget { host_pubkey: string; enc_pub?: string; host?: string }
export interface SendTargetResult { host_pubkey: string; status: string; seq: number | null; wire_hash: string; accept_verified: boolean }
/** items: the exact batch pushed. Sealing is randomized, so a retry MUST re-push these same bytes (repush): a fresh seal of the
 *  same envelope id is refused by relay-cf as rejected:conflict for any target that already holds it. */
export interface SendResult { envelope: Envelope; item_id: string; targets: SendTargetResult[]; results: PushResult[]; items: PushItem[] }

export function createStatelessRelayClient(opts: StatelessRelayClientOptions) {
  const signer = hostSigner(opts.hostKey), opener = encOpener(opts.encKey);
  const ctx: RelayContext = { relayUrl: opts.relayUrl, project: opts.project, host: opts.host, hostKey: signer, grant: opts.grant, fetch: opts.fetch, timeoutMs: opts.timeoutMs };
  relayBase(ctx.relayUrl, ctx.project);
  if (!HOST_RE.test(ctx.host)) throw new Error("bad host name for the relay (HOST_RE)");
  const relayPubkey = opts.relayPubkey;

  async function buildAndSignEnvelope(input: BuildEnvelopeInput): Promise<Envelope> {
    return signStatelessEnvelope(buildStatelessEnvelope(ctx.host, input), ctx.host, signer);
  }
  async function sealForTarget(envelope: Envelope, targetEncPub: string): Promise<Envelope> {
    return sealStatelessEnvelope(envelope, targetEncPub, ctx.host, signer);
  }
  async function resolveEnc(t: SendTarget): Promise<string> {
    if (t.enc_pub) return t.enc_pub;
    const v = verifyEncKeyAnswer(await getEncKey(ctx, { pubkey: t.host_pubkey }), { pubkey: t.host_pubkey, ...(t.host ? { host: t.host } : {}) });
    if ("reason" in v) throw new Error("no usable enc key for target " + fingerprint(t.host_pubkey) + ": " + v.reason);
    return v.enc_pub;
  }
  /** Build (or take a signed envelope), seal per target and push in one batch (<= 16 targets per item, <= 20 items). Bodies are never pushed in plaintext. */
  async function sendEnvelope(input: BuildEnvelopeInput | Envelope, targets: SendTarget[]): Promise<SendResult> {
    const envelope = "v" in input && input.v === 3 ? input as Envelope : await buildAndSignEnvelope(input as BuildEnvelopeInput);
    if (envelope.enc) throw new Error("pass the plaintext envelope; it is sealed per target here");
    if (checkShape(envelope) || !verifyEnvelope(envelope, signer.publicKey) || envelope.sig?.host !== ctx.host) throw new Error("envelope is not validly signed by this host");
    const uniq = [...new Map(targets.map((t) => [t.host_pubkey, t])).values()];
    if (!uniq.length) throw new Error("at least one target host is required");
    if (uniq.length > RELAY_LIMITS.maxTargets * RELAY_LIMITS.maxBatch) throw new Error("at most " + RELAY_LIMITS.maxTargets * RELAY_LIMITS.maxBatch + " target hosts per send");
    const wires: { target: string; wire_b64: string; hash: string }[] = [];
    for (const t of uniq) {
      if (Buffer.from(t.host_pubkey, "base64").length !== 32) throw new Error("target host_pubkey must be base64 of a raw 32-byte key");
      const wire = Buffer.from(JSON.stringify(await sealForTarget(envelope, await resolveEnc(t))));
      wires.push({ target: t.host_pubkey, wire_b64: wire.toString("base64"), hash: wireHash(wire) });
    }
    const items: PushItem[] = [];
    for (let i = 0; i < wires.length; i += RELAY_LIMITS.maxTargets)
      items.push({ kind: "envelope", item_id: envelope.id, targets: wires.slice(i, i + RELAY_LIMITS.maxTargets).map((w) => ({ host_pubkey: w.target, wire_b64: w.wire_b64 })) });
    return { envelope, ...(await repush(items)) };
  }
  /** Push previously built items again, byte for byte (retries after a timeout or a 5xx). Accepts are verified per target. */
  async function repush(items: PushItem[]): Promise<Omit<SendResult, "envelope">> {
    const { results } = await pushItems(ctx, items);
    const out: SendTargetResult[] = [];
    items.forEach((it, i) => {
      const r = results[i]?.item_id === it.item_id ? results[i] : undefined; // relay-cf answers in batch order
      for (const t of it.targets) {
        const hash = wireHash(Buffer.from(t.wire_b64, "base64"));
        const seq = r?.targets?.find((x) => x.host_pubkey === t.host_pubkey)?.seq ?? null;
        const verified = relayPubkey ? !!verifyRelayAccept(r, { relayPubkey, senderPubkey: signer.publicKey, itemId: it.item_id, target: t.host_pubkey, wireHash: hash }) : false;
        out.push({ host_pubkey: t.host_pubkey, status: r?.status ?? "missing", seq, wire_hash: hash, accept_verified: verified });
      }
    });
    return { item_id: items[0]?.item_id ?? "", targets: out, results, items };
  }

  return {
    host: ctx.host, project: ctx.project, publicKey: signer.publicKey, encPublicKey: opener.publicKey,
    signRequest: (method: "GET" | "POST", pathAndQuery: string, body = "") => signRelayRequest({ method, pathAndQuery, body, host: ctx.host, hostKey: signer, grant: ctx.grant }),
    buildAndSignEnvelope, sealForTarget, sendEnvelope, repush,
    pull: (o: { after?: number; limit?: number; epoch?: string } = {}) => pullItems(ctx, o),
    openItem: (item: PulledItem, o: { senderKeys?: (host: string) => readonly string[] | undefined } = {}) => openPulledItem(item, opener, o),
    ackThrough: (o: { epoch: string; through: number }) => ackThrough(ctx, o),
    getEncKey: (q: { pubkey: string } | { host: string }) => getEncKey(ctx, q),
    publishEncKey: (o: { now?: number; ttlMs?: number } = {}) => publishEncKey(ctx, opener.publicKey, o),
    getDirectory: (q: { owner_fp?: string; since_gen?: number } = {}) => getDirectory(ctx, q),
    getOwnerDirectory: (q: { owner_fp?: string; since_gen?: number } = {}) => getOwnerDirectory(ctx, q),
    relayInfo: (o: { signed?: boolean } = {}) => relayInfo(ctx, o),
  };
}
export type StatelessRelayClient = ReturnType<typeof createStatelessRelayClient>;
