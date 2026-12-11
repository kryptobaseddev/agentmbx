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
/** Seal an outbox envelope for a peer and push it to the relay; the local outbox row is dropped on success. */
export declare function relayDrainOutbox(node: MbxNode, relay: string, f?: typeof fetch): Promise<{
    pushed: number;
    failed: number;
}>;
/** Poll the relay, feed envelopes through the normal signature-verified receive path, then ack the cursor. */
export declare function relayPull(node: MbxNode, relay: string, f?: typeof fetch): Promise<number>;
