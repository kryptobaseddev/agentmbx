/** Which file a path names now (null: none). A store that waited for its lock compares it, because `host fresh-identity` replaces mbx.db. */
export declare const fileId: (path: string) => number | null;
/** Enforce POSIX permissions on mailbox-owned paths, never on a symlink target. */
export declare function privatePath(path: string, mode: 0o600 | 0o700, optional?: boolean, warn?: boolean): void;
