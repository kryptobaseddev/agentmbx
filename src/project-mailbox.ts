// The project mailbox (T493, ADR-037): mail to the bare project name is stored once, owned by the project, not by any persona.
// This module holds the registry, the bare-name rewrite and the reader lookup. Who may READ a slot is a separate question
// (the lease-fenced check in node.ts); nothing here grants access.
import { basename } from "node:path";
import { NAME_RE } from "./envelope.ts";
import { leadFor, type EffectiveLead } from "./lead-record.ts";
import type { MbxNode } from "./node.ts";
import { resolveProject } from "./project-key.ts";
import { assertSingleHome, resolveRemoteProject } from "./project-directory.ts";
import { isSlotName, LEAD_CANDIDATE_SLOTS_SQL, RESERVED_ALIASES, slotFor } from "./project-slot.ts";
import type { Store } from "./store.ts";

export { isSlotName, slotFor } from "./project-slot.ts";

export interface ProjectMailbox {
  /** resolveProject(folder).key: the CLEO project id, else the folder path. Never changes. */
  key: string;
  slot: string;
  /** The bare name senders use. Null when the folder name is not a usable mailbox name or another project owns it. */
  alias: string | null;
  /** The host that ran the first `lead set` for this key. Immutable (D2). */
  home_host: string;
  source: "cleo" | "folder";
  /** The folder the mailbox was allocated from. Local display only, never transmitted. */
  folder: string | null;
  created_at: string;
}

const fail = (code: string, message: string): never => { throw Object.assign(new Error(message), { code }); };

export const projectMailboxByKey = (store: Pick<Store, "db">, key: string): ProjectMailbox | undefined =>
  store.db.prepare("SELECT key,slot,alias,home_host,source,folder,created_at FROM project_mailboxes WHERE key=?").get(key) as unknown as ProjectMailbox | undefined;
export const projectMailboxBySlot = (store: Pick<Store, "db">, slot: string): ProjectMailbox | undefined =>
  isSlotName(slot) ? store.db.prepare("SELECT key,slot,alias,home_host,source,folder,created_at FROM project_mailboxes WHERE slot=?").get(slot) as unknown as ProjectMailbox | undefined : undefined;
export const projectMailboxByAlias = (store: Store, alias: string): ProjectMailbox | undefined =>
  store.db.prepare("SELECT key,slot,alias,home_host,source,folder,created_at FROM project_mailboxes WHERE alias=?").get(alias) as unknown as ProjectMailbox | undefined;

/** True for an allocated slot. The syntactic shape alone (`isSlotName`) is what guards use; this is the registry's word. */
export const isAllocatedSlot = (store: Store, name: string): boolean => !!projectMailboxBySlot(store, name);

/**
 * Names register and claim must refuse (T492 calls this): any slot-shaped name, and the bare name of an allocated project mailbox.
 * Existing mailboxes of that name stay readable; this only decides whether a NEW claim or registration may take it.
 */
export function reservedByProjectMailbox(store: Store, name: string): boolean {
  return isSlotName(name) || !!projectMailboxByAlias(store, name);
}

/** The bare name a folder's project would answer to: its project root's basename, lowercased to a mailbox name. */
export function aliasFor(folder: string, root: string | null): string | null {
  const base = basename(root ?? folder).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");
  return NAME_RE.test(base) && !RESERVED_ALIASES.has(base) ? base : null;
}

export interface Allocation { mailbox: ProjectMailbox; created: boolean; warnings: string[] }

/**
 * Create the project mailbox for the project `folder` belongs to, once. Idempotent: a second call (or a call from another
 * checkout of the same CLEO project) returns the existing row and never moves its home host or alias. Collisions fail visibly.
 */
