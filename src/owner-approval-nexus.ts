// T16034 (cleocode): carry an owner approval over CLEO Nexus. This host posts its signed request, waits, and checks the
// phone's answer itself (owner-approval.ts). It uses the link this host already has; there is no other setup.
// Nexus cannot sign for a phone, and anything unexpected from it ends in "nothing changed". It is trusted for one thing: the
// list of approvers. Whoever controls the owner's account (or Nexus) can add a phone of their own.
import { z } from "zod";
import { applyApproval, createApproval, requestHash, toB64u, type ApprovalAction, type ApprovalContext, type ApprovalInput, type ApprovalResult, type Approver } from "./owner-approval.ts";
import { readNexusLink, signHostRequest, type NexusLink } from "./nexus-presence.ts";
import type { MbxNode } from "./node.ts";
import type { NexusDeps } from "./nexus-types.ts";
export type { NexusDeps } from "./nexus-types.ts";

const APPROVALS = "/v1/host/owner-approvals", APPROVERS = "/v1/host/owner-authenticators";
const MAX_BODY = 256 * 1024, POLL_MS = 3_000;
type Site = ApprovalContext["site"];
/** The app and passkey site for each Nexus this host may be linked to. Never taken from a response. */
const SITES: Record<string, Site> = {
  "https://api.cleocode.dev": { origin: "https://cleocode.dev", rpId: "cleocode.dev" },
  "https://api.staging.cleocode.dev": { origin: "https://staging.cleocode.dev", rpId: "staging.cleocode.dev" },
};

const TEXT = z.string().min(1).max(4096);
const Policy = z.object({ account_id: TEXT, origin: TEXT.optional(), rp_id: TEXT.optional(),
  approvers: z.array(z.object({ id: TEXT, raw_id: TEXT, public_key_spki: TEXT })).max(100) });
const Status = z.object({ account_id: TEXT, id: TEXT, request_hash: TEXT, status: z.enum(["pending", "approved", "denied", "expired", "cancelled"]), proof: z.unknown() });
const Proof = z.object({ answer: z.object({ request: TEXT, request_hash: TEXT, decision: TEXT }) });

/** The response body, given up as soon as it is larger than the limit. */
async function bodyOf(res: Response, limit = MAX_BODY): Promise<string> {
  const parts: Uint8Array[] = [];
  let size = 0;
  if (res.body) for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
    if ((size += part.length) > limit) throw new Error("Nexus sent too much");
    parts.push(part);
  }
  return Buffer.concat(parts).toString("utf8");
}

