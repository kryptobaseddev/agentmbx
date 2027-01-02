import { type KeyObject } from "node:crypto";
import { type EncBody } from "./body-encryption.ts";
import { type EncAdRecord } from "./enc-ad.ts";
import { checkMetadata, checkShape, envelopeSigningPayload, KINDS, SENDER_VERIFICATIONS, verifyEnvelope, type CostFooterMetadata, type Envelope, type EnvelopeMetadata, type Kind, type Meta, type SenderVerification } from "./envelope.ts";
export type { CostFooterMetadata, EncBody, EncAdRecord, Envelope, EnvelopeMetadata, Kind, Meta, SenderVerification };
export { checkMetadata, checkShape, KINDS, SENDER_VERIFICATIONS, verifyEnvelope, envelopeSigningPayload };
export * from "./task-coord.ts";
/** relay-cf limits (QUOTA in relay-do.ts): per push batch, per item, per pull page, and the hop clock window. */
export declare const RELAY_LIMITS: {
    readonly maxBatch: 20;
    readonly maxTargets: 16;
    readonly maxPull: 100;
    readonly maxGrantChars: 4096;
    readonly maxHeaderChars: 512;
    readonly hopWindowMs: 300000;
};
export declare const PROJECT_RE: RegExp;
export declare const HOST_RE: RegExp;
/** A key as Nexus or agentmbx may hold it: base64 or base64url of the raw 32 bytes, raw bytes, a PEM string, a node KeyObject or an OKP JWK. */
export type KeyInput = string | Uint8Array | KeyObject | JsonWebKey;
/** An external Ed25519 signer (KMS, HSM, or a key Nexus opened and keeps in its own scope). sign() gets the exact UTF-8
 *  string to sign and returns the standard base64 of the 64-byte signature. publicKey: base64 of the raw 32-byte key. */
export interface Ed25519Signer {
    publicKey: string;
    sign(data: string): string | Promise<string>;
}
/** An external X25519 opener: open(enc, envelopeId) returns the plaintext body (agentmbx-enc-1 HKDF context = envelope id). */
export interface X25519Opener {
    publicKey: string;
    open(enc: EncBody, envelopeId: string): string | Promise<string>;
}
export interface KeyPairInput {
    publicKey?: KeyInput;
    privateKey: KeyInput;
}
export type HostKey = KeyPairInput | Ed25519Signer;
export type EncKey = KeyPairInput | X25519Opener;
/** Normalize an Ed25519 key pair to agentmbx form (base64 raw 32-byte seed and public key); the public half, when
 *  given, must match the one derived from the private key. Never logs or echoes key material. */
export declare function ed25519KeyPair(k: KeyPairInput): {
    publicKey: string;
    privateKey: string;
};
/** Normalize an X25519 key pair to base64 raw 32-byte keys (public derived from private, checked when given). */
export declare function x25519KeyPair(k: KeyPairInput): {
    publicKey: string;
    privateKey: string;
};
/** An Ed25519Signer for any HostKey: an injected signer is used as is (its publicKey must be base64 raw 32 bytes). */
export declare function hostSigner(k: HostKey): Ed25519Signer;
/** An X25519Opener for any EncKey. */
export declare function encOpener(k: EncKey): X25519Opener;
/** The path and query exactly as relay-cf will see them after WHATWG URL parsing (so the signed bytes match). */
export declare function normalizePathAndQuery(pathAndQuery: string): string;
/** The exact string the hop signature covers (relay-cf relay-do.ts authenticate). */
export declare function relayRequestPayload(method: string, pathAndQuery: string, ts: string, body: string): string;
export interface SignRelayRequestInput {
    method: "GET" | "POST";
    pathAndQuery: string;
    body?: string;
    host: string;
    hostKey: HostKey;
    grant?: string;
    /** ms since epoch; defaults to Date.now(). */
    ts?: number | string;
}
/** Hop headers for one relay request: content-type, x-mbx-host, x-mbx-key, x-mbx-ts, x-mbx-sig, and x-mbx-grant when a grant is given. */
export declare function signRelayRequest(i: SignRelayRequestInput): Promise<Record<string, string>>;
export type RelayFetch = (url: string, init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
    redirect?: "error";
}) => Promise<{
    status: number;
    json(): Promise<unknown>;
    text?(): Promise<string>;
    headers?: {
        get(name: string): string | null;
    };
}>;
export interface RelayContext {
    relayUrl: string;
    project: string;
    host: string;
    hostKey: HostKey;
    grant?: string;
    fetch?: RelayFetch;
    timeoutMs?: number;
}
/** A Retry-After header in ms: seconds or an HTTP date, capped at 1 h. Null when it is absent, unreadable or already over. */
export declare function retryAfterMs(v: string | null | undefined, now?: number): number | null;
/** A relay answer other than 200. code/epoch/head_seq are copied from the relay's JSON when present (409 EPOCH: pull again from 0).
 *  retryAfterMs is the relay's Retry-After (429): call again no sooner than that. Null when the relay named no wait. */
