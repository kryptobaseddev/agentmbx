import { z } from "zod";
import type { IdentityControlDescriptor } from "./identity-control.ts";
import { type IdentityLease, type IdentityLeases } from "./identity-leases.ts";
import type { MbxNode } from "./node.ts";
export declare const identityTakeoverPayloadSchema: z.ZodObject<{
    v: z.ZodLiteral<1>;
    type: z.ZodLiteral<"identity-takeover">;
    id: z.ZodString;
    owner_fp: z.ZodString;
    host: z.ZodString;
    host_fp: z.ZodString;
    name: z.ZodString;
    previous: z.ZodObject<{
        generation: z.ZodString;
        cli: z.ZodString;
        session_id: z.ZodString;
        key_fp: z.ZodString;
        pid: z.ZodNumber;
        start: z.ZodString;
    }, z.core.$strict>;
    claimant_hash: z.ZodString;
    claimant_cli: z.ZodString;
    claimant_session: z.ZodString;
    claimant_lease_session: z.ZodString;
    claimant_key: z.ZodString;
    issued_at: z.ZodNumber;
    expires_at: z.ZodNumber;
}, z.core.$strict>;
export declare const identityTakeoverApprovalSchema: z.ZodObject<{
    payload: z.ZodObject<{
        v: z.ZodLiteral<1>;
        type: z.ZodLiteral<"identity-takeover">;
        id: z.ZodString;
        owner_fp: z.ZodString;
        host: z.ZodString;
        host_fp: z.ZodString;
        name: z.ZodString;
        previous: z.ZodObject<{
            generation: z.ZodString;
            cli: z.ZodString;
            session_id: z.ZodString;
            key_fp: z.ZodString;
            pid: z.ZodNumber;
            start: z.ZodString;
        }, z.core.$strict>;
        claimant_hash: z.ZodString;
        claimant_cli: z.ZodString;
        claimant_session: z.ZodString;
        claimant_lease_session: z.ZodString;
        claimant_key: z.ZodString;
        issued_at: z.ZodNumber;
        expires_at: z.ZodNumber;
    }, z.core.$strict>;
    sig: z.ZodString;
}, z.core.$strict>;
export type IdentityTakeoverPayload = z.infer<typeof identityTakeoverPayloadSchema>;
export type IdentityTakeoverApproval = z.infer<typeof identityTakeoverApprovalSchema>;
/**
 * True when the live holder is this control endpoint, or another MCP under the same OpenCode serve.
 * A different serve (opencodeProviderPid, or the holder's parent when that walk cannot name one) is not this session's own MCP.
 * When neither the walk nor the parent can be read, stay locked so a missing process table cannot skip the T469 guard.
 */
export declare function sameLiveProvider(holderPid: number, claimant: Pick<IdentityControlDescriptor, "mcp_pid" | "parent_pid">, table?: Map<number, import("./proc.ts").Proc>): boolean;
/** The OpenCode serve that owns pid, or its parent when the serve walk cannot name one. */
export declare function providerLabel(pid: number, table?: Map<number, import("./proc.ts").Proc>): string;
/** T469: a live holder under this session's own provider is the caller's own MCP, and force is not consent to replace it. */
export declare function refuseSelfTakeover(row: IdentityLease, claimant: IdentityControlDescriptor, evidence?: import("./identity-leases.ts").ProcessEvidence, lastActivity?: number): void;
export declare function buildIdentityTakeover(node: MbxNode, claimant: IdentityControlDescriptor, name: string): IdentityTakeoverPayload;
/** Caller prepares claimant process evidence first. Release, replacement, audit and nonce commit together. */
export declare function applyIdentityTakeover<T>(node: MbxNode, leases: IdentityLeases, approval: IdentityTakeoverApproval, claimant: IdentityControlDescriptor, operation: () => T): T;
