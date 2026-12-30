// T929: the bodies of the CLI verbs the daemon also serves over MBXRPC1 (daemon-rpc.ts). The CLI and the RPC both call these, so the
// RPC's data is the CLI's --json data by construction, and every lease check is the CLI's own for the process currentCaller() names.
import type { SendResult } from "./core.ts";
import { taskHintFields, type Envelope } from "./envelope.ts";
import { HUD_SCHEMA, hudStatus, hudStatusV2, type HudStatus } from "./hud.ts";
import { findIdentityControl, identityControlReceipt, resolveIdentityControlReceipt, submitIdentityControl, type IdentityControlReceipt } from "./identity-control.ts";
import { currentCaller } from "./identity-leases.ts";
import { adoptAgyConversation, assertOwnAgyConversation } from "./cli-identity.ts";
import type { IdentityTakeoverApproval } from "./identity-takeover.ts";
import { agentDirectoryStates } from "./liveness.ts";
import { addressesHere } from "./nexus-sender.ts";
import { sourceFields, trustLabel, type MbxNode } from "./node.ts";
import { stage } from "./rpc-stages.ts";
import { resolveStatusIdentity } from "./status-identity.ts";
import { STATUS_V2_SCHEMA } from "./status-schema.ts";

const usage = (msg: string): never => { throw Object.assign(new Error(msg), { code: "USAGE_ERROR" }); };

/** `send --json`. */
export function sendJson(r: SendResult): Record<string, unknown> {
  if (r.duplicate) return { id: r.id, thread: r.thread, ref: r.ref, duplicate: true, recipients: [], warnings: r.warnings, ...(r.receipt_token ? { receipt_token: r.receipt_token, receipt_token_reissued: true } : {}) };
  return { id: r.id, thread: r.thread, ref: r.ref, recipients: r.recipients, local: r.local, remote: r.remote, warnings: r.warnings, ...(r.provenance ? { provenance: r.provenance } : {}), ...(r.receipt_token ? { receipt_token: r.receipt_token } : {}) };
}

export interface InboxFlags { all?: boolean; newest?: boolean; since?: string; limit?: string; needsReply?: boolean; from?: string }

/** `inbox --json` for `me` (call inside its lease). */
export function inboxJson(node: MbxNode, me: string, f: InboxFlags): Record<string, unknown>[] {
  const limit = Number(f.limit ?? 500);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) usage("--limit must be between 1 and 500");
  stage("inbox: caller identity and lease checks");
  const rows = node.inbox(me, { all: !!f.all, newest: !!f.newest, since: f.since, limit, needsReply: !!f.needsReply, from: f.from }).map((m) => {
    const e = JSON.parse(m.envelope) as Envelope;
    return { id: m.id, ts: m.ts, from: m.from_addr, to: addressesHere(node, m.from_addr, e.to), subject: m.subject, kind: m.kind, thread: m.thread, reply_to: m.reply_to,
      needs_reply: e.needs_reply, refs: e.refs, state: m.state, trust: trustLabel(m), ...taskHintFields(e.meta?.task_refs), ...sourceFields(m) };
  });
  stage("inbox: shape rows");
  return rows;
}

/** Resolve a HUD snapshot by explicit session or by the invoking process. RPC defaults to v1. */
export function statusHudJson(node: MbxNode, cli: string | undefined, session: string | undefined, schema: string = HUD_SCHEMA): HudStatus | ReturnType<typeof hudStatusV2> {
  if (schema !== HUD_SCHEMA && schema !== STATUS_V2_SCHEMA) usage(`unknown status schema ${JSON.stringify(schema)}. Use ${HUD_SCHEMA} or ${STATUS_V2_SCHEMA}`);
  const sid = session ?? null;
  const resolved = sid ? resolveStatusIdentity(node, cli ?? "", { sessionId: sid }) : resolveStatusIdentity(node, cli ?? "", { pid: currentCaller().invoker });
  const identity = { agent: resolved.name, state: resolved.state, resolvedBy: resolved.resolved_by ?? "none", candidates: resolved.candidates, lostTo: resolved.lost_to } as const;
  return schema === STATUS_V2_SCHEMA ? hudStatusV2(node, { cli: cli ?? "", sessionId: sid, ...identity }) : hudStatus(node, identity);
}

/** `agents`: one tab-separated line per agent (it has no --json). */
export function agentsLines(node: MbxNode): string[] {
  // T699: the same liveness answer as mbx_agents and the send receipt, with its reason as a trailing column.
  const states = agentDirectoryStates(node);
  return node.agents().map((a) => {
    const local = states.get(a.name);
    return `${a.name}@${a.host}\t${a.host === node.host ? local?.state ?? "offline" : "remote"}\t${a.role ?? ""}\t${a.cli ?? ""}\t${a.last_seen ?? ""}\t${a.description ?? ""}\t${a.host === node.host ? local?.reason ?? "" : ""}`;
  });
}

