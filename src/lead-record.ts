// Owner-signed project lead records (T208) and the `lead` / `role:lead` address (T393).
// Kept off the receipts graph: node.send resolves the address while node.ts is still initializing,
// and receipts reads DID_MAX from node at module scope.
import { z } from "zod";
import { canonical, fingerprint, sha256, ulid, verifyData } from "./crypto.ts";
import type { MbxNode } from "./node.ts";
import { ownerKeys } from "./policy.ts";
import { resolveProject, resolveProjectFresh } from "./project-key.ts";
import { identityProjects } from "./registry.ts";
import { allocateProjectMailbox, projectMailboxByKey } from "./project-mailbox.ts";
import { peerProjects } from "./project-directory.ts";
import { slotFor } from "./project-slot.ts";
import { currentHead, effectiveMode, GLOBAL_SCOPE, localLeadSeat, modeGeneration, seatOf, type LeadAppointment } from "./lead-seat.ts";

export const LEAD_DEFAULT_TTL_MS = 30 * 86_400_000;
export const LEAD_MAX_TTL_MS = 180 * 86_400_000;

// T813: plain TypeScript public types, so the published .d.ts never imports zod.
export type LeadRecord = { v: 1; type: "lead"; id: string; project: string; agent: string; host: string; iat: string; exp: string; owner_fp: string };
export type LeadRevocation = { v: 1; type: "lead-revoke"; id: string; target: string; iat: string; owner_fp: string };
const LeadRecord: z.ZodType<LeadRecord> = z.object({
  v: z.literal(1), type: z.literal("lead"), id: z.string().min(10).max(40), project: z.string().min(1).max(1024),
  agent: z.string().regex(/^[a-z0-9][a-z0-9-]{1,39}$/), host: z.string().min(1).max(40), iat: z.string().datetime(), exp: z.string().datetime(),
  owner_fp: z.string().min(4).max(64),
}).strict();
const LeadRevocation: z.ZodType<LeadRevocation> = z.object({
  v: z.literal(1), type: z.literal("lead-revoke"), id: z.string().min(10).max(40), target: z.string().min(10).max(40),
  iat: z.string().datetime(), owner_fp: z.string().min(4).max(64),
}).strict();
/** @internal */
export const LeadRevocationSchema = LeadRevocation;
/** The current lead: a v1 owner-signed record, or a v2 appointment made automatically under a signed mode (T592). */
export type EffectiveLead = LeadRecord | LeadAppointment;

const fail = (code: string, message: string): never => { throw Object.assign(new Error(message), { code }); };

export function makeLead(o: { project: string; agent: string; host: string; ownerPub: string; ttlMs?: number; now?: Date }): LeadRecord {
  const now = o.now ?? new Date(), ttl = o.ttlMs ?? LEAD_DEFAULT_TTL_MS;
  if (!(ttl > 0) || ttl > LEAD_MAX_TTL_MS) fail("LEAD_TTL", "lead TTL must be between 1 s and 180 days");
  return LeadRecord.parse({ v: 1, type: "lead", id: ulid(now.getTime()), project: o.project, agent: o.agent, host: o.host,
    iat: now.toISOString(), exp: new Date(now.getTime() + ttl).toISOString(), owner_fp: fingerprint(o.ownerPub) });
}
export function makeLeadRevocation(target: string, ownerPub: string, now = new Date()): LeadRevocation {
  return LeadRevocation.parse({ v: 1, type: "lead-revoke", id: ulid(now.getTime()), target, iat: now.toISOString(), owner_fp: fingerprint(ownerPub) });
}
export const leadSummary = (r: LeadRecord) => `Make ${r.agent}@${r.host} the lead of project ${r.project} until ${r.exp}: it can read every message of that project and forward them.`;

/** Owner keys this host trusts: its own, plus adopted owners (paired-device principals). */
export const trustedOwners = (node: MbxNode) => [...new Set([...(node.ownerPub ? [node.ownerPub] : []), ...ownerKeys(node.store.db)])];
export function signedBy(node: MbxNode, rec: unknown, sig: string, owner_fp: string): boolean {
  const pub = trustedOwners(node).find((k) => fingerprint(k) === owner_fp);
  return !!pub && verifyData(pub, canonical(rec), sig);
}

