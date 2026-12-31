// T16034 (cleocode), spec owner-approval-v1: one owner approval, asked by this host, answered on the owner's phone.
// This host creates and signs the request, and acts only on an answer it verifies itself. Nexus only carries both.
// Whatever is wrong, missing or late changes nothing.
import { createHash, createPublicKey, verify } from "node:crypto";
import { z } from "zod";
import { canonical, fingerprint, sha256, signData, ulid } from "./crypto.ts";
import type { Store } from "./store.ts";

export const APPROVAL_MAX_TTL_MS = 24 * 3_600_000;
const ULID = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/);
const NAME = z.string().regex(/^[a-z0-9][a-z0-9-]{1,39}$/); // plain names only: they are shown to the owner
const KEY = z.string().regex(/^[A-Za-z0-9_-]{43}$/); // 32 bytes, base64url without padding
const HASH = z.string().regex(/^[0-9a-f]{64}$/);
const B64U = z.string().regex(/^[A-Za-z0-9_-]+$/).max(8192);
const TIME = z.string().regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
/** The host name Cleo Nexus sends mail under for one organization: nexus-<organization>. */
export const NEXUS_HOST_RE = /^nexus-[a-z0-9][a-z0-9-]{0,79}$/;
const NEXUS_HOST = z.string().regex(NEXUS_HOST_RE);

/** The actions AgentMBX carries out. CLEO and Nexus own the others; an unknown name or parameter is refused. */
const PresenceParams = z.object({
  device: NAME, organization_id: z.uuid(), owner_id: z.uuid(), device_id: z.uuid(), enrolment_id: z.uuid(),
  host_key: z.string().regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/),
  expected_epoch: z.int().min(0).max(2147483646), key_epoch: z.int().min(1).max(2147483647),
}).strict();
const Action = z.discriminatedUnion("name", [
  z.object({ name: z.literal("session-presence.bind"), params: PresenceParams }).strict(),
  z.object({ name: z.literal("session-presence.disable"), params: PresenceParams }).strict(),
  z.object({ name: z.literal("device.add"), params: z.object({ device: NAME, device_key: KEY }).strict() }).strict(),
  z.object({ name: z.literal("account-key.takeover"), params: z.object({ old_key: KEY, new_key: KEY }).strict() }).strict(),
  // T1141: one yes per computer lets the organization's Cleo Nexus sender write to the agents on it and wake them.
  z.object({ name: z.literal("mail.connect"), params: z.object({ device: NAME, sender_host: NEXUS_HOST, sender_key: KEY }).strict() }).strict(),
]);
export type ApprovalAction = z.infer<typeof Action>;
type SessionPresenceAction = Extract<ApprovalAction, {name: "session-presence.bind" | "session-presence.disable"}>;
export function isSessionPresenceAction(action: ApprovalAction): action is SessionPresenceAction {
  return action.name === "session-presence.bind" || action.name === "session-presence.disable";
}
export function sessionPresenceApprovalState(action: SessionPresenceAction): string {
  const { key_epoch: _next, ...previous } = action.params;
  return sha256(canonical({ ...previous, enabled: action.name === "session-presence.disable" }));
}

const Request = z.object({
  v: z.literal(1), type: z.literal("owner-approval-request"), id: ULID, owner_key: KEY, action: Action, summary: z.string().min(1).max(240),
  requester: z.object({ agent: NAME, host: NAME }).strict(), executor_key: KEY,
  scope: z.object({ project: z.string().min(1).max(200).nullable(), device: NAME.nullable() }).strict(),
  state: HASH.nullable(), iat: TIME, exp: TIME,
}).strict().refine((r) => r.action.name === "mail.connect"
  // mail.connect is about the computer that asks and replaces nothing; only its sentence may pass 200 characters
  ? r.scope.project === null && r.state === null && r.action.params.device === r.scope.device && r.scope.device === r.requester.host
  : r.summary.length <= 200 && (!isSessionPresenceAction(r.action) ||
    (r.scope.project === null && r.state !== null && r.action.params.device === r.scope.device &&
      r.scope.device === r.requester.host && r.executor_key === r.action.params.host_key &&
      r.action.params.key_epoch === r.action.params.expected_epoch + 1 &&
      (r.action.name === "session-presence.bind" ? r.action.params.key_epoch < 2147483647 : r.action.params.expected_epoch > 0))));
export type ApprovalRequest = z.infer<typeof Request>;