/** One host-signed call, body included, that never outlives `until`. Throws on anything but a 2xx answer with data. */
export async function call(node: MbxNode, link: NexusLink, method: "GET" | "POST", target: string, body: unknown, until: number, deps: NexusDeps): Promise<unknown> {
  const left = until - (deps.now ?? Date.now)();
  if (!(left > 0)) throw new Error("expired");
  const res = await (deps.fetch ?? fetch)(link.api_url + target, {
    method, redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(Math.ceil(Math.min(10_000, left))),
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...signHostRequest(node.key, { enrolmentId: link.enrolment_id, method, target, nowMs: Date.now() }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (res.status < 200 || res.status >= 300) {
    let reason: string | undefined;
    try {
      const value: unknown = JSON.parse(await bodyOf(res, 16 * 1024))?.error?.details?.reason;
      if (typeof value === "string" && /^[a-z0-9-]{1,64}$/.test(value)) reason = value;
    } catch { /* Only a bounded Nexus reason may accompany the status. */ }
    throw Object.assign(new Error(`Nexus answered HTTP ${res.status}`), { status: res.status, reason });
  }
  return (JSON.parse(await bodyOf(res)) as { data?: unknown }).data;
}

/** The account this enrolment belongs to, kept from its first answer. Another account later is refused until the host is enrolled again. */
function sameAccount(node: MbxNode, link: NexusLink, account: string): void {
  const k = `nexus.approval.account:${link.enrolment_id}`, kept = node.store.get(k);
  if (kept === undefined) node.store.set(k, account);
  else if (kept !== account) throw new Error("Nexus answered for another account");
}

/** The owner's current approvers, read now. Throws when that fails; there is no cached copy. */
export async function nexusApprovers(node: MbxNode, link: NexusLink, site: Site, until: number, deps: NexusDeps = {}): Promise<Approver[]> {
  const p = Policy.parse(await call(node, link, "GET", APPROVERS, undefined, until, deps));
  sameAccount(node, link, p.account_id);
  if ((p.origin ?? site.origin) !== site.origin || (p.rp_id ?? site.rpId) !== site.rpId) throw new Error("Nexus named another site");
  return p.approvers.map((a) => ({ id: a.id, credential_id: a.raw_id, public_key: a.public_key_spki, revoked: false }));
}

/** The ids of the passkeys that may answer now. Throws when they cannot be read. */
export async function approverIds(node: MbxNode, link: NexusLink, deps: NexusDeps = {}): Promise<string[]> {
  const site = (deps.sites ?? SITES)[link.api_url];
  if (!site) throw new Error("this computer is not signed in to CLEO");
  return (await nexusApprovers(node, link, site, (deps.now ?? Date.now)() + 30_000, deps)).map((a) => a.id);
}

/** A caller that keeps a pending request may resume polling it without uploading it again. */
export type PhoneApproval = Pick<ApprovalInput, "action" | "project" | "ttlMs"> & {
  agent: string; state?: () => string | null;
  resume?: { id: string; exp: string; hash: string; owner_key?: string };
  onCreated?: (id: string) => void;
  cancelled?: () => boolean;
};

/** Ask the owner's phone and, on a valid approval, run the action once. Returns when it is answered or expired. */
export async function approveOnPhone<T>(node: MbxNode, o: PhoneApproval, act: (a: ApprovalAction) => T | Promise<T>, deps: NexusDeps = {}): Promise<ApprovalResult<T>> {
  const link = readNexusLink(node.home), site = link && (deps.sites ?? SITES)[link.api_url];
  // T1176: connecting mail uses no owner signature, only the passkey of a phone. A computer without an owner key names its own.
  // Such a request stays good when an owner key is made while it waits.
  const mail = o.action.name === "mail.connect", ownNamed = mail && o.resume?.owner_key === toB64u(node.key.publicKey);
  const ownerKey = (ownNamed ? null : node.ownerPub) ?? (mail ? node.key.publicKey : null);
  if (!link || !site) return { ok: false, reason: "this computer is not signed in to CLEO" };
  if (!ownerKey) return { ok: false, reason: "this computer has no owner" };
  const now = deps.now ?? Date.now, sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => { setTimeout(r, ms); }));
  const approval = o.resume ? { ...o.resume, signed: null } : node.store.tx(() => {
    if (o.cancelled?.()) return null; // another process may have asked while we waited for the write lock
    const signed = createApproval(node.store, { action: o.action, project: o.project, ttlMs: o.ttlMs, requester: { agent: o.agent, host: o.action.name === "mail.connect" ? o.action.params.device : node.host }, state: o.state?.() ?? null, ownerKey, executor: node.key, now: now() });
    const { id, exp } = signed.request;
    o.onCreated?.(id);
    return { id, exp, hash: requestHash(signed.request), signed };
  });
  if (!approval) return { ok: false, reason: "cancelled" };
  const { id, exp, hash } = approval, until = Date.parse(exp);
  let upload = approval.signed;
  for (; now() < until; await sleep(Math.max(0, Math.min(POLL_MS, until - now())))) {
    if (o.cancelled?.()) return { ok: false, reason: "cancelled" };
    let s: z.infer<typeof Status>;
    try {
      // The same signed bytes each time: Nexus keeps one record and sends one push per request ID.
      if (upload) { await call(node, link, "POST", APPROVALS, upload, until, deps); upload = null; }
      s = Status.parse(await call(node, link, "GET", `${APPROVALS}/${encodeURIComponent(id)}`, undefined, until, deps));
      sameAccount(node, link, s.account_id);
      if (s.id !== id || s.request_hash !== hash) throw new Error("Nexus answered for another request");
    } catch (e) {
      const status = (e as { status?: number }).status;
      if (status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429) return { ok: false, reason: (e as Error).message };
      continue; // offline, busy or unreadable: ask again until the request expires
    }
    if (s.status === "pending") continue;
    // A no that cannot be checked changes nothing either, but it is kept as a no: the owner is not asked again by itself.
    const end = (reason: string): { ok: false; reason: string } => {
      if (s.status === "denied") node.store.db.prepare("UPDATE owner_approvals SET status='denied' WHERE id=? AND status='pending'").run(id);
      return { ok: false, reason };
    };
    if (s.status === "cancelled" || s.status === "expired" || !s.proof) return end(s.status === "approved" ? "Nexus sent no proof of the approval" : s.status);
    // What Nexus says and what the phone signed must be about this request and agree. applyApproval checks the signature.
    const a = Proof.safeParse(s.proof).data?.answer;
    if (!a || a.request !== id || a.request_hash !== hash || a.decision !== (s.status === "approved" ? "approve" : "deny")) return end("the answer does not match the request");
    const r = await applyApproval(node.store, s.proof, { ownerKey, executorKey: node.key.publicKey, site, state: o.state, now, approvers: () => nexusApprovers(node, link, site, until, deps) }, act);
    return r.ok ? r : end(r.reason);
  }
  return { ok: false, reason: "expired" };
}

/** Exact current enrollment identity supplied by the signed-in CLEO device, never inferred from a name. */
export interface SessionPresenceExpectedIdentity {
  organization_id: string;
  owner_id: string;
  device_id: string;
  /** Previously observed/approved generation, if one is already known. It must never go backwards. */
  minimum_epoch: number;
}
const Candidate = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("eligible"), api_url: z.string().url(), organization_id: z.uuid(), owner_id: z.uuid(),
    device_id: z.uuid(), enrolment_id: z.uuid(), host_name: z.string().regex(/^[a-z0-9][a-z0-9-]{1,39}$/),
    host_key: z.string().regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/),
    key_epoch: z.int().min(0).max(2147483647), enabled: z.boolean(), can_bind: z.boolean(), can_disable: z.boolean(),
    observed_at: z.iso.datetime({precision:3}), expires_at: z.iso.datetime({precision:3}),
  }).strict(),
  z.object({ status: z.literal("unknown"), reason: z.literal("signed-host-required") }).strict(),
  z.object({ status: z.literal("invalid"), reason: z.enum(["owner-device-binding-invalid","unsupported-host-identity","binding-generation-exhausted"]) }).strict(),
  z.object({ status: z.literal("ambiguous"), reason: z.literal("duplicate-host-or-device") }).strict(),
  z.object({ status: z.literal("mixed"), reason: z.literal("binding-identity-changed") }).strict(),
]);
export type SessionPresenceConsentCandidate = z.infer<typeof Candidate> |
  { status: "unknown"; reason: "unlinked" | "unavailable" | "identity-mismatch" | "stale-generation-or-time" };

