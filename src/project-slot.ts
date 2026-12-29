// The name of a project mailbox's delivery slot (T493). A leaf module: no store, node or registry imports, so the places that
// enumerate mailbox names out of `deliveries` can import it without a cycle.
//
// A project mailbox keeps its deliveries in the same table as every identity's mail (receipt triggers, replay visibility and
// retention then work unchanged), under a reserved, syntactically recognisable name instead of an identity's. Nothing may
// register, claim or lease such a name, and every query that lists "mailboxes" from `deliveries` must leave it out.
import { createHash } from "node:crypto";

export const SLOT_PREFIX = "pm-";
/** pm- plus the first 32 hex characters of sha256(project key): 35 characters, inside NAME_RE and the receipt address bounds. */
export const SLOT_RE = /^pm-[0-9a-f]{32}$/;
/** The same shape as a SQLite GLOB, so a query can exclude slots without reading the registry (a read-only opener may not have the table). */
export const SLOT_GLOB = `${SLOT_PREFIX}${"[0-9a-f]".repeat(32)}`;

/** Names a project must never claim as its bare name: they already mean something to send(). Shared by allocation and by what a peer may advertise. */
export const RESERVED_ALIASES: ReadonlySet<string> = new Set(["owner", "lead"]);

export const isSlotName = (name: string): boolean => SLOT_RE.test(name);

export function slotFor(key: string): string {
  return SLOT_PREFIX + createHash("sha256").update(key).digest("hex").slice(0, 32);
}

// T1166: who may lead a project mailbox, as plain SQL for the two callers that cannot verify a lead record (the read-only prompt
// fast path and the post-tool marker bump). A superset of the real answer: signatures, expiry, revocation and the seat head are
// not checked, so it only decides who must take the verified lookup (leadingReaders). Never read access, never a wake.
const LEAD_OF_BOX = "(l.project_key IN (p.key, p.folder) OR l.project IN (p.key, p.folder))";
const SEAT_OF_BOX = "e.kind='appointment' AND e.key IN (p.key, p.folder)";
/** The project mailboxes homed on `$host` that a lead record or appointment names `$agent` for. */
export const LEAD_CANDIDATE_SLOTS_SQL = `SELECT p.slot FROM project_mailboxes p WHERE p.home_host=$host AND (
  EXISTS (SELECT 1 FROM project_leads l WHERE l.agent=$agent AND ${LEAD_OF_BOX})
  OR EXISTS (SELECT 1 FROM lead_seats e WHERE ${SEAT_OF_BOX} AND json_extract(e.record,'$.agent')=$agent))`;
/** The agents a lead record or appointment names for the project mailbox `$slot`. */
export const SLOT_LEAD_CANDIDATES_SQL = `SELECT l.agent FROM project_leads l JOIN project_mailboxes p ON p.slot=$slot AND ${LEAD_OF_BOX}
  UNION SELECT json_extract(e.record,'$.agent') FROM lead_seats e JOIN project_mailboxes p ON p.slot=$slot AND ${SEAT_OF_BOX}`;

/** `col NOT GLOB '<slot shape>'`: the guard every deliveries enumerator carries. Fail-closed for any slot-shaped name. */
export const notSlot = (col: string): string => `${col} NOT GLOB '${SLOT_GLOB}'`;
