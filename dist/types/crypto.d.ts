/** RFC 8785-style canonical JSON: sorted keys, no whitespace, `undefined` fields dropped. */
export declare function canonical(value: unknown): string;
export interface KeyPair {
    publicKey: string;
    privateKey: string;
}
export declare function generateKeyPair(): KeyPair;
export declare function keyPairFromPrivate(privateKey: string): KeyPair;
export declare function signData(privateKey: string, data: string | Uint8Array): string;
export declare function verifyData(publicKey: string, data: string | Uint8Array, signature: string): boolean;
/** Short, human-comparable key id: first 16 hex chars of sha256(raw public key), grouped. */
export declare function fingerprint(publicKey: string): string;
export interface PairParty {
    host: string;
    host_pubkey: string;
    owner_pubkey: string | null;
    nonce: string;
}
/** 6-digit short authentication string over the whole pairing transcript (host names, host keys, owner keys, nonces).
 *  Order-independent, so both sides compute the same digits. */
export declare function pairingCode(a: PairParty, b: PairParty): string;
/** A one-time pairing token: 12 Crockford base32 chars = 60 random bits, shown as XXXX-XXXX-XXXX. */
export declare function newPairToken(): string;
/** Accepts lower case, missing dashes/spaces, and Crockford look-alikes (I/L→1, O→0). Throws if malformed. */
export declare function normalizePairToken(t: string): string;
/** Slow, salted derivation of the pairing key from the token (scrypt N=2^15). The daemon stores only this, never the
 *  token, and the cost makes offline guessing against an observed MAC hopeless within the token's lifetime. */
export declare function pairTokenKey(token: string): string;
/** Both parties' public halves (host names, host keys, owner keys, nonces) plus the address B asks A to use. */
export declare function joinTranscript(a: PairParty, b: PairParty & {
    addr: string;
}): string;
/** HMAC-SHA256 over the transcript, keyed by HKDF(token key, label). "join" is B→A, "accept" is A→B. */
export declare function pairMac(tokenKey: string, label: "join" | "accept", transcript: string): string;
export declare function safeEqual(a: string, b: string): boolean;
export declare const sha256: (s: string | Buffer) => string;
export declare const nonce: () => string;
export declare function ulid(now?: number): string;
