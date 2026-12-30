// Durable relay client (T166, docs/spec/relay-durability.md §3, §4, §5, §9, §10). A row goes to the relay only after it
// failed twice on the LAN and its backoff is due; its sealed bytes are persisted before the first push and reused on
// every retry; it leaves the outbox only on a valid accept signed by the pinned relay key, then waits in relay_sent for
// the target's delivery receipt or the sender-side deadline. The receiving side processes items in seq order, keeps
// what it cannot accept in quarantine, checkpoints, and only then acks. An epoch change (a restore) or a queue head
// below the checkpoint makes senders re-push and receivers re-pull; dedup on both ends makes that safe. A row the relay
// accepted keeps its relay deadline through a re-push (state `repush`), and a relay expiry notice ends it with an alert
// (T167): accepted mail never leaves this host's books without the sender being told.
// T168 (spec §1, §8): the relay key is pinned by the owner (`relay set --key`) or on first use, and a changed key stops
// relay use; enrolment and this host's enc-key ad are reconciled against the relay's own store on every session (a
// local flag is only a cache), so a reset, restore, lost row or rotation re-enrols with a signed challenge; a peer's
// enc key comes only from a signed, current advertisement naming that peer's pinned key; every failure leaves mail
// queued and records what happened for doctor.
import { canonical, fingerprint, signData, verifyData } from "./crypto.ts";
import { encFromRelayAnswer, ENC_AD_REFRESH_MS, signEncAd } from "./enc-ad.ts";
import { sealEnvelope, type Envelope } from "./envelope.ts";
import { rotationLog } from "./key-rotation.ts";
import type { MbxNode } from "./node.ts";
import { admittedNexusSender, addressesForNexus, nexusHostName, nexusSenderAdmitted } from "./nexus-sender.ts";
import type { NexusSender } from "./nexus-types.ts";
import { acceptReceipt, receiptsSent, signReceipt } from "./remote-receipts.ts";
import { createHash } from "node:crypto";
import { rememberMinPoll } from "./relay-pace.ts";
import { dropGrantCache, GRANT_RELAY_CODES, resolveRelayGrant, type GrantProblem } from "./relay-grant.ts";

export interface RelayInfo {
  v: number; relay_pubkey: string; epoch: string;
  limits: { max_batch: number; max_pull: number; retention_days: number; max_item_bytes: number; /** H1: the relay's poll floor, when advertised. */ min_poll_ms?: number };
  /** Present only for a signed request from a host the relay's store has enrolled: what that store holds for it. A relay
   *  older than T168 omits `enc_ad`. */
  you?: { host: string; pubkey: string; enc_ad?: { enc_pub: string | null; exp: string | null; v1: string | null } | null };
}
interface AcceptStatement { v: 1; type: "relay-accept"; relay_pubkey: string; epoch: string; sender_pubkey: string; item_id: string; targets: { host_pubkey: string; seq: number; wire_hash: string }[]; at: string }
interface PushResult { item_id: string; status: string; accept?: AcceptStatement; sig?: string }
/** grant: the Nexus grant_v1 every hop of this session carries as x-mbx-grant (relay-grant.ts), when one is configured for this relay. */
export interface RelaySession { relay: string; info: RelayInfo; f: typeof fetch; grant?: string; /** the status of the answer grantAnswer recorded as grant-refused this session, so a later check does not overwrite it */ grantNote?: number;
  /** False when the changed sender list still needs a retry. */
  sendersPublished?: boolean;
  /** Only this sender may exchange mail over the organization route. */
  nexus?: NexusSender;
}

/** A LAN row moves to the relay after this many failed LAN attempts (spec §10). */
export const RELAY_AFTER_ATTEMPTS = 2;
/** Sender-side grace after the relay's retention before an unconfirmed relay delivery is reported (spec §3). */
export const RELAY_DEADLINE_GRACE_MS = 24 * 3_600_000;
const PAGES_PER_TICK = 20;

/** What the last relay pass found, for doctor (T168): the truth about why relay mail moves or waits. */
export interface RelayState {
  /** `at`: since when (the first pass that found this state). */
  state: "ok" | "unreachable" | "key-mismatch" | "enrol-failed" | "enc-ad-failed" | "clock-skew" | "refused-after-enrol" | "grant-invalid" | "grant-refused"; at: string;
  detail?: string;
  /** grant-invalid, grant-refused: what to do about it (never carries the grant). */
  fix?: string; status?: number; relay_fp?: string; epoch?: string;
  /** clock-skew, refused-after-enrol: when the daemon tries to enrol again (exponential backoff). */
  next_at?: string;
  /** ok: the relay still serves a v1 pair for another enc key of this host and does not take v1 updates (its fingerprint). */
  v1_stale?: string | null;
  /** ok: the relay's /v1 enc-key publish answers this status (retired or failing); v1 is retried at the daily refresh. */
  v1_down?: number | null;
  /** Expiry of this host's v2 enc-key ad at the relay; null when the relay is too old to store one. */
  enc_ad_exp?: string | null;
}
/** T788: kv key holding when this host last completed a relay pull (ISO), reported to the cloud as relay.last_pull_at. */
export const RELAY_LAST_PULL_KEY = "relay.last_pull_at";

export function relayState(node: MbxNode, relay: string): RelayState | null {
  try { return JSON.parse(node.store.get(`relay-state:${relay}`) ?? "null") as RelayState | null; } catch { return null; }
}
/** `at` is when this state began: it is kept while the state stays the same (a retry with a new detail or next_at
 *  included), and an unchanged record is not rewritten every tick. */
function setState(node: MbxNode, relay: string, st: Omit<RelayState, "at">) {
  const prev = relayState(node, relay);
  const next = JSON.stringify({ ...st, at: prev?.state === st.state && prev.at ? prev.at : new Date().toISOString() });
  if (kv(node, `relay-state:${relay}`) !== next) node.store.set(`relay-state:${relay}`, next);
}
const delKv = (node: MbxNode, k: string) => node.store.db.prepare("DELETE FROM kv WHERE k=?").run(k);

const base = (relay: string) => relay.replace(/\/$/, "");
const sha256hex = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const kv = (node: MbxNode, k: string) => node.store.get(k);
const iso = (ms: number) => new Date(ms).toISOString();

/** A signed v2 hop: method, path with its query, timestamp and body; the host key header lets the relay find us by key. */
function hop(node: MbxNode, host: string, method: string, pathAndQuery: string, body: string, grant?: string) {
  const ts = String(Date.now());
  return { "content-type": "application/json", "x-mbx-host": host, "x-mbx-key": node.key.publicKey, "x-mbx-ts": ts, ...(grant ? { "x-mbx-grant": grant } : {}),
    "x-mbx-sig": signData(node.key.privateKey, canonical({ method, path: pathAndQuery, ts, body: `${method}:${pathAndQuery}:${ts}:${body}` })) };
}
/** T1178: this computer's name on a relay: the one Nexus gave it on the organization's mail route, its own everywhere else. */
const nameAt = (node: MbxNode, nexus?: NexusSender) => nexus ? nexusHostName(node) : node.host;
async function call(s: RelaySession, node: MbxNode, method: string, pathAndQuery: string, obj?: unknown): Promise<{ status: number; json: Record<string, unknown>; date?: string | null }> {
  const body = obj === undefined ? "" : JSON.stringify(obj);
  const res = await s.f(base(s.relay) + pathAndQuery, { method, headers: hop(node, nameAt(node, s.nexus), method, pathAndQuery, body, s.grant), body: body || undefined, ...(s.grant ? { redirect: "error" as const } : {}), signal: AbortSignal.timeout(15_000) }).catch(() => null);
  if (!res) return { status: 0, json: { error: "relay unreachable" } };
  if (res.status === 401) node.store.db.prepare("DELETE FROM kv WHERE k LIKE ?").run(`relay-enrolled-v2:${s.relay}:%`); // re-enrol next pass (G6)
  const json = await res.json().catch(() => ({})) as Record<string, unknown>;
  if (s.nexus && res.status !== 200) return { status: res.status, json: {} }; // never persist a reflected grant in a relay error
  if (s.grant) grantAnswer(node, s, res.status, json);
  return { status: res.status, json, date: res.headers.get("date") };
}

// ---- Nexus grant on relay hops (T796, relay-grant.ts) ---------------------------------------------------------------
/** The relay answers every refused grant with a plain 401 ("bad relay hop"; the reason stays in its own log), so a 401 that carried a grant is
 *  reported as such: the daemon re-reads the grant source on the next pass (dropGrantCache) and says what to check. The grant is never in the text. */
