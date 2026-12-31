import { z } from "zod";
import { type ApprovalAction, type ApprovalContext, type ApprovalInput, type ApprovalResult, type Approver } from "./owner-approval.ts";
import { type NexusLink } from "./nexus-presence.ts";
import type { MbxNode } from "./node.ts";
import type { NexusDeps } from "./nexus-types.ts";
export type { NexusDeps } from "./nexus-types.ts";
type Site = ApprovalContext["site"];
/** One host-signed call, body included, that never outlives `until`. Throws on anything but a 2xx answer with data. */
export declare function call(node: MbxNode, link: NexusLink, method: "GET" | "POST", target: string, body: unknown, until: number, deps: NexusDeps): Promise<unknown>;
/** The owner's current approvers, read now. Throws when that fails; there is no cached copy. */
export declare function nexusApprovers(node: MbxNode, link: NexusLink, site: Site, until: number, deps?: NexusDeps): Promise<Approver[]>;
/** The ids of the passkeys that may answer now. Throws when they cannot be read. */
export declare function approverIds(node: MbxNode, link: NexusLink, deps?: NexusDeps): Promise<string[]>;
/** A caller that keeps a pending request may resume polling it without uploading it again. */
export type PhoneApproval = Pick<ApprovalInput, "action" | "project" | "ttlMs"> & {
    agent: string;
    state?: () => string | null;
    resume?: {
        id: string;
        exp: string;
        hash: string;
        owner_key?: string;
    };
    onCreated?: (id: string) => void;
    cancelled?: () => boolean;
};
/** Ask the owner's phone and, on a valid approval, run the action once. Returns when it is answered or expired. */
export declare function approveOnPhone<T>(node: MbxNode, o: PhoneApproval, act: (a: ApprovalAction) => T | Promise<T>, deps?: NexusDeps): Promise<ApprovalResult<T>>;
/** Exact current enrollment identity supplied by the signed-in CLEO device, never inferred from a name. */
export interface SessionPresenceExpectedIdentity {
    organization_id: string;
    owner_id: string;
    device_id: string;
    /** Previously observed/approved generation, if one is already known. It must never go backwards. */
    minimum_epoch: number;
}
declare const Candidate: z.ZodDiscriminatedUnion<[z.ZodObject<{
    status: z.ZodLiteral<"eligible">;
    api_url: z.ZodString;
    organization_id: z.ZodUUID;
    owner_id: z.ZodUUID;
    device_id: z.ZodUUID;
    enrolment_id: z.ZodUUID;
    host_name: z.ZodString;
    host_key: z.ZodString;
    key_epoch: z.ZodInt;
    enabled: z.ZodBoolean;
    can_bind: z.ZodBoolean;
    can_disable: z.ZodBoolean;
    observed_at: z.ZodISODateTime;
    expires_at: z.ZodISODateTime;
}, z.core.$strict>, z.ZodObject<{
    status: z.ZodLiteral<"unknown">;
    reason: z.ZodLiteral<"signed-host-required">;
}, z.core.$strict>, z.ZodObject<{
    status: z.ZodLiteral<"invalid">;
    reason: z.ZodEnum<{
        "binding-generation-exhausted": "binding-generation-exhausted";
        "owner-device-binding-invalid": "owner-device-binding-invalid";
        "unsupported-host-identity": "unsupported-host-identity";
    }>;
}, z.core.$strict>, z.ZodObject<{
    status: z.ZodLiteral<"ambiguous">;
    reason: z.ZodLiteral<"duplicate-host-or-device">;
}, z.core.$strict>, z.ZodObject<{
    status: z.ZodLiteral<"mixed">;
    reason: z.ZodLiteral<"binding-identity-changed">;
}, z.core.$strict>], "status">;
export type SessionPresenceConsentCandidate = z.infer<typeof Candidate> | {
    status: "unknown";
    reason: "unlinked" | "unavailable" | "identity-mismatch" | "stale-generation-or-time";
};
/** Signed read-only discovery. No state or approval is written; eligibility is not a grant or proof of a live session.
 * The enrolling CLEO account must provide its current exact owner/org/device IDs; a remote response cannot choose them.
 */
export declare function sessionPresenceConsentCandidate(node: MbxNode, expected: SessionPresenceExpectedIdentity, deps?: NexusDeps): Promise<SessionPresenceConsentCandidate>;
