// Wake adapters: how a new message reaches an agent whose session is idle. The text never contains the
// message body, only a pointer to the mbx_inbox tool, so content always arrives through the framed tool result.
import { execFile, execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { kimiHostedServer, type KimiServer } from "./kimi-web.ts";
import { desktopRpc, kimiDesktop, RpcError, type KimiDesktop } from "./kimi-desktop.ts";
import { GROK_NO_PUSH, MbxNode, trustLabel, WAKE_KINDS, WAKE_LIMITS } from "./node.ts";
import { captureWakeIdentity } from "./wake-identity.ts";
import { KINDS, taskRefSuffix } from "./envelope.ts";
import { fingerprint } from "./crypto.ts";
export { isWakePrompt, WAKE_PROMPT_RE } from "./prompt-hook.ts";
import { ulid } from "./crypto.ts";
import { opencodeHostOf, type OpencodeHost } from "./opencode-provider.ts";
import { listOpencodeWakeWaiters, opencodeIdleAt, pushOpencodeWake } from "./opencode-wake-queue.ts";
import { pollerWakeTargets } from "./opencode-poller.ts";
import type { WakeOutcome, WakeReceipt } from "./wake-contract.ts";
import { LIVE_DELIVERY_ROW_SQL, LIVE_DELIVERY_SQL, type MessageRow, type Store } from "./store.ts";
import { leadAgentOf, projectLabel, projectMailboxBySlot } from "./project-mailbox.ts";
import { isSlotName } from "./project-slot.ts";
import { markSkewNoted, wakeSkewNote } from "./connector-skew.ts";
import { codexFailureClass, enqueueCodexQueue, reconcileCodexQueue, type CodexPending, type CodexQueueContext } from "./codex-queue.ts";
import { identityGeneration } from "./identity-control.ts";
import { leadToAlert } from "./unanswered.ts";
import { answerWait, answerWaitText } from "./answer-wait.ts";
import { bumpWake } from "./wake-bump.ts";

const run = promisify(execFile);
/** `ok` is true only for an admitted wake or a shown notice. Provider adapters also report the typed `outcome` (T178,
 *  docs/spec/provider-wake-contract.md); the dispatcher decides from the outcome, never from error text. */
export type WakeResult = ({ ok: true; via: string } | { ok: false; via: string; error: string; retry?: boolean }) & {
  outcome?: WakeOutcome; failure?: { exitCode: number | null; stderrClass: string; rpcCode?: number };
};
const attemptId = () => ulid();
const receipt = (strength: WakeReceipt["strength"], r: Partial<WakeReceipt> = {}): WakeReceipt =>
  ({ strength, nativeId: null, sessionId: null, nativeStatus: null, providerVersion: null, ...r });
/** Build the legacy result and the typed outcome together, so the two can never disagree. */
function outcome(via: string, o: DistributiveOmit<WakeOutcome, "attemptId" | "via">, error?: string): WakeResult {
  const full = { ...o, attemptId: attemptId(), via } as WakeOutcome;
  if (full.kind === "admitted") return { ok: true, via, outcome: full };
  return { ok: false, via, error: (error ?? full.detail ?? full.kind).slice(0, 300), ...(full.kind === "busy" ? { retry: true } : {}), outcome: full };
}
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** A request that failed before any byte reached the provider (refused, unresolvable) proved nothing was submitted. */
const neverSent = (e: unknown) => {
  const c = (e as { cause?: { code?: string; errors?: { code?: string }[] }; code?: string })?.cause ?? (e as { code?: string });
  return [c?.code, ...((c as { errors?: { code?: string }[] })?.errors ?? []).map((x) => x.code)].some((x) => /^(ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN)$/.test(x ?? ""));
};
const timedOut = (e: unknown) => /TimeoutError|AbortError/.test((e as Error)?.name ?? "");
type Fetch = typeof fetch;
const isRetry = (r: WakeResult): boolean => !r.ok && r.retry === true;

/** A wake starts agent work, so a downgraded message cannot borrow the mailbox's broad policy. An owner wake-only policy
 *  (TBD-WAKE) admits named senders within its rate without raising the message's level. */
export const hasWakeAuthority = (node: MbxNode, agent: string, message: MessageRow): boolean => node.wakeDecision(message, agent).allowed;

/** kv key: when the owner last typed a prompt in a session holding `agent` (hook "prompt"; ends relay chains, T104). */
export const humanPromptKey = (agent: string) => `human-prompt:${agent}`;
/** Prompts AgentMBX itself submits (wakes, [mbx-watch] self-checks) are not the owner and never end a relay chain. */
/** T460: Hermes wraps a finished background process (our watcher) in its own `[IMPORTANT: Background process <id> completed …]`
 *  turn, so the wake hint sits inside the text instead of at its start. Only that wrapper around our own hint is machine-made. */
const HERMES_WATCH_WRAPPER = /^\s*\[IMPORTANT: (?:Background process \S+ |\d+ background processes )[\s\S]*?\[mbx(?:-watch)?\]/;
export const isHumanPrompt = (prompt: unknown): boolean => typeof prompt === "string" && !!prompt.trim() && !/^\s*\[mbx(-watch)?\]/.test(prompt)
  && !HERMES_WATCH_WRAPPER.test(prompt);

/** One wake entry per message: id (T195: lets a session spot a stale hint for mail it already handled), sender, the
 *  owner marker only when owner authority verifies NOW, and the kind with "?" when a reply is wanted. Never a body or a
 *  subject: a wake is submitted as a prompt, and sender-written text there would be an injection path (THREAT-MODEL E2). */
export type WakeTextOptions = { owner?: (m: MessageRow) => string | null };
const wakeEntry = (m: MessageRow, o: WakeTextOptions): string => {
  let e: { needs_reply?: boolean; meta?: { task_refs?: unknown } } = {};
  try { e = JSON.parse(m.envelope) as typeof e; } catch { /* stored rows always parse; a damaged one still gets its id */ }
  const fp = o.owner?.(m) ?? null;
  const kind = /^[a-z][a-z0-9_-]{0,23}$/.test(m.kind) ? m.kind : "message";
  return `${m.id} ${m.from_addr}${fp ? ` owner:${fp}` : ""} ${kind}${e.needs_reply ? "?" : ""}${taskRefSuffix(e.meta?.task_refs)}`;
};

/** The wake line: `[mbx] N new: <id> <from> [owner:<fp>] <kind>[?] [T123,T456]; ...`, at most 5 entries then "+k".
 *  The trust and handling rules live in the MCP instructions, the session-start note and every mbx_read header.
 *  Hooks recognise this line with WAKE_PROMPT_RE (which also matches the legacy form during a rolling upgrade). */
export function wakeText(agent: string, msgs: MessageRow[], project?: string, o: WakeTextOptions = {}): string {
  void agent; // the session already knows its identity; kept for call-site compatibility
  const list = msgs.slice(0, 5).map((m) => wakeEntry(m, o)).join("; ") + (msgs.length > 5 ? `; +${msgs.length - 5} more` : "");
  const where = project ? ` (project ${project})` : ""; // T493: mail to the project, read by its lead
  return `[mbx] ${msgs.length} new: ${list}${where}`;
}

/** The owner marker for wake lines: the owner key fingerprint when the message's owner authority verifies against the
 *  CURRENT pairing, grants and revocations (a cached receipt never counts), else null. */
export const ownerMarker = (node: MbxNode) => (m: MessageRow): string | null => {
  try {
    const a = node.authorityFor(m);
    if (!a?.ok) return null;
    const host = m.from_addr.split("@")[1];
    const pub = m.origin === "local" && host === node.host ? node.ownerPub : node.approvedPeer(host)?.owner_pubkey ?? null;
    return pub ? fingerprint(pub) : null;
  } catch { return null; }
};

/** A delivered row with the mailbox it sits in: the agent's own, or a project mailbox slot (T557). */
export type PendingRow = MessageRow & { agent: string };

/** The hint for one wake: the usual sentence for the agent's personal mail, plus one per project mailbox it leads. Ids only, never content. */
export function wakeTextFor(node: MbxNode, agent: string, rows: PendingRow[]): string {
  const own = rows.filter((r) => !isSlotName(r.agent));
  const bySlot = new Map<string, PendingRow[]>();
  for (const r of rows) if (isSlotName(r.agent)) bySlot.set(r.agent, [...(bySlot.get(r.agent) ?? []), r]);
  const o = { owner: ownerMarker(node) };
  return [...(own.length ? [wakeText(agent, own, undefined, o)] : []), ...[...bySlot].map(([slot, msgs]) => {
    const box = projectMailboxBySlot(node.store, slot);
    return wakeText(agent, msgs, box ? projectLabel(box) : "(project)", o);
  })].join(" ");
}

export const which = (bin: string) => { try { return execFileSync("/usr/bin/which", [bin], { encoding: "utf8" }).trim() || null; } catch { return null; } };
const CODEX = () => process.env.MBX_CODEX_BIN || which("codex") || join(homedir(), ".local/bin/codex");
const OPENCODE = () => process.env.MBX_OPENCODE_BIN || which("opencode") || join(homedir(), ".opencode/bin/opencode");

/** Grok's interactive session cannot be handed a prompt from outside. Nothing is spawned or written.
 *  `unsupported` holds: retrying cannot grow a path the CLI does not have. */
export async function wakeGrok(_sessionId: string, _text: string, o: { recheck?: () => boolean } = {}): Promise<WakeResult> {
  const via = "grok none";
  if (o.recheck && !o.recheck()) return outcome(via, { kind: "not_submitted", reason: "fenced" }, "wake authority changed");
  return outcome(via, { kind: "not_submitted", reason: "unsupported", detail: GROK_NO_PUSH }, GROK_NO_PUSH);
}

export async function wakeCodex(threadId: string, text: string, o: { recheck?: () => boolean; queue?: CodexQueueContext } = {}): Promise<WakeResult> {
  const via = "codex queue";
  if (o.recheck && !o.recheck()) return outcome(via, { kind: "not_submitted", reason: "fenced" }, "wake authority changed");
  if (!o.queue) return outcome(via, { kind: "not_submitted", reason: "no-target" }, "Codex queue requires a captured identity lease");
  try {
    const id = await enqueueCodexQueue(CODEX(), threadId, text, o.queue, o.recheck ?? (() => true));
    return outcome(via, { kind: "admitted", receipt: receipt("native", { sessionId: threadId, nativeId: id, nativeStatus: "queued" }) });
  } catch (e) {
    const err = e as Error & { code?: string; exitCode?: number | null; signal?: string | null; stderrClass?: string; rpcCode?: number };
    const detail = err.message.slice(0, 300), diagnostic = { exitCode: err.exitCode ?? null, stderrClass: err.stderrClass ?? codexFailureClass(detail), ...(err.rpcCode === undefined ? {} : { rpcCode: err.rpcCode }) };
    const result = err.code === "CODEX_QUEUE_PENDING" ? outcome(via, { kind: "busy" }, detail)
      : err.code === "CODEX_QUEUE_FENCED" ? outcome(via, { kind: "not_submitted", reason: "fenced" }, detail)
      : err.code === "ENOENT" || err.code === "EACCES" ? outcome(via, { kind: "not_submitted", reason: "unavailable", detail })
      : err.code === "ETIMEDOUT" || err.signal || err.code === "CODEX_QUEUE_PROTOCOL" || err.code === "CODEX_QUEUE_CLOSED" || err.code === "CODEX_QUEUE_STATE"
        ? outcome(via, { kind: "unknown", reason: err.code === "ETIMEDOUT" ? "timeout" : "lost-response", detail })
        : outcome(via, { kind: "failed", status: err.exitCode ?? err.rpcCode ?? null, detail });
    return { ...result, failure: diagnostic };
  }
}

const keepCodexNotice = (node: MbxNode, p: CodexPending): boolean => {
  const lease = node.store.db.prepare("SELECT * FROM identity_leases WHERE name=?").get(p.agent);
  if (!lease || lease.released_at !== null || lease.cli !== "codex" || lease.session_id !== p.thread
    || identityGeneration(String(lease.token)) !== p.generation || lease.holder_pid !== p.holder.pid || lease.holder_start !== p.holder.start) return false;
  return p.deliveries.every(pair => {
    // T927: an archived (or imported) copy no longer keeps a Codex notice due.
    const row = node.store.db.prepare(`SELECT d.state FROM deliveries d WHERE d.msg_id=? AND d.agent=? AND ${LIVE_DELIVERY_SQL}`).get(pair.id, pair.agent), message = node.message(pair.id);
    return (row?.state === "delivered" || row?.state === "notified") && !!message && hasWakeAuthority(node, p.agent, message)
      && (!isSlotName(pair.agent) || leadAgentOf(node, pair.agent) === p.agent);
  });
};

export async function opencodeService(): Promise<{ url: string; auth: string } | null> {
  try {
    const url = process.env.MBX_OPENCODE_URL || (await run(OPENCODE(), ["service", "status"], { timeout: 10_000 })).stdout.trim().split(/\s+/).find((w) => w.startsWith("http"));
    const cfg = join(homedir(), ".config/opencode/service.json");
    const pw = existsSync(cfg) ? (JSON.parse(readFileSync(cfg, "utf8")) as { password?: string }).password : undefined;
    if (!url) return null;
    return { url: url.replace(/\/$/, ""), auth: pw ? `Basic ${Buffer.from(`opencode:${pw}`).toString("base64")}` : "" };
  } catch { return null; }
}

/** T642: an OpenCode wake admitted while the session's turn was running. Delivery "queue" holds it until the turn ends. */
export const OPENCODE_QUEUED_BEHIND_TURN = "queued-behind-turn";
/** T647: the standalone plugin declined the wake because its session is mid-turn; the mail stays delivered for a later pass. */
export const OPENCODE_MIDTURN_BUSY = "session is mid-turn; the wake waits for the turn to end (mail handled meanwhile is not re-alerted)";
const behindTurnKey = (agent: string) => `wake-behind-turn:${agent}`;
const BEHIND_TURN_CAP = 100;
/** Remember which of `agent`'s messages were woken into a running turn, newest last (bounded). */
export function noteQueuedBehindTurn(store: Store, agent: string, messageIds: readonly string[], at: string): void {
  let map: Record<string, string> = {};
  try { map = JSON.parse(store.get(behindTurnKey(agent)) ?? "{}") as Record<string, string>; } catch { map = {}; }
  for (const id of messageIds) { delete map[id]; map[id] = at; }
  const ids = Object.keys(map);
  for (const id of ids.slice(0, Math.max(0, ids.length - BEHIND_TURN_CAP))) delete map[id];
  store.set(behindTurnKey(agent), JSON.stringify(map));
}
/** When this message's wake was admitted behind `agent`'s running turn, else null. */
export function queuedBehindTurnAt(store: Store, agent: string, messageId: string): string | null {
  try { return (JSON.parse(store.get(behindTurnKey(agent)) ?? "{}") as Record<string, string>)[messageId] ?? null; } catch { return null; }
}

// ---- T667: a watcher-exit hint dropped mid-turn --------------------------------------------------
/** T667: the watcher printed a wake hint naming these deliveries. Observation is unconfirmed: the harness
 *  drops a background-task completion that lands mid-turn. If nothing ever surfaces the mail, the daemon
 *  requeues it once (requeueWatchReported); the Stop hook reconciles the marker for mail a turn surfaced. */
export const watchReportedKey = (mailbox: string) => `watch-reported:${mailbox}`;
const WATCH_REPORTED_CAP = 100;
export function noteWatchReported(store: Store, mailbox: string, ids: readonly string[], at = new Date().toISOString()): void {
  let map: Record<string, string> = {};
  try { map = JSON.parse(store.get(watchReportedKey(mailbox)) ?? "{}") as Record<string, string>; } catch { map = {}; }
  for (const id of ids) { delete map[id]; map[id] = at; }
  const keys = Object.keys(map);
  for (const id of keys.slice(0, Math.max(0, keys.length - WATCH_REPORTED_CAP))) delete map[id];
  store.set(watchReportedKey(mailbox), JSON.stringify(map));
}
/** Drop marker ids a turn surfaced (the Stop continuation takes them) or that are no longer unread. */
export function reconcileWatchReported(node: MbxNode, agent: string, surfacedIds: readonly string[]): void {
  const key = watchReportedKey(agent), drop = new Set(surfacedIds);
  let map: Record<string, string> = {};
  try { map = JSON.parse(node.store.get(key) ?? "{}") as Record<string, string>; } catch { return; }
  const state = node.store.db.prepare("SELECT state FROM deliveries WHERE msg_id=? AND agent=?");
  let changed = false;
  for (const id of Object.keys(map)) {
    const row = state.get(id, agent) as { state: string } | undefined;
    if (drop.has(id) || !row || row.state === "read" || row.state === "acked" || row.state === "delivered") { delete map[id]; changed = true; }
  }
  if (!changed) return;
  if (Object.keys(map).length) node.store.set(key, JSON.stringify(map));
  else node.store.db.prepare("DELETE FROM kv WHERE k=?").run(key);
}
/** One re-drive per message: a watcher-reported delivery nothing surfaced goes back to 'delivered' once,
 *  so the normal dispatch checks (brake, mute, liveWatcher, wantsWake) drive it again instead of leaving it
 *  stranded as 'notified' after the dropped exit. Gated so the usual surfaces never double-fire: a live
 *  watcher re-reports delivered mail itself, a mute forbids hints and notices, and the wake brake paces the
 *  requeue past the batching window the watcher's own exit spent. Exactly once: the id leaves the marker
 *  with the requeue, so a handled (read/acked) message is never woken again. */
export function requeueWatchReported(node: MbxNode, now = Date.now()): void {
  const since = new Date(now - WAKE_LIMITS.perAgentSeconds * 1000).toISOString();
  for (const { k, v } of node.store.db.prepare("SELECT k, v FROM kv WHERE k GLOB 'watch-reported:*'").all() as { k: string; v: string }[]) {
    const mailbox = k.slice(watchReportedKey("").length);
    let map: Record<string, string> = {};
    try { map = JSON.parse(v) as Record<string, string>; } catch { node.store.db.prepare("DELETE FROM kv WHERE k=?").run(k); continue; }
    if (liveWatcher(node, mailbox, now)) continue; // the watcher chain re-reports delivered mail itself
    if (wakeMutedUntil(node, mailbox, now)) continue; // no hint and no notice until the mute ends; stays marked
    if ((node.store.db.prepare("SELECT EXISTS(SELECT 1 FROM wakes WHERE agent=? AND at>?) n").get(mailbox, since) as { n: number }).n) continue; // the brake paces the requeue
    const delivery = node.store.db.prepare("SELECT state, note FROM deliveries WHERE msg_id=? AND agent=?");
    const requeued: string[] = [];
    node.store.tx(() => {
      for (const id of Object.keys(map)) {
        const d = delivery.get(id, mailbox) as { state: string; note: string | null } | undefined;
        if (!d || d.state === "read" || d.state === "acked" || d.state === "delivered") { delete map[id]; continue; }
        if (d.state === "notified" && d.note === null) {
          node.store.db.prepare("UPDATE deliveries SET state='delivered', note=NULL, updated_at=? WHERE msg_id=? AND agent=?").run(new Date(now).toISOString(), id, mailbox);
          requeued.push(id);
          delete map[id];
        }
      }
      if (Object.keys(map).length) node.store.set(k, JSON.stringify(map));
      else node.store.db.prepare("DELETE FROM kv WHERE k=?").run(k);
    });
    if (requeued.length) {
      node.store.audit("wake.reenqueue", { agent: mailbox, ids: requeued.join(","), count: requeued.length });
      bumpWake(node.store.db, node.home, mailbox); // T949: a pushing MCP server takes the requeued mail now
    }
  }
}

/** T524: why a session that the shared service does not host is never pushed through it. */
/** T646: the same session is also loaded in a standalone serve whose plugin could not take the wake right now. */
export const OPENCODE_DUAL_HOST_NO_PUSH = "session is loaded by a standalone OpenCode serve as well as the shared service; not posting to the service, which would start a duplicate agent loop";
export const OPENCODE_STANDALONE_NO_PUSH = "session is hosted by a standalone OpenCode serve; the shared service would start a duplicate agent loop (next-prompt delivery only)";

/** Push a wake into an OpenCode session. A service-hosted binding (its provider pid is
 *  `opencode serve --service`) keeps the direct synthetic POST below. A standalone serve
 *  (`opencode --standalone` → `opencode serve --stdio`) has no shared push channel: the plugin
 *  in that serve polls a loopback queue and admits the text with `ctx.session.synthetic` (T519).
 *  No waiting plugin is not_submitted/no-target and this function does not call the service, so
 *  the service starts no turn and takes no snapshot (T524). An unknown host stays not_submitted. */
export async function wakeOpencode(sessionId: string, text: string, o: { recheck?: () => boolean; service?: typeof opencodeService; fetch?: Fetch;
  pid?: number | null; host?: (pid: number | null | undefined) => OpencodeHost; waiters?: () => { sessionID: string; pid: number }[] } = {}): Promise<WakeResult> {
  const via = "opencode synthetic";
  const host = (o.host ?? opencodeHostOf)(o.pid);
  if (host === "standalone") {
    const pid = typeof o.pid === "number" && Number.isInteger(o.pid) && o.pid > 0 ? o.pid : 0;
    const pushed = pid > 0 ? await pushOpencodeWake(sessionId, pid, text) : { ok: false as const, handedOff: false };
    // T647: the plugin declined because its session is mid-turn. Nothing was admitted: busy keeps the mail delivered and retries.
    if (!pushed.ok && pushed.busy) return outcome(via, { kind: "busy" }, OPENCODE_MIDTURN_BUSY);
    // T642: admitted behind a turn in progress waits for that turn to end; the sender's receipt says so.
    if (pushed.ok) return outcome(via, { kind: "admitted", receipt: receipt("native", { nativeId: pushed.id, sessionId,
      nativeStatus: pushed.turnSince ? OPENCODE_QUEUED_BEHIND_TURN : "queued" }) });
    // The plugin already has the text. A missing msg_ id is not a reason to POST it to the service.
    if (pushed.handedOff) return outcome(via, { kind: "unknown", reason: "lost-response", detail: "standalone plugin took the wake and returned no msg_ receipt" });
    return outcome(via, { kind: "not_submitted", reason: "no-target", detail: OPENCODE_STANDALONE_NO_PUSH });
  }
  if (host !== "service") return outcome(via, { kind: "not_submitted", reason: "no-target", detail: "the OpenCode process hosting this session is unknown; not pushing through the shared service, which could start a duplicate agent loop" });
  // T646: the binding says service, but a standalone serve's plugin is polling for this same session, so a tab has it loaded too.
  // A resume:true POST would start a second agent loop in the service (and its restart later resumes that loop on its own). Hand the
  // wake to the tab's plugin instead; if it can't take it now, nothing is posted to the service.
  const standalone = (o.waiters ?? listOpencodeWakeWaiters)().filter(w => w.sessionID === sessionId && (o.host ?? opencodeHostOf)(w.pid) === "standalone");
  if (standalone.length) {
    for (const w of standalone) {
      if (o.recheck && !o.recheck()) return outcome(via, { kind: "not_submitted", reason: "fenced" }, "wake authority changed");
      const pushed = await pushOpencodeWake(sessionId, w.pid, text);
      if (!pushed.ok && pushed.busy) return outcome(via, { kind: "busy" }, OPENCODE_MIDTURN_BUSY); // T647
      if (pushed.ok) return outcome(via, { kind: "admitted", receipt: receipt("native", { nativeId: pushed.id, sessionId,
        nativeStatus: pushed.turnSince ? OPENCODE_QUEUED_BEHIND_TURN : "queued" }) });
      if (pushed.handedOff) return outcome(via, { kind: "unknown", reason: "lost-response", detail: "standalone plugin took the wake and returned no msg_ receipt" });
    }
    return outcome(via, { kind: "not_submitted", reason: "no-target", detail: OPENCODE_DUAL_HOST_NO_PUSH });
  }
  const svc = await (o.service ?? opencodeService)();
  if (!svc) return outcome(via, { kind: "not_submitted", reason: "unavailable" }, "opencode service not running");
  if (o.recheck && !o.recheck()) return outcome(via, { kind: "not_submitted", reason: "fenced" }, "wake authority changed");
  let res: Response;
  try {
    res = await (o.fetch ?? fetch)(`${svc.url}/api/session/${encodeURIComponent(sessionId)}/synthetic`, {
      method: "POST", headers: { "content-type": "application/json", ...(svc.auth ? { authorization: svc.auth } : {}) },
      body: JSON.stringify({ text, delivery: "queue", resume: true }), redirect: "error", signal: AbortSignal.timeout(10_000) });
  } catch (e) {
    const detail = (e as Error).message;
    if (neverSent(e)) return outcome(via, { kind: "not_submitted", reason: "unavailable", detail });
    return outcome(via, { kind: "unknown", reason: timedOut(e) ? "timeout" : "lost-response", detail });
  }
  if (!res.ok) return outcome(via, { kind: "failed", status: res.status }, `${res.status} ${(await res.text().catch(() => "")).slice(0, 300)}`);
  const j = await res.json().catch(() => null) as { data?: { id?: unknown; sessionID?: unknown; type?: unknown; delivery?: unknown;
    payload?: { text?: unknown }; time?: { created?: unknown } } } | null;
  const r = j?.data;
  // The write was accepted: a receipt that does not match proves neither admission nor rejection (never resubmit blindly).
  if (!r || typeof r.id !== "string" || !r.id.startsWith("msg_")
    || r.sessionID !== sessionId || r.type !== "synthetic" || r.delivery !== "queue"
    || r.payload?.text !== text || typeof r.time?.created !== "number" || !Number.isFinite(r.time.created))
    return outcome(via, { kind: "unknown", reason: "mismatched-receipt" }, "invalid or mismatched synthetic admission receipt");
  // Durable admission is not evidence that the model ran or handled the mailbox message.
  return outcome(via, { kind: "admitted", receipt: receipt("native", { nativeId: r.id, sessionId, nativeStatus: "queued" }) });
}

// ---- kimi web -----------------------------------------------------------------------------------
/** One bound session row as the kimi adapter needs it. */
export interface KimiSessionRef { session_id: string; pid: number | null }

/** True when the newest hosted kimi session of this agent is mid-turn. Waking a busy session would spend the
 *  wake brake (WAKE_LIMITS) for nothing, so dispatchWakes skips the agent instead and retries on its next pass. */
async function kimiBusyNow(sessions: KimiSessionRef[], f: Fetch): Promise<boolean> {
  for (const s of sessions) {
    const srv = kimiHostedServer(s.pid);
    if (!srv) continue;
    try {
      const res = await f(`${srv.url}/api/v1/sessions/${encodeURIComponent(s.session_id)}/status`, { headers: { authorization: `Bearer ${srv.token}` }, redirect: "error", signal: AbortSignal.timeout(3_000) });
      const j = await res.json().catch(() => null) as { code?: number; data?: { busy?: boolean } } | null;
      return res.ok && j?.code === 0 && j.data?.busy === true;
    } catch { return false; }
  }
  return false;
}

/** The server's configured default model alias (GET /api/v1/config), used when the session has none bound. */
async function kimiDefaultModel(srv: KimiServer, f: Fetch): Promise<string | null> {
  try {
    const res = await f(`${srv.url}/api/v1/config`, { headers: { authorization: `Bearer ${srv.token}` }, redirect: "error", signal: AbortSignal.timeout(5_000) });
    const j = await res.json().catch(() => null) as { code?: number; data?: { default_model?: string } } | null;
    return res.ok && j?.code === 0 && typeof j.data?.default_model === "string" && j.data.default_model ? j.data.default_model : null;
  } catch { return null; }
}

/** Is this hosted session mid-turn right now? */
async function kimiSessionStatus(srv: KimiServer, sessionId: string, f: Fetch): Promise<{ busy: boolean; model?: string } | { error: string }> {
  const res = await f(`${srv.url}/api/v1/sessions/${encodeURIComponent(sessionId)}/status`, { headers: { authorization: `Bearer ${srv.token}` }, redirect: "error", signal: AbortSignal.timeout(5_000) });
  const j = await res.json().catch(() => null) as { code?: number; data?: { busy?: boolean; model?: string }; message?: string; msg?: string } | null;
  if (!res.ok || j?.code !== 0) return { error: `status ${res.status}: ${(j?.msg ?? j?.message ?? JSON.stringify(j)).slice(0, 200)}` };
  if (!j.data || Array.isArray(j.data) || typeof j.data.busy !== "boolean"
    || (j.data.model !== undefined && typeof j.data.model !== "string")) return { error: "invalid session status response" };
  return { busy: j.data.busy, ...(j.data.model !== undefined ? { model: j.data.model } : {}) };
}

/**
 * Wake a kimi web-hosted session by submitting the wake text as a user prompt through the server's REST API
 * (POST /api/v1/sessions/{id}/prompts, bearer server.token). A binding counts as hosted only when its pid is a live
 * `kimi web` server instance ($KIMI_CODE_HOME/server/instances); terminal TUI sessions have no instances row and
 * are never woken. A hosted session that is busy returns `retry: true` so the dispatcher leaves the mail queued
 * for its next pass instead of spending wake budget (its Stop hook also surfaces new mail mid-turn).
 */
export async function wakeKimi(s: KimiSessionRef, text: string, o: { server?: KimiServer | null; fetch?: Fetch; model?: string | null; recheck?: () => boolean } = {}): Promise<WakeResult> {
  const via = "kimi web";
  const srv = o.server === undefined ? kimiHostedServer(s.pid) : o.server;
  if (!srv) return outcome(via, { kind: "not_submitted", reason: "no-target" }, "not a kimi web-hosted session");
  const f = o.fetch ?? fetch, base = `${srv.url}/api/v1/sessions/${encodeURIComponent(s.session_id)}`;
  const headers = { authorization: `Bearer ${srv.token}`, "content-type": "application/json" };
  let model: string | null;
  try {
    const st = await kimiSessionStatus(srv, s.session_id, f);
    if ("error" in st) return outcome(via, { kind: "not_submitted", reason: "preflight" }, st.error);
    if (st.busy) return outcome(via, { kind: "busy" }, "session busy");
    // A freshly created hosted session has no model bound: submitting a prompt then fails with "Model not set"
    // (ErrorCodes.MODEL_NOT_CONFIGURED, from the profile's model getter). The prompts endpoint accepts an optional
    // model alias and binds it before the prompt runs, so send one only when the session has none (the server's
    // configured default), and an explicit o.model always wins.
    model = o.model !== undefined ? o.model : st.model ? null : await kimiDefaultModel(srv, f);
  } catch (e) { return outcome(via, { kind: "not_submitted", reason: "preflight" }, (e as Error).message); }
  const body: { content: { type: "text"; text: string }[]; model?: string } = { content: [{ type: "text", text }] };
  if (model) body.model = model;
  if (o.recheck && !o.recheck()) return outcome(via, { kind: "not_submitted", reason: "fenced" }, "wake authority changed");
  let res: Response;
  try { res = await f(`${base}/prompts`, { method: "POST", headers, body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(15_000) }); }
  catch (e) {
    const detail = (e as Error).message;
    if (neverSent(e)) return outcome(via, { kind: "not_submitted", reason: "unavailable", detail });
    return outcome(via, { kind: "unknown", reason: timedOut(e) ? "timeout" : "lost-response", detail });
  }
  const j = await res.json().catch(() => null) as { code?: number; data?: { prompt_id?: string; status?: string }; message?: string; msg?: string } | null;
  const why = `prompts ${res.status}: ${(j?.msg ?? j?.message ?? JSON.stringify(j)).slice(0, 200)}`;
  if (!res.ok || j?.code !== 0) return /model not set|model_not_configured/i.test(why)
    ? outcome(via, { kind: "blocked", gate: "model-unconfigured" }, why) : outcome(via, { kind: "failed", status: res.status }, why);
  if (!j.data || Array.isArray(j.data) || typeof j.data.prompt_id !== "string" || !j.data.prompt_id.trim()
    || !["running", "queued", "blocked"].includes(j.data.status ?? ""))
    return outcome(via, { kind: "unknown", reason: "malformed-receipt" }, "invalid prompt submission receipt");
  // Submission, not model execution or a mailbox read/reply/ack. A "blocked" prompt is admitted and waits on a person.
  return outcome(via, { kind: "admitted", receipt: receipt("native", { nativeId: j.data.prompt_id, sessionId: s.session_id, nativeStatus: j.data.status ?? null }) });
}

// ---- kimi desktop --------------------------------------------------------------------------------
type DesktopRpc = typeof desktopRpc;

/**
 * Wake a Kimi desktop conversation through the app's control socket (T033): conversations.list maps the bound kernel
 * session id to its conversation, conversations.getBusy skips a turn in progress, conversations.send starts the turn.
 * A session counts as desktop-hosted only when its recorded pid is the live daimon of runner.state.json.
 */
export async function wakeKimiDesktop(s: KimiSessionRef, text: string, o: { desktop?: KimiDesktop | null; rpc?: DesktopRpc; recheck?: () => boolean } = {}): Promise<WakeResult> {
  const via = "kimi desktop";
  const d = o.desktop === undefined ? kimiDesktop(s.pid) : o.desktop;
  if (!d) return outcome(via, { kind: "not_submitted", reason: "no-target" }, "not a Kimi desktop session");
  const rpc = o.rpc ?? desktopRpc;
  let conversationKey: string;
  try {
    const [list] = await rpc(d, [["conversations.list", {}]]) as [{ conversations?: { conversationKey?: unknown; kernelSessionId?: unknown }[] }];
    const hit = list?.conversations?.find(c => c.kernelSessionId === s.session_id && typeof c.conversationKey === "string");
    if (!hit) return outcome(via, { kind: "not_submitted", reason: "no-target" }, "no desktop conversation for this session");
    conversationKey = hit.conversationKey as string;
    const [busy] = await rpc(d, [["conversations.getBusy", { conversationKey }]]) as [{ busy?: unknown }];
    if (typeof busy?.busy !== "boolean") return outcome(via, { kind: "not_submitted", reason: "preflight" }, "invalid busy response");
    if (busy.busy) return outcome(via, { kind: "busy" }, "conversation busy");
  } catch (e) { return outcome(via, { kind: "not_submitted", reason: "preflight" }, (e as Error).message); }
  if (o.recheck && !o.recheck()) return outcome(via, { kind: "not_submitted", reason: "fenced" }, "wake authority changed");
  let sent = false, r: { accepted?: unknown; kernelSessionId?: unknown; turnId?: unknown } | undefined;
  try { [r] = await rpc(d, [["conversations.send", { conversationKey, text }]], { timeoutMs: 15_000, sent: () => { sent = true; } }) as [typeof r]; }
  catch (e) {
    const detail = (e as Error).message;
    if (e instanceof RpcError) return e.code === -32010 ? outcome(via, { kind: "busy" }, detail) : outcome(via, { kind: "failed", status: e.code }, detail);
    return sent ? outcome(via, { kind: "unknown", reason: /timed out/.test(detail) ? "timeout" : "lost-response", detail })
      : outcome(via, { kind: "not_submitted", reason: "unavailable", detail });
  }
  if (r?.accepted !== true || r.kernelSessionId !== s.session_id || typeof r.turnId !== "string" || !r.turnId)
    return outcome(via, { kind: "unknown", reason: "malformed-receipt" }, "invalid conversations.send receipt");
  return outcome(via, { kind: "admitted", receipt: receipt("native", { nativeId: r.turnId, sessionId: s.session_id, nativeStatus: "accepted" }) });
}

// ---- desktop notifications -------------------------------------------------------------------
export type DesktopNote = { title?: string; subtitle?: string; body: string; id?: string; openCmd?: string };
type Cmd = { via: string; file: string; args: string[]; timeout: number };

/** The branded notifier inside AgentMBX.app, if installed (MBX_NOTIFIER overrides, e.g. for tests). */
export function macNotifierPath(home = homedir(), env: NodeJS.ProcessEnv = process.env): string | null {
  const candidates = [env.MBX_NOTIFIER, join(home, "Applications/AgentMBX.app/Contents/MacOS/agentmbx-notify"),
    "/Applications/AgentMBX.app/Contents/MacOS/agentmbx-notify"].filter((p): p is string => !!p);
  return candidates.find((p) => existsSync(p)) ?? null;
}

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
/** Shell command a click on a wake notification runs (in a new Terminal window): this agent's inbox. */
export function inboxCommand(agent: string, node = process.execPath, bin = process.argv[1]): string {
  return bin ? `${shq(node)} ${shq(bin)} inbox --as ${shq(agent)}` : `agentmbx inbox --as ${shq(agent)}`;
}

/** Ordered notification commands for this platform: the first that succeeds wins. Pure, so it is testable. */
export function desktopCommands(n: DesktopNote, o: { platform?: NodeJS.Platform; home?: string; env?: NodeJS.ProcessEnv } = {}): Cmd[] {
  const platform = o.platform ?? process.platform, title = n.title ?? "AgentMBX", body = n.body.slice(0, 400);
  if (platform === "darwin") {
    const out: Cmd[] = [];
    const notifier = macNotifierPath(o.home, o.env);
    if (notifier) out.push({ via: "desktop (AgentMBX.app)", file: notifier, timeout: 45_000, // first run may wait on the permission prompt
      args: ["--title", title, "--body", body, ...(n.subtitle ? ["--subtitle", n.subtitle] : []), ...(n.id ? ["--id", n.id] : []), ...(n.openCmd ? ["--open-cmd", n.openCmd] : [])] });
    const q = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    out.push({ via: "desktop (osascript)", file: "/usr/bin/osascript", timeout: 5_000,
      args: ["-e", `display notification "${q(body.slice(0, 200))}" with title "${q(title)}"${n.subtitle ? ` subtitle "${q(n.subtitle)}"` : ""}`] });
    return out;
  }
  return [{ via: "desktop (notify-send)", file: "notify-send", timeout: 5_000,
    args: ["-a", "AgentMBX", "-i", "mail-message-new", n.subtitle ? `${title}: ${n.subtitle}` : title, body] }];
}

export async function notifyDesktop(n: DesktopNote): Promise<WakeResult> {
  if (process.env.MBX_NO_DESKTOP) return { ok: false, via: "desktop", error: "disabled" };
  let last: WakeResult = { ok: false, via: "desktop", error: "no notifier" };
  for (const c of desktopCommands(n)) {
    try { await run(c.file, c.args, { timeout: c.timeout }); return { ok: true, via: c.via }; }
    catch (e) {
      const err = e as Error & { code?: number | string; stderr?: string };
      // exit 3: the user turned AgentMBX notifications off. Respect that instead of falling back to osascript.
      if (err.code === 3) return { ok: false, via: c.via, error: "notifications for AgentMBX are turned off (System Settings > Notifications > AgentMBX)" };
      last = { ok: false, via: c.via, error: (err.stderr?.trim() || err.message).slice(0, 300) };
    }
  }
  return last;
}


/** T756: stalled work mail alerts the stuck agent's project lead (desktop notices stay off by owner decision 2026-10-28).
 *  Request/task/decision/alert only, at most once per agent per STALL_ALERT_MS, never for the lead's own mail or system
 *  mail. Ids and senders only, never content. T1184: a session that waits for its person is reported as that, never as stuck, and
 *  within its own window, so it cannot hold back the alert of a real stall. Returns the lead it alerted, or null. */
export const STALL_ALERT_MS = 30 * 60_000;
export function alertLeadOfStall(node: MbxNode, agent: string, rows: PendingRow[], now = Date.now(), why: "stalled" | "untaken" = "stalled"): string | null {
  const work = rows.filter(r => ["request", "task", "decision", "alert"].includes(r.kind) && !r.from_addr.startsWith("mbx@"));
  if (!work.length) return null;
  const wait = answerWait(node, agent, now), waiting = wait.state === "waiting";
  const key = `${waiting ? "wait-alert" : "stall-alert"}:${agent}`, last = Date.parse(node.store.get(key) ?? "");
  if (Number.isFinite(last) && now - last < STALL_ALERT_MS) return null;
  const lead = leadToAlert(node, agent, now);
  if (!lead) return null;
  node.store.set(key, new Date(now).toISOString());
  const list = work.slice(0, 10).map(r => `${r.id} (${r.kind} from ${r.from_addr})`).join(", ");
  try {
    node.send({ from: "mbx", to: [lead], kind: "alert", subject: (waiting ? `Waiting for its person: ${agent} has unread work`
      : why === "untaken" ? `${wait.state === "unknown" ? "Mail not taken up" : "Stuck session"}: ${agent} was woken but has not read its mail` : `Stalled mail: ${agent} cannot be woken`).slice(0, 200),
      body: waiting ? `${agent} has ${work.length} unread work message(s): ${list}. Its session is ${answerWaitText(wait)} and reads no mail until then. `
          + `Ask the owner to answer it in ${agent}'s session, or reassign the work.`
        : why === "untaken"
        ? `${agent} has ${work.length} unread work message(s) that a session wake reached ${Math.round(UNTAKEN_AFTER_MS / 60_000)}+ minutes ago without the session taking them up: ${list}. `
          + `Its process is alive but the session may be stuck${wait.state === "unknown" ? `; it is ${answerWaitText(wait)}` : ""}. Ask the owner to check ${agent}'s session, or reassign the work.`
        : `${agent} has ${work.length} unread work message(s) that no session wake reached: ${list}. Its session is idle or has no push path, `
          + `so the mail waits for its next prompt. Ask the owner to prompt ${agent}, or reassign the work.` });
  } catch { node.store.db.prepare("DELETE FROM kv WHERE k=?").run(key); return null; }
  node.store.audit("wake.stall_alert", { agent, lead, count: work.length, why: waiting ? "waiting" : why });
  return lead;
}

// ---- wake reconciliation and pressure (T179) -------------------------------------------------------------
/** An `unknown` attempt is held this long before its mail may be woken once more (still within WAKE_LIMITS). */
export const UNKNOWN_HOLD_MS = 10 * 60_000;
const BUSY_BACKOFF_MAX_MS = 60_000;
const muteKey = (agent: string) => `wake-mute:${agent}`, busyKey = (agent: string) => `wake-busy:${agent}`, attemptKey = (agent: string) => `wake-attempt:${agent}`;

/** Owner control: no wake hints or desktop notices for `agent` until `until` (mail stays unread and searchable). */
export function muteWakes(node: MbxNode, agent: string, until: Date | null) {
  if (until) node.store.set(muteKey(agent), until.toISOString()); else node.store.db.prepare("DELETE FROM kv WHERE k=?").run(muteKey(agent));
  node.store.audit(until ? "wake.muted" : "wake.unmuted", { agent, ...(until ? { until: until.toISOString() } : {}) });
  if (!until) bumpWake(node.store.db, node.home, agent); // T949: held mail is pushed now, not on the fallback poll
}
export const wakeMutedUntil = (node: MbxNode, agent: string, now = Date.now()): string | null => {
  const until = node.store.get(muteKey(agent));
  return until && Date.parse(until) > now ? until : null;
};

/**
 * Before a new pass: an attempt marker left behind means the daemon stopped between submitting and recording the
 * result. The hint may have been admitted, so its mail is held as `unknown` instead of being submitted again (WC-14).
 * Held `unknown` mail older than UNKNOWN_HOLD_MS becomes wakeable once more: the brake still bounds every retry.
 */
function reconcileWakes(node: MbxNode, now: number) {
  for (const { k, v } of node.store.db.prepare("SELECT k, v FROM kv WHERE k GLOB 'wake-attempt:*'").all() as { k: string; v: string }[]) {
    let a: { attemptId: string; agent: string; messageIds: string[]; deliveries?: { id: string; agent: string }[] };
    try { a = JSON.parse(v); } catch { node.store.db.prepare("DELETE FROM kv WHERE k=?").run(k); continue; }
    // T557: an attempt may cover project-mailbox rows, so the marker names each (message, mailbox) pair; a marker an older daemon wrote has only the ids.
    const pairs = (a.deliveries ?? a.messageIds.map((id) => ({ id, agent: a.agent }))).filter((p) => typeof p?.id === "string" && typeof p?.agent === "string");
    node.store.tx(() => {
      for (const p of pairs) node.store.db.prepare("UPDATE deliveries SET state='notified', note='unknown', updated_at=? WHERE msg_id=? AND agent=? AND state='delivered'")
        .run(new Date(now).toISOString(), p.id, p.agent);
      node.store.db.prepare("DELETE FROM kv WHERE k=?").run(k);
    });
    node.store.audit("wake.unknown", { agent: a.agent, attempt: a.attemptId, reason: "killed", count: pairs.length });
  }
  // One statement for both restores (an optional mailbox filter), so mail held as unknown goes back to delivered:
  // T913: imported backlog is never restored to delivered (it would re-arm a wake for history).
  // T949: RETURNING names the mailboxes whose mail is wakeable again, so their pushing MCP servers are bumped.
  const restore = node.store.db.prepare(`UPDATE deliveries SET state='delivered', note=NULL WHERE state='notified' AND note='unknown' AND updated_at<=? AND (? IS NULL OR agent=?) AND ${LIVE_DELIVERY_ROW_SQL} RETURNING agent`);
  const restored = new Set<string>();
  const run = (...args: (string | null)[]) => { for (const r of restore.all(...args) as { agent: string }[]) restored.add(r.agent); };
  run(new Date(now - UNKNOWN_HOLD_MS).toISOString(), null, null); // everywhere, once its hold has passed
  // T681: an OpenCode session that reported its turn ended (T675 "idle") is past any wake a lost receipt may have hidden. Mail
  // held as unknown from before that report is wakeable again now, not after UNKNOWN_HOLD_MS: T675 skips the stop note for that
  // turn end, so otherwise nothing surfaces it. The next pass applies every usual check and only finds mail still unread.
  for (const s of node.store.db.prepare("SELECT DISTINCT agent, session_id FROM sessions WHERE cli='opencode'").all() as { agent: string; session_id: string }[]) {
    const idle = opencodeIdleAt(s.session_id);
    if (idle !== undefined) run(new Date(idle).toISOString(), s.agent, s.agent);
  }
  for (const agent of restored) bumpWake(node.store.db, node.home, agent);
}

// ---- T801 (B6): a wake the transport accepted but the session never took up ----------------------------------
/** A successful wake still unread after this long counts as untaken (the session may be wedged while its process lives). */
export const UNTAKEN_AFTER_MS = 15 * 60_000;
const WORK_KINDS = ["request", "task", "decision", "alert"];
const waitedKey = (agent: string) => `waited:${agent}`; // "" while it waits, then since when it no longer does
/**
 * Work mail that a session wake reached (state notified, no note) but that is still unread after UNTAKEN_AFTER_MS is
 * marked `untaken`, audited, and reported to the agent's project lead once per STALL_ALERT_MS, so a session that shows
 * live while stuck does not hide its mail behind "dispatcher admission pending". A later read moves it on as usual.
 * T1184: mail flagged while the session waited for its person was reported as that. If it is still untaken UNTAKEN_AFTER_MS after
 * the wait ended, the session may be stuck after all, and the lead hears that too.
 */
export function flagUntakenWakes(node: MbxNode, now = Date.now()): { agent: string; count: number }[] {
  const cutoff = new Date(now - UNTAKEN_AFTER_MS).toISOString();
  const rows = node.store.db.prepare(`SELECT d.agent, d.note flagged, m.* FROM deliveries d JOIN messages m ON m.id=d.msg_id
    WHERE d.state='notified' AND (d.note IS NULL AND d.updated_at<=? OR d.note='untaken' AND EXISTS (SELECT 1 FROM kv WHERE k='waited:'||d.agent)) AND m.kind IN (${WORK_KINDS.map(() => "?").join(",")}) AND ${LIVE_DELIVERY_SQL}`)
    .all(cutoff, ...WORK_KINDS) as unknown as (PendingRow & { flagged: string | null })[];
  const byAgent = new Map<string, PendingRow[]>(), before = new Map<string, PendingRow[]>();
  for (const r of rows) {
    // Self-mail was never eligible for a wake, so it cannot indicate a stuck session.
    if (r.from_addr === `${r.agent}@${node.host}`) continue;
    const to = r.flagged ? before : byAgent;
    to.set(r.agent, [...(to.get(r.agent) ?? []), r]);
  }
  for (const { k, v } of node.store.db.prepare("SELECT k, v FROM kv WHERE k GLOB 'waited:*'").all() as { k: string; v: string }[]) {
    const agent = k.slice("waited:".length), list = before.get(agent), drop = () => node.store.db.prepare("DELETE FROM kv WHERE k=?").run(k);
    if (!list) { drop(); continue; } // read, answered or moved on
    const state = answerWait(node, agent, now).state;
    if (state === "waiting") { if (v) node.store.set(k, ""); }
    else if (state === "not-waiting" && !v) node.store.set(k, new Date(now).toISOString());
    else if (state === "not-waiting" && now - Date.parse(v) >= UNTAKEN_AFTER_MS && alertLeadOfStall(node, agent, list, now, "untaken")) drop();
  }
  const out: { agent: string; count: number }[] = [];
  for (const [agent, list] of byAgent) {
    // setDelivery only advances state; this is a note on a delivery that stays notified (guarded, so a read in between wins).
    const mark = node.store.db.prepare("UPDATE deliveries SET note='untaken', updated_at=? WHERE msg_id=? AND agent=? AND state='notified' AND note IS NULL");
    node.store.tx(() => list.forEach(r => mark.run(new Date(now).toISOString(), r.id, r.agent)));
    node.store.audit("wake.untaken", { agent, count: list.length, oldest: list[0]?.id ?? null });
    if (!isSlotName(agent) && answerWait(node, agent, now).state === "waiting") node.store.set(waitedKey(agent), "");
    alertLeadOfStall(node, agent, list.filter(r => !isSlotName(r.agent)), now, "untaken");
    out.push({ agent, count: list.length });
  }
  return out;
}

/** A live `agentmbx watch` process for this agent (T033): the session wakes itself when it exits, so the daemon defers. */
export const watcherKey = (agent: string) => `watcher:${agent}`;
export const WATCHER_FRESH_MS = 15_000;
export function liveWatcher(node: MbxNode, agent: string, now = Date.now()): boolean {
  const w = JSON.parse(node.store.get(watcherKey(agent)) ?? "null") as { pid: number; at: number; token?: string } | null;
  if (!w || now - w.at > WATCHER_FRESH_MS) return false;
  // A moved lease invalidates the old watcher (T343 review / T348 finding 3): a watcher started
  // under a previous token must not keep answering for the session that claimed the name after.
  if (w.token) {
    const row = node.store.db.prepare("SELECT token FROM identity_leases WHERE name=?").get(agent) as { token: string } | undefined;
    if (!row || row.token !== w.token) return false;
  }
  try { process.kill(w.pid, 0); return true; } catch { return false; }
}

const NOTICES_PER_MINUTE = 6;
/** Desktop notices only for agents this host knows, and at most NOTICES_PER_MINUTE across all of them. */
function noticeAllowed(node: MbxNode, agent: string, now: number): boolean {
  const known = node.store.db.prepare("SELECT 1 FROM agents WHERE name=? AND host=?").get(agent, node.host) || node.sessionsFor(agent).length;
  if (!known) return false;
  const recent = (JSON.parse(node.store.get("desktop-notices") ?? "[]") as number[]).filter((t) => now - t < 60_000);
  if (recent.length >= NOTICES_PER_MINUTE) return false;
  node.store.set("desktop-notices", JSON.stringify([...recent, now]));
  return true;
}

/** T1123: waiting mail a wake pass reads before it lets the event loop answer whatever arrived meanwhile. */
export const READ_PAGE = 200;
/** T1060: false when a message `m` can wake nobody: an ordinary kind that needs no reply and mentions no one, by its envelope, as wantsWake
 *  reads it. Anything else, a missing field or an unknown kind included, is left to wantsWake. */
export const MAY_WAKE_SQL = `((m.envelope->>'$.kind' IN (${KINDS.filter((k) => !WAKE_KINDS.has(k)).map((k) => `'${k}'`).join(",")})) IS NOT 1
  OR m.envelope->>'$.needs_reply' IS NOT 0
  OR json_array_length(m.envelope, '$.meta.mentions') IS NOT 0)`;
type Waiting = { id: string; agent: string; may_wake: number };
/** The `columns` of the listed copies that are still delivered and live, in the listed order, with an event-loop turn after every READ_PAGE of
 *  them. T1060: one query per page; a query per message took about five times as long over a backlog of thousands. */
async function readWaiting<T>(node: MbxNode, copies: { id: string; agent: string }[], columns: string, keep: (r: T) => boolean = () => true): Promise<T[]> {
  const page = node.store.db.prepare(`SELECT ${columns} FROM json_each(?) w CROSS JOIN deliveries d ON d.msg_id=w.value->>0 AND d.agent=w.value->>1
    CROSS JOIN messages m ON m.id=d.msg_id WHERE d.state='delivered' AND ${LIVE_DELIVERY_SQL} ORDER BY w.key`), out: T[] = [];
  for (let i = 0; i < copies.length; i += READ_PAGE) {
    if (i) await new Promise<void>((r) => setImmediate(r));
    for (const r of page.all(JSON.stringify(copies.slice(i, i + READ_PAGE).map((c) => [c.id, c.agent])))) if (keep(r as T)) out.push(r as T);
  }
  return out;
}

/** T966: delivered rows marked notified per transaction by a wake pass. T1060: each commit makes the next status answer count the
 *  mailbox again, so few large batches: one statement marks 1,000 rows in the time 500 took one by one. */
export const MARK_BATCH = 1000;
/** T1060: the pause between them. Another connection waiting for the write lock sleeps 1, 2, then 5 ms between tries, so a bare
 *  event-loop turn let the next batch retake the lock before it looked again. */
const MARK_PAUSE_MS = 5;

/** One pass of the wake dispatcher: every delivered-but-not-notified message is either woken, batched or skipped. */
export async function dispatchWakes(node: MbxNode, now = Date.now()): Promise<{ agent: string; result: WakeResult | { ok: false; via: "brake"; error: string } }[]> {
  const codexBlocked = await reconcileCodexQueue(node.store, CODEX(), p => keepCodexNotice(node, p));
  reconcileWakes(node, now);
  flagUntakenWakes(node, now); // T801
  requeueWatchReported(node, now); // T667: a watcher-exit hint dropped mid-turn leaves mail 'notified'; requeue it once
  // T557: a project mailbox slot has no session of its own. Its mail is woken for the project's CURRENT lead on this host (the subject: whose
  // session, policy, mute and batching window apply) while every delivery operation stays on the slot (the row's own mailbox, r.agent).
  // A slot with no such lead (unallocated, none designated, designated elsewhere, expired, revoked) is left alone: it stays delivered.
  // T913: imported backlog (forwarded or owner-transferred) stays delivered and is never woken for.
  // T1123: the ids first, then the messages in pages. Read in one query, 5,000 waiting messages held the daemon's event loop 250 ms, and
  // every call that arrived meanwhile. A row that was read, acked or archived since the ids were listed is no longer pending.
  // T1060: of most mail a pass needs only the id, to mark it; a whole message is read below, only when it may wake someone.
  const waiting = node.store.db.prepare(`SELECT d.agent, d.msg_id AS id FROM deliveries d JOIN messages m ON m.id=d.msg_id WHERE d.state='delivered' AND ${LIVE_DELIVERY_SQL} ORDER BY m.ts`).all() as { agent: string; id: string }[];
  const pending = await readWaiting<Waiting>(node, waiting, `d.agent, d.msg_id AS id, ${MAY_WAKE_SQL} AS may_wake`);
  const byAgent = new Map<string, Waiting[]>(), leaders = new Map<string, string | null>();
  for (const r of pending) {
    if (isSlotName(r.agent) && !leaders.has(r.agent)) leaders.set(r.agent, leadAgentOf(node, r.agent, new Date(now)));
    const subject = isSlotName(r.agent) ? leaders.get(r.agent)! : r.agent;
    if (subject !== null) { const xs = byAgent.get(subject); if (xs) xs.push(r); else byAgent.set(subject, [r]); } // T966: not a copy per row
  }
  const out: { agent: string; result: WakeResult | { ok: false; via: "brake"; error: string } }[] = [];
  for (const [agent, rows] of byAgent) {
    const bound = node.sessionsFor(agent);
    const held = bound.flatMap(session => {
      const guard = captureWakeIdentity(node, session); return guard ? [guard] : [];
    });
    // A live exact session of a live lease whose authority was not captured: retry it, never strand its mail (T646).
    const lease = node.store.db.prepare("SELECT cli FROM identity_leases WHERE name=? AND released_at IS NULL").get(agent) as { cli: string } | undefined;
    // T659: an idle OpenCode session's MCP is evicted about hourly, which releases its lease; with no lease there is no
    // captureWakeIdentity, but the serve's plugin is still polling. Only when no lease-based holder exists.
    const pollers = held.length ? [] : pollerWakeTargets(node, agent, bound);
    const unverified = bound.filter(s => !s.session_id.startsWith("mcp-") && !held.some(g => g.session === s)
      && s.cli === lease?.cli && !!s.pid && node.sameSession(s.pid, s));
    if (!unverified.length || pollers.length) node.store.db.prepare("DELETE FROM kv WHERE k=?").run(`wake-capture-failed:${agent}`);
    const sessions = [...held, ...pollers].filter(g => !g.session.session_id.startsWith("mcp-"));
    // Only the current leased channel may suppress daemon delivery.
    if (held.some(g => g.session.channel)) continue;
    if (liveWatcher(node, agent, now)) continue; // its own watcher reports the mail and marks it notified
    const wanted = await readWaiting<PendingRow>(node, rows.filter((r) => r.may_wake), "d.agent, m.*", (r) => node.wantsWake(agent, r));
    // T966: one transaction per MARK_BATCH rows, not one commit per row (10k delivered rows held the event loop 1.4 s).
    // T1060: the event loop and other writers get a turn between batches, so a backlog no longer stalls the sends that arrive
    // meanwhile. markNotified only advances a state, so a message read or acked in between keeps it.
    const markAll = async () => {
      for (let i = 0; i < rows.length; i += MARK_BATCH) {
        if (i) await new Promise<void>((r) => setTimeout(r, MARK_PAUSE_MS));
        const byBox = new Map<string, string[]>(); // a lead's rows may be on its project's slot
        for (const r of rows.slice(i, i + MARK_BATCH)) { const ids = byBox.get(r.agent); if (ids) ids.push(r.id); else byBox.set(r.agent, [r.id]); }
        node.store.tx(() => { for (const [box, ids] of byBox) node.store.markNotified(box, ids); });
      }
    };
    if (!wanted.length) { await markAll(); continue; }
    if (wakeMutedUntil(node, agent, now)) continue; // muted: no hint and no notice; the mail stays delivered and unread
    const busy = JSON.parse(node.store.get(busyKey(agent)) ?? "null") as { n: number; next: number; at?: number } | null;
    // T675: an OpenCode session whose turn ended after the last busy answer is asked on this pass, not after the backoff. The idle
    // report admits nothing itself; this pass applies every usual check. A record without `at` (older daemon) keeps its backoff.
    const idleSinceBusy = busy?.at !== undefined
      && sessions.some((g) => g.session.cli === "opencode" && (opencodeIdleAt(g.session.session_id) ?? 0) > busy.at!);
    if (busy && busy.next > now && !idleSinceBusy) continue; // a busy session is asked again with backoff, not every pass
    // a hosted kimi session that is mid-turn is working already: leave the mail queued (its Stop hook also
    // surfaces new mail) and retry on the next pass, without spending any of the wake brake below
    // T557: project mail alone, and no verified session to wake: nothing to attempt. It waits, delivered, with no budget spent and no notice; the next pass
    // after the lead binds a wakeable session picks it up, and an urgent message with no live lead is the owner's through stranded.ts.
    const ownRows = rows.filter((r) => !isSlotName(r.agent));
    if (!ownRows.length && !sessions.length) continue;
    const automatic = wanted.filter(r => hasWakeAuthority(node, agent, r));
    if (automatic.length && await kimiBusyNow(sessions.map(g => g.session), fetch)) {
      node.store.set(busyKey(agent), JSON.stringify({ n: (busy?.n ?? 0) + 1, next: now + Math.min(2_000 * 2 ** (busy?.n ?? 0), BUSY_BACKOFF_MAX_MS), at: now }));
      node.store.audit("wake", { agent, via: "kimi web", ok: false, busy: true, count: wanted.length });
      out.push({ agent, result: { ok: false, via: "kimi web", error: "session busy (retrying next pass)" } });
      continue;
    }
    const reservation = node.reserveWake(agent, wanted[0].thread);
    const brake = reservation.brake;
    if (brake?.startsWith("batched")) continue; // try again next pass, messages accumulate into one wake
    if (brake) { await markAll(); out.push({ agent, result: { ok: false, via: "brake", error: brake } }); node.store.audit("wake.brake", { agent, brake }); continue; }
    const text = wakeTextFor(node, agent, automatic.length ? automatic : wanted); // lean: no policy recap in wakes
    let result: WakeResult = { ok: false, via: "none", error: "no bound session" };
    let attempts = 0;
    let submitted: typeof held[number] | undefined, fenced = false;
    // Exact sessions only (owner decision 2026-09-30): a provisional mcp- binding is a process, not a wakeable
    // session, so it gets the notice fallback instead of a guessed sibling session in the same directory.
    for (const guard of automatic.length ? sessions : []) {
      const s = guard.session;
      if (s.cli === "codex" && (codexBlocked.has(agent) || codexBlocked.has("*"))) {
        const why = codexBlocked.get(agent) ?? codexBlocked.get("*");
        result = outcome("codex queue", { kind: "busy" }, `previous Codex notice withdrawal is unresolved (${why})`); break;
      }
      const recheck = () => {
        try { return guard.run(() => automatic.every(r => {
          const delivery = node.store.db.prepare(`SELECT d.state FROM deliveries d WHERE d.msg_id=? AND d.agent=? AND ${LIVE_DELIVERY_SQL}`).get(r.id, r.agent); // T927: archived since selection: fenced
          // T557: a project row also needs the lead's read scope now, inside the lead's own lease: the predicate that gates reading it.
          return delivery?.state === "delivered" && (hasWakeAuthority(node, agent, r)) && (!isSlotName(r.agent) || node.readableSlots(agent).includes(r.agent));
        })); } catch { return false; }
      };
      if (!recheck()) { fenced = true; break; }
      const marker = { attemptId: ulid(), agent, messageIds: automatic.map((r) => r.id), deliveries: automatic.map((r) => ({ id: r.id, agent: r.agent })), sessionId: s.session_id, at: new Date(now).toISOString() };
      node.store.set(attemptKey(agent), JSON.stringify(marker)); // durable before the native write (WC-14)
      if (s.cli === "codex") result = await wakeCodex(s.session_id, text, { recheck,
        queue: { store: node.store, agent, deliveries: marker.deliveries, run: guard.run, keep: p => keepCodexNotice(node, p) } });
      else if (s.cli === "opencode") {
        // T661: a session whose live connector is behind the installed build learns how it switches, once, on a real wake.
        const skew = wakeSkewNote(node, s);
        result = await wakeOpencode(s.session_id, skew ? `${text}\n${skew.text}` : text, { recheck, pid: s.pid });
        if (skew && result.outcome?.kind === "admitted") markSkewNoted(node, skew, result.outcome.receipt.nativeId ?? null);
      }
      else if (s.cli === "kimi") result = kimiDesktop(s.pid) ? await wakeKimiDesktop(s, text, { recheck }) : await wakeKimi(s, text, { recheck });
      else if (s.cli === "grok") result = await wakeGrok(s.session_id, text, { recheck });
      else continue;
      attempts++;
      node.store.audit("wake.attempt", { agent, attempt: marker.attemptId, session: `${s.cli}:${s.session_id}`, outcome: result.outcome?.kind ?? null,
        ...(result.failure ? { failure: result.failure } : {}),
        ...(result.outcome && "reason" in result.outcome ? { reason: result.outcome.reason } : {}),
        ...(result.outcome?.kind === "admitted" ? { receipt: result.outcome.receipt.strength, native: result.outcome.receipt.nativeId,
          ...(result.outcome.receipt.nativeStatus ? { nativeStatus: result.outcome.receipt.nativeStatus } : {}) } : {}) });
      if (result.outcome?.kind === "admitted" && result.outcome.receipt.nativeStatus === OPENCODE_QUEUED_BEHIND_TURN)
        noteQueuedBehindTurn(node.store, agent, marker.messageIds, marker.at);
      const o = result.outcome, kind = o?.kind;
      if (o?.kind === "not_submitted" && o.reason === "fenced") { fenced = true; break; }
      if (kind !== "not_submitted") submitted = guard;
      if (!recheck()) { fenced = true; break; }
      // admitted and busy settle this pass; unknown may already be admitted, so no second write anywhere (WC-08);
      // blocked needs a person. Only a definite not_submitted or failed moves on to the next session.
      if (kind === "admitted" || kind === "busy" || kind === "unknown" || kind === "blocked") break;
    }
    const clearAttempt = () => node.store.db.prepare("DELETE FROM kv WHERE k=?").run(attemptKey(agent));
    if (result.outcome?.kind !== "unknown") clearAttempt();
    if (isRetry(result)) node.store.set(busyKey(agent), JSON.stringify({ n: (busy?.n ?? 0) + 1, next: now + Math.min(2_000 * 2 ** (busy?.n ?? 0), BUSY_BACKOFF_MAX_MS), at: now }));
    else if (busy) node.store.db.prepare("DELETE FROM kv WHERE k=?").run(busyKey(agent));
    if (fenced) {
      // refund only when nothing may have reached a provider in this pass
      if (!submitted) reservation.release?.();
      node.store.audit("wake.fenced", { agent, count: automatic.length });
      out.push({ agent, result: { ok: false, via: "lease", error: "wake authority changed; delivery retained for a later pass" } });
      continue;
    }
    if (isRetry(result)) { // hosted but busy again (race): mail stays delivered, next pass retries
      // A previous adapter failure could have submitted a wake before losing its response. Retain
      // that budget; only refund the known-unsent first attempt, by its own reservation identity.
      if (attempts === 1) reservation.release?.();
      node.store.audit("wake", { agent, via: result.via, ok: false, busy: true, count: wanted.length, ...(!result.ok && result.error ? { reason: result.error.slice(0, 200) } : {}) });
      out.push({ agent, result });
      continue;
    }
    if (result.outcome?.kind === "unknown") {
      // The hint may be queued already: never resubmit it blindly (T179 reconciles). The mail stays unread and readable.
      const finish = () => { rows.forEach(r => node.setDelivery(r.id, r.agent, "notified", "unknown")); clearAttempt(); };
      try { if (submitted) submitted.run(finish, false); else node.store.tx(finish); } catch { clearAttempt(); /* ownership changed: delivery retained */ }
      node.store.audit("wake.unknown", { agent, via: result.via, attempt: result.outcome.attemptId, reason: result.outcome.reason, count: wanted.length });
      out.push({ agent, result });
      continue;
    }
    // T557: the dispatcher never turns project mail into a desktop notice (stranded.ts owns that escalation), so a wake that did not happen leaves it
    // delivered for the next pass. Only when no native write was attempted is the batching budget refunded.
    const ownWanted = wanted.filter((r) => !isSlotName(r.agent));
    if (!result.ok && !ownWanted.length) { if (!attempts) reservation.release?.(); continue; }
    let desktop = false;
    // A name with no registered agent or session gets no notice, and notices are rate limited across all names (T196, F6):
    // mail to made-up names cannot flood the desktop or stall the daemon. The mail is still re-woken once a session binds.
    if (!result.ok && !noticeAllowed(node, agent, now)) {
      // T646: an exact session exists but its wake authority could not be captured this pass. With no notice either,
      // marking the mail notified would strand it until some later rebind; leave it delivered for the next pass.
      if (!attempts && unverified.length) {
        reservation.release?.();
        const sessionsSeen = unverified.map(s => `${s.cli}:${s.session_id}`), seenKey = `wake-capture-failed:${agent}`;
        if (node.store.get(seenKey) !== JSON.stringify(sessionsSeen)) {
          node.store.set(seenKey, JSON.stringify(sessionsSeen));
          node.store.audit("wake.capture_failed", { agent, sessions: sessionsSeen, count: wanted.length });
        }
        out.push({ agent, result: { ok: false, via: "lease", error: "wake identity not verified and notice skipped; delivery retained for a later pass" } });
        continue;
      }
      node.store.tx(() => ownRows.forEach(r => node.setDelivery(r.id, r.agent, "notified", "stalled")));
      node.store.audit("wake.notice_skipped", { agent, count: wanted.length });
      alertLeadOfStall(node, agent, wanted.filter(r => !isSlotName(r.agent)));
      out.push({ agent, result: { ok: false, via: "desktop", error: "notice skipped (unknown agent or notice rate limit)" } });
      continue;
    }
    if (!result.ok) result = await notifyDesktop({ subtitle: agent, body: wakeTextFor(node, agent, ownWanted), openCmd: inboxCommand(agent) }).then((r) => {
      desktop = r.ok;
      // T755: a failed notice is its own audited error, not hidden behind the adapter's result.
      if (!r.ok) node.store.audit("wake.notice_failed", { agent, via: r.via, error: r.error ?? null });
      return r.ok ? r : result;
    });
    // T756: mail no session or notice reached is "stalled", not "desktop"; both get another wake when a wakeable session
    // binds (node.bindSession) or a watcher picks them up.
    const note = desktop ? "desktop" : !result.ok ? "stalled" : null;
    const finish = () => (note ? ownRows : rows).forEach(r => node.setDelivery(r.id, r.agent, "notified", note));
    try { if (submitted && result.ok && !desktop) submitted.run(finish, false); else node.store.tx(finish); }
    catch { out.push({ agent, result: { ok: false, via: "lease", error: "wake completed after ownership changed; delivery retained" } }); continue; }
    node.store.audit("wake", { agent, via: result.via, ok: result.ok, count: wanted.length, ...(note === "stalled" ? { stalled: true } : {}) });
    if (note === "stalled") alertLeadOfStall(node, agent, ownWanted);
    out.push({ agent, result });
  }
  return out;
}
