/**
 * Inert verification of an explicit passkey owner-question choice. No daemon
 * route, PWA endpoint, generic owner approval, mailbox send or task mutation
 * calls this module yet. T14459 / T16034 (partial).
 */
import { createHash, createPublicKey, verify } from "node:crypto";
import { canonical, sha256, verifyData } from "./crypto.ts";
import {
  CHOICE_POLICY_MAX_AGE_MS, ownerQuestionCurrentPolicy, preparedOwnerQuestion, preparedOwnerQuestionBytes,
  portableOwnerQuestionChoice, type PreparedOwnerQuestion,
  type PortableOwnerQuestionChoice, type OwnerQuestionCurrentPolicy,
} from "./owner-question-choice-wire.ts";

/**
 * Supplied ONLY by a future authenticated local resolver: current CLEO root
 * enrollment, exact immutable enrollment/account/device and saved pending
 * request, plus freshly authenticated and pinned current policy. It must not
 * be built from the portable proof, agent text or an untrusted RPC caller.
 * The current Nexus approver-list endpoint alone does not certify this link
 * or its approver certificates; no live adapter is provided here.
 */
export interface TrustedQuestionChoiceContext {
  projectOwnerKey: string;
  mbxOwnerKey: string;
  projectId: string;
  accountId: string;
  enrolmentId: string;
  deviceId: string;
  host: string;
  executorKey: string;
  linkId: string;
  linkGeneration: number;
  /** Current local prepared D-record snapshot, not the wire snapshot. */
  prepared: PreparedOwnerQuestion;
  pending: { status: "pending" | "consumed" | "cancelled"; requestHash: string; rpNonce: string };
  /** Trusted configured Nexus site, never inferred from clientDataJSON. */
  site: { origin: string; rpId: string };
  /** Host-attested fresh authenticated policy read; no raw untrusted JSON/offline fallback. */
  policy: OwnerQuestionCurrentPolicy;
  now: number;
}

type ChoiceFailure = { ok: false; reason: string };
export type VerifiedQuestionChoice = {
  ok: true;
  /** This is evidence only; caller MUST atomically consume pending request with the actual ledger write. */
  authority: "certified-online-host-attested";
  /** Current policy must be checked again at the consequential consume boundary. */
  requiresCurrentRevocationCheckAtConsume: true;
  requiresAtomicConsume: true;
  kind: "choose" | "decline";
  requestId: string;
  requestHash: string;
  preparedHash: string;
  option: string | null;
  note: string | null;
  answeredAt: number;
  verifiedAt: number;
  approverId: string;
  linkId: string;
  certificateId: string;
};
const fail = (reason: string): ChoiceFailure => ({ ok: false, reason });

/** Existing T16034 canonical-hash signing convention, distinct signed object types. */
export const questionChoiceHash = (value: unknown): string => sha256(canonical(value));
export const questionChoiceChallenge = (value: unknown): string =>
  Buffer.from(questionChoiceHash(value), "hex").toString("base64url");

function canonicalBinary(value: string): Buffer | null {
  try {
    const bytes = Buffer.from(value, "base64url");
    return bytes.length && bytes.toString("base64url") === value ? bytes : null;
  } catch { return null; }
}
function ownerSignature(key: string, payload: unknown, sig: string): boolean {
  const pub = canonicalBinary(key), signature = canonicalBinary(sig);
  return !!pub && pub.length === 32 && !!signature && signature.length === 64 &&
    verifyData(pub.toString("base64"), Buffer.from(questionChoiceHash(payload), "hex"), signature.toString("base64"));
}

/** Match the existing configured T16034 sites; never choose origin/RP from the response. */
function knownSite(site: TrustedQuestionChoiceContext["site"]): boolean {
  return (site.origin === "https://cleocode.dev" && site.rpId === "cleocode.dev") ||
    (site.origin === "https://staging.cleocode.dev" && site.rpId === "staging.cleocode.dev");
}