function grantRefusedText(node: MbxNode, relay: string): { detail: string; fix: string } {
  const g = resolveRelayGrant(node, relay);
  const refresh = g.kind === "ok" && g.refreshable;
  return { detail: "the relay did not admit this host with the grant it was shown, although the grant looks valid here (in date, this project, this host key). Nexus may have revoked it, or the relay does not accept Nexus grants for this project",
    fix: (refresh ? "the daemon re-reads the grant file every pass: write a freshly issued grant there. " : "") + "If it was just issued, wait one pass; otherwise ask the relay operator whether project " + (relay.split("/p/")[1] ?? "?").split("/")[0] + " accepts Nexus grants (NEXUS_PROJECTS) and whether this host's enrolment is revoked in Nexus" };
}
function grantAnswer(node: MbxNode, s: RelaySession, status: number, json: Record<string, unknown>) {
  const relay = s.relay, code = typeof json.code === "string" ? json.code : "";
  if (status === 401) { dropGrantCache(); const t = grantRefusedText(node, relay); setState(node, relay, { state: "grant-refused", status, detail: "401: " + t.detail, fix: t.fix }); s.grantNote = status; }
  else if ((status === 403 || status === 503) && GRANT_RELAY_CODES[code]) { setState(node, relay, { state: "grant-refused", status, detail: status + " " + code + ": " + GRANT_RELAY_CODES[code], fix: status === 503 ? "the daemon retries every pass" : "ask the owner of the Nexus org" }); s.grantNote = status; }
}
/** The grant to attach for this relay now, or the reason there must be none. A grant that would be refused is not sent: the state says why. */
function grantGate(node: MbxNode, relay: string, force = false): { ok: true; token?: string } | { ok: false; problem: GrantProblem } {
  const g = resolveRelayGrant(node, relay, { force });
  if (g.kind === "ok") return { ok: true, token: g.token };
  if (g.kind !== "bad") return { ok: true };
  const prev = relayState(node, relay);
  if (prev?.state !== "grant-invalid" || prev.detail !== g.problem.message) node.store.audit("relay.grant_invalid", { relay, code: g.problem.code });
  setState(node, relay, { state: "grant-invalid", detail: g.problem.message, fix: g.problem.fix });
  return { ok: false, problem: g.problem };
}

/** GET /v2/relay/info: the info, or the HTTP status that came instead (0 = unreachable). Signed when a node is given,
 *  so the answer says whether the relay's store knows this host (`you`). */
async function fetchInfo(relay: string, f: typeof fetch, node?: MbxNode, grant?: string, nexus?: NexusSender): Promise<{ info: RelayInfo | null; status: number }> {
  const path = "/v2/relay/info";
  const res = await f(`${base(relay)}${path}`, { ...(node ? { headers: hop(node, nameAt(node, nexus), "GET", path, "", grant) } : {}), ...(grant ? { redirect: "error" as const } : {}), signal: AbortSignal.timeout(10_000) }).catch(() => null);
  if (!res) return { info: null, status: 0 };
  if (res.status !== 200) return { info: null, status: res.status };
  const j = await res.json().catch(() => null) as RelayInfo | null;
  return { info: j && j.v === 2 && typeof j.relay_pubkey === "string" && typeof j.epoch === "string" && j.limits ? j : null, status: 200 };
}
export async function relayInfo(relay: string, f: typeof fetch = fetch): Promise<RelayInfo | null> { return (await fetchInfo(relay, f)).info; }

/**
 * How to use this relay this tick. v1 is allowed only for a relay that answers 404 to /v2/relay/info and never spoke v2
 * to us (no pinned key): v1 has no signed storage receipt, so falling back after a key change, an enrolment failure
 * or an error would lose mail silently. Anything else that is not a usable v2 session skips the relay for this tick.
 */
export async function relayRoute(node: MbxNode, relay: string, f: typeof fetch = fetch, mail?: { sender: NexusSender; token: string }): Promise<{ mode: "v2"; session: RelaySession } | { mode: "v1" } | { mode: "skip"; why: string }> {
  if (mail) {
    const session = await relayOpen(node, relay, f, undefined, mail.token, mail.sender);
    return session ? { mode: "v2", session } : { mode: "skip", why: "Nexus mail route unavailable" };
  }
  let gate = grantGate(node, relay);
  if (!gate.ok) return { mode: "skip", why: gate.problem.message }; // a grant that would be refused is not sent; the state says why
  let r = await fetchInfo(relay, f, node, gate.token);
  let refused = grantInfoRefused(gate.token, r);
  if (refused) {
    // The relay did not admit the grant (it answers info without "you", or 401): re-read the source, since a refreshed grant may be waiting
    // there, and try once more if the grant changed. Otherwise record grant-refused with the fix (review of #447: an info 401 read as unreachable).
    dropGrantCache();
    const again = grantGate(node, relay, true);
    if (!again.ok) return { mode: "skip", why: again.problem.message };
    if (again.token && again.token !== gate.token) { r = await fetchInfo(relay, f, node, again.token); refused = grantInfoRefused(again.token, r); }
    gate = again;
    if (refused && r.status === 401) { const t = grantRefusedText(node, relay); setState(node, relay, { state: "grant-refused", status: 401, detail: "401: " + t.detail, fix: t.fix }); return { mode: "skip", why: t.detail }; }
  }
  const { info, status } = r;
  if (!info) {
    if (status === 404 && !kv(node, `relay-key:${relay}`)) return { mode: "v1" };
    const why = status ? `relay info answered ${status}` : "relay unreachable";
    setState(node, relay, { state: "unreachable", detail: why, status });
    return { mode: "skip", why };
  }
  const session = await relayOpen(node, relay, f, info, gate.token).catch(() => null);
  return session ? { mode: "v2", session } : { mode: "skip", why: "relay session could not open (see doctor)" };
}
/** A signed info hop that carried a grant and came back 401, or 200 without "you" (relay-cf answers a refused grant that way, and so does a host
 *  that is simply not enrolled yet): worth re-reading the grant source once. Only a 401 stops the pass; a missing "you" goes on to enrolment. */
function grantInfoRefused(token: string | undefined, r: { info: RelayInfo | null; status: number }): boolean {
  return !!token && (r.status === 401 || (!!r.info && !r.info.you));
}

/** `relay set --key` accepts a fingerprint as `agentmbx relay serve` prints it (any case, with or without dashes) or the
 *  full base64 relay public key. Null when it is neither. */
export function parseRelayFingerprint(s: string): string | null {
  const t = s.trim();
  if (t.length === 44 && /^[A-Za-z0-9+/]{43}=$/.test(t) && Buffer.from(t, "base64").length === 32) return fingerprint(t);
  const hex = t.toLowerCase().replace(/[-:\s]/g, "");
  return /^[0-9a-f]{16}$/.test(hex) ? hex.match(/.{4}/g)!.join("-") : null;
}

/** The pinned relay key decides (spec §1): pinned → it must match; none pinned but `relay set --key` named one → pin
 *  only that; neither → pin on first use. A mismatch stops relay use until the owner confirms (relay set --key). */
function checkRelayKey(node: MbxNode, relay: string, served: string): boolean {
  const pinned = kv(node, `relay-key:${relay}`), expect = kv(node, `relay-key-expect:${relay}`), mk = `relay-key-mismatch:${relay}`;
  const want = pinned ? fingerprint(pinned) : expect;
  if (want && (pinned ? pinned !== served : expect !== fingerprint(served))) {
    const how = pinned ? "pinned" : "expected", got = fingerprint(served);
    const prev = kv(node, mk);
    if (!prev || (JSON.parse(prev) as { served?: string }).served !== got) node.store.audit("relay.key_changed", { relay, [how]: want, served: got });
    node.store.set(mk, JSON.stringify({ how, pinned: want, served: got, at: new Date().toISOString() }));
    setState(node, relay, { state: "key-mismatch", detail: `${how} ${want}, served ${got}`, relay_fp: got });
    return false; // never trust accepts from another key; the owner confirms the new key (agentmbx relay set --key)
  }
  if (!pinned) {
    node.store.set(`relay-key:${relay}`, served);
    node.store.set(`relay-key-src:${relay}`, expect ? "owner" : "first use");
    if (expect) delKv(node, `relay-key-expect:${relay}`);
  }
  if (kv(node, mk)) delKv(node, mk);
  return true;
}

/**
 * `agentmbx relay set <url> [--key <fingerprint>]` (spec §1). With --key, the relay must serve exactly that key or
 * nothing is pinned (fail closed); an unreachable relay records the expectation, and the daemon then pins only that key.
 * Without --key the served key is pinned now and shown, so the owner can compare it; a key that differs from the one
 * already pinned is refused until the owner confirms it with --key.
 */
