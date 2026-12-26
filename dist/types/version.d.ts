export declare const RPC_PROTOCOL = 1, RPC_REVISION = 5;
/** Revision 5 enforces project-scoped task delivery. Advertise the same capability on LAN and Nexus. */
export declare const TASK_SCOPE = 1;
export declare function version(): string;
export type InstallKind = "sea" | "npm" | "dev";
/** sea = standalone binary (install.sh), npm = global npm install (compiled dist/), dev = git checkout running src/*.ts. */
export declare function installKind(): InstallKind;
/** The realpath of the running entry: the binary itself for a single-executable build, else bin/agentmbx.js. */
export declare function entryPath(): string;
