// T929: MBXRPC1, the CLI's mailbox verbs served by the daemon on its control socket (<home>/mcp.sock), so CLEO skips a node start
// (130-400 ms) per call. Each request is one line, `MBXRPC1 <base64 JSON>\n`, answered by one `<base64 JSON>\n` line with its id.
// T935: a connection carries any number of requests; answers come as each finishes (match them by id), and the daemon ends the
// connection once the caller has ended its side and every answer is written. A one-request connection works as before.
// Request {v:1, id, verb, args, deadline_ms}; answer {v:1, id, ok:true, data} or {v:1, id, ok:false, error:{code, message, outcome, fix?}}.
// data is the CLI's --json data for the same flags (cli-ops.ts: both call the same bodies). The caller is the socket's peer process,
// read from its peer credentials (the kernel's LOCAL_PEERPID on macOS, else lsof: mcp-relay.ts peerPid), never from the request;
// the lease checks are the CLI's own for that pid (withCaller).
// T935: the peer lookup runs once per connection, and that pid binds to the connection only. Every request still reads the peer fresh (alive,
// at the birth the connection's first request saw) and reads every pid its lease checks visit fresh (proc.ts ProcView).
// The verbs run on one worker thread with its own store connection, like a CLI process: a busy store or a slow ps never blocks the
// daemon's event loop, and the deadline is enforced here, on the daemon's thread.
import { statSync } from "node:fs";
import { dirname, extname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getAsset, isSea } from "node:sea";
import { Worker } from "node:worker_threads";
import { agentsLines, identityRequest, identityReceiptJson, inboxJson, leadRefusalCode, sendJson, statusHudJson } from "./cli-ops.ts";
import { resolveIdentityControlReceipt } from "./identity-control.ts";
import { withCliIdentity } from "./cli-identity.ts";
import { readMessage, sendMessage, type ReadMode } from "./core.ts";
import { canonical, sha256 } from "./crypto.ts";
import { KINDS, MAX_BODY, type Envelope } from "./envelope.ts";
import { withCaller } from "./identity-leases.ts";
import { listIdentityStatus } from "./identity-status.ts";
import { assertUrgent, depthWarning, mailRelay, observeMailRead, replyTarget } from "./mcp.ts";
import { didWarning, idempotencyKvKey, type MbxNode } from "./node.ts";
import { ancestors, ProcView, readProcsFreshAsync, recordedStartEpochMs, withProcView } from "./proc.ts";
import { projectOf } from "./registry.ts";
import type { ProjectBacklog } from "./project-backlog.ts";
import { monoMs, rpcStagesOn, stage, stagesStart, stagesTake } from "./rpc-stages.ts";
import { sessionJoin } from "./session-join.ts";
import { taintSendWarning } from "./session-taint.ts";
import { busyTimeoutMs, isStoreBusy } from "./store.ts";
import { version } from "./version.ts";

/** Socket methods in discovery order. Append new methods without reordering older ones. */
export const RPC_VERBS = ["version", "send", "inbox", "status", "identity.list", "identity.claim", "identity.release", "identity.result", "agents", "search.tasks", "rpc.methods", "task.threads", "session.join", "read", "reply", "ack"] as const;
export type RpcVerb = typeof RPC_VERBS[number];
/** T1068: the request protocol (`v`), its additive revision (T935: 1 = many requests per connection; 2 = rpc.methods), and each
 *  method's version, bumped when its args or data change incompatibly. A client checks rpc.methods to refuse cleanly.
 *  Revision 3 adds task.threads, 4 adds session.join, 5 scopes send by project, 6 adds read, reply, ack, status schemas and new_mailbox.
 *  Revision 7 (send version 4, T1162) adds send's mailbox_lifetime, mailbox_role and mailbox_task, and lists every method's
 *  arguments in rpc.methods, so a client sees an optional argument before it uses it. */
export const RPC_PROTOCOL = 1, RPC_REVISION = 7;
/** Versions advertised by rpc.methods for clients negotiating individual methods. */
export const RPC_METHOD_VERSIONS: Record<RpcVerb, number> = {
  version: 1, send: 4, inbox: 1, status: 2, "identity.list": 1, "identity.claim": 1, "identity.release": 1, "identity.result": 1, agents: 1, "search.tasks": 1, "rpc.methods": 1, "task.threads": 1, "session.join": 1,
  read: 1, reply: 1, ack: 1,
};
/** deadline_ms is capped here (and defaults to 3 s, CLEO's CLI timeout); the control socket's 10 s idle timeout stays above it. */
export const RPC_DEADLINE_MAX_MS = 8_000, RPC_DEADLINE_DEFAULT_MS = 3_000;
/** Every answer leaves the daemon RPC_ANSWER_MARGIN_MS before the caller's deadline, so a client timing out at deadline_ms has it.
 *  The worker's store waits end RPC_BUSY_MARGIN_MS before the deadline, so a held store answers E_BUSY (nothing written) before
 *  the daemon's own deadline answer could. */
const RPC_ANSWER_MARGIN_MS = 20, RPC_BUSY_MARGIN_MS = 250;
/** T935: requests one connection runs at once (reading pauses at the cap), and how long an MBXRPC1 connection may sit idle. */
export const RPC_INFLIGHT_MAX = 16, RPC_IDLE_MS = 5 * 60_000;
/** T1003: how long a backlog call waits for the RPC worker to start (module load and store open) before its own deadline begins. */
export const RPC_WORKER_START_MS = 10_000;
export type RpcOutcome = "none" | "unknown" | "committed";
export type RpcId = string | number | null;
/** details (T1024): machine-readable facts beside the fix text, e.g. receipt_id of a still-pending identity request. */
export type RpcError = { code: string; message: string; outcome: RpcOutcome; fix?: string; details?: { receipt_id: string } };
/** stages (T958): ms per stage, and mono (T966): the line's arrival and the answer's encoding on the host's monotonic clock
 *  (rpc-stages.ts monoMs), only when the daemon runs with MBX_RPC_STAGES=1 (rpc-stages.ts). */
