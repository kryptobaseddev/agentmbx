import { type IdentityControlDescriptor } from "./identity-control.ts";
import type { MbxNode } from "./node.ts";
import { REBINDING_CLIS, sharedConversationCli } from "./harness/registry.ts";
export interface CliIdentitySelection {
    as?: string;
    cli?: string;
    session?: string;
    readOnly?: boolean;
}
/** Proof collection happens outside SQLite; authorization and operation share the lease transaction. */
export declare function withCliIdentity<T>(node: MbxNode, selection: CliIdentitySelection, operation: (agent: string, descriptor: IdentityControlDescriptor) => T): T;
/** T967: one agy process runs many conversations under one process tree, so ancestry cannot tell them apart; a shell of one
 *  conversation (ANTIGRAVITY_CONVERSATION_ID) never acts for another. */
export declare function assertOwnAgyConversation(cli: string, session: string): void;
/** CLIs whose one provider process holds one conversation at a time: /clear, /new and /resume replace the session id
 *  of the same process and the same MCP holder (T460: Hermes TUI/CLI). A multi-session host is not one of them. */
export { REBINDING_CLIS };
/** CLIs where one provider MCP transport multiplexes multiple conversations per process (src/harness/registry.ts). */
export { sharedConversationCli };
/**
 * T967: only a tool call with Antigravity's conversation metadata gives an agy conversation its own State and control endpoint. A
 * conversation whose tool list never had mbx (agy restarted the MCP instance after it opened, or dropped its tools) had none, so
 * no claim, hook binding or CLI lease could reach it. From a shell of that conversation (a proven descendant of the agy process,
 * the MCP lease's own trust boundary, naming its own ANTIGRAVITY_CONVERSATION_ID), ask that process's one MCP transport to create
 * the conversation's own State, as such a tool call would: its own key and lease, never the transport's or another conversation's.
 * Waits up to waitMs for its endpoint; null when nothing was asked or it did not appear.
 */
export declare function adoptAgyConversation(node: MbxNode, session: string, waitMs?: number): Promise<IdentityControlDescriptor | null>;
/** Hook bootstrap requires one holder; only Claude and Hermes may change real session IDs within that holder. */
export declare function withHookIdentity<T>(node: MbxNode, cli: string, session: string | undefined, operation: (agent: string, descriptor: IdentityControlDescriptor, bootstrap: boolean) => T, allowBootstrap?: boolean): T;