const Answer = z.object({
  v: z.literal(1), type: z.literal("owner-approval-answer"), request: ULID, request_hash: HASH, decision: z.enum(["approve", "deny"]),
  approver: z.string().min(1).max(200), rp_nonce: KEY,
}).strict();
/** A passkey (WebAuthn) assertion over the answer; every binary field is the authenticator's own bytes, base64url. */
const Signed = z.object({ answer: Answer, raw_id: B64U, authenticator_data: B64U, client_data_json: B64U, signature: B64U }).strict();
export type SignedAnswer = z.infer<typeof Signed>;

/** One approver from the owner's synced policy. public_key: P-256 SPKI DER, base64url. */
export interface Approver { id: string; credential_id: string; public_key: string; revoked: boolean }

export const toB64u = (key: string): string => Buffer.from(key, "base64").toString("base64url");
const digest = (value: unknown): Buffer => createHash("sha256").update(canonical(value)).digest();
export const requestHash = (r: ApprovalRequest): string => sha256(canonical(r));
/** What the passkey signs as its challenge. */
export const answerChallenge = (a: z.infer<typeof Answer>): string => digest(a).toString("base64url");

/** The one sentence the owner reads. The phone and this host both build it from the action, so nobody can supply another. */
export function approvalSummary(a: ApprovalAction): string {
  const fp = (key: string): string => fingerprint(Buffer.from(key, "base64url").toString("base64"));
  if (isSessionPresenceAction(a)) {
    const verb = a.name === "session-presence.bind" ? "Allow" : "Stop";
    return `${verb} signed agent session status on ${a.params.device} (${fp(a.params.host_key)}), generation ${a.params.key_epoch}. No mail, wake or task permissions.`;
  }
  return a.name === "device.add" ? `Add the device ${a.params.device} (${fp(a.params.device_key)}) to your account.`
    : a.name === "mail.connect" ? `Let the agents of everyone in this organization write to agents on ${a.params.device} and wake them. Sender: ${a.params.sender_host} (${fp(a.params.sender_key)}).`
    : `Replace your account key ${fp(a.params.old_key)} with ${fp(a.params.new_key)}.`;
}

export interface ApprovalInput {
  action: ApprovalAction; requester: ApprovalRequest["requester"]; ownerKey: string; executor: { publicKey: string; privateKey: string };
  project?: string | null; state?: string | null; ttlMs?: number; now?: number;
}
/** Create, sign and keep a request. ownerKey and executor keys are this host's usual base64 keys. */
export function createApproval(store: Store, o: ApprovalInput): { request: ApprovalRequest; sig: string } {
  const now = o.now ?? Date.now(), ttl = o.ttlMs ?? APPROVAL_MAX_TTL_MS;
  if (!(ttl > 0 && ttl <= APPROVAL_MAX_TTL_MS)) throw new Error("an approval request lasts at most 24 hours");
  if (o.action.name === "account-key.takeover" && !o.state) throw new Error("a request that replaces something names what it replaces (state)");
  if (isSessionPresenceAction(o.action) && o.state !== sessionPresenceApprovalState(o.action)) throw new Error("session status consent must name the exact previous binding");
  const request = Request.parse({
    v: 1, type: "owner-approval-request", id: ulid(now), owner_key: toB64u(o.ownerKey), action: o.action, summary: approvalSummary(Action.parse(o.action)),
    requester: o.requester, executor_key: toB64u(o.executor.publicKey), scope: { project: o.project ?? null, device: "device" in o.action.params ? o.action.params.device : null }, state: o.state ?? null,
    iat: new Date(now).toISOString(), exp: new Date(now + ttl).toISOString(),
  });
  const hash = requestHash(request);
  store.db.prepare("INSERT INTO owner_approvals (id, request, hash, status, at) VALUES (?,?,?,'pending',?)").run(request.id, canonical(request), hash, request.iat);
  store.audit("approval.requested", { id: request.id, action: request.action.name, requester: request.requester });
  return { request, sig: toB64u(signData(o.executor.privateKey, Buffer.from(hash, "hex"))) };
}