export type RpcResponse = ({ v: 1; id: RpcId; ok: true; data: unknown } | { v: 1; id: RpcId; ok: false; error: RpcError }) & { stages?: Record<string, number>; mono?: { in: number; out: number } };
export interface RpcRequest { v: 1; id: RpcId; verb: RpcVerb; args: Record<string, unknown>; deadline_ms: number }
// T994: only an in-process MCP session can submit its lease. Never add this job to the socket verbs.
export type WorkerJob = RpcRequest | { id: null; verb: "mcp.backlog"; deadline_ms: number; agent: string; token: string; project: string };
const writes = (req: WorkerJob) => req.verb !== "mcp.backlog" && WRITE_VERBS.has(req.verb);

type ArgType = "string" | "boolean" | "int" | "list";
const SELECT = { as: "string", cli: "string", session: "string" } as const;
/** Each verb's flags by snake_case name. Anything else is refused before anything runs. */
const ARGS: Record<RpcVerb, Record<string, ArgType>> = {
  version: {},
  "rpc.methods": {},
  send: { ...SELECT, to: "list", project: "string", new_mailbox: "boolean", mailbox_lifetime: "string", mailbox_role: "string", mailbox_task: "string", subject: "string", kind: "string", reply_to: "string", needs_reply: "boolean", body: "string", idempotency_key: "string" },
  inbox: { ...SELECT, all: "boolean", newest: "boolean", since: "string", limit: "int", needs_reply: "boolean", from: "string" },
  read: { ...SELECT, id: "string", mode: "string" },
  reply: { ...SELECT, id: "string", body: "string", kind: "string", needs_reply: "boolean", urgent: "boolean", idempotency_key: "string" },
  // An implicit office ack stays on that copy across retries. Use personal: true for a later personal copy.
  ack: { ...SELECT, id: "string", ids: "list", note: "string", did: "string", project: "string", personal: "boolean" },
  status: { cli: "string", session: "string", schema: "string" },
  "identity.list": { project: "string", all: "boolean", release_for: "string" },
  "identity.claim": { name: "string", cli: "string", session: "string", wait_ms: "int", expected_epoch: "int" },
  "identity.release": { cli: "string", session: "string", wait_ms: "int", expected_epoch: "int", expected_generation: "string", request_id: "string" },
  "identity.result": { request_id: "string" },
  agents: {},
  "search.tasks": { ...SELECT, tasks: "list", project: "string" },
  "task.threads": { ...SELECT, task: "string", project: "string", limit: "int", cursor: "string" },
  "session.join": { harness_session_id: "string", cleo_session_id: "string", cli: "string" },
};
/** A lost answer after dispatch can hide a commit. Even read records exposure and can auto-ack. */
export const WRITE_VERBS = new Set<RpcVerb>(["send", "identity.claim", "identity.release", "session.join", "read", "reply", "ack"]);
/** Verbs that act for the caller: they need its pid. The rest read the store as any process of this user can. */
const CALLER_VERBS = new Set<RpcVerb>([...WRITE_VERBS, "inbox", "status", "search.tasks", "task.threads"]);
const retryFix = (verb: WorkerJob["verb"]) => verb === "send" || verb === "reply"
  ? "retry with the same idempotency_key: a committed message answers with its original id"
  : verb === "ack" ? "retry with the same message ids and action" : undefined;

/** T966: an answer the RPC worker already serialized (its JSON text, stages apart), so the hop moves one string, not the answer's
 *  object graph (an inbox page of 500 rows cost about 0.8 ms to clone). The line is byte for byte what encoding the object gives. */
export type RpcEncoded = { json: string; stages?: Record<string, number> };
export type RpcAnswer = RpcResponse | RpcEncoded;
const isEncoded = (r: RpcAnswer): r is RpcEncoded => typeof (r as RpcEncoded).json === "string" && !("v" in r);
/** The worker's side: the answer's JSON without stages, which travel apart so the daemon can add its own (stages mode only). */
export function encodeOnWorker(r: RpcResponse): RpcEncoded {
  const { stages, ...rest } = r;
  return stages ? { json: JSON.stringify(rest), stages } : { json: JSON.stringify(rest) };
}
export const encodeAnswer = (r: RpcAnswer, mono?: { in: number; out: number }) => {
  if (!isEncoded(r)) return `${Buffer.from(JSON.stringify(mono ? { ...r, mono } : r), "utf8").toString("base64")}\n`;
  const extra = (r.stages ? `,"stages":${JSON.stringify(r.stages)}` : "") + (mono ? `,"mono":${JSON.stringify(mono)}` : "");
  return `${Buffer.from(extra ? `${r.json.slice(0, -1)}${extra}}` : r.json, "utf8").toString("base64")}\n`;
};
const failure = (id: RpcId, code: string, message: string, outcome: RpcOutcome = "none", fix?: string, details?: RpcError["details"]): RpcResponse =>
  ({ v: 1, id, ok: false, error: { code, message, outcome, ...(fix ? { fix } : {}), ...(details ? { details } : {}) } });
const bad = (code: string, message: string, id: RpcId = null) => Object.assign(new Error(message), { rpc: failure(id, code, message) });