export async function relayPin(node: MbxNode, relay: string, key?: string, f: typeof fetch = fetch): Promise<{ ok: boolean; message: string }> {
  const want = key === undefined ? null : parseRelayFingerprint(key);
  if (key !== undefined && !want) return { ok: false, message: `--key ${key}: not a relay key fingerprint (16 hex digits such as 1a2b-3c4d-5e6f-7a8b, as agentmbx relay serve and relay keygen print it)` };
  const pinned = kv(node, `relay-key:${relay}`);
  const { info, status } = await fetchInfo(relay, f);
  if (!info) {
    const why = status ? `answered ${status} to /v2/relay/info` : "is unreachable";
    if (!want) return { ok: true, message: `relay ${relay} ${why} right now: the daemon pins its key on first contact (trust on first use). To pin it without that: agentmbx relay set ${relay} --key <fingerprint>` };
    if (pinned && fingerprint(pinned) === want) return { ok: true, message: `relay ${relay} ${why} right now; its pinned key ${want} already matches --key` };
    if (pinned) { delKv(node, `relay-key:${relay}`); node.store.audit("relay.key_confirmed", { relay, from: fingerprint(pinned), to: want, pending: true }); }
    node.store.set(`relay-key-expect:${relay}`, want);
    delKv(node, `relay-key-mismatch:${relay}`);
    return { ok: true, message: `relay ${relay} ${why} right now: the daemon will use it only when it serves key ${want}` };
  }
  const served = fingerprint(info.relay_pubkey);
  if (want && want !== served) return { ok: false, message: `relay ${relay} serves key ${served}, not ${want}: nothing was pinned and the relay is not used. Compare the fingerprint with the one its operator published (agentmbx relay serve prints it)` };
  if (!want && pinned && pinned !== info.relay_pubkey) return { ok: false, message: `relay ${relay} now serves key ${served}, not the pinned ${fingerprint(pinned)}: relay use stays stopped. If its operator rotated the relay key, confirm it: agentmbx relay set ${relay} --key ${served}` };
  if (pinned && pinned !== info.relay_pubkey) node.store.audit("relay.key_confirmed", { relay, from: fingerprint(pinned), to: served });
  const already = pinned === info.relay_pubkey;
  node.store.set(`relay-key:${relay}`, info.relay_pubkey);
  if (want || !already) node.store.set(`relay-key-src:${relay}`, want ? "owner" : "relay set");
  delKv(node, `relay-key-expect:${relay}`); delKv(node, `relay-key-mismatch:${relay}`);
  return { ok: true, message: want ? `relay key ${served} pinned (confirmed with --key)` : already ? `relay key ${served} (already pinned)`
    : `relay key ${served} pinned: compare it with the fingerprint the relay operator published, or pin it explicitly with --key ${served}` };
}

/**
 * Open a v2 session for this tick: check the relay key against the pin (T168: `relay set --key`, else first use; a
 * changed key stops relay use), notice an epoch change, hand the relay any key rotation it has not seen, make sure the
 * relay's store has this host enrolled and its current enc-key ad, and publish the senders it accepts. Null: nothing
 * goes over the relay this tick, and relayState says why.
 */
/** checkedGrant: relayRoute already settled the grant (re-read and one retry done); a direct caller checks here. */
export async function relayOpen(node: MbxNode, relay: string, f: typeof fetch = fetch, given?: RelayInfo, checkedGrant?: string, nexus?: NexusSender): Promise<RelaySession | null> {
  let gate = checkedGrant ? { ok: true as const, token: checkedGrant } : grantGate(node, relay);
  if (!gate.ok) return null;
  let info = given;
  if (!info) {
    let r = await fetchInfo(relay, f, node, gate.token, nexus);
    if (!checkedGrant && grantInfoRefused(gate.token, r)) {
      dropGrantCache();
      const again = grantGate(node, relay, true);
      if (!again.ok) return null;
      if (again.token && again.token !== gate.token) r = await fetchInfo(relay, f, node, again.token);
      gate = again;
    }
    info = r.info ?? undefined;
  }
  if (!info) return null;
  // "you" missing is not a stop (review of #447): a valid grant admits the host on relay-cf's info hop, but a relay that ignores grants, or a host
  // whose store row is gone, enrols the ordinary way below. A grant the relay refuses then shows up as a refused enrolment or a 401 on a later hop,
  // and those record grant-refused.
  if (!checkRelayKey(node, relay, info.relay_pubkey)) return null;
  rememberMinPoll(node, relay, info.limits.min_poll_ms); // H1: the daemon paces its relay pass by this floor
  const s: RelaySession = { relay, info, f, nexus, ...(gate.token ? { grant: gate.token } : {}) };
  const known = kv(node, `relay-epoch:${relay}`);
  if (known !== info.epoch) {
    if (known) relayEpochChanged(node, relay, info.epoch, "epoch");
    else node.store.set(`relay-epoch:${relay}`, info.epoch);
  }
  if (!nexus) await announceRotationsToRelay(node, s);
  const enrolled = await ensureEnrolled(node, s);
  if (!enrolled) return null;
  const ad = await ensureEncAd(node, s);
  if (!ad.ok) {
    // enrolled a moment ago, then the first signed call is refused: the relay checks hop timestamps (±5 min), so this
    // host's clock is the likely cause (its Date header tells). Back off instead of re-enrolling every tick, and say so.
    if (s.grantNote !== undefined && s.grantNote === ad.status) { /* grantAnswer already recorded grant-refused */ }
    else if (enrolled === "enrolled" && ad.status === 401) refusedAfterEnrol(node, s, ad.date);
    else setState(node, relay, { state: "enc-ad-failed", status: ad.status, detail: ad.detail, relay_fp: fingerprint(info.relay_pubkey), epoch: info.epoch });
    return null;
  }
  delKv(node, `relay-enrol-backoff:${relay}`);
  s.sendersPublished = await publishSenders(node, s);
  setState(node, relay, { state: "ok", relay_fp: fingerprint(info.relay_pubkey), epoch: info.epoch, enc_ad_exp: ad.exp, v1_stale: ad.v1_stale, v1_down: ad.v1_down });
  return s;
}

/** The relay rejects a hop whose timestamp is more than 5 minutes from its clock. */
const HOP_WINDOW_MS = 300_000;
/** Enrolment retries after a likely clock skew: 1 min, doubling, at most 1 h. */
export const ENROL_BACKOFF_BASE_MS = 60_000, ENROL_BACKOFF_MAX_MS = 3_600_000;
/**
 * The first signed call after a fresh enrolment was refused (401). Back off either way. The relay's Date header says
 * whether this is clock skew: an offset over the hop window (or no usable Date) is reported as clock skew with the fix;
 * an offset inside it means the clocks agree, so the refusal has another cause and no clock advice is given.
 */
function refusedAfterEnrol(node: MbxNode, s: RelaySession, date: string | null | undefined) {
  const k = `relay-enrol-backoff:${s.relay}`, now = Date.now();
  let prev: { n?: number } | null = null;
  try { prev = JSON.parse(kv(node, k) ?? "null"); } catch { /* start over */ }
  const n = (prev?.n ?? 0) + 1, next = new Date(now + Math.min(ENROL_BACKOFF_BASE_MS * 2 ** (n - 1), ENROL_BACKOFF_MAX_MS)).toISOString();
  node.store.set(k, JSON.stringify({ n, next_at: next }));
  const relayNow = date ? Date.parse(date) : NaN, off = Number.isFinite(relayNow) ? now - relayNow : NaN;
  const skew = !Number.isFinite(off) || Math.abs(off) > HOP_WINDOW_MS;
  const detail = !Number.isFinite(off) ? "this host's clock is likely more than 5 min off the relay's"
    : skew ? `this host's clock is about ${Math.round(Math.abs(off) / 60_000)} min ${off > 0 ? "ahead of" : "behind"} the relay's (the relay accepts 5)`
    : `refused right after enrolment; clocks agree (${Math.round(Math.abs(off) / 1000)} s apart), so the cause is not this host's clock`;
  if (n === 1) node.store.audit(skew ? "relay.clock_skew" : "relay.signed_refused", { relay: s.relay, off_ms: Number.isFinite(off) ? off : null });
  setState(node, s.relay, { state: skew ? "clock-skew" : "refused-after-enrol", status: 401, detail, next_at: next, relay_fp: fingerprint(s.info.relay_pubkey), epoch: s.info.epoch });
}

/**
 * Enrolment is what the relay's store says, not what a local flag remembers (spec §8, G6): the signed info answer carries
 * `you` only when the store has this key enrolled. Without it (a reset or restored store, a lost row, a rotation the relay
 * has not bound, a revocation) the host runs the signed challenge again; a refusal leaves every queued row where it is.
 * The kv flag, keyed by (relay, host key, relay key, epoch), only records the last confirmed enrolment.
 */
