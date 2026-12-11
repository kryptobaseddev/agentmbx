import type { MbxNode } from "./node.ts";
import type { Store } from "./store.ts";
export interface AdvertisedProject {
    slot: string;
    /** The bare name senders use; null when this project has none. */
    alias: string | null;
    /** `cleo`: `key` is the CLEO project id. `folder`: the home host keys it by a folder, which never leaves it. */
    source: "cleo" | "folder";
    key?: string;
}
export interface PeerProject {
    host: string;
    slot: string;
    key: string | null;
    alias: string | null;
    source: "cleo" | "folder";
}
export interface PeerProjectsState {
    state: "ok" | "unsupported" | "rejected";
    at: string;
    count?: number;
    reason?: string;
}
/** A bound on one host's list; a list over it is refused, not truncated, so a partial directory never looks complete. */
export declare const MAX_PEER_PROJECTS = 200;
/** This host's own project mailboxes, in the form a peer may see. A folder-keyed project carries no key and no path. */
export declare function advertisedProjects(node: MbxNode): AdvertisedProject[];
/** The `projects` + `projects_sig` pair that goes beside `agents` in the signed directory. Always present, even when empty: it is how a peer knows this host supports project mailboxes. */
export declare function signedProjects(node: MbxNode): {
    projects: AdvertisedProject[];
    projects_sig: string;
};
/**
 * Apply one peer's directory response. `unsupported` when it has no `projects` field (an older runtime), `rejected` when the
 * list is unsigned wrongly or malformed (the previous verified list is kept), otherwise the cached list is replaced whole.
 * The peer key is the pinned one the agents signature is checked against.
 */
export declare function acceptPeerProjects(node: MbxNode, peer: {
    host: string;
    pubkey: string;
}, body: {
    projects?: unknown;
    projects_sig?: unknown;
}): PeerProjectsState;
export declare function peerProjectsState(store: Store, host: string): PeerProjectsState | null;
/** The cached projects of the paired hosts that are approved right now (a revoked peer's list stops counting at once). */
export declare function peerProjects(node: MbxNode, host?: string): PeerProject[];
export declare const peerProjectBySlot: (node: MbxNode, host: string, slot: string) => PeerProject | undefined;
/** Every host that claims to be the home of a CLEO project: this one if it allocated it, and each approved peer that advertises it. More than one is a conflict. */
export declare function homesOfKey(node: MbxNode, key: string): string[];
/** Refuse to route to a project that two hosts both claim: no fan-out and no pick of a random clone. */
export declare function assertSingleHome(node: MbxNode, key: string | null, label: string): void;
export interface RemoteProjectTarget {
    to: string;
    note: string;
}
/**
 * Map one recipient token to the project mailbox it names on a paired host, or null when it is not a project mailbox (it then goes
 * on as an ordinary agent address). `raw` is the name part, `host` the explicit host if the sender gave one. A slot-shaped name at
 * another host must be one that host advertises; a bare name is considered only when no local mailbox of that name exists.
 * `ownKey` yields the sender's own CLEO project id, and is called only when two projects answer to one name: it then picks the sender's own.
 */
export declare function resolveRemoteProject(node: MbxNode, raw: string, host: string | undefined, ownKey?: () => string | null): RemoteProjectTarget | null;
