import type { SendResult } from "./core.ts";
import { hudStatusV2, type HudStatus } from "./hud.ts";
import { findIdentityControl, type IdentityControlReceipt } from "./identity-control.ts";
import type { IdentityTakeoverApproval } from "./identity-takeover.ts";
import { type MbxNode } from "./node.ts";
/** `send --json`. */
export declare function sendJson(r: SendResult): Record<string, unknown>;
export interface InboxFlags {
    all?: boolean;
    newest?: boolean;
    closed?: boolean;
    since?: string;
    limit?: string;
    needsReply?: boolean;
    from?: string;
}
/** `inbox --json` for `me` (call inside its lease). */
export declare function inboxJson(node: MbxNode, me: string, f: InboxFlags): Record<string, unknown>[];
/** Resolve a HUD snapshot by explicit session or by the invoking process. RPC defaults to v1. */
export declare function statusHudJson(node: MbxNode, cli: string | undefined, session: string | undefined, schema?: string): HudStatus | ReturnType<typeof hudStatusV2>;
/** `agents`: one tab-separated line per agent (it has no --json). */
export declare function agentsLines(node: MbxNode): string[];
/** `identity claim|release|takeover --json`: submit to the session's MCP holder and wait up to waitMs for its receipt. exit 75 = pending. */
export declare function identityRequest(node: MbxNode, action: "claim" | "release" | "takeover", cli: string, session: string, name: string | undefined, waitMs: number, o?: {
    approve?: (target: ReturnType<typeof findIdentityControl>) => Promise<IdentityTakeoverApproval>;
    note?: (line: string) => void;
    role?: string;
    expectedEpoch?: number;
    expectedGeneration?: string;
    requestId?: string;
}): Promise<{
    json: Record<string, unknown>;
    exitCode: number;
    receipt: IdentityControlReceipt;
}>;
/** T1024: the lead seat refusal code a failed identity request's message leads with (LEAD_EPOCH_STALE, LEAD_SEAT_HELD, ...). */
export declare const leadRefusalCode: (error: string | undefined) => string | undefined;
/** The JSON and exit code the CLI prints for an identity request receipt. T1024: a completed one also carries its result as
 *  `identity` (with `name` and `state` beside `agent`, for readers such as CLEO's parseIdentity) and `seat_epoch`, `unread` and
 *  `succeeded_to` at the top level; a failed one its seat refusal code as `error_code`. Every receipt field stays. */
export declare function identityReceiptJson(receipt: IdentityControlReceipt): {
    json: Record<string, unknown>;
    exitCode: number;
};