/** Local compare token, not a portable signed authorization. Includes the terminal validity because an
 * owner revocation changes the record without advancing its seat epoch. No liveness or lease claim implied. */
function leadGuardFacts(node: MbxNode, project: string, key: string, cleoRoot: string | null, now: Date) {
  const { key: seatKey, head } = seatOf(node.store, project, key);
  // A caller may be in a subfolder, while the old seat/office was recorded at the newly identified CLEO root.
  const legacyFolders = [...new Set([project, cleoRoot].filter((p): p is string => !!p && p !== key))];
  if (seatKey !== key || legacyFolders.some((folder) => localLeadSeat(node.store).read(folder)))
    fail("LEAD_SEAT_MOVED", "guard unavailable: a legacy folder-keyed lead seat still exists for this project");
  const office = projectMailboxByKey(node.store, key) ?? null;
  // A legacy folder-keyed office is not silently replaced by a new canonical office during a guarded handoff.
  if (legacyFolders.some((folder) => projectMailboxByKey(node.store, folder)))
    fail("PROJECT_HOME_CONFLICT", "the project has a legacy folder-keyed office; reconcile its home before a guarded appointment");
  if (office && office.slot !== slotFor(key)) fail("PROJECT_HOME_CONFLICT", "the project office slot does not match its key; reconcile its home before a guarded appointment");
  if (office && office.home_host !== node.host)
    fail("PROJECT_HOME_REMOTE", "the project's office is homed on another host; the local guarded appointment cannot take it");
  // Known paired advertisements only, not a global lease. Match an exact CLEO key or the same opaque slot
  // (including a folder-keyed advertisement). A folder slot is only evidence of possible ambiguity, not identity.
  const slots = new Set([slotFor(key), ...legacyFolders.map(slotFor)]);
  const foreignHomes = peerProjects(node).filter((p) => p.host !== node.host &&
    (p.key === key || slots.has(p.slot))).map((p) => p.host);
  if (foreignHomes.length)
    fail(office ? "PROJECT_HOME_CONFLICT" : "PROJECT_HOME_REMOTE", "a paired host advertises this project's key or slot; settle the office home before a local guarded appointment");
  const verified = currentHead(node, project, key, now);
  if (verified?.validity === "unverified") fail("LEAD_SEAT_FAULT", "the current local lead seat failed verification");
  const storeEpoch = node.store.get("replay:epoch") ?? fail("LEAD_SEAT_FAULT", "local store generation unavailable");
  const ownerKeys = trustedOwners(node).sort();
  const authority = { global: modeGeneration(node.store, GLOBAL_SCOPE), project: modeGeneration(node.store, key), effective: effectiveMode(node, key) };
  const facts = { domain: "agentmbx-local-lead-guard-v1", project, key, cleoRoot, seatKey, storeEpoch, host: node.host, hostKey: node.hostKeys(node.host)[0], ownerKeys, office, head, verified, authority };
  return { token: sha256(canonical(facts)), project, epoch: head?.epoch ?? 0, ref: head?.ref ?? verified?.record?.id ?? null,
    state: verified?.validity ?? "none" };
}

/** Read a coherent local snapshot for a guarded owner appointment. */
export function readLeadGuard(node: MbxNode, project: string, now = new Date()) {
  const { key, cleoRoot } = resolveProjectFresh(project);
  return node.store.readTx(() => leadGuardFacts(node, project, key, cleoRoot, now));
}

