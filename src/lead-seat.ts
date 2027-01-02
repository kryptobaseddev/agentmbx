// T592 (T588 S2): owner-signed autonomy modes and the epoch-fenced lead seat (ADR-100 invariant 3, D049, D050, D054).
// One seat per project key. Every head change appends one row at epoch+1 under compare-and-swap at the project's home
// authority; a writer holding an older epoch is refused. The seat sits behind LeadSeat so a Nexus-backed seat (cleocode
// T14935) can replace the local one for linked projects without changing this protocol.
// Modes are owner-signed: one global record, inherited, with an optional per-project override. They name WHO approves a
// fixed catalog of project-local lifecycle controls and how the owner hears of it, never which powers exist.
import { z } from "zod";
import { canonical, fingerprint, signData, ulid, verifyData } from "./crypto.ts";
import { LEAD_DEFAULT_TTL_MS, LEAD_MAX_TTL_MS, LeadRevocationSchema, legacyHead, signedBy, type LeadRecord, type LeadRevocation } from "./lead-record.ts";
import { activityKey, MCP_HEARTBEAT_MS, parseActivity, SHARED_IDLE_MS } from "./identity-availability.ts";
import { identityGeneration } from "./identity-control.ts";
import { inspectLeaseProcesses, processGone, UNKNOWN_PROCESS, type IdentityLease, type ProcessEvidence } from "./identity-leases.ts";
import { livenessOf } from "./liveness.ts";
import { alive, LIVE_AGENT_MS, SESSION_FRESH_MS, type MbxNode } from "./node.ts";
import { recordedStartEpochMs, sameProcessState } from "./proc.ts";
import { allocateProjectMailbox, projectMailboxByKey } from "./project-mailbox.ts";
import { resolveProject } from "./project-key.ts";
import type { Store } from "./store.ts";

const fail = (code: string, message: string): never => { throw Object.assign(new Error(message), { code }); };
const ULID = z.string().min(10).max(40);
const AGENT = z.string().regex(/^[a-z0-9][a-z0-9-]{1,39}$/);

// ---- modes ---------------------------------------------------------------------------------------------------------
export const LEAD_MODES = ["strict", "balanced", "yolo"] as const;
export type LeadMode = (typeof LEAD_MODES)[number];
/** The scope of the one global setting. Any other scope is a project key (resolveProject(folder).key). */
export const GLOBAL_SCOPE = "*";

// ---- T596 (T588 S6): the one escalation list ---------------------------------------------------------------------------
/** Seconds after the last usable heartbeat (or the start of a vacancy or backlog) at which each rung fires. D039/D040. */
export interface EscalationLadder {
  /** Metadata notice to the project members (or a live lead about its backlog). */
  notice_s: number;
  /** Guarded forwarding of the stale lead's project work to the office, and ranked stale-office replacement (T594). */
  reassign_s: number;
  /** Blocked-recovery escalation to the owner, in every mode. */
  owner_s: number;
}
/** The accepted defaults: 600 s, 1800 s, 3600 s. The ONE place these rungs live; an owner-signed mode record may override them. */
export const LEAD_ESCALATION_DEFAULT: Readonly<EscalationLadder> = Object.freeze({ notice_s: 600, reassign_s: 1800, owner_s: 3600 });
const RUNG = z.number().int().min(60).max(7 * 86_400);
const LadderSchema = z.object({ notice_s: RUNG, reassign_s: RUNG, owner_s: RUNG }).strict()
  .refine((l) => l.notice_s < l.reassign_s && l.reassign_s < l.owner_s, "escalation rungs must increase: notice < reassign < owner");

// T813: plain TypeScript public types, so the published .d.ts never imports zod.
export type LeadModeRecord = { v: 1; type: "lead-mode"; id: string; mode: LeadMode | "inherit"; scope: string; gen: number; iat: string; owner_fp: string;
  order?: string[] | undefined; ladder?: EscalationLadder | undefined };
const LeadModeRecordSchema: z.ZodType<LeadModeRecord> = z.object({
  v: z.literal(1), type: z.literal("lead-mode"), id: ULID,
  // "inherit" ends a project override; it is meaningless (and refused) for the global setting.
  mode: z.enum([...LEAD_MODES, "inherit"]), scope: z.string().min(1).max(1024),
  // Generation per scope: the record names the generation it creates, so a replayed or concurrently signed record loses the CAS.
  gen: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER), iat: z.string().datetime(), owner_fp: z.string().min(4).max(64),
  // T594: the succession ranking rule's first tier, signed with the mode: harness names (claude, codex) and roles (role:lead),
  // best first. Absent: no preference, every candidate ties at that tier (D039/D040 consume it as configuration only).
  order: z.array(z.string().regex(/^(role:)?[a-z0-9][a-z0-9._-]{0,39}$/)).min(1).max(16).optional(),
  // T596: the escalation list, signed with the mode. Absent: inherited (a project override without one uses the global list).
  ladder: LadderSchema.optional(),
}).strict().refine((r) => !(r.mode === "inherit" && r.scope === GLOBAL_SCOPE), "the global mode cannot inherit")
  .refine((r) => !(r.mode === "inherit" && r.order), "an inherit record carries no ranking order")
  .refine((r) => !(r.mode === "inherit" && r.ladder), "an inherit record carries no escalation list");

export function makeLeadMode(o: { mode: LeadMode | "inherit"; scope: string; gen: number; ownerPub: string; order?: string[]; ladder?: EscalationLadder; now?: Date }): LeadModeRecord {
  const now = o.now ?? new Date();
  return LeadModeRecordSchema.parse({ v: 1, type: "lead-mode", id: ulid(now.getTime()), mode: o.mode, scope: o.scope, gen: o.gen, iat: now.toISOString(), owner_fp: fingerprint(o.ownerPub),
    ...(o.order?.length ? { order: o.order } : {}), ...(o.ladder ? { ladder: o.ladder } : {}) });
}
const orderNote = (r: LeadModeRecord) => (r.order ? ` Succession prefers ${r.order.join(", ")}, in that order.` : "")
  + (r.ladder ? ` Escalation: notice at ${r.ladder.notice_s} s, reassign at ${r.ladder.reassign_s} s, owner at ${r.ladder.owner_s} s.` : "");
