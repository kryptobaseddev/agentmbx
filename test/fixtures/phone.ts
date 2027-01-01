// A software passkey for the owner approval tests (T16034): the same bytes a phone's authenticator returns.
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { answerChallenge, type Approver, type SignedAnswer } from "../../src/owner-approval.ts";
import type { Envelope } from "../../src/envelope.ts";
import { statementChallenge, voicePayload, type VoiceKeys, type VoiceStatement } from "../../src/owner-voice.ts";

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
  /** The passkey over any challenge. */
  const confirm = (challenge: string, origin = SITE.origin) => {
    const client = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge, origin, crossOrigin: false }));
    const auth = Buffer.concat([createHash("sha256").update(SITE.rpId).digest(), Buffer.from([0x05, 0, 0, 0, 0])]);
    return { raw_id: credential, authenticator_data: b64u(auth), client_data_json: b64u(client), signature: b64u(sign("sha256", Buffer.concat([auth, createHash("sha256").update(client).digest()]), k.privateKey)) };
  };
  return { approver, answer, confirm };
}

/** The Nexus app on the owner's device: a voice key, confirmed by `p`, that signs messages (T1191). */
export function voice(p: ReturnType<typeof phone>, o: { account?: string; org?: string; key_id?: string; now?: number; days?: number } = {}) {
  const k = generateKeyPairSync("ec", { namedCurve: "P-256" }), now = o.now ?? Date.now(), iso = (ms: number) => new Date(ms).toISOString();
  const statement: VoiceStatement = { v: 1, type: "owner-voice-key", account: o.account ?? "acct-1", org: o.org ?? "org-1", key_id: o.key_id ?? "voice-key-1",
    public_key: b64u(k.publicKey.export({ format: "der", type: "spki" })), challenge: b64u(randomBytes(32)), iat: iso(now), exp: iso(now + (o.days ?? 90) * 86_400_000) };
  const key: VoiceKeys["keys"][number] = { statement, assertion: p.confirm(statementChallenge(statement)) };
  const say = (e: Envelope, dest_key: string, x: { iat?: number; exp?: number } = {}) => {
    const c = { v: 1 as const, key_id: statement.key_id, iat: iso(x.iat ?? now), exp: iso(x.exp ?? now + 3_600_000) };
    return { ...c, signature: b64u(sign("sha256", Buffer.from(voicePayload(e, c, { account: statement.account, org: statement.org, dest_key })), { key: k.privateKey, dsaEncoding: "ieee-p1363" })) };
  };
  return { statement, key, say };
}
