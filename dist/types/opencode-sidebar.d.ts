/** Line 1 of every file we manage in the sidebar package. The ` (agentmbx <ver>)` suffix on the
 *  entrypoint sources and package.json's "version" are the MANAGED VERSION HEADER (T486): a file
 *  that differs from the current template only there is still ours and still wired. */
export declare const OPENCODE_SIDEBAR_MARKER = "// agentmbx-sidebar v1 \u2014 managed by `agentmbx setup --only opencode`";
/** package.json for the packaged-plugin layout (the only shape that reaches the TUI runtime). */
export declare function opencodeSidebarPackageJson(): string;
/** The server entrypoint: nothing to do server-side. Kept explicit so the host's server runtime
 *  loads the package cleanly instead of guessing an entrypoint. */
export declare function opencodeSidebarServerSource(): string;
/** Embedded canonical v2 contract asset: works in SEA installs without a source tree.
 *  The byte-for-byte drift test against src/status-schema.ts gates any contract change. */
export declare function opencodeSidebarSchemaSource(): string;
/** The self-contained TUI plugin module OpenCode loads. Plain TypeScript with no static imports of
 *  host-provided packages: the TUI runtime resolves @opentui/solid for packaged plugins, but the
 *  factory is still loaded dynamically with a graceful null fallback (renders nothing rather than
 *  failing the host) so the module also evaluates under plain Node for tests. */
export declare function opencodeSidebarSource(ver: string): string;
