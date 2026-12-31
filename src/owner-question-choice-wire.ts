/**
 * Inert owner-question chooser wire contract. It is deliberately NOT an
 * owner-approval action/answer and is not advertised by generic approvalKinds.
 * The exact prepared CLEO question and choice are signed; this schema grants
 * no capability, consumes no task/approval, and cannot acknowledge native UI.
 *
 * T14459 / T16034 (partial): paired review and trusted enrollment/policy
 * resolution are required before any transport or PWA route is activated.
 */
import { z } from 'zod';

const DAY = 86400000;
export const CHOICE_REQUEST_MAX_MS = DAY;
export const CHOICE_CERT_MAX_MS = 30 * DAY;
export const CHOICE_POLICY_MAX_AGE_MS = 60_000;

const sha256Hex = z.string().regex(/^[a-f0-9]{64}$/);
const rawEd25519Key = z.string().regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/);
const rawEd25519Signature = z.string().regex(/^[A-Za-z0-9_-]{85}[AQgw]$/);
const base64url = z
  .string()
  .min(1)
  .max(8192)
  .regex(/^[A-Za-z0-9_-]+$/);
const identity = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/);
const host = z.string().regex(/^[a-z0-9][a-z0-9-]{1,39}$/);
const timestamp = z.int().min(0);
const generation = z.int().min(1).max(2147483647);
const label = z
  .string()
  .min(1)
  .max(120)
  .refine(
    (s) =>
      s.trim() === s &&
      Array.from(s).every((c) => {
        const cp = c.codePointAt(0) ?? 0;
        return cp >= 32 && cp !== 127;
      }),
  );
const text = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((s) => s.trim() === s && !s.includes('\0'));
const option = z.strictObject({ label, description: text(2000) });
const bounded = (issuedAt: number, expiresAt: number, max: number) =>
  Number.isSafeInteger(issuedAt) &&
  Number.isSafeInteger(expiresAt) &&
  expiresAt > issuedAt &&
  expiresAt - issuedAt <= max;

/** Exact fixed-order fields already emitted by CLEO #4151. Never normalize them. */
export const preparedOwnerQuestion = z
  .strictObject({
    id: z.uuid(),
    projectId: identity,
    decisionId: z.string().regex(/^D[0-9]{1,24}$/),
    taskId: z.string().regex(/^T[0-9]{1,24}$/),
    sessionId: identity,
    sessionGeneration: z.int().nonnegative(),
    providerId: identity,
    detachedProofHash: sha256Hex,
    question: text(4000),
    recommended: label,
    recordHash: sha256Hex,
    options: z.array(option).min(2).max(4),
    issuedAt: timestamp,
    expiresAt: timestamp,
  })
  .refine(
    (p) =>
      bounded(p.issuedAt, p.expiresAt, CHOICE_REQUEST_MAX_MS) &&
      new Set(p.options.map(({ label }) => label.toLowerCase())).size === p.options.length &&
      p.options.some(({ label }) => label === p.recommended),
  );
export type PreparedOwnerQuestion = z.infer<typeof preparedOwnerQuestion>;

/** Exactly the CLEO ownerQuestionRequestHash preimage, including admission and D-record digest. */
export function preparedOwnerQuestionBytes(p: PreparedOwnerQuestion): string {
  return JSON.stringify([
    'CLEO owner-question receipt v1',
    'request',
    p.id,
    p.projectId,
    p.decisionId,
    p.taskId,
    p.sessionId,
    p.sessionGeneration,
    p.providerId,
    p.detachedProofHash,
    p.question,
    p.recommended,
    p.recordHash,
    p.options.map(({ label, description }) => [label, description]),
    p.issuedAt,
    p.expiresAt,
  ]);
}

/**
 * An explicit project-owner-signed link, installed only by future approved
 * enrollment. No keys are created here; the existing CLEO project root signs.
 * This can be created during account device/project enrollment, not per agent.
 */
export const ownerQuestionLinkBody = z
  .strictObject({
    v: z.literal(1),
    type: z.literal('owner-question-owner-link'),
    permission: z.literal('owner-question.choose'),
    id: z.uuid(),
    generation,
    account_id: z.uuid(),
    project_id: identity,
    project_owner_key: rawEd25519Key,
    mbx_owner_key: rawEd25519Key,
    enrolment_id: z.uuid(),
    device_id: z.uuid(),
    host,
    executor_key: rawEd25519Key,
    issued_at: timestamp,
    expires_at: timestamp,
  })
  .refine((p) => bounded(p.issued_at, p.expires_at, CHOICE_CERT_MAX_MS));
export const ownerQuestionLink = z.strictObject({
  body: ownerQuestionLinkBody,
  signature: rawEd25519Signature,
});

