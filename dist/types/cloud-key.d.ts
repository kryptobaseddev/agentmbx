import { type KeyPair } from "./crypto.ts";
export declare const CLOUD_KEY_FILE = "cloud.key";
export declare const CLOUD_ENROLMENT_FILE = "cloud-enrolment.json";
export declare const ENROL_CHALLENGE_PATH = "/v1/host/enrolments/challenge";
export declare const ENROL_PATH = "/v1/host/enrolments";
export declare const REVOKE_SESSION_PATH = "/revoke-session";
export declare const CLOUD_POP_PREFIX = "agentmbx-cloud-pop-v1";
export interface CloudCertificatePayload {
    v: 1;
    type: "cloud-key";
    host_pub: string;
    cloud_pub: string;
    aud: string;
    iat: number;
}
export interface CloudCertificate {
    payload: CloudCertificatePayload;
    sig: string;
}
export interface HostEnrolment {
    host_id: string;
    client_id: string;
    token_endpoint: string;
    jwks_uri: string;
    resources: {
        api: string;
        relay: string;
    };
    /** ADR-0003: where the daemon posts SyncBatch. Optional: older api builds leave it out. */
    sync_url?: string;
    /** ADR-0003: the contract range the api speaks. Optional, as sync_url. */
    contract?: {
        min: number;
        max: number;
    };
}
export type CloudPostResult = {
    kind: "json";
    status: number;
    body: unknown;
} | {
    kind: "network";
    message: string;
};
export interface CloudExchangeIO {
    postJson(url: string, body: unknown, headers: Record<string, string>): Promise<CloudPostResult>;
    now(): number;
    log(line: string): void;
}
export interface CloudExchangeOptions {
    home: string;
    hostKey: KeyPair;
    hostName: string;
    /** Configured login base. This is the certificate audience. */
    audience: string;
    /** Device-flow access token. Held in memory for the exchange, then revoked. */
    deviceToken: string;
}
/** Load the cloud key, or create it mode 0600. A corrupt file or a symlink is left untouched. */
export declare function loadOrCreateCloudKey(home: string): KeyPair;
/** Host-key certificate. `aud` is the client's login base, not a server-supplied URL. */
export declare function cloudCertificate(args: {
    hostKey: KeyPair;
    cloudPublicKey: string;
    aud: string;
    iat: number;
}): CloudCertificate;
/** Domain string the cloud key signs. The server checks this same byte string. */
export declare function cloudPopMessage(args: {
    nonce: string;
    hostPublicKey: string;
    cloudPublicKey: string;
    aud: string;
}): string;
/** JSON POST. Redirects are not followed. Headers are not logged. */
export declare function postJson(url: string, body: unknown, headers?: Record<string, string>): Promise<CloudPostResult>;
/**
 * Trade a device-flow session for an allowlisted enrolment.
 * Creates the cloud key first. Revokes on every path that holds a usable token.
 * Writes the enrolment file only after revoke succeeds.
 */
export declare function exchangeDeviceSession(opts: CloudExchangeOptions, io: CloudExchangeIO): Promise<{
    ok: boolean;
}>;
/** Reads `cloud.key` without creating it. A symlink is refused. A missing file is null. */
export declare function readCloudKey(home: string): KeyPair | null;
/** Reads `cloud-enrolment.json` without writing it. A missing or unreadable file is null. */
export declare function readCloudEnrolment(home: string): HostEnrolment | null;
