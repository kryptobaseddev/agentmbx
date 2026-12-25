import type { IdentityControlDescriptor } from "./identity-control.ts";
import { type IdentityLease, type IdentityLeases } from "./identity-leases.ts";
import type { MbxNode } from "./node.ts";
export type IdentityTakeoverPayload = {
    v: 1;
    type: "identity-takeover";
    id: string;
    owner_fp: string;
    host: string;
    host_fp: string;
    name: string;
    previous: {
        generation: string;
        cli: string;
        session_id: string;
        key_fp: string;
        pid: number;
        start: string;
    };
    claimant_hash: string;
    claimant_cli: string;
    claimant_session: string;
    claimant_lease_session: string;
    claimant_key: string;
    issued_at: number;
    expires_at: number;
};
export type IdentityTakeoverApproval = {
    payload: IdentityTakeoverPayload;
    sig: string;
};
/**
 * True when the live holder is this control endpoint, or another MCP under the same OpenCode serve.
 * A different serve (opencodeProviderPid, or the holder's parent when that walk cannot name one) is not this session's own MCP.
 * When neither the walk nor the parent can be read, stay locked so a missing process table cannot skip the T469 guard.
 */
export declare function sameLiveProvider(holderPid: number, claimant: Pick<IdentityControlDescriptor, "mcp_pid" | "parent_pid">, table?: Map<number, import("./proc.ts").Proc>): boolean;
/** The OpenCode serve that owns pid, or its parent when the serve walk cannot name one. */
export declare function providerLabel(pid: number, table?: Map<number, import("./proc.ts").Proc>): string;
/** T469: a live holder under this session's own provider is the caller's own MCP, and force is not consent to replace it. */
export declare function refuseSelfTakeover(row: IdentityLease, claimant: IdentityControlDescriptor, evidence?: import("./identity-leases.ts").ProcessEvidence, lastActivity?: number, ownProvider?: () => boolean): void;
export declare function buildIdentityTakeover(node: MbxNode, claimant: IdentityControlDescriptor, name: string): IdentityTakeoverPayload;
/** Caller prepares claimant process evidence first. Release, replacement, audit and nonce commit together. */
export declare function applyIdentityTakeover<T>(node: MbxNode, leases: IdentityLeases, approval: IdentityTakeoverApproval, claimant: IdentityControlDescriptor, operation: () => T): T;