export declare class RelayError extends Error {
    readonly status: number;
    readonly code: string | null;
    readonly epoch: string | null;
    readonly head_seq: number | null;
    readonly body: unknown;
    readonly retryAfterMs: number | null;
    constructor(status: number, body: unknown, what: string, retryAfter?: number | null);
}
/** The project base URL: relayUrl (an origin) + /p/<project>, or relayUrl itself when it already ends in /p/<project>. */
export declare function relayBase(relayUrl: string, project: string): string;
export interface RelayInfo {
    v: 2;
    relay_pubkey: string;
    epoch: string;
    version: string;
    limits: {
        max_item_bytes: number;
        max_batch: number;
        max_pull: number;
        max_pull_bytes: number;
        max_targets: number;
        retention_days: number;
        min_poll_ms: number;
        [k: string]: number;
    };
    you?: {
        host: string;
        pubkey: string;
        head_seq: number;
        acked_through: number;
        enc_ad: {
            enc_pub: string | null;
            exp: string | null;
            v1: string | null;
        } | null;
    };
}
/** GET /v2/relay/info. Signed by default, so the answer carries "you" when the relay admits this host (enrolment or grant). */
export declare function relayInfo(ctx: RelayContext, opts?: {
    signed?: boolean;
}): Promise<RelayInfo>;
export interface PushTarget {
    host_pubkey: string;
    wire_b64: string;
}
export interface PushItem {
    kind: "envelope" | "receipt";
    item_id: string;
    targets: PushTarget[];
}
export interface RelayAccept {
    v: 1;
    type: "relay-accept";
    relay_pubkey: string;
    epoch: string;
    sender_pubkey: string;
    item_id: string;
    targets: {
        host_pubkey: string;
        seq: number;
        wire_hash: string;
    }[];
    at: string;
}
export interface PushResult {
    item_id: string;
    status: string;
    targets: {
        host_pubkey: string;
        seq: number;
    }[];
    accept?: RelayAccept;
    sig?: string;
}
/** POST /v2/relay/items: at most 20 items of at most 16 targets. Per-item outcomes are in results[].status: accepted, duplicate or rejected:<why>. */
export declare function pushItems(ctx: RelayContext, items: PushItem[]): Promise<{
    results: PushResult[];
}>;
export interface PulledItem {
    seq: number;
    kind: string;
    item_id: string;
    sender_pubkey: string;
    wire_b64: string;
}
export interface PullPage {
    epoch: string;
    head_seq: number;
    items: PulledItem[];
    last_seq: number;
    more: boolean;
}
/** GET /v2/relay/items?after&limit[&epoch]. With epoch, a changed relay epoch answers RelayError 409 (code EPOCH): restart from after=0. */
export declare function pullItems(ctx: RelayContext, o?: {
    after?: number;
    limit?: number;
    epoch?: string;
}): Promise<PullPage>;
/** POST /v2/relay/ack { epoch, through }: deletes this host's items with seq <= through. Ack only after the caller durably stored them. */
export declare function ackThrough(ctx: RelayContext, o: {
    epoch: string;
    through: number;
}): Promise<{
    acked_through: number;
    deleted: number;
    head_seq: number;
}>;
export interface EncKeyAnswer {
    host: string;
    host_pubkey: string;
    enc_pub: string;
    sig?: string;
    ad?: EncAdRecord;
    ad_sig?: string;
}
/** GET /v2/relay/enc-key?pubkey= (or ?host= when exactly one enrolment has that name). Null on 404. UNVERIFIED: pass it to verifyEncKeyAnswer. */
export declare function getEncKey(ctx: RelayContext, q: {
    pubkey: string;
} | {
    host: string;
}): Promise<EncKeyAnswer | null>;
/** The recipient's X25519 key only from a signed, current v2 ad by the PINNED host key (agentmbx encFromRelayAnswer); never a v1 ad. */
export declare function verifyEncKeyAnswer(answer: EncKeyAnswer | null, peer: {
    pubkey: string;
    host?: string;
}, now?: number): {
    enc_pub: string;
    iat: string;
} | {
    reason: string;
};
/** POST /v2/relay/enc-key: advertise this host's X25519 key (signed, expiring v2 ad) so senders can seal for it. */
export declare function publishEncKey(ctx: RelayContext, encPub: string, o?: {
    now?: number;
    ttlMs?: number;
}): Promise<{
    ad: EncAdRecord;
    sig: string;
}>;
/** GET /v2/relay/directory: the derived owner-directory cache (unsigned by the relay; verify the owner/device signatures inside). */
export declare function getDirectory(ctx: RelayContext, q?: {
    owner_fp?: string;
    since_gen?: number;
}): Promise<unknown>;
/** GET /v2/relay/owner-directory: the same view under its owner-directory path. */
export declare function getOwnerDirectory(ctx: RelayContext, q?: {
    owner_fp?: string;
    since_gen?: number;
}): Promise<unknown>;
/** A relay accept is ours only if the pinned relay key signed it for this item, this target and exactly these wire bytes. */
export declare function verifyRelayAccept(r: PushResult | undefined, o: {
    relayPubkey: string;
    senderPubkey: string;
    itemId: string;
    target: string;
    wireHash: string;
}): RelayAccept | null;
/** Outbound kinds a bridge may receive: every envelope kind plus the Nexus alias "needs_reply". */
export type OutboundKind = Kind | "needs_reply";
/** "needs_reply" -> { kind: "message", needs_reply: true }; every AgentMBX kind passes through with needs_reply (default false).
 *  Anything else throws. */