export const leadModeSummary = (r: LeadModeRecord) => (r.scope === GLOBAL_SCOPE
  ? `Set the AgentMBX lead autonomy mode to ${r.mode} for every project without its own setting (generation ${r.gen}).`
  : r.mode === "inherit" ? `Remove the lead autonomy override of project ${r.scope}; it inherits the global mode again (generation ${r.gen}).`
    : `Set the lead autonomy mode of project ${r.scope} to ${r.mode} (generation ${r.gen}).`) + orderNote(r);

/** The current generation of one mode scope (0 when none was ever signed). */
export function modeGeneration(store: Store, scope: string): number {
  return (store.db.prepare("SELECT MAX(gen) AS g FROM lead_modes WHERE scope=?").get(scope) as { g: number | null }).g ?? 0;
}

/** Store an owner-signed mode record. Compare-and-swap on its scope's generation: replays and concurrent losers are refused. */
export function storeLeadMode(node: MbxNode, rec: unknown, sig: string): LeadModeRecord {
  const p = LeadModeRecordSchema.safeParse(rec);
  if (!p.success) fail("LEAD_MODE_INVALID", `invalid lead mode record: ${p.error.issues[0]?.message ?? "shape"}`);
  const r = p.data!;
  if (!signedBy(node, r, sig, r.owner_fp)) fail("LEAD_MODE_SIGNATURE", "lead mode record is not signed by an owner key this host trusts");
  node.store.tx(() => {
    const gen = modeGeneration(node.store, r.scope);
    if (r.gen !== gen + 1) fail("LEAD_MODE_STALE", `the ${r.scope === GLOBAL_SCOPE ? "global" : "project"} lead mode is at generation ${gen}; this record was signed for generation ${r.gen} (replayed or lost a concurrent change)`);
    node.store.db.prepare("INSERT INTO lead_modes (scope,gen,id,record,sig,received_at) VALUES (?,?,?,?,?,?)").run(r.scope, r.gen, r.id, JSON.stringify(r), sig, new Date().toISOString());
    node.store.audit("lead.mode_set", { id: r.id, scope: r.scope, gen: r.gen, mode: r.mode });
  });
  return r;
}

/** Verify one stored mode row now. Null when it is malformed or not signed by a trusted owner. */
function verifiedModeRow(node: MbxNode, row: { id: string; record: string; sig: string; scope: string; gen: number } | undefined): LeadModeRecord | null {
  if (!row) return null;
  try {
    const p = LeadModeRecordSchema.safeParse(JSON.parse(row.record));
    if (!p.success || p.data.id !== row.id || p.data.scope !== row.scope || p.data.gen !== row.gen) return null;
    return signedBy(node, p.data, row.sig, p.data.owner_fp) ? p.data : null;
  } catch { return null; }
}
const modeRow = (store: Store, sql: string, arg: string | number, arg2?: string | number) =>
  store.db.prepare(`SELECT id,record,sig,scope,gen FROM lead_modes WHERE ${sql}`).get(...(arg2 === undefined ? [arg] : [arg, arg2])) as { id: string; record: string; sig: string; scope: string; gen: number } | undefined;

export interface EffectiveMode {
  mode: LeadMode;
  /** project: a signed override; global: the inherited owner setting; default: nothing signed (balanced, but no authority). */
  source: "project" | "global" | "default";
  /** True only when a currently verified owner-signed record set this mode. Without it nothing is automatic. */
  authorized: boolean;
  id: string | null;
  gen: number;
  scope: string;
  fault: string | null;
  /** T594: the signed ranking order of the record that set this mode (empty: no preference). */
  order: string[];
}

/** The mode a project runs under now: its newest override, else the newest global record, else unsigned balanced.
 *  Only the newest generation of a scope counts: an invalid newest record is a fault, never a fallback to an older one. */
export function effectiveMode(node: MbxNode, key: string): EffectiveMode {
  for (const scope of [key, GLOBAL_SCOPE]) {
    const gen = modeGeneration(node.store, scope);
    if (!gen) continue;
    const r = verifiedModeRow(node, modeRow(node.store, "scope=? AND gen=?", scope, gen));
    const source = scope === GLOBAL_SCOPE ? "global" : "project";
    if (!r) return { mode: "balanced", source, authorized: false, id: null, gen, scope, order: [], fault: `the newest ${source} lead mode record (generation ${gen}) failed verification; the owner must sign a new one` };
    if (r.mode === "inherit") continue;
    return { mode: r.mode, source, authorized: true, id: r.id, gen, scope, order: r.order ?? [], fault: null };
  }
  return { mode: "balanced", source: "default", authorized: false, id: null, gen: 0, scope: GLOBAL_SCOPE, order: [], fault: "no owner-signed lead mode; balanced is the default, but nothing is automatic until the owner signs it (agentmbx lead mode set balanced)" };
}

/**
 * The escalation list `key` runs under: the newest verified record of the project scope that carries one, else of the global
 * scope, else the defaults. Inherited exactly like the mode (same owner signature, same generations); an unverifiable newest
 * record contributes nothing (never a fallback to an older generation).
 */
export function escalationLadder(node: MbxNode, key: string): EscalationLadder & { source: "project" | "global" | "default" } {
  for (const scope of key === GLOBAL_SCOPE ? [GLOBAL_SCOPE] : [key, GLOBAL_SCOPE]) {
    const gen = modeGeneration(node.store, scope);
    const r = gen ? verifiedModeRow(node, modeRow(node.store, "scope=? AND gen=?", scope, gen)) : null;
    if (r?.ladder) return { ...r.ladder, source: scope === GLOBAL_SCOPE ? "global" : "project" };
  }
  return { ...LEAD_ESCALATION_DEFAULT, source: "default" };
}

