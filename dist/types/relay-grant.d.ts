import type { MbxNode } from "./node.ts";
export interface RelayGrantConfig {
    relay: string;
    nexus_api: string;
    enrolment_id: string;
}
/** What kv `relay-grant:<relay>` holds: never the grant itself. */
export interface RelayGrantState {
    state: "ok" | "unavailable";
    at: string;
    /** ok: the grant in use. */
    exp?: string;
    refresh_after?: string;
    /** ok: the last refresh failed but the cached grant is still in date. unavailable: why there is no usable grant. */
    detail?: string;
    status?: number;
}
export type RelayGrantResult = {
    need: false;
} | {
    need: true;
    grant: string;
} | {
    need: true;
    grant: null;
    why: string;
    status?: number;
};
export declare const sameRelay: (a: string, b: string) => boolean;
/** relay_grant from config.json: null when absent, { error } when present but unusable (so the caller fails closed). */
export declare function relayGrantConfig(node: MbxNode): RelayGrantConfig | {
    error: string;
    relay?: string;
} | null;
export declare const _resetRelayGrantsForTests: () => void;
export declare function relayGrantState(node: MbxNode, relay: string): RelayGrantState | null;
/**
 * The grant to send on every hop to this relay. need:false: relay_grant is not set for this relay (hops unchanged).
 * need:true with grant null: relay_grant is set but no in-date grant is available; the caller must not contact the relay.
 */
export declare function relayGrantFor(node: MbxNode, relay: string, f?: typeof fetch, o?: {
    force?: boolean;
}): Promise<RelayGrantResult>;
/** The relay answered 401 to a hop that carried a grant: fetch a fresh one on the next pass. */
export declare function relayGrantRefused(node: MbxNode, relay: string): void;
/** Doctor lines for relay_grant (G14). Never shows the grant. */
export declare function relayGrantChecks(node: MbxNode, relay: string | null, now?: number): {
    level: "ok" | "fail" | "warn" | "info";
    label: string;
    fix?: string;
}[];
