import type { Store } from "./store.ts";
export interface RepoAssociation {
    /** The folder asked about. */
    dir: string;
    /** The top folder of the worktree (or checkout) the folder is in. */
    git_root: string | null;
    /** The repository root shared by every worktree of one clone: the folder that holds the common `.git`. */
    repo_root: string | null;
    /** The origin URL without userinfo, query or fragment. Stored on this host only. */
    remote_url: string | null;
    /** normalizeRemote(origin): the credential-free key the cloud accepts (forge `host/org/repo`, else an `h:` digest). */
    remote_key: string | null;
    /** The branch `refs/remotes/origin/HEAD` points to. */
    default_branch: string | null;
}
/** The origin URL with every credential removed: userinfo in both URL (`https://tok@host/…`) and scp (`user@host:path`) forms,
 *  and any query or fragment. A local path stays as it is. Null for an empty or unparseable value. */
export declare function sanitizeRemoteUrl(raw: string): string | null;
/** The association of one folder, read from disk. Never throws. */
export declare function readRepoAssociation(folder: string): RepoAssociation;
/** readRepoAssociation, cached per folder for a minute. */
export declare function repoAssociation(folder: string, now?: number): RepoAssociation;
/** The repository a folder groups with (T330 D2a): its remote key when it has an origin, else its repository root. */
export declare const repoIdentity: (a: Pick<RepoAssociation, "remote_key" | "repo_root"> | null | undefined) => string | null;
export declare const REPO_TABLE = "CREATE TABLE IF NOT EXISTS project_repos (\n  dir TEXT PRIMARY KEY, git_root TEXT, repo_root TEXT, remote_url TEXT, remote_key TEXT, default_branch TEXT, updated_at TEXT NOT NULL)";
/** Create the table once per store handle. Additive: older runtimes never read it. */
export declare function ensureRepoTable(store: Pick<Store, "db">): void;
/** Record the association of `dir` (an absolute folder). Writes only when a field changed. Returns what was read. */
export declare function recordRepoAssociation(store: Pick<Store, "db">, dir: string | undefined | null, now?: number): RepoAssociation | null;
/** Stored associations by folder, from a store that may predate the table (read-only callers). */
export declare function storedRepoAssociations(db: Store["db"]): Map<string, RepoAssociation>;
/** For tests: forget cached reads. */
export declare function _resetRepoAssociationCache(): void;