// ---- the fixed control catalog -------------------------------------------------------------------------------------
/** D040: ONE project-local catalog for every mode. Modes change approval and notification, never this list. */
export const LEAD_CONTROL_CATALOG = [
  "lead.fill-vacancy", "lead.replace-stale", "inbox.acceptance", "inbox.response-availability", "inbox.auto-response",
  "inbox.forward-target", "inbox.pileup-alerts", "inbox.disposition", "project.membership", "project.routing",
] as const;
export type LeadControl = (typeof LEAD_CONTROL_CATALOG)[number];
/** Outside the catalog in EVERY mode: these stay behind their own owner signature. */
export const LEAD_PROTECTED = ["owner-keys", "credentials", "policy-grants", "other-projects", "deletion"] as const;

export interface ModeDecision {
  /** owner: needs an owner-signed approval for this exact action; mode: the signed mode authorizes it. */
  approval: "owner" | "mode";
  /** owner-request: ask the owner first; digest: tell the owner in a digest; audit: audit log only. */
  notify: "owner-request" | "digest" | "audit";
  reason: string;
}
const HANDLING: Record<LeadMode, Omit<ModeDecision, "reason">> = {
  strict: { approval: "owner", notify: "owner-request" },
  balanced: { approval: "mode", notify: "digest" },
  yolo: { approval: "mode", notify: "audit" },
};

/** Who approves `control` under `mode`. Protected or unknown controls, and any unsigned or invalid mode, always need the owner. */
export function modeDecision(mode: EffectiveMode, control: string): ModeDecision {
  if ((LEAD_PROTECTED as readonly string[]).includes(control)) return { approval: "owner", notify: "owner-request", reason: `${control} is protected in every mode` };
  if (!(LEAD_CONTROL_CATALOG as readonly string[]).includes(control)) return { approval: "owner", notify: "owner-request", reason: `${control} is not a lead lifecycle control` };
  if (!mode.authorized) return { approval: "owner", notify: "owner-request", reason: mode.fault ?? "no signed mode" };
  return { ...HANDLING[mode.mode], reason: `${mode.mode} (${mode.source} mode ${mode.id}, generation ${mode.gen})` };
}

// ---- the seat ------------------------------------------------------------------------------------------------------
export type SeatKind = "owner" | "appointment" | "revoke";
/** One head event. owner: ref is a v1 owner-signed project_leads record. appointment: record is a host-attested v2 appointment.
 *  revoke: record is an owner-signed revocation of the previous epoch's head. */
export interface SeatEntry { key: string; epoch: number; kind: SeatKind; ref: string; record: string | null; sig: string | null; at: string }
export interface SeatWrite { kind: SeatKind; ref: string; record?: string; sig?: string }

/** The project-lead seat. Local today; a Nexus lease (T14935) implements the same three calls for linked projects. */
export interface LeadSeat {
  /** The current head event of `projectKey`, or null when the seat was never written (epoch 0). */
  read(projectKey: string): SeatEntry | null;
  /** The head event at one epoch. */
  at(projectKey: string, epoch: number): SeatEntry | null;
  /** Append `next` at expectedEpoch+1 if the seat is still at expectedEpoch; otherwise throw LEAD_EPOCH_STALE and change nothing. */
  compareAndSwap(projectKey: string, expectedEpoch: number, next: SeatWrite, now?: Date): SeatEntry;
}

const SEAT_COLUMNS = "key,epoch,kind,ref,record,sig,at";
export function localLeadSeat(store: Store): LeadSeat {
  const read = (key: string) => (store.db.prepare(`SELECT ${SEAT_COLUMNS} FROM lead_seats WHERE key=? ORDER BY epoch DESC LIMIT 1`).get(key) as SeatEntry | undefined) ?? null;
  return {
    read,
    at: (key, epoch) => (store.db.prepare(`SELECT ${SEAT_COLUMNS} FROM lead_seats WHERE key=? AND epoch=?`).get(key, epoch) as SeatEntry | undefined) ?? null,
    compareAndSwap: (key, expected, next, now = new Date()) => store.tx(() => {
      const epoch = read(key)?.epoch ?? 0;
      if (epoch !== expected) fail("LEAD_EPOCH_STALE", `the lead seat of ${key} is at epoch ${epoch}, not ${expected}; re-read it (a writer holding an older epoch is refused)`);
      const row: SeatEntry = { key, epoch: expected + 1, kind: next.kind, ref: next.ref, record: next.record ?? null, sig: next.sig ?? null, at: now.toISOString() };
      store.db.prepare(`INSERT INTO lead_seats (${SEAT_COLUMNS}) VALUES (?,?,?,?,?,?,?)`).run(row.key, row.epoch, row.kind, row.ref, row.record, row.sig, row.at);
      store.audit("lead.seat", { key, epoch: row.epoch, kind: row.kind, ref: row.ref });
      return row;
    }),
  };
}

/** The seat of `project`: by its key, else (a folder that gained a CLEO id since) by the folder it was written under. */
export function seatOf(store: Store, project: string, key: string): { seat: LeadSeat; key: string; head: SeatEntry | null } {
  const seat = localLeadSeat(store);
  const head = seat.read(key);
  if (head || project === key) return { seat, key, head };
  const old = seat.read(project);
  return old ? { seat, key: project, head: old } : { seat, key, head: null };
}

// ---- automatic appointments ----------------------------------------------------------------------------------------
/** v2: a lead appointed automatically under a signed mode, attested by the home host's key (never an owner signature). */
export type LeadAppointment = { v: 2; type: "lead-appointment"; id: string; project: string; key: string; agent: string; host: string; epoch: number; prev: number;
  mode: { id: string; gen: number; mode: "balanced" | "yolo"; scope: string }; control: "lead.fill-vacancy" | "lead.replace-stale";
  iat: string; exp: string; attester_fp: string };
