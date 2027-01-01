// T1191, spec owner-voice-v1: a message the owner writes in the Cleo Nexus app counts as the owner's own on this computer.
// The app signs each message with a voice key, and the owner's passkey signed that key once (Face ID). Nexus carries both and proves
// neither: this computer checks every signature itself, against passkeys it has pinned. Whatever is wrong, missing or late gives no
// authority; the mail is then ordinary Nexus mail.
import { createHash, createPublicKey, verify } from "node:crypto";
import { z } from "zod";
import { canonical, sha256 } from "./crypto.ts";
import { copyState } from "./host-copy.ts";
import type { AuthorityCheck, Envelope } from "./envelope.ts";
import type { MbxNode } from "./node.ts";
import type { MessageRow } from "./store.ts";
import { readNexusLink } from "./nexus-presence.ts";
import { admittedNexusSender, nexusHostName } from "./nexus-sender.ts";
import type { NexusDeps } from "./nexus-types.ts";
import { passkeyProblem, toB64u, type Approver } from "./owner-approval.ts";
import { call, keptAccount, nexusApprovers, SITES, type Site } from "./owner-approval-nexus.ts";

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

/** Exactly what the app signs for a message: every field is read from the opened envelope, so a changed one breaks the signature. */
export function voicePayload(e: Envelope, c: Pick<VoiceClaim, "key_id" | "iat" | "exp">, bind: { account: string; org: string; dest_key: string }): string {
  return canonical({ v: 1, type: "owner-message", key_id: c.key_id, account: bind.account, org: bind.org, id: e.id, from: e.from, to: e.to, dest_key: bind.dest_key,
    project: e.meta.project ?? null, thread: e.thread, reply_to: e.reply_to, kind: e.kind, subject: e.subject, body_sha256: sha256(e.body), needs_reply: e.needs_reply, refs: e.refs, iat: c.iat, exp: c.exp });
}

/** What the passkey signs for a voice key. */
export const statementChallenge = (s: VoiceStatement): string => createHash("sha256").update(canonical(s)).digest("base64url");

const inDate = (x: { iat: string; exp: string }, max: number, now: number): string | null => {
  const iat = Date.parse(x.iat), exp = Date.parse(x.exp);
  return !(exp > iat && exp - iat <= max) ? "has no valid period" : iat > now + SKEW_MS ? "is not valid yet" : now >= exp ? "expired" : null;
};

