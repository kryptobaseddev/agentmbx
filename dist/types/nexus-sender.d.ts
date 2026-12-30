import { type Envelope } from "./envelope.ts";
import { type NexusLink } from "./nexus-presence.ts";
import type { MbxNode } from "./node.ts";
import type { NexusDeps, NexusSender } from "./nexus-types.ts";
/** What the caller is told when the linked Nexus does not know the route or the approval kind yet. */
export declare const NEXUS_UPDATING = "Cleo Nexus is being updated";
/** The next step for a missing or changed sender approval. */
export declare const NEXUS_MAIL_ASK = "Run agentmbx nexus mail ask on the receiving computer to request phone approval.";
/** T1178: how Cleo Nexus calls this computer. It gives another name only when a second computer of the account already has ours. */
export declare const nexusHostName: (node: MbxNode) => string;
/** Our addresses in mail for Cleo Nexus. The given name there means this computer, so an address on a paired computer of that name is left out. */
export declare function addressesForNexus(node: MbxNode, addresses: string[]): string[];
/** Follows an address Nexus wrote under our own name. It is no address here, so nobody can answer to it by mistake. */
export declare const OTHER_COMPUTER = " (another computer in Cleo Nexus)";
/** The addresses of a message as this computer writes them. What is stored keeps the bytes Nexus signed. */
export declare function addressesHere(node: MbxNode, e: {
    id: string;
    from: string;
}, addresses: string[]): string[];
/** The same for mail that comes in now, under the name `name`. */
export declare function addressesUnder(node: MbxNode, name: string, addresses: string[]): string[];
/**
 * T1181: may mail that came in for `name` mean this computer by a name it no longer has? Nexus can give a former name, and
 * the one we have now, to another computer. The relay queue is bound to our key, so mail for one name only is ours. Mail for
 * several from before the last change does not say which of them was us. `reached`: a mailbox here gets it.
 */
export declare function nexusMailMisnamed(node: MbxNode, name: string, e: Envelope, reached: boolean): boolean;
/** The one sender the owner admitted on this computer, or null. */
export declare function admittedNexusSender(node: MbxNode): NexusSender | null;
/** Is exactly this name under exactly this key admitted? Another nexus-* name under the same key is not. */
export declare function nexusSenderAdmitted(node: MbxNode, host: string, pubkey: string): boolean;
/** Local, read-only explanation for the mail command and doctor wake. */
export declare function nexusMailStatus(node: MbxNode): {
    enabled: boolean;
    host: string;
    fingerprint: string;
    detail: string;
} | {
    enabled: boolean;
    host: null;
    fingerprint: null;
    detail: string;
};
/**
 * Remove the admission. Its mail is refused from now on, the next relay pass takes its key off the sender list, and the
 * owner may be asked again after unlinking and signing back in. True when there was an admission.
 */
export declare function removeNexusSender(node: MbxNode, reason?: string): boolean;
/** receive() refused mail that names a Cleo Nexus host; the refusal goes to the audit log. */
export declare function nexusMailRefused(node: MbxNode, e: Envelope, reason: string): void;
/**
 * The sender of this computer's own account, as Nexus names it on the host-signed route. The name must be
 * nexus-<organization> and the key must match its fingerprint. Throws with the reason; nothing is kept.
 */
export declare function fetchNexusSender(node: MbxNode, link: NexusLink, deps?: NexusDeps): Promise<NexusSender & {
    relay: string | null;
    name: string;
}>;
/** The outcome of connectNexusSender: the admitted sender (already: nobody was asked this time), or why nothing was admitted. */
export type NexusConnect = {
    ok: true;
    sender: NexusSender;
    already: boolean;
} | {
    ok: false;
    reason: string;
};
/**
 * Admit the Cleo Nexus sender of this computer's own account. The name and key come only from Nexus's answer for this
 * computer's link; the owner is asked on the phone, and the sender is kept only after this computer verified the
 * phone's answer. A denied, expired, failed or missing answer admits nothing. After a no the owner is not asked about the
 * same sender again unless `again` is set (a person asked for it). A request that ran out without a valid answer is made
 * again a day after it was made, seven times at most until a new link, a new passkey or a person starts it again (T1176). Returns when it is answered or expired.
 */
export declare function connectNexusSender(node: MbxNode, o?: {
    agent?: string;
    again?: boolean;
    ttlMs?: number;
}, deps?: NexusDeps): Promise<NexusConnect>;
