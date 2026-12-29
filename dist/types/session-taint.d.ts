import { type ContentRoot, type ProvenanceSources, type ExternalExposure } from "./envelope.ts";
import { type Signed } from "./policy.ts";
import type { Store } from "./store.ts";
/** One still-live agent-to-agent exposure. Release and claim restore this list (T346). */
/** `id` (T785): the message that carried this depth, so a sender can be told where its depth came from. */
export interface SessionTaintHop {
    hop: number;
    from: string;
    at: number;
    id?: string;
}
/**
 * The live outside exposure for one conversation. Older writers kept hop history in
 * `relay_depth`. New reads use a separate record even when there is no external exposure.
 */
export interface SessionTaint {
    v: 1;
    cli: string;
    session_id: string;
    /** Root exposure, epoch milliseconds. The record is live while now - root < EXTERNAL_TAINT_MS. */
    root: number;
    from: string;
    id: string;
    how: ExternalExposure["how"];
    relay_depth: SessionTaintHop[];
}
/**
 * Kv key `taint:<cli>:<session_id>`. Either part may contain a colon; both are encoded
 * so `a:b` + `c` and `a` + `b:c` are different keys.
 */
export declare function taintKey(cli: string, sessionId: string): string;
/** The conversation's live taint, or null when the key is missing, malformed, or an hour past its root. */
export declare function readSessionTaint(store: Store, cli: string, sessionId: string, now?: number): SessionTaint | null;
/** Approval must distinguish absent/valid expired state from corrupt or unreadable taint. */
export declare function sessionUntainted(store: Store, cli: string, sessionId: string, now?: number): boolean;
/** Write a live record. An expired root deletes the key. Anything else that is not live throws and leaves the old value. */
export declare function writeSessionTaint(store: Store, record: SessionTaint, now?: number): void;
/** Durable source lineage and first local raw/derived disclosure times; persona and transport are not keys. */
export interface SessionExposure {
    v: 2;
    host: string;
    cli: string;
    session_id: string;
    generation: number;
    unknown: boolean;
    roots: {
        source: ContentRoot;
        first_raw_at: number | null;
        raw_at: number | null;
        derived_at: number | null;
        last_message_id: string;
        last_read_at: number;
    }[];
}
/** No record, legacy state and failed reads are unknown; callers must not interpret null as clean. */
export interface SessionExposureRead {
    record: SessionExposure | null;
    reason: string | null;
}
/** Read observation-only history without expiring or declassifying any source. */
export declare function readSessionExposure(store: Store, host: string, cli: string, sessionId: string, now?: number): SessionExposureRead;
/**
 * Atomically union validated roots and record local disclosures, never evicting roots or clearing unknown history.
 * Reads store evidence in S2; clearance does not alter approval or the v1 fence before S6 activation.
 */
export declare function recordSessionExposure(store: Store, host: string, cli: string, sessionId: string, input: unknown, sources: ProvenanceSources, now?: number, disclosure?: "payload" | "summary" | "reply"): SessionExposureRead;
/** Exact daemon-resolved conversation/project; never a persona or a wildcard. */
export interface ExposureScope {
    host: string;
    cli: string;
    session_id: string;
    project_key: string;
}
/** Owner acceptance of the complete current snapshot, with no policy class or future-facing selector. */
export interface SessionClearance {
    v: 2;
    type: "session-clearance";
    id: string;
    owner_fp: string;
    project_key: string;
    exposure: SessionExposure;
    effect: "clear" | "attest";
    reason: string;
    iat: string;
    exp: string;
}
/** Validation is separate from activation: S2 stores evidence, never changes v1 approval or taint. */
export interface ClearanceResult {
    ok: boolean;
    reason: string;
    already_applied?: boolean;
}
/** Capture all current exposures in one read snapshot before requesting the owner's signature. */
export declare function buildSessionClearance(store: Store, scope: ExposureScope, ownerPub: string, effect: "clear" | "attest", reason: string, ttlMs?: number, now?: number): SessionClearance;
/** Verify owner, scope, finite expiry, revocation and the complete unchanged current exposure generation. */
export declare function validateSessionClearance(store: Store, value: unknown, scope: ExposureScope, now?: number): ClearanceResult;
/** Atomic signature/snapshot recheck after the prompt; applying again never extends expiry or rewrites history. */
export declare function acceptSessionClearance(store: Store, signed: Signed<SessionClearance>, scope: ExposureScope, now?: number): ClearanceResult;
/** Observation-only lookup; future enforcement must still check an independently authorized action/request. */
export declare function currentSessionClearance(store: Store, scope: ExposureScope, now?: number): Signed<SessionClearance> | null;
/** CLI refusal: `--origin agent` must not send while this conversation is tainted. */
export declare function refuseAgentOrigin(taint: SessionTaint): string;
/** Same facts the MCP send warning reports, for a CLI send that inherited the stored root. */
export declare function taintSendWarning(taint: SessionTaint): string;
/** A sender that passed `--origin external` declares the body first-hand, even when a taint is also live. */
export declare function declaredOriginWarning(taint: SessionTaint | null): string;
/** T738: the warning when an origin "external" declaration names no outside payload and is sent as agent mail. */
export declare const UNEVIDENCED_EXTERNAL: string;
