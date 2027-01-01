// Local CLI-to-MCP coordination, not isolation against another process with access to this user's DB.
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { canonical, fingerprint, sha256 } from "./crypto.ts";
import { NAME_RE } from "./envelope.ts";
import { ROLE_RE } from "./registry.ts";
import { currentCaller, inspectLeaseProcess, inspectLeaseProcesses, retryUnknown, UNKNOWN_PROCESS, type ProcessEvidence } from "./identity-leases.ts";
import { opencodeServeRoot } from "./opencode-provider.ts";
import { cachedProcTable, currentProcView, procTable, recordedStartEpochMs, recordedStartMatches } from "./proc.ts";
import { fileId } from "./private-files.ts";
import type { Store } from "./store.ts";
import { identityTakeoverApprovalSchema, type IdentityTakeoverApproval } from "./identity-takeover.ts";
import { IDENTITY_CHANGING, SCHEMA_VERSION } from "./store.ts";

const pid = z.number().int().positive(), label = z.string().min(1).max(300);
// T813: plain TypeScript public types, so the published .d.ts never imports zod.
export type IdentityControlDescriptor = { v: 1; cli: string; session_id: string; lease_session_id: string; control_key: string;
  mcp_pid: number; mcp_start: string; parent_pid: number; parent_start: string; agent: string; generation: string | null };
export type IdentityControlRequest = { v: 1; id: string; action: "claim" | "release" | "takeover"; name?: string | undefined; role?: string | undefined; expected_epoch?: number | undefined; expected_generation?: string | undefined;
  approval?: IdentityTakeoverApproval | undefined; target: IdentityControlDescriptor; requester_pid: number; requester_start: string;
  created_at: number; expires_at: number; status: "pending" };
const descriptorSchema: z.ZodType<IdentityControlDescriptor> = z.object({ v: z.literal(1), cli: label, session_id: label, lease_session_id: label, control_key: label,
  // "" = an unbound session (T204): reachable for owner claim/takeover, never matched as a mailbox holder.
  mcp_pid: pid, mcp_start: label, parent_pid: pid, parent_start: label, agent: z.union([z.string().regex(NAME_RE), z.literal("")]),
  generation: z.string().regex(/^[a-f0-9]{64}$/).nullable() }).strict();
const requestSchema: z.ZodType<IdentityControlRequest> = z.object({ v: z.literal(1), id: z.string().uuid(), action: z.enum(["claim", "release", "takeover"]),
  name: z.string().regex(NAME_RE).optional(), role: z.string().regex(ROLE_RE).optional(), expected_epoch: z.number().int().min(0).optional(),
  expected_generation: z.string().regex(/^[a-f0-9]{64}$/).optional(), approval: identityTakeoverApprovalSchema.optional(), target: descriptorSchema, requester_pid: pid, requester_start: label,
  created_at: z.number().int().nonnegative(), expires_at: z.number().int().nonnegative(), status: z.literal("pending") }).strict().refine(r => r.action === "takeover" ? !!r.name && !!r.approval : !r.approval, "takeover requires a name and owner approval; other actions cannot carry approval")
  .refine(r => !r.role || (r.action === "claim" && !!r.name), "role is only valid with a named claim");
export type IdentityControlReceipt = Omit<IdentityControlRequest, "status"> & {
  status: "pending" | "completed" | "failed"; completed_at?: number; result?: unknown; error?: string;
};
const fail = (message: string) => Object.assign(new Error(message), { code: "IDENTITY_CONTROL_REFUSED" });
export const identityControlKey = (cli: string, sessionId: string) => `identity-control:${sha256(canonical([cli, sessionId]))}`;
export const identityRequestKey = (id: string) => `identity-request:${z.string().uuid().parse(id)}`;
export const identityGeneration = (token?: string) => token ? sha256(token) : null;

/** T1075: an automatic resume refused because another conversation's durable id is the one a mailbox's binding records. */
export const HELD_BY_RESUMED = "MAILBOX_HELD_BY_RESUMED_CONVERSATION";
export type RecordedConversation = { cli: string; session_id: string };