/** Parse one MBXRPC1 line. Throws { rpc } (a ready answer, outcome none) for anything malformed, unknown or out of range. */
export function parseRpcLine(line: string): RpcRequest {
  const parts = line.trim().split(" ");
  if (parts.length !== 2 || parts[0] !== "MBXRPC1" || !/^[A-Za-z0-9+/]+={0,2}$/.test(parts[1] ?? "")) throw bad("E_RPC_MALFORMED", "expected `MBXRPC1 <base64 JSON>`");
  let req: unknown;
  try { req = JSON.parse(Buffer.from(parts[1]!, "base64").toString("utf8")); } catch { throw bad("E_RPC_MALFORMED", "the request is not base64 JSON"); }
  if (!req || typeof req !== "object" || Array.isArray(req)) throw bad("E_RPC_MALFORMED", "the request is not a JSON object");
  const r = req as Record<string, unknown>;
  const id = r.id === undefined ? null : r.id;
  if (!(id === null || (typeof id === "string" && id.length <= 128) || (typeof id === "number" && Number.isFinite(id)))) throw bad("E_RPC_MALFORMED", "id must be a string of at most 128 characters, a number or null");
  const rid = id as RpcId;
  if (r.v !== 1) throw bad("E_RPC_VERSION", `unsupported request version ${JSON.stringify(r.v)}; this daemon speaks rpc [1]`, rid);
  if (typeof r.verb !== "string" || !(RPC_VERBS as readonly string[]).includes(r.verb)) {
    const msg = `unknown method ${JSON.stringify(r.verb)}; this daemon is agentmbx ${version()} (rpc ${RPC_PROTOCOL} revision ${RPC_REVISION}) and serves: ${RPC_VERBS.join(", ")}`;
    throw Object.assign(new Error(msg), { rpc: failure(rid, "E_RPC_METHOD", msg, "none", "upgrade agentmbx, or call rpc.methods for what this daemon serves") });
  }
  const verb = r.verb as RpcVerb, args = r.args === undefined ? {} : r.args;
  if (!args || typeof args !== "object" || Array.isArray(args)) throw bad("E_RPC_ARGS", "args must be a JSON object", rid);
  for (const [k, v] of Object.entries(args)) {
    const t = ARGS[verb][k];
    if (!t) throw bad("E_RPC_ARGS", `${verb} has no ${JSON.stringify(k)} argument; arguments: ${Object.keys(ARGS[verb]).join(", ") || "none"}`, rid);
    const ok = t === "list" ? typeof v === "string" || (Array.isArray(v) && v.every(x => typeof x === "string"))
      : t === "int" ? Number.isSafeInteger(v) : typeof v === t;
    if (!ok) throw bad("E_RPC_ARGS", `${verb} ${k} must be ${t === "int" ? "an integer" : t === "list" ? "a string or an array of strings" : `a ${t}`}`, rid);
  }
  const d = r.deadline_ms === undefined ? RPC_DEADLINE_DEFAULT_MS : r.deadline_ms;
  if (!Number.isSafeInteger(d) || (d as number) < 1) throw bad("E_RPC_ARGS", "deadline_ms must be a positive integer", rid);
  return { v: 1, id: rid, verb, args: args as Record<string, unknown>, deadline_ms: Math.min(d as number, RPC_DEADLINE_MAX_MS) };
}

const list = (v: unknown) => Array.isArray(v) ? v.join(",") : v as string | undefined;
const usage = (msg: string): never => { throw Object.assign(new Error(msg), { code: "USAGE_ERROR" }); };
const replyBinding = (id: string) => `rpc-reply:${id}`;
const messageId = (id?: string) => id && id.length >= 6 ? id : usage("expected a message id or prefix of at least 6 characters");

/** Test seam: runs after a verb's body succeeded (after any commit), before the answer; a throw there is a post-commit failure. */
export const rpcSeams: { afterVerb: ((req: RpcRequest) => void | Promise<void>) | null } = { afterVerb: null };

/** T935: what one connection has proven about its peer: the birth read on the daemon thread when lsof answered (bound with the pid),
 *  and the pids its last request looked up, read up front by the next one. `lost` is set when the pid is gone or reborn. */
export interface PeerBinding { start: string; wanted: number[]; lost?: boolean }
const WANTED_MAX = 16;

/** Run one parsed request for the caller `pid` against `node`. Called on the RPC worker (or inline when no worker file ships). */
export async function runRpcVerb(node: MbxNode, req: RpcRequest, pid: number, deadlineAt: number, peer?: PeerBinding): Promise<RpcResponse> {
  stagesStart();
  const r = await runPeerVerb(node, req, pid, deadlineAt, peer), stages = stagesTake();
  return stages ? { ...r, stages } : r;
}

async function runPeerVerb(node: MbxNode, req: RpcRequest, pid: number, deadlineAt: number, peer?: PeerBinding): Promise<RpcResponse> {
  if (!pid) return runVerb(node, req, pid, deadlineAt);
  if (!peer?.start) return failure(req.id, "E_RPC_PEER", "the calling process has no proven birth; nothing ran", "none", "retry");
  // The request's own fresh read of the peer and of every pid the connection's last request visited, in parallel. Every read
  // gets only the time left before the answer margin.
  const view = new ProcView(deadlineAt - RPC_ANSWER_MARGIN_MS);
  await view.prefetch([pid, ...peer.wanted]);
  stage("worker: peer re-read (ps)");
  if (Date.now() >= deadlineAt - RPC_ANSWER_MARGIN_MS) return failure(req.id, "E_DEADLINE", `the calling process could not be read within the ${req.deadline_ms} ms deadline; nothing ran`, "none", "retry with a longer deadline_ms");
  const p = view.lookup(pid);
  if (p === null) return failure(req.id, "E_RPC_PEER", "the calling process's evidence could not be read; nothing ran", "none", "retry");
  if (p === "gone" || p.start !== peer.start) {
    peer.lost = true;
    return failure(req.id, "E_RPC_PEER", "the calling process is not the one this connection was proven for; nothing ran", "none", "retry on a new connection");
  }
  try { return await withProcView(view, () => runVerb(node, req, pid, deadlineAt)); }
  finally { peer.wanted = [...view.asked].filter((x) => x !== pid).slice(0, WANTED_MAX); }
}

