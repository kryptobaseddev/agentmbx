/** A grant is not used this close to its expiry (seconds), matching relay-cf's clock skew allowance. */
export declare const GRANT_EXPIRY_MARGIN_S = 60;
/** Default refresh point when Nexus sends no refresh_after: this long before exp (seconds). */
export declare const GRANT_DEFAULT_REFRESH_BEFORE_S: number;
/** relay-cf refuses a longer x-mbx-grant header. */
export declare const GRANT_MAX_CHARS = 4096;
/** A grant_v1 for this host. exp and refreshAfter are unix seconds. */
export interface NexusHostGrant {
    grant: string;
    exp: number;
    refreshAfter: number;
}
export type NexusGrantFetch = (url: string, init: {
    method: string;
    headers: Record<string, string>;
    redirect?: "error";
    signal?: AbortSignal;
}) => Promise<{
    status: number;
    json(): Promise<unknown>;
}>;
export interface NexusHostGrantSourceOptions {
    /** Nexus API origin, e.g. https://api.staging.cleocode.dev (only the origin is used). */
    apiUrl: string;
    /** The host enrolment id (POST /v1/host/enrolments returned it). */
    enrolmentId: string;
    /** Signs a UTF-8 message with the enrolled Ed25519 host key; returns base64 or base64url. */
    sign: (message: string) => string | Promise<string>;
    fetch?: NexusGrantFetch;
    /** Clock, ms. */
    now?: () => number;
    /** Random nonce (16-128 base64url chars). */
    nonce?: () => string;
    timeoutMs?: number;
}
/** A grant fetch failure. Carries the HTTP status (0 = transport) and Nexus's reason code, never the grant. */
export declare class NexusHostGrantError extends Error {
    readonly status: number;
    readonly reason: string | null;
    constructor(status: number, reason: string | null);
}
export declare function isEnrolmentId(id: unknown): id is string;
/** Nexus API origin check: https, or http only to a loopback host (local development). Null when unusable. */
export declare function nexusApiOrigin(raw: unknown): string | null;
/** The claims of a grant_v1 JWS, decoded WITHOUT verifying its signature (the relay verifies). For local sanity checks only. */
export declare function grantClaims(token: string): Record<string, unknown> | null;
export interface NexusHostGrantSource {
    /** The current grant: cached until refresh_after, refetched after it (or when forced); an in-date grant survives a failed refresh. */
    get(force?: boolean): Promise<NexusHostGrant>;
    /** exp / refreshAfter of the cached grant (no grant value), or null. */
    peek(): {
        exp: number;
        refreshAfter: number;
    } | null;
    /** The relay refused the grant: refetch on the next get() (the cached one is still served if that refetch fails while in date). */
    invalidate(): void;
    /** The last fetch failure, cleared by the next successful fetch (a cached grant may still be in use). */
    lastError(): NexusHostGrantError | null;
}
export declare function createNexusHostGrantSource(o: NexusHostGrantSourceOptions): NexusHostGrantSource;