/**
 * T1075: the conversation a mailbox's lease records (live, crashed or retired), by its durable id, while that conversation
 * still remembers the mailbox (`name:<cli>:<sid>`; an explicit release or takeover deletes that binding). A lease taken
 * under a provisional `mcp-*` id names its conversation through the one real session row bound with the lease's key.
 * Null when there is no lease, the conversation forgot the mailbox, or a provisional lease names no single real id:
 * nothing then is recorded, and nothing is guessed.
 */
export function recordedConversation(store: Store, name: string, exempt?: { cli: string; sid: string }): RecordedConversation | null {
  const lease = store.db.prepare("SELECT cli,session_id,key_fp FROM identity_leases WHERE name=?").get(name) as { cli: string; session_id: string; key_fp: string } | undefined;
  if (!lease || (exempt && lease.cli === exempt.cli && lease.session_id === exempt.sid)) return null;
  let sid = lease.session_id;
  if (sid.startsWith("mcp-")) {
    const ids = new Set((store.db.prepare("SELECT session_id,session_key FROM sessions WHERE agent=? AND cli=? AND session_key IS NOT NULL AND session_id NOT GLOB 'mcp-*'")
      .all(name, lease.cli) as { session_id: string; session_key: string }[]).filter(r => fingerprint(r.session_key) === lease.key_fp).map(r => r.session_id));
    if (ids.size !== 1) return null;
    sid = [...ids][0]!;
  }
  return store.get(`name:${lease.cli}:${sid}`) === name ? { cli: lease.cli, session_id: sid } : null;
}

/** T1075: the other conversation an automatic resume of `name` by (cli, sid) must leave the mailbox to, or null when it may resume. */
export function heldByResumedConversation(store: Store, name: string, cli: string, sid: string, rootSid?: string): RecordedConversation | null {
  // The lease's own id (a provisional `mcp-*` one too, e.g. a server restarted with its carried key) is this conversation's.
  const rec = recordedConversation(store, name, { cli, sid });
  return rec && !(rec.cli === cli && (rec.session_id === sid || rec.session_id === rootSid)) ? rec : null;
}

export const heldByResumedMessage = (name: string, rec: RecordedConversation) =>
  `${HELD_BY_RESUMED}: ${name} follows its recorded conversation (${rec.cli} session ${rec.session_id}), not this one, so it is not resumed here`;

/** T1033. One local record per name, written only when a new lease is minted. */
export function rememberIdentityClaim(store: Store, name: string, token: string, cli: string, session: string, project: string, epoch: number): void {
  store.set(`identity-claim:${name}`, JSON.stringify({ name, cli, session, project, generation: identityGeneration(token), seat_epoch: epoch }));
}

/** Read the original issue, never today's seat. A missing or displaced binding has no release proof. The token names the lease.
 *  Its session may have moved since: a mailbox is often claimed before the harness has named its session (T1185). */
export function identityClaim(db: DatabaseSync, name: string, token: string, cli: string, project: string): { generation: string; seat_epoch: number } | null {
  const raw = db.prepare("SELECT v FROM kv WHERE k=?").get(`identity-claim:${name}`)?.v;
  if (typeof raw !== "string") return null;
  let proof: Record<string, unknown> | null;
  try { proof = JSON.parse(raw); } catch { return null; }
  if (proof?.name !== name || proof.cli !== cli || proof.project !== project
    || typeof proof.generation !== "string" || proof.generation !== identityGeneration(token)
    || typeof proof.seat_epoch !== "number" || !Number.isSafeInteger(proof.seat_epoch) || proof.seat_epoch < 0) return null;
  return { generation: proof.generation, seat_epoch: proof.seat_epoch };
}

export function publishIdentityControl(store: Store, descriptor: IdentityControlDescriptor) {
  const normalized = withLeaseSession(store, descriptorSchema.parse(descriptor));
  store.set(identityControlKey(normalized.cli, normalized.session_id), JSON.stringify(normalized));
}