/** Store a signed lead record (verified here and again on every read). Later records for the same project supersede. */
export function storeLead(node: MbxNode, rec: unknown, sig: string, expectedSeat?: string): LeadRecord {
  const r = LeadRecord.safeParse(rec);
  if (!r.success) fail("LEAD_INVALID", `invalid lead record: ${r.error.issues[0]?.message ?? "shape"}`);
  if (!signedBy(node, r.data!, sig, r.data!.owner_fp)) fail("LEAD_SIGNATURE", "lead record is not signed by an owner key this host trusts");
  // project_key is derived here from the signed folder and is never part of what the owner signed (T543); NULL without a CLEO id.
  // One transaction: a lead set on this host also allocates the project's mailbox (T493, once; the first lead set fixes its home host),
  // and a refusal there (the reserved name is taken) leaves no half-designated lead behind.
  // T592: the same transaction moves the project's lead seat to this record at the next epoch. An owner signature is its own
  // authority, so it takes the seat at whatever epoch it is now. A record older than the current head (a replay, or a late copy) is
  // kept as history, as before, but never takes the seat.
  node.store.tx(() => {
    const { cleoId, key, cleoRoot } = expectedSeat === undefined ? resolveProject(r.data!.project) : resolveProjectFresh(r.data!.project);
    const { seat, key: seatKey, head } = seatOf(node.store, r.data!.project, key);
    const now = new Date();
    const current = head?.ref ?? legacyHead(node, r.data!.project, key, now)?.record.id;
    if (expectedSeat !== undefined) {
      if (!/^[0-9a-f]{64}$/.test(expectedSeat) || leadGuardFacts(node, r.data!.project, key, cleoRoot, now).token !== expectedSeat)
        fail("LEAD_EPOCH_STALE", "local lead seat or authority changed; read a new guard and obtain fresh owner approval");
      if (!signedBy(node, r.data!, sig, r.data!.owner_fp)) fail("LEAD_SIGNATURE", "owner authority changed");
      if (Date.parse(r.data!.exp) <= now.getTime()) fail("LEAD_EXPIRED", "the proposed lead record expired");
      if (current && current >= r.data!.id) fail("LEAD_EPOCH_STALE", "the proposed lead record is not newer than the current head");
      if (r.data!.host !== node.host || !node.knownLocalName(r.data!.agent)) fail("LEAD_INVALID", "the proposed lead must still be a known local mailbox");
    }
    const n = node.store.db.prepare("INSERT OR IGNORE INTO project_leads (id,project,agent,record,sig,received_at,project_key) VALUES (?,?,?,?,?,?,?)")
      .run(r.data!.id, r.data!.project, r.data!.agent, JSON.stringify(r.data), sig, new Date().toISOString(), cleoId).changes;
    if (!n) {
      if (expectedSeat !== undefined) fail("LEAD_EPOCH_STALE", "the guarded record was already stored; read the current seat");
      return; // unguarded legacy replay: already stored, the seat does not move twice
    }
    const older = !!current && current > r.data!.id;
    if (!older) seat.compareAndSwap(seatKey, head?.epoch ?? 0, { kind: "owner", ref: r.data!.id });
    node.store.audit("lead.set", { id: r.data!.id, project: r.data!.project, agent: `${r.data!.agent}@${r.data!.host}`, exp: r.data!.exp, ...(older ? { superseded_by: current } : {}), ...(expectedSeat !== undefined ? { expected_seat: expectedSeat } : {}) });
    if (r.data!.host === node.host) allocateProjectMailbox(node, r.data!.project);
  });
  return r.data!;
}

/** Revoke a stored lead record with a signed revocation. */
export function revokeLead(node: MbxNode, rev: unknown, sig: string): LeadRevocation {
  const r = LeadRevocation.safeParse(rev);
  if (!r.success) fail("LEAD_INVALID", "invalid lead revocation");
  if (!signedBy(node, r.data!, sig, r.data!.owner_fp)) fail("LEAD_SIGNATURE", "lead revocation is not signed by an owner key this host trusts");
  const n = node.store.db.prepare("UPDATE project_leads SET revocation=?, revocation_sig=? WHERE id=? AND revocation IS NULL").run(JSON.stringify(r.data), sig, r.data!.target).changes;
  if (!n) {
    // T592: an automatic appointment is revoked by appending the owner's revocation to its seat, at the next epoch.
    const seat = localLeadSeat(node.store);
    const at = node.store.db.prepare("SELECT key, epoch FROM lead_seats WHERE ref=? AND kind='appointment'").get(r.data!.target) as { key: string; epoch: number } | undefined;
    if (!at || seat.read(at.key)?.epoch !== at.epoch) fail("LEAD_NOT_FOUND", `no active lead record ${r.data!.target}`);
    seat.compareAndSwap(at!.key, at!.epoch, { kind: "revoke", ref: r.data!.id, record: JSON.stringify(r.data), sig });
  }
  node.store.audit("lead.revoke", { id: r.data!.target, revocation: r.data!.id });
  return r.data!;
}