async function ensureEnrolled(node: MbxNode, s: RelaySession): Promise<"confirmed" | "enrolled" | false> {
  const flag = `relay-enrolled-v2:${s.relay}:${node.key.publicKey}:${s.info.relay_pubkey}:${s.info.epoch}`;
  if (s.info.you?.pubkey === node.key.publicKey && s.info.you.host === nameAt(node, s.nexus)) { // a renamed host re-enrols to carry its name
    if (!kv(node, flag)) node.store.set(flag, new Date().toISOString());
    delKv(node, `relay-enrol-backoff:${s.relay}`); // a signed answer confirming the enrolment ends any backoff episode
    return "confirmed";
  }
  if (s.nexus) return false; // A mail grant admits this computer on the info hop. Never try legacy enrolment.
  // a likely clock skew stopped the last attempt: wait out the backoff (a signed answer above ends it at once)
  try {
    const bo = JSON.parse(kv(node, `relay-enrol-backoff:${s.relay}`) ?? "null") as { next_at?: string } | null;
    if (bo?.next_at && Date.parse(bo.next_at) > Date.now()) return false;
  } catch { /* malformed: try now */ }
  if (kv(node, flag)) node.store.audit("relay.enrolment_lost", { relay: s.relay, epoch: s.info.epoch });
  node.store.db.prepare("DELETE FROM kv WHERE k LIKE ?").run(`relay-enrolled-v2:${s.relay}:%`);
  const failed = (status: number, error: unknown) => {
    const detail = `${status ? `${status}: ` : ""}${String(error ?? "") || (status ? "refused" : "relay unreachable")}`.slice(0, 300);
    node.store.audit("relay.enrol_failed", { relay: s.relay, status, error: String(error ?? "") });
    // A grant was sent and the relay still would not enrol this host (a grant-only project refuses the legacy enrolment, 403): the grant was not
    // admitted, so say that, with the fix, instead of a plain enrolment failure.
    if (s.grant && (status === 401 || status === 403)) {
      const t = grantRefusedText(node, s.relay);
      setState(node, s.relay, { state: "grant-refused", status, detail: "enrolment refused, " + detail + ". " + t.detail, fix: t.fix, relay_fp: fingerprint(s.info.relay_pubkey), epoch: s.info.epoch });
      return false;
    }
    setState(node, s.relay, { state: "enrol-failed", status, detail, relay_fp: fingerprint(s.info.relay_pubkey), epoch: s.info.epoch });
    return false;
  };
  const ownerFp = (node.store.db.prepare("SELECT fp FROM principals WHERE role='owner' AND via='local' LIMIT 1").get() as { fp?: string } | undefined)?.fp ?? "";
  const chal = await call(s, node, "POST", "/v1/relay/challenge", { host: node.host, pubkey: node.key.publicKey });
  const challenge = chal.json.challenge;
  if (typeof challenge !== "string") return failed(chal.status, chal.json.error) as false;
  const sig = signData(node.key.privateKey, canonical({ v: 1, challenge, host: node.host, pubkey: node.key.publicKey, owner_fp: ownerFp }));
  const r = await call(s, node, "POST", "/v1/relay/enrol", { host: node.host, pubkey: node.key.publicKey, owner_fp: ownerFp, sig });
  if (r.status !== 200) return failed(r.status, r.json.error) as false;
  node.store.set(flag, new Date().toISOString());
  // a store that just (re-)enrolled us holds nothing else of ours: republish the enc-key ad and the sender list to it
  delKv(node, `relay-enc-ad:${s.relay}`); delKv(node, `relay-senders:${s.relay}`);
  node.store.audit("relay.enrolled", { relay: s.relay, epoch: s.info.epoch, relay_key: fingerprint(s.info.relay_pubkey) });
  return "enrolled";
}

/**
 * This host's enc-key ad at the relay (spec §8): a signed, expiring v2 record, plus the v1 pair older senders verify.
 * Republished when the relay's store lacks it or holds another key (a reset, a lost row, a rotation), when this host's
 * keys or the relay epoch change, and once a day. Every result is checked. Once the v2 record is stored the v1 pair is
 * best effort: a v1 publish the relay refuses (404/410 retired, or any other status) is remembered, audited only when
 * its status changes, no longer counts as drift, and is retried at the daily refresh. A v1 pair the relay still serves
 * for another key is reported (`v1_stale`): upgraded senders ignore it, older ones would seal for it. On a relay too old
 * for v2 records (404) the v1 pair is all it carries and must succeed. `exp` null: no v2 record.
 */
async function ensureEncAd(node: MbxNode, s: RelaySession): Promise<{ ok: true; exp: string | null; v1_stale: string | null; v1_down: number | null } | { ok: false; status: number; detail: string; date?: string | null }> {
  const k = `relay-enc-ad:${s.relay}`, downK = `relay-enc-v1-down:${s.relay}`, now = Date.now(), mine = node.encKey.publicKey, host = nameAt(node, s.nexus);
  let cur: { host?: string; host_pubkey: string; enc_pub: string; iat: string; exp: string | null; epoch: string } | null = null;
  try { cur = JSON.parse(kv(node, k) ?? "null"); } catch { /* republish */ }
  let down: { status: number; at: string } | null = null;
  try { down = JSON.parse(kv(node, downK) ?? "null"); } catch { /* retry v1 */ }
  const served = s.info.you?.enc_ad; // undefined: a relay older than T168 does not say
  // the v2 record (enc_pub, exp) and, unless the relay's /v1 is down, the v1 pair must name this host's current key
  const drift = served === null || (served !== undefined && (served.enc_pub !== mine || (!s.nexus && !down && served.v1 !== mine) || !served.exp || Date.parse(served.exp) <= now));
  const stale = (v1Published: boolean) => !v1Published && served?.v1 && served.v1 !== mine ? fingerprint(served.v1) : null;
  if (cur && !drift && (cur.host ?? node.host) === host && cur.host_pubkey === node.key.publicKey && cur.enc_pub === mine && cur.epoch === s.info.epoch && now - Date.parse(cur.iat) < ENC_AD_REFRESH_MS)
    return { ok: true, exp: cur.exp, v1_stale: stale(false), v1_down: down?.status ?? null };
  if (cur && drift) node.store.audit("relay.enc_ad_missing", { relay: s.relay, v2: served?.enc_pub ? fingerprint(served.enc_pub) : null, v1: served?.v1 ? fingerprint(served.v1) : null });
  const { ad, sig } = signEncAd(host, node.key, mine, now);
  const v2 = await call(s, node, "POST", "/v2/relay/enc-key", { ad, sig });
  const refused = (r: typeof v2, shape: string) => {
    node.store.audit("relay.enc_publish_failed", { relay: s.relay, shape, status: r.status, error: String(r.json.error ?? "") });
    return { ok: false as const, status: r.status, detail: `${r.status}: ${String(r.json.error ?? "refused")}`.slice(0, 300), date: r.date };
  };
  if (s.nexus && v2.status !== 200) return refused(v2, "v2");
  if (v2.status !== 200 && v2.status !== 404) return refused(v2, "v2"); // 404: a relay older than T168
  const v1 = s.nexus ? v2 : await call(s, node, "POST", "/v1/relay/enc-key", { enc_pub: mine, sig: signData(node.key.privateKey, canonical({ v: 1, host: node.host, enc_pub: mine })) });
  if (v1.status === 200) { if (down) delKv(node, downK); down = null; }
  else if (v2.status !== 200) return refused(v1, "v1"); // an old relay carries only v1
  else if (v1.status !== 0) { // 0: unreachable for a moment; the next pass retries
    if (down?.status !== v1.status) {
      if (v1.status === 404 || v1.status === 410) node.store.audit("relay.enc_v1_retired", { relay: s.relay, status: v1.status });
      else node.store.audit("relay.enc_publish_failed", { relay: s.relay, shape: "v1", status: v1.status, error: String(v1.json.error ?? ""), fatal: false });
    }
    down = { status: v1.status, at: down?.status === v1.status ? down.at : new Date(now).toISOString() };
    node.store.set(downK, JSON.stringify(down));
  }
  const exp = v2.status === 200 ? ad.exp : null;
  node.store.set(k, JSON.stringify({ host, host_pubkey: node.key.publicKey, enc_pub: mine, iat: ad.iat, exp, epoch: s.info.epoch }));
  return { ok: true, exp, v1_stale: stale(v1.status === 200), v1_down: down?.status ?? null };
}