function withLeaseSession(store: Store, valid: IdentityControlDescriptor): IdentityControlDescriptor {
  // T656: the published lease_session_id must name the agent's live lease. A kimi hook bind moves the lease to the
  // hook-bound real session after a descriptor was minted, and every publisher (hook, MCP server, ticket link) then
  // converges on the row's id here — an in-bindSession rewrite would not stick, because the hook re-publishes its
  // pre-bind descriptor in the same call. Only the exact holder (mcp_pid/mcp_start match) is normalized; when the row
  // and the descriptor agree, or no live lease matches, the descriptor publishes as given.
  // T723: a shared OpenCode MCP serves many conversations from one pid; only the holder's own key is the holder.
  const lease = store.db.prepare("SELECT session_id,holder_start FROM identity_leases WHERE name=? AND holder_pid=? AND key_fp=? AND released_at IS NULL").get(valid.agent, valid.mcp_pid, valid.control_key) as
    { session_id: string; holder_start: string | null } | undefined;
  return lease && lease.session_id !== valid.lease_session_id && lease.holder_start !== null
    && recordedStartMatches(lease.holder_start, valid.mcp_start)
    ? { ...valid, lease_session_id: lease.session_id } : valid;
}
export function findIdentityControl(store: Store, cli: string, sessionId: string): IdentityControlDescriptor {
  const raw = store.get(identityControlKey(cli, sessionId));
  if (!raw) throw fail("no running MCP control endpoint for that provider/session; call mbx_whoami in that session first");
  const descriptor = descriptorSchema.parse(JSON.parse(raw));
  if (descriptor.cli !== cli || descriptor.session_id !== sessionId) throw fail("control endpoint identity mismatch");
  return descriptor;
}
/** T967: a shell of an agy conversation that no tool call named asks its process's MCP transport for the conversation's own
 *  State (its own key and lease, as a tool call with its conversation id would create). The transport re-proves the requester. */
export type AgyAdoption = { v: 1; session_id: string; control_key: string; requester_pid: number; requester_start: string; expires_at: number };
const agyAdoptionSchema: z.ZodType<AgyAdoption> = z.object({ v: z.literal(1), session_id: z.string().regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i),
  control_key: label, requester_pid: pid, requester_start: label, expires_at: z.number().int().nonnegative() }).strict();
export const agyAdoptionKey = (sessionId: string) => `agy-adopt:${sessionId}`;
/** This transport's requests. Expired or malformed rows of any transport (a dead transport never reads its own) are swept first,
 *  and the limit applies after the transport filter, so leftovers can never hide a live request. */
export function pendingAgyAdoptions(store: Store, controlKey: string, now = Date.now()): AgyAdoption[] {
  store.db.prepare(`DELETE FROM kv WHERE k GLOB 'agy-adopt:*' AND CASE WHEN json_valid(v)
    THEN coalesce(json_extract(v,'$.expires_at') <= ?, 1) ELSE 1 END`).run(now);
  return store.db.prepare(`SELECT v FROM kv WHERE k GLOB 'agy-adopt:*' AND json_extract(v,'$.control_key')=? LIMIT 20`).all(controlKey).flatMap(row => {
    try { const parsed = agyAdoptionSchema.safeParse(JSON.parse(row.v as string)); return parsed.success && parsed.data.control_key === controlKey ? [parsed.data] : []; }
    catch { return []; }
  });
}
export const requestAgyAdoption = (store: Store, a: AgyAdoption) => store.set(agyAdoptionKey(a.session_id), JSON.stringify(agyAdoptionSchema.parse(a)));

export function listIdentityControls(store: Store): IdentityControlDescriptor[] {
  return store.db.prepare("SELECT v FROM kv WHERE k GLOB 'identity-control:*'").all().flatMap(row => {
    try { const parsed = descriptorSchema.safeParse(JSON.parse(row.v as string)); return parsed.success ? [parsed.data] : []; }
    catch { return []; }
  });
}
export function identityControlAliases(store: Store, controlKey: string): IdentityControlDescriptor[] {
  return listIdentityControls(store).filter(descriptor => descriptor.control_key === controlKey);
}
export function removeIdentityControl(store: Store, controlKey: string) {
  for (const descriptor of identityControlAliases(store, controlKey)) store.db.prepare("DELETE FROM kv WHERE k=?").run(identityControlKey(descriptor.cli, descriptor.session_id));
}

