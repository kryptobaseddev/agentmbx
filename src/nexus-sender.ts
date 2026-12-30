// T1141: the Cleo Nexus sender of this computer's own account, admitted by one yes on the owner's phone.
// Cloud agents write as <agent>@nexus-<organization>, and Nexus signs for every organization with ONE key. So an admission
// is the exact name plus the key: this computer asks Nexus who the sender of its own account is, tells the owner that it
// covers the agents of everyone in that organization, shows that name and the key's fingerprint, and keeps them only after it checked the phone's answer itself (owner-approval.ts).
// The sender is never a paired peer, an owner device or the same owner: its mail is cloud-delegated and nothing more.
// One kv record holds the admission; the requests this computer made (owner_approvals) say whether the owner was asked.
import { fingerprint, nonce } from "./crypto.ts";
import { NAME_RE, type Envelope } from "./envelope.ts";
import { forgetNexusMail, mailRelayUrl, nexusMailRefusal, refuseNexusMail, rememberNexusMail } from "./nexus-mail.ts";
import { readNexusLink, type NexusLink } from "./nexus-presence.ts";
import type { MbxNode } from "./node.ts";
import type { NexusDeps, NexusSender } from "./nexus-types.ts";
import { approveOnPhone, approverIds, call } from "./owner-approval-nexus.ts";
import { NEXUS_HOST_RE, toB64u } from "./owner-approval.ts";

/** What the caller is told when the linked Nexus does not know the route or the approval kind yet. */
export const NEXUS_UPDATING = "Cleo Nexus is being updated";
/** The next step for a missing or changed sender approval. */
export const NEXUS_MAIL_ASK = "Run agentmbx nexus mail ask on the receiving computer to request phone approval.";
const ADMITTED = "nexus.mail-sender", NAME = "nexus.host-name", NAMED_AT = "nexus.host-name-since", OFF = "nexus.mail-off", PENDING = "nexus.mail-pending", PHONE_TTL_MS = 3_600_000, DAY_MS = 86_400_000;
/** T1181: an off that came from Nexus and not from a person. The next look at Nexus says whether only a new name caused it. */
const REVOKED = "nexus:";
/** T1176: after this many requests in a row without an answer the owner is left alone. */
const ASKS = "nexus.mail-asks", MAX_UNANSWERED = 7;
/** from: only later requests count. approvers: the passkeys when the last request before the pause was made. stopped: that request. */
interface Asks { from?: string; stopped?: string; approvers?: string[] }
const readAsks = (node: MbxNode): Asks => { try { return JSON.parse(node.store.get(ASKS) ?? "{}") as Asks; } catch { return {}; } };
// Whatever this computer was called when it asked: a no and the limit of seven do not start over with another name.
const CONNECT = `json_extract(request,'$.action.name')='mail.connect'`;
const MAIL_CONNECT = `${CONNECT} AND json_extract(request,'$.action.params.sender_host')=? AND json_extract(request,'$.action.params.sender_key')=?`;

/** T1178: how Cleo Nexus calls this computer. It gives another name only when a second computer of the account already has ours. */
export const nexusHostName = (node: MbxNode): string => node.store.get(NAME) ?? node.host;

/** Our addresses in mail for Cleo Nexus. The given name there means this computer, so an address on a paired computer of that name is left out. */
export function addressesForNexus(node: MbxNode, addresses: string[]): string[] {
  const name = nexusHostName(node);
  return name === node.host ? addresses : addresses.flatMap((x) => {
    const [agent, host] = x.split("@");
    return host === name ? [] : [host === node.host ? `${agent}@${name}` : x];
  });
}

/** Follows an address Nexus wrote under our own name. It is no address here, so nobody can answer to it by mistake. */
export const OTHER_COMPUTER = " (another computer in Cleo Nexus)";

/** The addresses of a message as this computer writes them. What is stored keeps the bytes Nexus signed. */
export function addressesHere(node: MbxNode, e: { id: string; from: string }, addresses: string[]): string[] {
  if (!NEXUS_HOST_RE.test(e.from.split("@")[1] ?? "")) return addresses;
  // The name of that time, not today's. "*": a read-only process may see a store that has no such column yet.
  const row = node.store.db.prepare("SELECT * FROM nexus_mail WHERE msg_id=?").get(e.id) as { our_name?: string | null } | undefined;
  return addressesUnder(node, row?.our_name ?? node.host, addresses);
}