export function allocateProjectMailbox(node: MbxNode, folder: string, now = new Date()): Allocation {
  const id = resolveProject(folder);
  const db = node.store.db;
  const existing = projectMailboxByKey(node.store, id.key);
  if (existing) return { mailbox: existing, created: false, warnings: [] };
  const slot = slotFor(id.key);
  const taken = (sql: string) => !!db.prepare(sql).get(slot);
  if (projectMailboxBySlot(node.store, slot) || taken("SELECT 1 FROM agents WHERE name=?") || taken("SELECT 1 FROM identities WHERE name=?")
    || taken("SELECT 1 FROM identity_leases WHERE name=?") || taken("SELECT 1 FROM deliveries WHERE agent=? LIMIT 1") || node.store.get(`alias:${slot}`) !== undefined)
    fail("PROJECT_SLOT_TAKEN", `the project mailbox name ${slot} is already in use on ${node.host}; refusing to allocate over it`);
  const warnings: string[] = [];
  let alias = aliasFor(folder, id.cleoRoot);
  if (alias === null) warnings.push(`the folder name of ${id.cleoRoot ?? folder} is not a usable mailbox name; the project mailbox is addressable as ${slot}@${node.host} only`);
  else if (projectMailboxByAlias(node.store, alias)) {
    warnings.push(`${alias} already names another project's mailbox on ${node.host}; this project mailbox is addressable as ${slot}@${node.host} only`);
    alias = null;
  }
  const row: ProjectMailbox = { key: id.key, slot, alias, home_host: node.host, source: id.cleoId ? "cleo" : "folder", folder: id.cleoRoot ?? folder, created_at: now.toISOString() };
  node.store.tx(() => {
    db.prepare("INSERT INTO project_mailboxes (key,slot,alias,home_host,source,folder,created_at) VALUES (?,?,?,?,?,?,?)")
      .run(row.key, row.slot, row.alias, row.home_host, row.source, row.folder, row.created_at);
    node.store.audit("project_mailbox.allocated", { key: row.key, slot: row.slot, alias: row.alias, home_host: row.home_host, source: row.source });
  });
  if (alias !== null && (node.establishedLocalName(alias) || node.knownLocalName(alias)))
    warnings.push(`a mailbox named ${alias} already exists here; new mail to ${alias} now goes to the project mailbox, and its old mail stays where it is until it is migrated (T494)`);
  return { mailbox: row, created: true, warnings };
}

export interface RewrittenRecipients { to: string[]; notes: string[] }
/** <project>-lead: the office's second alias (T594). */
const LEAD_SUFFIX = "-lead";

/**
 * Replace a bare project name (or name@this-host) with the project's slot BEFORE the envelope is signed, so the signed bytes name the
 * destination that is actually used, and ahead of ordinary alias resolution: a legacy `agentmbx -> agentmbx-lead` alias must not
 * divert project mail into a personal inbox. Anything that is not an allocated alias passes through untouched; a prebuilt,
 * already-signed envelope is never passed here. Two spellings of one project collapse to one recipient.
 */