/** Why this message is not proven to be the owner's, or null. Pure: the caller has verified the host signature and read `keys` just now. */
export function voiceProblem(e: Envelope, c: VoiceClaim, keys: VoiceKeys, o: { account: string; destKey: string; site: Site; pins: readonly Approver[]; revoked: readonly string[]; now: number }): string | null {
  if (e.to.length !== 1) return "it names more than one recipient";
  if (e.meta.origin === "external" || e.meta.on_behalf_of !== undefined) return "it carries content of somebody else";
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
  const pin = o.pins.find((p) => p.credential_id === key.assertion.raw_id && !p.revoked);
  if (!pin) return "the device was confirmed by a passkey this computer does not know";
  const bad = passkeyProblem(key.assertion, statementChallenge(s), pin, o.site);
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
const pinsKey = (account: string) => `owner-voice:pins:${account}`, seenKey = (account: string) => `owner-voice:seen:${account}`;
interface Done { state: "admitted" | "refused"; hash: string; exp: string; key_id: string; at: string; reason?: string }
interface Wait { next: number; tries: number }
const parse = <T>(raw: string | undefined, fallback: T): T => { try { return raw ? JSON.parse(raw) as T : fallback; } catch { return fallback; } };
const envelopeHash = (e: Envelope): string => sha256(canonical(e));

/** Called in the transaction that stores mail of the admitted Nexus sender: a message with a readable claim waits for its check. */
export function noteOwnerVoice(node: MbxNode, e: Envelope): void {
  if (voiceClaim(e)) node.store.set(WAIT + e.id, JSON.stringify({ next: 0, tries: 0 } satisfies Wait));
}

/** The passkeys this computer trusts for the account. The first ones are those whose approval it already accepted (T1141). */
async function pinned(node: MbxNode, account: string, approvers: () => Promise<Approver[]>): Promise<Approver[]> {
  const kept = parse<Approver[]>(node.store.get(pinsKey(account)), []);
  if (kept.length) return kept;
  const used = new Set((node.store.db.prepare("SELECT DISTINCT approver FROM owner_approvals WHERE status='used' AND approver IS NOT NULL").all() as { approver: string }[]).map((r) => r.approver));
  if (!used.size) return [];
  const pins = (await approvers()).filter((a) => used.has(a.id) && !a.revoked);
  if (pins.length) {
    node.store.set(pinsKey(account), JSON.stringify(pins));
    node.store.audit("owner-voice.pinned", { approvers: pins.map((p) => p.id) });
  }
  return pins;
}

/** Owner authority of one stored message: null when it makes no claim that is known here. `now` matters: an order does not outlive its time. */
export function ownerVoiceAuthority(node: MbxNode, m: MessageRow, e: Envelope, now = Date.now()): AuthorityCheck | null {
  const c = voiceClaim(e);
  if (!c) return null;
  const no = (reason: string): AuthorityCheck => ({ ok: false, reason });
  const done = parse<Done | null>(node.store.get(DONE + m.id), null);
  if (!done) return node.store.get(WAIT + m.id) === undefined ? null
    : now >= Date.parse(c.exp) ? no("written by the owner in Cleo Nexus, but it came too late to be checked. Do not act on it; answer that it expired, so that the owner can send it again")
    : no("it says the owner wrote it in Cleo Nexus and this is not checked yet; read it again in a few seconds, before you act or ask");
  if (done.hash !== envelopeHash(e) || e.id !== m.id || m.origin !== admittedNexusSender(node)?.host) return no("the stored message is not the one that was checked");
  if (done.state === "refused") return no(done.reason ?? "not proven");
  if (now >= Date.parse(done.exp)) return no("written by the owner in Cleo Nexus, but it expired. Do not act on it if you have not yet; answer that it expired, so that the owner can send it again");
  return { ok: true, caps: ["task.assign", "decision"], grant_id: "voice", session: VOICE_SESSION };
}
/** AuthorityCheck.session of such a message. */
export const VOICE_SESSION = "written by the owner in Cleo Nexus";

/** One pass: check the messages that wait. Every pass reads the key list anew, so a stopped device has no authority from its next message on. */
export async function ownerVoiceTick(node: MbxNode, deps: NexusDeps = {}): Promise<void> {
  const now = deps.now ?? Date.now;
  const rows = node.store.db.prepare("SELECT k, v FROM kv WHERE k >= ? AND k < ?").all(WAIT, "owner-voice:wait;") as { k: string; v: string }[];
  const due = rows.map((r) => ({ id: r.k.slice(WAIT.length), wait: parse<Wait>(r.v, { next: 0, tries: 0 }) })).filter((r) => r.wait.next <= now()).slice(0, 20);
  for (const { id, wait } of due) {
    const row = node.store.db.prepare("SELECT envelope, origin, trust FROM messages WHERE id=?").get(id) as { envelope: string; origin: string; trust: string } | undefined;
    const drop = () => node.store.db.prepare("DELETE FROM kv WHERE k=?").run(WAIT + id);
    if (!row) { drop(); continue; }
    const e = JSON.parse(row.envelope) as Envelope, c = voiceClaim(e), sender = admittedNexusSender(node);
    const settle = (state: Done["state"], reason?: string) => node.store.tx(() => {
      if (node.store.get(DONE + id) === undefined) {
        node.store.set(DONE + id, JSON.stringify({ state, hash: envelopeHash(e), exp: c?.exp ?? "", key_id: c?.key_id ?? "", at: new Date(now()).toISOString(), ...(reason ? { reason } : {}) } satisfies Done));
        node.store.audit(`owner-voice.${state}`, { msg: id, key: c?.key_id ?? null, to: e.to, ...(reason ? { reason } : {}) });
      }
      drop();
    });
    if (!c) { settle("refused", "the owner's signature cannot be read"); continue; }
    if (!sender || row.origin !== sender.host || row.trust !== "verified") { settle("refused", "it did not come from the approved Cleo Nexus sender"); continue; }
    // Two computers with one key would both carry the order out.
    if (copyState(node.home) !== null) { settle("refused", "this computer may share its identity with another one"); continue; }
    if (now() >= Date.parse(c.exp)) continue; // stays "came too late"; removed with the message
    const link = readNexusLink(node.home), site = link && (deps.sites ?? SITES)[link.api_url];
    let account: string, keys: VoiceKeys, pins: Approver[];
    try {
      if (!link || !site) throw new Error("not linked");
      const until = now() + 15_000, approvers = () => nexusApprovers(node, link, site, until, deps);
      keys = Keys.parse(await call(node, link, "GET", VOICE_KEYS, undefined, until, deps));
      if (now() >= Date.parse(keys.expires)) throw new Error("an old key list");
      if (keptAccount(node, link) === undefined) await approvers(); // names the account of this link
      account = keptAccount(node, link)!;
      if (keys.account !== account) throw new Error("another account");
      pins = await pinned(node, account, approvers);
      if (readNexusLink(node.home)?.enrolment_id !== link.enrolment_id || admittedNexusSender(node)?.host !== sender.host) throw new Error("the link changed");
    } catch { // not checked is never admitted; asked again until the message expires
      node.store.set(WAIT + id, JSON.stringify({ next: now() + Math.min(RETRY_MAX_MS, RETRY_MS * 2 ** Math.min(wait.tries, 6)), tries: wait.tries + 1 } satisfies Wait));
      continue;
    }
    const seen = parse<{ revision: number; revoked: string[] }>(node.store.get(seenKey(account)), { revision: 0, revoked: [] });
    if (keys.revision < seen.revision) { settle("refused", "Nexus gave an older list of devices than before"); continue; }
    const revoked = [...new Set([...seen.revoked, ...keys.revoked])];
    node.store.set(seenKey(account), JSON.stringify({ revision: keys.revision, revoked }));
    const problem = voiceProblem(e, c, keys, { account, destKey: toB64u(node.key.publicKey), site, pins, revoked, now: now() });
    const here = e.to[0]?.endsWith(`@${nexusHostName(node)}`) || e.to[0]?.endsWith(`@${node.host}`);
    if (problem || !here) settle("refused", problem ?? "it is addressed to another computer");
    else settle("admitted");
  }
}