const LeadAppointmentSchema: z.ZodType<LeadAppointment> = z.object({
  v: z.literal(2), type: z.literal("lead-appointment"), id: ULID, project: z.string().min(1).max(1024), key: z.string().min(1).max(1024),
  agent: AGENT, host: z.string().min(1).max(40), epoch: z.number().int().min(1), prev: z.number().int().min(0),
  mode: z.object({ id: ULID, gen: z.number().int().min(1), mode: z.enum(["balanced", "yolo"]), scope: z.string().min(1).max(1024) }).strict(),
  control: z.enum(["lead.fill-vacancy", "lead.replace-stale"]),
  iat: z.string().datetime(), exp: z.string().datetime(), attester_fp: z.string().min(4).max(64),
}).strict();

/** Verify an appointment head: shape, the home host's attestation, its seat position, and the owner-signed mode that allowed it. */
function verifiedAppointment(node: MbxNode, e: SeatEntry): LeadAppointment | null {
  if (!e.record || !e.sig) return null;
  try {
    const p = LeadAppointmentSchema.safeParse(JSON.parse(e.record));
    if (!p.success) return null;
    const a = p.data;
    if (a.id !== e.ref || a.key !== e.key || a.epoch !== e.epoch || a.prev !== e.epoch - 1) return null;
    const pub = node.hostKeys(a.host).find((k) => fingerprint(k) === a.attester_fp);
    if (!pub || !verifyData(pub, canonical(a), e.sig)) return null;
    const m = verifiedModeRow(node, modeRow(node.store, "id=?", a.mode.id));
    if (!m || m.mode !== a.mode.mode || m.gen !== a.mode.gen || m.scope !== a.mode.scope || (m.scope !== GLOBAL_SCOPE && m.scope !== a.key)) return null;
    return a;
  } catch { return null; }
}

function verifiedSeatRevocation(node: MbxNode, e: SeatEntry, target: string): LeadRevocation | null {
  if (!e.record || !e.sig) return null;
  try {
    const p = LeadRevocationSchema.safeParse(JSON.parse(e.record));
    return p.success && p.data.id === e.ref && p.data.target === target && signedBy(node, p.data, e.sig, p.data.owner_fp) ? p.data : null;
  } catch { return null; }
}

export type HeadValidity = "active" | "expired" | "revoked";
export interface SeatHead { record: LeadRecord | LeadAppointment | null; validity: HeadValidity | "unverified"; epoch: number; kind: SeatKind | "legacy" }

/** The head of a written seat, verified now. Never looks past the current head event: an unverifiable head is unverified, not vacant. */
export function seatHead(node: MbxNode, project: string, e: SeatEntry, now: Date): SeatHead {
  const seat = localLeadSeat(node.store);
  let head = e, revoked = false;
  if (e.kind === "revoke") {
    const prev = e.epoch > 1 ? seat.at(e.key, e.epoch - 1) : null;
    if (!prev) return { record: null, validity: "unverified", epoch: e.epoch, kind: e.kind };
    head = prev; revoked = !!verifiedSeatRevocation(node, e, prev.ref); // a forged revocation takes nothing away
  }
  if (head.kind === "appointment") {
    const a = verifiedAppointment(node, head);
    if (!a) return { record: null, validity: "unverified", epoch: e.epoch, kind: head.kind };
    return { record: a, validity: revoked ? "revoked" : Date.parse(a.exp) <= now.getTime() ? "expired" : "active", epoch: e.epoch, kind: head.kind };
  }
  if (head.kind === "owner") {
    const l = legacyHead(node, project, e.key, now, head.ref);
    if (!l) return { record: null, validity: "unverified", epoch: e.epoch, kind: head.kind };
    return { record: l.record, validity: revoked ? "revoked" : l.validity, epoch: e.epoch, kind: head.kind };
  }
  return { record: null, validity: "unverified", epoch: e.epoch, kind: head.kind };
}

/** The current head of `project` from its seat, or the legacy v1 head (epoch 0) when the seat was never written. */
export function currentHead(node: MbxNode, project: string, key: string, now: Date): SeatHead | null {
  const { head } = seatOf(node.store, project, key);
  if (head) return seatHead(node, project, head, now);
  const l = legacyHead(node, project, key, now);
  return l ? { record: l.record, validity: l.validity, epoch: 0, kind: "legacy" } : null;
}

/** Live = an unreleased identity lease whose heartbeat is inside its idle TTL (database evidence only). Lead grants use it;
 *  the lead seat itself uses leadLiveness, which adds the T583 native-session proof (T593). */
export function leaseLive(store: Store, agent: string, now = Date.now()): boolean {
  const lease = store.db.prepare("SELECT heartbeat_at, idle_ttl, released_at FROM identity_leases WHERE name=?").get(agent) as
    { heartbeat_at: number; idle_ttl: number; released_at: number | null } | undefined;
  return !!lease && lease.released_at === null && now - lease.heartbeat_at < lease.idle_ttl;
}

// ---- T593 (T588 S3): lead liveness from the shared native heartbeat -------------------------------------------------
/** The renewal cadence: the shared MCP lease heartbeat (no lead-specific timer exists). */
export const LEAD_HEARTBEAT_MS = MCP_HEARTBEAT_MS;
/** D039: a lead whose heartbeat is this old (600 s, ten missed beats) is stale. The same threshold as T583's idle conversation. */
export const LEAD_STALE_MS = SHARED_IDLE_MS;

/** active/idle: a verified holder with a fresh heartbeat (idle = alive, no mbx activity for 600 s). stale: heartbeat at or past
 *  600 s. released: no current lease. dead/pid-reused: the holder process is gone or its pid is another process. unknown: no
 *  usable evidence (a paired host, a harness without a native session id, unreadable process, a shared MCP renewing for a quiet
 *  conversation, a clock step). An assessment only: it grants no authority and never takes, renews or releases a lease. */
