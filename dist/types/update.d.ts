import { type InstallKind } from "./version.ts";
export declare const DEFAULT_UPDATE_BASE = "https://github.com/kryptobaseddev/agentmbx/releases/latest/download";
export declare const SERVICE_LABEL = "com.agentmbx.daemon";
export declare const serviceLabel: (env?: NodeJS.ProcessEnv) => string;
export declare const updateBase: () => string;
export interface Asset {
    file: string;
    sha256: string;
    size: number;
}
export interface Manifest {
    name: "agentmbx";
    version: string;
    released_at: string;
    assets: Record<string, Asset>;
}
export declare class UpdateError extends Error {
    name: string;
}
export declare function parseSemver(v: string): {
    core: number[];
    pre: string[];
};
/** -1 / 0 / 1. Pre-releases sort below their release (1.0.0-rc.1 < 1.0.0); build metadata is ignored. */
export declare function compareSemver(a: string, b: string): number;
export declare const isPlaceholderKey: (k: string | undefined) => boolean;
/** Verify the signature over the exact manifest bytes, then parse and validate. Throws UpdateError on anything off. */
export declare function verifyManifest(bytes: Uint8Array, signature: string, publicKey?: string): Manifest;
export declare function fetchManifest(opts?: {
    base?: string;
    publicKey?: string;
}): Promise<Manifest>;
export declare const platformKey: (platform?: string, arch?: string) => string;
export interface UpdateCheck {
    current: string;
    latest: string;
    newer: boolean;
    manifest: Manifest;
    asset: Asset | null;
}
export declare function checkForUpdate(opts?: {
    base?: string;
    publicKey?: string;
    current?: string;
}): Promise<UpdateCheck>;
/** Download an asset into destDir (same filesystem as the target, so the final rename is atomic) and verify it
 *  against the signed manifest. Returns the temp path; nothing is left behind on failure. */
export declare function downloadAsset(asset: Asset, destDir: string, base?: string): Promise<string>;
/** Atomically replace the running executable (the running process keeps its old inode). */
export declare function replaceExecutable(tmp: string, target: string): void;
/** Restart the installed daemon service so it runs the new binary. Only touches a service whose definition runs
 *  `target` (a daemon installed from another copy or from npm is left alone). Returns what was done, or null. */
export declare function restartDaemon(target: string): string | null;
export declare function manualUpdateCommand(kind?: InstallKind): string;
interface KV {
    get(k: string): string | undefined;
    set(k: string, v: string): void;
}
/** Daemon helper: at most one check per 24 h, one notification per new version. Never throws. */
export declare function periodicUpdateCheck(kv: KV, notify: (title: string, text: string) => Promise<unknown>, opts?: {
    base?: string;
    publicKey?: string;
    now?: number;
}): Promise<void>;
/** "x.y.z" when the last daemon check saw a newer release than this build, else null. */
export declare function updateAvailable(kv: KV): string | null;
/** `agentmbx update [--check] [--yes]` and `agentmbx version --check`. Returns the process exit code. */
export declare function updateCommand(opts: {
    check?: boolean;
    yes?: boolean;
}): Promise<number>;
export {};
