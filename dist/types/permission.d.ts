import { type MbxNode } from "./node.ts";
import { type OpencodeHost } from "./opencode-provider.ts";
import { type LeadGrantUse } from "./lead-grants.ts";
import { checkOutwardReversible, type OutwardReversible } from "./outward-reversible.ts";
export { kimiServer } from "./kimi-web.ts";
/** Check one requested class under the session's project scope (policy.ts hasClass). */
export type PermissionClass = "permissions" | "outward-reversible";
export type Lookup = (agent: string, ctx?: {
    cwd?: string | null;
    class?: PermissionClass;
}) => {
    ok: boolean;
    policy_id?: string;
    exp?: string | null;
    grant?: LeadGrantUse;
};
interface PermissionBinding {
    agent: string;
    cli: string;
    session_id: string;
    pid: number | null;
    pid_start: string | null;
    session_key: string | null;
    updated_at: string;
    cwd: string | null;
}
interface PermissionAuthority {
    binding: PermissionBinding;
    leaseToken: string;
}
export interface Decision {
    allow: boolean;
    agent?: string;
    tool?: string;
    policy_id?: string;
    grant?: LeadGrantUse;
    class?: PermissionClass;
    intent?: OutwardReversible;
    output: string;
    cwd?: string | null;
    authority?: PermissionAuthority;
    kimi?: {
        session_id: string;
        approval_id: string;
    };
}
export declare function resolveAgent(node: MbxNode, cli: string, sessionId: string | undefined, _cwd: string, pid?: number): string | null;
/** Hook-side decision for `agentmbx hook permission --cli <cli>`. `output` is what the hook prints on stdout. */
export declare function decidePermission(input: unknown, cli: string, lookup: Lookup, o: {
    node: MbxNode;
    pid?: number;
    preflight?: typeof checkOutwardReversible;
}): Promise<Decision>;
type Fetch = typeof fetch;
/**
 * Approve one Kimi approval through the server that hosts the session. Kimi fires the PermissionRequest hook just before it
 * registers the approval, so poll the pending list briefly. A session the server doesn't host (a plain TUI) answers with an
 * error or never lists it: give up, and the user answers the prompt as usual.
 */
export declare function approveKimi(node: MbxNode, d: Decision, o?: {
    server?: {
        url: string;
        token: string;
    } | null;
    fetch?: Fetch;
    waitMs?: number;
    recheck?: () => boolean;
}): Promise<boolean>;
export interface OpencodeSvc {
    url: string;
    auth: string;
}
/**
 * One daemon pass: for each service-hosted OpenCode session bound to an agent whose policy is active, reply "once"
 * to its pending permission requests. A standalone session is answered by the plugin in that serve (T521). An
 * unknown host is skipped. Neither calls the shared service. Only a current lease and an exact provider session
 * binding may authorize a request. Provisional or legacy bindings never infer ownership from a project directory.
 */
export declare function opencodePermissionPass(node: MbxNode, lookup: Lookup, svc: () => Promise<OpencodeSvc | null>, f?: Fetch, host?: (pid: number | null | undefined) => OpencodeHost): Promise<number>;
