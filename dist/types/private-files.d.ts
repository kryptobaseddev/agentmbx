/** Enforce POSIX permissions on mailbox-owned paths, never on a symlink target. */
export declare function privatePath(path: string, mode: 0o600 | 0o700, optional?: boolean, warn?: boolean): void;
