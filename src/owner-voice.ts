// T1191, spec owner-voice-v1: a message the owner writes in the Cleo Nexus app counts as the owner's own on this computer.
// The app signs each message with a voice key, and the owner's passkey signed that key once (Face ID). Nexus carries both, and this
// computer checks every signature itself, against the one passkey it has pinned: the one that answered a request somebody made at this
// computer (`agentmbx nexus voice on`). Whatever is wrong, missing or late gives no authority; the mail is then ordinary Nexus mail.
// What stays trusted: that the passkey which answered that one request is the owner's, and the page that Cleo Nexus serves. Who already
// controls the account at that moment, or later the page or the server, can write as the owner.
import { createHash, createPublicKey, verify } from "node:crypto";
import { z } from "zod";
import { canonical, sha256, ulid } from "./crypto.ts";
import { copyState } from "./host-copy.ts";
import type { AuthorityCheck, Envelope } from "./envelope.ts";
import type { MbxNode } from "./node.ts";
import type { MessageRow } from "./store.ts";
import { readNexusLink } from "./nexus-presence.ts";
import { bumpPostToolMarkersForAgent } from "./posttool.ts";
import { isSlotName } from "./project-slot.ts";
import { admittedNexusSender, nexusHostName } from "./nexus-sender.ts";
import type { NexusDeps } from "./nexus-types.ts";
import { passkeyProblem, toB64u, type Approver } from "./owner-approval.ts";
import { approveOnPhone, call, keptAccount, nexusApprovers, SITES, type Site } from "./owner-approval-nexus.ts";

export const VOICE_KEYS = "/v1/host/owner-voice-keys";
export const VOICE_KEY_MAX_MS = 90 * 24 * 3_600_000, VOICE_MESSAGE_MAX_MS = 24 * 3_600_000;
/** A phone's clock may be this far ahead. */
const SKEW_MS = 2 * 60_000;
const RETRY_MS = 5_000, RETRY_MAX_MS = 60_000;
/** What agents may not do on such a message alone (owner decision D074): the owner approves the exact action with Face ID. */
export const VOICE_NEEDS_FACE_ID = "permanent deletion, spending, secrets, devices and keys, changing a lead or taking work from a live holder, permissions, protection bypass, replacing a project store";

const ID = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/), B64U = z.string().regex(/^[A-Za-z0-9_-]+$/).max(8192);
const TIME = z.string().regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/), NAME = z.string().min(1).max(200);
const Claim = z.object({ v: z.literal(1), key_id: ID, iat: TIME, exp: TIME, signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/) }).strict();
export type VoiceClaim = z.infer<typeof Claim>;
const Statement = z.object({ v: z.literal(1), type: z.literal("owner-voice-key"), account: NAME, org: NAME, key_id: ID, public_key: B64U, challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/), iat: TIME, exp: TIME }).strict();
export type VoiceStatement = z.infer<typeof Statement>;
const Assertion = z.object({ raw_id: B64U, authenticator_data: B64U, client_data_json: B64U, signature: B64U }).strict();
const Keys = z.object({ account: NAME, org: NAME, revision: z.number().int().nonnegative(), as_of: TIME, expires: TIME,
  keys: z.array(z.object({ statement: Statement, assertion: Assertion })).max(100), revoked: z.array(ID).max(10_000) });
export type VoiceKeys = z.infer<typeof Keys>;

/** The claim of an envelope: null without one, undefined when there is one that cannot be read. */
export function voiceClaim(e: Envelope): VoiceClaim | null | undefined {
  const raw = (e.metadata as Record<string, unknown> | undefined)?.owner_voice;
  return raw === undefined ? null : Claim.safeParse(raw).data;
}

/** Exactly what the app signs for a message. Every field comes from the opened envelope, `meta` as a whole, so that nothing an agent is
 *  shown (tasks, mentions, project, the relay depth) can differ from what was signed. */
