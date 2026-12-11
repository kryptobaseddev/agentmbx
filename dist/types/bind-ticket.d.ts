import type { Store } from "./store.ts";
export interface BindTicket {
    cli: string;
    session_id: string;
    cwd: string;
    parent_pid: number;
    exp: number;
}
export declare const BIND_TICKET_TTL_MS: number;
export declare const BIND_TICKET_RE: RegExp;
/** A ticket for this session: the unexpired one already issued, else a fresh one. Expired tickets are dropped. */
export declare function issueBindTicket(store: Store, t: Omit<BindTicket, "exp">, now?: number): string;
/** Consume a ticket for a server of `cli` whose parent is `parentPid`; null (and nothing consumed) when it doesn't fit. */
export declare function takeBindTicket(store: Store, nonce: string, cli: string, parentPid: number, now?: number): BindTicket | null;
export declare const bindInstruction: (nonce: string) => string;