export declare function normalizeOutboundKind(kind: string | undefined, needs_reply?: boolean): {
    kind: Kind;
    needs_reply: boolean;
};
/** A remote recipient: name@host, "*", role:<name> or task:<id>. Bare names mean "on the sending host" and are refused here. */
export declare function checkRecipient(t: string): string | null;
export declare const isBroadcast: (t: string) => boolean;
export interface BuildEnvelopeInput {
    from: string;
    to: string[];
    subject: string;
    body: string;
    kind?: OutboundKind;
    needs_reply?: boolean;
    thread_id?: string;
    in_reply_to?: string | null;
    refs?: string[];
    metadata?: EnvelopeMetadata | CostFooterMetadata;
    /** Defaults to "cloud-delegated" (R9): a stateless host never holds a local identity lease. */
    sender_verification?: SenderVerification;
    id?: string;
    ts?: string | Date;
    origin?: "agent" | "external";
    hop?: number;
    project?: string;
    project_key?: string;
    on_behalf_of?: string;
}
/** A fresh ULID (48-bit ms time + 80 random bits), with no shared monotonic state. */
export declare function newEnvelopeId(now?: number): string;
/** Build and validate an unsigned v3 envelope (plaintext body, enc: null). Throws on anything a receiver would refuse. */
export declare function buildStatelessEnvelope(host: string, i: BuildEnvelopeInput): Envelope;
/** Host-sign an envelope (plaintext or sealed) with any HostKey. */
export declare function signStatelessEnvelope(e: Envelope, host: string, hostKey: HostKey): Promise<Envelope>;
/** Seal the body for one recipient X25519 key and re-sign the wire form (the signature commits to the ciphertext). */
export declare function sealStatelessEnvelope(e: Envelope, targetEncPub: string, host: string, hostKey: HostKey): Promise<Envelope>;
export type OpenedItem = {
    ok: true;
    seq: number;
    item_id: string;
    kind: "envelope";
    sender_pubkey: string;
    sender_fp: string;
    sender_host: string;
    sender_agent: string;
    /** True only when senderKeys was supplied and sender_pubkey is pinned for sender_host; otherwise sender_host and sender_agent are self-asserted. */ host_pinned: boolean;
    /** Opened: plaintext body, enc kept, host signature still verifies. */ envelope: Envelope; /** The exact signed wire form. */
    sealed: Envelope;
} | {
    ok: false;
    seq: number;
    item_id: string;
    kind: string;
    reason: string;
};
/** Decode, verify and open one pulled item. Never throws: a bad item answers ok:false with the reason (quarantine it, then ack past it).
 *  sender_pubkey is the key the RELAY authenticated; pass senderKeys to require a key you pinned (directory/pairing) for the sending host.
 *  sender_host and sender_agent are self-asserted (read from the envelope's from, which any relay-authenticated key may sign) unless
 *  host_pinned is true: never record or attribute them as a verified sender address when host_pinned is false. */
