export declare const APP_BUNDLE_ID = "com.agentmbx.app";
export declare const APP_NAME = "AgentMBX.app";
export declare const serviceLabel: (env?: NodeJS.ProcessEnv) => string;
/** Installed app location (per user, no admin rights needed). */
export declare const installedAppPath: (home?: string) => string;
/** Where a freshly built or packaged AgentMBX.app can be found, in order of preference. */
export declare function appSourceCandidates(pkgRoot?: string, env?: NodeJS.ProcessEnv): string[];
export declare function packageRoot(): string;
export declare function findAppSource(pkgRoot?: string, env?: NodeJS.ProcessEnv): string | null;
/**
 * Copy the app bundle into ~/Applications (ditto keeps the code signature intact) and register it with
 * LaunchServices. Returns the installed path, or null when no bundle is available.
 */
/** True when the app's auth helper is signed with a certificate (a stable identity), not ad-hoc (cdhash only). */
export declare function stablySigned(app: string): boolean;
export declare function installAppBundle(opts?: {
    home?: string;
    pkgRoot?: string;
    env?: NodeJS.ProcessEnv;
    copy?: (src: string, dst: string) => void;
    signed?: (app: string) => boolean;
}): string | null;
export type LaunchdOpts = {
    label: string;
    nodeBin: string;
    bin: string;
    mbxHome: string;
    path: string;
    app?: string | null;
};
export declare function launchdPlist(o: LaunchdOpts): string;
export declare function systemdUnit(o: {
    nodeBin: string;
    bin: string;
    mbxHome: string;
}): string;
/** The daemon's PATH (T729): system Node first, so anything it spawns via `env node` never resolves a
 *  version manager's Node; mise shims stay last so CLIs installed only there still resolve for wakes. */
export declare function servicePathEnv(home?: string): string;
export declare function installService(mbxHome: string): void;
export declare function uninstallService(): void;
