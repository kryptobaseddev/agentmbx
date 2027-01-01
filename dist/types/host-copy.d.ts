/** macOS: the hardware UUID. Linux: the machine id of the installation, so a disk clone that keeps it is not noticed. Else null. */
declare function readComputerId(): string | null;
/** Test seam. Production never reassigns it. */
export declare const computerSeams: {
    id: typeof readComputerId;
};
/** Remember which computer this identity runs on. A recorded one stays, so that a copy is noticed. */
export declare function recordComputer(home: string, replace?: boolean): void;
export declare function markSharedKey(home: string): void;
/**
 * What speaks for another computer with this identity. "restored": an undo put the shared key back. "kept": the owner then kept it.
 * "computer-changed": the hardware id differs from the recorded one: a copy, or this computer after a repair. An unknown id is no evidence.
 */
export declare function copyState(home: string): "restored" | "kept" | "computer-changed" | null;
export declare const FRESH_IDENTITY = "agentmbx host fresh-identity --host <new name> --apply";
export declare const KEEP_SHARED_KEY = "agentmbx host fresh-identity --keep-shared-key";
/** The finding and the way out, for doctor, `host rotate` and the daemon. Null on a normal computer. */
export declare function copyNotice(home: string): {
    label: string;
    fix: string;
} | null;
/** Why the daemon may not start under this key, or null. */
export declare function sharedKeyRefusal(home: string): string | null;
/** Record what the owner confirmed (ownerDecides in fresh-identity.ts asks). "keep": the key stays although it is shared. "same": nobody shares it. */
export declare function recordDecision(home: string, decision: "keep" | "same"): void;
/** Pairing needs two names. The same key as well means that one computer is a copy, and a new name alone would not help. */
export declare const sameNameError: (ours: string, theirs: string) => string;
export {};
