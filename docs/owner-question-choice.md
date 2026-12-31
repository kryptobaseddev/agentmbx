# Exact owner-question passkey chooser (inert)

This is the paired verifier for CLEO T14459/T16034 and the Nexus
`packages/shared/src/owner-question-choice.ts` wire contract. It does not
register an action, expose a daemon command, sign a policy, approve a task,
send mail, or resolve any native prompt. No existing generic approval was
extended.

- Existing enrolled CLEO project Ed25519 root signs an explicit narrow
  account/project↔AgentMBX owner/enrollment/device/executor link, and a
  bounded owner-question-only P-256 passkey certificate. No new owner key
  and no blanket grant.
- The host signs the exact current prepared question and nonce. The user's
  WebAuthn response signs a distinct exact choice/decline answer, not
  generic approve/deny. The verifier checks current local prepared hash,
  D/session/generation/admission, exact labels, timestamps, link and
  certificate IDs/hashes, and exact configured RP/origin plus UV/UP.
- A short (at most 60s) **host-attested** current policy snapshot is required,
  signed by the certified local executor and bound to the exact link,
  account/project/enrollment/device/executor/host, request hash/RP nonce
  and current approver certificate status. A future daemon may attest only
  after it itself authenticates and pins the current Nexus policy read;
  the existing Nexus list has no independent server signature.
  No arbitrary signing API, offline fallback, unknown key or untrusted
  raw policy is accepted. Consequential consume must check live current
  revocation again, not rely on the bounded snapshot alone.
- `verifyOwnerQuestionChoice` is pure evidence only. It returns
  `requiresAtomicConsume` and `requiresCurrentRevocationCheckAtConsume`;
  future CLEO integration must consume the exact local prepared request
  inside its existing task/decision transaction, preserving the original
  proof and historical result, not spend an independent generic MBX
  approval before that transaction. A decline is not a choice. Native
  acknowledgement remains a separate provider event.

Actual isolated Node 24 tests: 7/7 passed with genuine synthetic owner/host
Ed25519 keys and P-256 WebAuthn signatures, including wrong root/cert,
executor-signed policy tamper/foreign/stale/future/revoked cases, exact
choice/request/generation/nonce/expiry, UV/RP/origin, and consumed refusal.
Full TypeScript noEmit and required dist build passed. Current live owner
policy, enrollment link, issuer, PWA gesture/transport, atomic CLEO
consumer and native adapter were not exercised or enabled.
