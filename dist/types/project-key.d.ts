export declare function normalizeRemote(url: string): string | undefined;
export declare function projectKey(project: string | undefined, now?: number): string | undefined;
/** A CLEO project id is a UUID or a shorter hex handle (cleocode's is 12 hex characters). Anything that could be a path,
 *  contain whitespace or a separator is refused: the key is stored, signed over and sent on the wire. */
export declare const PROJECT_ID_RE: RegExp;
/** The id in a `.cleo/project-id` file: the first line that is neither blank nor a `#` comment. Null when it is not an id. */
export declare function parseProjectIdFile(text: string): string | null;
/** The `id` of a `.cleo/project.json`. Null when the file is not JSON or the id is not an id. */
export declare function parseProjectJsonId(text: string): string | null;
export type KeySource = "cleo-project-id" | "cleo-project-json" | "folder";
export interface ProjectIdentity {
    /** The folder asked about, as given. */
    readonly folder: string;
    /** The local key: the CLEO id, else the folder. */
    readonly key: string;
    readonly source: KeySource;
    /** The CLEO id, when the folder (or a parent up to its repository root) has one. */
    readonly cleoId: string | null;
    /** The folder that holds the `.cleo` directory the id came from. */
    readonly cleoRoot: string | null;
    /** The normalized git origin (what the cloud accepts). Looked up on first use: a git call is not free. */
    readonly gitKey: string | undefined;
    /** The key that travels between hosts: the CLEO id, else the git origin, else none. Never a path. */
    readonly crossHostKey: string | undefined;
}
/** The one answer to "which project is this folder": see the header. Never throws. */
export declare function resolveProject(folder: string, now?: number): ProjectIdentity;
/** A guarded seat appointment may wait for a human while project metadata changes. Re-read the local ID
 * instead of trusting the write-once/negative cache; refresh that entry so the following synchronous
 * project mailbox allocation uses the same key. Ordinary routing retains its normal cache policy. */
export declare function resolveProjectFresh(folder: string): ProjectIdentity;
/** The cross-host key of a folder, none for no folder. What `meta.project_key` carries. */
export declare function crossHostKey(folder: string | undefined, now?: number): string | undefined;
