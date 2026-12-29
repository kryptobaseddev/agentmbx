export declare const SLOT_PREFIX = "pm-";
/** pm- plus the first 32 hex characters of sha256(project key): 35 characters, inside NAME_RE and the receipt address bounds. */
export declare const SLOT_RE: RegExp;
/** The same shape as a SQLite GLOB, so a query can exclude slots without reading the registry (a read-only opener may not have the table). */
export declare const SLOT_GLOB: string;
/** Names a project must never claim as its bare name: they already mean something to send(). Shared by allocation and by what a peer may advertise. */
export declare const RESERVED_ALIASES: ReadonlySet<string>;
export declare const isSlotName: (name: string) => boolean;
export declare function slotFor(key: string): string;
/** The project mailboxes homed on `$host` that a lead record or appointment names `$agent` for. */
export declare const LEAD_CANDIDATE_SLOTS_SQL = "SELECT p.slot FROM project_mailboxes p WHERE p.home_host=$host AND (\n  EXISTS (SELECT 1 FROM project_leads l WHERE l.agent=$agent AND (l.project_key IN (p.key, p.folder) OR l.project IN (p.key, p.folder)))\n  OR EXISTS (SELECT 1 FROM lead_seats e WHERE e.kind='appointment' AND e.key IN (p.key, p.folder) AND json_extract(e.record,'$.agent')=$agent))";
/** The agents a lead record or appointment names for the project mailbox `$slot`. */
export declare const SLOT_LEAD_CANDIDATES_SQL = "SELECT l.agent FROM project_leads l JOIN project_mailboxes p ON p.slot=$slot AND (l.project_key IN (p.key, p.folder) OR l.project IN (p.key, p.folder))\n  UNION SELECT json_extract(e.record,'$.agent') FROM lead_seats e JOIN project_mailboxes p ON p.slot=$slot AND e.kind='appointment' AND e.key IN (p.key, p.folder)";
/** `col NOT GLOB '<slot shape>'`: the guard every deliveries enumerator carries. Fail-closed for any slot-shaped name. */
export declare const notSlot: (col: string) => string;