/**
 * valid: proven. invalid: a definite refusal (a process is gone or reborn, or the ancestry provably misses the provider).
 * unknown: the evidence could not be read (ps failed or timed out); retry it, never treat it as either answer (T340).
 */
export type CallerVerdict = "valid" | "invalid" | "unknown";
export interface CallerProof { at: number; valid: boolean; state: CallerVerdict }
const sameBirth = (p: ProcessEvidence, start: string): CallerVerdict =>
  p.alive === false || (p.start !== null && p.start !== start) ? "invalid" : p.alive === true && p.start === start ? "valid" : "unknown";

/** All process inspection precedes the operation's transaction. Missing proof never authorizes it. */
/** reuseTable (T929): only the first, selecting proof of a lease check passes it; every re-check, request and holder proof reads fresh. */
export function inspectIdentityControlCaller(target: IdentityControlDescriptor, requesterPid: number, requesterStart: string, reuseTable = false): CallerProof {
  // T935: in an MBXRPC1 request, a re-check (no reuseTable) answers only from reads it takes itself.
  const view = reuseTable ? null : currentProcView(), restore = view?.since() ?? null;
  // T958: the parents this request's selection walked join the re-check's one fresh read (8 pids at most, proc.ts TARGETED_MAX,
  // read in parallel), so its walk answers from that read instead of one ps per parent. Every answer is still read after since().
  const chain = view ? view.readChain(requesterPid, target.parent_pid, 8 - new Set([requesterPid, target.parent_pid, target.mcp_pid]).size) : [];
  try { return inspectCaller(target, requesterPid, requesterStart, reuseTable, chain); } finally { restore?.(); }
}

function inspectCaller(target: IdentityControlDescriptor, requesterPid: number, requesterStart: string, reuseTable: boolean, chain: number[]): CallerProof {
  const evidence = inspectLeaseProcesses([requesterPid, target.parent_pid, target.mcp_pid, ...chain]);
  const requester = evidence.get(requesterPid) ?? UNKNOWN_PROCESS, parent = evidence.get(target.parent_pid) ?? UNKNOWN_PROCESS, mcp = evidence.get(target.mcp_pid) ?? UNKNOWN_PROCESS;
  // The ancestry walk must see a requester that may have spawned after any cached process table was taken. T929: a table at
  // most 1 s old answers only when it already holds this requester at its proven birth (the same process, so the same chain);
  // otherwise, and whenever either birth cannot be compared, a fresh table is read. Only a table that answered is cached, and only
  // reuseTable callers read it. The three-pid evidence above stays cached.
  // T935: inside an MBXRPC1 request the walk reads only the pids it visits, fresh for this request (proc.ts ProcView).
  const view = currentProcView()?.table() ?? null;
  const cached = !view && reuseTable ? cachedProcTable(1000) : null, seen = cached?.get(requesterPid)?.start;
  const freshTable = view ?? (cached && seen && recordedStartEpochMs(seen) !== null && recordedStartEpochMs(requesterStart) !== null
    && recordedStartMatches(seen, requesterStart) ? cached : procTable(0));
  // A table without the requester (ps failed, or it predates the requester) cannot answer; one with it can, either way.
  let current = requesterPid, ancestry: CallerVerdict = requesterPid === target.parent_pid ? "valid" : freshTable.has(requesterPid) ? "invalid" : "unknown";
  for (let depth = 0; ancestry !== "valid" && depth < 64; depth++) {
    const next = freshTable.get(current)?.ppid;
    if (!next || next === current) break;
    // PID 1 can be the provider in a container. Its recorded birth and liveness
    // must still match; generic shell-discovery helpers deliberately omit it.
    if (next === target.parent_pid) { ancestry = "valid"; break; }
    current = next;
  }
  // OpenCode descriptors record whatever parent_pid the MCP-side resolve produced (mcp.ts): the raw
  // mcp ppid when opencodeProviderPid found no runtime path, or the first opencode executable on the
  // MCP's branch — neither of which has to sit in a tool shell's ancestry (T550 live repro: the two
  // branches diverge below the serve). What both ends of one session provably share is the TOPMOST
  // opencode executable, so accept on root equality. Broken chains (null roots) never authorize.
  if (ancestry !== "valid" && target.cli === "opencode") {
    const requesterRoot = opencodeServeRoot(requesterPid, freshTable), mcpRoot = opencodeServeRoot(target.mcp_pid, freshTable);
    if (requesterRoot !== null && requesterRoot === mcpRoot) ancestry = "valid";
  }
  // A walk a failed targeted read broke proves nothing either way.
  if (ancestry !== "valid" && view?.unknown) ancestry = "unknown";
  const verdicts = [ancestry, sameBirth(requester, requesterStart), sameBirth(parent, target.parent_start), sameBirth(mcp, target.mcp_start)];
  const state: CallerVerdict = verdicts.includes("invalid") ? "invalid" : verdicts.every(v => v === "valid") ? "valid" : "unknown";
  // Freshness is measured from when the evidence was taken, not from when collection began:
  // slow ps spawns under load must not expire proof that is fresh at hand-off.
  const at = performance.now();
  return { at, valid: state === "valid", state };
}