export function voicePayload(e: Envelope, c: Pick<VoiceClaim, "key_id" | "iat" | "exp">, bind: { account: string; org: string; dest_key: string }): string {
  return canonical({ v: 1, type: "owner-message", key_id: c.key_id, account: bind.account, org: bind.org, id: e.id, ts: e.ts, from: e.from, to: e.to, dest_key: bind.dest_key,
    meta_sha256: sha256(canonical(e.meta)), thread: e.thread, reply_to: e.reply_to, kind: e.kind, subject: e.subject, body_sha256: sha256(e.body), needs_reply: e.needs_reply, refs: e.refs, iat: c.iat, exp: c.exp });
}

/** What the passkey signs for a voice key. */
export const statementChallenge = (s: VoiceStatement): string => createHash("sha256").update(canonical(s)).digest("base64url");

const inDate = (x: { iat: string; exp: string }, max: number, now: number): string | null => {
  const iat = Date.parse(x.iat), exp = Date.parse(x.exp);
  return !(exp > iat && exp - iat <= max) ? "has no valid period" : iat > now + SKEW_MS ? "is not valid yet" : now >= exp ? "expired" : null;
};

/** Why this message is not proven to be the owner's, or null. Pure: the caller has verified the host signature and read `keys` just now. */
export function voiceProblem(e: Envelope, c: VoiceClaim, keys: VoiceKeys, o: { account: string; destKey: string; site: Site; pin: Approver | null; revoked: readonly string[]; now: number }): string | null {
  if (e.to.length !== 1) return "it names more than one recipient";
  if (Object.keys(e.metadata ?? {}).length !== 1) return "it carries data the owner did not sign";
  if (e.meta.origin === "external" || e.meta.on_behalf_of !== undefined) return "it carries content of somebody else";
  if (Buffer.from(e.body, "utf8").toString("utf8") !== e.body) return "its text is not valid Unicode"; // a broken character would hash like another one
  const late = inDate(c, VOICE_MESSAGE_MAX_MS, o.now);
  if (late) return `the message ${late}`;
  if (keys.account !== o.account) return "Nexus answered for another account";
  if (keys.revoked.includes(c.key_id) || o.revoked.includes(c.key_id)) return "the owner stopped this device";
  const key = keys.keys.find((k) => k.statement.key_id === c.key_id);
  if (!key) return "the device is not known";
  const s = key.statement;
  if (s.account !== o.account || s.org !== keys.org) return "the device belongs to another account";
  const old = inDate(s, VOICE_KEY_MAX_MS, o.now);
  if (old) return `the device key ${old}`;
  if (!o.pin) return `orders from Cleo Nexus are not turned on at this computer (${VOICE_ON})`;
  if (o.pin.credential_id !== key.assertion.raw_id) return "the device was confirmed by a passkey this computer does not know";
  const bad = passkeyProblem(key.assertion, statementChallenge(s), o.pin, o.site);
  if (bad) return `the device is not confirmed: ${bad}`;
  try {
    const pub = createPublicKey({ key: Buffer.from(s.public_key, "base64url"), format: "der", type: "spki" });
    if (pub.asymmetricKeyType !== "ec" || pub.asymmetricKeyDetails?.namedCurve !== "prime256v1") return "unsupported device key";
    const payload = voicePayload(e, c, { account: o.account, org: keys.org, dest_key: o.destKey });
    return verify("sha256", Buffer.from(payload, "utf8"), { key: pub, dsaEncoding: "ieee-p1363" }, Buffer.from(c.signature, "base64url")) ? null : "the signature does not match the message";
  } catch { return "the signature does not match the message"; }
}

// ---- what this computer keeps ------------------------------------------------------------------------------------------

const WAIT = "owner-voice:wait:", DONE = "owner-voice:msg:";
const PIN = "owner-voice:pin", seenKey = (account: string) => `owner-voice:seen:${account}`;
/** mailbox: the one local mailbox the message was delivered to; only its reader ever sees owner authority. */
interface Done { state: "admitted" | "refused" | "expired"; mailbox: string; account: string | null; /** Pin.id it was admitted under: turned off and on again is another one, also with the same passkey. */ pin: string | null; hash: string; exp: string; key_id: string; at: string; reason?: string }
interface Wait { next: number; tries: number; mailbox: string; /** Pin.id when it arrived: off and on again in between ends it. */ pin: string | null }
/** The passkey whose yes turned this on, as its own signature proved it then. Nexus is never asked for it again. */
interface Pin { id: string; account: string; origin: string; approver: Approver; at: string }
const parse = <T>(raw: string | undefined, fallback: T): T => { try { return raw ? JSON.parse(raw) as T : fallback; } catch { return fallback; } };
const envelopeHash = (e: Envelope): string => sha256(canonical(e));

