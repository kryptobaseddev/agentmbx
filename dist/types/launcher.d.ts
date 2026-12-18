export declare const LAUNCHER_MARKER = "# agentmbx launcher (T728)";
/** The stable path every config and the service invoke. */
export declare const launcherPath: (home?: string) => string;
export declare const launcherSupported: (platform?: NodeJS.Platform) => boolean;
/** What the launcher runs: a standalone (SEA) binary, or a node plus the agentmbx entry script. */
export type LauncherTarget = {
    sea: string;
} | {
    node: string;
    entry: string;
};
/** A Homebrew node is recorded by its unversioned symlink, never the Cellar path a `brew upgrade` deletes. */
export declare function stableNodePath(execPath?: string, candidates?: string[]): string;
/** The install this process runs. */
export declare function currentLauncherTarget(sea: boolean): LauncherTarget;
/** T836: the relay is on by default on macOS, whose nc speaks -U and passes end of input on; elsewhere MBX_MCP_RELAY=1 turns it on. */
export declare function launcherScript(t: LauncherTarget, platform?: NodeJS.Platform): string;
/** The target recorded in an existing launcher, or null when there is none or it is not ours. */
export declare function readLauncherTarget(path: string): LauncherTarget | null;
/** Write the launcher atomically when its content differs. Returns whether it changed. */
export declare function installLauncher(target: LauncherTarget, home?: string): boolean;
/** The launcher, when it exists and is ours. */
export declare function activeLauncher(home?: string, platform?: NodeJS.Platform): string | null;
/** Self-heal: repoint a launcher whose recorded install is gone at this running install. */
export declare function healLauncher(sea: boolean, home?: string): boolean;
