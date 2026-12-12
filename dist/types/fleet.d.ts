import type { Kv } from "./sync-client.ts";
export declare const FLEET_SINCE = 4;
export declare const FLEET_KEY = "fleet.cache";
/** The label a fleet row carries wherever it is shown, so a reader never mistakes it for a row this host verified. */
export declare const FLEET_SOURCE = "owner cloud fleet view";
export type FleetHealth = "green" | "amber" | "red";
export interface FleetAgent {
    name: string;
    role: string | null;
    cli: string | null;
    state: string;
    project_keys: string[];
}
export interface FleetHost {
    host_id: string;
    host_name: string;
    seq: number;
    state: "online" | "stale" | "offline";
    health: FleetHealth;
    last_sync_at: string | null;
    relay_last_pull_at: string | null;
    agents: FleetAgent[];
}
export interface FleetCache {
    digest: string;
    as_of: string;
    received_at: string;
    hosts: FleetHost[];
}
/** A SyncAck's `fleet`, validated; null when absent or malformed (a malformed fleet never touches the cache). */
export declare function parseFleet(v: unknown): {
    digest: string;
    as_of: string;
    hosts: FleetHost[];
} | null;
export declare function readFleet(get: Kv["get"]): FleetCache | null;
/**
 * Store a fleet from the cloud. Membership follows the cloud (a host it no longer lists is dropped), but a host row with a
 * lower seq than the one cached never replaces it, so an ack that raced a newer one cannot roll a host back.
 */
export declare function applyFleet(kv: Kv, fleet: {
    digest: string;
    as_of: string;
    hosts: FleetHost[];
}, nowMs: number): FleetCache;
export interface FleetReadAgent extends FleetAgent {
    address: string;
}
export interface FleetReadHost extends Omit<FleetHost, "agents" | "host_name"> {
    host: string;
    agents: FleetReadAgent[];
}
export interface FleetRead {
    source: typeof FLEET_SOURCE;
    /** When the cloud built this view, and how old the cached copy is. A cache older than a few minutes means this host stopped syncing. */
    as_of: string;
    age_seconds: number;
    digest: string;
    hosts: FleetReadHost[];
}
/** The fleet read CLEO Code and `mbx_agents` use: every host and agent the owner's cloud knows, labelled with its source and age. */
export declare function fleetRead(get: Kv["get"], nowMs?: number): FleetRead | null;