/** Called in the transaction that stores mail of the admitted Nexus sender: a readable claim waits for its check, if the message went to exactly the mailbox it names. Project offices are not part of v1. */
export function noteOwnerVoice(node: MbxNode, e: Envelope, local: readonly string[]): void {
  if (!voiceClaim(e) || e.to.length !== 1 || local.length !== 1 || isSlotName(local[0]!) || e.to[0]!.split("@")[0] !== local[0]) return;
  node.store.set(WAIT + e.id, JSON.stringify({ next: 0, tries: 0, mailbox: local[0]!, pin: storedPin(node)?.id ?? null } satisfies Wait));
}

export const VOICE_ON = "agentmbx nexus voice on";
/** A pin without an id is none. */
const storedPin = (node: MbxNode): Pin | null => { const p = parse<Pin | null>(node.store.get(PIN), null); return typeof p?.id === "string" ? p : null; };
/** The pinned passkey, for the account and site this computer is linked to now. */
function pinned(node: MbxNode, account: string | undefined, site: Site | null | undefined): Pin | null {
  const p = storedPin(node);
  return p && account !== undefined && p.account === account && p.origin === site?.origin ? p : null;
}
const siteOf = (node: MbxNode, deps: NexusDeps) => { const link = readNexusLink(node.home); return { link, site: link && (deps.sites ?? SITES)[link.api_url] }; };

export function ownerVoiceStatus(node: MbxNode, deps: NexusDeps = {}): { enabled: boolean; passkey: string | null; since: string | null; detail: string } {
  const { link, site } = siteOf(node, deps), pin = link ? pinned(node, keptAccount(node, link), site) : null;
  if (!pin) return { enabled: false, passkey: null, since: null, detail: `What you write in Cleo Nexus does not count as your order on this computer. To turn it on: ${VOICE_ON}, then confirm on your phone.` };
  const since = pin.at, passkey = sha256(pin.approver.credential_id).slice(0, 8);
  return { enabled: true, passkey, since, detail: `What you write in Cleo Nexus counts as your order on this computer, from devices your passkey ${passkey} confirmed (turned on ${since.slice(0, 16).replace("T", " ")} UTC).` };
}
export function removeOwnerVoice(node: MbxNode): boolean {
  const had = node.store.get(PIN) !== undefined;
  node.store.db.prepare("DELETE FROM kv WHERE k=?").run(PIN);
  if (had) node.store.audit("owner-voice.off", {});
  return had;
}

/** Turn it on: asked at this computer, answered on the phone. The passkey that answers is the one pinned; another one later needs the same step. */
export async function askOwnerVoice(node: MbxNode, deps: NexusDeps = {}): Promise<{ ok: true } | { ok: false; reason: string }> {
  const { link, site } = siteOf(node, deps);
  if (!link || !site) return { ok: false, reason: "this computer is not signed in to CLEO" };
  if (!admittedNexusSender(node)) return { ok: false, reason: "Cleo Nexus mail is not approved on this computer yet (agentmbx nexus mail ask)" };
  if (copyState(node.home) !== null) return { ok: false, reason: SHARED };
  const device = nexusHostName(node);
  const r = await approveOnPhone(node, { action: { name: "owner.voice", params: { device } }, agent: "agentmbx-cli", ttlMs: VOICE_ASK_MS }, (a, by) => {
    const now = siteOf(node, deps), account = keptAccount(node, link);
    if (a.name !== "owner.voice" || a.params.device !== device || account === undefined || now.link?.enrolment_id !== link.enrolment_id) throw new Error("the link changed");
    node.store.tx(() => {
      node.store.set(PIN, JSON.stringify({ id: ulid(), account, origin: site.origin, approver: by, at: new Date((deps.now ?? Date.now)()).toISOString() } satisfies Pin));
      node.store.audit("owner-voice.on", { approver: by.id, passkey: sha256(by.credential_id).slice(0, 8) });
    });
  }, deps);
  return r.ok ? { ok: true } : r;
}
const VOICE_ASK_MS = 10 * 60_000, SHARED = "this computer may share its identity with another one";

