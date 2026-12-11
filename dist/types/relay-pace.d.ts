import type { MbxNode } from "./node.ts";
export declare const DEFAULT_RELAY_POLL_MS = 2000;
export declare const DEFAULT_RELAY_IDLE_FACTOR = 4;
export declare const _resetRelayPaceForTests: () => void;
/** The relay's advertised floor as relayOpen stored it (0 when it advertises none). */
export declare function advertisedMinPoll(node: MbxNode, relay: string): number;
/** Called from relayOpen with the info it fetched: keep the advertised floor (only written when it changes). */
export declare function rememberMinPoll(node: MbxNode, relay: string, advertised: unknown): void;
export declare function relayPollMs(node: MbxNode, relay: string, env?: NodeJS.ProcessEnv): number;
/** Absolute ceiling on the idle interval (MBX_RELAY_IDLE_MAX_MS, default 60 s). The poll floor itself is never exceeded by this cap. */
export declare const DEFAULT_RELAY_IDLE_MAX_MS = 60000;
/** Outbound rows the relay should take now (the same selection relayPushOutbox / relayPushReceipts make). */
export declare function relayWorkDue(node: MbxNode, now?: number): boolean;
export interface RelayDue {
    due: boolean;
    why: "first" | "interval" | "outbound" | "wait" | "retry-after";
    interval_ms: number;
    next_at: number;
}
export declare function relayDue(node: MbxNode, relay: string, now?: number, env?: NodeJS.ProcessEnv): RelayDue;
/** Seconds or an HTTP date; capped at 1 h. */
export declare function retryAfterMs(v: string | null, now?: number): number | null;
export type RelayTick = {
    ran: false;
    due: RelayDue;
} | {
    ran: true;
    due: RelayDue;
    mode: "v2" | "v1" | "skip";
    why?: string;
    moved: number;
};
/**
 * One daemon tick's relay work (v2 push and receive), when due. A v1-only relay reports mode "v1" and the caller runs its
 * v1 drain after the LAN pass, as before. Every fetch of the pass is watched for 429 so Retry-After holds the next pass.
 */
export declare function relayTick(node: MbxNode, relay: string, o?: {
    now?: number;
    f?: typeof fetch;
    env?: NodeJS.ProcessEnv;
}): Promise<RelayTick>;
