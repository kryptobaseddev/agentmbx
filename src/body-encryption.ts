// Body encryption for untrusted hops (T028, Option A foundation). Not wired into send/receive yet:
// this module only seals/opens bodies and defines the envelope `enc` v1 shape. How hosts obtain each
// other's X25519 keys (derived from Ed25519 at pairing, or enrolled alongside it) is a caller concern
// decided when the send path wires in (see docs/research/BODY-ENCRYPTION-DESIGN.md).
//
// T1057: X25519, HKDF and ChaCha20-Poly1305 run in node:crypto (OpenSSL); only the HChaCha20 step that turns
// XChaCha20's 24-byte nonce into a ChaCha20 subkey is JS. The wire is byte-identical to the former @noble path, which
// stays as the fallback for a runtime whose node:crypto lacks chacha20-poly1305 or X25519 (probed once at load).
import { createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, getCiphers, hkdfSync, randomBytes, type KeyObject } from "node:crypto";
import { x25519 } from "@noble/curves/ed25519.js";
import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";

export const ENC_ALG = "x25519+xchacha20poly1305" as const;

/** The envelope `enc` field: an encrypted body plus what a recipient needs to open it (and nothing else). */
export interface EncBody {
  v: 1;
  alg: typeof ENC_ALG;
  /** Ephemeral sender X25519 public key (base64, 32 bytes). */
  epk: string;
  /** XChaCha20 nonce (base64, 24 bytes). */
  nonce: string;
  /** Ciphertext with Poly1305 tag (base64). */
  body: string;
}

export const encBody = (epk: Uint8Array, nonce: Uint8Array, ciphertext: Uint8Array): EncBody =>
  ({ v: 1, alg: ENC_ALG, epk: Buffer.from(epk).toString("base64"), nonce: Buffer.from(nonce).toString("base64"), body: Buffer.from(ciphertext).toString("base64") });

const b64 = (s: unknown, bytes: number): s is string => typeof s === "string" && Buffer.from(s, "base64").length === bytes;

/** Structural validation for `enc` v1; anything else is refused before any decryption is attempted. */
export function checkEnc(x: unknown): string | null {
  if (typeof x !== "object" || x === null) return "bad enc";
  const e = x as Record<string, unknown>;
  if (e.v !== 1) return "unsupported enc version";
  if (e.alg !== ENC_ALG) return "unsupported enc algorithm";
  if (!b64(e.epk, 32)) return "bad enc epk";
  if (!b64(e.nonce, 24)) return "bad enc nonce";
  if (typeof e.body !== "string" || !e.body) return "bad enc body";
  return null;
}