export type LeadLivenessState = "active" | "idle" | "stale" | "unknown" | "released" | "dead" | "pid-reused";
export interface LeadLiveness {
  state: LeadLivenessState;
  reason: string;
  /** native: this host's own lease, process and session evidence. peer: the head is on another host; nothing native crosses. */
  scope: "native" | "peer";
  /** The project's authoritative home (its mailbox home, else this host) and whether this host is it. */
  home: string; authoritative: boolean;
  /** The exact native session and holder generation the evidence is about (sha256 of the lease token; the token never leaves). */
  session: { cli: string; session_id: string } | null;
  generation: string | null;
  heartbeat_at: string | null;
  heartbeat_age_s: number | null;
  /** Released, dead and pid-reused: the same native session still runs (T699), so release or a gone MCP server alone is not
   *  proof the lead is gone. */
  session_running?: boolean;
  /** T976: a transient unknown verdict with a fresh heartbeat (under 600 s): unverified, not stale. reconnecting: a live or
   *  unreadable holder whose lease still carries the provisional mcp-<pid> session id within LEAD_RECONNECT_MS of its claim (an
   *  MCP (re)connect before its harness session binds), or a fresh native binding retained on disconnect. process-unverified: the holder process could not be read right now.
   *  last_confirmed is that fresh heartbeat. A quiet shared conversation (connector health only) is never labeled: it stays stale. */
  unverified?: { reason: "reconnecting" | "process-unverified"; last_confirmed: string };
  cadence_s: number; stale_after_s: number;
}
/** T976: how long after its claim a provisional mcp-<pid> lease counts as reconnecting (one heartbeat); after it, no native id. */
export const LEAD_RECONNECT_MS = LEAD_HEARTBEAT_MS;
export interface LivenessProbe { inspect?: (pid: number) => ProcessEvidence }

/** One holder's liveness, read from the T583 source: the identity lease the shared MCP heartbeat renews, the holder process, and
 *  the T583/T699 availability rule. Read-only. */
export function leadLiveness(node: MbxNode, o: { agent: string; host: string; key: string; now: number } & LivenessProbe): LeadLiveness {
  const home = projectMailboxByKey(node.store, o.key)?.home_host ?? node.host;
  const base = { home, authoritative: home === node.host, cadence_s: LEAD_HEARTBEAT_MS / 1000, stale_after_s: LEAD_STALE_MS / 1000 };
  const none = { session: null, generation: null, heartbeat_at: null, heartbeat_age_s: null };
  if (o.host !== node.host) return { ...base, ...none, scope: "peer", state: "unknown",
    reason: `${o.agent} is on ${o.host}; its native session and heartbeat are not visible from ${node.host}, so its availability is unknown here (never stale)` };
  const row = node.store.db.prepare("SELECT * FROM identity_leases WHERE name=?").get(o.agent) as unknown as IdentityLease | undefined;
  if (!row) return { ...base, ...none, scope: "native", state: "released", session_running: false, reason: `no session has held ${o.agent} under a lease on ${node.host}` };
  const age = o.now - row.heartbeat_at;
  const ev = { scope: "native" as const, session: { cli: row.cli, session_id: row.session_id }, generation: identityGeneration(row.token),
    heartbeat_at: new Date(row.heartbeat_at).toISOString(), heartbeat_age_s: Math.floor(age / 1000) };
  const at = (state: LeadLivenessState, reason: string, extra: Partial<LeadLiveness> = {}): LeadLiveness => ({ ...base, ...ev, state, reason, ...extra });
  const unverified = (why: NonNullable<LeadLiveness["unverified"]>["reason"], reason: string) =>
    at("unknown", reason, age >= 0 && age < LEAD_STALE_MS ? { unverified: { reason: why, last_confirmed: ev.heartbeat_at } } : {});
  const holder = `${row.cli} session ${row.session_id}`;
  // T699: whether the holder's exact harness session still runs (its MCP server may be gone while the conversation is not).
  // T1101: anyId counts every session row of this agent and harness: a hook records the native id (first bind, /clear) before the
  // MCP server's next call moves the lease to it, and a server that dies in between leaves the old id on the lease.
  // undefined: a recorded session's process could not be read now, so its end is not proven.
  const sessionRunning = (anyId = row.session_id.startsWith("mcp-")): boolean | undefined => {
    const rows = node.store.db.prepare("SELECT pid,pid_start,updated_at FROM sessions WHERE agent=? AND cli=? AND (? OR session_id=?)").all(o.agent, row.cli, anyId ? 1 : 0, row.session_id) as
      { pid: number | null; pid_start: string | null; updated_at: string }[];
    let unread = false;
    for (const r of rows) {
      const age = o.now - Date.parse(r.updated_at);
      if (!r.pid || !Number.isSafeInteger(r.pid) || r.pid <= 0 || age > LIVE_AGENT_MS) continue;
      // T1104: one read decides each row, as sessionRowLive would. A row with no recorded birth proves a live session only while fresh.
      const same = r.pid_start ? sameProcessState(r.pid, r.pid_start) : alive(r.pid) ? (age < SESSION_FRESH_MS || null) : false;
      if (same) return true;
      unread ||= same === null;
    }
    return unread ? undefined : false;
  };
  // T1031: a lease that expired for want of a heartbeat says nothing about its holder, so that process is still read below.
  const idled = row.released_at !== null && row.release_reason === "idle";
  if (row.released_at !== null && !idled) {
    const why = row.release_reason ?? "released";
    if (why === "dead") return at("dead", `the process of ${holder} exited (lease expired ${new Date(row.released_at).toISOString()})`, { session_running: sessionRunning(true) });
    if (why === "pid-reused") return at("pid-reused", `the pid of ${holder} now belongs to another process (lease expired ${new Date(row.released_at).toISOString()})`, { session_running: sessionRunning(true) });
    // Transport shutdown retains the native binding. Explicit release and takeover remove it.
    if (row.release_reason === "released" && age >= 0 && age < LEAD_STALE_MS && row.released_at <= o.now
      && !row.session_id.startsWith("mcp-") && node.store.get(`name:${row.cli}:${row.session_id}`) === o.agent
      && node.store.get(`identity-conflict:${o.agent}`) === undefined)
      return unverified("reconnecting", `${holder} retained its mailbox binding after disconnect. Await a fresh heartbeat before assuming it is available.`);
    // T699: a released lease whose exact session still runs is idle, not gone (an evicted MCP); the lead is not proven absent.
    const running = sessionRunning();
    return at("released", running ? `${holder} released its lease but is still running; it is seen again on its next turn` : running === undefined ? `${holder} released its lease; whether it still runs could not be read` : `${holder} released its lease and is no longer running`, { session_running: running });
  }
  let p: ProcessEvidence;
  try { p = o.inspect ? o.inspect(row.holder_pid) : inspectLeaseProcesses([row.holder_pid]).get(row.holder_pid) ?? UNKNOWN_PROCESS; } catch { p = UNKNOWN_PROCESS; }
  if (p.alive === false) return at("dead", `the holder process of ${holder} (pid ${row.holder_pid}) has exited`, { session_running: sessionRunning(true) });
  if (p.alive === true && p.start && p.start !== row.holder_start) return at("pid-reused", `pid ${row.holder_pid} of ${holder} is now another process`, { session_running: sessionRunning(true) });
  if (idled) return at("stale", `${holder} stopped heartbeating; its lease expired ${new Date(row.released_at!).toISOString()}`);
  if (row.session_id.startsWith("mcp-")) {
    const since = o.now - row.claimed_at;
    return since >= 0 && since < LEAD_RECONNECT_MS
      ? unverified("reconnecting", `${o.agent} is held under a provisional session id ${Math.floor(since / 1000)} s after its claim; its MCP is reconnecting and its harness session is not bound yet`)
      : at("unknown", `${o.agent} is held by an MCP server whose harness gave no native session id; its conversation cannot be verified`);
  }
  if (age >= LEAD_STALE_MS) return at("stale", `${holder} has not heartbeated for ${Math.floor(age / 1000)} s (stale at ${LEAD_STALE_MS / 1000} s)`);
  if (age < 0) return at("unknown", `the heartbeat of ${holder} is ahead of this clock (the clock moved back); freshness cannot be measured`);
  if (p.alive !== true) return unverified("process-unverified", `the holder process of ${holder} could not be verified right now`);
  // The T583/T699 rule: a shared provider whose conversation was quiet for 600 s is renewed by its MCP alone (connector health).
  const activity = parseActivity(node.store.get(activityKey(o.agent)));
  const l = livenessOf({ lease: row, evidence: p, activity, now: o.now, homes: { codexStore: node.store }, conflict: node.store.get(`identity-conflict:${o.agent}`) !== undefined });
  if (l.state === "unknown") return unverified("process-unverified", l.reason);
  if (l.state !== "live") return at("unknown", l.state === "idle"
    ? `only the shared MCP heartbeat renews ${holder}; that is connector health, not proof its conversation is open (${l.reason})` : l.reason);
  const quiet = activity ? o.now - activity.at : null;
  return quiet !== null && quiet >= 0 && quiet < LEAD_STALE_MS
    ? at("active", `${holder} heartbeated ${Math.floor(age / 1000)} s ago; last mbx activity ${Math.floor(quiet / 1000)} s ago`)
    : at("idle", `${holder} heartbeated ${Math.floor(age / 1000)} s ago and is idle (no mbx activity for ${LEAD_STALE_MS / 1000} s or more)`);
}