async function runVerb(node: MbxNode, req: RpcRequest, pid: number, deadlineAt: number): Promise<RpcResponse> {
  const a = req.args as Record<string, string | boolean | number | string[] | undefined>, s = (k: string) => a[k] as string | undefined;
  const selection = { as: s("as"), cli: s("cli"), session: s("session") };
  let completed = false;
  // Store waits end RPC_BUSY_MARGIN_MS before the deadline, so a held store answers E_BUSY before the daemon's deadline answer.
  const left = () => Math.max(1, deadlineAt - Date.now() - RPC_BUSY_MARGIN_MS);
  // The busy waits are bounded by the caller's deadline, never the store's 5 s default.
  node.store.setBusyTimeout(Math.min(left(), busyTimeoutMs()));
  try {
    const data = await withCaller({ pid, invoker: pid, env: {} }, async (): Promise<unknown> => {
      switch (req.verb) {
        case "version": return versionData();
        case "rpc.methods": return methodsData();
        case "send": {
          const sent = sendMessage(node, { to: list(a.to) ?? "", project: s("project"), subject: s("subject"), body: s("body") ?? "", kind: s("kind") as Envelope["kind"] | undefined,
            replyTo: s("reply_to"), needsReply: !!a.needs_reply, newMailbox: !!a.new_mailbox, mailbox: { lifetime: s("mailbox_lifetime"), role: s("mailbox_role"), task: s("mailbox_task") }, refs: [], idempotencyKey: s("idempotency_key"), ...selection,
            // The CLI's lease-free fallback: --as, else the agent of a session up the caller's process tree.
            fallbackSender: () => s("as") ?? node.callerAgent([pid, ...ancestors(pid)])?.agent ?? usage("--as <agent> is required (or run this from inside an agent session with mbx set up)"),
            busyDeadlineMs: left() });
          if (sent.duplicate && node.store.get(replyBinding(sent.id))) usage("idempotency_key already used for reply");
          return sendJson(sent);
        }
        case "inbox": return withCliIdentity(node, { ...selection, readOnly: true }, (me) => inboxJson(node, me,
          { all: !!a.all, newest: !!a.newest, since: s("since"), limit: a.limit === undefined ? undefined : String(a.limit), needsReply: !!a.needs_reply, from: s("from") }));
        case "read": {
          // Never serialize the core's raw message alongside a restricted view or outside the policy frame.
          const { id, text, view } = readMessage(node, messageId(s("id")), { ...selection, mode: s("mode") as ReadMode | undefined });
          return { id, text, view };
        }
        case "reply": {
          const id = messageId(s("id")), key = s("idempotency_key") ?? usage("reply requires idempotency_key");
          if (!key || key.length > 100) usage("idempotency_key must be 1-100 characters");
          const body = s("body") ?? "", kind = (s("kind") ?? "reply") as Envelope["kind"];
          if (!KINDS.includes(kind)) usage(`reply kind must be one of ${KINDS.join("|")}`);
          if (!body.trim() || Buffer.byteLength(body) > MAX_BODY) usage(`reply requires a nonblank body of at most ${MAX_BODY} bytes`);
          return node.withAudience(() => withCliIdentity(node, selection, (me, scope) => {
            const { m, to, fit, ownNote } = replyTarget(node, me, id);
            // Only RPC rejects a reused key with a different request. CLI and MCP retain their shared duplicate rule.
            const request = sha256(canonical(["reply", m.id, to, body, kind, !!a.urgent, !!a.needs_reply]));
            const previous = node.store.get(idempotencyKvKey(me, key));
            if (previous) {
              if (node.store.get(replyBinding(previous)) !== request) usage("idempotency_key already used for another message");
              return { id: previous, thread: m.thread, reply_to: m.id, duplicate: true };
            }
            assertUrgent(!!a.urgent, kind, to);
            const taint = observeMailRead(node, m, me, scope, "full", true);
            const relay = mailRelay(node, me, scope, to);
            const sent = node.send({ from: me, to, hop: relay.hop, subject: fit.subject, body, kind, reply_to: m.id, thread: m.thread,
              ...(taint ? { origin: "external" as const, external_since: new Date(taint.root).toISOString() } : {}),
              needs_reply: !!a.needs_reply, urgent: !!a.urgent, refs: [] }, undefined, undefined, undefined,
              { cli: scope.cli, session_id: scope.session_id }, { key });
            // The held lease commits the message, sender key and request hash together.
            node.store.set(replyBinding(sent.envelope.id), request);
            sent.warnings.push(...depthWarning(sent.envelope), ...relay.warnings);
            if (taint) sent.warnings.push(taintSendWarning(taint));
            return { id: sent.envelope.id, thread: m.thread, reply_to: m.id, to, local: sent.local, remote: sent.remote, provenance: sent.provenance,
              warnings: [...(fit.warning ? [fit.warning] : []), ...(ownNote ? [ownNote] : []), ...sent.warnings] };
          }));
        }
        case "ack": {
          if (a.id !== undefined && a.ids !== undefined) usage("ack takes either id or ids");
          const ids = Array.isArray(a.ids) ? a.ids : [s("ids") ?? s("id")];
          const note = s("note"), did = s("did"), project = s("project");
          if (a.personal && project !== undefined) usage("ack takes either personal or project");
          if (!ids.length || ids.length > 50 || (note && note.length > 500) || (did && did.length > 10_000)
            || (project !== undefined && (!project || project.length > 200))) usage("invalid ack ids, note, did or project");
          return withCliIdentity(node, selection, (me) => ({
            acked: ids.map((id) => node.ack(messageId(id), me, note ?? null, did, { project, personal: !!a.personal, pinOffice: true })), warning: didWarning(did),
          }));
        }
        case "status": return statusHudJson(node, s("cli"), s("session"), s("schema"));
        case "identity.list": {
          const project = s("project");
          if (project !== undefined && !isAbsolute(project)) usage("--project must be an absolute folder over RPC (the daemon's folder is not the caller's)");
          return listIdentityStatus(node.home, { project: project ? projectOf(project) : undefined, includeRetired: !!a.all, current: true, releaseFor: s("release_for") });
        }
        case "identity.result": {
          const id = s("request_id") ?? usage("identity.result requires request_id");
          const receipt = resolveIdentityControlReceipt(node.home, id);
          return receipt ? identityReceiptJson(receipt).json : { id, status: "missing" };
        }
        case "identity.claim": case "identity.release": {
          const cli = s("cli") ?? usage("identity commands require --cli and --session"), session = s("session") ?? usage("identity commands require --cli and --session");
          const wait = Math.min(a.wait_ms === undefined ? 5000 : a.wait_ms as number, Math.max(0, left() - 50));
          const r = await identityRequest(node, req.verb === "identity.claim" ? "claim" : "release", cli, session, s("name"), wait,
            { expectedEpoch: a.expected_epoch as number | undefined, expectedGeneration: s("expected_generation"), requestId: s("request_id") });
          if (r.exitCode === 75) throw Object.assign(new Error(`identity request ${r.receipt.id} is still pending; do not resubmit`), { code: "IDENTITY_PENDING", outcome: "unknown", fix: `agentmbx identity result ${r.receipt.id} --json`, details: { receipt_id: r.receipt.id } });
          // T1024: a seat refusal (LEAD_EPOCH_STALE, ...) keeps its own code, as over MCP and in the CLI receipt's error_code.
          if (r.exitCode) throw Object.assign(new Error(r.receipt.error ?? "identity request failed"), { code: leadRefusalCode(r.receipt.error) ?? "IDENTITY_REQUEST_FAILED", outcome: "none", fix: `agentmbx identity result ${r.receipt.id} --json` });
          return r.json;
        }
        case "agents": return agentsLines(node).map((l) => `${l}\n`).join("");
        case "search.tasks": {
          const tasks = list(a.tasks) ?? usage("search.tasks needs tasks"), project = s("project") ?? usage("use search --tasks T123,T456 --project <folder-or-key> --json without a query or limit");
          return withCliIdentity(node, { ...selection, readOnly: true }, (me) => node.searchTasks(tasks.split(","), me, project));
        }
        // T1067: the same proven caller and visibility as search.tasks; project is optional here.
        case "task.threads": return withCliIdentity(node, { ...selection, readOnly: true },
          (me) => node.taskThreads(s("task") ?? usage("task.threads needs task"), me, { project: s("project"), limit: a.limit as number | undefined, cursor: s("cursor") }));
        // T1065: confirms the proven caller's harness session's mailbox and records its CLEO session id; claims nothing.
        case "session.join": return sessionJoin(node, s("cli") ?? usage("session.join needs cli"), s("harness_session_id") ?? usage("session.join needs harness_session_id"),
          s("cleo_session_id") ?? usage("session.join needs cleo_session_id"));
      }
    });
    completed = true;
    await rpcSeams.afterVerb?.(req);
    stage("worker: answer");
    return { v: 1, id: req.id, ok: true, data };
  } catch (e) {
    // These verbs return only after their lease transaction commits. Never infer that from a caller-supplied name.
    if (completed && (req.verb === "reply" || req.verb === "ack" || req.verb === "read"))
      return failure(req.id, "E_RPC_WORKER", String(e), "committed", retryFix(req.verb));
    return failure(req.id, ...errorOf(node, req, e));
  } finally {
    try { node.store.setBusyTimeout(busyTimeoutMs()); } catch { /* a closed store keeps its error */ }
  }
}

