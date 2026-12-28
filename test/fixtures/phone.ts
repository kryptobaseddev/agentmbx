// A software passkey for the owner approval tests (T16034): the same bytes a phone's authenticator returns.
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { answerChallenge, type Approver, type SignedAnswer } from "../../src/owner-approval.ts";

export const SITE = { origin: "https://app.example.test", rpId: "app.example.test" };
export const b64u = (b: Buffer) => b.toString("base64url");

export function phone(id = "phone-1") {
  const k = generateKeyPairSync("ec", { namedCurve: "P-256" }), credential = b64u(randomBytes(16));
  const approver: Approver = { id, credential_id: credential, public_key: b64u(k.publicKey.export({ format: "der", type: "spki" })), revoked: false };
  const answer = (r: { id: string; hash: string }, o: { decision?: "approve" | "deny"; flags?: number; rpId?: string; client?: Record<string, unknown>; approver?: string } = {}): SignedAnswer => {
    const a = { v: 1 as const, type: "owner-approval-answer" as const, request: r.id, request_hash: r.hash, decision: o.decision ?? "approve" as const,
      approver: o.approver ?? id, rp_nonce: b64u(randomBytes(32)) };
    const client = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: answerChallenge(a), origin: SITE.origin, crossOrigin: false, ...o.client }));
    const auth = Buffer.concat([createHash("sha256").update(o.rpId ?? SITE.rpId).digest(), Buffer.from([o.flags ?? 0x05, 0, 0, 0, 0])]);
    const signature = sign("sha256", Buffer.concat([auth, createHash("sha256").update(client).digest()]), k.privateKey);
    return { answer: a, raw_id: credential, authenticator_data: b64u(auth), client_data_json: b64u(client), signature: b64u(signature) };
  };
  return { approver, answer };
}