/** Positive evidence the lead is gone: its process exited or it released, and no session of it still runs. A stale heartbeat alone
 *  is not (T1031): the holder may be alive and serving calls. Everything else that is not active/idle stays unknown (T593 AC2/AC3). */
export const livenessEvidence = (l: LeadLiveness): StaleEvidence | null =>
  l.state === "active" || l.state === "idle" ? null
    : l.session_running === false && (l.state === "released" || l.state === "dead" || l.state === "pid-reused") ? "lease-lost" : "unknown";

/** T1024/T1031: the holder is proven gone, as a successor claim, succession and the reassign rung all require: its MCP process is gone (dead or reused pid) with a heartbeat
 *  LEAD_STALE_MS old or more, or it released; and in every case no live session row of its harness remains (T699). */
export const provenDead = (l: LeadLiveness | null): boolean => !!l && l.session_running === false
  && (l.state === "released" || ((l.state === "dead" || l.state === "pid-reused") && l.heartbeat_age_s !== null && l.heartbeat_age_s * 1000 >= LEAD_STALE_MS));

/** ADR-100 2.5 lease states. */
export type LeadSeatState = "live" | "stale" | "expired" | "revoked" | "none";
/** What a stale verdict rests on. lease-lost: positive evidence the lead is gone (released, dead process or reused pid, with its
 *  session ended); replaceable under the mode. unknown: no proof either way (a heartbeat 600 s old whose holder is not proven gone, a
 *  paired host, an unverifiable process or harness, a quiet shared conversation). unverified: the head failed verification. Only lease-lost permits
 *  automatic replacement; the other two stay with the owner. */
export type StaleEvidence = "lease-lost" | "unknown" | "unverified";
export interface LeadState {
  project: string; key: string; epoch: number; state: LeadSeatState; reason: string | null;
  /** Set only when state is stale. */
  evidence: StaleEvidence | null;
  head: { kind: SeatKind | "legacy"; id: string; agent: string; host: string; exp: string; authority: "owner" | "mode" } | null;
  /** T593: the head holder's liveness behind live/stale (null when there is no valid head to observe). */
  liveness: LeadLiveness | null;
  mode: EffectiveMode;
}

/** T1101: the same lead skips the stale interval after a local crash. Its own seat only, on the seat's own host, with the
 *  holder process proven gone against its recorded birth and no harness session left; read under the appointment's lock. */