export function rewriteProjectAliases(node: MbxNode, to: string[], project?: string, replySender?: string | null): RewrittenRecipients {
  const rows = node.store.db.prepare("SELECT alias,slot,key,source FROM project_mailboxes WHERE alias IS NOT NULL").all() as { alias: string; slot: string; key: string; source: string }[];
  const anyPeer = !!node.store.db.prepare("SELECT 1 FROM peer_project_mailboxes LIMIT 1").get();
  const remoteSlots = to.some((t) => { const at = t.indexOf("@"); return at > 0 && isSlotName(t.slice(0, at)) && t.slice(at + 1) !== node.host; });
  if (!rows.length && !anyPeer && !remoteSlots) return { to, notes: [] };
  const bySlot = new Map(rows.map((r) => [r.alias, r]));
  const out: string[] = [], notes: string[] = [];
  let ownKey: string | null | undefined;
  const own = () => ownKey === undefined ? (ownKey = project ? resolveProject(project).cleoId : null) : ownKey; // only read when two projects answer to one name
  for (const t of to) {
    const at = t.indexOf("@");
    const raw = at === -1 ? t : t.slice(0, at), host = at === -1 ? undefined : t.slice(at + 1);
    const plain = !t.includes(":") && t !== "*" && t !== "owner";
    // T806: a reply goes back to the mailbox that sent the message it answers. A persona whose name equals a project alias
    // sent from its own mailbox, so its reply must not be diverted into the project mailbox of the same name.
    if (plain && replySender && (host === undefined || host === node.host) && replySender === `${raw}@${node.host}`) {
      if (bySlot.has(raw)) notes.push(`${raw}@${node.host} sent the message this answers, so the reply goes to it, not to the project mailbox of the same name`);
      const exact = `${raw}@${node.host}`;
      if (!out.includes(exact)) out.push(exact);
      continue;
    }
    const local = plain && (host === undefined || host === node.host) ? bySlot.get(raw) : undefined;
    if (local !== undefined) {
      if (local.source === "cleo") assertSingleHome(node, local.key, raw); // two hosts that both allocated this project: no guess
      if (!out.includes(local.slot)) out.push(local.slot);
      const held = node.store.db.prepare("SELECT 1 FROM identity_leases WHERE name=? AND released_at IS NULL").get(raw);
      notes.push(`${raw} is the project mailbox${held ? ` (a live mailbox of the same name exists; it does not receive this)` : ""}: delivered once to the project, read by its lead`);
      continue;
    }
    // T594 (AC3): <project>-lead is the office too, unless a mailbox of that name already exists here (a persona, a lease, mail or a
    // rename alias). That collision is never silently overwritten: the persona keeps its name and its mail, and the sender is told.
    const office = plain && (host === undefined || host === node.host) && raw.endsWith(LEAD_SUFFIX) ? bySlot.get(raw.slice(0, -LEAD_SUFFIX.length)) : undefined;
    if (office !== undefined) {
      if (node.knownLocalName(raw)) {
        notes.push(`${raw} is an existing mailbox on ${node.host}, so it receives this; the ${office.alias} project office is addressed as ${office.alias} or lead`);
        if (!out.includes(raw)) out.push(raw);
        continue;
      }
      if (office.source === "cleo") assertSingleHome(node, office.key, office.alias);
      if (!out.includes(office.slot)) out.push(office.slot);
      notes.push(`${raw} is the ${office.alias} project office: delivered once to the project, read by its lead`);
      continue;
    }
    // T493 S3: a project mailbox that lives on a paired host. Its slot comes from that host's signed directory, never from the sender.
    const remote = plain && (host === undefined || host !== node.host) && (anyPeer || (host !== undefined && isSlotName(raw)))
      ? resolveRemoteProject(node, raw, host, own) : null;
    const dest = remote?.to ?? t;
    if (remote) notes.push(remote.note);
    if (!out.includes(dest)) out.push(dest);
  }
  return { to: out, notes };
}

/**
 * The project keys a mailbox name belongs to. A project mailbox slot belongs to its own project. A persona belongs to the projects
 * in its identity_projects bindings (T515: the explicit membership, never a cwd or a folder name): the CLEO id stored with the
 * binding, else the folder, which is then the key (resolveProject, T543). Empty for a name bound to nothing.
 */
export function projectKeysOf(store: Pick<Store, "db">, name: string): string[] {
  const box = projectMailboxBySlot(store, name);
  if (box) return [box.key];
  const rows = store.db.prepare("SELECT project,project_key FROM identity_projects WHERE name=?").all(name) as { project: string; project_key: string | null }[];
  return [...new Set(rows.map((r) => r.project_key ?? r.project))].sort();
}

export interface ProjectReader { mailbox: ProjectMailbox; lead: EffectiveLead | null }

