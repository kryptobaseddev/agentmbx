import { z } from "zod";
import type { Store } from "./store.ts";
import { type IdentityTakeoverApproval } from "./identity-takeover.ts";
declare const descriptorSchema: z.ZodObject<{
    v: z.ZodLiteral<1>;
    cli: z.ZodString;
    session_id: z.ZodString;
    lease_session_id: z.ZodString;
    control_key: z.ZodString;
    mcp_pid: z.ZodNumber;
    mcp_start: z.ZodString;
    parent_pid: z.ZodNumber;
    parent_start: z.ZodString;
    agent: z.ZodUnion<readonly [z.ZodString, z.ZodLiteral<"">]>;
    generation: z.ZodNullable<z.ZodString>;
}, z.core.$strict>;
export type IdentityControlDescriptor = z.infer<typeof descriptorSchema>;
declare const requestSchema: z.ZodObject<{
    v: z.ZodLiteral<1>;
    id: z.ZodString;
    action: z.ZodEnum<{
        claim: "claim";
        release: "release";
        takeover: "takeover";
    }>;
    name: z.ZodOptional<z.ZodString>;
    approval: z.ZodOptional<z.ZodObject<{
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
    }, z.core.$strict>>;
    target: z.ZodObject<{
        v: z.ZodLiteral<1>;
        cli: z.ZodString;
        session_id: z.ZodString;
        lease_session_id: z.ZodString;
        control_key: z.ZodString;
        mcp_pid: z.ZodNumber;
        mcp_start: z.ZodString;
        parent_pid: z.ZodNumber;
        parent_start: z.ZodString;
        agent: z.ZodUnion<readonly [z.ZodString, z.ZodLiteral<"">]>;
        generation: z.ZodNullable<z.ZodString>;
    }, z.core.$strict>;
    requester_pid: z.ZodNumber;
    requester_start: z.ZodString;
    created_at: z.ZodNumber;
    expires_at: z.ZodNumber;
    status: z.ZodLiteral<"pending">;
}, z.core.$strict>;
export type IdentityControlRequest = z.infer<typeof requestSchema>;
export type IdentityControlReceipt = Omit<IdentityControlRequest, "status"> & {
    status: "pending" | "completed" | "failed";
    completed_at?: number;
    result?: unknown;
    error?: string;
};
export declare const identityControlKey: (cli: string, sessionId: string) => string;
export declare const identityRequestKey: (id: string) => string;
export declare const identityGeneration: (token?: string) => string | null;
export declare function publishIdentityControl(store: Store, descriptor: IdentityControlDescriptor): void;
export declare function findIdentityControl(store: Store, cli: string, sessionId: string): IdentityControlDescriptor;
export declare function listIdentityControls(store: Store): IdentityControlDescriptor[];
export declare function identityControlAliases(store: Store, controlKey: string): IdentityControlDescriptor[];
export declare function removeIdentityControl(store: Store, controlKey: string): void;
/**
 * valid: proven. invalid: a definite refusal (a process is gone or reborn, or the ancestry provably misses the provider).
 * unknown: the evidence could not be read (ps failed or timed out); retry it, never treat it as either answer (T340).
 */
export type CallerVerdict = "valid" | "invalid" | "unknown";
export interface CallerProof {
    at: number;
    valid: boolean;
    state: CallerVerdict;
}
/** All process inspection precedes the operation's transaction. Missing proof never authorizes it. */
export declare function inspectIdentityControlCaller(target: IdentityControlDescriptor, requesterPid: number, requesterStart: string): CallerProof;
export declare function submitIdentityControl(store: Store, target: IdentityControlDescriptor, action: "claim" | "release" | "takeover", name?: string, approval?: IdentityTakeoverApproval): IdentityControlRequest;
export declare function pendingIdentityControls(store: Store, controlKey: string): IdentityControlRequest[];
/** Mutation and receipt share a transaction; failed callbacks roll back before the failure receipt. */
export declare function consumeIdentityControl(store: Store, request: IdentityControlRequest, current: IdentityControlDescriptor, proof: {
    at: number;
    valid: boolean;
}, operation: () => unknown, rollbackState: () => void): IdentityControlReceipt | null;
export declare function identityControlReceipt(store: Store, id: string): IdentityControlReceipt | null;
export declare function readIdentityControlReceipt(home: string, id: string): IdentityControlReceipt | null;
/** Settle an abandoned request only after excluding an in-flight writer. Never execute it. */
export declare function resolveIdentityControlReceipt(home: string, id: string): IdentityControlReceipt | null;
export {};
