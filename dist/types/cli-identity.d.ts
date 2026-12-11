import { type IdentityControlDescriptor } from "./identity-control.ts";
import type { MbxNode } from "./node.ts";
export interface CliIdentitySelection {
    as?: string;
    cli?: string;
    session?: string;
    readOnly?: boolean;
}
/** Proof collection happens outside SQLite; authorization and operation share the lease transaction. */
export declare function withCliIdentity<T>(node: MbxNode, selection: CliIdentitySelection, operation: (agent: string, descriptor: IdentityControlDescriptor) => T): T;
/** CLIs whose one provider process holds one conversation at a time: /clear, /new and /resume replace the session id
 *  of the same process and the same MCP holder (T460: Hermes TUI/CLI). A multi-session host is not one of them. */
export declare const REBINDING_CLIS: readonly string[];
/** CLIs where one provider MCP transport multiplexes multiple conversations per process. */
export declare const sharedConversationCli: (cli: string) => boolean;
/** Hook bootstrap requires one holder; only Claude and Hermes may change real session IDs within that holder. */
export declare function withHookIdentity<T>(node: MbxNode, cli: string, session: string | undefined, operation: (agent: string, descriptor: IdentityControlDescriptor, bootstrap: boolean) => T, allowBootstrap?: boolean): T;
