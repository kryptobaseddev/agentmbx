import { type Server } from "node:http";
import { networkInterfaces } from "node:os";
import { type PairParty } from "./crypto.ts";
import { MbxNode } from "./node.ts";
import { type AnyRecord, type Signed } from "./policy.ts";
import { signedProjects } from "./project-directory.ts";
export declare const HOP_SKEW_MS: number;
/** T676: how often one (session, serve) poll may refresh its agent's lease activity. */
export declare const POLL_ACTIVITY_MS = 60000;
/**
 * T676: a standalone OpenCode tab's plugin long-polls the wake queue for its session every 20 s or less while the tab lives,
 * which is the one per-conversation heartbeat a shared OpenCode process has. Its tool calls take a zero-spawn fast path,
 * so without this a working conversation looked idle after SHARED_IDLE_MS and an explicit claim could take its identity.
 * The poll counts as activity only with the T659 proof: the session row still names this agent, session and serve pid with
 * its recorded birth (a standalone serve), and the agent's current lease is held for this same session. A stray or stale
 * poll proves nothing. Throttled per (session, pid); `shared` is kept, and activity never moves backwards.
 */
export declare function recordPollActivity(node: MbxNode, sessionID: string, pid: number, now?: number): boolean;
export declare function signHop(node: MbxNode, method: string, path: string, body: string): Record<string, string>;
/** Returns the paired peer host name, or throws with the reason. */
export declare function verifyHop(node: MbxNode, headers: Record<string, string | string[] | undefined>, method: string, path: string, body: string, now?: number): string;
/** Split "host:port", "[v6]:port" or "host". */
export declare function splitAddr(addr: string): {
    host: string;
    port: number | null;
};
export declare const joinAddr: (host: string, port: number) => string;
/** This host's own reachable addresses (LAN IPv4 + the listening port), for presence and signed status. */
export declare const selfAddrs: (node: MbxNode, ifaces?: ReturnType<typeof networkInterfaces>) => string[];
/** Non-internal IPv4 addresses worth announcing: physical interfaces first; virtual ones only when nothing else is
 *  left, so a VPN-only host still announces something. */
export declare function announcedIPv4(ifaces: ReturnType<typeof networkInterfaces>): string[];
/** Answer a status challenge: the same public fields, plus addrs, signed by this host's key. */
export declare function signedStatus(node: MbxNode, challenge: string): {
    host: string;
    host_pubkey: string;
    challenge: string;
    addrs: string[];
    version: string;
    at: string;
    v: number;
    service: string;
    sig: string;
};
/** Challenge-probe `addr`: true only if it answers as `host`, signed by the pinned key over our fresh challenge, and
 *  lists `addr`'s IP among its own signed addresses. Peers without challenge support never pass (no unsigned moves). */
export declare function probePeer(node: MbxNode, host: string, addr: string, f?: typeof fetch, opts?: {
    ownerTyped?: boolean;
    resolve?: (name: string) => Promise<string[]>;
}): Promise<boolean>;
/** Point `host` at `addr` if a challenge probe there proves it is that host. Returns the new address or null. */
export declare function healPeerAddr(node: MbxNode, host: string, addr: string, via: string, f?: typeof fetch): Promise<string | null>;
/** After a verified hop from `host`: remember the source IP, and if it differs from the pinned one, try it (port from
 *  the peer's hint, else the pinned port, else 7373). One probe a minute per peer. */
export declare function learnPeerAddr(node: MbxNode, host: string, remoteIp: string, portHint?: unknown, f?: typeof fetch, now?: number): Promise<string | null>;
export declare const resetLearnThrottle: () => void;
/** Receiver of POST /v1/presence (hop already verified). Answers at once after the replay and shape checks; candidates
 *  are challenge-probed in the background (at most one healing run a minute per peer), so a slow or dead candidate never
 *  holds the sender's request open. `healing` resolves to the new address, if any (tests await it). */
export declare function acceptPresence(node: MbxNode, host: string, body: unknown, remoteIp: string, f?: typeof fetch, now?: number): {
    ok: boolean;
    error?: string;
    healing?: Promise<string | null>;
};
/** Send a signed presence beacon to peers: to the pinned address, and for peers with failing mail to every known
 *  alternate too. Old peers (404) are ignored. Returns the hosts that accepted it. */
export declare function sendPresence(node: MbxNode, f?: typeof fetch, only?: string[]): Promise<string[]>;
/** Failure ladder for peers whose mail keeps failing: last inbound IP, stored alternates, then mDNS. Each rung is a
 *  challenge probe. Run once a minute by the daemon; costs nothing while mail flows. */
export declare function healStuckPeers(node: MbxNode, find: () => Promise<{
    host: string;
    fp: string;
    addr: string;
}[]>, f?: typeof fetch): Promise<string[]>;
/** @deprecated name kept for callers of the first T151 patch. */
export declare const healPeersViaDiscovery: typeof healStuckPeers;
/** A fingerprint of this host's addresses: the daemon re-announces presence when it changes (DHCP, Wi-Fi switch). */
export declare const addrSignature: (node: MbxNode) => string;
export declare const advertisedAddr: (node: MbxNode) => string;
/** Server limits (T029). Timeouts bound slowloris clients; the body cap is enforced while streaming; the per-peer
 *  rate covers every signed-hop request (a daemon polls a peer roughly 30-60 times a minute). */