/** rpc_revision (additive, see RPC_REVISION). Version 1 requests and answers are unchanged. */
const versionData = () => ({ agentmbx: version(), rpc: [RPC_PROTOCOL], rpc_revision: RPC_REVISION, verbs: [...RPC_VERBS] });
/** T1068: the method list. Static, like version: no caller, lease or store read. */
const methodsData = () => ({ agentmbx: version(), rpc: RPC_PROTOCOL, rpc_revision: RPC_REVISION, methods: RPC_VERBS.map((name) => ({ name, version: RPC_METHOD_VERSIONS[name], args: Object.keys(ARGS[name]) })) });

/** code, message, outcome, fix for a failed verb. A refusal or a busy store wrote nothing; any other failure of a write is unknown,
 *  unless the send's idempotency key shows the message committed. */
function errorOf(node: MbxNode, req: RpcRequest, e: unknown): [string, string, RpcOutcome, string?, RpcError["details"]?] {
  const err = e as Error & { code?: string; outcome?: RpcOutcome; fix?: string; id?: string; details?: RpcError["details"] };
  // T939: a busy store after the send committed (the error carries its id) must not be retried: without a key it would send twice.
  if ((isStoreBusy(err) || err?.code === "STORE_BUSY") && err.outcome === "committed") return ["E_BUSY", err.message, "committed", `message ${err.id} was committed; do not resend it`];
  if (isStoreBusy(err) || err?.code === "STORE_BUSY") return ["E_BUSY", err.message, "none", "retry later; a send with the same idempotency_key is never sent twice"];
  const code = typeof err?.code === "string" ? err.code : "ERROR", message = err instanceof Error ? err.message : String(e);
  if (err?.outcome) return [code, message, err.outcome, err.fix, err.details];
  const refused = code === "USAGE_ERROR" || code === "NOT_FOUND" || code === "NOT_RECIPIENT" || code === "AMBIGUOUS" || code === "EMPTY_BODY" || /^(IDENTITY_|UNKNOWN_RECIPIENT|AMBIGUOUS_RECIPIENT|URGENT_|OWNER_GRANT_|MAILBOX_KIND_)/.test(code);
  if (!WRITE_VERBS.has(req.verb) || refused) return [code, message, "none"];
  const key = req.args.idempotency_key, as = req.args.as;
  if (req.verb === "send" && typeof key === "string" && typeof as === "string") {
    try {
      const id = node.store.get(idempotencyKvKey(as, key));
      return id ? [code, `${message} (message ${id} was committed)`, "committed"] : [code, message, "none"];
    } catch { /* unreadable: unknown */ }
  }
  return [code, message, "unknown", retryFix(req.verb)];
}

