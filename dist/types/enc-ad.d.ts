import { type KeyPair } from "./crypto.ts";
export interface EncAdRecord {
    v: 2;
    type: "enc-ad";
    host: string;
    host_pubkey: string;
    enc_pub: string;
    iat: string;
    exp: string;
}
/** How long a published advertisement is valid, and the longest validity anyone accepts. */
export declare const ENC_AD_TTL_MS: number;
export declare const ENC_AD_MAX_TTL_MS: number;
/** A publisher refreshes its advertisement at the relay once a day (and on any key or relay epoch change). */
export declare const ENC_AD_REFRESH_MS = 86400000;
export declare function signEncAd(host: string, hostKey: KeyPair, encPub: string, now?: number, ttl?: number): {
    ad: EncAdRecord;
    sig: string;
};
/**
 * Null when `ad`, signed `sig`, is a current advertisement by `expect.host_pubkey` (and `expect.host`, when given);
 * otherwise why not: unsigned, malformed, wrong peer, bad signature (tampered, or another key signed it), not yet valid,
 * expired, or a lifetime over the maximum. The record is checked exactly as received: an added field breaks the signature.
 */
export declare function checkEncAd(ad: unknown, sig: unknown, expect: {
    host?: string;
    host_pubkey: string;
}, now?: number): string | null;
/**
 * A paired peer's enc key from a relay's enc-key answer, or why it is refused. Only the signed v2 record counts. A v1
 * `enc_pub` served beside a valid record is ignored, never compared: a relay that retired /v1 may still hold an old v1
 * pair after the peer regenerated its key, and refusing the peer for it would strand its mail.
 */
export declare function encFromRelayAnswer(answer: Record<string, unknown> | null | undefined, peer: {
    host: string;
    pubkey: string;
}, now?: number): {
    enc_pub: string;
    iat: string;
} | {
    reason: string;
};
