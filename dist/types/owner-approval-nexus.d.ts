import { type ApprovalAction, type ApprovalContext, type ApprovalInput, type ApprovalResult, type Approver } from "./owner-approval.ts";
import { type NexusLink } from "./nexus-presence.ts";
import type { MbxNode } from "./node.ts";
import type { NexusDeps } from "./nexus-types.ts";
export type { NexusDeps } from "./nexus-types.ts";
export type Site = ApprovalContext["site"];
/** The app and passkey site for each Nexus this host may be linked to. Never taken from a response. */
export declare const SITES: Record<string, Site>;
/** One host-signed call, body included, that never outlives `until`. Throws on anything but a 2xx answer with data. */
export declare function call(node: MbxNode, link: NexusLink, method: "GET" | "POST", target: string, body: unknown, until: number, deps: NexusDeps): Promise<unknown>;
/** The account this link was first answered for, or undefined. */
export declare const keptAccount: (node: MbxNode, link: NexusLink) => string | undefined;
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
export declare function approveOnPhone<T>(node: MbxNode, o: PhoneApproval, act: (a: ApprovalAction, by: Approver) => T | Promise<T>, deps?: NexusDeps): Promise<ApprovalResult<T>>;
