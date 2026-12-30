import { serviceLabel } from "./update.ts";
export declare const APP_BUNDLE_ID = "com.agentmbx.app";
export declare const APP_NAME = "AgentMBX.app";
export { serviceLabel };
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
export declare const RELEASE_DOWNLOAD = "https://github.com/kryptobaseddev/agentmbx/releases/download";
/** CFBundleShortVersionString of an app bundle, or null when it is missing or unreadable. */
export declare function appVersion(app: string): string | null;
/** Doctor (T832): a warning when the installed app (and its Touch ID helper) is older than this CLI, else null. */
export declare function appVersionWarning(home?: string, cur?: string): string | null;
export type Run = (file: string, args: string[]) => string;
/**
 * T832: npm updates the CLI but not ~/Applications/AgentMBX.app. When the installed app is missing or older than
 * this CLI, install the signed release's macos-app asset: the manifest signature, sha256 and size must verify,
 * `codesign --verify --strict` must pass, and a stably signed installed app is only replaced by one with the same
 * agentmbx-auth designated requirement (the Keychain trusts the owner-key helper by it). Never throws: any failure
 * leaves the installed app untouched and comes back as ok=false.
 */
export declare function refreshAppBundle(opts?: {
    home?: string;
    current?: string;
    base?: string;
    publicKey?: string;
    exec?: Run;
}): Promise<{
    ok: boolean;
    line: string;
}>;
/** The account's real home from the user database (null when unknown). */
export declare function accountHome(): string | null;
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
/** Whether a daemon bound to this address can be reached from this computer only. */
export declare const listensLocally: (bind: string) => boolean;
export declare const listenText: (bind: string, port: number) => string;
/** The address the running daemon took at its start; config.json may have changed since. */
export declare const DAEMON_BIND = "daemon.bind";
/** Linux without a systemd user session (a container, another init system): there is nothing to install the service into. */
export declare class NoUserServiceManager extends Error {
}
export declare function installService(mbxHome: string): void;
export declare function uninstallService(): void;