/** The daemon side: parse, read the caller from the socket, run on the worker within the deadline, answer one line. */
export function startRpcHost(node: MbxNode, peerPid: (sock: import("node:net").Socket, timeoutMs: number) => Promise<number | null>,
  opts: { inline?: boolean; kernelPeer?: (sock: import("node:net").Socket) => Promise<{ pid: number; bornUs: number } | null> } = {}) {
  const self = fileURLToPath(import.meta.url), file = join(dirname(self), `daemon-rpc-worker${extname(self)}`);
  const embedded = isSea();
  let hasWorker = !opts.inline;
  if (!embedded) try { statSync(file); } catch { hasWorker = false; }
  type Pending = { resolve: (r: RpcAnswer) => void; req: WorkerJob; flag: Int32Array; peer?: PeerBinding };
  let worker: Worker | null = null, seq = 0, waiting = 0;
  let starting: { ready: Promise<void>; timer: NodeJS.Timeout; reject: (e: Error) => void } | null = null;
  let backoff: NodeJS.Timeout | undefined;
  const pending = new Map<number, Pending>();
  const lost = (why: string) => {
    clearTimeout(starting?.timer);
    starting?.reject(Object.assign(new Error(`the RPC worker stopped: ${why}`), { code: "E_RPC_WORKER" }));
    starting = null;
    for (const [k, p] of pending) {
      pending.delete(k);
      // A timed-out worker can still take queued work until terminate() finishes.
      const started = Atomics.compareExchange(p.flag, 0, 0, 2) === 1;
      p.resolve(failure(p.req.id, "E_RPC_WORKER", `the RPC worker stopped: ${why}`, started && writes(p.req) ? "unknown" : "none", retryFix(p.req.verb)));
    }
    worker = null;
  };
  /** The worker's parallel read (daemon-rpc-worker.ts): read here, then wake it with the answers. */
  const answerReads = ({ pids, ms, sab }: { pids: number[]; ms: number; sab: SharedArrayBuffer }) => void readProcsFreshAsync(pids, ms).then((r) => {
    const bytes = Buffer.from(JSON.stringify([...r]), "utf8"), head = new Int32Array(sab, 0, 2);
    if (bytes.length <= sab.byteLength - 8) { new Uint8Array(sab, 8).set(bytes); head[1] = bytes.length; Atomics.store(head, 0, 1); }
    else Atomics.store(head, 0, 2);
    Atomics.notify(head, 0);
  });
  const spawn = () => {
    if (backoff) throw Object.assign(new Error("the RPC worker timed out on startup; retry shortly"), { code: "E_RPC_WORKER" });
    const w = new Worker(embedded ? getAsset("daemon-rpc-worker.cjs", "utf8") : file,
      { eval: embedded, workerData: { home: node.home, host: node.host } });
    w.unref();
    const { promise: ready, resolve, reject } = Promise.withResolvers<void>();
    ready.catch(() => {}); // a stop before anyone waits is not an unhandled rejection
    // One startup deadline per worker, including when a socket request started it before any backlog call.
    const timer = setTimeout(() => {
      if (worker !== w || !starting) return;
      backoff = setTimeout(() => { backoff = undefined; }, 1000);
      backoff.unref();
      lost(`did not start within ${RPC_WORKER_START_MS} ms`);
      void w.terminate();
    }, RPC_WORKER_START_MS);
    starting = { ready, timer, reject };
    w.on("message", (m: { seq: number; res: RpcAnswer; peer: PeerBinding; ps?: { pids: number[]; ms: number; sab: SharedArrayBuffer }; ready?: true }) => {
      if (worker !== w) return;
      if (m.ready) { clearTimeout(timer); starting = null; resolve(); return; }
      if (m.ps) { answerReads(m.ps); return; } const p = pending.get(m.seq); if (p) { pending.delete(m.seq); if (p.peer && m.peer) Object.assign(p.peer, m.peer); p.resolve(m.res); } });
    w.on("error", (e) => { if (worker === w) lost(e.message); });
    w.on("exit", (code) => { if (worker === w) lost(`exit ${code}`); });
    return w;
  };
  const run = async (req: WorkerJob, pid: number, deadlineAt: number, peer?: PeerBinding): Promise<RpcAnswer> => {
    const flag = new Int32Array(new SharedArrayBuffer(4)), id = ++seq;
    if (hasWorker) worker ??= spawn();
    return new Promise((resolve) => {
      // flag: 0 queued, 1 started (the worker won), 2 cancelled here (the worker will skip it). Whoever moves it first decides.
      const timer = setTimeout(() => {
        if (!pending.delete(id)) return;
        if (Atomics.compareExchange(flag, 0, 0, 2) === 0) resolve(failure(req.id, "E_BUSY", `the daemon's RPC worker stayed busy past the ${req.deadline_ms} ms deadline; nothing ran`, "none", "retry later"));
        else resolve(failure(req.id, "E_DEADLINE", `the ${req.verb} did not finish within ${req.deadline_ms} ms`, writes(req) ? "unknown" : "none", retryFix(req.verb)));
      }, Math.max(1, deadlineAt - RPC_ANSWER_MARGIN_MS - Date.now()));
      timer.unref();
      pending.set(id, { req, flag, peer, resolve: (r) => { clearTimeout(timer); resolve(r); } });
      if (worker) { worker.postMessage({ seq: id, req, pid, deadlineAt, flag: flag.buffer, peer }); return; }
      if (req.verb === "mcp.backlog") {
        pending.delete(id);
        clearTimeout(timer);
        return resolve(failure(null, "E_RPC_WORKER", "project backlog worker unavailable"));
      }
      // Inline (no worker module): the verb starts now, under the same deadline answer.
      Atomics.store(flag, 0, 1);
      void runRpcVerb(node, req, pid, deadlineAt, peer).then((r) => { const p = pending.get(id); if (p) { pending.delete(id); p.resolve(r); } });
    });
  };
  /** One connection's caller proof (T935): the peer pid and its birth, bound together on this thread, shared by its requests, and
   *  dropped on close or when a request finds the pid gone or reborn. `wanted` is the prefetch hint from the last request.
   *
   *  Threat model. A proven connection carries the authority of the process lsof found holding it (pid and birth), and nothing
   *  more. If that process passes or leaves its fd to another process, the other one acts with the proven process's authority:
   *  that is delegation, no stronger than the proven process proxying the other's requests itself, which it can always do, so it
   *  is not checked again per request. What must never happen is acting as a DIFFERENT identity: every request re-reads the
   *  bound pid fresh, and once the proven process has exited (gone, a zombie, or the pid reused at another birth) the request is
   *  refused with E_RPC_PEER/none and the binding is dropped. The connection dies with its peer's birth.
   *
   *  T950: where the pid comes from. On macOS the kernel names it first (mcp-relay.ts kernelPeer, /usr/bin/perl on a duplicate of
   *  the fd, no native addon). getsockopt(SOL_LOCAL, LOCAL_PEERPID) gives a candidate: the peer socket's last_pid, which the
   *  client cannot write but which can be stale (a last user that handed the fd to a child and exited, its pid since reborn as
   *  another process). The candidate is taken only when the kernel shows it holding the peer end now, with lsof's own evidence
   *  scoped to that pid: one of its socket fds has the pcb our end is connected to (proc_info PIDFDSOCKETINFO). Its birth is read
   *  after that check and must be before the moment the check began; a process born before then and alive after held that pid
   *  throughout, so it is the process holding the socket. A reborn pid never holds it, so a stale last_pid is refused. A holder
   *  of the fd acts with the authority of the process that passed it, as above. For a delegated socket (SO_DELEGATED) the kernel
   *  can report the delegate's effective pid; marking a socket delegated needs root or an entitlement, and the holder check
   *  decides either way. Not proven (another holder, too many fds, a gone or zombie pid), no
   *  perl, or off macOS: lsof answers as before, and refuses an fd several processes hold. The ps read below must show the same
   *  birth second, else the pid was reborn in between: refused. The kernel read runs once, before any I/O on the connection
   *  (the socket stays paused; the fd duplicate briefly makes it blocking, restored before serving), and only the first proof
   *  uses it: a re-proof asks lsof. T1038: Linux asks its kernel the same way and never runs lsof: SO_PEERCRED (the connecting pid)
   *  is taken only when sock_diag's peer inode is among that pid's /proc fds now and its /proc birth is before that check began
   *  (mcp-relay.ts linuxKernelPeer); a re-proof asks the kernel again. */
  type Proof = { pid: number; start: string };
  type Conn = { proof: Promise<Proof | null> | null; wanted: number[]; kernel?: { pid: number; bornUs: number } | null };
  const newConn = (): Conn => ({ proof: null, wanted: [] });
  /** The peer pid (kernel or lsof), then the birth of the pid it names. A birth after the lookup began is a reused pid: refused. Either failing binds nothing. */
  const prove = async (sock: import("node:net").Socket, budget: number, conn: Conn): Promise<Proof | null> => {
    const k = conn.kernel; conn.kernel = null; // the kernel's answer serves the first proof only
    const began = Date.now(), pid = k ? k.pid : await peerPid(sock, budget).catch(() => null);
    if (!pid) return null;
    const r = (await readProcsFreshAsync([pid], 1000)).get(pid), born = r && r !== "gone" ? recordedStartEpochMs(r.start) : null;
    if (k && (born === null || Math.floor(born / 1000) !== Math.floor(k.bornUs / 1e6))) return null; // the same birth second
    return r && r !== "gone" && born !== null && born <= began ? { pid, start: r.start } : null;
  };
  /** Wait for `p` within the request's budget: "late" past it. */
  const within = async <T>(p: Promise<T>, deadlineAt: number): Promise<T | "late"> => {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<"late">((res) => { timer = setTimeout(() => res("late"), Math.max(1, deadlineAt - RPC_ANSWER_MARGIN_MS - Date.now())); });
    try { return await Promise.race([p, late]); } finally { clearTimeout(timer); }
  };
  /** T958: this thread's stages around the worker's own; the worker round trip less the worker's stages is the hop. */
  const withHopStages = (r: RpcAnswer): RpcAnswer => {
    stage("daemon: worker round trip");
    const mine = stagesTake();
    if (!mine) return r;
    const { "daemon: worker round trip": trip = 0, ...rest } = mine, inner = Object.values(r.stages ?? {}).reduce((x, y) => x + y, 0);
    return { ...r, stages: { ...rest, ...r.stages, "daemon: worker hop": Math.max(0, trip - inner) } };
  };
  const tooLate = (req: RpcRequest) => (failure(req.id, "E_DEADLINE", `the calling process could not be verified within the ${req.deadline_ms} ms deadline; nothing ran`, "none", "retry with a longer deadline_ms"));
  const host = {
    /** One answer line for one MBXRPC1 line from `sock`. Never throws. Without `conn` the line is a connection of its own. */
    async answer(line: string, sock: import("node:net").Socket, conn: Conn = newConn(), inAt = rpcStagesOn ? monoMs() : 0): Promise<string> {
      const at = Date.now();
      // T966: under MBX_RPC_STAGES=1 the answer carries its arrival and encoding marks; otherwise the line is unchanged.
      const answer = (r: RpcAnswer) => encodeAnswer(r, inAt ? { in: inAt, out: monoMs() } : undefined);
      let req: RpcRequest;
      stagesStart();
      try { req = parseRpcLine(line); stage("daemon: parse"); } catch (e) { return answer((e as { rpc?: RpcResponse }).rpc ?? failure(null, "E_RPC_MALFORMED", String(e))); }
      if (req.verb === "version") return answer({ v: 1, id: req.id, ok: true, data: versionData() });
      if (req.verb === "rpc.methods") return answer({ v: 1, id: req.id, ok: true, data: methodsData() });
      // T1003/T1088: the one worker starts with the first request that needs it, so its start overlaps that request's caller proof.
      // A daemon nobody calls holds no worker (its own isolate and store connection, about 27 MB RSS).
      // T1117: a worker that cannot start is this request's answer, never a rejection that leaves the caller waiting.
      if (hasWorker) try { worker ??= spawn(); } catch (e) { return answer(failure(req.id, "E_RPC_WORKER", (e as Error).message, "none")); }
      const deadlineAt = at + req.deadline_ms;
      let pid = 0, peer: PeerBinding | undefined;
      if (CALLER_VERBS.has(req.verb)) {
        // Every wait before dispatch spends the request's own budget: a lookup still running at the deadline answers E_DEADLINE
        // with outcome none, and a lookup that finishes later never dispatches.
        if (!conn.proof) {
          // One proof per connection, shared by its requests. A failed proof is never bound: the next request proves again.
          const l: Promise<Proof | null> = conn.proof = prove(sock, Math.max(1, deadlineAt - RPC_ANSWER_MARGIN_MS - Date.now()), conn);
          void l.then((x) => { if (!x && conn.proof === l) conn.proof = null; });
        }
        const bound = conn.proof;
        const p = await within(bound, deadlineAt);
        stage("daemon: caller proof");
        if (p === "late" || Date.now() >= deadlineAt - RPC_ANSWER_MARGIN_MS) return answer(tooLate(req));
        if (!p) return answer(failure(req.id, "E_RPC_PEER", "the calling process could not be read from the socket's peer credentials; nothing ran", "none", "use the agentmbx CLI"));
        pid = p.pid;
        peer = { start: p.start, wanted: conn.wanted };
        const r = await run(req, pid, deadlineAt, peer).catch((e: Error) => failure(req.id, "E_RPC_WORKER", e.message, "none"));
        if (peer.lost && conn.proof === bound) conn.proof = null; // gone or reborn: prove the socket's peer again
        else conn.wanted = peer.wanted;
        return answer(withHopStages(r));
      }
      try { return answer(await run(req, pid, deadlineAt)); }
      catch (e) { return answer(failure(req.id, "E_RPC_WORKER", (e as Error).message, "none")); }
    },
    /** Local MCP sessions share the RPC worker. No lease token or mailbox selector comes from MCP arguments. */
    async backlog(agent: string, token: string, project: string): Promise<ProjectBacklog> {
      if (pending.size + waiting >= RPC_INFLIGHT_MAX) throw Object.assign(new Error("project backlog worker busy"), { code: "E_BUSY" });
      // T1003: the worker's start has its own bound; the 3000 ms deadline starts once it is ready.
      if (hasWorker) worker ??= spawn();
      if (starting) {
        waiting++;
        try { await starting.ready; } finally { waiting--; }
      }
      if (pending.size >= RPC_INFLIGHT_MAX) throw Object.assign(new Error("project backlog worker busy"), { code: "E_BUSY" });
      const res = await run({ id: null, verb: "mcp.backlog", agent, token, project, deadline_ms: RPC_DEADLINE_DEFAULT_MS },
        process.pid, Date.now() + RPC_DEADLINE_DEFAULT_MS);
      if (isEncoded(res)) throw new Error("unexpected encoded backlog response");
      if (!res.ok) throw Object.assign(new Error(res.error.message), { code: res.error.code });
      return res.data as ProjectBacklog;
    },
    /** Serve the MBXRPC1 connection `c`, whose first bytes (`buf`, holding at least one full line) were already read. Each line is
     *  answered as it finishes, at most RPC_INFLIGHT_MAX at once (reading pauses at the cap and while writes back up); once the
     *  caller has ended its side, or a line was too large, and every answer is written, the connection ends. An MBXRPC1 connection
     *  may idle RPC_IDLE_MS between requests (the control socket's other lines keep their 10 s). */
    serve(c: import("node:net").Socket, buf: string, lineMax: number) {
      const conn = newConn();
      // T950: the kernel's peer first, before any read or write on `c` (see prove): paused until it settles.
      if (opts.kernelPeer) {
        c.pause();
        void opts.kernelPeer(c).catch(() => null).then((k) => {
          conn.kernel = k;
          if (!c.destroyed) serveLines(c, buf, lineMax, conn);
        });
        return;
      }
      serveLines(c, buf, lineMax, conn);
    },
    stop() { const w = worker; clearTimeout(backoff); lost("shutdown"); void w?.terminate(); },
  };
  /** The lines of one MBXRPC1 connection (see serve). */
  function serveLines(c: import("node:net").Socket, buf: string, lineMax: number, conn: Conn): void {
    // The caller may have ended its side already (before or during the kernel lookup): that end was seen.
    let open = 0, ended = c.readableEnded, done = false, draining = false, refused: string | null = null;
    c.setTimeout(RPC_IDLE_MS);
    const finish = () => { if ((ended || refused) && !open && !done) { done = true; if (refused) c.end(refused); else c.end(); } };
    const flow = () => { if (done || refused || ended) return; if (open >= RPC_INFLIGHT_MAX || draining) c.pause(); else c.resume(); };
    const take = () => {
      const inAt = rpcStagesOn ? monoMs() : 0;
      for (let nl = buf.indexOf("\n"); nl >= 0 && open < RPC_INFLIGHT_MAX && !refused; nl = buf.indexOf("\n")) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        open++;
        void host.answer(line, c, conn, inAt).then((out) => {
          open--;
          if (!done && c.writable && !c.write(out) && !draining) { draining = true; c.once("drain", () => { draining = false; flow(); }); }
          take(); finish(); flow();
        });
      }
      if (!refused && buf.indexOf("\n") < 0 && buf.length > lineMax) {
        // Nothing more is read; the answers already running are written first.
        buf = "";
        refused = encodeAnswer(failure(null, "E_RPC_TOO_LARGE", `the request line is over ${lineMax} bytes`));
        c.removeAllListeners("data");
        c.resume();
      }
      flow();
    };
    c.removeAllListeners("data");
    c.on("data", (d) => { buf += d; take(); finish(); });
    c.on("end", () => { ended = true; finish(); });
    c.on("close", () => { done = true; conn.proof = null; });
    take();
  }
  return host;
}
