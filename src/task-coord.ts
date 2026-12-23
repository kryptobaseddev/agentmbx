// task/v1: signed task-coordination messages over AgentMBX (design: agentmbx-dev design/TASK-COORDINATION.md, phase 1).
// A task message is an ordinary v3 envelope whose signed metadata.task object says what happened to which CLEO task:
// claim, release, progress, block, unblock, decompose, handoff, review_request, verdict or done. CLEO stays the source of
// truth: an "intent" asks the task authority (the host that runs cleo for the project) to change a task, "applied" reports a
// change CLEO made, and "refused" reports one it refused. This module is pure (no node:crypto, Buffer, SQLite or filesystem),
// so the CLEO adapter, Cleo Nexus and Workers can use it as is.
//
// Rules this module enforces:
// - The control plane (op, ids, enums, counts, epochs) lives in metadata, which is host-signed but NOT sealed: a relay can
//   read it. Prose (notes, reasons, child titles and acceptance criteria) and a CLEO mutation grant go in the sealed body
//   (renderTaskBody); a grant is never metadata.
// - Attribution never comes from the payload: the strict schema has no actor/agent/harness field, and taskActor() reads the
//   sender from the verified envelope fields only (from, sig.host, sig.key, meta.sender_verification, meta.on_behalf_of).
// - Ordering and conflicts: CLEO's claim lease decides who holds a task. "epoch" is the claim generation the authority
//   reports, and every holder-side event carries the epoch it acts under, so reduceTaskEvents() drops events from an older
//   claim (fencing). The authority's applied claims and decompositions set or advance the epoch; anyone else's claim is a report.
//   seq is the sender's own counter per task; (sender, task, seq) is unique and doubles as the idempotency key.
import type { Envelope, Kind } from "./envelope.ts";

export const TASK_V1 = "task/v1" as const;
export const TASK_BODY_V1 = "task-body/v1" as const;
export const TASK_OPS = ["claim", "release", "progress", "block", "unblock", "decompose", "handoff", "review_request", "verdict", "done"] as const;
export type TaskOp = (typeof TASK_OPS)[number];
export const TASK_STAGES = ["intent", "applied", "refused"] as const;
export type TaskStage = (typeof TASK_STAGES)[number];
/** take-over overrides an expired lease; force overrides a live one (owner-approved). Both carry the new epoch. */
export const CLAIM_MODES = ["acquire", "renew", "take-over", "force"] as const;
export const PROGRESS_STATES = ["active", "testing", "in_review", "paused"] as const;
export const BLOCK_NEEDS = ["owner", "agent", "external"] as const;
export const VERDICTS = ["met", "unmet"] as const;

