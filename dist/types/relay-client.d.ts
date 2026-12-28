import type { MbxNode } from "./node.ts";
export interface RelayRef {
    url: string;
}
/** Where the daemon learns the relay address: MBX_RELAY_URL wins, then config.json's relay field. */
export declare const relayFor: (node: MbxNode) => string | null;
export declare function relayEnrol(node: MbxNode, relay: string, f?: typeof fetch): Promise<boolean>;
/** Our enc key for senders: the v1 pair older senders verify, and the signed, expiring v2 ad (T168) current senders
 *  require (a relay older than 0.5.5 answers 404 to it). */
export declare function relayPublishEnc(node: MbxNode, relay: string, f?: typeof fetch): Promise<void>;
/** A paired peer's enc key: the pinned one, else the relay's copy only as a signed, current v2 ad by the peer's PINNED
 *  host key naming that key and host (the LAN enc-key exchange may be unreachable for exactly the peers we relay). The
 *  relay is untrusted: it, or anyone enrolling the peer's host name there, could otherwise hand out its own key, or
 *  replay an old one, and read the sealed bodies (T032, T168). */
export declare function relayPeerEnc(node: MbxNode, relay: string, peerHost: string, f?: typeof fetch): Promise<string | null>;
/** The daemon supplies dueAt to share the LAN retry schedule. Explicit drains stay eager. */
export declare function relayDrainOutbox(node: MbxNode, relay: string, f?: typeof fetch, dueAt?: number): Promise<{
    pushed: number;
    failed: number;
}>;
export declare function v1Retry(node: MbxNode, relay: string): {
    seq: number;
    attempts: number;
    next_at: string;
    reason: string;
} | null;
/** Ack only the prefix stored, already delivered or durably quarantined. */
export declare function relayPull(node: MbxNode, relay: string, f?: typeof fetch, now?: number): Promise<number>;