export declare function openPulledItem(item: PulledItem, encKey: EncKey, o?: {
    senderKeys?: (host: string) => readonly string[] | undefined;
}): Promise<OpenedItem>;
export declare const wireHash: (wire: Uint8Array) => string;
export interface StatelessRelayClientOptions extends RelayContext {
    encKey: EncKey;
    /** The relay key you pinned (relay set --key / Nexus config); when set, every push accept is verified against it. */
    relayPubkey?: string;
}
/** A recipient host for one envelope: its pinned host key, and its X25519 key (else fetched and verified via getEncKey). */
export interface SendTarget {
    host_pubkey: string;
    enc_pub?: string;
    host?: string;
}
export interface SendTargetResult {
    host_pubkey: string;
    status: string;
    seq: number | null;
    wire_hash: string;
    accept_verified: boolean;
}
/** items: the exact batch pushed. Sealing is randomized, so a retry MUST re-push these same bytes (repush): a fresh seal of the
 *  same envelope id is refused by relay-cf as rejected:conflict for any target that already holds it. */
export interface SendResult {
    envelope: Envelope;
    item_id: string;
    targets: SendTargetResult[];
    results: PushResult[];
    items: PushItem[];
}
export declare function createStatelessRelayClient(opts: StatelessRelayClientOptions): {
    host: string;
    project: string;
    publicKey: string;
    encPublicKey: string;
    signRequest: (method: "GET" | "POST", pathAndQuery: string, body?: string) => Promise<Record<string, string>>;
    buildAndSignEnvelope: (input: BuildEnvelopeInput) => Promise<Envelope>;
    sealForTarget: (envelope: Envelope, targetEncPub: string) => Promise<Envelope>;
    sendEnvelope: (input: BuildEnvelopeInput | Envelope, targets: SendTarget[]) => Promise<SendResult>;
    repush: (items: PushItem[]) => Promise<Omit<SendResult, "envelope">>;
    pull: (o?: {
        after?: number;
        limit?: number;
        epoch?: string;
    }) => Promise<PullPage>;
    openItem: (item: PulledItem, o?: {
        senderKeys?: (host: string) => readonly string[] | undefined;
    }) => Promise<OpenedItem>;
    ackThrough: (o: {
        epoch: string;
        through: number;
    }) => Promise<{
        acked_through: number;
        deleted: number;
        head_seq: number;
    }>;
    getEncKey: (q: {
        pubkey: string;
    } | {
        host: string;
    }) => Promise<EncKeyAnswer | null>;
    publishEncKey: (o?: {
        now?: number;
        ttlMs?: number;
    }) => Promise<{
        ad: EncAdRecord;
        sig: string;
    }>;
    getDirectory: (q?: {
        owner_fp?: string;
        since_gen?: number;
    }) => Promise<unknown>;
    getOwnerDirectory: (q?: {
        owner_fp?: string;
        since_gen?: number;
    }) => Promise<unknown>;
    relayInfo: (o?: {
        signed?: boolean;
    }) => Promise<RelayInfo>;
};
export type StatelessRelayClient = ReturnType<typeof createStatelessRelayClient>;
