import { PATH_FLAG_PREFIX, type SyncSnapshot } from "./sync-projection.ts";
export declare const LINK_KEY = "sync.link";
export declare const STATE_KEY = "sync.state";
export { PATH_FLAG_PREFIX };
export interface SyncLink {
    v: 1;
    sync_url: string;
    contract: {
        min: number;
        max: number;
    };
    /** Set by local enrolment when the spoken schema lists HostReport.project_paths. Never by a SyncAck. */
    project_paths?: boolean;
    /** Set when an in-range SyncAck stores a contract max >= 2. A later lower ack leaves it set; it is ignored below contract 2. A SyncAck never sets project_paths. */
    project_leads?: boolean;
}
/** T789: a pending body older than this is rebuilt, not re-sent, so a host back from an offline gap never reports old state as current. */
export declare const PENDING_STALE_MS = 60000;
export interface Kv {
    get(k: string): string | undefined;
    set(k: string, v: string): void;
}
/** Signs one POST attempt. `timestamp` and `nonce` run at send time, including a retry of a stored body. */
export interface SyncSigner {
    hostId: string;
    /** Scheme, host, and port only. No path and no trailing slash. */
    apiOrigin: string;
    /** Ed25519 signature of the exact UTF-8 string, standard base64. */
    sign(message: string): string;
    /** Unix seconds. */
    timestamp(): number;
    /** 32 random bytes, base64url. */
    nonce(): string;
}
/** The bytes the cloud verifies. No trailing newline. */
export declare function syncPopString(input: {
    apiOrigin: string;
    hostId: string;
    body: string;
    timestamp: string;
    nonce: string;
}): string;
/** 32 random bytes as base64url. A new value on every call. */
export declare function newSyncNonce(): string;
export interface SyncDeps {
    kv: Kv;
    fetch: typeof fetch;
    now: number;
    /** Called only when a new batch will be sent. Not called when unlinked, waiting, or resending. */
    source: (ctx: {
        now: string;
        seq: number;
        full: boolean;
        contract: number;
        contractAllowsProjectPaths: boolean;
        contractAllowsProjectLeads: boolean;
        contractAllowsRepo: boolean;
        sentReceipts: string[];
        lastAck?: string | null;
    }) => Omit<SyncSnapshot, "now" | "seq" | "full" | "contract" | "contractAllowsProjectPaths" | "contractAllowsProjectLeads" | "contractAllowsRepo" | "sentReceipts">;
    signer?: SyncSigner;
    audit?: (event: string, detail: Record<string, string | number | boolean>) => void;
}
export type SyncResult = {
    outcome: "unlinked";
} | {
    outcome: "sync.contract";
} | {
    outcome: "wait";
    next_at: number;
} | {
    outcome: "sync.cap";
} | {
    outcome: "sync.withheld";
} | {
    outcome: "acked";
    seq: number;
} | {
    outcome: "retry";
    seq: number;
} | {
    outcome: "sync.rejected";
    seq: number;
};
export declare function readLink(get: Kv["get"]): SyncLink | null;
export declare function postUrl(syncUrl: string): string;
export declare function syncOnce(o: SyncDeps): Promise<SyncResult>;