/** The same for mail that comes in now, under the name `name`. */
export function addressesUnder(node: MbxNode, name: string, addresses: string[]): string[] {
  return name === node.host ? addresses : addresses.map((x) => {
    const [agent, host] = x.split("@");
    return host === name ? `${agent}@${node.host}` : host === node.host ? x + OTHER_COMPUTER : x;
  });
}

/** The clocks of Nexus and this computer may differ by as much as the relay allows. */
const CLOCK_SKEW_MS = 300_000;

/**
 * T1181: may mail that came in for `name` mean this computer by a name it no longer has? Nexus can give a former name, and
 * the one we have now, to another computer. The relay queue is bound to our key, so mail for one name only is ours. Mail for
 * several from before the last change does not say which of them was us. `reached`: a mailbox here gets it.
 */
export function nexusMailMisnamed(node: MbxNode, name: string, e: Envelope, reached: boolean): boolean {
  const hosts = new Set(e.to.map((x) => x.split("@")[1]).filter((h) => !h || !NEXUS_HOST_RE.test(h))); // undefined: a role, a task or everyone
  if (!reached && !hosts.has(name) && [...hosts].some(Boolean)) return true;
  const since = node.store.get(NAMED_AT);
  return hosts.size > 1 && since !== undefined && !(Date.parse(e.ts) >= Date.parse(since) + CLOCK_SKEW_MS);
}

/** Every step towards Nexus carries the name, so a new one ends the approval, the route and what was signed under the old one. */
function renameForNexus(node: MbxNode, name: string, reason = "renamed"): void {
  removeNexusSender(node, reason);
  const { db } = node.store;
  db.prepare("DELETE FROM relay_wire WHERE EXISTS (SELECT 1 FROM nexus_mail n WHERE n.msg_id=relay_wire.msg_id AND n.host=relay_wire.host)").run();
  db.prepare("DELETE FROM relay_receipt_wire WHERE seq IN (SELECT seq FROM receipt_outbox JOIN nexus_mail USING(msg_id,host))").run();
  db.prepare("DELETE FROM kv WHERE k=?").run(PENDING);
  if (name === nexusHostName(node)) return;
  if (name === node.host) db.prepare("DELETE FROM kv WHERE k=?").run(NAME);
  else node.store.set(NAME, name);
  node.store.set(NAMED_AT, new Date().toISOString());
  node.store.audit("nexus.host-name", { name });
}

/** The one sender the owner admitted on this computer, or null. */
export function admittedNexusSender(node: MbxNode): NexusSender | null {
  try {
    const v = JSON.parse(node.store.get(ADMITTED) ?? "null") as Partial<NexusSender> | null;
    return v && typeof v.host === "string" && NEXUS_HOST_RE.test(v.host) && typeof v.pubkey === "string" ? { host: v.host, pubkey: v.pubkey } : null;
  } catch { return null; }
}

/** Is exactly this name under exactly this key admitted? Another nexus-* name under the same key is not. */
export function nexusSenderAdmitted(node: MbxNode, host: string, pubkey: string): boolean {
  const s = admittedNexusSender(node);
  return !!s && s.host === host && s.pubkey === pubkey;
}

// The phone signs the device and sender. Bind its request locally to this link and mail setting too.
function mailContext(node: MbxNode, link = readNexusLink(node.home)): string {
  const name = node.store.get(NAME); // left out without one, so that a request from before T1178 stays good
  return JSON.stringify([link, node.store.get(OFF), node.store.get(ADMITTED), ...(name ? [name] : [])]);
}

/** Local, read-only explanation for the mail command and doctor wake. */
export function nexusMailStatus(node: MbxNode) {
  const sender = admittedNexusSender(node), name = nexusHostName(node);
  const called = name === node.host ? "" : ` Cleo Nexus calls this computer ${name}.`;
  if (sender) {
    const key = fingerprint(sender.pubkey);
    return { enabled: true, host: sender.host, fingerprint: key,
      detail: nexusMailRefusal(node) ?? `Phone approval lets ${sender.host} (${key}) deliver mail and wake agents in every project on this computer.${called}` };
  }
  const last = node.store.db.prepare(`SELECT id, status, json_extract(request,'$.exp') AS expires FROM owner_approvals
    WHERE status<>'unsent' AND ${CONNECT} ORDER BY rowid DESC LIMIT 1`).get();
  const link = readNexusLink(node.home);
  const detail = !link ? "This computer is not linked to Cleo Nexus. Run cleo login."
    : last?.status === "pending" && Date.parse(String(last.expires)) > Date.now() && node.store.get(PENDING) === `${last.id}:${mailContext(node, link)}`
      ? "Cleo Nexus mail and waking need approval. Check your phone for the request." + called
    : node.store.get(OFF) ? `Cleo Nexus mail and waking are off. ${NEXUS_MAIL_ASK}`
    : last?.status === "pending" && readAsks(node).stopped === last.id
      ? `Your phone was asked ${MAX_UNANSWERED} times about Cleo Nexus mail and waking without an answer, so it is not asked any more. ${NEXUS_MAIL_ASK}`
    : last?.status === "denied" ? `The owner declined the last request for Cleo Nexus mail and waking. ${NEXUS_MAIL_ASK}`
    : `Cleo Nexus needs phone approval to deliver mail and wake agents. ${NEXUS_MAIL_ASK}`;
  return { enabled: false, host: null, fingerprint: null, detail };
}