function assertionProblem(p: PortableOwnerQuestionChoice, site: TrustedQuestionChoiceContext["site"]): string | null {
  const s = p.assertion, cert = p.approver.body;
  if (s.raw_id !== cert.credential_id || !canonicalBinary(s.raw_id)) return "wrong passkey";
  const clientData = canonicalBinary(s.client_data_json), authData = canonicalBinary(s.authenticator_data),
    signature = canonicalBinary(s.signature), spki = canonicalBinary(cert.public_key_spki);
  if (!clientData || !authData || !signature || !spki) return "invalid passkey encoding";
  let c: { type?: unknown; challenge?: unknown; origin?: unknown; crossOrigin?: unknown };
  try { c = JSON.parse(clientData.toString("utf8")) as typeof c; } catch { return "unreadable client data"; }
  if (c?.type !== "webauthn.get" || c.challenge !== questionChoiceChallenge(s.answer)) return "signed something else";
  if (!knownSite(site) || c.origin !== site.origin || (c.crossOrigin !== undefined && c.crossOrigin !== false)) return "wrong site";
  if (authData.length < 37 || !authData.subarray(0,32).equals(createHash("sha256").update(site.rpId).digest())) return "wrong site";
  if ((authData[32]! & 0x05) !== 0x05) return "owner not present and verified";
  try {
    const key = createPublicKey({ key: spki, format: "der", type: "spki" });
    if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") return "unsupported passkey";
    const signed = Buffer.concat([authData, createHash("sha256").update(clientData).digest()]);
    return verify("sha256", signed, key, signature) ? null : "bad passkey signature";
  } catch { return "bad passkey signature"; }
}

/**
 * Pure evidence check. A portable proof is NEVER self-authorizing offline:
 * both independently owner-root-signed certificates and fresh current online
 * policy/revocation state are required. No generic approve/deny is accepted.
 */