// ---- HChaCha20 (draft-irtf-cfrg-xchacha-03 section 2.2) -----------------------------------------------------------------
const rotl = (x: number, n: number): number => (x << n) | (x >>> (32 - n));
/** HChaCha20(key, nonce16): the ChaCha20 block function's 20 rounds without the final addition, words 0-3 and 12-15 out. */
export function hchacha20(key: Uint8Array, nonce16: Uint8Array): Buffer {
  if (key.length !== 32 || nonce16.length !== 16) throw new Error("hchacha20 needs a 32-byte key and a 16-byte nonce");
  const k = Buffer.from(key.buffer, key.byteOffset, 32), n = Buffer.from(nonce16.buffer, nonce16.byteOffset, 16);
  let x0 = 0x61707865, x1 = 0x3320646e, x2 = 0x79622d32, x3 = 0x6b206574;
  let x4 = k.readUInt32LE(0), x5 = k.readUInt32LE(4), x6 = k.readUInt32LE(8), x7 = k.readUInt32LE(12);
  let x8 = k.readUInt32LE(16), x9 = k.readUInt32LE(20), x10 = k.readUInt32LE(24), x11 = k.readUInt32LE(28);
  let x12 = n.readUInt32LE(0), x13 = n.readUInt32LE(4), x14 = n.readUInt32LE(8), x15 = n.readUInt32LE(12);
  for (let i = 0; i < 10; i++) {
    x0 = (x0 + x4) | 0; x12 = rotl(x12 ^ x0, 16); x8 = (x8 + x12) | 0; x4 = rotl(x4 ^ x8, 12); x0 = (x0 + x4) | 0; x12 = rotl(x12 ^ x0, 8); x8 = (x8 + x12) | 0; x4 = rotl(x4 ^ x8, 7);
    x1 = (x1 + x5) | 0; x13 = rotl(x13 ^ x1, 16); x9 = (x9 + x13) | 0; x5 = rotl(x5 ^ x9, 12); x1 = (x1 + x5) | 0; x13 = rotl(x13 ^ x1, 8); x9 = (x9 + x13) | 0; x5 = rotl(x5 ^ x9, 7);
    x2 = (x2 + x6) | 0; x14 = rotl(x14 ^ x2, 16); x10 = (x10 + x14) | 0; x6 = rotl(x6 ^ x10, 12); x2 = (x2 + x6) | 0; x14 = rotl(x14 ^ x2, 8); x10 = (x10 + x14) | 0; x6 = rotl(x6 ^ x10, 7);
    x3 = (x3 + x7) | 0; x15 = rotl(x15 ^ x3, 16); x11 = (x11 + x15) | 0; x7 = rotl(x7 ^ x11, 12); x3 = (x3 + x7) | 0; x15 = rotl(x15 ^ x3, 8); x11 = (x11 + x15) | 0; x7 = rotl(x7 ^ x11, 7);
    x0 = (x0 + x5) | 0; x15 = rotl(x15 ^ x0, 16); x10 = (x10 + x15) | 0; x5 = rotl(x5 ^ x10, 12); x0 = (x0 + x5) | 0; x15 = rotl(x15 ^ x0, 8); x10 = (x10 + x15) | 0; x5 = rotl(x5 ^ x10, 7);
    x1 = (x1 + x6) | 0; x12 = rotl(x12 ^ x1, 16); x11 = (x11 + x12) | 0; x6 = rotl(x6 ^ x11, 12); x1 = (x1 + x6) | 0; x12 = rotl(x12 ^ x1, 8); x11 = (x11 + x12) | 0; x6 = rotl(x6 ^ x11, 7);
    x2 = (x2 + x7) | 0; x13 = rotl(x13 ^ x2, 16); x8 = (x8 + x13) | 0; x7 = rotl(x7 ^ x8, 12); x2 = (x2 + x7) | 0; x13 = rotl(x13 ^ x2, 8); x8 = (x8 + x13) | 0; x7 = rotl(x7 ^ x8, 7);
    x3 = (x3 + x4) | 0; x14 = rotl(x14 ^ x3, 16); x9 = (x9 + x14) | 0; x4 = rotl(x4 ^ x9, 12); x3 = (x3 + x4) | 0; x14 = rotl(x14 ^ x3, 8); x9 = (x9 + x14) | 0; x4 = rotl(x4 ^ x9, 7);
  }
  const out = Buffer.alloc(32);
  [x0, x1, x2, x3, x12, x13, x14, x15].forEach((w, i) => out.writeUInt32LE(w >>> 0, i * 4));
  return out;
}

/** XChaCha20-Poly1305 (draft-irtf-cfrg-xchacha-03): node's chacha20-poly1305 under the HChaCha20 subkey; out = ciphertext || 16-byte tag. */
export function xchachaSeal(key: Uint8Array, nonce24: Uint8Array, plain: Uint8Array, aad?: Uint8Array): Buffer {
  const iv = Buffer.alloc(12); iv.set(nonce24.subarray(16, 24), 4);
  const c = createCipheriv("chacha20-poly1305", hchacha20(key, nonce24.subarray(0, 16)), iv, { authTagLength: 16 });
  if (aad) c.setAAD(aad, { plaintextLength: plain.length });
  return Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
}
/** Opens xchachaSeal output; throws "invalid tag" on any authentication failure. */
export function xchachaOpen(key: Uint8Array, nonce24: Uint8Array, sealed: Uint8Array, aad?: Uint8Array): Buffer {
  if (nonce24.length !== 24) throw new Error("xchacha nonce must be 24 bytes");
  if (sealed.length < 16) throw new Error("invalid tag");
  const iv = Buffer.alloc(12); iv.set(nonce24.subarray(16, 24), 4);
  const d = createDecipheriv("chacha20-poly1305", hchacha20(key, nonce24.subarray(0, 16)), iv, { authTagLength: 16 });
  d.setAuthTag(sealed.subarray(sealed.length - 16));
  if (aad) d.setAAD(aad, { plaintextLength: sealed.length - 16 });
  const plain = d.update(sealed.subarray(0, sealed.length - 16));
  try { return Buffer.concat([plain, d.final()]); } catch { throw new Error("invalid tag"); }
}

