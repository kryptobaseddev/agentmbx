export interface StatusSync {
    schema: "mbx.status/v2";
    mbx_version: string;
    identities: Array<{
        name: string;
        role: string;
        state: "live" | "idle" | "offline" | "pending" | "conflict" | "free" | "retired" | "unknown";
        registered: boolean;
        lease: {
            holder_cli: string;
            verified: boolean;
        } | null;
        unread: number;
        harness_cli: string;
        policy: {
            level: string;
            classes: string[];
        };
    }>;
    outbox_unsent: number;
    cloud: {
        relay_enrolled: boolean;
        last_ack: string | null;
        key_ad_expiry: string | null;
        account: string | null;
    };
    devices: Array<{
        host: string;
        reachability: "reachable" | "offline" | "unknown";
        last_presence: string | null;
    }>;
    projects: Array<{
        lead: {
            name: string;
            cli: string;
        } | null;
        members: string[];
    }>;
    resolved_by: "manual" | "alias" | "lease" | "project_match" | "ambiguous";
}
/** Copy only the allowlisted status fields. Returns undefined when the version or schema is not one the cloud can store. */
export declare function allowStatus(input: unknown): StatusSync | undefined;