/**
 * The agent that leads the project mailbox `slot` on this host right now, or null: no such mailbox, no lead, a lead designated for
 * another host, an expired or a revoked record. The wake dispatcher keys project mail to this agent (T557); it is the same lookup
 * `projectReader` and `projectsLedBy` end in, so who is woken and who may read can never disagree.
 */
export const leadAgentOf = (node: MbxNode, slot: string, now = new Date()): string | null => projectReader(node, slot, now)?.lead?.agent ?? null;

/**
 * The project mailbox for `slot` and the lead who may read it right now: the owner-signed, unrevoked, unexpired lead record for
 * the project's key, designated on THIS host (a lead elsewhere cannot read the home mailbox, T552). Null for a name that is not
 * an allocated slot. Re-verified on every call; a role label, a folder or a lead record alone is not read access to anything.
 */
export function projectReader(node: MbxNode, slot: string, now = new Date()): ProjectReader | null {
  const mailbox = projectMailboxBySlot(node.store, slot);
  if (!mailbox) return null;
  const lead = leadFor(node, mailbox.folder ?? mailbox.key, mailbox.key, now);
  return { mailbox, lead: lead && lead.host === node.host ? lead : null };
}

/**
 * The project mailboxes whose current lead on this host is `agent`: owner-signed, unrevoked, unexpired, designated here. Database
 * reads only (it runs inside the caller's lease operation). A role label, a folder or an old lead record is not in this list.
 */
export const projectsLedBy = (node: MbxNode, agent: string, now = new Date()): ProjectMailbox[] => leadingReaders(node, agent, now).map((r) => r.mailbox);

/**
 * `projectsLedBy` with the lead record that makes `agent` the lead of each project, for an action that must name the record it acted
 * on (T495). The one lookup behind reading, waking and moving project mail, so the three can never disagree about who leads.
 */
export function leadingReaders(node: MbxNode, agent: string, now = new Date()): (ProjectReader & { lead: EffectiveLead })[] {
  const rows = node.store.db.prepare("SELECT key,slot,alias,home_host,source,folder,created_at FROM project_mailboxes WHERE home_host=?").all(node.host) as unknown as ProjectMailbox[];
  const out: (ProjectReader & { lead: EffectiveLead })[] = [];
  for (const row of rows) {
    const lead = leadFor(node, row.folder ?? row.key, row.key, now);
    if (lead && lead.host === node.host && lead.agent === agent) out.push({ mailbox: { ...row }, lead });
  }
  return out;
}

/** A project mailbox whose mail a session must be told about, with the name a notice uses for it. */
export interface NoticeBox { slot: string; label: string }

/**
 * The project mailboxes whose mail a session of `agent` must hear about beside its own (T1166): the ones it leads on this host
 * right now, from the lookup that decides who reads and who is woken (`leadingReaders`). So a new lead hears about the waiting mail
 * at once and the one it replaced hears nothing more. Database reads only, no process probe; empty for an agent that leads nothing.
 * Hooks call this on every prompt, tool call and stop of every agent, so an agent no lead record names pays one statement: the
 * verified lookup (three statements and a signature check per project mailbox on this host) runs only for a named one.
 */
export function projectNoticeBoxes(node: MbxNode, agent: string, now = new Date()): NoticeBox[] {
  if (!node.store.db.prepare(`${LEAD_CANDIDATE_SLOTS_SQL} LIMIT 1`).get({ $host: node.host, $agent: agent })) return [];
  return leadingReaders(node, agent, now).map((r) => ({ slot: r.mailbox.slot, label: projectLabel(r.mailbox) }));
}

/** A project mailbox named by its bare name, its slot or its key. */
export function resolveProjectMailbox(store: Store, ref: string): ProjectMailbox | undefined {
  return projectMailboxByAlias(store, ref) ?? projectMailboxBySlot(store, ref) ?? projectMailboxByKey(store, ref);
}

/** How a person should read a slot: the bare name when it has one, otherwise the key's source. */
export const projectLabel = (m: ProjectMailbox): string => m.alias ?? m.slot;