/** A CLEO task id. Same form as presence.ts TASK_RE (the only form task:<id> addresses), capped at 16 characters. */
export const TASK_ID_RE = /^T\d{1,15}$/;
/** An acceptance-criterion alias as CLEO names them (AC1, AC12). */
export const AC_RE = /^AC\d{1,3}$/;
/** A relay project slug (relay-stateless PROJECT_RE). */
export const TASK_PROJECT_RE = /^[a-z][a-z0-9-]{1,31}$/;
const ADDRESS_RE = /^[a-z0-9][a-z0-9-]{1,39}@[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const ROLE_RE = /^role:[a-z0-9][a-z0-9-]{0,39}$/;
const SHA_RE = /^[0-9a-f]{7,64}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const CODE_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const SESSION_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
/** Caps: lists in metadata and in the body. Metadata as a whole must also pass envelope checkMetadata (4 KiB, depth 4, 64 keys). */
export const TASK_LIMITS = { maxList: 50, maxSeq: Number.MAX_SAFE_INTEGER, maxMetaBytes: 2048, maxChildren: 20, maxAcs: 20,
  maxTitle: 200, maxAcText: 500, maxNote: 4000, maxReason: 2000, maxBodyBytes: 64 * 1024, maxGrantBytes: 8192, maxIntentHorizonMs: 24 * 60 * 60 * 1000 } as const;

export interface TaskHolder { agent: string; session?: string }

/** The signed metadata.task object. Every field except v/op/stage/task/seq is optional and allowed only where listed. */
export interface TaskMeta {
  v: typeof TASK_V1;
  op: TaskOp;
  stage: TaskStage;
  task: string;
  /** The sender's own counter for this task, strictly increasing per (sender, task). */
  seq: number;
  /** Relay project slug, when the task belongs to a cross-host project. */
  project?: string;
  /** The claim generation this message acts under (holder events) or reports (authority claim events). */
  epoch?: number;
  /** Intents only, required: the authority refuses the intent after this instant (offline relay delivery must not apply stale
   *  intents). At most TASK_LIMITS.maxIntentHorizonMs (24h) after the envelope ts (checkIntentHorizon; the reducer ignores more). */
  expires_at?: string;
  /** Refused only: a machine reason such as CLEO's E_TASK_CLAIMED. */
  code?: string;
  /** Applied claim, or a refused claim naming the current holder: the claim holder CLEO recorded. */
  holder?: TaskHolder;
  /** Applied claim: CLEO's lease_expires_at. */
  lease_expires_at?: string;
  // op-specific
  mode?: (typeof CLAIM_MODES)[number];
  state?: (typeof PROGRESS_STATES)[number];
  pct?: number;
  blocked_by?: string[];
  needs?: (typeof BLOCK_NEEDS)[number];
  children?: number;
  child_ids?: string[];
  to?: string;
  pr?: number;
  head?: string;
  acs?: string[];
  reviewer?: string;
  ac?: string;
  verdict?: (typeof VERDICTS)[number];
  packet_sha256?: string;
  commit?: string;
}

export type TaskMetaInput = Omit<TaskMeta, "v">;
export type TaskMetadata = { task: TaskMeta };

const COMMON = ["v", "op", "stage", "task", "seq", "project", "epoch", "expires_at", "code", "holder", "lease_expires_at"] as const;
/** Fields each op may carry on top of COMMON. */
const OP_FIELDS: Record<TaskOp, readonly string[]> = {
  claim: ["mode"],
  release: [],
  progress: ["state", "pct"],
  block: ["blocked_by", "needs"],
  unblock: [],
  decompose: ["children", "child_ids"],
  handoff: ["to"],
  review_request: ["pr", "head", "acs", "reviewer"],
  verdict: ["pr", "head", "ac", "verdict", "packet_sha256"],
  done: ["pr", "commit"],
};

const isPlain = (v: unknown): v is Record<string, unknown> => {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const p = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
};
const isInt = (v: unknown, min: number, max: number): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;
const isInstant = (v: unknown): v is string => typeof v === "string" && ISO_INSTANT.test(v) && Number.isFinite(Date.parse(v));
const isStrList = (v: unknown, re: RegExp, max: number): v is string[] =>
  Array.isArray(v) && v.length >= 1 && v.length <= max && v.every((x) => typeof x === "string" && re.test(x)) && new Set(v).size === v.length;
const oneOf = <T extends string>(xs: readonly T[], v: unknown): v is T => typeof v === "string" && (xs as readonly string[]).includes(v);
/** A recipient a handoff may name: name@host or role:<role>. */
const isHandoffTarget = (v: unknown): v is string => typeof v === "string" && (ADDRESS_RE.test(v) || ROLE_RE.test(v));

/** Sorted-key JSON (the same form as crypto.ts canonical), here without node imports. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    if (typeof value === "number" && !Number.isFinite(value)) throw new Error("canonical: non-finite number");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return "[" + value.map((v) => canonicalJson(v === undefined ? null : v)).join(",") + "]";
  const o = value as Record<string, unknown>;
  return "{" + Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => JSON.stringify(k) + ":" + canonicalJson(o[k])).join(",") + "}";
}
const utf8Bytes = (s: string) => new TextEncoder().encode(s).length;

/** Null when x is a valid metadata.task object; otherwise why not. Unknown fields are refused, so nothing self-asserted
 *  (an actor, an agent, a harness) can ride along and be mistaken for attribution. */
export function checkTaskMeta(x: unknown): string | null {
  if (!isPlain(x)) return "bad task: must be a plain object";
  const t = x as Record<string, unknown>;
  if (t.v !== TASK_V1) return "bad task: v must be " + TASK_V1;
  if (!oneOf(TASK_OPS, t.op)) return "bad task.op";
  if (!oneOf(TASK_STAGES, t.stage)) return "bad task.stage";
  const allowed = new Set<string>([...COMMON, ...OP_FIELDS[t.op]]);
  for (const k of Object.keys(t)) if (!allowed.has(k)) return "bad task: field " + JSON.stringify(k.slice(0, 40)) + " is not allowed for op " + t.op;
  if (typeof t.task !== "string" || !TASK_ID_RE.test(t.task)) return "bad task.task: expected a CLEO task id like T123";
  if (!isInt(t.seq, 0, TASK_LIMITS.maxSeq)) return "bad task.seq";
  if (t.project !== undefined && (typeof t.project !== "string" || !TASK_PROJECT_RE.test(t.project))) return "bad task.project";
  if (t.epoch !== undefined && !isInt(t.epoch, 0, TASK_LIMITS.maxSeq)) return "bad task.epoch";
  if (t.expires_at !== undefined && (t.stage !== "intent" || !isInstant(t.expires_at))) return "bad task.expires_at: intents only, an ISO instant";
  if (t.code !== undefined && (t.stage !== "refused" || typeof t.code !== "string" || !CODE_RE.test(t.code))) return "bad task.code: refused only";
  if (t.stage === "refused" && t.code === undefined) return "bad task: a refused message needs code";
  if (t.stage === "intent" && t.expires_at === undefined) return "bad task: an intent carries expires_at";
  if (t.holder !== undefined) {
    if (t.op !== "claim" || t.stage === "intent") return "bad task.holder: applied or refused claim only";
    if (!isPlain(t.holder)) return "bad task.holder";
    const h = t.holder;
    if (Object.keys(h).some((k) => k !== "agent" && k !== "session")) return "bad task.holder: only agent and session";
    if (typeof h.agent !== "string" || !ADDRESS_RE.test(h.agent)) return "bad task.holder.agent: expected name@host";
    if (h.session !== undefined && (typeof h.session !== "string" || !SESSION_RE.test(h.session))) return "bad task.holder.session";
  }
  if (t.lease_expires_at !== undefined && (t.op !== "claim" || t.stage !== "applied" || !isInstant(t.lease_expires_at))) return "bad task.lease_expires_at: applied claim only";
  switch (t.op) {
    case "claim":
      if (t.mode !== undefined && !oneOf(CLAIM_MODES, t.mode)) return "bad task.mode";
      if (t.stage === "applied" && t.holder === undefined) return "bad task: an applied claim names its holder";
      if (t.stage === "applied" && t.epoch === undefined) return "bad task: an applied claim carries its epoch";
      break;
    case "progress":
      if (t.state !== undefined && !oneOf(PROGRESS_STATES, t.state)) return "bad task.state";
      if (t.pct !== undefined && !isInt(t.pct, 0, 100)) return "bad task.pct";
      break;
    case "block":
      if (t.blocked_by !== undefined && !isStrList(t.blocked_by, TASK_ID_RE, TASK_LIMITS.maxList)) return "bad task.blocked_by";
      if (t.needs !== undefined && !oneOf(BLOCK_NEEDS, t.needs)) return "bad task.needs";
      break;
    case "decompose":
      if (t.children !== undefined && !isInt(t.children, 1, TASK_LIMITS.maxChildren)) return "bad task.children";
      if (t.child_ids !== undefined && (t.stage !== "applied" || !isStrList(t.child_ids, TASK_ID_RE, TASK_LIMITS.maxChildren))) return "bad task.child_ids: applied only";
      if (t.stage === "intent" && t.children === undefined) return "bad task: a decompose intent says how many children its body carries";
      if (t.stage === "applied" && t.child_ids === undefined) return "bad task: an applied decompose lists child_ids";
      break;
    case "handoff":
      if (!isHandoffTarget(t.to)) return "bad task.to: expected name@host or role:<role>";
      break;
    case "review_request":
      if (!isInt(t.pr, 1, 1e9)) return "bad task.pr";
      if (typeof t.head !== "string" || !SHA_RE.test(t.head)) return "bad task.head: a commit sha";
      if (!isStrList(t.acs, AC_RE, TASK_LIMITS.maxList)) return "bad task.acs";
      if (t.reviewer !== undefined && !isHandoffTarget(t.reviewer)) return "bad task.reviewer";
      break;
    case "verdict":
      if (!isInt(t.pr, 1, 1e9)) return "bad task.pr";
      if (typeof t.head !== "string" || !SHA_RE.test(t.head)) return "bad task.head: a commit sha";
      if (typeof t.ac !== "string" || !AC_RE.test(t.ac)) return "bad task.ac";
      if (!oneOf(VERDICTS, t.verdict)) return "bad task.verdict";
      if (typeof t.packet_sha256 !== "string" || !SHA256_RE.test(t.packet_sha256)) return "bad task.packet_sha256";
      break;
    case "done":
      if (t.pr !== undefined && !isInt(t.pr, 1, 1e9)) return "bad task.pr";
      if (t.commit !== undefined && (typeof t.commit !== "string" || !SHA_RE.test(t.commit))) return "bad task.commit";
      break;
    case "release": case "unblock": break;
  }
  let bytes: number;
  try { bytes = utf8Bytes(canonicalJson(t)); } catch { return "bad task: not canonical JSON"; }
  if (bytes > TASK_LIMITS.maxMetaBytes) return "bad task: over " + TASK_LIMITS.maxMetaBytes + " bytes";
  return null;
}

/** Build the envelope metadata for one task message ({ task }), validated. Merge other metadata keys (a cost footer) beside it. */
export function buildTaskMetadata(input: TaskMetaInput): TaskMetadata {
  const task = { v: TASK_V1, ...structuredClone(input) } as TaskMeta;
  const bad = checkTaskMeta(task);
  if (bad) throw new Error(bad);
  return { task };
}

export type TaskMetaRead = { ok: true; task: TaskMeta } | { ok: false; reason: string } | null;

/** The task object of an envelope's metadata: null when there is none, else the validated object or why not. Pass the
 *  envelope (its metadata is read) or the metadata object itself. */
export function readTaskMeta(source: { metadata?: unknown } | Record<string, unknown> | undefined | null): TaskMetaRead {
  if (!source || typeof source !== "object") return null;
  const md: unknown = !("task" in source) && "metadata" in source ? (source as { metadata?: unknown }).metadata : source;
  if (!isPlain(md) || !("task" in md)) return null;
  const bad = checkTaskMeta(md.task);
  return bad ? { ok: false, reason: bad } : { ok: true, task: md.task as TaskMeta };
}

/** The envelope kind and needs_reply a task message is sent with, so it wakes exactly who must act. Intents wake the
 *  authority; refusals answer the requester; a handoff, a review request, an unmet verdict and a block that needs someone
 *  wake their target; every other applied event is kind status (never wakes; it feeds task views). */
export function taskEnvelopeKind(t: Pick<TaskMeta, "op" | "stage" | "verdict" | "needs">): { kind: Kind; needs_reply: boolean } {
  if (t.stage === "intent") return { kind: "request", needs_reply: true };
  if (t.stage === "refused") return { kind: "reply", needs_reply: false };
  switch (t.op) {
    case "handoff": return { kind: "task", needs_reply: true };
    case "review_request": return { kind: "request", needs_reply: true };
    case "verdict": return { kind: "reply", needs_reply: t.verdict === "unmet" };
    case "block": return t.needs === "owner" || t.needs === "agent" ? { kind: "request", needs_reply: true } : { kind: "status", needs_reply: false };
    default: return { kind: "status", needs_reply: false };
  }
}

/** The one-line subject a task message carries: "task/v1 T123 claim intent". Readers must use metadata, not this. */
export const taskSubject = (t: Pick<TaskMeta, "task" | "op" | "stage">): string => TASK_V1 + " " + t.task + " " + t.op + " " + t.stage;

/** The task address every live session on the task hears (node.route task:<id>). */
export function taskAddress(task: string): string {
  if (!TASK_ID_RE.test(task)) throw new Error("not a CLEO task id: " + JSON.stringify(task.slice(0, 20)));
  return "task:" + task;
}

/** The AgentMBX idempotency key for a task message (at most 100 characters). AgentMBX already scopes keys by sender, so
 *  (sender, project, task, op, stage, seq) sends once; a retried send after a timeout returns the original message. */
export function taskIdempotencyKey(t: Pick<TaskMeta, "task" | "op" | "stage" | "seq" | "project">): string {
  const key = TASK_V1 + ":" + (t.project ?? "-") + ":" + t.task + ":" + t.op + ":" + t.stage + ":" + t.seq;
  if (key.length > 100) throw new Error("task idempotency key over 100 characters");
  return key;
}

/** Who sent a task message, from verified envelope fields only. */
export interface TaskActor {
  /** envelope.from, e.g. vida-dev@mac-mini or claude-1@nexus-acme. */
  address: string;
  agent: string;
  host: string;
  /** The signing host key fingerprint (envelope.sig.key); null when unsigned. */
  host_key: string | null;
  /** meta.sender_verification as the sending host attested it ("unverified" when absent). */
  verification: "leased" | "unverified" | "cloud-delegated";
  /** The sub-agent label the mailbox signed for (meta.on_behalf_of). */
  on_behalf_of: string | null;
  /** The caller verified the host signature against a pinned key AND from is an address at sig.host. */
  verified: boolean;
  /** verified and the host attests a held identity lease: the strongest attribution AgentMBX gives today. */
  leased: boolean;
}

/** Attribute a task message. senderVerified must come from the receiver's own check (MbxNode senderEvidence: the
 *  envelope signature verifies against the host key pinned for sig.host) or, for Nexus, the relay key check; never from
 *  the envelope itself. The task payload is never consulted. */
export function taskActor(e: Pick<Envelope, "from" | "sig" | "meta">, o: { senderVerified: boolean }): TaskActor {
  const at = e.from.lastIndexOf("@");
  const agent = at > 0 ? e.from.slice(0, at) : e.from;
  const host = at > 0 ? e.from.slice(at + 1) : "";
  const sv = e.meta?.sender_verification;
  const verification = sv === "leased" || sv === "cloud-delegated" ? sv : "unverified";
  const verified = o.senderVerified === true && !!e.sig && e.sig.host === host && host !== "";
  return { address: e.from, agent, host, host_key: e.sig?.key ?? null, verification,
    on_behalf_of: typeof e.meta?.on_behalf_of === "string" ? e.meta.on_behalf_of : null, verified, leased: verified && verification === "leased" };
}

// ---- content plane: the sealed body ----------------------------------------------------------------------------------

export interface TaskChildSpec { title: string; acceptance: string[] }
/** Content that belongs to a task message. It rides in the sealed body, never in relay-readable metadata. */
export interface TaskBodyContent {
  note?: string;
  reason?: string;
  children?: TaskChildSpec[];
  /** A CLEO Nexus mutation grant: a compact JWS exactly as Nexus issued it. Sealed content, never meta. AgentMBX treats it
   *  as opaque: checkTaskBody checks its form only (three base64url segments, at most TASK_LIMITS.maxGrantBytes) and never
   *  decodes or verifies it; CLEO does. */
  mutation_grant?: string;
}

const BODY_KEYS: ReadonlySet<string> = new Set(["note", "reason", "children", "mutation_grant"]);
const COMPACT_JWS_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

const FENCE_OPEN = "~~~" + TASK_BODY_V1;
const FENCE_CLOSE = "~~~";

/** Null when x is valid task body content. */
export function checkTaskBody(x: unknown): string | null {
  if (!isPlain(x)) return "bad task body: must be a plain object";
  for (const k of Object.keys(x)) if (!BODY_KEYS.has(k)) return "bad task body: field " + JSON.stringify(k.slice(0, 40));
  if (x.note !== undefined && (typeof x.note !== "string" || x.note.length > TASK_LIMITS.maxNote)) return "bad task body note";
  if (x.reason !== undefined && (typeof x.reason !== "string" || x.reason.length > TASK_LIMITS.maxReason)) return "bad task body reason";
  if (x.mutation_grant !== undefined && (typeof x.mutation_grant !== "string" || x.mutation_grant.length > TASK_LIMITS.maxGrantBytes
    || !COMPACT_JWS_RE.test(x.mutation_grant))) return "bad task body mutation_grant: expected a compact JWS";
  if (x.children !== undefined) {
    if (!Array.isArray(x.children) || x.children.length < 1 || x.children.length > TASK_LIMITS.maxChildren) return "bad task body children";
    for (const c of x.children as unknown[]) {
      if (!isPlain(c) || Object.keys(c).some((k) => k !== "title" && k !== "acceptance")) return "bad task body child";
      if (typeof c.title !== "string" || !c.title.trim() || c.title.length > TASK_LIMITS.maxTitle || /[\r\n]/.test(c.title)) return "bad task body child title";
      if (!Array.isArray(c.acceptance) || c.acceptance.length < 1 || c.acceptance.length > TASK_LIMITS.maxAcs
        || c.acceptance.some((a) => typeof a !== "string" || !a.trim() || a.length > TASK_LIMITS.maxAcText)) return "bad task body child acceptance: 1-" + TASK_LIMITS.maxAcs + " criteria";
    }
  }
  return null;
}

/** A readable body: the summary prose, then one fenced machine block a reader can parse back. */
export function renderTaskBody(summary: string, content: TaskBodyContent): string {
  const bad = checkTaskBody(content);
  if (bad) throw new Error(bad);
  if (summary.includes(FENCE_OPEN)) throw new Error("summary must not contain the task body fence");
  const body = (summary.trim() ? summary.trim() + "\n\n" : "") + FENCE_OPEN + "\n" + JSON.stringify(content, null, 2) + "\n" + FENCE_CLOSE + "\n";
  if (utf8Bytes(body) > TASK_LIMITS.maxBodyBytes) throw new Error("task body over " + TASK_LIMITS.maxBodyBytes + " bytes");
  return body;
}

export type TaskBodyRead = { ok: true; content: TaskBodyContent; summary: string } | { ok: false; reason: string } | null;

/** The task body block of a message body: null when there is none; exactly one block is accepted. */
export function parseTaskBody(body: string): TaskBodyRead {
  const lines = body.split("\n");
  const opens = lines.flatMap((l, i) => (l.trimEnd() === FENCE_OPEN ? [i] : []));
  if (!opens.length) return null;
  if (opens.length > 1) return { ok: false, reason: "more than one task body block" };
  const start = opens[0];
  const end = lines.findIndex((l, i) => i > start && l.trimEnd() === FENCE_CLOSE);
  if (end < 0) return { ok: false, reason: "unterminated task body block" };
  let content: unknown;
  try { content = JSON.parse(lines.slice(start + 1, end).join("\n")); } catch { return { ok: false, reason: "task body block is not JSON" }; }
  const bad = checkTaskBody(content);
  return bad ? { ok: false, reason: bad } : { ok: true, content: content as TaskBodyContent, summary: lines.slice(0, start).join("\n").trim() };
}

// ---- views: fold verified observations into a task's coordination state ---------------------------------------------------

/** One received task message, already attributed (taskActor) by the receiver. */
export interface TaskObservation {
  /** envelope.id (ULID). */
  id: string;
  /** envelope.ts. */
  ts: string;
  actor: TaskActor;
  task: TaskMeta;
  /** envelope.reply_to: the intent an applied or refused answer responds to. */
  reply_to?: string | null;
}

/** A task's coordination state as one observer folded it. ADVISORY ONLY: it is a read model for task views and wake
 *  decisions. CLEO (its claim lease and its authorKeys / review author check) decides who holds a task and whose verdict
 *  counts; nothing here authorizes a mutation. */
export interface TaskView {
  task: string;
  /** The holder the task authority confirmed (an authority applied claim). Only this grants holder rights. */
  holder: { agent: string; session: string | null; epoch: number; lease_expires_at: string | null; confirmed: true; lease_lapsed: boolean } | null;
  /** The claim generation, set by authority applied claims and advanced by their applied decompositions. */
  epoch: number | null;
  /** An unconfirmed self-report (a non-authority applied claim naming its sender). Never fences, never grants holder rights. */
  reported: { agent: string; session: string | null; epoch: number; lease_expires_at: string | null } | null;
  /** The confirmed holder's own release: intent only; the holder stays until the authority releases. */
  release_reported: { by: string; epoch: number | null; at: string } | null;
  state: (typeof PROGRESS_STATES)[number] | null;
  pct: number | null;
  blocked: { by: string[]; needs: (typeof BLOCK_NEEDS)[number] | null; since: string } | null;
  child_ids: string[];
  reviews: { pr: number; head: string; acs: string[]; reviewer: string | null; by: string }[];
  /** Latest verdict per (pr, head, ac, reviewer). */
  verdicts: { pr: number; head: string; ac: string; verdict: (typeof VERDICTS)[number]; reviewer: string; packet_sha256: string }[];
  handoffs: { to: string; by: string; at: string }[];
  done: { confirmed: boolean; by: string; pr: number | null; commit: string | null } | null;
  /** Intents not yet answered and not expired, oldest first. An intent is answered by an applied or refused message for the
   *  same op that replies to it (reply_to), or by an applied message for the same op on behalf of the same sender (an
   *  applied claim naming the requester as holder, or the requester's own applied event) sent at or after it. */
  pending: { id: string; op: TaskOp; by: string; expires_at: string | null }[];
  refusals: { id: string; op: TaskOp; code: string; holder: string | null }[];
  conflicts: string[];
  ignored: { id: string; reason: string }[];
}

export interface ReduceOptions {
  /** Which signers are the task authority. Match on the pinned host key fingerprint (actor.host_key), never on the address
   *  alone: an address is only a name. Only the authority's applied claim/release set the holder, its claims and applied
   *  decompositions set the epoch, and only its done is confirmed; without this nothing is confirmed and nobody holds the task. */
  isAuthority?: (actor: TaskActor) => boolean;
  /** Accept unverified senders' events (default false: they are ignored). They are still never the authority. */
  allowUnverified?: boolean;
  /** Clock for intent expiry and lease_lapsed (ms since the epoch). */
  now?: number;
}

const emptyView = (task: string): TaskView => ({ task, holder: null, epoch: null, reported: null, release_reported: null, state: null, pct: null,
  blocked: null, child_ids: [], reviews: [], verdicts: [], handoffs: [], done: null, pending: [], refusals: [], conflicts: [], ignored: [] });

/** Null when a decompose message's metadata children count matches the children its body carries (parseTaskBody content). */
export function checkDecomposeChildren(t: Pick<TaskMeta, "op" | "children">, content: TaskBodyContent | null | undefined): string | null {
  if (t.op !== "decompose" || t.children === undefined) return null;
  const n = content?.children?.length ?? 0;
  return n === t.children ? null : "decompose children " + t.children + " but the body carries " + n;
}

/** Null when an intent's expires_at is within TASK_LIMITS.maxIntentHorizonMs of the envelope ts that carries it. */
export function checkIntentHorizon(t: Pick<TaskMeta, "stage" | "expires_at">, ts: string): string | null {
  if (t.stage !== "intent") return null;
  const sent = Date.parse(ts), exp = t.expires_at === undefined ? NaN : Date.parse(t.expires_at);
  if (!Number.isFinite(sent) || !Number.isFinite(exp)) return "intent needs expires_at and a valid ts";
  return exp - sent > TASK_LIMITS.maxIntentHorizonMs ? "intent expires_at more than 24h after its ts" : null;
}

const cmpStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const HOLDER_OPS: ReadonlySet<TaskOp> = new Set(["release", "progress", "block", "unblock", "decompose", "handoff", "review_request", "done"]);
type Admitted = TaskObservation & { ms: number; auth: boolean };

/** Fold observations of ONE task into its (advisory) view; the result does not depend on delivery order or on clock skew
 *  between hosts for claim generations.
 *  1. Admit: invalid metadata, an unparseable ts and (by default) unverified senders are ignored BEFORE dedupe, so an
 *     invalid or unverified copy never hides the genuine one; duplicates are keyed on (envelope id, signing host key).
 *  2. A sender reusing a seq with a different payload is a conflict and the later copy is ignored.
 *  3. Pass 1, generations: the authority's applied claims, decompositions and releases, in each authority sender's seq
 *     order. Claims set the holder and epoch; an applied decompose may advance it once. Older epochs are stale.
 *  4. Pass 2, everything else: per sender in seq order, senders interleaved by envelope ts. Holder-side events (progress,
 *     block, unblock, release, decompose, handoff, review_request, done) count only from the authority or the confirmed
 *     holder, under the current epoch, sent before the holder's lease lapsed. An older epoch is stale; a newer one is
 *     parked as a conflict. The holder's own release is recorded as release_reported, never clears the holder.
 *     A non-authority applied claim naming its sender goes to reported only. A verdict counts from anyone verified except
 *     the holder (an author never reviews its own task); CLEO's author check stays authoritative. */
export function reduceTaskEvents(task: string, observations: readonly TaskObservation[], o: ReduceOptions = {}): TaskView {
  const v = emptyView(task);
  const now = o.now ?? Date.now();
  const isAuth = (a: TaskActor) => a.verified && (o.isAuthority?.(a) ?? false);
  const ignore = (x: { id: string }, reason: string) => { v.ignored.push({ id: x.id, reason }); };

  // 1. admit (validity first, then dedupe), in a fixed order so which copy is kept never depends on delivery order
  const input = observations.filter((x) => isPlain(x?.task) && x.task.task === task)
    .sort((a, b) => cmpStr(String(a.id), String(b.id)) || cmpStr(String(a.ts), String(b.ts)) || cmpStr(String(a.actor?.address), String(b.actor?.address)));
  const seen = new Set<string>();
  const admitted: Admitted[] = [];
  for (const x of input) {
    if (checkTaskMeta(x.task)) { ignore(x, "invalid task metadata"); continue; }
    const ms = typeof x.ts === "string" ? Date.parse(x.ts) : NaN;
    if (!Number.isFinite(ms)) { ignore(x, "invalid envelope ts"); continue; }
    if (!x.actor.verified && !o.allowUnverified) { ignore(x, "sender not verified"); continue; }
    const key = x.id + "|" + (x.actor.host_key ?? "-");
    if (seen.has(key)) continue;
    seen.add(key);
    admitted.push({ ...x, ms, auth: isAuth(x.actor) });
  }

  // 2. one message per (sender, seq)
  admitted.sort((a, b) => cmpStr(a.actor.address, b.actor.address) || a.task.seq - b.task.seq || a.ms - b.ms || cmpStr(a.id, b.id));
  const unique: Admitted[] = [];
  for (const x of admitted) {
    const prev = unique[unique.length - 1];
    if (prev && prev.actor.address === x.actor.address && prev.task.seq === x.task.seq) {
      if (canonicalJson(prev.task) !== canonicalJson(x.task)) v.conflicts.push(x.actor.address + " reused seq " + x.task.seq + " with a different payload (" + x.id + ")");
      ignore(x, "duplicate seq");
      continue;
    }
    unique.push(x);
  }

  const answers: { op: TaskOp; ref: string | null; by: string | null; ms: number }[] = [];
  const answer = (x: Admitted, by: string | null) => answers.push({ op: x.task.op, ref: x.reply_to ?? null, by, ms: x.ms });

  // 3. pass 1: authority claims, decompositions and releases (unique is already in (sender, seq) order)
  const isGeneration = (x: Admitted) => x.auth && x.task.stage === "applied" && (x.task.op === "claim" || x.task.op === "decompose" || x.task.op === "release");
  for (const x of unique.filter(isGeneration)) {
    const t = x.task;
    if (t.op === "claim") {
      const holder = t.holder!, epoch = t.epoch!;
      if (v.epoch !== null && epoch < v.epoch) { ignore(x, "stale epoch " + epoch + " < " + v.epoch); continue; }
      if (v.epoch === epoch && v.holder && v.holder.agent !== holder.agent) {
        v.conflicts.push("epoch " + epoch + " claimed by both " + v.holder.agent + " and " + holder.agent);
        ignore(x, "conflicting claim at the same epoch");
        continue;
      }
      v.holder = { agent: holder.agent, session: holder.session ?? null, epoch, lease_expires_at: t.lease_expires_at ?? null, confirmed: true, lease_lapsed: false };
      v.epoch = epoch;
      v.release_reported = null;
      answer(x, holder.agent);
    } else if (t.op === "decompose") {
      if (t.epoch !== undefined && v.epoch !== null && t.epoch < v.epoch) { ignore(x, "stale epoch " + t.epoch + " < " + v.epoch); continue; }
      if (t.epoch !== undefined && (v.epoch === null || t.epoch > v.epoch + 1)) {
        v.conflicts.push("authority decompose at epoch " + t.epoch + " ahead of the claim epoch " + v.epoch + " (" + x.id + ")");
        ignore(x, "decompose epoch ahead of the confirmed claim");
        continue;
      }
      if (t.epoch !== undefined && v.epoch !== null && t.epoch === v.epoch + 1) v.epoch = t.epoch;
      for (const c of t.child_ids ?? []) if (!v.child_ids.includes(c)) v.child_ids.push(c);
      answer(x, x.actor.address);
    } else {
      if (t.epoch !== undefined && v.epoch !== null && t.epoch < v.epoch) { ignore(x, "stale epoch " + t.epoch + " < " + v.epoch); continue; }
      if (t.epoch !== undefined && (v.epoch === null || t.epoch > v.epoch)) {
        v.conflicts.push("authority release at epoch " + t.epoch + " ahead of the claim epoch " + v.epoch + " (" + x.id + ")");
        ignore(x, "release epoch ahead of the confirmed claim");
        continue;
      }
      v.holder = null;
      answer(x, null);
    }
  }

  // 4. pass 2: per sender in seq order, senders interleaved by ts
  const queues = new Map<string, Admitted[]>();
  for (const x of unique) if (!isGeneration(x)) {
    const q = queues.get(x.actor.address);
    if (q) q.push(x); else queues.set(x.actor.address, [x]);
  }
  const heads = [...queues.values()];
  const pending: { id: string; op: TaskOp; by: string; expires_at: string | null; ms: number }[] = [];
  for (;;) {
    let best = -1;
    for (let i = 0; i < heads.length; i++) {
      if (!heads[i].length) continue;
      const a = heads[i][0], b = best < 0 ? null : heads[best][0];
      if (!b || a.ms - b.ms < 0 || (a.ms === b.ms && (cmpStr(a.actor.address, b.actor.address) || cmpStr(a.id, b.id)) < 0)) best = i;
    }
    if (best < 0) break;
    const x = heads[best].shift()!;
    const t = x.task, auth = x.auth, sender = x.actor.address;
    if (t.stage === "intent") {
      const far = checkIntentHorizon(t, x.ts);
      if (far) { ignore(x, far); continue; }
      if (Date.parse(t.expires_at!) > now) pending.push({ id: x.id, op: t.op, by: sender, expires_at: t.expires_at ?? null, ms: x.ms });
      continue;
    }
    if (t.stage === "refused") {
      if (!auth) { ignore(x, "refusal not from the task authority"); continue; }
      v.refusals.push({ id: x.id, op: t.op, code: t.code ?? "", holder: t.holder?.agent ?? null });
      answer(x, null);
      continue;
    }
    // applied
    if (t.op === "claim") {
      // an authority claim was handled in pass 1; this is a self-report
      const holder = t.holder!, epoch = t.epoch!;
      if (holder.agent !== sender) { ignore(x, "a claim report names someone other than its sender"); continue; }
      if (v.holder) { ignore(x, "unconfirmed claim report while a confirmed holder exists"); continue; }
      if (v.reported && epoch < v.reported.epoch) { ignore(x, "stale reported epoch " + epoch + " < " + v.reported.epoch); continue; }
      if (v.reported && epoch === v.reported.epoch && v.reported.agent !== holder.agent) {
        v.conflicts.push("epoch " + epoch + " claimed by both " + v.reported.agent + " and " + holder.agent + " (unconfirmed)");
        ignore(x, "conflicting claim report at the same epoch");
        continue;
      }
      v.reported = { agent: holder.agent, session: holder.session ?? null, epoch, lease_expires_at: t.lease_expires_at ?? null };
      continue;
    }
    if (t.op === "verdict") {
      if (v.holder?.agent === sender || v.reported?.agent === sender) { ignore(x, "the holder cannot record a verdict on its own task"); continue; }
      const i = v.verdicts.findIndex((r) => r.pr === t.pr && r.head === t.head && r.ac === t.ac && r.reviewer === sender);
      const row = { pr: t.pr!, head: t.head!, ac: t.ac!, verdict: t.verdict!, reviewer: sender, packet_sha256: t.packet_sha256! };
      if (i >= 0) v.verdicts[i] = row; else v.verdicts.push(row);
      answer(x, sender);
      continue;
    }
    if (!HOLDER_OPS.has(t.op)) continue;
    const fromHolder = v.holder !== null && v.holder.agent === sender;
    if (!auth && !fromHolder) { ignore(x, "not from the holder or the task authority"); continue; }
    if (v.epoch !== null && t.epoch !== undefined && t.epoch < v.epoch) { ignore(x, "stale epoch " + t.epoch + " < " + v.epoch); continue; }
    if (t.epoch !== undefined && (v.epoch === null || t.epoch > v.epoch)) {
      v.conflicts.push(sender + " acted under epoch " + t.epoch + " ahead of the confirmed claim epoch " + v.epoch + " (" + x.id + ")");
      ignore(x, "epoch ahead of the confirmed claim (parked)");
      continue;
    }
    if (!auth) {
      if (t.epoch === undefined) { ignore(x, "holder event without an epoch while the claim has one"); continue; }
      const lease = v.holder!.lease_expires_at;
      if (lease !== null && x.ms > Date.parse(lease)) { ignore(x, "holder event after the lease lapsed"); continue; }
    }
    answer(x, sender);
    switch (t.op) {
      case "release": v.release_reported = { by: sender, epoch: t.epoch ?? null, at: x.ts }; break; // authority releases are pass 1
      case "progress": if (t.state) v.state = t.state; if (t.pct !== undefined) v.pct = t.pct; break;
      case "block": v.blocked = { by: t.blocked_by ?? [], needs: t.needs ?? null, since: x.ts }; break;
      case "unblock": v.blocked = null; break;
      case "decompose": for (const c of t.child_ids ?? []) if (!v.child_ids.includes(c)) v.child_ids.push(c); break;
      case "handoff": v.handoffs.push({ to: t.to!, by: sender, at: x.ts }); break;
      case "review_request": v.reviews.push({ pr: t.pr!, head: t.head!, acs: [...t.acs!], reviewer: t.reviewer ?? null, by: sender }); break;
      case "done": v.done = { confirmed: auth, by: sender, pr: t.pr ?? null, commit: t.commit ?? null }; break;
    }
  }
  if (v.holder) v.holder.lease_lapsed = v.holder.lease_expires_at !== null && Date.parse(v.holder.lease_expires_at) <= now;
  v.pending = pending
    .filter((p) => !answers.some((a) => a.op === p.op && (a.ref === p.id || (a.ref === null && a.by === p.by && a.ms >= p.ms))))
    .map(({ ms: _ms, ...p }) => p);
  return v;
}