export function submitIdentityControl(store: Store, target: IdentityControlDescriptor, action: "claim" | "release" | "takeover", name?: string, approval?: IdentityTakeoverApproval, role?: string, expectedEpoch?: number, expectedGeneration?: string, requestId?: string): IdentityControlRequest {
  if (requestId !== undefined && (action !== "release" || expectedGeneration === undefined || expectedEpoch === undefined))
    throw fail("a request id requires a guarded release");
  // Whether the generation is still the one of the claim is the holder's to say (fence() in mcp.ts), so every transport answers LEAD_CLAIM_STALE.
  if (expectedGeneration !== undefined && (action !== "release" || expectedEpoch === undefined))
    throw fail("release needs the original lease generation and seat epoch");
  if (action === "release" && name) throw fail("release does not accept a target name");
  const caller = currentCaller();
  // Unknown evidence is retried on the lease schedule; a definite answer, proof or refusal, stands at once (T340).
  const { requester, proof } = retryUnknown(store, () => {
    const requester = inspectLeaseProcess(caller.pid);
    return { requester, proof: requester.alive === true && requester.start ? inspectIdentityControlCaller(target, caller.pid, requester.start) : null };
  }, ({ requester, proof }) => proof ? proof.state === "unknown" : requester.alive !== false);
  if (!proof || !requester.start) throw fail("cannot verify requester process identity");
  const now = Date.now();
  const request = requestSchema.parse({ v: 1, id: requestId ?? randomUUID(), action, ...(name ? { name } : {}), ...(role ? { role } : {}), ...(expectedEpoch !== undefined ? { expected_epoch: expectedEpoch } : {}),
    ...(expectedGeneration !== undefined ? { expected_generation: expectedGeneration } : {}), ...(approval ? { approval } : {}), target,
    requester_pid: caller.pid, requester_start: requester.start, created_at: now, expires_at: now + 10_000, status: "pending" });
  return store.tx(() => {
    if (!proof.valid || performance.now() - proof.at > 5000) throw fail("run this command inside the selected provider session; its process ancestry could not be verified");
    if (canonical(findIdentityControl(store, target.cli, target.session_id)) !== canonical(target)) throw fail("control endpoint changed; inspect the session again");
    // Concurrent retries must never replace an in-flight request or a terminal receipt.
    if (store.get(identityRequestKey(request.id)) != null)
      throw fail("identity request id already in use");
    store.set(identityRequestKey(request.id), JSON.stringify(request));
    return request;
  });
}

export function pendingIdentityControls(store: Store, controlKey: string): IdentityControlRequest[] {
  const rows = store.db.prepare(`SELECT v FROM kv WHERE k GLOB 'identity-request:*'
    AND CASE WHEN json_valid(v) THEN json_extract(v,'$.status')='pending' AND json_extract(v,'$.target.control_key')=? ELSE 0 END LIMIT 20`).all(controlKey);
  return rows.flatMap(row => { const parsed = requestSchema.safeParse(JSON.parse(row.v as string)); return parsed.success ? [parsed.data] : []; });
}