/** Owner authority of one stored message for the reader of `mailbox`; null when it makes no claim known here or this is another mailbox's copy.
 *  Fails closed: without a mailbox there is none. `now` matters: an order does not outlive its time. */
export function ownerVoiceAuthority(node: MbxNode, m: MessageRow, e: Envelope, mailbox: string | undefined, now = Date.now()): AuthorityCheck | null {
  const c = voiceClaim(e);
  if (!c || mailbox === undefined) return null;
  const no = (reason: string): AuthorityCheck => ({ ok: false, reason });
  const done = parse<Done | null>(node.store.get(DONE + m.id), null), wait = done ? null : parse<Wait | null>(node.store.get(WAIT + m.id), null);
  if ((done ?? wait)?.mailbox !== mailbox) return null;
  const again = "Do not act on it if you have not yet; answer that it expired, so that the owner can send it again";
  const unchecked = no(`it says the owner wrote it in Cleo Nexus, but it came too late to be checked. ${again}`);
  if (!done) return now >= Date.parse(c.exp) ? unchecked : no("it says the owner wrote it in Cleo Nexus and this is not checked yet; read it again in a few seconds, before you act or ask");
  const link = readNexusLink(node.home);
  if (done.hash !== envelopeHash(e) || e.id !== m.id || m.origin !== admittedNexusSender(node)?.host) return no("the stored message is not the one that was checked");
  if (done.state === "admitted" && (!link || done.account === null || keptAccount(node, link) !== done.account)) return no("this computer is not linked to that account any more");
  const pin = storedPin(node);
  if (done.state === "admitted" && (!pin || pin.id !== done.pin)) return no("orders from Cleo Nexus were turned off at this computer since");
  if (done.state === "refused") return no(done.reason ?? "not proven");
  if (done.state === "expired") return unchecked;
  if (now >= Date.parse(done.exp)) return no(`written by the owner in Cleo Nexus, but it expired. ${again}`);
  return { ok: true, caps: ["task.assign", "decision"], grant_id: "voice", session: VOICE_SESSION };
}
/** AuthorityCheck.session of such a message. */
export const VOICE_SESSION = "written by the owner in Cleo Nexus";