export function verifyOwnerQuestionChoice(raw: unknown, ctx: TrustedQuestionChoiceContext): VerifiedQuestionChoice | ChoiceFailure {
  try {
    const parsed = portableOwnerQuestionChoice.safeParse(raw), current = preparedOwnerQuestion.safeParse(ctx.prepared);
    if (!parsed.success || !current.success) return fail("malformed choice proof or current prepared question");
    if (ctx.pending.status !== "pending") return fail("no current unused prepared request");
    if (!Number.isSafeInteger(ctx.now) || !knownSite(ctx.site)) return fail("invalid trusted time or site");
    const p = parsed.data, l = p.link.body, cert = p.approver.body, r = p.signed_request.request, a = p.assertion.answer;
    if (l.id !== ctx.linkId || l.generation !== ctx.linkGeneration ||
      l.account_id !== ctx.accountId || l.project_id !== ctx.projectId ||
      l.project_owner_key !== ctx.projectOwnerKey || l.mbx_owner_key !== ctx.mbxOwnerKey ||
      l.enrolment_id !== ctx.enrolmentId || l.device_id !== ctx.deviceId ||
      l.executor_key !== ctx.executorKey || l.host !== ctx.host ||
      l.issued_at > ctx.now || l.expires_at <= ctx.now ||
      !ownerSignature(ctx.projectOwnerKey, l, p.link.signature))
      return fail("untrusted, changed or expired project-owner enrollment link");
    const linkHash = questionChoiceHash(p.link);
    const parsedPolicy = ownerQuestionCurrentPolicy.safeParse(ctx.policy);
    if (!parsedPolicy.success) return fail("malformed or unavailable host-attested current policy");
    const policy = parsedPolicy.data.body;
    if (policy.fetched_at > ctx.now || ctx.now - policy.fetched_at > CHOICE_POLICY_MAX_AGE_MS ||
      policy.expires_at <= ctx.now || policy.expires_at > l.expires_at ||
      !policy.link_active || policy.account_id !== ctx.accountId ||
      policy.project_id !== ctx.projectId || policy.enrolment_id !== ctx.enrolmentId ||
      policy.device_id !== ctx.deviceId || policy.executor_key !== ctx.executorKey ||
      policy.host !== ctx.host || policy.link_id !== ctx.linkId ||
      policy.link_generation !== ctx.linkGeneration || policy.link_hash !== linkHash ||
      policy.request_hash !== ctx.pending.requestHash || policy.rp_nonce !== ctx.pending.rpNonce ||
      !ownerSignature(ctx.executorKey, policy, parsedPolicy.data.signature))
      return fail("host-attested current policy untrusted, stale, mismatched or revoked");
    if (cert.link_id !== l.id || cert.link_generation !== l.generation ||
      cert.account_id !== l.account_id || cert.project_id !== l.project_id ||
      cert.issued_at < l.issued_at || cert.issued_at > ctx.now ||
      cert.expires_at > l.expires_at || cert.expires_at <= ctx.now ||
      !ownerSignature(ctx.projectOwnerKey, cert, p.approver.signature))
      return fail("untrusted or expired owner-certified approver");
    const certificateHash = questionChoiceHash(p.approver);
    if (!Array.isArray(policy.approvers) || policy.approvers.length > 100) return fail("invalid current approver policy");
    const approvers = policy.approvers.filter((entry) => entry.id === cert.approver_id);
    if (approvers.length !== 1 || approvers[0]!.revoked !== false ||
      approvers[0]!.credential_id !== cert.credential_id ||
      approvers[0]!.public_key_spki !== cert.public_key_spki ||
      approvers[0]!.certificate_id !== cert.id ||
      approvers[0]!.certificate_hash !== certificateHash)
      return fail("approver not uniquely current under the certified policy");
    const requestHash = questionChoiceHash(r), preparedHash = sha256(preparedOwnerQuestionBytes(current.data));
    if (r.link_id !== l.id || r.link_generation !== l.generation || r.link_hash !== linkHash ||
      r.account_id !== l.account_id || r.project_id !== l.project_id ||
      r.enrolment_id !== l.enrolment_id || r.device_id !== l.device_id ||
      r.executor_key !== l.executor_key || r.host !== l.host ||
      r.issued_at < l.issued_at || r.issued_at > ctx.now || policy.fetched_at < r.issued_at ||
      r.expires_at > l.expires_at || r.expires_at <= ctx.now ||
      r.prepared_hash !== preparedHash || sha256(preparedOwnerQuestionBytes(r.prepared)) !== preparedHash ||
      r.project_id !== current.data.projectId ||
      r.rp_nonce !== ctx.pending.rpNonce || requestHash !== ctx.pending.requestHash ||
      !ownerSignature(ctx.executorKey, r, p.signed_request.signature))
      return fail("not the current exact executor-signed prepared question");
    if (a.request_id !== current.data.id || a.request_hash !== requestHash ||
      a.prepared_hash !== preparedHash || a.rp_nonce !== r.rp_nonce ||
      a.approver_id !== cert.approver_id || a.approver_certificate_id !== cert.id ||
      a.approver_certificate_hash !== certificateHash ||
      a.expires_at !== r.expires_at || a.answered_at < r.issued_at ||
      a.answered_at < cert.issued_at || a.answered_at > ctx.now ||
      (a.decision === "choose" && !current.data.options.some(({label}) => label === a.choice)))
      return fail("not the exact choice of this request and current approver");
    const problem = assertionProblem(p,ctx.site);
    if (problem) return fail(problem);
    return {
      ok: true, authority: "certified-online-host-attested",
      requiresAtomicConsume: true, requiresCurrentRevocationCheckAtConsume: true,
      kind: a.decision, requestId: current.data.id, requestHash, preparedHash,
      option: a.choice, note: a.note, answeredAt: a.answered_at, verifiedAt: ctx.now,
      approverId: cert.approver_id, linkId: l.id, certificateId: cert.id,
    };
  } catch { return fail("choice proof or current authority could not be verified"); }
}
