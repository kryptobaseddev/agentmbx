import { type KeyPair } from "./crypto.ts";
export interface RotationRecord {
    v: 1;
    type: "host-rotation";
    host: string;
    old_pub: string;
    new_pub: string;
    new_enc_pub: string;
    iat: string;
}
export interface SignedRotation {
    rec: RotationRecord;
    old_sig: string;
    new_sig: string;
}
export interface RetiredKeys {
    host: {
        publicKey: string;
        retired_at: string;
    }[];
    enc: (KeyPair & {
        retired_at: string;
    })[];
}
/** Every rotation this host made, and per peer how many of them it has accepted. */
export interface RotationLog {
    records: SignedRotation[];
    delivered: Record<string, number>;
}
export declare const retiredKeys: (home: string) => RetiredKeys;
export declare const rotationLog: (home: string) => RotationLog;
export declare const saveRotationLog: (home: string, log: RotationLog) => void;
/** Null when `s` validly rotates the host key a peer pinned as `pinned`. */
export declare function checkRotation(s: SignedRotation, pinned: string): string | null;
/**
 * Replace this host's signing and enc keys. The new keys are staged first and the signed record logged before
 * anything is swapped, so a crash leaves either the old keys or a completable rotation (finishRotation).
 */
export declare function rotateKeys(home: string, host: string, cur: KeyPair, curEnc: KeyPair, now?: Date): SignedRotation;
/** Complete a logged rotation: retire the current keys, then swap in each staged key (idempotent after a crash). */
export declare function finishRotation(home: string): boolean;
