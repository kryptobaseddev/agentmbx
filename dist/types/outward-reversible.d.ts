export type OutwardReversible = {
    kind: "push";
    remote: string;
    source: string;
    destination: string;
    noFollowTags: boolean;
    noSubmodules: boolean;
} | {
    kind: "draft-pr";
    bodyFile?: string;
};
export declare function parseOutwardReversible(command: string): OutwardReversible | null;
/** Read-only preflight; never invoke this while holding the permission authority transaction. */
export declare function checkOutwardReversible(intent: OutwardReversible, cwd: string): Promise<boolean>;