/** Why a passkey assertion does not prove this answer, or null. site: the Nexus app's exact origin and its passkey site ID. */
export function assertionProblem(s: SignedAnswer, approver: Approver, site: { origin: string; rpId: string }): string | null {
  if (s.raw_id !== approver.credential_id) return "wrong passkey";
  const clientData = Buffer.from(s.client_data_json, "base64url"), authData = Buffer.from(s.authenticator_data, "base64url");
  let c: { type?: unknown; challenge?: unknown; origin?: unknown; crossOrigin?: unknown };
  try { c = JSON.parse(clientData.toString("utf8")) as typeof c; } catch { return "unreadable client data"; }
  if (c?.type !== "webauthn.get") return "not a passkey sign-in";
  if (c.challenge !== answerChallenge(s.answer)) return "signed something else";
  if (c.origin !== site.origin || (c.crossOrigin !== undefined && c.crossOrigin !== false)) return "wrong site";
  if (authData.length < 37 || !authData.subarray(0, 32).equals(createHash("sha256").update(site.rpId).digest())) return "wrong site";
  if ((authData[32]! & 0x05) !== 0x05) return "the owner was not verified on the phone"; // user present 0x01 and user verified 0x04
  try {
    const key = createPublicKey({ key: Buffer.from(approver.public_key, "base64url"), format: "der", type: "spki" });
    if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") return "unsupported passkey";
    const signed = Buffer.concat([authData, createHash("sha256").update(clientData).digest()]);
    return verify("sha256", signed, key, Buffer.from(s.signature, "base64url")) ? null : "bad signature";
  } catch { return "bad signature"; }
}

export interface ApprovalContext {
  ownerKey: string; executorKey: string; site: { origin: string; rpId: string };
  /** Syncs the owner's policy now and returns its approvers. It must throw when the sync fails: an older copy is no fallback. */
  approvers: () => Promise<Approver[]>;
  /** SHA-256 of what the action replaces, read now; null when it replaces nothing. */
  state?: () => string | null;
  now?: () => number;
}
export type ApprovalResult<T> = { ok: true; value: T } | { ok: false; reason: string };

/** Check an answer and, only if everything holds, spend the approval and run the action once. */
export async function applyApproval<T>(store: Store, raw: unknown, ctx: ApprovalContext, act: (a: ApprovalAction) => T | Promise<T>): Promise<ApprovalResult<T>> {
  const now = ctx.now ?? Date.now;
  let id: string | null = null;
  const no = (reason: string): { ok: false; reason: string } => { store.audit("approval.refused", { id, reason }); return { ok: false, reason }; };
  const parsed = Signed.safeParse(raw);
  if (!parsed.success) return no("malformed answer");
  const s = parsed.data, a = s.answer;
  id = a.request;
  const row = store.db.prepare("SELECT request, hash, status FROM owner_approvals WHERE id=?").get(a.request) as { request: string; hash: string; status: string } | undefined;
  if (!row) return no("not a request of this host");
  if (row.status !== "pending") return no(`already ${row.status}`);
  let r: ApprovalRequest;
  try { r = Request.parse(JSON.parse(row.request)); } catch { return no("the kept request was altered"); }
  if (r.id !== a.request || requestHash(r) !== row.hash) return no("the kept request was altered");
  if (a.request_hash !== row.hash) return no("answers a different request");
  if (r.executor_key !== toB64u(ctx.executorKey) || r.owner_key !== toB64u(ctx.ownerKey)) return no("made for another host or owner");
  if (r.summary !== approvalSummary(r.action)) return no("the summary does not match the action");
  let approver: Approver | undefined;
  try { approver = (await ctx.approvers()).find((x) => x.id === a.approver); } catch { return no("the owner's policy could not be synced"); }
  if (!approver || approver.revoked) return no("not a current approver");
  const problem = assertionProblem(s, approver, ctx.site);
  if (problem) return no(problem);
  // From here to the claim nothing awaits, so expiry, state and single use are decided together. The claim also needs the
  // very bytes checked above: another process may have changed the row while the policy was syncing.
  const by = approver.id, proof = { id: r.id, action: r.action.name, approver: by, decision: a.decision, answer: digest(a).toString("hex") };
  const take = (status: "used" | "denied"): boolean =>
    store.db.prepare("UPDATE owner_approvals SET status=?, approver=?, at=? WHERE id=? AND status='pending' AND request=? AND hash=?")
      .run(status, by, new Date(now()).toISOString(), r.id, row.request, row.hash).changes === 1;
  if (a.decision === "approve") {
    let state: string | null;
    try { state = ctx.state?.() ?? null; } catch { return no("what it would replace could not be read"); }
    if (state !== r.state) return no("what it would replace has changed");
  }
  if (!(now() < Date.parse(r.exp))) return no("expired"); // last, because reading the state can take time
  if (!take(a.decision === "deny" ? "denied" : "used")) return no("already answered or altered");
  if (a.decision === "deny") { store.audit("approval.denied", proof); return { ok: false, reason: "denied by the owner" }; }
  store.audit("approval.used", proof);
  try {
    const value = await act(r.action);
    store.audit("approval.done", { id: r.id, action: r.action.name });
    return { ok: true, value };
  } catch (e) { // the approval is spent: a new request is needed
    store.audit("approval.failed", { id: r.id, action: r.action.name, error: String((e as Error)?.message ?? e).slice(0, 200) });
    throw e;
  }
}
