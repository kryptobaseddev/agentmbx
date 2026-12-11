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