// ---- X25519 in node:crypto (raw 32-byte keys wrapped in their fixed PKCS#8 / SPKI DER prefixes) ---------------------------
const PKCS8_X25519 = Buffer.from("302e020100300506032b656e04220420", "hex");
const SPKI_X25519 = Buffer.from("302a300506032b656e032100", "hex");
const raw32 = (b: Uint8Array, what: string): Buffer => { if (b.length !== 32) throw new Error(`${what} must be 32 bytes`); return Buffer.from(b); };
const privKeyObject = (raw: Uint8Array): KeyObject => createPrivateKey({ key: Buffer.concat([PKCS8_X25519, raw32(raw, "X25519 private key")]), format: "der", type: "pkcs8" });
const pubKeyObject = (raw: Uint8Array): KeyObject => createPublicKey({ key: Buffer.concat([SPKI_X25519, raw32(raw, "X25519 public key")]), format: "der", type: "spki" });
const rawPublic = (k: KeyObject): Buffer => k.export({ format: "der", type: "spki" }).subarray(SPKI_X25519.length);
/** True when this runtime's node:crypto does X25519 and chacha20-poly1305 (Node, Bun, Deno); else the @noble JS path runs. */
const NATIVE = ((): boolean => {
  try {
    if (!getCiphers().includes("chacha20-poly1305")) return false;
    const a = generateKeyPairSync("x25519"), b = generateKeyPairSync("x25519");
    return diffieHellman({ privateKey: a.privateKey, publicKey: b.publicKey }).equals(diffieHellman({ privateKey: b.privateKey, publicKey: a.publicKey }));
  } catch { return false; }
})();

/** X25519 public key (base64) of a raw private key (base64), as x25519.getPublicKey computes it. */
export const encPublicKeyOf = (privateKey: string): string =>
  NATIVE ? rawPublic(createPublicKey(privKeyObject(Buffer.from(privateKey, "base64")))).toString("base64") : Buffer.from(x25519.getPublicKey(Buffer.from(privateKey, "base64"))).toString("base64");

const shared = (priv: KeyObject | Uint8Array, pub: Uint8Array): Uint8Array =>
  NATIVE ? diffieHellman({ privateKey: priv as KeyObject, publicKey: pubKeyObject(pub) }) : x25519.getSharedSecret(priv as Uint8Array, pub);

const hkdf = (ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, len: number): Uint8Array => new Uint8Array(hkdfSync("sha256", ikm, salt, info, len));
const seal = (key: Uint8Array, nonce: Uint8Array, plain: Uint8Array): Uint8Array => NATIVE ? xchachaSeal(key, nonce, plain) : xchacha20poly1305(key, nonce).encrypt(plain);
const open = (key: Uint8Array, nonce: Uint8Array, sealed: Uint8Array): Uint8Array => NATIVE ? xchachaOpen(key, nonce, sealed) : xchacha20poly1305(key, nonce).decrypt(sealed);

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();

/** One ephemeral X25519 keypair per sealed envelope: forward secrecy for every body independently. */
export const generateEncKeyPair = (): { publicKey: string; privateKey: string } => {
  if (!NATIVE) {
    const secretKey = x25519.utils.randomSecretKey();
    return { publicKey: Buffer.from(x25519.getPublicKey(secretKey)).toString("base64"), privateKey: Buffer.from(secretKey).toString("base64") };
  }
  const k = generateKeyPairSync("x25519");
  return { publicKey: rawPublic(k.publicKey).toString("base64"), privateKey: k.privateKey.export({ format: "der", type: "pkcs8" }).subarray(PKCS8_X25519.length).toString("base64") };
};

/**
 * Seal a body for one recipient. The per-envelope key comes from ECDH(ephemeral secret, recipient public)
 * stretched with HKDF over the envelope id as context, so the same pair of keys never reuses key material
 * across envelopes even for identical bodies.
 */
export function sealBody(body: string, recipientPublicKey: string, envelopeId?: string): EncBody {
  let ephemeral: KeyObject | Uint8Array, ephemeralPub: Uint8Array;
  if (NATIVE) { const k = generateKeyPairSync("x25519"); ephemeral = k.privateKey; ephemeralPub = rawPublic(k.publicKey); }
  else { ephemeral = x25519.utils.randomSecretKey(); ephemeralPub = x25519.getPublicKey(ephemeral); }
  const key = hkdf(shared(ephemeral, Buffer.from(recipientPublicKey, "base64")), ephemeralPub, ENCODER.encode(`agentmbx-enc-1:${envelopeId ?? ""}`), 32);
  const nonce = randomBytes(24);
  return encBody(ephemeralPub, nonce, seal(key, nonce, ENCODER.encode(body)));
}

/** Open a sealed body; throws on any mismatch. Callers must have validated the envelope first. */
export function openBody(enc: EncBody, recipientPrivateKey: string, envelopeId?: string): string {
  if (checkEnc(enc)) throw new Error("invalid enc body");
  const epk = Buffer.from(enc.epk, "base64");
  const priv = NATIVE ? privKeyObject(Buffer.from(recipientPrivateKey, "base64")) : Buffer.from(recipientPrivateKey, "base64");
  const key = hkdf(shared(priv, epk), epk, ENCODER.encode(`agentmbx-enc-1:${envelopeId ?? ""}`), 32);
  return DECODER.decode(open(key, Buffer.from(enc.nonce, "base64"), Buffer.from(enc.body, "base64")));
}
