import { z } from "zod";
import type { Store } from "./store.ts";
export declare const APPROVAL_MAX_TTL_MS: number;
/** The host name Cleo Nexus sends mail under for one organization: nexus-<organization>. */
export declare const NEXUS_HOST_RE: RegExp;
declare const Action: z.ZodDiscriminatedUnion<[z.ZodObject<{
    name: z.ZodLiteral<"session-presence.bind">;
    params: z.ZodObject<{
        device: z.ZodString;
        organization_id: z.ZodUUID;
        owner_id: z.ZodUUID;
        device_id: z.ZodUUID;
        enrolment_id: z.ZodUUID;
        host_key: z.ZodString;
        expected_epoch: z.ZodInt;
        key_epoch: z.ZodInt;
    }, z.core.$strict>;
}, z.core.$strict>, z.ZodObject<{
    name: z.ZodLiteral<"session-presence.disable">;
    params: z.ZodObject<{
        device: z.ZodString;
        organization_id: z.ZodUUID;
        owner_id: z.ZodUUID;
        device_id: z.ZodUUID;
        enrolment_id: z.ZodUUID;
        host_key: z.ZodString;
        expected_epoch: z.ZodInt;
        key_epoch: z.ZodInt;
    }, z.core.$strict>;
}, z.core.$strict>, z.ZodObject<{
    name: z.ZodLiteral<"device.add">;
    params: z.ZodObject<{
        device: z.ZodString;
        device_key: z.ZodString;
    }, z.core.$strict>;
}, z.core.$strict>, z.ZodObject<{
    name: z.ZodLiteral<"account-key.takeover">;
    params: z.ZodObject<{
        old_key: z.ZodString;
        new_key: z.ZodString;
    }, z.core.$strict>;
}, z.core.$strict>, z.ZodObject<{
    name: z.ZodLiteral<"mail.connect">;
    params: z.ZodObject<{
        device: z.ZodString;
        sender_host: z.ZodString;
        sender_key: z.ZodString;
    }, z.core.$strict>;
}, z.core.$strict>], "name">;
export type ApprovalAction = z.infer<typeof Action>;
type SessionPresenceAction = Extract<ApprovalAction, {
    name: "session-presence.bind" | "session-presence.disable";
}>;
export declare function isSessionPresenceAction(action: ApprovalAction): action is SessionPresenceAction;
export declare function sessionPresenceApprovalState(action: SessionPresenceAction): string;
declare const Request: z.ZodObject<{
    v: z.ZodLiteral<1>;
    type: z.ZodLiteral<"owner-approval-request">;
    id: z.ZodString;
    owner_key: z.ZodString;
    action: z.ZodDiscriminatedUnion<[z.ZodObject<{
        name: z.ZodLiteral<"session-presence.bind">;
        params: z.ZodObject<{
            device: z.ZodString;
            organization_id: z.ZodUUID;
            owner_id: z.ZodUUID;
            device_id: z.ZodUUID;
            enrolment_id: z.ZodUUID;
            host_key: z.ZodString;
            expected_epoch: z.ZodInt;
            key_epoch: z.ZodInt;
        }, z.core.$strict>;
    }, z.core.$strict>, z.ZodObject<{
        name: z.ZodLiteral<"session-presence.disable">;
        params: z.ZodObject<{
            device: z.ZodString;
            organization_id: z.ZodUUID;
            owner_id: z.ZodUUID;
            device_id: z.ZodUUID;
            enrolment_id: z.ZodUUID;
            host_key: z.ZodString;
            expected_epoch: z.ZodInt;
            key_epoch: z.ZodInt;
        }, z.core.$strict>;
    }, z.core.$strict>, z.ZodObject<{
        name: z.ZodLiteral<"device.add">;
        params: z.ZodObject<{
            device: z.ZodString;
            device_key: z.ZodString;
        }, z.core.$strict>;
    }, z.core.$strict>, z.ZodObject<{
        name: z.ZodLiteral<"account-key.takeover">;
        params: z.ZodObject<{
            old_key: z.ZodString;
            new_key: z.ZodString;
        }, z.core.$strict>;
    }, z.core.$strict>, z.ZodObject<{
        name: z.ZodLiteral<"mail.connect">;
        params: z.ZodObject<{
            device: z.ZodString;
            sender_host: z.ZodString;
            sender_key: z.ZodString;
        }, z.core.$strict>;
    }, z.core.$strict>], "name">;
    summary: z.ZodString;
    requester: z.ZodObject<{
        agent: z.ZodString;
        host: z.ZodString;
    }, z.core.$strict>;
    executor_key: z.ZodString;
    scope: z.ZodObject<{
        project: z.ZodNullable<z.ZodString>;
        device: z.ZodNullable<z.ZodString>;
    }, z.core.$strict>;
    state: z.ZodNullable<z.ZodString>;
    iat: z.ZodString;
    exp: z.ZodString;
}, z.core.$strict>;
export type ApprovalRequest = z.infer<typeof Request>;
declare const Answer: z.ZodObject<{
    v: z.ZodLiteral<1>;
    type: z.ZodLiteral<"owner-approval-answer">;
    request: z.ZodString;
    request_hash: z.ZodString;
    decision: z.ZodEnum<{
        approve: "approve";
        deny: "deny";
    }>;
    approver: z.ZodString;
    rp_nonce: z.ZodString;
}, z.core.$strict>;
/** A passkey (WebAuthn) assertion over the answer; every binary field is the authenticator's own bytes, base64url. */
declare const Signed: z.ZodObject<{
    answer: z.ZodObject<{
        v: z.ZodLiteral<1>;
        type: z.ZodLiteral<"owner-approval-answer">;
        request: z.ZodString;
        request_hash: z.ZodString;
        decision: z.ZodEnum<{
            approve: "approve";
            deny: "deny";
        }>;
        approver: z.ZodString;
        rp_nonce: z.ZodString;
    }, z.core.$strict>;
    raw_id: z.ZodString;
    authenticator_data: z.ZodString;
    client_data_json: z.ZodString;
    signature: z.ZodString;
}, z.core.$strict>;
export type SignedAnswer = z.infer<typeof Signed>;
/** One approver from the owner's synced policy. public_key: P-256 SPKI DER, base64url. */
export interface Approver {
    id: string;
    credential_id: string;
    public_key: string;
    revoked: boolean;
}
export declare const toB64u: (key: string) => string;
export declare const requestHash: (r: ApprovalRequest) => string;
/** What the passkey signs as its challenge. */
export declare const answerChallenge: (a: z.infer<typeof Answer>) => string;
/** The one sentence the owner reads. The phone and this host both build it from the action, so nobody can supply another. */
export declare function approvalSummary(a: ApprovalAction): string;
export interface ApprovalInput {
    action: ApprovalAction;
    requester: ApprovalRequest["requester"];
    ownerKey: string;
    executor: {
        publicKey: string;
        privateKey: string;
    };
    project?: string | null;
    state?: string | null;
    ttlMs?: number;
    now?: number;
}
/** Create, sign and keep a request. ownerKey and executor keys are this host's usual base64 keys. */
export declare function createApproval(store: Store, o: ApprovalInput): {
    request: ApprovalRequest;
    sig: string;
};
/** Why a passkey assertion does not prove this answer, or null. site: the Nexus app's exact origin and its passkey site ID. */
export declare function assertionProblem(s: SignedAnswer, approver: Approver, site: {
    origin: string;
    rpId: string;
}): string | null;
export interface ApprovalContext {
    ownerKey: string;
    executorKey: string;
    site: {
        origin: string;
        rpId: string;
    };
    /** Syncs the owner's policy now and returns its approvers. It must throw when the sync fails: an older copy is no fallback. */
    approvers: () => Promise<Approver[]>;
    /** SHA-256 of what the action replaces, read now; null when it replaces nothing. */
    state?: () => string | null;
    now?: () => number;
}
export type ApprovalResult<T> = {
    ok: true;
    value: T;
} | {
    ok: false;
    reason: string;
};
/** Check an answer and, only if everything holds, spend the approval and run the action once. */
export declare function applyApproval<T>(store: Store, raw: unknown, ctx: ApprovalContext, act: (a: ApprovalAction) => T | Promise<T>): Promise<ApprovalResult<T>>;
export {};
