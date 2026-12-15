export declare const CLAUDE_PLUGIN_ID = "agentmbx@agentmbx";
export declare const CLAUDE_MARKETPLACE = "agentmbx";
export interface CliResult {
    status: number | null;
    stdout: string;
    stderr: string;
}
export type CliRunner = (bin: string, args: string[], opts: {
    cwd: string;
    env: NodeJS.ProcessEnv;
}) => CliResult;
export interface PluginStep {
    action: "added" | "updated" | "removed" | "unchanged" | "skipped" | "manual" | "error";
    path: string;
    note?: string;
}
export declare function packageRoot(): string;
export declare function pluginDir(root?: string): string;
/** The marketplace and the plugin it lists both ship next to this package (a git or npm install). The single
 *  executable bundles neither, so there is nothing for `claude plugin marketplace add` to read. */
export declare function shipsClaudePlugin(root?: string): boolean;
export declare function execCli(bin: string, args: string[], opts: {
    cwd: string;
    env: NodeJS.ProcessEnv;
}): CliResult;
interface Classified {
    kind: "absent" | "ours" | "foreign" | "partial" | "stale";
    note?: string;
}
/** The version Claude Code actually loads: its cached install, not the package's plugin.json (T542). */
export declare function installedClaudePluginVersion(home: string): string | null;
export declare function classifyClaudePlugin(home: string, root?: string): Classified;
export declare function claudePluginStep(home: string, mode: "install" | "uninstall", dryRun: boolean, runner: CliRunner, root?: string): PluginStep;
export interface PluginCheck {
    id: "claude-plugin";
    level: "ok" | "warn" | "info";
    label: string;
    fix?: string;
    fixArgv?: string[];
}
export declare function claudePluginChecks(home: string, opts: {
    useClis: boolean;
    runCli?: CliRunner;
    which: (c: string) => string | null;
}, root?: string): PluginCheck[];
export {};
