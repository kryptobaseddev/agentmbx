import { type Envelope } from "./envelope.ts";
import type { MbxNode } from "./node.ts";
import { type NexusSender } from "./nexus-sender.ts";
export interface RelayInfo {
    v: number;
    relay_pubkey: string;
    epoch: string;
    limits: {
        max_batch: number;
        max_pull: number;
        retention_days: number;
        max_item_bytes: number; /** H1: the relay's poll floor, when advertised. */
        min_poll_ms?: number;
    };
    /** Present only for a signed request from a host the relay's store has enrolled: what that store holds for it. A relay
     *  older than T168 omits `enc_ad`. */
    you?: {
        host: string;
        pubkey: string;
        enc_ad?: {
            enc_pub: string | null;
            exp: string | null;
            v1: string | null;
        } | null;
    };
}
/** grant: the Nexus grant_v1 every hop of this session carries as x-mbx-grant (relay-grant.ts), when one is configured for this relay. */
export interface RelaySession {
    relay: string;
    info: RelayInfo;
    f: typeof fetch;
    grant?: string; /** the status of the answer grantAnswer recorded as grant-refused this session, so a later check does not overwrite it */
    grantNote?: number;
    /** False when the changed sender list still needs a retry. */
    sendersPublished?: boolean;
    /** Only this sender may exchange mail over the organization route. */
    nexus?: NexusSender;
}
/** A LAN row moves to the relay after this many failed LAN attempts (spec §10). */
export declare const RELAY_AFTER_ATTEMPTS = 2;
/** Sender-side grace after the relay's retention before an unconfirmed relay delivery is reported (spec §3). */
export declare const RELAY_DEADLINE_GRACE_MS: number;
/** What the last relay pass found, for doctor (T168): the truth about why relay mail moves or waits. */
export interface RelayState {
    /** `at`: since when (the first pass that found this state). */
    state: "ok" | "unreachable" | "key-mismatch" | "enrol-failed" | "enc-ad-failed" | "clock-skew" | "refused-after-enrol" | "grant-invalid" | "grant-refused";
    at: string;
    detail?: string;
    /** grant-invalid, grant-refused: what to do about it (never carries the grant). */
    fix?: string;
    status?: number;
    relay_fp?: string;
    epoch?: string;
    /** clock-skew, refused-after-enrol: when the daemon tries to enrol again (exponential backoff). */
    next_at?: string;
    /** ok: the relay still serves a v1 pair for another enc key of this host and does not take v1 updates (its fingerprint). */
    v1_stale?: string | null;
    /** ok: the relay's /v1 enc-key publish answers this status (retired or failing); v1 is retried at the daily refresh. */
    v1_down?: number | null;
    /** Expiry of this host's v2 enc-key ad at the relay; null when the relay is too old to store one. */
    enc_ad_exp?: string | null;
}
/** T788: kv key holding when this host last completed a relay pull (ISO), reported to the cloud as relay.last_pull_at. */
export declare const RELAY_LAST_PULL_KEY = "relay.last_pull_at";
export declare function relayState(node: MbxNode, relay: string): RelayState | null;
export declare function relayInfo(relay: string, f?: typeof fetch): Promise<RelayInfo | null>;
/**
 * How to use this relay this tick. v1 is allowed only for a relay that answers 404 to /v2/relay/info and never spoke v2
 * to us (no pinned key): v1 has no signed storage receipt, so falling back after a key change, an enrolment failure
 * or an error would lose mail silently. Anything else that is not a usable v2 session skips the relay for this tick.
 */
export declare function relayRoute(node: MbxNode, relay: string, f?: typeof fetch, mail?: {
    sender: NexusSender;
    token: string;
}): Promise<{
    mode: "v2";
    session: RelaySession;
} | {
    mode: "v1";
} | {
    mode: "skip";
    why: string;
}>;
/** `relay set --key` accepts a fingerprint as `agentmbx relay serve` prints it (any case, with or without dashes) or the
 *  full base64 relay public key. Null when it is neither. */
export declare function parseRelayFingerprint(s: string): string | null;
/**
 * `agentmbx relay set <url> [--key <fingerprint>]` (spec §1). With --key, the relay must serve exactly that key or
 * nothing is pinned (fail closed); an unreachable relay records the expectation, and the daemon then pins only that key.
 * Without --key the served key is pinned now and shown, so the owner can compare it; a key that differs from the one
 * already pinned is refused until the owner confirms it with --key.
 */
export declare function relayPin(node: MbxNode, relay: string, key?: string, f?: typeof fetch): Promise<{
    ok: boolean;
    message: string;
}>;
/**
 * Open a v2 session for this tick: check the relay key against the pin (T168: `relay set --key`, else first use; a
 * changed key stops relay use), notice an epoch change, hand the relay any key rotation it has not seen, make sure the
 * relay's store has this host enrolled and its current enc-key ad, and publish the senders it accepts. Null: nothing
 * goes over the relay this tick, and relayState says why.
 */