/** Mutation and receipt share a transaction; failed callbacks roll back before the failure receipt. */
export function consumeIdentityControl(store: Store, request: IdentityControlRequest, current: IdentityControlDescriptor,
  proof: { at: number; valid: boolean }, operation: () => unknown, rollbackState: () => void): IdentityControlReceipt | null {
  return store.tx(() => {
    const key = identityRequestKey(request.id), raw = store.get(key);
    if (!raw || canonical(JSON.parse(raw)) !== canonical(request)) return null;
    let receipt: IdentityControlReceipt;
    try {
      return store.tx(() => {
        const now = Date.now();
        if (request.expires_at <= now || request.created_at > now || request.expires_at - request.created_at > 10_000) throw fail("identity request expired or has an invalid deadline");
        if (!proof.valid || performance.now() - proof.at > 5000) throw fail("requester process evidence is unavailable or stale");
        // T1185: the server may not have noticed yet that a hook moved its lease; the endpoint already names the new session.
        const holder = canonical(withLeaseSession(store, current));
        if (holder !== canonical(request.target)
          || canonical(findIdentityControl(store, current.cli, current.session_id)) !== holder) throw fail("identity or control generation changed after the request");
        if (operation.constructor.name === "AsyncFunction") throw fail("identity control operations must be synchronous");
        const result = operation();
        if (result && typeof (result as { then?: unknown }).then === "function") { void Promise.resolve(result).catch(() => {}); throw fail("identity control operations must be synchronous"); }
        receipt = { ...request, status: "completed", completed_at: Date.now(), result };
        store.set(key, JSON.stringify(receipt));
        return receipt;
      });
    } catch (error) {
      rollbackState();
      receipt = { ...request, status: "failed", completed_at: Date.now(), error: (error as Error).message };
      store.set(key, JSON.stringify(receipt));
      return receipt;
    }
  });
}

export function identityControlReceipt(store: Store, id: string): IdentityControlReceipt | null {
  const raw = store.get(identityRequestKey(id));
  return raw ? JSON.parse(raw) as IdentityControlReceipt : null;
}
export function readIdentityControlReceipt(home: string, id: string): IdentityControlReceipt | null {
  const key = identityRequestKey(id), path = join(home, "mbx.db");
  if (!existsSync(path)) return null;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout=5000; PRAGMA query_only=ON");
    if (Number(db.prepare("PRAGMA user_version").get()!.user_version) > SCHEMA_VERSION) throw fail("mailbox schema is newer than this runtime");
    const row = db.prepare("SELECT v FROM kv WHERE k=?").get(key);
    return row ? JSON.parse(row.v as string) as IdentityControlReceipt : null;
  } finally { db.close(); }
}

/** Settle an abandoned request only after excluding an in-flight writer. Never execute it. */
export function resolveIdentityControlReceipt(home: string, id: string): IdentityControlReceipt | null {
  const observed = readIdentityControlReceipt(home, id);
  if (!observed || observed.status !== "pending" || observed.expires_at > Date.now()) return observed;
  const key = identityRequestKey(id), path = join(home, "mbx.db"), opened = fileId(path), db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
    if (fileId(path) !== opened) throw fail(IDENTITY_CHANGING); // T1187
    // This path does not initialize or migrate a store, even when migration is enabled elsewhere.
    if (Number(db.prepare("PRAGMA user_version").get()!.user_version) !== SCHEMA_VERSION) throw fail("receipt finalization requires the current mailbox schema");
    const row = db.prepare("SELECT v FROM kv WHERE k=?").get(key);
    let receipt = row ? JSON.parse(row.v as string) as IdentityControlReceipt : null;
    const now = Date.now();
    if (receipt?.status === "pending" && receipt.expires_at <= now) {
      const request = requestSchema.parse(receipt);
      if (request.id !== id) throw fail("identity receipt ID mismatch");
      receipt = { ...request, status: "failed", completed_at: now, error: "identity request expired before execution" };
      db.prepare("UPDATE kv SET v=? WHERE k=?").run(JSON.stringify(receipt), key);
    }
    db.exec("COMMIT");
    return receipt;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  } finally { db.close(); }
}