/** Independently owner-root-certified current passkey, specific to this link and exact action. */
export const ownerQuestionApproverBody = z
  .strictObject({
    v: z.literal(1),
    type: z.literal('owner-question-approver-certificate'),
    permission: z.literal('owner-question.choose'),
    id: z.uuid(),
    link_id: z.uuid(),
    link_generation: generation,
    account_id: z.uuid(),
    project_id: identity,
    approver_id: z.uuid(),
    credential_id: base64url,
    public_key_spki: base64url.max(2048),
    issued_at: timestamp,
    expires_at: timestamp,
  })
  .refine((p) => bounded(p.issued_at, p.expires_at, CHOICE_CERT_MAX_MS));
export const ownerQuestionApprover = z.strictObject({
  body: ownerQuestionApproverBody,
  signature: rawEd25519Signature,
});

/** The executor signs the hash of the whole request. No free summary can replace owner-visible choices. */
export const ownerQuestionChoiceRequest = z
  .strictObject({
    v: z.literal(1),
    type: z.literal('owner-question-choice-request'),
    action: z.literal('owner-question.choose'),
    link_id: z.uuid(),
    link_generation: generation,
    link_hash: sha256Hex,
    account_id: z.uuid(),
    project_id: identity,
    enrolment_id: z.uuid(),
    device_id: z.uuid(),
    executor_key: rawEd25519Key,
    host,
    rp_nonce: rawEd25519Key,
    prepared: preparedOwnerQuestion,
    prepared_hash: sha256Hex,
    issued_at: timestamp,
    expires_at: timestamp,
  })
  .refine(
    (r) =>
      r.project_id === r.prepared.projectId &&
      r.issued_at >= r.prepared.issuedAt &&
      r.expires_at <= r.prepared.expiresAt &&
      bounded(r.issued_at, r.expires_at, CHOICE_REQUEST_MAX_MS),
  );
export const signedOwnerQuestionChoiceRequest = z.strictObject({
  request: ownerQuestionChoiceRequest,
  signature: rawEd25519Signature,
});

const choiceCommon = {
  v: z.literal(1),
  type: z.literal('owner-question-choice-answer'),
  request_id: z.uuid(),
  request_hash: sha256Hex,
  prepared_hash: sha256Hex,
  rp_nonce: rawEd25519Key,
  approver_id: z.uuid(),
  approver_certificate_id: z.uuid(),
  approver_certificate_hash: sha256Hex,
  answered_at: timestamp,
  expires_at: timestamp,
};
export const ownerQuestionChoiceAnswer = z.discriminatedUnion('decision', [
  z.strictObject({
    ...choiceCommon,
    decision: z.literal('choose'),
    choice: label,
    note: text(4096).nullable(),
  }),
  z.strictObject({
    ...choiceCommon,
    decision: z.literal('decline'),
    choice: z.null(),
    note: text(4096).nullable(),
  }),
]);

/** WebAuthn assertion over the canonical distinct choice-answer challenge. */
export const ownerQuestionChoiceAssertion = z.strictObject({
  answer: ownerQuestionChoiceAnswer,
  raw_id: base64url,
  authenticator_data: base64url,
  client_data_json: base64url,
  signature: base64url,
});

export const portableOwnerQuestionChoice = z.strictObject({
  type: z.literal('owner-question-choice-proof-v1'),
  link: ownerQuestionLink,
  approver: ownerQuestionApprover,
  signed_request: signedOwnerQuestionChoiceRequest,
  assertion: ownerQuestionChoiceAssertion,
});
export type PortableOwnerQuestionChoice = z.infer<typeof portableOwnerQuestionChoice>;

/**
 * Short-lived statement of a freshly authenticated Nexus policy read by the
 * project-root-certified local executor daemon. This is host-attested evidence,
 * NOT a Nexus server signature or offline revocation proof. No signing endpoint
 * exists here; future implementation must not sign arbitrary caller JSON.
 */
export const ownerQuestionCurrentPolicyBody = z
  .strictObject({
    v: z.literal(1),
    type: z.literal('owner-question-host-attested-current-policy'),
    link_id: z.uuid(),
    link_generation: generation,
    link_hash: sha256Hex,
    account_id: z.uuid(),
    project_id: identity,
    enrolment_id: z.uuid(),
    device_id: z.uuid(),
    executor_key: rawEd25519Key,
    host,
    request_hash: sha256Hex,
    rp_nonce: rawEd25519Key,
    fetched_at: timestamp,
    expires_at: timestamp,
    link_active: z.boolean(),
    approvers: z
      .array(
        z.strictObject({
          id: z.uuid(),
          credential_id: base64url,
          public_key_spki: base64url.max(2048),
          certificate_id: z.uuid(),
          certificate_hash: sha256Hex,
          revoked: z.boolean(),
        }),
      )
      .max(100),
  })
  .refine(
    (p) =>
      bounded(p.fetched_at, p.expires_at, CHOICE_POLICY_MAX_AGE_MS) &&
      new Set(p.approvers.map(({ id }) => id)).size === p.approvers.length,
  );
export const ownerQuestionCurrentPolicy = z.strictObject({
  body: ownerQuestionCurrentPolicyBody,
  signature: rawEd25519Signature,
});
export type OwnerQuestionCurrentPolicy = z.infer<typeof ownerQuestionCurrentPolicy>;
