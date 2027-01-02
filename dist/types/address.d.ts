export type CleoAddress = {
    kind: "namespace";
    owner: string;
} | {
    kind: "cloud-agent";
    owner: string;
    agent: string;
} | {
    kind: "project-role";
    owner: string;
    project: string;
    role: string;
} | {
    kind: "device-project-role";
    owner: string;
    device: string;
    project: string;
    role: string;
    instance?: string;
} | {
    kind: "device-agent";
    owner: string;
    device: string;
    agent: string;
};
export declare const RESERVED_OWNERS: ReadonlySet<string>;
/** Never an agent or a role; fine as the name of a project or a device. */
export declare const RESERVED_AGENTS: ReadonlySet<string>;
/** The one answer to an address of an earlier form after the cut. It names no new address: the sender may not be allowed to know it. */
export declare const OLD_ADDRESS = "This address form is no longer used. Look the agent up in the directory.";
/** The address this text is, or null. Nothing is repaired: no trimming, no case folding, no Unicode mapping. */
export declare function parseAddress(text: string): CleoAddress | null;
/** The text of an address. Throws when its parts do not form one, so nothing that cannot be read back is ever written. */
export declare function formatAddress(a: CleoAddress): string;