/** The current lead of `project`, re-verified now: the newest authenticated record supersedes older ones even when it ends. A record belongs to the
 *  folder it was signed for, or to any other checkout of the same CLEO project (T543: the stored key matches). The owner's
 *  signature is checked exactly as before; the key only decides which signed records are candidates for this project. */
export function activeLead(node: MbxNode, project: string, now = new Date()): EffectiveLead | null {
  return leadFor(node, project, resolveProject(project).key, now);
}
export function leadFor(node: MbxNode, project: string, key: string, now: Date): EffectiveLead | null {
  const head = currentHead(node, project, key, now);
  return head?.validity === "active" ? head.record : null;
}

/** The newest authenticated v1 record of `project` (or exactly record `id`), with its validity now. Never skips a terminal head. */
export function legacyHead(node: MbxNode, project: string, key: string, now: Date, id?: string): { record: LeadRecord; validity: LeadValidity } | null {
  const rows = id
    ? node.store.db.prepare("SELECT id,record,sig,revocation,revocation_sig,project_key FROM project_leads WHERE id=?").iterate(id)
    : node.store.db.prepare("SELECT id,record,sig,revocation,revocation_sig,project_key FROM project_leads WHERE project=? OR project_key=? ORDER BY id DESC").iterate(project, key);
  for (const row of rows) {
    const checked = checkedLead(node, row as LeadRow, project, key, now);
    if (checked) return checked;
  }
  return null;
}

type LeadRow = {
  id: string; record: string; sig: string; revocation: string | null;
  revocation_sig: string | null; project_key: string | null;
};
type LeadValidity = "active" | "revoked" | "expired";

/** Authenticate a matching record before its lifetime/revocation can shadow older authority. */
function checkedLead(node: MbxNode, row: LeadRow, project: string, key: string, now: Date): { record: LeadRecord; validity: LeadValidity } | null {
  let rec: LeadRecord;
  try { const p = LeadRecord.safeParse(JSON.parse(row.record)); if (!p.success) return null; rec = p.data; } catch { return null; }
  if (rec.id !== row.id || (rec.project !== project && row.project_key !== key) || !signedBy(node, rec, row.sig, rec.owner_fp)) return null;
  if (row.revocation && row.revocation_sig) {
    try {
      const rv = LeadRevocation.safeParse(JSON.parse(row.revocation));
      if (rv.success && rv.data.target === rec.id && signedBy(node, rv.data, row.revocation_sig, rv.data.owner_fp)) return { record: rec, validity: "revoked" };
    } catch { /* a malformed revocation takes nothing away */ }
  }
  return { record: rec, validity: Date.parse(rec.exp) <= now.getTime() ? "expired" : "active" };
}

export const LEAD_HISTORY_LIMIT = 20;
export interface LeadHistoryEntry {
  id: string;
  record: LeadRecord | null;
  state: "head" | "shadowed" | "invalid" | "unverified";
  reason: LeadValidity | "invalid" | "oversized";
}
export interface LeadHistory {
  head: LeadRecord | null;
  active: LeadRecord | null;
  state: LeadValidity | "none" | "unknown";
  records: LeadHistoryEntry[];
  truncated: boolean;
}

