export declare const ENC_ALG: "x25519+xchacha20poly1305";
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
export declare const encBody: (epk: Uint8Array, nonce: Uint8Array, ciphertext: Uint8Array) => EncBody;
/** Structural validation for `enc` v1; anything else is refused before any decryption is attempted. */
export declare function checkEnc(x: unknown): string | null;
/** HChaCha20(key, nonce16): the ChaCha20 block function's 20 rounds without the final addition, words 0-3 and 12-15 out. */
export declare function hchacha20(key: Uint8Array, nonce16: Uint8Array): Buffer;
/** XChaCha20-Poly1305 (draft-irtf-cfrg-xchacha-03): node's chacha20-poly1305 under the HChaCha20 subkey; out = ciphertext || 16-byte tag. */
export declare function xchachaSeal(key: Uint8Array, nonce24: Uint8Array, plain: Uint8Array, aad?: Uint8Array): Buffer;
/** Opens xchachaSeal output; throws "invalid tag" on any authentication failure. */
export declare function xchachaOpen(key: Uint8Array, nonce24: Uint8Array, sealed: Uint8Array, aad?: Uint8Array): Buffer;
/** X25519 public key (base64) of a raw private key (base64), as x25519.getPublicKey computes it. */
export declare const encPublicKeyOf: (privateKey: string) => string;
/** One ephemeral X25519 keypair per sealed envelope: forward secrecy for every body independently. */
export declare const generateEncKeyPair: () => {
    publicKey: string;
    privateKey: string;
};
/**
 * Seal a body for one recipient. The per-envelope key comes from ECDH(ephemeral secret, recipient public)
 * stretched with HKDF over the envelope id as context, so the same pair of keys never reuses key material
 * across envelopes even for identical bodies.
 */
export declare function sealBody(body: string, recipientPublicKey: string, envelopeId?: string): EncBody;
/** Open a sealed body; throws on any mismatch. Callers must have validated the envelope first. */
export declare function openBody(enc: EncBody, recipientPrivateKey: string, envelopeId?: string): string;