function canReclaim(store: Store, state: LeadState, agent: string, probe: LivenessProbe): boolean {
  const l = state.liveness;
  if (state.head?.agent !== agent || l?.scope !== "native" || !l.authoritative || l.session_running !== false
    || (l.state !== "dead" && l.state !== "pid-reused")) return false;
  const row = store.db.prepare("SELECT holder_pid, holder_start FROM identity_leases WHERE name=?").get(agent);
  if (!row || typeof row.holder_pid !== "number" || typeof row.holder_start !== "string" || !Number.isFinite(recordedStartEpochMs(row.holder_start))) return false;
  // A reused pid: compare parsed starts, since two spellings can name one birth.
  return l.state === "dead" || processGone(row.holder_start, probe.inspect?.(row.holder_pid) ?? UNKNOWN_PROCESS);
}

/** The queryable lead state of one project. Metadata only: no keys, lease tokens, signatures or mail. */
export function leadState(node: MbxNode, project: string, now = new Date(), probe: LivenessProbe = {}): LeadState {
  const key = resolveProject(project).key;
  const h = currentHead(node, project, key, now), mode = effectiveMode(node, key);
  const base = { project, key, epoch: h?.epoch ?? 0, mode, liveness: null };
  if (!h) return { ...base, state: "none", reason: "no lead was ever designated", evidence: null, head: null };
  const unverified = { ...base, state: "stale" as const, reason: `the head at epoch ${h.epoch} failed verification; it still holds the seat until the owner replaces it`, evidence: "unverified" as const };
  if (!h.record) return { ...unverified, head: null };
  const r = h.record;
  const head = { kind: h.kind, id: r.id, agent: r.agent, host: r.host, exp: r.exp, authority: r.v === 2 ? "mode" as const : "owner" as const };
  if (h.validity === "unverified") return { ...unverified, head };
  if (h.validity !== "active") return { ...base, state: h.validity, reason: h.validity === "expired" ? `expired ${r.exp}` : "revoked by the owner", evidence: null, head };
  const liveness = leadLiveness(node, { agent: r.agent, host: r.host, key, now: now.getTime(), ...probe });
  const evidence = livenessEvidence(liveness);
  return evidence ? { ...base, state: "stale", reason: liveness.reason, evidence, head, liveness } : { ...base, state: "live", reason: null, evidence: null, head, liveness };
}

/** T596 AC1: every queued-notice ends with this. Queued mail is stored, not read; the notice is not a reply or a completion. */
export const QUEUED_NOT_READ = "queued is not read: nobody has opened it yet, and this notice is not a reply or a completion";

/** T596 AC1: what a sender is told about a project office (or `lead`) whose lead is not live, with the time it went away.
 *  Null when the lead is live. Metadata only. */
export function leadAvailabilityNote(node: MbxNode, project: string, now = new Date(), probe: LivenessProbe = {}): string | null {
  const s = leadState(node, project, now, probe);
  if (s.state === "live") return null;
  const who = s.head ? `${s.head.agent}@${s.head.host}` : "";
  const beat = s.liveness?.heartbeat_at ?? null;
  return s.state === "none" ? "the project has no lead"
    : s.state === "expired" ? `the lead claim of ${who} expired ${s.head!.exp}`
      : s.state === "revoked" ? `the lead claim of ${who} was revoked by the owner`
        : s.evidence === "lease-lost" ? `the lead ${who} is offline since ${beat ?? "an unknown time"}`
          : s.evidence === "unverified" ? "the lead record failed verification"
            : `the availability of the lead ${who} is unknown${beat ? ` (last heartbeat ${beat})` : ""}`;
}

/** T976: the label every surface shows. A stale verdict on unknown evidence with a fresh heartbeat is "unverified", never stale;
 *  the seat state itself is unchanged (succession still refuses unknown evidence). */
export const leadSeatLabel = (s: LeadState): LeadSeatState | "unverified" => s.state === "stale" && s.liveness?.unverified ? "unverified" : s.state;

/** T976: the lead holder's process evidence, read now, for a leadState that runs later under a store write (mbx_whoami runs
 *  inside the caller's lease write, where T968 answers an unread pid unknown). Call it outside any transaction. */
export function leadProbe(node: MbxNode, project: string | undefined, now = new Date()): LivenessProbe {
  if (!project) return {};
  const r = currentHead(node, project, resolveProject(project).key, now)?.record;
  const row = r && r.host === node.host ? node.store.db.prepare("SELECT holder_pid FROM identity_leases WHERE name=? AND released_at IS NULL").get(r.agent) as { holder_pid: number } | undefined : undefined;
  if (!row) return {};
  const table = inspectLeaseProcesses([row.holder_pid]);
  return { inspect: (pid) => table.get(pid) ?? inspectLeaseProcesses([pid]).get(pid) ?? UNKNOWN_PROCESS };
}

/** The short form mbx_whoami shows: state, epoch and the effective mode, no records. */
export function leadStateBrief(node: MbxNode, project: string | undefined, probe: LivenessProbe = {}): { state: LeadSeatState | "unverified"; evidence: StaleEvidence | null; liveness: LeadLivenessState | null; heartbeat_age_s: number | null; epoch: number; mode: LeadMode; mode_source: EffectiveMode["source"]; mode_signed: boolean; unverified?: LeadLiveness["unverified"] } | null {
  if (!project) return null;
  const s = leadState(node, project, new Date(), probe), u = leadSeatLabel(s) === "unverified" ? s.liveness!.unverified : undefined;
  return { state: leadSeatLabel(s), evidence: s.evidence, liveness: s.liveness?.state ?? null, heartbeat_age_s: s.liveness?.heartbeat_age_s ?? null, epoch: s.epoch, mode: s.mode.mode, mode_source: s.mode.source, mode_signed: s.mode.authorized, ...(u ? { unverified: u } : {}) };
}