/** Bounded diagnostic history, not a new authority/liveness source. Unknown coverage never means vacant. */
export function leadHistory(node: MbxNode, project: string, key = resolveProject(project).key, now = new Date(), limit = LEAD_HISTORY_LIMIT): LeadHistory {
  if (!Number.isInteger(limit) || limit < 1 || limit > LEAD_HISTORY_LIMIT) fail("LEAD_HISTORY_LIMIT", "lead history limit must be between 1 and 20");
  const rows = node.store.db.prepare(`SELECT id,substr(record,1,8193) AS record,substr(sig,1,129) AS sig,
    substr(revocation,1,2049) AS revocation,substr(revocation_sig,1,129) AS revocation_sig,project_key,
    (length(record)>8192 OR length(sig)>128 OR COALESCE(length(revocation),0)>2048 OR COALESCE(length(revocation_sig),0)>128) AS oversized
    FROM project_leads WHERE project=? OR project_key=? ORDER BY id DESC LIMIT ?`).all(project, key, limit + 1) as (LeadRow & { oversized: number })[];
  const view: LeadHistory = { head: null, active: null, state: "none", records: [], truncated: rows.length > limit };
  let unknownHead = false;
  for (const row of rows.slice(0, limit)) {
    if (row.oversized) {
      if (!view.head) unknownHead = true;
      view.records.push({ id: row.id, record: null, state: "unverified", reason: "oversized" });
      continue;
    }
    const checked = checkedLead(node, row, project, key, now);
    if (!checked) { view.records.push({ id: row.id, record: null, state: "invalid", reason: "invalid" }); continue; }
    const head = !view.head && !unknownHead;
    if (head) {
      view.head = checked.record; view.state = checked.validity;
      if (checked.validity === "active") view.active = checked.record;
    }
    view.records.push({ id: row.id, record: checked.record, state: head ? "head" : unknownHead ? "unverified" : "shadowed", reason: checked.validity });
  }
  if (!view.head && (view.truncated || unknownHead)) view.state = "unknown";
  return view;
}
/** Every project's current lead, each re-verified now like `activeLead` (T496). A project whose head is
 *  expired/revoked, or has no authenticated record, has no entry. One entry per project, however many checkouts have
 *  records (T543). Ordered by project folder. */
export function activeLeads(node: MbxNode, now = new Date()): EffectiveLead[] {
  const out: EffectiveLead[] = [];
  // Seats written only by automatic appointments have no v1 row; their key stands in for the folder (T592).
  for (const g of node.store.db.prepare(`SELECT k, MIN(project) AS project FROM (SELECT COALESCE(project_key, project) AS k, project FROM project_leads
    UNION SELECT key, key FROM lead_seats) GROUP BY k ORDER BY MIN(project)`).all() as { k: string; project: string }[]) {
    const lead = leadFor(node, g.project, g.k, now);
    if (lead && !out.some((l) => l.id === lead.id)) out.push(lead);
  }
  return out;
}
export const isLead = (node: MbxNode, agent: string, project: string | undefined) =>
  !!project && ((l) => !!l && l.agent === agent && l.host === node.host)(activeLead(node, project));

export interface ProjectLeadView { project: string | null; address: string | null; exp: string | null }

/** What `agentmbx status` and `agentmbx whoami` show for the owner-designated lead. */
export function projectLeadView(node: MbxNode, project: string | undefined, now = new Date()): ProjectLeadView {
  if (!project) return { project: null, address: null, exp: null };
  const lead = activeLead(node, project, now);
  if (!lead) return { project, address: null, exp: null };
  return { project, address: `${lead.agent}@${lead.host}`, exp: lead.exp };
}

export function projectLeadLine(view: ProjectLeadView): string {
  if (!view.project) return "lead: no project";
  if (!view.address || !view.exp) return "lead: none";
  return `lead: ${view.address} until ${view.exp}`;
}

const leadToken = (to: string): boolean => to === "lead" || to === "role:lead";

/** The expanded `to` plus the address `lead`/`role:lead` resolved to (null when no lead token was
 *  present), so the caller can mark exactly the targets the tokens produced (T491). */
export interface LeadResolution { to: string[]; leadAddress: string | null }

/** Expand `lead` and `role:lead` to the project's current lead before the envelope is signed: its project office on this host
 *  (T594), else the lead's address on its paired host.
 *  Any other role stays a fan-out. Both tokens are one address and are de-duplicated. A prebuilt
 *  envelope is not passed here: its signature already commits to `to`. Holder liveness is NOT
 *  consulted here (that graph belongs to receipts); the returned leadAddress lets the caller mark
 *  the resolved targets for the send-time receipt check. */