/** `identity claim|release|takeover --json`: submit to the session's MCP holder and wait up to waitMs for its receipt. exit 75 = pending. */
export async function identityRequest(node: MbxNode, action: "claim" | "release" | "takeover", cli: string, session: string, name: string | undefined, waitMs: number,
  o: { approve?: (target: ReturnType<typeof findIdentityControl>) => Promise<IdentityTakeoverApproval>; note?: (line: string) => void; role?: string; expectedEpoch?: number; expectedGeneration?: string; requestId?: string } = {}): Promise<{ json: Record<string, unknown>; exitCode: number; receipt: IdentityControlReceipt }> {
  if (!Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > 10_000) usage("--wait-ms must be an integer from 0 to 10000");
  const note = o.note ?? (() => {});
  if (o.role && (action !== "claim" || !name)) usage("--role is only valid with identity claim <name>");
  if (o.expectedEpoch !== undefined && !(Number.isSafeInteger(o.expectedEpoch) && o.expectedEpoch >= 0)) usage("--expected-epoch must be a non-negative integer");
  if (o.expectedGeneration !== undefined && (action !== "release" || o.expectedEpoch === undefined || !/^[a-f0-9]{64}$/.test(o.expectedGeneration)))
    usage("--expected-generation requires release and --expected-epoch from a project release proof");
  assertOwnAgyConversation(cli, session);
  if (o.requestId !== undefined && (action !== "release" || !o.expectedGeneration || name !== undefined ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(o.requestId)))
    usage("--request-id requires a lowercase UUID v4 and a release guarded by generation and epoch");
  // After a successful release the original endpoint can be gone. Recover its
  // receipt before resolving a live target and again if a concurrent submit won.
  const replay = () => {
    if (!o.requestId) return null;
    const prior = resolveIdentityControlReceipt(node.home, o.requestId);
    if (prior && (prior.id !== o.requestId || prior.action !== "release" || prior.target.cli !== cli || prior.target.session_id !== session ||
      prior.target.generation !== o.expectedGeneration || prior.expected_generation !== o.expectedGeneration || prior.expected_epoch !== o.expectedEpoch))
      usage("request id already belongs to a different identity operation");
    return prior;
  };
  let request = replay();
  if (!request) {
    try {
      if (cli === "agy") await adoptAgyConversation(node, session); // T967: a conversation no tool call ever named gets its own State
      const target = findIdentityControl(node.store, cli, session);
      const approval = o.approve ? await o.approve(target) : undefined;
      request = submitIdentityControl(node.store, target, action, name, approval, o.role, o.expectedEpoch, o.expectedGeneration, o.requestId);
    } catch (error) {
      request = replay();
      if (!request) throw error;
    }
  }
  note(`Identity request ${request.id} submitted; inspect with agentmbx identity result ${request.id}`);
  const deadline = Date.now() + waitMs;
  let receipt: IdentityControlReceipt = request;
  try {
    while (Date.now() < deadline && receipt.status === "pending") {
      await new Promise(resolve => setTimeout(resolve, 50));
      receipt = identityControlReceipt(node.store, request.id) ?? receipt;
    }
  } catch { note("Receipt could not be read; the outcome remains unknown. Inspect the request before resubmitting."); }
  return { ...identityReceiptJson(receipt), receipt };
}

/** T1024: the lead seat refusal code a failed identity request's message leads with (LEAD_EPOCH_STALE, LEAD_SEAT_HELD, ...). */
export const leadRefusalCode = (error: string | undefined): string | undefined => error ? /^(LEAD_[A-Z_]+): /.exec(error)?.[1] : undefined;

/** The state a completed identity result names: bound (claimed), released (the lease ended), co-use (a sibling stopped
 *  co-using; the live server still holds it) or unbound (nothing was held). */
const identityState = (r: Record<string, unknown>): string => r.detached === true
  ? r.released === true ? "released" : r.co_use === true ? "co-use" : "unbound"
  : r.agent ? "bound" : "unbound";

/** The JSON and exit code the CLI prints for an identity request receipt. T1024: a completed one also carries its result as
 *  `identity` (with `name` and `state` beside `agent`, for readers such as CLEO's parseIdentity) and `seat_epoch`, `unread` and
 *  `succeeded_to` at the top level; a failed one its seat refusal code as `error_code`. Every receipt field stays. */
export function identityReceiptJson(receipt: IdentityControlReceipt): { json: Record<string, unknown>; exitCode: number } {
  const pending = receipt.status === "pending";
  const result = receipt.status === "completed" && receipt.result && typeof receipt.result === "object" ? receipt.result as Record<string, unknown> : undefined;
  const code = receipt.status === "failed" ? leadRefusalCode(receipt.error) : undefined;
  const lift = (r: Record<string, unknown>) => Object.fromEntries((["seat_epoch", "unread", "succeeded_to"] as const).filter((k) => r[k] !== undefined).map((k) => [k, r[k]]));
  return { exitCode: pending ? 75 : receipt.status === "failed" ? 1 : 0, json: { ...receipt, outcome: pending ? "unknown" : receipt.status,
    ...(result ? { identity: { ...result, name: result.agent ?? null, state: identityState(result),
      ...(receipt.expected_epoch !== undefined ? { expected_epoch: receipt.expected_epoch } : {}) }, ...lift(result) } : {}),
    ...(code ? { error_code: code } : {}),
    // T1024: a pending receipt names its id as receipt_id too, so a reader checks it instead of resubmitting.
    ...(pending ? { receipt_id: receipt.id, check_command: ["agentmbx", "identity", "result", receipt.id, "--json"] } : {}) } };
}