/** checkedGrant: relayRoute already settled the grant (re-read and one retry done); a direct caller checks here. */
export declare function relayOpen(node: MbxNode, relay: string, f?: typeof fetch, given?: RelayInfo, checkedGrant?: string, nexus?: NexusSender): Promise<RelaySession | null>;
/** Enrolment retries after a likely clock skew: 1 min, doubling, at most 1 h. */
export declare const ENROL_BACKOFF_BASE_MS = 60000, ENROL_BACKOFF_MAX_MS = 3600000;
/** The reason prefix doctor reports as a replayed (rolled-back) enc-key ad. */
export declare const ROLLBACK_REASON = "rolled back";
/**
 * The verdict on a relay's enc-key answer for a peer: its key, or null with the reason recorded for doctor
 * (`relay-enc-rejected:<host>`, cleared once a valid ad arrives or the key is pinned) and an audit when a served ad was
 * refused. Rollback guard: the newest accepted ad per peer host key is remembered (`relay-enc-newest:<host key>`), and an
 * ad that is not newer yet names another enc key is refused. The relay may replay any unexpired ad, so without this an
 * enc.key regenerated under the same host key could be rolled back to one nobody holds. An older ad naming the same
 * key changes nothing and is accepted (a publisher's clock may step back).
 */
export declare function relayEncVerdict(node: MbxNode, peer: {
    host: string;
    pubkey: string;
}, status: number, got: {
    enc_pub: string;
    iat?: string;
} | {
    reason: string;
}): string | null;
/**
 * Push outbox rows the LAN could not deliver (≥ RELAY_AFTER_ATTEMPTS failures, backoff due). Runs before the LAN pass,
 * so a due row tries the relay first and then the LAN, under one shared backoff.
 */
export declare function relayPushOutbox(node: MbxNode, s: RelaySession, now?: number, only?: string): Promise<{
    accepted: number;
    rejected: number;
}>;
/** Delivery receipts owed to hosts the LAN could not reach go over the relay as `receipt` items (spec §9). */
export declare function relayPushReceipts(node: MbxNode, s: RelaySession, now?: number): Promise<number>;
/**
 * The relay went back in time (a new epoch, a queue head below our checkpoint, or BAD_ACK): unsettled relay-accepted
 * rows go back to the outbox to be re-pushed (their persisted bytes make them duplicates if the relay still has them),
 * and our receive position restarts at 0 (receive() and acceptReceipt() dedup what we already have). Each row stays in
 * relay_sent as `repush` with its relay deadline (T167), so the LAN's 72 h give-up never drops mail the relay accepted
 * (the target may need days to come back and re-enrol); the deadline, a delivery receipt or an expiry notice ends it.
 */
export declare function relayEpochChanged(node: MbxNode, relay: string, epoch: string, why: "epoch" | "rewind"): void;
/** The host an envelope says it comes from: the host receive() checks the pairing of. */
export declare const envelopeHost: (e: Envelope | null) => string;
export declare function quarantineRelayItem(node: MbxNode, relay: string, epoch: string, it: {
    seq: number;
    kind: string;
    item_id: string;
    sender_pubkey: string;
}, wire: Buffer, result: string): void;
/**
 * A relay expiry notice (§6, T167): the relay dropped an envelope we pushed because its target never collected it within
 * retention. Only the pinned relay key's signature counts, and only for the row with that message and that target key
 * (a row re-sealed for a rotated key is not the one that expired). The row ends `expired` with the alert the LAN outbox
 * sends after 72 h, and leaves the outbox if a re-push was pending. If the target already confirmed delivery (its pull
 * raced the sweep), the row settles instead and nobody is alarmed. A row already final makes the notice a duplicate.
 */
export declare function applyExpiryNotice(node: MbxNode, relay: string, v: unknown, from: string, now?: number): string;
/**
 * Items quarantined only because their sender was not paired yet get another chance once it is: once the host the
 * envelope names is paired with the key that pushed it (T333). The sender key being paired is not enough. receive()
 * checks the envelope's host, so a key paired under another host name (the published allowlist lets it push, but the
 * envelope names a host we never paired) failed again and was re-quarantined, and audited, on every tick. Now a retried
 * item either lands or fails for another reason, and is never retried again. V1 has no relay sender key.
 * The named host must be paired and receive() verifies its signature against that pin before delivery.
 */
export declare function retryUnpairedQuarantine(node: MbxNode, relay: string): number;
/** Pull, process in seq order, checkpoint, then ack (spec §4). Returns how many items were accepted. */
export declare function relayReceive(node: MbxNode, s: RelaySession): Promise<number>;
/**
 * Settle relay-accepted rows whose target reported delivery (T218), and enforce the sender-side deadline: a row the
 * target never confirmed by accepted_at + retention + grace alerts its sender, without waiting on the relay (§3).
 */
export declare function relaySettle(node: MbxNode, now?: number): {
    settled: number;
    unconfirmed: number;
};