export function resolveLeadRecipients(node: MbxNode, fromName: string, to: string[], project?: string): LeadResolution {
  if (!to.some(leadToken)) return { to, leadAddress: null };
  const folder = project || identityProjects(node.store, fromName)[0];
  if (!folder) fail("NO_PROJECT", "no project for this sender: lead and role:lead need the sender's project");
  const lead = activeLead(node, folder) ?? fail("NO_LEAD", "no owner-designated lead is set for this sender's project");
  // Copy before the peer callback: a closure drops the null narrowing on `lead`.
  const { agent, host } = lead;
  const approved = node.peers().some((p) => p.state === "approved" && p.host === host);
  if (host !== node.host && !approved) fail("NO_LEAD", `no owner-designated lead is reachable at ${agent}@${host}`);
  // T594 (AC3): a lead on this host reads its project office, so `lead` and `role:lead` deliver to the office slot, the same one
  // destination as the bare project name and <project>-lead. The head reads it; a new head reads it next, with nothing to move.
  const office = host === node.host ? projectMailboxByKey(node.store, resolveProject(folder!).key) : undefined;
  const address = office?.home_host === node.host ? office.slot : host === node.host ? agent : `${agent}@${host}`;
  const out: string[] = [];
  for (const token of to) {
    const next = leadToken(token) ? address : token;
    if (!out.includes(next)) out.push(next);
  }
  return { to: out, leadAddress: address };
}

/** T892: an owner lead record is reminded 7 days and again 48 hours before it lapses (a policy gets one reminder at 48 h). */
export const LEAD_REMINDER_STAGES = [{ stage: "7d", ms: 7 * 86_400_000 }, { stage: "48h", ms: 2 * 86_400_000 }] as const;

/**
 * T892 (axiom-app: a 30-day record lapsed with no warning): the owner-signed lead records still current for their project whose
 * expiry falls inside a reminder stage not yet sent (sendLeadReminders); only the latest stage due is returned, so a daemon that
 * was down does not send both. A superseded or revoked record is never reminded.
 */
export function dueLeadReminders(node: MbxNode, now = new Date()): { record: LeadRecord; stage: string }[] {
  const t = now.getTime(), out: { record: LeadRecord; stage: string }[] = [];
  const rows = node.store.db.prepare("SELECT record FROM project_leads WHERE revocation IS NULL").all() as { record: string }[];
  for (const row of rows) {
    let rec: LeadRecord;
    try { rec = JSON.parse(row.record) as LeadRecord; } catch { continue; }
    if (rec.v !== 1 || rec.type !== "lead") continue;
    const left = Date.parse(rec.exp) - t;
    if (!(left > 0)) continue;
    const due = [...LEAD_REMINDER_STAGES].reverse().find((s) => left <= s.ms);
    if (!due) continue;
    let current: EffectiveLead | null = null;
    try { current = activeLead(node, rec.project, now); } catch { continue; }
    if (!current || current.id !== rec.id) continue;
    if (node.store.db.prepare("SELECT 1 FROM kv WHERE k=?").get(`lead-reminded:${rec.id}:${due.stage}`)) continue;
    out.push({ record: rec, stage: due.stage });
  }
  return out;
}

/** Send each due reminder with `send`, then mark it sent. T1117: one whose send throws stays due for the next pass, and never
 *  stops the others. A later stage covers the earlier one, so every stage up to it is marked. */
export function sendLeadReminders(node: MbxNode, send: (due: { record: LeadRecord; stage: string }) => void, now = new Date()): void {
  for (const due of dueLeadReminders(node, now)) try {
    send(due);
    const ms = LEAD_REMINDER_STAGES.find((s) => s.stage === due.stage)!.ms;
    for (const s of LEAD_REMINDER_STAGES) if (s.ms >= ms) node.store.db.prepare("INSERT INTO kv (k,v) VALUES (?,?) ON CONFLICT(k) DO NOTHING").run(`lead-reminded:${due.record.id}:${s.stage}`, now.toISOString());
  } catch { /* still due: the next pass sends it */ }
}