export interface ServerLimits {
    maxRequestBytes: number;
    peerReqsPerMin: number;
    headersTimeoutMs: number;
    requestTimeoutMs: number;
    keepAliveTimeoutMs: number;
}
export declare const DEFAULT_LIMITS: ServerLimits;
/** True when a request arrived over loopback (IPv4, IPv6, or a v4-mapped address). T407 session-scoped
 *  status reads are restricted to these: same-host plugins need them, and the snapshot is host-local. */
export declare const isLoopbackRemote: (addr: string) => boolean;
export interface PairOffer extends PairParty {
    addr: string;
    v: 1;
}
export declare function localParty(node: MbxNode, n: string): PairOffer;
/** Initiator side of `mbx pair <addr>`. Returns the code both humans must compare. Commit-reveal (T032): the initiator
 *  commits to its offer, the responder answers with its own, then the initiator reveals. Neither side sees the other's
 *  nonce before its own is fixed, so a party in the middle cannot grind a nonce until the two 6-digit codes match. */
export declare function pairWith(node: MbxNode, addr: string): Promise<{
    host: string;
    code: string;
    key: string;
    owner: string | null;
}>;
/** GET /v1/pair/hello: this host's public party plus a fresh single-use nonce (nonce_a). */
export interface PairHello extends PairParty {
    v: 1;
}
/** POST /v1/pair/join: the joiner's party, the hello nonce it answers, and HMAC(token, transcript). */
export interface JoinRequest extends PairParty {
    v: 1;
    addr: string;
    nonce_a: string;
    mac: string;
}
/** Joiner side of `agentmbx join <addr> <token>`: prove the token to A, check A's proof, then trust A. */
export declare function pairJoin(node: MbxNode, addr: string, token: string): Promise<{
    host: string;
    key: string;
    owner: string | null;
}>;
export declare function startServer(node: MbxNode, port?: number, bind?: string, onEnvelope?: () => void, limits?: Partial<ServerLimits>): Promise<Server>;
/** Push due outbox rows to their hosts. Network errors back off; rejections and 72 h expiry alert the sender. */
export declare function flushOutbox(node: MbxNode, now?: number): Promise<{
    sent: number;
    failed: number;
}>;
/** Push the delivery receipts this host owes the hosts its received mail came from (T218). Receipts are advisory: a peer
 *  without the endpoint (an older AgentMBX) is retried hourly and its receipts expire after RETRY_HOURS, with no alert. */
export declare function flushReceipts(node: MbxNode, now?: number): Promise<{
    sent: number;
    deferred: number;
}>;
/** T1184: tell paired hosts of the same owner which of their unread messages wait for this host's person, and once that none
 *  does any more. Apart from the receipts, so it can hold none back; a lost report is repeated or lapses there. */
export declare function sendAnswerWaits(node: MbxNode, now?: number): Promise<void>;
export declare function announceRotations(node: MbxNode, f?: typeof fetch, force?: boolean, now?: number): Promise<{
    host: string;
    ok: boolean;
    error?: string;
}[]>;
/** Tell a peer this host is removing their pairing (best effort: an offline peer learns when its hops start failing). */
export declare function notifyUnpair(node: MbxNode, host: string): Promise<boolean>;
type DirectoryState = "live" | "idle" | "unknown" | "offline";
interface DirectoryAgent {
    name: string;
    role: string | null;
    cli: string | null;
    description: string | null;
    last_seen: string | null;
    state: DirectoryState;
    harness: string | null;
    project_keys: string[];
    task_scope: 1;
}
/** The directory body a peer verifies: `canonical` of this object, not of the object that also carries `sig`. */
export declare function signedDirectory(node: MbxNode): Promise<{
    v: 1;
    host: string;
    agents: DirectoryAgent[];
    sig: string;
    seq: number;
    seq_sig: string;
} & ReturnType<typeof signedProjects>>;
/** Pull each paired host's agent list so bare names and `mbx agents` work across machines. */
export declare function refreshDirectory(node: MbxNode, f?: typeof fetch): Promise<void>;
/**
 * Learn each approved peer's body-encryption key (T028 Option A) over the already-authenticated
 * host channel. The response signature is checked against the peer's PINNED host signing key, so a
 * man-in-the-middle cannot substitute its own enc key. The LAN send path seals every body with it.
 */
export declare function refreshPeerEncKeys(node: MbxNode, f?: typeof fetch, only?: string): Promise<void>;
/** Sync order: devices (trust first), then revocations (a kill switch never loses to the policy it kills), then policies. */
export declare const recordKey: (s: Signed<AnyRecord>) => string;
export declare function signedRecords(node: MbxNode): Signed<AnyRecord>[];
/** Send signed records to the paired hosts they concern. Returns per-host results; offline hosts get them on their next pull. */
export declare function pushPolicy(node: MbxNode, items: Signed<AnyRecord>[]): Promise<{
    host: string;
    ok: boolean;
    error?: string;
}[]>;
/** Pull every record a paired host serves, in sync order; rejected records and incomplete syncs go to the audit log. */
export declare function pullPolicies(node: MbxNode): Promise<void>;
export {};
