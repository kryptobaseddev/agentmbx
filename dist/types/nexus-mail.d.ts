import { type NexusLink } from "./nexus-presence.ts";
import { type NexusSender } from "./nexus-sender.ts";
import type { MbxNode } from "./node.ts";
import { type NexusDeps } from "./owner-approval-nexus.ts";
interface Route extends NexusSender {
    relay: string;
    link: NexusLink;
    generation: string;
}
/** Only a secure origin and a single opaque organization route may receive this computer's grant. */
export declare function mailRelayUrl(origin: unknown, project: unknown): string | null;
/** Forget the grant together with the route, including any pending renewal backoff. */
export declare function forgetNexusMail(node: MbxNode): void;
/** A transient mail refusal for status and doctor. Never display remote response text. */
export declare function nexusMailRefusal(node: MbxNode): string | null;
/** Called inside the admission transaction. Only an explicit Nexus revocation ends phone approval. */
export declare function refuseNexusMail(node: MbxNode, source: "relay" | "nexus", now: number, reason?: string): void;
/** The generation changes even when a later phone approval admits the same name and key. */
export declare function rememberNexusMail(node: MbxNode, link: NexusLink, sender: NexusSender, relay: string | null): void;
/** The current route, only for the enrolment and sender that supplied it. */
export declare function nexusMailRoute(node: MbxNode): Route | null;
/** Bind a message to its Nexus key and relay for every retry, receipt and replay. */
export declare function bindNexusMail(node: MbxNode, id: string, sender: NexusSender, relay: string): void;
/** Independent daemon pass. Recheck admission around each network wait so off, unlink and reapproval win races. */
export declare function nexusMailTick(node: MbxNode, deps?: NexusDeps): Promise<void>;
export {};
