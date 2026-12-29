import type { Store } from "./store.ts";
export { crossHostKey, normalizeRemote, projectKey, resolveProject } from "./project-key.ts";
export interface RegisteredIdentity {
    name: string;
    role: string;
    description: string | null;
    registered_at: string;
    registered_by: string | null;
}
/** Roles are short labels ("lead", "reviewer", "lab-staff"), never sentences. */
export declare const ROLE_RE: RegExp;
export declare const UNSPECIFIED_ROLE = "unspecified";
/**
 * Names older versions minted on their own: `<name>-mcp-<16 hex>`, `<name>-<10 hex>` (per-session hash) and
 * `<name>-<pid>`. Used only to suggest registering a real name; mail in such mailboxes is still ordinary mail.
 */
export declare const AUTO_NAME_RE: RegExp;
/** The project a session works in: the realpath of its folder, none for the home folder or /. */
export declare function projectOf(dir: string): string | undefined;
/** Read a chosen identity without creating or updating its registration. */
export declare function registeredIdentity(store: Pick<Store, "db">, name: string): RegisteredIdentity | null;
/** Record (or update the role and description of) a chosen identity. */
export declare function registerIdentity(store: Store, o: {
    name: string;
    role: string;
    description?: string | null;
    by?: string | null;
}, now?: Date): RegisteredIdentity;
/** Move a registration with its project history to a new name (rename). */
export declare function renameRegistration(store: Store, from: string, to: string): void;
/** Remember that `name` is a member of `project` — but ONLY on an explicit claim or registration in
 *  that project (T538). A session's cwd is not a binding: a persona served by a shared host process,
 *  or an agent that happens to start in another project's folder, must not become a member merely by
 *  where its process ran — that cwd upsert re-added foreign personas to the members surface as fast
 *  as T515's prune removed them. Callers pass explicit=true only from the mbx_identity claim/register
 *  path; every other call is a cwd observation and writes nothing. */
export declare function noteProject(store: Store, name: string, project: string | undefined, explicit: boolean, now?: Date): void;
/** Identities recorded in identity_projects for this project. A session cwd is not a binding:
 *  a shared host process records its own folder for every persona it serves (T515). The project is the folder or, when
 *  the folder belongs to a CLEO project, every checkout of it (T543): the stored key matches as well as the stored folder. */
export declare function projectIdentities(store: Pick<Store, "db">, project: string): Set<string>;
export interface StaleProjectBinding {
    name: string;
    project: string;
    last_seen: string;
    kept_project: string;
    kept_last_seen: string;
}
/** Bindings older than another project for the same identity. One project stays. A tie for the
 *  newest last_seen stays. Read-only: the dry run of `agentmbx identity bindings`. */
export declare function staleProjectBindings(store: Store): StaleProjectBinding[];
/** Delete bindings from a dry-run list. A row whose last_seen changed after the list was built is left. */
export declare function removeStaleProjectBindings(store: Store, rows: readonly StaleProjectBinding[]): number;
/**
 * Give rows written before the key column existed (or by an older runtime) the CLEO-id key of their folder (T543).
 * Only NULL keys are filled, only for a folder that still resolves to an id; `project`, the signed lead `record` and
 * `sig` are never touched, and a row whose folder is gone stays NULL and keeps matching by folder, exactly as before.
 * Idempotent; runs at every store open, which is cheap (a few file reads per unresolved folder).
 */
export declare function backfillProjectKeys(store: Store): number;
export declare function identityProjects(store: Store, name: string): string[];
/**
 * Register what older versions already treated as chosen: names with a role, and the targets of a rename. Idempotent;
 * runs at store open. Auto-generated names stay unregistered (still claimable with a role).
 */
export declare function backfillRegistry(store: Store, host: string): void;
/**
 * A provider's hooks know their session id; an MCP server started with a provisional id (terminal Kimi, a Claude session
 * whose session file wasn't written yet) does not. A hook that finds no binding records its session id under its parent
 * process (the provider), with that process's birth time, so the server can resume the identity that session held. It
 * names a session and grants nothing: the lease claim still decides. Shared and hosted processes never use hints.
 */
export declare const sessionHintKey: (cli: string, ppid: number) => string;
export declare function recordSessionHint(store: Store, cli: string, ppid: number, parentStart: string | null, sessionId: string): void;
export declare function sessionHint(store: Store, cli: string, ppid: number, parentStart: string | null): string | null;
/** A hosted conversation already linked to its own mbx server (bind ticket used): its hooks guide instead of re-ticketing. */
export declare const linkedKey: (cli: string, sessionId: string) => string;
