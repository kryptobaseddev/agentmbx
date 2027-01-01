/** macOS: the hardware UUID. Linux: the machine id of the installation, so a disk clone that keeps it is not noticed. Else null. */
declare function readComputerId(): string | null;
/** Test seam. Production never reassigns it. */
export declare const computerSeams: {
    id: typeof readComputerId;
};
/** Remember which computer this identity runs on. A recorded one stays, so that a copy is noticed. */
export declare function recordComputer(home: string, replace?: boolean): void;
export declare function markSharedKey(home: string): void;
/** Does another computer have this identity too? An unknown computer is no evidence. */
export declare function copiedIdentity(home: string): boolean;
export declare const FRESH_IDENTITY_FIX = "on the copy run: agentmbx host fresh-identity --host <new name>";
export declare const KEEP_SHARED_KEY = "agentmbx host fresh-identity --keep-shared-key";
/** Why the daemon may not start under this key, or null. */
export declare function sharedKeyRefusal(home: string): string | null;
/** The owner's explicit word that this computer keeps the key it has. False when nothing marks it as copied. */
export declare function keepSharedKey(home: string): boolean;
/** Pairing needs two names. The same key as well means that one computer is a copy, and a new name alone would not help. */
export declare const sameNameError: (ours: string, theirs: string) => string;
export {};