/**
 * Remove the admission. Its mail is refused from now on, the next relay pass takes its key off the sender list, and the
 * owner may be asked again after unlinking and signing back in. True when there was an admission.
 */
export function removeNexusSender(node: MbxNode, reason = "removed"): boolean {
  return node.store.tx(() => {
    // Even with no sender yet, off must invalidate a phone answer still in flight.
    if (!["replaced", "unlinked", "renamed", "unusable-name"].includes(reason)) {
      node.store.set(OFF, (reason === "mail-approval-required" ? REVOKED : "") + nonce());
      node.store.db.prepare("DELETE FROM kv WHERE k=?").run(PENDING);
    }
    forgetNexusMail(node);
    const s = admittedNexusSender(node);
    if (!s) return false;
    node.store.db.prepare("DELETE FROM kv WHERE k=?").run(ADMITTED);
    node.store.audit("nexus.sender.removed", { host: s.host, key: fingerprint(s.pubkey), reason });
    return true;
  });
}

/** receive() refused mail that names a Cleo Nexus host; the refusal goes to the audit log. */
export function nexusMailRefused(node: MbxNode, e: Envelope, reason: string): void {
  node.store.audit("nexus.sender.refused", { host: (e.from.split("@")[1] ?? "").slice(0, 86), key: typeof e.sig?.key === "string" ? e.sig.key.slice(0, 40) : null, msg: e.id, reason });
}

/**
 * The sender of this computer's own account, as Nexus names it on the host-signed route. The name must be
 * nexus-<organization> and the key must match its fingerprint. Throws with the reason; nothing is kept.
 */
export async function fetchNexusSender(node: MbxNode, link: NexusLink, deps: NexusDeps = {}): Promise<NexusSender & { relay: string | null; name: string }> {
  let data: unknown;
  try { data = await call(node, link, "GET", `/v1/host/enrolments/${link.enrolment_id}/mail-sender`, undefined, (deps.now ?? Date.now)() + 30_000, deps); }
  catch (e) {
    const status = (e as { status?: number })?.status;
    throw Object.assign(new Error(status === 404 ? NEXUS_UPDATING : `Nexus did not name the mail sender (${status ? "Nexus answered HTTP " + status : "request failed"})`), { status, reason: (e as { reason?: string })?.reason });
  }
  const { organizationSlug: org, senderHost: host, publicKey: pubkey, fingerprint: fp, relayBaseUrl, mailRoute, hostName } = (data ?? {}) as Record<string, unknown>;
  if (typeof org !== "string" || typeof host !== "string" || typeof pubkey !== "string" || typeof fp !== "string") throw new Error("Nexus named no usable mail sender");
  if (host !== `nexus-${org}` || !NEXUS_HOST_RE.test(host)) throw new Error("Nexus named a sender that is not this account's organization");
  if (!/^[A-Za-z0-9+/]{43}=$/.test(pubkey)) throw new Error("Nexus named a sender key that is not an Ed25519 key");
  if (fingerprint(pubkey) !== fp) throw new Error("the sender key does not match the fingerprint Nexus gave");
  // T1178: a Nexus that names no computer means the name this one has
  const name = hostName ?? node.host;
  if (typeof name !== "string" || (name !== node.host && (!NAME_RE.test(name) || NEXUS_HOST_RE.test(name)))) 
    throw Object.assign(new Error("Nexus gave this computer a name that cannot be used"), { unusableName: true });
  return { host, pubkey, relay: mailRelayUrl(relayBaseUrl, mailRoute), name };
}

/** The outcome of connectNexusSender: the admitted sender (already: nobody was asked this time), or why nothing was admitted. */
export type NexusConnect = { ok: true; sender: NexusSender; already: boolean } | { ok: false; reason: string };

