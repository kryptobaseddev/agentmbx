import { type KeyPair } from "./crypto.ts";
import type { Envelope } from "./envelope.ts";
export declare const AGENT_NAME_RE: RegExp;
export declare const LEASE_CAPS: readonly ["task.assign", "decision", "broadcast", "alert", "inbox.read", "wake.request"];
export declare const MAX_LEASE_S = 3600, MIN_LEASE_S = 60, MAX_ENROLMENT_DAYS = 90;
export declare const LEASE_SKEW_MS = 300000;
export interface AgentEnrolment {
    v: 1;
    type: "agent-enrolment";
    id: string;
    project: string;
    iss: string;
    agent: string;
    host: string;
    agent_pub: string;
    caps: string[];
    max_lease_s: number;
    iat: string;
    exp: string;
}
export interface EnrolmentRevocation {
    v: 1;
    type: "agent-enrolment-revocation";
    project: string;
    enrolment_id: string;
    iss: string;
    iat: string;
}
export interface RelayIdentityLease {
    v: 1;
    type: "relay-identity-lease";
    project: string;
    relay_pubkey: string;
    enrolment_id: string;
    owner_fp: string;
    agent: string;
    host: string;
    agent_pub: string;
    session_pub: string;
    caps: string[];
    iat: string;
    exp: string;
    nonce: string;
}
/** What a relay-leased envelope carries in meta.relay_lease. */
export interface RelayLeaseProof {
    enrolment: {
        rec: AgentEnrolment;
        sig: string;
    };
    lease: RelayIdentityLease;
    lease_sig: string;
    session_sig: string;
}
export declare function checkEnrolment(rec: AgentEnrolment, sig: unknown, project: string, owners: string[], now?: number): string | null;
/** relay-cf verifyLeaseChain, synchronous. Null when the chain holds at `now`. */
export declare function verifyLeaseChain(x: {
    enrolment: {
        rec: AgentEnrolment;
        sig: string;
    };
    lease: RelayIdentityLease;
    lease_sig: string;
}, pins: {
    owner_pubs: string[];
    relay_pubs: string[];
}, now?: number): string | null;
export declare function makeEnrolment(o: {
    project: string;
    ownerPub: string;
    agent: string;
    host: string;
    agentPub: string;
    caps: string[];
    days: number;
    maxLeaseS: number;
    now?: number;
    random?: (n: number) => Buffer;
}): AgentEnrolment;
export declare const makeRevocation: (o: {
    project: string;
    enrolmentId: string;
    ownerPub: string;
    now?: number;
}) => EnrolmentRevocation;
export declare function agentKeyInit(home: string, name: string): {
    publicKey: string;
    created: boolean;
};
export declare function agentKey(home: string, name: string): KeyPair | null;
export interface StoredLease {
    relay: string;
    enrolment: {
        rec: AgentEnrolment;
        sig: string;
    };
    lease: RelayIdentityLease;
    lease_sig: string;
    session: KeyPair;
    renewed_at: string;
    stopped?: string;
}
export declare function storedLease(home: string, name: string): StoredLease | null;
export declare const saveLease: (home: string, name: string, s: StoredLease) => void;
/** The lease a send from `name` on `host` may attach now: not stopped, not expired, for this host and name. */
export declare function currentLease(home: string, name: string, host: string, now?: number): StoredLease | null;
/** Renew at 2/3 of the lease's lifetime. */
export declare const renewDue: (s: StoredLease | null, now?: number) => boolean;
/** POST <relay>/v2/agents/lease with a hop signed by the agent key and a fresh session key. 403 = revoked: the lease stops. */
export declare function renewLease(home: string, name: string, o: {
    relay: string;
    enrolmentId?: string;
    enrolment?: {
        rec: AgentEnrolment;
        sig: string;
    };
    ttlS?: number;
    caps?: string[];
    pinnedRelayPub?: string | null;
    f?: typeof fetch;
}): Promise<StoredLease>;
/** What the session key signs: the pre-sealing envelope (like sessionPayload in envelope.ts: transport sealing fills `enc` and
 *  swaps the body for ciphertext after signing, so verifiers pass the opened envelope) without its host signature, with
 *  session_sig blanked. */
export declare function relayLeasePayload(e: Envelope): string;
/** Attach the lease and session signature. Call last before the host signs (every meta change must come first). */
export declare function attachRelayLease(e: Envelope, s: StoredLease): Envelope;
export type RelayLeaseCheck = {
    ok: true;
    caps: string[];
    enrolment_id: string;
    project: string;
} | {
    ok: false;
    reason: string;
};
/** Receiver check (CLIENT-HOOKS.md step 5). The caller has already verified the sending host's envelope signature. */
export declare function checkRelayLease(e: Envelope, pins: {
    owner_pubs: string[];
    relay_pubs: string[];
}, receivedAtMs?: number): RelayLeaseCheck;
/** The project a relay base URL names (https://<host>/p/<project>), or null. */
export declare function projectOf(relay: string): string | null;
export declare function postOwnerRecord(relay: string, path: "/v2/agents/enrol" | "/v2/agents/revoke", rec: object, sig: string, f?: typeof fetch): Promise<Record<string, unknown>>;
/** T1012: one spelling for a relay URL: parsed (scheme and host lowercased, default port dropped, dot segments resolved), then
 *  trailing slashes stripped. A URL that does not parse is refused, never compared raw. */
export declare function relayUrlKey(u: string): string;
/** T1012: the relay key this host pinned for a relay URL. `relay set` stores the URL as typed, so pins match on relayUrlKey. A pin
 *  that cannot be checked (spellings of the URL pinned to different keys, or an owner-named key not pinned yet) throws, so the
 *  renewal is refused instead of skipping the check. A stored key whose URL does not parse cannot name this relay. */
export declare function pinnedRelayKey(kv: {
    k: string;
    v: string;
}[], relay: string): string | null;
export declare function renewDueLeases(home: string, pin: (relay: string) => string | null, now?: number, f?: typeof fetch): Promise<{
    renewed: string[];
    failed: {
        agent: string;
        error: string;
    }[];
}>;