/** One pass: check the messages that wait. Every message reads the key list anew, so a stopped device has no authority from its next message on. */
export async function ownerVoiceTick(node: MbxNode, deps: NexusDeps = {}): Promise<void> {
  const now = deps.now ?? Date.now;
  const rows = node.store.db.prepare("SELECT k, v FROM kv WHERE k >= ? AND k < ?").all(WAIT, "owner-voice:wait;") as { k: string; v: string }[];
  if (!rows.length) return;
  const waiting = rows.map((r) => ({ id: r.k.slice(WAIT.length), wait: parse<Wait>(r.v, { next: 0, tries: 0, mailbox: "", pin: null }) }));
  const settle = (id: string, e: Envelope, mailbox: string, state: Done["state"], reason?: string, by: { account: string; pin: string } | null = null) => node.store.tx(() => {
    const c = voiceClaim(e);
    if (node.store.get(DONE + id) === undefined) {
      node.store.set(DONE + id, JSON.stringify({ state, mailbox, account: by?.account ?? null, pin: by?.pin ?? null, hash: envelopeHash(e), exp: c?.exp ?? "", key_id: c?.key_id ?? "", at: new Date(now()).toISOString(), ...(reason ? { reason } : {}) } satisfies Done));
      node.store.audit(`owner-voice.${state}`, { msg: id, key: c?.key_id ?? null, mailbox, ...(reason ? { reason } : {}) });
    }
    node.store.db.prepare("DELETE FROM kv WHERE k=?").run(WAIT + id);
  });
  const due: { id: string; e: Envelope; c: VoiceClaim; wait: Wait; origin: string; trust: string }[] = [];
  for (const { id, wait } of waiting) {
    const row = node.store.db.prepare("SELECT envelope, origin, trust FROM messages WHERE id=?").get(id) as { envelope: string; origin: string; trust: string } | undefined;
    if (!row) { node.store.db.prepare("DELETE FROM kv WHERE k=?").run(WAIT + id); continue; }
    const e = JSON.parse(row.envelope) as Envelope, c = voiceClaim(e);
    if (!c) settle(id, e, wait.mailbox, "refused", "the owner's signature cannot be read");
    else if (now() >= Date.parse(c.exp)) settle(id, e, wait.mailbox, "expired"); // ends the wait, so that old mail never holds up new mail
    else if (wait.next <= now() && due.length < 20) due.push({ id, e, c, wait, origin: row.origin, trust: row.trust });
  }
  const shared = due.length > 0 && copyState(node.home) !== null; // two computers with one key would both carry the order out
  for (const { id, e, c, wait, origin, trust } of due) {
    const sender = admittedNexusSender(node), refuse = (reason: string) => settle(id, e, wait.mailbox, "refused", reason);
    if (shared) { refuse(SHARED); continue; }
    if (!sender || origin !== sender.host || trust !== "verified") { refuse("it did not come from the approved Cleo Nexus sender"); continue; }
    const { link, site } = siteOf(node, deps), account = link ? keptAccount(node, link) : undefined, pin = pinned(node, account, site);
    if (!link || !site || account === undefined || !pin) { refuse(`orders from Cleo Nexus are not turned on at this computer (${VOICE_ON})`); continue; }
    if (wait.pin !== pin.id) { refuse(wait.pin === null ? "it came before orders from Cleo Nexus were turned on at this computer" : "orders from Cleo Nexus were turned off at this computer since"); continue; }
    // Sent before this was turned on, for example before the owner turned it off and on again, and slow to arrive.
    if (Date.parse(c.iat) < Date.parse(pin.at) - SKEW_MS) { refuse("by the clock of the sending device it was sent before orders from Cleo Nexus were turned on at this computer. Answer that, so that the owner can send it again or check that device's clock"); continue; }
    // Not checked is never admitted; asked again until the message expires.
    const later = () => node.store.set(WAIT + id, JSON.stringify({ ...wait, next: now() + Math.min(RETRY_MAX_MS, RETRY_MS * 2 ** Math.min(wait.tries, 6)), tries: wait.tries + 1 } satisfies Wait));
    let keys: VoiceKeys, current: Approver[];
    try {
      const until = now() + 15_000;
      current = await nexusApprovers(node, link, site, until, deps);
      keys = Keys.parse(await call(node, link, "GET", VOICE_KEYS, undefined, until, deps));
      if (now() >= Date.parse(keys.expires)) throw new Error("an old key list");
      if (keys.account !== account) throw new Error("another account");
    } catch { later(); continue; }
    // Everything below is one transaction: turning it off, unlinking or a new sender while the list was read wins.
    node.store.tx(() => {
      const after = siteOf(node, deps), still = after.link?.enrolment_id === link.enrolment_id ? pinned(node, keptAccount(node, link), after.site) : null;
      if (!still || still.id !== pin.id || admittedNexusSender(node)?.pubkey !== sender.pubkey || admittedNexusSender(node)?.host !== sender.host) return refuse("this was turned off or changed while it was checked");
      const seen = parse<{ revision: number; revoked: string[] }>(node.store.get(seenKey(account)), { revision: 0, revoked: [] });
      if (keys.revision < seen.revision) { later(); return; } // an older list than before, for example from a server that lags: never used
      const revoked = [...new Set([...seen.revoked, ...keys.revoked])];
      node.store.set(seenKey(account), JSON.stringify({ revision: keys.revision, revoked }));
      const problem = voiceProblem(e, c, keys, { account, destKey: toB64u(node.key.publicKey), site, pin: still.approver, revoked, now: now() });
      if (problem) return refuse(problem);
      if (!current.some((a) => a.credential_id === still.approver.credential_id && a.public_key === still.approver.public_key)) return refuse("the owner removed the passkey that confirmed this device");
      settle(id, e, wait.mailbox, "admitted", undefined, { account, pin: still.id });
      bumpPostToolMarkersForAgent(node.store.db, node.home, wait.mailbox);
    });
  }
}
