export declare const SLOT_PREFIX = "pm-";
/** pm- plus the first 32 hex characters of sha256(project key): 35 characters, inside NAME_RE and the receipt address bounds. */
export declare const SLOT_RE: RegExp;
/** The same shape as a SQLite GLOB, so a query can exclude slots without reading the registry (a read-only opener may not have the table). */
export declare const SLOT_GLOB: string;
/** Names a project must never claim as its bare name: they already mean something to send(). Shared by allocation and by what a peer may advertise. */
export declare const RESERVED_ALIASES: ReadonlySet<string>;
export declare const isSlotName: (name: string) => boolean;
export declare function slotFor(key: string): string;
/** `col NOT GLOB '<slot shape>'`: the guard every deliveries enumerator carries. Fail-closed for any slot-shaped name. */
export declare const notSlot: (col: string) => string;
