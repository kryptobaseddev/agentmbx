import type { MbxNode } from "./node.ts";
export declare const GRANT_TYP = "grant_v1";
/** The relay's clock tolerance (nexus-grant.ts CLOCK_SKEW_S). */
export declare const GRANT_SKEW_S = 60;
export type GrantSourceKind = "env-file" | "env" | "config-file";
export type GrantProblemCode = "unbound" | "insecure-relay" | "unreadable" | "malformed" | "too-long" | "expired" | "not-yet-valid" | "wrong-project" | "wrong-key" | "wrong-host";
export interface GrantProblem {
    code: GrantProblemCode;
    message: string;
    fix: string;
}
/** The claims worth showing. No token, no keys beyond what the daemon already holds. */
export interface GrantView {
    exp: number;
    iat: number;
    projects: string[];
    trust_class?: string;
    host_name?: string;
}
export type GrantResolution = {
    kind: "none";
} | {
    kind: "other-relay";
    source: GrantSourceKind;
    bound: string;
} | {
    kind: "ok";
    token: string;
    view: GrantView;
    source: GrantSourceKind;
    refreshable: boolean;
} | {
    kind: "bad";
    problem: GrantProblem;
    source: GrantSourceKind;
    refreshable: boolean;
};
interface Source {
    kind: GrantSourceKind;
    file?: string;
    literal?: string;
    relay?: string;
}
/** The configured source, or null. Env wins over config.json, as MBX_RELAY_URL does. */
export declare function grantSource(node: MbxNode, env?: NodeJS.ProcessEnv): Source | null;
/** origin + project of a project base URL (https://host/p/<project>), or null when it is not one. */
export declare function relayTarget(url: string): {
    origin: string;
    project: string;
    loopback: boolean;
    https: boolean;
} | null;
/** Forget what was read from a grant file, so the next use reads it again (a relay refusal calls this). */
export declare function dropGrantCache(file?: string): void;
/** Unverified claims of a compact JWS (typ grant_v1), or null. */
export declare function peekGrant(token: string): Record<string, unknown> | null;
/**
 * What to do with the relay grant for one relay URL right now. none: nothing configured. other-relay: a grant is configured but for another
 * relay, so nothing is attached (never sent to a different host or project). ok: attach token as x-mbx-grant. bad: the grant would be refused,
 * so nothing is sent; the problem says why and how to fix it. force re-reads a file source even when its mtime did not move.
 */
export declare function resolveRelayGrant(node: MbxNode, relay: string, o?: {
    env?: NodeJS.ProcessEnv;
    now?: number;
    force?: boolean;
}): GrantResolution;
/** Check local grant claims before use. Organization mail requires one project, an exact host and at most one day. */
export declare function checkRelayGrant(node: MbxNode, token: string, project: string, nowMs: number, mail: boolean, file?: string): GrantView | GrantProblem;
/** Wire codes relay-cf answers on a grant hop (relay-do.ts), mapped to what the owner should do. */
export declare const GRANT_RELAY_CODES: Record<string, string>;
export {};
