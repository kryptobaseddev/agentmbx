export declare function version(): string;
export type InstallKind = "sea" | "npm" | "dev";
/** sea = standalone binary (install.sh), npm = global npm install (compiled dist/), dev = git checkout running src/*.ts. */
export declare function installKind(): InstallKind;