/**
 * Admit the Cleo Nexus sender of this computer's own account. The name and key come only from Nexus's answer for this
 * computer's link; the owner is asked on the phone, and the sender is kept only after this computer verified the
 * phone's answer. A denied, expired, failed or missing answer admits nothing. After a no the owner is not asked about the
 * same sender again unless `again` is set (a person asked for it). A request that ran out without a valid answer is made
 * again a day after it was made, seven times at most until a new link, a new passkey or a person starts it again (T1176). Returns when it is answered or expired.
 */
export async function connectNexusSender(node: MbxNode, o: { agent?: string; again?: boolean; ttlMs?: number } = {}, deps: NexusDeps = {}): Promise<NexusConnect> {
  const link = readNexusLink(node.home);
  if (!link) return { ok: false, reason: "this computer is not signed in to CLEO" };
  let context = mailContext(node, link);
  const changed = () => mailContext(node) !== context;
  let off = node.store.get(OFF);
  const revoked = !!off?.startsWith(REVOKED);
  let pending = node.store.get(PENDING);
  if (off && !revoked && !o.again && !pending) return { ok: false, reason: "Cleo Nexus mail and waking are off" };
  const stale = { ok: false, reason: "The Nexus link or mail setting changed. No approval was applied." } as const;
  let namedSender: Awaited<ReturnType<typeof fetchNexusSender>>;
  try { namedSender = await fetchNexusSender(node, link, deps); } catch (e) {
    const status = (e as { status?: number }).status;
    if (status === 401 || status === 403 || status === 404) node.store.tx(() => {
      if (changed() || !admittedNexusSender(node)) return;
      if (status === 404) forgetNexusMail(node);
      else refuseNexusMail(node, "nexus", (deps.now ?? Date.now)(), (e as { reason?: string }).reason);
    });
    // Nexus no longer calls this computer by the name the owner approved.
    if ((e as { unusableName?: boolean }).unusableName) node.store.tx(() => {
      if (!changed() && (admittedNexusSender(node) || node.store.get(PENDING))) renameForNexus(node, nexusHostName(node), "unusable-name");
    });
    return { ok: false, reason: (e as Error).message };
  }
  const { relay, name, ...s } = namedSender;
  const renamed = name !== nexusHostName(node);
  if (renamed || revoked) node.store.tx(() => {
    if (changed()) return;
    // T1181: Nexus ended the approval because of the new name: ask under it. Under the same name it was the owner: stay off.
    if (revoked && renamed) node.store.db.prepare("DELETE FROM kv WHERE k=?").run(OFF);
    else if (revoked) node.store.set(OFF, nonce());
    if (renamed) { renameForNexus(node, name); pending = undefined; }
    off = node.store.get(OFF);
    context = mailContext(node, link);
  });
  if (changed() || name !== nexusHostName(node)) return stale;
  if (admittedNexusSender(node)) node.store.tx(() => {
    if (!changed()) rememberNexusMail(node, link, s, relay);
  });
  if (nexusSenderAdmitted(node, s.host, s.pubkey)) return { ok: true, sender: s, already: true };
  const params = { device: name, sender_host: s.host, sender_key: toB64u(s.pubkey) }, named = [params.sender_host, params.sender_key];
  const binding = (id: string) => `${id}:${context}`;
  const markUnsent = (id: string) => node.store.db.prepare(`UPDATE owner_approvals SET status='unsent' WHERE status='pending' AND id=? AND ${CONNECT}`).run(id);
  // A new login invalidates the old link's pending request. A recorded denial still counts.
  const pendingId = pending?.split(":", 1)[0];
  if (pendingId && pending !== binding(pendingId)) markUnsent(pendingId);
  const last = node.store.db.prepare(`SELECT id, hash, status, json_extract(request,'$.action.params.device') AS device, json_extract(request,'$.owner_key') AS owner_key, json_extract(request,'$.iat') AS iat, json_extract(request,'$.exp') AS exp FROM owner_approvals
    WHERE status<>'unsent' AND ${MAIL_CONNECT} ORDER BY rowid DESC LIMIT 1`).get(...named) as { id: string; hash: string; status: string; device: string; owner_key: string; iat: string; exp: string } | undefined;
  const now = (deps.now ?? Date.now)(), waiting = last?.status === "pending";
  const resume = !o.again && last && waiting && Date.parse(last.exp) > now && pending === binding(last.id) ? last : undefined;
  // A request under another name cannot be answered any more, so the new one does not wait for the next day.
  const due = last && waiting && (last.device !== name || now >= Math.max(Date.parse(last.exp), Date.parse(last.iat) + DAY_MS));
  // Unlink removes a spent approval. A denial, a request of the last day or an explicit off still prevents a new prompt.
  const unlinked = last?.status === "used" && !pending && !admittedNexusSender(node);
  if (!o.again && !resume && ((last && !unlinked && !due) || off))
    return { ok: false, reason: `the owner was already asked about ${s.host} (${fingerprint(s.pubkey)}) on this computer and is ${waiting && !off ? "asked again a day after that" : "not asked again by itself"}` };
  if (last && o.again) node.store.set(ASKS, JSON.stringify({ from: last.iat }));
  else if (last && due) {
    const asks = readAsks(node), { n } = node.store.db.prepare(`SELECT count(*) AS n FROM owner_approvals WHERE status='pending' AND ${MAIL_CONNECT}
      AND json_extract(request,'$.iat')>=? AND json_extract(request,'$.iat')>?`).get(...named, link.linked_at, asks.from ?? "") as { n: number };
    if (n >= MAX_UNANSWERED - 1) {
      // A list that cannot be read is unknown, not empty: nothing is asked or kept, and the next turn reads it again.
      let approvers: string[];
      try { approvers = await approverIds(node, link, deps); } catch (e) { return { ok: false, reason: (e as Error).message }; }
      if (changed()) return stale;
      const known = asks.approvers ?? approvers;
      // Kept before the last request goes out, so that a passkey made at any time after it counts as new.
      if (n < MAX_UNANSWERED) node.store.set(ASKS, JSON.stringify({ from: asks.from, approvers }));
      else if (approvers.every((a) => known.includes(a))) {
        if (asks.stopped !== last.id) node.store.set(ASKS, JSON.stringify({ ...asks, stopped: last.id, approvers: known }));
        return { ok: false, reason: `the owner did not answer ${MAX_UNANSWERED} requests about ${s.host} and is not asked again by itself` };
      } else node.store.set(ASKS, JSON.stringify({ from: last.iat }));
    }
  }
  let id = resume?.id;
  const cancelled = () => changed() || node.store.get(PENDING) !== (id ? binding(id) : pending);
  const r = await approveOnPhone(node, {
    action: { name: "mail.connect", params }, agent: o.agent ?? "agentmbx-cli", ttlMs: o.ttlMs ?? PHONE_TTL_MS,
    resume, cancelled, onCreated: requestId => { id = requestId; node.store.set(PENDING, binding(id)); },
    // Recheck just before spending a yes, in case the link changed during the poll or approver lookup.
    state: () => { if (id && changed()) throw new Error(stale.reason); return null; },
  }, (a) => {
    if (a.name !== "mail.connect" || a.params.device !== name || a.params.sender_host !== s.host || a.params.sender_key !== params.sender_key)
      throw new Error("the approval is for another computer or sender");
    const sender: NexusSender = { host: a.params.sender_host, pubkey: Buffer.from(a.params.sender_key, "base64url").toString("base64") };
    return node.store.tx(() => {
      if (cancelled()) return null;
      removeNexusSender(node, "replaced");
      node.store.db.prepare("DELETE FROM kv WHERE k IN (?,?)").run(OFF, PENDING);
      node.store.set(ADMITTED, JSON.stringify(sender));
      rememberNexusMail(node, link, sender, relay);
      node.store.audit("nexus.sender.admitted", { host: sender.host, key: fingerprint(sender.pubkey), enrolment: link.enrolment_id });
      return sender;
    });
  }, deps);
  if (r.ok) return r.value ? { ok: true, sender: r.value, already: false } : stale;
  if (nexusSenderAdmitted(node, s.host, s.pubkey)) return { ok: true, sender: s, already: true };
  // Another poller may have spent the answer and still be admitting the sender.
  if (id && node.store.db.prepare("SELECT 1 FROM owner_approvals WHERE id=? AND status='used'").get(id)) return r;
  // A 404 on restart means the original upload never reached Nexus. A 400 only counts on the initial request.
  const invalidated = changed(), updating = !resume && /^Nexus answered HTTP (400|404)$/.test(r.reason);
  if (id && (updating || r.reason === "Nexus answered HTTP 404" || invalidated)) markUnsent(id);
  if (id) node.store.db.prepare("DELETE FROM kv WHERE k=? AND v=?").run(PENDING, binding(id));
  const reason = invalidated ? stale.reason : updating ? NEXUS_UPDATING : r.reason;
  node.store.audit("nexus.sender.not_admitted", { host: s.host, key: fingerprint(s.pubkey), reason });
  return { ok: false, reason };
}