/** Signed read-only discovery. No state or approval is written; eligibility is not a grant or proof of a live session.
 * The enrolling CLEO account must provide its current exact owner/org/device IDs; a remote response cannot choose them.
 */
export async function sessionPresenceConsentCandidate(node: MbxNode, expected: SessionPresenceExpectedIdentity, deps: NexusDeps = {}): Promise<SessionPresenceConsentCandidate> {
  const link = readNexusLink(node.home);
  if (!link || !(deps.sites ?? SITES)[link.api_url]) return { status:"unknown", reason:"unlinked" };
  const now = deps.now ?? Date.now;
  try {
    const value = Candidate.parse(await call(node, link, "GET", `/v1/host/enrolments/${link.enrolment_id}/session-presence-consent`, undefined, now()+10_000, deps));
    if (value.status !== "eligible") return value;
    const keptOwner = node.store.get(`nexus.approval.account:${link.enrolment_id}`);
    const current = readNexusLink(node.home);
    if (!current || current.enrolment_id !== link.enrolment_id || current.api_url !== link.api_url ||
        value.enrolment_id !== current.enrolment_id || value.api_url !== current.api_url ||
        value.host_name !== node.host.toLowerCase() || value.host_key !== toB64u(node.key.publicKey) ||
        value.organization_id !== expected.organization_id || value.owner_id !== expected.owner_id ||
        value.device_id !== expected.device_id || (keptOwner !== undefined && keptOwner !== value.owner_id))
      return { status:"unknown", reason:"identity-mismatch" };
    const observed = Date.parse(value.observed_at), expires = Date.parse(value.expires_at), at = now();
    if (!Number.isSafeInteger(expected.minimum_epoch) || expected.minimum_epoch < 0 || value.key_epoch < expected.minimum_epoch ||
        (value.enabled && (value.key_epoch === 0 || value.key_epoch === 2147483647)) || value.can_disable !== value.enabled || (value.can_bind && (value.enabled || value.key_epoch >= 2147483646)) ||
        !(observed <= at+3000 && expires > at && expires > observed && expires-observed <= 30_000))
      return { status:"unknown", reason:"stale-generation-or-time" };
    return value;
  } catch { return { status:"unknown", reason:"unavailable" }; }
}
