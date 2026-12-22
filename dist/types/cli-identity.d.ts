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
/**
 * T967: only a tool call with Antigravity's conversation metadata gives an agy conversation its own control endpoint. A
 * conversation whose tool list never had mbx (the harness restarted the MCP instance after it opened, or dropped its tools)
 * therefore had none: no claim, hook binding or CLI lease could reach it. Called from a shell of that conversation, publish it
 * onto its agy process's one live MCP transport control (mcp-*). The caller must be a proven descendant of that agy process
 * (the MCP lease's own trust boundary) and name its own conversation (ANTIGRAVITY_CONVERSATION_ID). Anything else: null.
 */
export declare function adoptAgyConversation(node: MbxNode, session: string): IdentityControlDescriptor | null;
/** Hook bootstrap requires one holder; only Claude and Hermes may change real session IDs within that holder. */
export declare function withHookIdentity<T>(node: MbxNode, cli: string, session: string | undefined, operation: (agent: string, descriptor: IdentityControlDescriptor, bootstrap: boolean) => T, allowBootstrap?: boolean): T;