/**
 * Appoint `agent` as lead of `project` automatically, under the owner-signed mode: the primitive S4 succession calls.
 * One home transaction: the project's home must be this host, the candidate must have verified live native liveness here (T593),
 * the seat must be at `expectedEpoch` and vacant (none/expired/revoked: lead.fill-vacancy) or stale on lease-lost evidence
 * (lead.replace-stale; a head whose liveness is unknown or that failed verification is refused and left to the owner), and the effective mode must
 * authorize that control (balanced or yolo, verified now). The appointment is attested with this host's key and names the mode
 * record that allowed it; it never carries or imitates an owner signature. Strict, unsigned or invalid modes refuse.
 * claiming (T1024, mbx_identity claim with expected_epoch): the caller binds `agent`'s lease in its own enclosing transaction, so
 * that bind is the candidate check (a failed bind rolls this appointment back, and a new name is registered there).
 * Every caller replaces a stale holder only when provenDead (T1031); a claiming lead also reclaims its own seat at once after a proven crash (T1101).
 */
export function appointLead(node: MbxNode, o: { project: string; agent: string; expectedEpoch: number; ttlMs?: number; now?: Date; claiming?: boolean;
  /** T1190: the lead before this one is back (lead-succession.ts). Only an appointment made under the mode gives way, and only while this still holds under the write lock. */
  returning?: () => boolean } & LivenessProbe): { appointment: LeadAppointment; entry: SeatEntry; decision: ModeDecision } {
  const now = o.now ?? new Date(), ttl = o.ttlMs ?? LEAD_DEFAULT_TTL_MS;
  if (!(ttl > 0) || ttl > LEAD_MAX_TTL_MS) fail("LEAD_TTL", "lead TTL must be between 1 s and 180 days");
  if (!AGENT.safeParse(o.agent).success || (!o.claiming && !node.knownLocalName(o.agent))) fail("LEAD_CANDIDATE", `"${o.agent}" is not an agent on ${node.host}`);
  const key = resolveProject(o.project).key;
  // T593: read process evidence once, before the write lock; a holder that changes meanwhile is unknown (fails closed).
  const pids = (node.store.db.prepare("SELECT holder_pid FROM identity_leases WHERE released_at IS NULL").all() as { holder_pid: number }[]).map((r) => r.holder_pid);
  const table = o.inspect ? null : inspectLeaseProcesses(pids);
  const probe: LivenessProbe = { inspect: o.inspect ?? ((pid) => table!.get(pid) ?? UNKNOWN_PROCESS) };
  return node.store.tx(() => {
    const home = projectMailboxByKey(node.store, key)?.home_host;
    if (home && home !== node.host) fail("LEAD_NOT_HOME", `project ${o.project} is homed on ${home}; only its home appoints its lead`);
    // A candidate needs verified fresh native liveness here (active or idle), not just an unexpired lease row.
    const cand = o.claiming ? null : leadLiveness(node, { agent: o.agent, host: node.host, key, now: now.getTime(), ...probe });
    if (cand && cand.state !== "active" && cand.state !== "idle") fail("LEAD_CANDIDATE", `${o.agent} has no verified live session on ${node.host}: ${cand.reason}`);
    const state = leadState(node, o.project, now, probe);
    if (state.epoch !== o.expectedEpoch) fail("LEAD_EPOCH_STALE", `the lead seat of ${key} is at epoch ${state.epoch}, not ${o.expectedEpoch}`);
    const gives = o.returning && state.state === "live" && state.head?.authority === "mode" && state.head.agent !== o.agent && o.returning();
    if (state.state === "live" && !gives) fail("LEAD_SEAT_HELD", `${state.head!.agent}@${state.head!.host} holds the lead seat live at epoch ${state.epoch}`);
    // D049/D050: succession replaces a stale lead, never one that is merely unseen from here or a verification fault.
    if (state.state === "stale" && state.liveness && ["stale", "dead", "pid-reused"].includes(state.liveness.state) && !provenDead(state.liveness)
      && !(o.claiming && canReclaim(node.store, state, o.agent, probe)))
      fail("LEAD_HOLDER_NOT_DEAD", `succession replaces only a holder proven gone (MCP process gone and its harness session ended): ${state.liveness?.reason ?? state.reason}`);
    if (state.evidence === "unknown") fail("LEAD_SEAT_UNKNOWN", `the lead's liveness is unknown here (${state.reason}); only the owner (lead set) can replace it`);
    if (state.evidence === "unverified") fail("LEAD_SEAT_FAULT", `${state.reason}; only the owner (lead set) can replace it`);
    const control = state.state === "stale" || gives ? "lead.replace-stale" : "lead.fill-vacancy";
    const decision = modeDecision(state.mode, control);
    if (decision.approval !== "mode") fail("LEAD_MODE_DENIED", `${control} needs the owner's approval: ${decision.reason}`);
    const m = state.mode as EffectiveMode & { mode: "balanced" | "yolo"; id: string };
    const a = LeadAppointmentSchema.parse({ v: 2, type: "lead-appointment", id: ulid(now.getTime()), project: o.project, key, agent: o.agent, host: node.host,
      epoch: o.expectedEpoch + 1, prev: o.expectedEpoch, mode: { id: m.id, gen: m.gen, mode: m.mode, scope: m.scope }, control,
      iat: now.toISOString(), exp: new Date(now.getTime() + ttl).toISOString(), attester_fp: fingerprint(node.key.publicKey) });
    const { seat, key: seatKey } = seatOf(node.store, o.project, key);
    if (seatKey !== key) fail("LEAD_SEAT_MOVED", `the lead seat of ${o.project} is still keyed by its folder; the owner must set a lead for its CLEO project first`);
    const entry = seat.compareAndSwap(key, o.expectedEpoch, { kind: "appointment", ref: a.id, record: JSON.stringify(a), sig: signData(node.key.privateKey, canonical(a)) }, now);
    if (!home) allocateProjectMailbox(node, o.project, now);
    node.store.audit("lead.appointed", { id: a.id, project: o.project, key, agent: `${a.agent}@${a.host}`, epoch: a.epoch, control, mode: a.mode, notify: decision.notify, exp: a.exp });
    return { appointment: a, entry, decision };
  });
}