/** T030 rotations the relay has not seen: the relay moves our name and queue to the new key (spec §2). */
async function announceRotationsToRelay(node: MbxNode, s: RelaySession) {
  const log = rotationLog(node.home), k = `relay-rotations:${s.relay}`, done = Number(kv(node, k) ?? 0);
  for (let i = done; i < log.records.length; i++) {
    const res = await s.f(`${base(s.relay)}/v2/relay/rotate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ rotation: log.records[i] }), signal: AbortSignal.timeout(10_000) }).catch(() => null);
    if (!res) return;
    if (res.status !== 200 && res.status !== 404) { node.store.audit("relay.rotate_failed", { relay: s.relay, status: res.status }); return; }
    node.store.set(k, String(i + 1)); // 404: the old key was never enrolled there; the new key enrols normally
    if (res.status === 200) { // our queue was re-sequenced under the new key: read it again from the start
      node.store.db.prepare("UPDATE relay_position SET received_through=0, updated_at=? WHERE relay=?").run(new Date().toISOString(), s.relay);
      node.store.db.prepare("DELETE FROM kv WHERE k LIKE ?").run(`relay-acked:${s.relay}:%`);
    }
  }
}

/** Tell the relay which sender keys we accept: our approved peers (spec §2) and the Cleo Nexus sender the owner admitted
 *  (T1141). Only fake keys are kept out; republished whenever that set changes. */
async function publishSenders(node: MbxNode, s: RelaySession) {
  const nexus = admittedNexusSender(node);
  const all = s.nexus ? [s.nexus.pubkey] : [...new Set([...node.peers().filter((p) => p.state === "approved").map((p) => p.pubkey), ...(nexus ? [nexus.pubkey] : [])])].sort();
  if (all.length > 1024) node.store.audit("relay.senders_truncated", { relay: s.relay, peers: all.length, kept: 1024 });
  const senders = all.slice(0, 1024);
  const digest = createHash("sha256").update(`${node.key.publicKey}:${senders.join(",")}`).digest("hex"), k = `relay-senders:${s.relay}`;
  if (kv(node, k) === digest) return true;
  const list = { v: 1, type: "relay-senders", host_pubkey: node.key.publicKey, senders, iat: new Date().toISOString() };
  const r = await call(s, node, "POST", "/v2/relay/senders", { list, sig: signData(node.key.privateKey, canonical(list)) });
  if (r.status === 200) node.store.set(k, digest);
  else node.store.audit("relay.senders_failed", { relay: s.relay, status: r.status, error: String(r.json.error ?? "") });
  return r.status === 200;
}

/** The reason prefix doctor reports as a replayed (rolled-back) enc-key ad. */
export const ROLLBACK_REASON = "rolled back";

/**
 * The verdict on a relay's enc-key answer for a peer: its key, or null with the reason recorded for doctor
 * (`relay-enc-rejected:<host>`, cleared once a valid ad arrives or the key is pinned) and an audit when a served ad was
 * refused. Rollback guard: the newest accepted ad per peer host key is remembered (`relay-enc-newest:<host key>`), and an
 * ad that is not newer yet names another enc key is refused. The relay may replay any unexpired ad, so without this an
 * enc.key regenerated under the same host key could be rolled back to one nobody holds. An older ad naming the same
 * key changes nothing and is accepted (a publisher's clock may step back).
 */
export function relayEncVerdict(node: MbxNode, peer: { host: string; pubkey: string }, status: number, got: { enc_pub: string; iat?: string } | { reason: string }): string | null {
  const k = `relay-enc-rejected:${peer.host}`;
  if ("enc_pub" in got && got.iat) {
    const nk = `relay-enc-newest:${peer.pubkey}`;
    let newest: { iat: string; enc_pub: string } | null = null;
    try { newest = JSON.parse(kv(node, nk) ?? "null"); } catch { /* none */ }
    if (newest && got.enc_pub !== newest.enc_pub && Date.parse(got.iat) <= Date.parse(newest.iat))
      got = { reason: `${ROLLBACK_REASON}: the relay served an ad from ${got.iat} naming key ${fingerprint(got.enc_pub)}, not newer than the ad from ${newest.iat} naming ${fingerprint(newest.enc_pub)} already accepted` };
    else if (!newest || Date.parse(got.iat) > Date.parse(newest.iat)) node.store.set(nk, JSON.stringify({ iat: got.iat, enc_pub: got.enc_pub }));
  }
  if ("enc_pub" in got) { if (kv(node, k)) delKv(node, k); return got.enc_pub; }
  if (status === 0) return null; // unreachable: nothing was learned
  let prev: { reason?: string } | null = null;
  try { prev = JSON.parse(kv(node, k) ?? "null"); } catch { /* replaced below */ }
  if (status === 200 && prev?.reason !== got.reason) node.store.audit("enc_key.rejected", { host: peer.host, via: "relay", reason: got.reason });
  node.store.set(k, JSON.stringify({ reason: got.reason, at: new Date().toISOString() }));
  return null;
}

/** A peer's enc key: the pinned one, else the relay's copy only as a signed, current v2 ad by the peer's pinned host key
 *  naming that key and host (T032, T168). Tampered, expired, wrong-peer, unsigned and unexpiring v1 ads are refused. */
async function peerEnc(node: MbxNode, s: RelaySession, p: { host: string; pubkey: string; enc_pub?: string | null }): Promise<string | null> {
  const { host } = p;
  if (p.enc_pub) return relayEncVerdict(node, p, 200, { enc_pub: p.enc_pub }); // pinned (LAN or rotation): no relay ad needed
  const r = await call(s, node, "GET", `/v2/relay/enc-key?pubkey=${encodeURIComponent(p.pubkey)}`);
  const got = r.status === 200 ? encFromRelayAnswer(r.json, { host, pubkey: p.pubkey })
    : { reason: r.status === 404 ? "the relay holds no advertisement for this peer" : `the relay answered ${r.status}` };
  return relayEncVerdict(node, p, r.status, got);
}

/** An accept is ours only if the pinned relay key signed it, for this item, this target and exactly these bytes. */
function validAccept(s: RelaySession, node: MbxNode, r: PushResult | undefined, itemId: string, target: string, wireHash: string): AcceptStatement | null {
  if (!r || (r.status !== "accepted" && r.status !== "duplicate") || !r.accept || typeof r.sig !== "string") return null;
  const a = r.accept;
  if (a.type !== "relay-accept" || a.relay_pubkey !== s.info.relay_pubkey || a.sender_pubkey !== node.key.publicKey || a.item_id !== itemId) return null;
  const t = a.targets?.find((x) => x.host_pubkey === target);
  if (!t || t.wire_hash !== wireHash || !Number.isSafeInteger(t.seq)) return null;
  return verifyData(s.info.relay_pubkey, canonical(a), r.sig) ? a : null;
}

/**
 * Push outbox rows the LAN could not deliver (≥ RELAY_AFTER_ATTEMPTS failures, backoff due). Runs before the LAN pass,
 * so a due row tries the relay first and then the LAN, under one shared backoff.
 */
export async function relayPushOutbox(node: MbxNode, s: RelaySession, now = Date.now(), only?: string): Promise<{ accepted: number; rejected: number }> {
  // only: push just this message's rows (owner relay-move --via); the daemon passes none.
  const rows = node.store.db.prepare(`SELECT o.msg_id, o.host, o.created_at, m.envelope FROM outbox o JOIN messages m ON m.id=o.msg_id
    LEFT JOIN nexus_mail n ON n.msg_id=o.msg_id AND n.host=o.host
    WHERE ${s.nexus ? "n.relay=? AND n.pubkey=?" : "n.msg_id IS NULL AND o.attempts>=?"}
    AND o.next_at <= ? AND (? IS NULL OR o.msg_id = ?) ORDER BY o.created_at LIMIT ?`)
    .all(...(s.nexus ? [s.relay, s.nexus.pubkey] : [RELAY_AFTER_ATTEMPTS]), iso(now), only ?? null, only ?? null, s.info.limits.max_batch) as { msg_id: string; host: string; created_at: string; envelope: string }[];
  const batch: { row: typeof rows[number]; target: string; wire: Buffer; hash: string }[] = [];
  for (const row of rows) {
    const peer = s.nexus ?? node.approvedPeer(row.host);
    if (!peer || peer.host !== row.host) continue;
    if (s.nexus) node.store.db.prepare("UPDATE outbox SET attempts=attempts+1 WHERE msg_id=? AND host=?").run(row.msg_id, row.host);
    let w = node.store.db.prepare("SELECT target_pubkey, wire, wire_hash FROM relay_wire WHERE msg_id=? AND host=? AND relay=?").get(row.msg_id, row.host, s.relay) as { target_pubkey: string; wire: Uint8Array; wire_hash: string } | undefined;
    if (w && w.target_pubkey !== peer.pubkey) { // the peer rotated its key: seal again for the new key
      node.store.db.prepare("DELETE FROM relay_wire WHERE msg_id=? AND host=? AND relay=?").run(row.msg_id, row.host, s.relay); w = undefined;
    }
    if (!w) {
      const enc = await peerEnc(node, s, peer);
      if (!enc) continue; // never push a plaintext body (ADR-035)
      // One transaction, so that a new name from Nexus comes before this or finds the bytes and deletes them.
      w = node.store.tx(() => {
        let e = JSON.parse(row.envelope) as Envelope;
        const host = nameAt(node, s.nexus);
        // T1178: Nexus gets our addresses under the name it gave. An owner's signature covers the old ones and Nexus never counts it, so it stays here.
        // The same goes for a relay lease: its session signature covers the old addresses (T1181).
        if (host !== node.host) {
          const { relay_lease: _lease, ...meta } = e.meta as Envelope["meta"] & { relay_lease?: unknown };
          e = { ...e, from: addressesForNexus(node, [e.from])[0]!, to: addressesForNexus(node, e.to), meta: { ...meta, mentions: addressesForNexus(node, meta.mentions) }, authority: null };
        }
        const wire = Buffer.from(JSON.stringify(sealEnvelope(e, enc, host, node.key.publicKey, node.key.privateKey)));
        const sealed = { target_pubkey: peer.pubkey, wire, wire_hash: sha256hex(wire) };
        node.store.db.prepare("INSERT INTO relay_wire (msg_id,host,relay,target_pubkey,wire,wire_hash,created_at) VALUES (?,?,?,?,?,?,?)")
          .run(row.msg_id, row.host, s.relay, sealed.target_pubkey, sealed.wire, sealed.wire_hash, iso(now));
        return sealed;
      });
    }
    batch.push({ row, target: w.target_pubkey, wire: Buffer.from(w.wire), hash: w.wire_hash });
  }
  if (!batch.length) return { accepted: 0, rejected: 0 };
  const r = await call(s, node, "POST", "/v2/relay/items", { items: batch.map((b) => ({ kind: "envelope", item_id: b.row.msg_id, targets: [{ host_pubkey: b.target, wire_b64: b.wire.toString("base64") }] })) });
  const results = Array.isArray(r.json.results) ? r.json.results as PushResult[] : [];
  if (r.status === 200 && results.length && results[0]!.accept?.epoch && results[0]!.accept.epoch !== kv(node, `relay-epoch:${s.relay}`))
    relayEpochChanged(node, s.relay, results[0]!.accept.epoch, "epoch");
  let accepted = 0, rejected = 0;
  for (const b of batch) {
    const res = results.find((x) => x?.item_id === b.row.msg_id);
    const a = r.status === 200 ? validAccept(s, node, res, b.row.msg_id, b.target, b.hash) : null;
    if (!a) {
      if (res?.status?.startsWith("rejected")) { rejected++; node.store.audit("relay.push_rejected", { relay: s.relay, msg: b.row.msg_id, host: b.row.host, status: s.nexus ? "rejected" : res.status }); }
      if (s.nexus && r.status === 200 && res?.status === "rejected:conflict") alreadyAtNexus(node, s, b.row);
      continue; // the LAN pass applies the shared backoff; the row stays until a valid accept
    }
    const seq = a.targets.find((x) => x.host_pubkey === b.target)!.seq;
    const deadline = Date.parse(a.at) + s.info.limits.retention_days * 86_400_000 + RELAY_DEADLINE_GRACE_MS;
    node.store.tx(() => {
      node.store.db.prepare(`INSERT INTO relay_sent (msg_id,host,relay,target_pubkey,epoch,seq,accept,sig,queued_at,accepted_at,deadline_at,state)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,'relay-accepted') ON CONFLICT(msg_id,host) DO UPDATE SET relay=excluded.relay, target_pubkey=excluded.target_pubkey,
        epoch=excluded.epoch, seq=excluded.seq, accept=excluded.accept, sig=excluded.sig, accepted_at=excluded.accepted_at, deadline_at=excluded.deadline_at, state='relay-accepted', settled_at=NULL`)
        .run(b.row.msg_id, b.row.host, s.relay, b.target, a.epoch, seq, JSON.stringify(a), res!.sig!, b.row.created_at, a.at, iso(deadline));
      node.store.db.prepare("DELETE FROM outbox WHERE msg_id=? AND host=?").run(b.row.msg_id, b.row.host);
    });
    accepted++;
  }
  return { accepted, rejected };
}

/** T1181: the relay has this message in other bytes: it took them, its answer was lost, and a new name made us sign again. It
 *  will never take the new ones, so the row ends here and the sender hears which copy went out. */
function alreadyAtNexus(node: MbxNode, s: RelaySession, row: { msg_id: string; host: string; envelope: string }) {
  const e = JSON.parse(row.envelope) as Envelope;
  node.store.tx(() => {
    if (!node.store.db.prepare("DELETE FROM outbox WHERE msg_id=? AND host=?").run(row.msg_id, row.host).changes) return;
    node.store.db.prepare("DELETE FROM relay_wire WHERE msg_id=? AND host=? AND relay=?").run(row.msg_id, row.host, s.relay);
    node.send({ from: "mbx", to: [e.from.split("@")[0]!], kind: "alert", subject: `Unconfirmed to ${row.host}: ${e.subject}`,
      body: `Message ${e.id} went to ${row.host} once already, signed before Cleo Nexus changed the name of this computer, and the answer was lost. It is not sent again. An answer to the old name may not arrive here: write a new message if you need one.` });
  });
}

/** Delivery receipts owed to hosts the LAN could not reach go over the relay as `receipt` items (spec §9). */
export async function relayPushReceipts(node: MbxNode, s: RelaySession, now = Date.now()): Promise<number> {
  const sender = admittedNexusSender(node);
  const rows = node.store.db.prepare(`SELECT o.seq,o.msg_id,o.agent,o.host,o.state,o.note,o.at,n.pubkey FROM receipt_outbox o
    LEFT JOIN nexus_mail n USING(msg_id,host) WHERE o.next_at<=? AND
    ((n.relay=? AND n.pubkey=? AND n.host=?) OR (? AND n.msg_id IS NULL AND o.attempts>=?)) ORDER BY o.seq LIMIT ?`)
    .all(iso(now), s.relay, sender?.pubkey ?? null, sender?.host ?? null, Number(!s.nexus), RELAY_AFTER_ATTEMPTS, s.info.limits.max_batch) as { pubkey: string | null; seq: number; msg_id: string; agent: string; host: string; state: string; note: string | null; at: string }[];
  const items: { seq: number; id: string; target: string; wire: Buffer }[] = [];
  for (const row of rows) {
    const peer = row.pubkey ? sender : node.approvedPeer(row.host);
    if (!peer || peer.host !== row.host || (row.pubkey && row.pubkey !== peer.pubkey)) continue;
    if (row.pubkey) node.store.db.prepare("UPDATE receipt_outbox SET attempts=attempts+1 WHERE seq=?").run(row.seq);
    // signed once and kept: a re-signed receipt (e.g. a did recorded later) would be a conflict at the relay
    let w = node.store.db.prepare("SELECT item_id, wire FROM relay_receipt_wire WHERE seq=?").get(row.seq) as { item_id: string; wire: Uint8Array } | undefined;
    if (!w) {
      w = node.store.tx(() => {
        const signed = signReceipt(node, row, row.pubkey ? nexusHostName(node) : node.host);
        const made = { item_id: `receipt:${signed.rec.msg}:${signed.rec.recipient}:${signed.rec.seq}`, wire: Buffer.from(canonical(signed)) };
        node.store.db.prepare("INSERT INTO relay_receipt_wire (seq,item_id,wire,created_at) VALUES (?,?,?,?)").run(row.seq, made.item_id, made.wire, iso(now));
        return made;
      });
    }
    items.push({ seq: row.seq, id: w.item_id, target: peer.pubkey, wire: Buffer.from(w.wire) });
  }
  if (!items.length) return 0;
  const r = await call(s, node, "POST", "/v2/relay/items", { items: items.map((i) => ({ kind: "receipt", item_id: i.id, targets: [{ host_pubkey: i.target, wire_b64: i.wire.toString("base64") }] })) });
  const results = Array.isArray(r.json.results) ? r.json.results as PushResult[] : [];
  const sent = r.status === 200 ? items.filter((i) => validAccept(s, node, results.find((x) => x?.item_id === i.id), i.id, i.target, sha256hex(i.wire))) : [];
  if (sent.length) receiptsSent(node, sent.map((i) => i.seq)); // also drops their kept bytes
  return sent.length;
}

/**
 * The relay went back in time (a new epoch, a queue head below our checkpoint, or BAD_ACK): unsettled relay-accepted
 * rows go back to the outbox to be re-pushed (their persisted bytes make them duplicates if the relay still has them),
 * and our receive position restarts at 0 (receive() and acceptReceipt() dedup what we already have). Each row stays in
 * relay_sent as `repush` with its relay deadline (T167), so the LAN's 72 h give-up never drops mail the relay accepted
 * (the target may need days to come back and re-enrol); the deadline, a delivery receipt or an expiry notice ends it.
 */
export function relayEpochChanged(node: MbxNode, relay: string, epoch: string, why: "epoch" | "rewind") {
  const now = new Date().toISOString();
  node.store.tx(() => {
    const rows = node.store.db.prepare("SELECT msg_id, host, queued_at FROM relay_sent WHERE relay=? AND state IN ('relay-accepted','repush')").all(relay) as { msg_id: string; host: string; queued_at: string }[];
    for (const r of rows) node.store.db.prepare(`INSERT INTO outbox (msg_id,host,attempts,next_at,last_error,created_at) VALUES (?,?,?,?,?,?)
      ON CONFLICT(msg_id,host) DO NOTHING`).run(r.msg_id, r.host, RELAY_AFTER_ATTEMPTS, now, `relay ${why}: re-push`, r.queued_at);
    node.store.db.prepare("UPDATE relay_sent SET state='repush' WHERE relay=? AND state='relay-accepted'").run(relay);
    node.store.db.prepare(`INSERT INTO relay_position (relay,epoch,received_through,updated_at) VALUES (?,?,0,?)
      ON CONFLICT(relay) DO UPDATE SET epoch=excluded.epoch, received_through=0, updated_at=excluded.updated_at`).run(relay, epoch, now);
    node.store.set(`relay-epoch:${relay}`, epoch);
    node.store.db.prepare("DELETE FROM kv WHERE k LIKE ?").run(`relay-acked:${relay}:%`);
    node.store.audit("relay.epoch_changed", { relay, epoch, why, repush: rows.length });
  });
}

function position(node: MbxNode, s: RelaySession): { epoch: string; through: number } {
  const p = node.store.db.prepare("SELECT epoch, received_through FROM relay_position WHERE relay=?").get(s.relay) as { epoch: string; received_through: number } | undefined;
  return p ? { epoch: p.epoch, through: Number(p.received_through) } : { epoch: s.info.epoch, through: 0 };
}
function setPosition(node: MbxNode, relay: string, epoch: string, through: number) {
  node.store.db.prepare(`INSERT INTO relay_position (relay,epoch,received_through,updated_at) VALUES (?,?,?,?)
    ON CONFLICT(relay) DO UPDATE SET epoch=excluded.epoch, received_through=excluded.received_through, updated_at=excluded.updated_at`).run(relay, epoch, through, new Date().toISOString());
}

/** The host an envelope says it comes from: the host receive() checks the pairing of. */
export const envelopeHost = (e: Envelope | null) => typeof e?.from === "string" ? e.from.split("@")[1] ?? "" : "";

/**
 * A relay duplicate means its sender pushed it again, so it is still waiting for our delivery receipt: after a relay
 * restore, the receipt the relay accepted after its backup is gone with it (T167). Queue the current state of each local
 * delivery of that message again (as the deliveries triggers would), unless one is already queued, so the sender settles
 * instead of alerting at its deadline. A receipt older than the receipt window still expires (receipts are advisory).
 */
function resendReceipts(node: MbxNode, msgId: string) {
  node.store.db.prepare(`INSERT INTO receipt_outbox (msg_id,agent,host,state,note,at,next_at)
    SELECT d.msg_id, d.agent, substr(m.from_addr, instr(m.from_addr,'@')+1), d.state, d.note, d.updated_at, ?
    FROM deliveries d JOIN messages m ON m.id=d.msg_id WHERE d.msg_id=? AND m.origin<>'local' AND instr(m.from_addr,'@')>0
      AND d.state IN ${DELIVERED} AND NOT EXISTS (SELECT 1 FROM receipt_outbox r WHERE r.msg_id=d.msg_id AND r.agent=d.agent)`).run(iso(Date.now()), msgId);
}

/** Process one relay item. True when it is done (accepted, duplicate or quarantined). */
function processItem(node: MbxNode, relay: string, epoch: string, it: { seq: number; kind: string; item_id: string; sender_pubkey: string; wire_b64: string }, nexus?: NexusSender): string {
  const wire = Buffer.from(it.wire_b64, "base64");
  let result: string;
  try {
    const v = JSON.parse(wire.toString("utf8")) as unknown;
    if (nexus && it.kind !== "expired" && (it.sender_pubkey !== nexus.pubkey || !nexusSenderAdmitted(node, nexus.host, nexus.pubkey)))
      result = "rejected:unapproved Nexus sender";
    else if (it.kind === "envelope") {
      const e = v as Envelope;
      result = nexus && (envelopeHost(e) !== nexus.host || node.approvedPeer(nexus.host))
        ? "rejected:wrong Nexus sender" : node.receive(e, envelopeHost(e), relay);
      if (result === "duplicate") resendReceipts(node, e.id);
    } else if (it.kind === "receipt") result = acceptReceipt(node, v, null, nexus && { ...nexus, relay });
    else if (it.kind === "expired") result = applyExpiryNotice(node, relay, v, it.sender_pubkey);
    else result = "rejected:unknown item kind";
  } catch { result = "rejected:unreadable item"; }
  if (result.startsWith("rejected")) quarantineRelayItem(node, relay, epoch, it, wire, result);
  return result;
}

export function quarantineRelayItem(node: MbxNode, relay: string, epoch: string,
  it: { seq: number; kind: string; item_id: string; sender_pubkey: string }, wire: Buffer, result: string) {
  // A v1 relay can reuse seq after a reset. Match pre-upgrade rows by exact
  // bytes and give new v1 rows a stable local discriminator across ack retries.
  if (epoch === "v1" && !it.sender_pubkey) {
    if (node.store.db.prepare("SELECT 1 FROM relay_quarantine WHERE relay=? AND epoch='v1' AND seq=? AND wire=?").get(relay, it.seq, wire)) return;
    epoch = "v1:" + sha256hex(wire);
  }
  const inserted = node.store.db.prepare(`INSERT INTO relay_quarantine (relay,epoch,seq,kind,item_id,sender_pubkey,reason,wire,at) VALUES (?,?,?,?,?,?,?,?,?)
    ON CONFLICT(relay,epoch,seq) DO NOTHING`).run(relay, epoch, it.seq, String(it.kind).slice(0, 20), String(it.item_id).slice(0, 300), String(it.sender_pubkey).slice(0, 64), result.slice(0, 300), wire, new Date().toISOString());
  if (inserted.changes) node.store.audit("relay.quarantined", { relay, seq: it.seq, item: String(it.item_id).slice(0, 80), reason: result.slice(0, 200) });
}

const DELIVERED = "('delivered','notified','read','acked')";
/** The target host already reported this message delivered (a receipt over the LAN or the relay). */
const confirmed = (node: MbxNode, msg: string, host: string) => !!node.store.db.prepare(`SELECT 1 FROM remote_receipts WHERE msg_id=?
  AND substr(recipient, instr(recipient,'@')+1)=? AND state IN ${DELIVERED} LIMIT 1`).get(msg, host);

/**
 * A relay expiry notice (§6, T167): the relay dropped an envelope we pushed because its target never collected it within
 * retention. Only the pinned relay key's signature counts, and only for the row with that message and that target key
 * (a row re-sealed for a rotated key is not the one that expired). The row ends `expired` with the alert the LAN outbox
 * sends after 72 h, and leaves the outbox if a re-push was pending. If the target already confirmed delivery (its pull
 * raced the sweep), the row settles instead and nobody is alarmed. A row already final makes the notice a duplicate.
 */
export function applyExpiryNotice(node: MbxNode, relay: string, v: unknown, from: string, now = Date.now()): string {
  const pinned = kv(node, `relay-key:${relay}`);
  const { notice, sig } = (v ?? {}) as { notice?: { v?: unknown; type?: unknown; item_id?: unknown; target_pubkey?: unknown; accepted_at?: unknown; expired_at?: unknown }; sig?: unknown };
  if (!pinned || from !== pinned || !notice || notice.v !== 1 || notice.type !== "relay-expired" || typeof sig !== "string" || typeof notice.item_id !== "string"
    || typeof notice.target_pubkey !== "string" || typeof notice.accepted_at !== "string" || typeof notice.expired_at !== "string"
    || !verifyData(pinned, canonical(notice), sig)) return "rejected:bad expiry notice";
  const row = node.store.db.prepare(`SELECT s.msg_id, s.host, s.state, m.envelope FROM relay_sent s LEFT JOIN messages m ON m.id=s.msg_id
    WHERE s.msg_id=? AND s.relay=? AND s.target_pubkey=?`).get(notice.item_id, relay, notice.target_pubkey) as { msg_id: string; host: string; state: string; envelope: string | null } | undefined;
  if (!row || (row.state !== "relay-accepted" && row.state !== "repush")) return "duplicate"; // settled, expired or unconfirmed already
  const at = iso(now), days = Math.max(1, Math.round((Date.parse(notice.expired_at) - Date.parse(notice.accepted_at)) / 86_400_000));
  node.store.tx(() => {
    node.store.db.prepare("DELETE FROM outbox WHERE msg_id=? AND host=?").run(row.msg_id, row.host); // a pending re-push is moot either way
    node.store.db.prepare("DELETE FROM relay_wire WHERE msg_id=? AND host=?").run(row.msg_id, row.host);
    if (confirmed(node, row.msg_id, row.host)) {
      node.store.db.prepare("UPDATE relay_sent SET state='settled', settled_at=? WHERE msg_id=? AND host=?").run(at, row.msg_id, row.host);
      return;
    }
    node.store.db.prepare("UPDATE relay_sent SET state='expired', settled_at=? WHERE msg_id=? AND host=?").run(at, row.msg_id, row.host);
    node.store.audit("relay.expired", { relay, msg: row.msg_id, host: row.host, accepted_at: notice.accepted_at, expired_at: notice.expired_at });
    if (!row.envelope) return;
    const e = JSON.parse(row.envelope) as Envelope;
    node.send({ from: "mbx", to: [e.from.split("@")[0]!], kind: "alert", subject: `Undelivered to ${row.host}: ${e.subject}`,
      body: `Message ${e.id} could not be delivered to host ${row.host}: the relay held it for ${days} day(s) (accepted ${notice.accepted_at}) and ${row.host} never collected it, so the relay expired it at ${notice.expired_at}.` });
  });
  return "accepted";
}

/**
 * Items quarantined only because their sender was not paired yet get another chance once it is: once the host the
 * envelope names is paired with the key that pushed it (T333). The sender key being paired is not enough. receive()
 * checks the envelope's host, so a key paired under another host name (the published allowlist lets it push, but the
 * envelope names a host we never paired) failed again and was re-quarantined, and audited, on every tick. Now a retried
 * item either lands or fails for another reason, and is never retried again. V1 has no relay sender key.
 * The named host must be paired and receive() verifies its signature against that pin before delivery.
 */
export function retryUnpairedQuarantine(node: MbxNode, relay: string): number {
  const keys = node.peers().filter((p) => p.state === "approved").map((p) => p.pubkey);
  if (!keys.length) return 0;
  // Bound the read itself. Keep a finite scan across polls so a permanently
  // unpaired prefix and continuous appends cannot starve a newly paired host.
  const scan = `relay-quarantine-scan:${relay}`, saved = node.store.get(scan);
  const [after, end] = (saved ?? "0").split(":").map(Number);
  const through = end ?? Number(node.store.db.prepare("SELECT max(rowid) AS last FROM relay_quarantine").get()?.last);
  const rows = node.store.db.prepare(`SELECT rowid, epoch, seq, kind, item_id, sender_pubkey, wire FROM relay_quarantine NOT INDEXED
    WHERE rowid > ? AND rowid <= ? AND relay=? AND reason='rejected:host not paired'
    AND (sender_pubkey IN (SELECT value FROM json_each(?)) OR ((epoch='v1' OR epoch GLOB 'v1:*') AND kind='envelope' AND sender_pubkey=''))
    ORDER BY rowid LIMIT 100`).all(after, through, relay, JSON.stringify(keys)) as { rowid: number; epoch: string; seq: number; kind: string; item_id: string; sender_pubkey: string; wire: Uint8Array }[];
  let n = 0;
  for (const r of rows) {
    let e: Envelope;
    try { e = JSON.parse(Buffer.from(r.wire).toString("utf8")) as Envelope; } catch { continue; }
    const host = envelopeHost(e), peer = node.approvedPeer(host);
    const legacy = (r.epoch === "v1" || r.epoch.startsWith("v1:")) && r.sender_pubkey === "" && r.kind === "envelope";
    if (!peer || (!legacy && peer.pubkey !== r.sender_pubkey)) continue;
    if (legacy) {
      // Leave the durable copy in place until receive commits. A local failure can be retried safely.
      let result: string;
      try { result = node.receive(e, host); } catch { continue; }
      if (result.startsWith("rejected:")) {
        node.store.tx(() => {
          node.store.db.prepare("DELETE FROM relay_quarantine WHERE relay=? AND epoch=? AND seq=?").run(relay, r.epoch, r.seq);
          quarantineRelayItem(node, relay, r.epoch, r, Buffer.from(r.wire), result);
        });
        continue;
      }
      if (result === "accepted") n++;
    }
    node.store.db.prepare("DELETE FROM relay_quarantine WHERE relay=? AND epoch=? AND seq=?").run(relay, r.epoch, r.seq);
    if (legacy) continue;
    const res = processItem(node, relay, r.epoch, { seq: r.seq, kind: r.kind, item_id: r.item_id, sender_pubkey: r.sender_pubkey, wire_b64: Buffer.from(r.wire).toString("base64") });
    if (res === "accepted") n++;
  }
  const last = rows.at(-1)?.rowid;
  if (rows.length === 100 && last && last < through) node.store.set(scan, `${last}:${through}`);
  else if (saved) node.store.db.prepare("DELETE FROM kv WHERE k=?").run(scan);
  return n;
}

/** Pull, process in seq order, checkpoint, then ack (spec §4). Returns how many items were accepted. */
export async function relayReceive(node: MbxNode, s: RelaySession): Promise<number> {
  let accepted = s.nexus ? 0 : retryUnpairedQuarantine(node, s.relay);
  for (let page = 0; page < PAGES_PER_TICK; page++) {
    const pos = position(node, s);
    const r = await call(s, node, "GET", `/v2/relay/items?after=${pos.through}&limit=${s.info.limits.max_pull}&epoch=${encodeURIComponent(pos.epoch)}`);
    if (r.status === 409 && typeof r.json.epoch === "string") { relayEpochChanged(node, s.relay, r.json.epoch, "epoch"); continue; }
    if (r.status !== 200) return accepted;
    node.store.set(RELAY_LAST_PULL_KEY, new Date().toISOString());
    const body = r.json as { epoch: string; head_seq: number; items: { seq: number; kind: string; item_id: string; sender_pubkey: string; wire_b64: string }[]; last_seq: number; more: boolean };
    if (body.epoch !== pos.epoch) { relayEpochChanged(node, s.relay, body.epoch, "epoch"); continue; }
    if (typeof body.head_seq === "number" && body.head_seq < pos.through) { relayEpochChanged(node, s.relay, body.epoch, "rewind"); continue; }
    let through = pos.through;
    for (const it of [...(body.items ?? [])].sort((a, b) => a.seq - b.seq)) {
      if (it.seq <= through) continue;
      const res = processItem(node, s.relay, body.epoch, it, s.nexus);
      if (res === "accepted") accepted++;
      through = it.seq;
      setPosition(node, s.relay, body.epoch, through); // receive() and acceptReceipt() are idempotent, so a crash here re-pulls harmlessly
    }
    const ackedKey = `relay-acked:${s.relay}:${body.epoch}`;
    if (through > Number(kv(node, ackedKey) ?? 0)) { // also re-sends an ack an earlier pass lost
      const ack = await call(s, node, "POST", "/v2/relay/ack", { epoch: body.epoch, through });
      if (ack.status === 200) node.store.set(ackedKey, String(through));
      else if (ack.status === 409 && typeof ack.json.epoch === "string") { relayEpochChanged(node, s.relay, ack.json.epoch, "epoch"); continue; }
      else if (ack.status === 400 && ack.json.code === "BAD_ACK") { relayEpochChanged(node, s.relay, body.epoch, "rewind"); continue; }
      // any other ack failure: the next pass acks again; the relay simply still holds those items
    }
    if (!body.more) break;
  }
  return accepted;
}

/**
 * Settle relay-accepted rows whose target reported delivery (T218), and enforce the sender-side deadline: a row the
 * target never confirmed by accepted_at + retention + grace alerts its sender, without waiting on the relay (§3).
 */
export function relaySettle(node: MbxNode, now = Date.now()): { settled: number; unconfirmed: number } {
  // a repush row the target confirmed needs no re-push: it leaves the outbox with it
  const settled = node.store.tx(() => {
    node.store.db.prepare(`DELETE FROM outbox WHERE (msg_id, host) IN (SELECT msg_id, host FROM relay_sent s WHERE s.state='repush' AND EXISTS (
      SELECT 1 FROM remote_receipts r WHERE r.msg_id=s.msg_id AND substr(r.recipient, instr(r.recipient,'@')+1)=s.host AND r.state IN ${DELIVERED}))`).run();
    return Number(node.store.db.prepare(`UPDATE relay_sent SET state='settled', settled_at=? WHERE state IN ('relay-accepted','repush') AND EXISTS (
      SELECT 1 FROM remote_receipts r WHERE r.msg_id=relay_sent.msg_id AND substr(r.recipient, instr(r.recipient,'@')+1)=relay_sent.host
        AND r.state IN ${DELIVERED})`).run(iso(now)).changes);
  });
  if (settled) node.store.db.prepare("DELETE FROM relay_wire WHERE (msg_id, host) IN (SELECT msg_id, host FROM relay_sent WHERE state='settled')").run();
  const late = node.store.db.prepare(`SELECT s.msg_id, s.host, m.envelope FROM relay_sent s LEFT JOIN messages m ON m.id=s.msg_id
    WHERE s.state IN ('relay-accepted','repush') AND s.deadline_at <= ?`).all(iso(now)) as { msg_id: string; host: string; envelope: string | null }[];
  for (const r of late) {
    const everConfirmed = node.store.db.prepare("SELECT 1 FROM remote_receipts WHERE substr(recipient, instr(recipient,'@')+1)=? LIMIT 1").get(r.host);
    const why = everConfirmed ? "the relay accepted it, but the recipient's host never confirmed delivery"
      : "the relay accepted it, but there is no delivery confirmation (the recipient's host may run AgentMBX older than 0.5.3, which sends none)";
    node.store.tx(() => {
      node.store.db.prepare("UPDATE relay_sent SET state='unconfirmed', settled_at=? WHERE msg_id=? AND host=?").run(iso(now), r.msg_id, r.host);
      node.store.db.prepare("DELETE FROM relay_wire WHERE msg_id=? AND host=?").run(r.msg_id, r.host);
      node.store.db.prepare("DELETE FROM outbox WHERE msg_id=? AND host=?").run(r.msg_id, r.host); // a re-push still pending ends here too
      if (!r.envelope) return void node.store.audit("relay.unconfirmed", { msg: r.msg_id, host: r.host, why: "message no longer stored" });
      const e = JSON.parse(r.envelope) as Envelope;
      node.send({ from: "mbx", to: [e.from.split("@")[0]!], kind: "alert", subject: `Undelivered/unconfirmed to ${r.host}: ${e.subject}`,
        body: `Message ${e.id} to host ${r.host}: ${why}.` });
    });
  }
  return { settled, unconfirmed: late.length };
}
